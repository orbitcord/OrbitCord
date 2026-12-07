// Mass delete: finds every message the user sent in the open DM, channel,
// whole server, or every DM ("Nuke") through Discord's search and channel
// history, then deletes them with Discord's REST client. Single deletes have
// no age limit, unlike bulk delete. It paces itself below Discord's rate
// limits and keeps running while the user moves around; one job at a time.
(() => {
    const extensions = window.Lowcord.extensions;
    const { ui, toast } = extensions;
    const trashPath = "M14.25 1c.41 0 .75.34.75.75V3h5.25c.41 0 .75.34.75.75v.5c0 .41-.34.75-.75.75H3.75A.75.75 0 0 1 3 4.25v-.5c0-.41.34-.75.75-.75H9V1.75c0-.41.34-.75.75-.75h4.5ZM5.06 7a1 1 0 0 0-1 1.06l.76 12.13a3 3 0 0 0 3 2.81h8.36a3 3 0 0 0 3-2.81l.75-12.13a1 1 0 0 0-1-1.06H5.07ZM11 12a1 1 0 1 0-2 0v6a1 1 0 1 0 2 0v-6Zm3-1a1 1 0 0 1 1 1v6a1 1 0 1 1-2 0v-6a1 1 0 0 1 1-1Z";
    const avatarPalette = ["#5865f2", "#23a55a", "#eb459e", "#f0b232", "#00a8fc", "#9b59b6"];
    const dmAccent = id => {
        let hash = 0;
        for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) | 0;
        return avatarPalette[Math.abs(hash) % avatarPalette.length];
    };
    const dmInitial = label => {
        const ch = (label || "?").trim().replace(/^[@#]+/, "")[0];
        return (ch || "?").toUpperCase();
    };
    // Deletes run at the full speed Discord's rate-limit buckets allow:
    // - A sliding-window global budget stays just below Discord's 50 req/s ceiling.
    // - Message deletes split by Discord's age-based buckets (<10s, <14d, >=14d)
    //   and dynamically honor X-RateLimit-Bucket when supplied.
    // - Reactions, history reads, searches and blocks run on independent lanes.
    // - Rate-limited lanes immediately yield their concurrency slots so ready
    //   channels/buckets keep moving without waiting on sleeping lanes.
    // - When rate-limit headers are absent (common on user tokens), lanes use
    //   adaptive AIMD burst concurrency and learn bucket size instead of locking
    //   into serial mode or spiraling artificial per-message delays.
    const pacing = {
        lanes: 24,
        dmConcurrency: 5,
        nukeLanes: 32,
        nukeActiveDms: 64,
        lookahead: 1500,
        globalRps: 45,
        gapCeiling: 2000,
        search: 0,
        indexing: 3000,
        recentWindowMs: 24 * 60 * 60 * 1000,
        maxIndexingAttempts: 20,
        maxRateLimitRetries: 25,
    };
    // Errors that mean "leave this one": unknown channel/message/emoji, missing access
    // or permissions, non-deletable DM/other-user/system message, archived/locked thread.
    const skipCodes = new Set([10003, 10008, 10014, 50001, 50003, 50005, 50013, 50021, 50083, 160004, 160005]);
    // Codes that mean every message in this channel will fail (no access or archived/locked thread).
    const channelSkipCodes = new Set([10003, 50001, 50083, 160004, 160005]);
    const DISCORD_EPOCH = 1420070400000n;
    const TEN_SECONDS_MS = 10_000n;
    const FOURTEEN_DAYS_MS = 14n * 24n * 60n * 60n * 1000n;
    const VIEW_CHANNEL = 1n << 10n;
    const READ_MESSAGE_HISTORY = 1n << 16n;
    const isRealSnowflake = id => {
        try { return (BigInt(id) >> 22n) > 0n; } catch { return false; }
    };
    const ageTierOf = (id, nowMs) => {
        if (!isRealSnowflake(id)) return "default";
        const createdMs = (BigInt(id) >> 22n) + DISCORD_EPOCH;
        const age = BigInt(nowMs) - createdMs;
        if (age < TEN_SECONDS_MS) return "fresh";
        if (age < FOURTEEN_DAYS_MS) return "recent";
        return "old";
    };
    const snowflakeForTime = ms => {
        const diff = BigInt(ms) - DISCORD_EPOCH;
        return diff > 0n ? (diff << 22n).toString() : null;
    };
    const canReadChannel = channelId => {
        const channel = store("ChannelStore")?.getChannel?.(channelId);
        if (!channel?.guild_id) return true;
        const perms = store("PermissionStore");
        if (typeof perms?.can !== "function") return true;
        return perms.can(VIEW_CHANNEL, channel) !== false && perms.can(READ_MESSAGE_HISTORY, channel) !== false;
    };

    const store = name => window.Lowcord.store(name);
    function sleep(current, ms) {
        if (current.stopped) return { promise: Promise.resolve(), cancel() {} };
        let timer, resolve;
        const promise = new Promise(r => { resolve = r; });
        const resume = () => { clearTimeout(timer); current.waiters.delete(resume); resolve(); };
        timer = setTimeout(resume, ms);
        current.waiters.add(resume);
        return { promise, cancel: resume };
    }
    const wait = (current, ms) => sleep(current, ms).promise;
    let job;
    // Successful full history checks only, scoped to account/channel and this
    // app session. No message content is retained. Reaction jobs bypass these
    // because a user can add a reaction to an arbitrarily old message.
    const verifiedHistory = new Map();
    const historyKey = (current, channelId) => `${current.me}:${channelId}`;

    // ----- Scope --------------------------------------------------------------
    function userName(id) {
        const user = store("UserStore")?.getUser?.(id);
        return user?.globalName || user?.global_name || user?.username || "this person";
    }
    function currentTarget() {
        const channelId = store("SelectedChannelStore")?.getChannelId?.();
        const channel = channelId && store("ChannelStore")?.getChannel?.(channelId);
        if (!channel) return null;
        const guildId = channel.guild_id ?? channel.getGuildId?.() ?? null;
        if (!guildId) {
            const recipients = channel.recipients ?? [];
            const name = channel.name || (recipients.length === 1 ? userName(recipients[0]) : "this group");
            return { channelId, guildId: null, channelName: name };
        }
        // A thread is searched on its own; the server choice covers every thread.
        return { channelId, guildId, channelName: `#${channel.name}`, guildName: store("GuildStore")?.getGuild?.(guildId)?.name || "this server" };
    }

    // ----- Requests & Rate-Limit Engine ---------------------------------------
    // Discord's client rejects with the response; a 429 carries retry_after.
    const bodyOf = error => error?.body ?? {};
    function headerString(response, name) {
        const headers = response?.headers ?? response?.response?.headers;
        if (!headers) return null;
        const value = typeof headers.get === "function" ? headers.get(name)
            : headers[name] ?? Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
        if (value == null) return null;
        const text = String(value).trim();
        return text === "" ? null : text;
    }
    function header(response, name) {
        const value = headerString(response, name);
        if (value === null) return null;
        const number = Number(value);
        return Number.isFinite(number) ? number : null;
    }
    const retryAfter = error => {
        const supplied = bodyOf(error).retry_after ?? header(error, "retry-after");
        const seconds = supplied == null ? NaN : Number(supplied);
        // Discord returns fractional seconds. Only use a default if no valid
        // delay was supplied; a small floor avoids spinning on a zero delay.
        return Math.max(50, Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 2000);
    };
    function pause(current, error) {
        const delay = retryAfter(error);
        const until = performance.now() + delay;
        if (bodyOf(error).global) {
            current.pausedUntil = Math.max(current.pausedUntil, until);
            const recentCount = current.globalStamps.length - current.globalHead;
            if (recentCount >= 20 && current.effectiveGlobalRps > 15) {
                current.effectiveGlobalRps = Math.max(15, Math.floor(current.effectiveGlobalRps * 0.8));
            }
        }
        if (delay >= 1000) { current.rateLimitedUntil = Math.max(current.rateLimitedUntil, until); render(); }
        return delay;
    }
    function idBefore(id) { return (BigInt(id) - 1n).toString(); }

    // Sliding-window global rate governor (stays just below Discord's 50 req/s limit).
    function globalDelay(current, now) {
        const cap = current.effectiveGlobalRps;
        if (!cap || cap <= 0) return 0;
        const stamps = current.globalStamps;
        while (current.globalHead < stamps.length && now - stamps[current.globalHead] >= 1000) {
            current.globalHead++;
        }
        if (current.globalHead > 64 && current.globalHead * 2 >= stamps.length) {
            stamps.splice(0, current.globalHead);
            current.globalHead = 0;
        }
        if (stamps.length - current.globalHead < cap) return 0;
        return Math.max(1, stamps[current.globalHead] + 1000 - now);
    }
    function recordGlobalRequest(current, now) {
        if (!current.effectiveGlobalRps || current.effectiveGlobalRps <= 0) return;
        current.globalStamps.push(now);
    }

    // Per-bucket rate-limit state: honors exact Discord headers when present,
    // and uses adaptive AIMD burst concurrency when headers are absent.
    function laneOf(current, key) {
        let lane = current.lanes.get(key);
        if (!lane) {
            current.lanes.set(key, lane = {
                key,
                readyAt: 0,
                inFlight: 0,
                probed: false,
                hasHeaders: false,
                remaining: null,
                resetAt: 0,
                window: 1,
                learnedBurst: null,
                sentInWindow: 0,
                succeededInWindow: 0,
                cleanSince429: 0,
                consecutive429: 0,
                last429At: -Infinity,
            });
        }
        return lane;
    }
    function routeKeyFor(channelId, messageId, reactionUrl, nowMs) {
        return reactionUrl ? `reaction:${channelId}` : `del:${channelId}:${ageTierOf(messageId, nowMs)}`;
    }
    function deleteLaneKeyFor(current, channelId, messageId, reactionUrl, nowMs) {
        const routeKey = routeKeyFor(channelId, messageId, reactionUrl, nowMs);
        return current.bucketMap.get(routeKey) ?? routeKey;
    }
    function laneCapacity(lane, now, maxBucket) {
        if (lane.readyAt > now) return 0;
        const cap = Math.max(1, maxBucket);
        if (lane.hasHeaders) {
            if (lane.resetAt > 0 && now >= lane.resetAt) {
                if (lane.inFlight > 0) return 0;
                lane.remaining = null;
                lane.resetAt = 0;
            }
            if (lane.remaining === null) return lane.inFlight === 0 ? 1 : 0;
            return Math.max(0, Math.min(cap - lane.inFlight, Math.floor(lane.remaining)));
        }
        if (!lane.probed) return lane.inFlight === 0 ? 1 : 0;
        if (lane.learnedBurst != null) {
            const room = lane.learnedBurst - lane.sentInWindow;
            if (room > 0) return Math.max(0, Math.min(cap, lane.window, room) - lane.inFlight);
            return lane.inFlight === 0 ? 1 : 0;
        }
        return Math.max(0, Math.min(cap, lane.window) - lane.inFlight);
    }
    function onLaneDispatch(lane) {
        lane.inFlight++;
        if (lane.hasHeaders && lane.remaining !== null && lane.remaining > 0) lane.remaining--;
        else if (!lane.hasHeaders) lane.sentInWindow++;
    }
    function onLaneSuccess(current, lane, routeKey, channelId, response, now) {
        lane.inFlight = Math.max(0, lane.inFlight - 1);
        lane.consecutive429 = 0;
        const bucketHash = headerString(response, "x-ratelimit-bucket");
        if (bucketHash && routeKey && channelId) {
            const mapped = `b:${channelId}:${bucketHash}`;
            if (current.bucketMap.get(routeKey) !== mapped) {
                current.bucketMap.set(routeKey, mapped);
                const targetLane = laneOf(current, mapped);
                if (targetLane !== lane) targetLane.readyAt = Math.max(targetLane.readyAt, lane.readyAt);
            }
        }
        const remaining = header(response, "x-ratelimit-remaining");
        const resetAfter = header(response, "x-ratelimit-reset-after");
        if (remaining !== null && resetAfter !== null) {
            lane.probed = true;
            lane.hasHeaders = true;
            if (remaining <= 0) {
                lane.remaining = 0;
                const until = now + resetAfter * 1000;
                lane.readyAt = Math.max(lane.readyAt, until);
                lane.resetAt = Math.max(lane.resetAt, until || 1);
            } else if (resetAfter === 0) {
                lane.resetAt = 0;
                lane.remaining = lane.inFlight === 0 ? remaining
                    : lane.remaining === null ? Math.max(0, remaining - lane.inFlight)
                    : Math.max(lane.remaining, remaining - lane.inFlight);
            } else {
                const until = now + resetAfter * 1000;
                if (lane.remaining === null || lane.resetAt === 0 || until > lane.resetAt + 50) {
                    lane.remaining = Math.max(0, remaining - lane.inFlight);
                    lane.resetAt = until;
                } else {
                    lane.remaining = Math.min(lane.remaining, remaining);
                    lane.resetAt = Math.max(lane.resetAt, until);
                }
            }
        } else {
            const wasProbing = !lane.probed;
            lane.probed = true;
            lane.hasHeaders = false;
            lane.succeededInWindow++;
            lane.cleanSince429++;
            const maxBucket = Math.max(1, pacing.dmConcurrency);
            if (wasProbing) {
                lane.window = Math.min(maxBucket, 3);
            } else if (lane.learnedBurst != null && lane.succeededInWindow > lane.learnedBurst) {
                lane.learnedBurst = lane.succeededInWindow;
                lane.window = Math.min(maxBucket, lane.window + 1);
            } else if (lane.learnedBurst == null && lane.cleanSince429 >= 3) {
                lane.window = Math.min(maxBucket, lane.window + 1);
                lane.cleanSince429 = 0;
            }
        }
    }
    function onLane429(current, lane, error, sentAt, now) {
        lane.inFlight = Math.max(0, lane.inFlight - 1);
        const delay = pause(current, error);
        const freshWave = sentAt > lane.last429At;
        if (freshWave) {
            lane.last429At = now;
            lane.consecutive429++;
        }
        const cushion = freshWave && lane.consecutive429 >= 2 && bodyOf(error).retry_after == null
            ? Math.min(pacing.gapCeiling, 100 * lane.consecutive429) : 0;
        const until = now + delay + cushion;
        lane.readyAt = Math.max(lane.readyAt, until);
        if (lane.hasHeaders) {
            lane.remaining = 0;
            lane.resetAt = Math.max(lane.resetAt, until);
        } else if (freshWave) {
            lane.probed = true;
            const maxBucket = Math.max(1, pacing.dmConcurrency);
            if (lane.succeededInWindow > 0) {
                lane.learnedBurst = lane.learnedBurst == null
                    ? lane.succeededInWindow
                    : Math.min(lane.learnedBurst, lane.succeededInWindow);
                lane.window = Math.max(1, Math.min(maxBucket, lane.learnedBurst));
            } else {
                lane.window = Math.max(1, Math.floor(lane.window / 2));
                if (lane.learnedBurst != null && lane.learnedBurst > 1) lane.learnedBurst--;
            }
            lane.sentInWindow = 0;
            lane.succeededInWindow = 0;
            lane.cleanSince429 = 0;
        }
    }
    function onLaneDone(lane) {
        lane.inFlight = Math.max(0, lane.inFlight - 1);
    }

    async function ready(current, lane) {
        for (;;) {
            const now = performance.now();
            const until = Math.max(lane.readyAt - now, current.pausedUntil - now, globalDelay(current, now));
            // Never use another account's session to continue this job.
            if (store("UserStore")?.getCurrentUser?.()?.id !== current.me) current.stopped = true;
            if (until <= 0 || current.stopped) {
                if (current.rateLimitedUntil && now >= current.rateLimitedUntil) {
                    current.rateLimitedUntil = 0;
                    render();
                }
                return;
            }
            await wait(current, until);
        }
    }

    async function searchPage(current, maxId, overrides) {
        const { target, me } = current;
        const url = overrides?.url ?? (target.guildId ? `/guilds/${target.guildId}/messages/search` : `/channels/${target.channelId}/messages/search`);
        const query = { author_id: me, sort_by: "timestamp", sort_order: "desc", include_nsfw: true };
        if (overrides?.channelId) query.channel_id = overrides.channelId;
        else if (!overrides?.url && target.guildId && current.scope === "channel") query.channel_id = target.channelId;
        if (maxId) query.max_id = maxId;
        const lane = laneOf(current, `search:${url}`);
        let indexingAttempts = 0, rateLimitAttempts = 0;
        for (let attempt = 0; ; attempt++) {
            await ready(current, lane);
            if (current.stopped) return null;
            recordGlobalRequest(current, performance.now());
            let response;
            try { response = await window.Lowcord.RestAPI.get({ url, query, retries: 0 }); }
            catch (error) {
                if (error?.status === 429) {
                    if (++rateLimitAttempts > pacing.maxRateLimitRetries) throw error;
                    const delay = pause(current, error);
                    lane.readyAt = Math.max(lane.readyAt, performance.now() + delay);
                    continue;
                }
                if (error?.status === 403 || error?.status === 404) throw error;
                if (attempt < 3) { await wait(current, Math.max(100, pacing.search) * (attempt + 2)); continue; }
                throw error;
            }
            const remaining = header(response, "x-ratelimit-remaining"), reset = header(response, "x-ratelimit-reset-after");
            if (remaining !== null && reset !== null && remaining <= 0) {
                lane.readyAt = Math.max(lane.readyAt, performance.now() + reset * 1000);
            }
            // 202: Discord is still indexing this channel or server.
            if (response?.status === 202) {
                if (++indexingAttempts > pacing.maxIndexingAttempts) {
                    current.indexing = false;
                    current.searchIncomplete = true;
                    render();
                    return null;
                }
                current.indexing = true; render();
                const seconds = Number(response.body?.retry_after);
                await wait(current, Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : pacing.indexing);
                continue;
            }
            current.indexing = false;
            return response?.body ?? {};
        }
    }

    // History is authoritative for messages that haven't reached search yet.
    // Use the same REST client and back off on rate limits, including global ones.
    async function historyRequest(current, url, query) {
        const lane = laneOf(current, `history:${url}`);
        let rateLimitAttempts = 0;
        for (let attempt = 0; ; attempt++) {
            await ready(current, lane);
            if (current.stopped) return null;
            recordGlobalRequest(current, performance.now());
            try {
                const response = await window.Lowcord.RestAPI.get({ url, query, retries: 0 });
                const remaining = header(response, "x-ratelimit-remaining"), reset = header(response, "x-ratelimit-reset-after");
                if (remaining !== null && reset !== null) {
                    if (remaining <= 0) lane.readyAt = Math.max(lane.readyAt, performance.now() + reset * 1000);
                } else if (pacing.search > 0) {
                    lane.readyAt = Math.max(lane.readyAt, performance.now() + pacing.search);
                }
                return response.body;
            } catch (error) {
                if (error?.status === 429) {
                    if (++rateLimitAttempts > pacing.maxRateLimitRetries) throw error;
                    const delay = pause(current, error);
                    lane.readyAt = Math.max(lane.readyAt, performance.now() + delay);
                    continue;
                }
                if (error?.status === 403 || error?.status === 404) {
                    current.unchecked++;
                    return null;
                }
                if (attempt < 3) { await wait(current, Math.max(100, pacing.search) * (attempt + 2)); continue; }
                throw error;
            }
        }
    }

    // Single non-blocking delete attempt used by both the unified scheduler and nuke.
    // Returns: "done" (gone or skipped), "retry" (requeued after cooldown), "stopped", or throws fatal error.
    function extractOwnReactions(current, message) {
        const items = [];
        for (const reaction of message.reactions ?? []) {
            // Discord's documented own-reaction endpoint handles standard
            // reactions. Never claim unsupported super reactions were removed.
            if (reaction.me_burst) current.reactionsSkipped++;
            if (!reaction.me) continue;
            const emoji = reaction.emoji;
            if (!emoji?.name) { current.reactionsSkipped++; continue; }
            const encoded = encodeURIComponent(emoji.id ? `${emoji.name}:${emoji.id}` : emoji.name);
            items.push({ message, url: `/channels/${message.channel_id}/messages/${message.id}/reactions/${encoded}/@me` });
        }
        return items;
    }

    function recordOutcome(current, message, reactionUrl, gone) {
        if (!gone) {
            current.failedChannels.add(message.channel_id);
            verifiedHistory.delete(historyKey(current, message.channel_id));
        }
        if (reactionUrl) {
            if (gone) current.reactionsRemoved++; else current.reactionsSkipped++;
        } else {
            if (gone) current.deleted++; else current.skipped++;
            if (current.remaining > 0) current.remaining--;
        }
        render();
    }

    // Unified non-blocking event-driven scheduler for message deletions and reaction removals.
    // Rate-limited lanes immediately yield their slots to ready channels and age buckets.
    function createScheduler(current, maxLanes) {
        const queues = new Map();
        const inFlight = new Set();
        const roomWaiters = new Set();
        const idleWaiters = new Set();
        let buffered = 0;
        let failure = null;
        let pumpScheduled = false;
        let wakeSleeper = null;
        let cursor = 0;

        const notifyRoom = () => {
            if (roomWaiters.size && (current.stopped || failure || buffered < pacing.lookahead)) {
                for (const resolve of roomWaiters) resolve();
                roomWaiters.clear();
            }
            if (idleWaiters.size && !inFlight.size && (current.stopped || failure || buffered === 0)) {
                for (const resolve of idleWaiters) resolve();
                idleWaiters.clear();
            }
        };

        const cancelWake = () => {
            if (wakeSleeper) { wakeSleeper.cancel(); wakeSleeper = null; }
        };

        const enqueueTask = (task, front = false) => {
            if (!task.reactionUrl && current.unwritableChannels.has(task.message.channel_id)) {
                recordOutcome(current, task.message, null, false);
                task.onDone?.(false, task.message);
                return;
            }
            const laneKey = deleteLaneKeyFor(current, task.message.channel_id, task.message.id, task.reactionUrl, Date.now());
            let q = queues.get(laneKey);
            if (!q) queues.set(laneKey, q = []);
            if (front) q.unshift(task); else q.push(task);
            buffered++;
        };

        const drainUnwritable = channelId => {
            for (const [laneKey, q] of queues) {
                for (let i = q.length - 1; i >= 0; i--) {
                    const task = q[i];
                    if (!task.reactionUrl && task.message.channel_id === channelId) {
                        q.splice(i, 1);
                        buffered--;
                        recordOutcome(current, task.message, null, false);
                        task.onDone?.(false, task.message);
                    }
                }
                if (!q.length) queues.delete(laneKey);
            }
        };

        const schedulePump = () => {
            if (pumpScheduled) return;
            pumpScheduled = true;
            queueMicrotask(() => {
                pumpScheduled = false;
                pump();
            });
        };

        const dispatchTask = (laneKey, lane, task) => {
            const { message, reactionUrl } = task;
            const routeKey = routeKeyFor(message.channel_id, message.id, reactionUrl, Date.now());
            const sentAt = performance.now();
            onLaneDispatch(lane);
            recordGlobalRequest(current, sentAt);
            let work;
            work = (async () => {
                try {
                    const response = await window.Lowcord.RestAPI.del({
                        url: reactionUrl ?? `/channels/${message.channel_id}/messages/${message.id}`,
                        retries: 0,
                    });
                    onLaneSuccess(current, lane, routeKey, message.channel_id, response, performance.now());
                    current.failures = 0;
                    buffered--;
                    recordOutcome(current, message, reactionUrl, true);
                    task.onDone?.(true, message);
                } catch (error) {
                    const now = performance.now();
                    if (error?.status === 429) {
                        onLane429(current, lane, error, sentAt, now);
                        if (++task.rateLimitRetries > pacing.maxRateLimitRetries) {
                            buffered--;
                            failure ??= error;
                        } else if (!current.stopped) {
                            // Requeue without holding an in-flight slot during cooldown.
                            const targetKey = current.bucketMap.get(routeKey) ?? laneKey;
                            let q = queues.get(targetKey);
                            if (!q) queues.set(targetKey, q = []);
                            q.unshift(task);
                        } else {
                            buffered--;
                        }
                        return;
                    }
                    onLaneDone(lane);
                    if (error?.status === 404) {
                        current.failures = 0;
                        buffered--;
                        recordOutcome(current, message, reactionUrl, true);
                        task.onDone?.(true, message);
                        return;
                    }
                    const code = bodyOf(error).code;
                    if (!reactionUrl && channelSkipCodes.has(code)) {
                        current.failures = 0;
                        current.unwritableChannels.add(message.channel_id);
                        buffered--;
                        recordOutcome(current, message, null, false);
                        task.onDone?.(false, message);
                        drainUnwritable(message.channel_id);
                        return;
                    }
                    if (skipCodes.has(code) || error?.status === 403) {
                        current.failures = 0;
                        buffered--;
                        recordOutcome(current, message, reactionUrl, false);
                        task.onDone?.(false, message);
                        return;
                    }
                    if (++task.retries <= 2 && !current.stopped) {
                        lane.readyAt = Math.max(lane.readyAt, now + 500 * task.retries);
                        const targetKey = current.bucketMap.get(routeKey) ?? laneKey;
                        let q = queues.get(targetKey);
                        if (!q) queues.set(targetKey, q = []);
                        q.unshift(task);
                        return;
                    }
                    console.warn("[lowcord] Bulk delete:", error);
                    buffered--;
                    if (++current.failures >= 5) failure ??= error;
                    else {
                        recordOutcome(current, message, reactionUrl, false);
                        task.onDone?.(false, message);
                    }
                } finally {
                    inFlight.delete(work);
                    notifyRoom();
                    if (!current.stopped && !failure && queues.size) schedulePump();
                }
            })();
            inFlight.add(work);
        };

        const pump = () => {
            cancelWake();
            if (current.stopped || failure) { notifyRoom(); return; }
            if (store("UserStore")?.getCurrentUser?.()?.id !== current.me) {
                current.stopped = true;
                notifyRoom();
                return;
            }
            const limit = Math.max(1, maxLanes());
            const maxBucket = Math.max(1, pacing.dmConcurrency);
            let nextReadyAt = Infinity;
            const now = performance.now();

            if (current.pausedUntil > now) {
                nextReadyAt = Math.min(nextReadyAt, current.pausedUntil);
            } else {
                if (current.rateLimitedUntil && now >= current.rateLimitedUntil) {
                    current.rateLimitedUntil = 0;
                    render();
                }
                const keys = [...queues.keys()];
                const n = keys.length;
                if (n > 0) {
                    let progressed = true;
                    while (progressed && inFlight.size < limit && !current.stopped && !failure) {
                        progressed = false;
                        const t = performance.now();
                        const gDelay = globalDelay(current, t);
                        if (gDelay > 0) {
                            nextReadyAt = Math.min(nextReadyAt, t + gDelay);
                            break;
                        }
                        const activeKeys = [...queues.keys()];
                        const count = activeKeys.length;
                        if (!count) break;
                        for (let step = 0; step < count && inFlight.size < limit; step++) {
                            const laneKey = activeKeys[(cursor + step) % count];
                            const q = queues.get(laneKey);
                            if (!q || !q.length) { queues.delete(laneKey); continue; }
                            const gCheck = globalDelay(current, performance.now());
                            if (gCheck > 0) {
                                nextReadyAt = Math.min(nextReadyAt, performance.now() + gCheck);
                                progressed = false;
                                break;
                            }
                            const lane = laneOf(current, laneKey);
                            const cap = laneCapacity(lane, performance.now(), maxBucket);
                            if (cap <= 0) {
                                const waitUntil = Math.max(lane.readyAt, lane.resetAt);
                                if (waitUntil > performance.now()) nextReadyAt = Math.min(nextReadyAt, waitUntil);
                                continue;
                            }
                            const task = q.shift();
                            if (!q.length) queues.delete(laneKey);
                            if (!task.reactionUrl && current.unwritableChannels.has(task.message.channel_id)) {
                                buffered--;
                                recordOutcome(current, task.message, null, false);
                                task.onDone?.(false, task.message);
                                progressed = true;
                                continue;
                            }
                            dispatchTask(laneKey, lane, task);
                            progressed = true;
                        }
                        if (count > 0) cursor = (cursor + 1) % count;
                    }
                }
            }

            if (!current.stopped && !failure && queues.size && Number.isFinite(nextReadyAt)) {
                const delay = Math.max(1, nextReadyAt - performance.now());
                const sleeper = sleep(current, delay);
                wakeSleeper = sleeper;
                sleeper.promise.then(() => {
                    if (wakeSleeper !== sleeper) return;
                    wakeSleeper = null;
                    if (!current.stopped && !failure) pump();
                    else notifyRoom();
                });
            }
            notifyRoom();
        };

        const stopWake = () => { cancelWake(); notifyRoom(); };
        current.stopHooks.add(stopWake);

        return {
            async addMessages(messages, onDone) {
                while (!current.stopped && !failure && buffered && buffered + messages.length > pacing.lookahead) {
                    await new Promise(resolve => roomWaiters.add(resolve));
                }
                if (failure) throw failure;
                if (current.stopped) return;
                for (const message of messages) {
                    enqueueTask({ message, reactionUrl: null, onDone, retries: 0, rateLimitRetries: 0 });
                }
                pump();
            },
            async addReactions(items) {
                while (!current.stopped && !failure && buffered && buffered + items.length > pacing.lookahead) {
                    await new Promise(resolve => roomWaiters.add(resolve));
                }
                if (failure) throw failure;
                if (current.stopped) return;
                for (const item of items) {
                    enqueueTask({ message: item.message, reactionUrl: item.url, onDone: null, retries: 0, rateLimitRetries: 0 });
                }
                pump();
            },
            addImmediateReactions(items) {
                if (current.stopped || failure) return;
                for (const item of items) {
                    enqueueTask({ message: item.message, reactionUrl: item.url, onDone: null, retries: 0, rateLimitRetries: 0 }, true);
                }
                pump();
            },
            async drain() {
                while (inFlight.size || (!current.stopped && !failure && buffered > 0)) {
                    if (inFlight.size && (current.stopped || failure)) {
                        await Promise.allSettled([...inFlight]);
                        break;
                    }
                    await new Promise(resolve => idleWaiters.add(resolve));
                }
                if (failure) throw failure;
            },
            async finish(error) {
                failure ??= error;
                if (failure || current.stopped) cancelWake();
                while (inFlight.size || (!current.stopped && !failure && buffered > 0)) {
                    if (inFlight.size && (current.stopped || failure)) {
                        await Promise.allSettled([...inFlight]);
                        break;
                    }
                    await new Promise(resolve => idleWaiters.add(resolve));
                }
                cancelWake();
                current.stopHooks.delete(stopWake);
                if (inFlight.size) await Promise.allSettled([...inFlight]);
                if (failure) throw failure;
            },
            pending() { return buffered; },
            hasError() { return Boolean(failure); },
        };
    }

    // Don't finish a job while another channel still has requests in flight.
    async function inParallel(queue, work) {
        const results = await Promise.allSettled(Array.from({ length: Math.min(Math.max(1, pacing.lanes), queue.length) }, work));
        const failure = results.find(result => result.status === "rejected");
        if (failure) throw failure.reason;
    }

    async function recentHistory(current, newest, seen, scheduler) {
        current.phase = "history";
        current.remaining = 0;
        render();
        const channels = new Set([current.target.channelId, ...newest.keys()]);
        const channelLastMessage = new Map();
        const recordLastMessage = (id, lastId) => {
            if (lastId === null || (typeof lastId === "string" && /^\d+$/.test(lastId))) {
                channelLastMessage.set(id, lastId);
            }
        };
        if (current.scope === "server") {
            const guild = current.target.guildId;
            const [listed, active] = await Promise.all([
                historyRequest(current, `/guilds/${guild}/channels`),
                historyRequest(current, `/guilds/${guild}/threads/active`),
            ]);
            if (current.stopped) return;
            for (const channel of [...(listed ?? []), ...(active?.threads ?? [])]) {
                // Categories, forums and media containers have no message history.
                if (![0, 2, 5, 10, 11, 12, 13].includes(channel.type)) continue;
                if (!canReadChannel(channel.id)) continue;
                channels.add(channel.id);
                if ("last_message_id" in channel) recordLastMessage(channel.id, channel.last_message_id);
            }
        }
        for (const id of channels) {
            if (!channelLastMessage.has(id)) {
                const stored = store("ChannelStore")?.getChannel?.(id);
                if (stored && "last_message_id" in stored) recordLastMessage(id, stored.last_message_id);
            }
        }
        current.remaining = 0;
        const queue = [...channels];
        current.historyTotal = queue.length;
        render();
        const recentWindowShift = BigInt(pacing.recentWindowMs) << 22n;
        const beforeId = BigInt(current.before);
        const recentCutoff = beforeId > recentWindowShift ? beforeId - recentWindowShift : 0n;
        const useRecencyCutoff = !current.reactions && !current.searchIncomplete;
        const fullWalkCandidates = [];

        await inParallel(queue, async () => {
            while (queue.length && !current.stopped && !scheduler.hasError()) {
                const channelId = queue.shift(), key = historyKey(current, channelId);
                const checkpoint = verifiedHistory.get(key);
                const boundary = current.reactions ? null : checkpoint ?? newest.get(channelId);
                const lastMessageId = channelLastMessage.has(channelId) ? channelLastMessage.get(channelId) : undefined;
                // Skip channels that are provably empty or have no messages newer than our cutoff.
                if (lastMessageId === null
                    || (lastMessageId && boundary && BigInt(lastMessageId) <= BigInt(boundary))
                    || (lastMessageId && useRecencyCutoff && isRealSnowflake(lastMessageId) && BigInt(lastMessageId) <= recentCutoff)) {
                    current.historyDone++;
                    render();
                    continue;
                }
                let before = current.before, checked = true, hadMessages = false, cutShort = false;
                while (!current.stopped && !scheduler.hasError()) {
                    const page = await historyRequest(current, `/channels/${channelId}/messages`, { limit: 100, before });
                    if (page === null || current.stopped) { checked = false; break; }
                    if (!Array.isArray(page)) throw new Error("Unexpected channel history response");
                    if (!page.length) break;
                    hadMessages = true;
                    current.historyScanned += page.length;
                    render();
                    const reactionItems = [];
                    const fresh = [];
                    for (const message of page) {
                        if (!message?.id) continue;
                        const msgId = BigInt(message.id);
                        if (msgId >= beforeId) continue;
                        const isOwn = message.author?.id === current.me;
                        if (isOwn && (!boundary || msgId > BigInt(boundary)) && !seen.has(message.id)) {
                            seen.add(message.id);
                            fresh.push(message);
                        } else if (current.reactions && message.reactions?.length && !isOwn) {
                            reactionItems.push(...extractOwnReactions(current, message));
                        } else if (current.reactions && message.reactions?.length && isOwn && seen.has(message.id) && current.failedChannels.has(channelId)) {
                            reactionItems.push(...extractOwnReactions(current, message));
                        }
                    }
                    if (reactionItems.length) {
                        current.scanningReactions = true;
                        render();
                        await scheduler.addReactions(reactionItems);
                    }
                    if (fresh.length) {
                        await scheduler.addMessages(fresh, current.reactions ? (gone, msg) => {
                            if (gone === false && msg?.reactions?.length) {
                                current.scanningReactions = true;
                                render();
                                scheduler.addImmediateReactions(extractOwnReactions(current, msg));
                            }
                        } : null);
                    }
                    const oldest = page.reduce((id, message) => BigInt(message.id) < BigInt(id) ? message.id : id, page[0].id);
                    // Search already covered indexed history; stop once we reach
                    // the boundary or pass the recent unindexed window.
                    const reachedRecent = useRecencyCutoff && isRealSnowflake(oldest) && BigInt(oldest) <= recentCutoff;
                    if (reachedRecent) cutShort = true;
                    if (page.length < 100 || (boundary && BigInt(oldest) <= BigInt(boundary)) || reachedRecent) break;
                    if (before && BigInt(oldest) >= BigInt(before)) throw new Error("Channel history did not advance");
                    before = oldest;
                }
                if (checked && hadMessages && !cutShort && !current.stopped && (!boundary || checkpoint) && !current.reactions) {
                    fullWalkCandidates.push({ channelId, key });
                }
                if (checked && !current.stopped) current.historyDone++;
                render();
            }
        });
        return fullWalkCandidates;
    }

    function describeDm(channel, me) {
        const userStore = store("UserStore");
        const rawRecipients = Array.isArray(channel.rawRecipients) && channel.rawRecipients.length
            ? channel.rawRecipients : Array.isArray(channel.recipients) ? channel.recipients : [];
        const recipients = [];
        for (const entry of rawRecipients) {
            const id = typeof entry === "string" ? entry : entry?.id;
            if (!id || id === me) continue;
            const user = typeof entry === "object" && entry ? entry : userStore?.getUser?.(id);
            const display = user?.globalName || user?.global_name || user?.username || "Unknown user";
            const handle = user?.username || "";
            recipients.push({ id, display, handle });
        }
        const isGroup = channel.type === 3 || recipients.length > 1;
        const recipientId = !isGroup && recipients.length === 1 ? recipients[0].id : null;
        const label = channel.name || recipients.map(r => r.display).join(", ") || "Direct message";
        const sublabel = isGroup
            ? (recipients.length > 1 ? `Group DM · ${recipients.length + 1} members` : "Group DM")
            : (recipients[0]?.handle && recipients[0].handle !== label ? `@${recipients[0].handle}` : "Direct message");
        const searchText = [label, ...recipients.flatMap(r => [r.display, r.handle])].join(" ").toLowerCase();
        return { isGroup, recipientId, label, sublabel, searchText };
    }

    function mergeDmRecord(channels, channel, me, prefer = false) {
        if (!channel?.id || channel.guild_id) return;
        if (channel.type != null && channel.type !== 1 && channel.type !== 3) return;
        const lastId = "last_message_id" in channel ? channel.last_message_id
            : "lastMessageId" in channel ? channel.lastMessageId : undefined;
        const validLast = lastId === null || (typeof lastId === "string" && /^\d+$/.test(lastId));
        const info = describeDm(channel, me);
        const existing = channels.get(channel.id);
        if (!existing) {
            channels.set(channel.id, { id: channel.id, lastMessageId: validLast ? lastId : undefined, ...info });
            return;
        }
        if (validLast) {
            const prev = existing.lastMessageId;
            if (prefer || prev === undefined || (prev === null && lastId !== null)
                || (prev && lastId && BigInt(lastId) > BigInt(prev))) {
                existing.lastMessageId = lastId;
            }
        }
        if (!existing.recipientId && info.recipientId) existing.recipientId = info.recipientId;
        if ((existing.label === "Direct message" || prefer) && info.label !== "Direct message") {
            existing.label = info.label;
            existing.sublabel = info.sublabel;
            existing.searchText = info.searchText;
        }
        if (info.isGroup) existing.isGroup = true;
    }

    function sortDms(channels) {
        const score = lastId => {
            if (!lastId) return -1n;
            try { return BigInt(lastId); } catch { return 0n; }
        };
        return [...channels.values()].sort((a, b) => {
            const sa = score(a.lastMessageId), sb = score(b.lastMessageId);
            return sb > sa ? 1 : sb < sa ? -1 : 0;
        });
    }

    function collectLocalDms(me, target) {
        const channels = new Map();
        const channelStore = store("ChannelStore");
        for (const channel of channelStore?.getSortedPrivateChannels?.() ?? []) mergeDmRecord(channels, channel, me);
        for (const channel of Object.values(channelStore?.getMutablePrivateChannels?.() ?? {})) mergeDmRecord(channels, channel, me);
        for (const id of store("PrivateChannelSortStore")?.getPrivateChannelIds?.() ?? []) {
            const channel = channelStore?.getChannel?.(id);
            if (channel) mergeDmRecord(channels, channel, me);
        }
        if (target?.channelId && !target.guildId) {
            const stored = channelStore?.getChannel?.(target.channelId);
            mergeDmRecord(channels, stored ?? { id: target.channelId, type: 1 }, me);
        }
        return channels;
    }

    async function collectDmChannels(current) {
        const channels = new Map();
        const listed = await historyRequest(current, "/users/@me/channels");
        if (current.stopped) return [];
        if (Array.isArray(listed)) {
            for (const channel of listed) mergeDmRecord(channels, channel, current.me, true);
        }
        for (const dm of collectLocalDms(current.me, current.target).values()) {
            mergeDmRecord(channels, {
                id: dm.id,
                type: dm.isGroup ? 3 : 1,
                last_message_id: dm.lastMessageId,
                name: dm.isGroup ? dm.label : "",
                recipients: dm.recipientId ? [dm.recipientId] : [],
            }, current.me);
            const merged = channels.get(dm.id);
            if (merged && merged.label === "Direct message" && dm.label !== "Direct message") {
                merged.label = dm.label;
                merged.sublabel = dm.sublabel;
                merged.searchText = dm.searchText;
            }
        }
        let result = sortDms(channels);
        if (current.includeChannelIds) {
            result = result.filter(dm => current.includeChannelIds.has(dm.id));
            // Also include any explicitly requested channel IDs not returned by the list.
            for (const id of current.includeChannelIds) {
                if (!channels.has(id)) {
                    const stored = store("ChannelStore")?.getChannel?.(id);
                    const info = describeDm(stored ?? { id, type: 1 }, current.me);
                    result.push({ id, lastMessageId: undefined, ...info });
                }
            }
        } else if (current.excludeChannelIds) {
            result = result.filter(dm => !current.excludeChannelIds.has(dm.id));
        }
        return result;
    }

    async function blockUser(current, recipientId) {
        if (!recipientId || current.stopped) return null;
        if (store("RelationshipStore")?.isBlocked?.(recipientId)) return "already";
        const lane = laneOf(current, "block");
        let rateLimitAttempts = 0;
        for (let attempt = 0; ; attempt++) {
            await ready(current, lane);
            if (current.stopped) return null;
            recordGlobalRequest(current, performance.now());
            try {
                const response = await window.Lowcord.RestAPI.put({
                    url: `/users/@me/relationships/${recipientId}`,
                    body: { type: 2 },
                    retries: 0,
                });
                const remaining = header(response, "x-ratelimit-remaining"), resetAfter = header(response, "x-ratelimit-reset-after");
                if (remaining !== null && resetAfter !== null && remaining <= 0) {
                    lane.readyAt = Math.max(lane.readyAt, performance.now() + resetAfter * 1000);
                }
                return true;
            } catch (error) {
                if (error?.status === 429) {
                    if (++rateLimitAttempts > pacing.maxRateLimitRetries) throw error;
                    const until = performance.now() + pause(current, error);
                    lane.readyAt = Math.max(lane.readyAt, until);
                    continue;
                }
                if (error?.status === 400 || error?.status === 403 || error?.status === 404) return false;
                if (attempt < 2) { await wait(current, 500 * (attempt + 1)); continue; }
                return false;
            }
        }
    }

    // Nuke: overlaps discovery, age-bucketed message deletes, reaction removals
    // and optional post-DM blocks across up to `nukeActiveDms` ready DMs under
    // the sliding-window global budget. When reactions are off, uses search-first
    // per DM to skip other people's messages and empty DMs in a single request.
    async function runNuke(current) {
        current.phase = "discover";
        render();
        const allDms = await collectDmChannels(current);
        if (current.stopped) return;
        current.phase = "nuke";
        current.historyTotal = allDms.length;
        render();

        const pending = [];
        const beforeBig = BigInt(current.before);
        const recentWindowShift = BigInt(pacing.recentWindowMs) << 22n;
        const recentCutoff = beforeBig > recentWindowShift ? beforeBig - recentWindowShift : 0n;
        const createDmState = (dmInfo, exhausted, boundary) => ({
            id: dmInfo.id,
            recipientId: dmInfo.recipientId,
            lastMessageId: dmInfo.lastMessageId,
            before: current.before,
            boundary,
            historyBoundary: boundary,
            useRecencyCutoff: false,
            fetchMode: current.reactions ? "history" : "search",
            searchMaxId: current.before,
            searchIndexing: 0,
            newestSearchId: null,
            usedSearch: false,
            exhausted,
            fetching: false,
            inFlightDeletes: 0,
            inFlightReactions: 0,
            blocking: false,
            blocked: false,
            hadMessages: false,
            failed: false,
            seen: new Set(),
            messageQueues: new Map(),
            queuedMessages: 0,
            reactions: [],
        });

        for (const dmInfo of allDms) {
            const { id, lastMessageId, recipientId } = dmInfo;
            const needsBlock = current.blockAfter && Boolean(recipientId);
            if (lastMessageId === null) {
                if (needsBlock) pending.push(createDmState(dmInfo, true, null));
                else current.historyDone++;
                continue;
            }
            const key = historyKey(current, id);
            const checkpoint = current.reactions ? null : verifiedHistory.get(key);
            if (lastMessageId && checkpoint && BigInt(lastMessageId) <= BigInt(checkpoint)) {
                if (needsBlock) pending.push(createDmState(dmInfo, true, checkpoint));
                else current.historyDone++;
                continue;
            }
            pending.push(createDmState(dmInfo, false, checkpoint ?? null));
        }
        render();
        if (!pending.length) return;

        const active = [];
        const inFlight = new Set();
        let failure;
        let cursor = 0;

        const enqueueDmMessage = (dm, task, front = false) => {
            const laneKey = deleteLaneKeyFor(current, dm.id, task.message.id, null, Date.now());
            let q = dm.messageQueues.get(laneKey);
            if (!q) dm.messageQueues.set(laneKey, q = []);
            if (front) q.unshift(task); else q.push(task);
            dm.queuedMessages++;
        };

        const refill = () => {
            while (active.length < pacing.nukeActiveDms && pending.length) {
                active.push(pending.shift());
            }
        };

        const needsFinalBlock = dm => current.blockAfter && !dm.failed && !dm.blocked && Boolean(dm.recipientId);

        const cleanupCompleted = () => {
            for (let i = active.length - 1; i >= 0; i--) {
                const dm = active[i];
                if (dm.exhausted && !dm.fetching && dm.inFlightDeletes === 0 && dm.inFlightReactions === 0 && !dm.blocking
                    && dm.queuedMessages === 0 && !dm.reactions.length
                    && (current.stopped || !needsFinalBlock(dm))) {
                    active.splice(i, 1);
                    if (!dm.failed && !current.stopped) {
                        if (dm.hadMessages && !dm.usedSearch && !current.reactions && !current.failedChannels.has(dm.id)) {
                            const key = historyKey(current, dm.id);
                            verifiedHistory.delete(key);
                            verifiedHistory.set(key, idBefore(current.before));
                            if (verifiedHistory.size > 1000) verifiedHistory.delete(verifiedHistory.keys().next().value);
                        }
                        current.historyDone++;
                        render();
                    }
                }
            }
            refill();
        };

        const launch = fn => {
            let promise;
            promise = (async () => {
                try { await fn(); }
                catch (error) { failure ??= error; }
                finally { inFlight.delete(promise); }
            })();
            inFlight.add(promise);
        };

        const dispatchNukeDelete = (dm, laneKey, lane, task) => {
            const { message, reactionUrl } = task;
            const routeKey = routeKeyFor(dm.id, message.id, reactionUrl, Date.now());
            const sentAt = performance.now();
            onLaneDispatch(lane);
            recordGlobalRequest(current, sentAt);
            if (reactionUrl) dm.inFlightReactions++; else dm.inFlightDeletes++;
            launch(async () => {
                try {
                    const response = await window.Lowcord.RestAPI.del({
                        url: reactionUrl ?? `/channels/${dm.id}/messages/${message.id}`,
                        retries: 0,
                    });
                    onLaneSuccess(current, lane, routeKey, dm.id, response, performance.now());
                    current.failures = 0;
                    recordOutcome(current, message, reactionUrl, true);
                } catch (error) {
                    const now = performance.now();
                    if (error?.status === 429) {
                        onLane429(current, lane, error, sentAt, now);
                        if (++task.rateLimitRetries > pacing.maxRateLimitRetries) throw error;
                        if (!current.stopped) {
                            if (reactionUrl) dm.reactions.unshift(task);
                            else enqueueDmMessage(dm, task, true);
                        }
                        return;
                    }
                    onLaneDone(lane);
                    if (error?.status === 404) {
                        current.failures = 0;
                        recordOutcome(current, message, reactionUrl, true);
                        return;
                    }
                    const code = bodyOf(error).code;
                    if (!reactionUrl && channelSkipCodes.has(code)) {
                        current.failures = 0;
                        current.unwritableChannels.add(dm.id);
                        recordOutcome(current, message, null, false);
                        if (current.reactions && message.reactions?.length) {
                            for (const item of extractOwnReactions(current, message)) {
                                dm.reactions.push({ message: item.message, reactionUrl: item.url, retries: 0, rateLimitRetries: 0 });
                            }
                            render();
                        }
                        return;
                    }
                    if (skipCodes.has(code) || error?.status === 403) {
                        current.failures = 0;
                        recordOutcome(current, message, reactionUrl, false);
                        if (!reactionUrl && current.reactions && message.reactions?.length) {
                            for (const item of extractOwnReactions(current, message)) {
                                dm.reactions.push({ message: item.message, reactionUrl: item.url, retries: 0, rateLimitRetries: 0 });
                            }
                            render();
                        }
                        return;
                    }
                    if (++task.retries <= 2 && !current.stopped) {
                        lane.readyAt = Math.max(lane.readyAt, now + 500 * task.retries);
                        if (reactionUrl) dm.reactions.unshift(task);
                        else enqueueDmMessage(dm, task, true);
                        return;
                    }
                    console.warn("[lowcord] Bulk delete:", error);
                    if (++current.failures >= 5) throw error;
                    recordOutcome(current, message, reactionUrl, false);
                } finally {
                    if (reactionUrl) dm.inFlightReactions--; else dm.inFlightDeletes--;
                }
            });
        };

        refill();

        while (!current.stopped && !failure) {
            if (store("UserStore")?.getCurrentUser?.()?.id !== current.me) {
                current.stopped = true;
                break;
            }
            cleanupCompleted();
            if (!active.length && !inFlight.size) break;

            const now = performance.now();
            let nextReadyAt = Infinity;
            let dispatched = false;
            const maxLanes = Math.max(1, pacing.nukeLanes);
            const maxBucket = Math.max(1, pacing.dmConcurrency);

            if (current.pausedUntil > now) {
                nextReadyAt = Math.min(nextReadyAt, current.pausedUntil);
            } else {
                const gWait = globalDelay(current, now);
                if (gWait > 0) {
                    nextReadyAt = Math.min(nextReadyAt, now + gWait);
                } else {
                    if (current.rateLimitedUntil && now >= current.rateLimitedUntil) {
                        current.rateLimitedUntil = 0;
                        render();
                    }

                    const n = active.length;
                    for (let step = 0; step < n && inFlight.size < maxLanes; step++) {
                        const dm = active[(cursor + step) % n];

                        // 1) Age-bucketed message deletes for this DM
                        if (dm.queuedMessages > 0 && inFlight.size < maxLanes) {
                            if (current.unwritableChannels.has(dm.id)) {
                                let skipped = 0;
                                for (const q of dm.messageQueues.values()) skipped += q.length;
                                dm.messageQueues.clear();
                                dm.queuedMessages = 0;
                                current.skipped += skipped;
                                current.failedChannels.add(dm.id);
                                render();
                                dispatched = true;
                            } else {
                                for (const [laneKey, q] of dm.messageQueues) {
                                    if (inFlight.size >= maxLanes) break;
                                    if (!q.length) { dm.messageQueues.delete(laneKey); continue; }
                                    const t = performance.now();
                                    const gw = globalDelay(current, t);
                                    if (gw > 0) { nextReadyAt = Math.min(nextReadyAt, t + gw); break; }
                                    const lane = laneOf(current, laneKey);
                                    const cap = laneCapacity(lane, t, maxBucket);
                                    if (cap <= 0) {
                                        const waitUntil = Math.max(lane.readyAt, lane.resetAt);
                                        if (waitUntil > t) nextReadyAt = Math.min(nextReadyAt, waitUntil);
                                        continue;
                                    }
                                    const count = Math.min(cap, maxLanes - inFlight.size, q.length);
                                    for (let k = 0; k < count; k++) {
                                        const gw2 = globalDelay(current, performance.now());
                                        if (gw2 > 0) { nextReadyAt = Math.min(nextReadyAt, performance.now() + gw2); break; }
                                        const task = q.shift();
                                        dm.queuedMessages--;
                                        dispatched = true;
                                        dispatchNukeDelete(dm, laneKey, lane, task);
                                    }
                                    if (!q.length) dm.messageQueues.delete(laneKey);
                                }
                            }
                        }

                        // 2) Reaction removals for this DM (independent rate-limit bucket)
                        if (current.reactions && dm.reactions.length && inFlight.size < maxLanes) {
                            const t = performance.now();
                            const gw = globalDelay(current, t);
                            if (gw > 0) {
                                nextReadyAt = Math.min(nextReadyAt, t + gw);
                            } else {
                                const rxLane = laneOf(current, `reaction:${dm.id}`);
                                const cap = laneCapacity(rxLane, t, maxBucket);
                                if (cap > 0) {
                                    const count = Math.min(cap, maxLanes - inFlight.size, dm.reactions.length);
                                    for (let k = 0; k < count; k++) {
                                        const gw2 = globalDelay(current, performance.now());
                                        if (gw2 > 0) { nextReadyAt = Math.min(nextReadyAt, performance.now() + gw2); break; }
                                        const task = dm.reactions.shift();
                                        dispatched = true;
                                        dispatchNukeDelete(dm, rxLane.key, rxLane, task);
                                    }
                                } else {
                                    const waitUntil = Math.max(rxLane.readyAt, rxLane.resetAt);
                                    if (waitUntil > t) nextReadyAt = Math.min(nextReadyAt, waitUntil);
                                }
                            }
                        }

                        // 3) Prefetch next page (search-first when reactions are off, history walk when on)
                        if (!dm.exhausted && !dm.fetching && dm.queuedMessages < 50 && dm.reactions.length < 50
                            && inFlight.size < maxLanes) {
                            const t = performance.now();
                            const gw = globalDelay(current, t);
                            if (gw > 0) {
                                nextReadyAt = Math.min(nextReadyAt, t + gw);
                            } else if (dm.fetchMode === "search") {
                                const searchUrl = `/channels/${dm.id}/messages/search`;
                                const searchLane = laneOf(current, `search:${searchUrl}`);
                                if (searchLane.readyAt <= t) {
                                    dm.fetching = true;
                                    dispatched = true;
                                    recordGlobalRequest(current, t);
                                    launch(async () => {
                                        try {
                                            const response = await window.Lowcord.RestAPI.get({
                                                url: searchUrl,
                                                query: { author_id: current.me, sort_by: "timestamp", sort_order: "desc", include_nsfw: true, max_id: dm.searchMaxId },
                                                retries: 0,
                                            });
                                            const rem = header(response, "x-ratelimit-remaining"), rst = header(response, "x-ratelimit-reset-after");
                                            if (rem !== null && rst !== null && rem <= 0) {
                                                searchLane.readyAt = Math.max(searchLane.readyAt, performance.now() + rst * 1000);
                                            }
                                            if (current.stopped) return;
                                            if (response?.status === 202) {
                                                if (++dm.searchIndexing <= 2) {
                                                    const sec = Number(response.body?.retry_after);
                                                    searchLane.readyAt = Math.max(searchLane.readyAt, performance.now() + (Number.isFinite(sec) && sec > 0 ? sec * 1000 : pacing.indexing));
                                                } else {
                                                    dm.fetchMode = "history";
                                                }
                                                return;
                                            }
                                            if (!Array.isArray(response?.body?.messages)) {
                                                dm.fetchMode = "history";
                                                return;
                                            }
                                            dm.usedSearch = true;
                                            const page = response.body.messages.flat()
                                                .filter(m => m?.author?.id === current.me && m.id && BigInt(m.id) < beforeBig)
                                                .sort((a, b) => (BigInt(b.id) > BigInt(a.id) ? 1 : BigInt(b.id) < BigInt(a.id) ? -1 : 0));
                                            if (!page.length) {
                                                const recentBoundary = dm.newestSearchId && (!dm.boundary || BigInt(dm.newestSearchId) > BigInt(dm.boundary))
                                                    ? dm.newestSearchId : dm.boundary;
                                                if (dm.lastMessageId === null
                                                    || (dm.lastMessageId && recentBoundary && BigInt(dm.lastMessageId) <= BigInt(recentBoundary))
                                                    || (dm.lastMessageId && isRealSnowflake(dm.lastMessageId) && BigInt(dm.lastMessageId) <= recentCutoff)) {
                                                    dm.exhausted = true;
                                                } else {
                                                    dm.fetchMode = "history";
                                                    dm.historyBoundary = recentBoundary;
                                                    dm.useRecencyCutoff = true;
                                                }
                                                return;
                                            }
                                            dm.hadMessages = true;
                                            current.historyScanned += page.length;
                                            if (!dm.newestSearchId || BigInt(page[0].id) > BigInt(dm.newestSearchId)) {
                                                dm.newestSearchId = page[0].id;
                                            }
                                            for (const message of page) {
                                                if (dm.seen.has(message.id)) continue;
                                                const msgId = BigInt(message.id);
                                                if (dm.boundary && msgId <= BigInt(dm.boundary)) continue;
                                                dm.seen.add(message.id);
                                                enqueueDmMessage(dm, { message, reactionUrl: null, retries: 0, rateLimitRetries: 0 });
                                            }
                                            render();
                                            const oldest = page[page.length - 1].id;
                                            const next = idBefore(oldest);
                                            if ((dm.boundary && BigInt(oldest) <= BigInt(dm.boundary)) || BigInt(next) >= BigInt(dm.searchMaxId)) {
                                                const recentBoundary = dm.newestSearchId && (!dm.boundary || BigInt(dm.newestSearchId) > BigInt(dm.boundary))
                                                    ? dm.newestSearchId : dm.boundary;
                                                if (dm.lastMessageId === null
                                                    || (dm.lastMessageId && recentBoundary && BigInt(dm.lastMessageId) <= BigInt(recentBoundary))
                                                    || (dm.lastMessageId && isRealSnowflake(dm.lastMessageId) && BigInt(dm.lastMessageId) <= recentCutoff)) {
                                                    dm.exhausted = true;
                                                } else {
                                                    dm.fetchMode = "history";
                                                    dm.historyBoundary = recentBoundary;
                                                    dm.useRecencyCutoff = true;
                                                }
                                            } else {
                                                dm.searchMaxId = next;
                                            }
                                        } catch (error) {
                                            if (error?.status === 429) {
                                                const delay = pause(current, error);
                                                searchLane.readyAt = Math.max(searchLane.readyAt, performance.now() + delay);
                                            } else {
                                                // Fall back cleanly to history walk on unsupported or failed search.
                                                dm.fetchMode = "history";
                                            }
                                        } finally {
                                            dm.fetching = false;
                                        }
                                    });
                                } else {
                                    nextReadyAt = Math.min(nextReadyAt, searchLane.readyAt);
                                }
                            } else {
                                const histLane = laneOf(current, `history:/channels/${dm.id}/messages`);
                                if (histLane.readyAt <= t) {
                                    dm.fetching = true;
                                    dispatched = true;
                                    recordGlobalRequest(current, t);
                                    launch(async () => {
                                        try {
                                            const response = await window.Lowcord.RestAPI.get({
                                                url: `/channels/${dm.id}/messages`,
                                                query: { limit: 100, before: dm.before },
                                                retries: 0,
                                            });
                                            const rem = header(response, "x-ratelimit-remaining"), rst = header(response, "x-ratelimit-reset-after");
                                            if (rem !== null && rst !== null) {
                                                if (rem <= 0) histLane.readyAt = Math.max(histLane.readyAt, performance.now() + rst * 1000);
                                            } else if (pacing.search > 0) {
                                                histLane.readyAt = Math.max(histLane.readyAt, performance.now() + pacing.search);
                                            }
                                            if (current.stopped) return;
                                            const page = response.body;
                                            if (!Array.isArray(page)) throw new Error("Unexpected channel history response");
                                            if (!page.length) { dm.exhausted = true; return; }
                                            dm.hadMessages = true;
                                            current.historyScanned += page.length;
                                            for (const message of page) {
                                                if (!message?.id || dm.seen.has(message.id)) continue;
                                                dm.seen.add(message.id);
                                                const msgId = BigInt(message.id);
                                                if (msgId >= beforeBig) continue;
                                                if (message.author?.id === current.me) {
                                                    if (!dm.historyBoundary || msgId > BigInt(dm.historyBoundary)) {
                                                        enqueueDmMessage(dm, { message, reactionUrl: null, retries: 0, rateLimitRetries: 0 });
                                                    }
                                                } else if (current.reactions && message.reactions?.length) {
                                                    for (const item of extractOwnReactions(current, message)) {
                                                        dm.reactions.push({ message: item.message, reactionUrl: item.url, retries: 0, rateLimitRetries: 0 });
                                                    }
                                                }
                                            }
                                            render();
                                            const oldest = page.reduce((id, message) => BigInt(message.id) < BigInt(id) ? message.id : id, page[0].id);
                                            const reachedRecent = dm.useRecencyCutoff && isRealSnowflake(oldest) && BigInt(oldest) <= recentCutoff;
                                            if (page.length < 100 || (dm.historyBoundary && BigInt(oldest) <= BigInt(dm.historyBoundary)) || reachedRecent) {
                                                dm.exhausted = true;
                                            } else {
                                                if (dm.before && BigInt(oldest) >= BigInt(dm.before)) throw new Error("Channel history did not advance");
                                                dm.before = oldest;
                                            }
                                        } catch (error) {
                                            if (error?.status === 429) {
                                                const delay = pause(current, error);
                                                histLane.readyAt = Math.max(histLane.readyAt, performance.now() + delay);
                                            } else if (error?.status === 403 || error?.status === 404) {
                                                current.unchecked++;
                                                dm.failed = true;
                                                dm.exhausted = true;
                                            } else {
                                                throw error;
                                            }
                                        } finally {
                                            dm.fetching = false;
                                        }
                                    });
                                } else {
                                    nextReadyAt = Math.min(nextReadyAt, histLane.readyAt);
                                }
                            }
                        }

                        // 4) Block user only AFTER their entire 1-on-1 DM has finished nuking
                        if (dm.exhausted && !dm.fetching && dm.inFlightDeletes === 0 && dm.inFlightReactions === 0 && !dm.blocking
                            && dm.queuedMessages === 0 && !dm.reactions.length && needsFinalBlock(dm)
                            && inFlight.size < maxLanes) {
                            const blockLane = laneOf(current, "block");
                            const t = performance.now();
                            if (blockLane.readyAt <= t) {
                                dm.blocking = true;
                                dispatched = true;
                                launch(async () => {
                                    try {
                                        const outcome = await blockUser(current, dm.recipientId);
                                        if (outcome === true) current.blocked++;
                                        else if (outcome === false) current.blockFailed++;
                                        if (outcome !== null) dm.blocked = true;
                                        render();
                                    } finally {
                                        dm.blocking = false;
                                    }
                                });
                            } else {
                                nextReadyAt = Math.min(nextReadyAt, blockLane.readyAt);
                            }
                        }
                    }
                    if (n > 0) cursor = (cursor + 1) % n;
                }
            }

            if (dispatched) continue;

            const delay = Number.isFinite(nextReadyAt) ? Math.max(1, nextReadyAt - performance.now()) : null;
            if (inFlight.size && delay !== null) {
                const sleeper = sleep(current, delay);
                try { await Promise.race([...inFlight, sleeper.promise]); }
                finally { sleeper.cancel(); }
            } else if (inFlight.size) {
                await Promise.race(inFlight);
            } else if (delay !== null) {
                await wait(current, delay);
            } else {
                cleanupCompleted();
                if (!active.length) break;
            }
        }

        while (inFlight.size) await Promise.allSettled([...inFlight]);
        if (failure) throw failure;
    }

    async function run(current) {
        if (current.scope === "nuke") return runNuke(current);
        const seen = new Set(), newest = new Map();
        const scheduler = createScheduler(current, () => pacing.lanes);
        const cutoff14d = snowflakeForTime(Date.now() - Number(FOURTEEN_DAYS_MS));
        const cutoff14dBig = cutoff14d ? BigInt(cutoff14d) : null;
        let failure;

        const recordNewest = (channelId, id) => {
            const prev = newest.get(channelId);
            if (!prev || BigInt(id) > BigInt(prev)) newest.set(channelId, id);
        };

        const runSearchCursor = async (startMaxId, stopAtBig, allowSplit) => {
            let maxId = startMaxId;
            let splitPromise = null;
            let firstPage = true;
            try {
                while (!current.stopped && !scheduler.hasError()) {
                    const body = await searchPage(current, maxId);
                    if (!body) break;
                    if (allowSplit && Number.isFinite(body.total_results)) {
                        current.remaining = body.total_results + scheduler.pending();
                    }
                    render();
                    // Each result is a list: the hit and, on older API versions, context.
                    const page = (body.messages ?? []).flat()
                        .filter(message => message?.author?.id === current.me && message.id && BigInt(message.id) <= BigInt(current.before))
                        .sort((a, b) => (BigInt(b.id) > BigInt(a.id) ? 1 : BigInt(b.id) < BigInt(a.id) ? -1 : 0));
                    if (!page.length) break;
                    for (const message of page) recordNewest(message.channel_id, message.id);
                    const fresh = [];
                    for (const message of page) {
                        if (seen.has(message.id)) continue;
                        seen.add(message.id);
                        fresh.push(message);
                    }
                    const oldestId = page[page.length - 1].id;
                    const next = idBefore(oldestId);
                    if (BigInt(next) >= BigInt(maxId)) throw new Error("Message search did not advance");
                    maxId = next;
                    if (fresh.length) {
                        await scheduler.addMessages(fresh, current.reactions ? (gone, msg) => {
                            if (gone === false && msg?.reactions?.length) {
                                current.scanningReactions = true;
                                render();
                                scheduler.addImmediateReactions(extractOwnReactions(current, msg));
                            }
                        } : null);
                    }
                    // Spawn a parallel cursor at the 14-day boundary so both Discord's
                    // <14d and >=14d delete rate-limit buckets run simultaneously.
                    if (firstPage && allowSplit && cutoff14d && page.length >= 25
                        && isRealSnowflake(page[0].id) && BigInt(oldestId) > cutoff14dBig) {
                        stopAtBig = cutoff14dBig;
                        splitPromise = runSearchCursor(cutoff14d, null, false);
                    }
                    firstPage = false;
                    if (stopAtBig !== null && BigInt(maxId) <= stopAtBig) break;
                    if (pacing.search > 0) await wait(current, pacing.search);
                }
            } finally {
                if (splitPromise) await splitPromise;
            }
        };

        let fullWalkCandidates = [];
        try {
            if (current.reactions) {
                // When reactions are included, history scanning does not depend on
                // search boundaries; overlap both so reaction cleanup starts immediately.
                const [searchResult, historyResult] = await Promise.allSettled([
                    runSearchCursor(current.before, null, true),
                    recentHistory(current, newest, seen, scheduler),
                ]);
                if (searchResult.status === "rejected") failure ??= searchResult.reason;
                if (historyResult.status === "rejected") failure ??= historyResult.reason;
                else fullWalkCandidates = historyResult.value ?? [];
            } else {
                await runSearchCursor(current.before, null, true);
                await scheduler.drain();
                if (!current.stopped && !scheduler.hasError()) {
                    fullWalkCandidates = (await recentHistory(current, newest, seen, scheduler)) ?? [];
                }
            }
        } catch (error) { failure ??= error; }

        // All requests must settle before completion, Stop, or a failure notice.
        await scheduler.finish(failure);

        // Cache only full walks whose channels completed without deletion failures.
        if (!current.stopped && !current.reactions) {
            for (const { channelId, key } of fullWalkCandidates) {
                if (current.failedChannels.has(channelId)) continue;
                verifiedHistory.delete(key);
                verifiedHistory.set(key, idBefore(current.before));
                if (verifiedHistory.size > 1000) verifiedHistory.delete(verifiedHistory.keys().next().value);
            }
        }
    }

    // ----- Status bar ---------------------------------------------------------
    function render() {
        if (!job) return;
        const { bar, deleted, skipped, remaining, indexing, stopped } = job;
        const rateLimited = job.rateLimitedUntil > performance.now();
        const reactions = job.reactions && `${job.reactionsRemoved.toLocaleString()} reaction${job.reactionsRemoved === 1 ? "" : "s"}`;
        const blocked = job.blocked > 0 && `${job.blocked.toLocaleString()} blocked`;
        const inlineStatus = stopped ? "Stopping…"
            : job.phase === "discover" ? "Loading DMs…"
            : !job.reactions && job.phase === "history" ? (job.searchIncomplete ? "Checking history…" : "Checking recent…")
            : rateLimited ? "Waiting…" : "";
        const nextCount = [stopped && "Stopping…", `${deleted.toLocaleString()} deleted`, reactions, blocked,
            !stopped && inlineStatus, skipped ? `${skipped.toLocaleString()} could not be deleted` : ""].filter(Boolean).join(" · ");
        if (bar.count.textContent !== nextCount) bar.count.textContent = bar.count.title = nextCount;
        const phase = job.phase === "discover" ? "Loading DMs…"
            : indexing ? "Preparing search…" : rateLimited ? "Waiting for Discord rate limit…"
            : job.phase === "nuke" ? "Nuking DMs…"
            : job.scanningReactions ? "Removing reactions…"
            : job.phase === "history" ? "Checking message history" : "Searching messages…";
        const detail = job.phase === "nuke"
            ? `${job.historyDone} of ${job.historyTotal} DMs checked · ${job.historyScanned.toLocaleString()} messages scanned`
            : job.phase === "history"
            ? `${job.historyDone} of ${job.historyTotal} chats checked · ${job.historyScanned.toLocaleString()} messages scanned`
            : remaining > 0 ? `About ${remaining.toLocaleString()} messages left` : "";
        const nextDetail = [job.scopeText, phase, detail].filter(Boolean).join(" · ");
        if (bar.detail.textContent !== nextDetail) bar.detail.textContent = bar.detail.title = nextDetail;
        if (bar.stopButton.disabled !== stopped) bar.stopButton.disabled = stopped;
        if (bar.node.dataset.rateLimited !== String(rateLimited)) bar.node.dataset.rateLimited = String(rateLimited);
    }
    async function start(target, scope, options = {}) {
        if (job) return job.promise;
        const me = store("UserStore")?.getCurrentUser?.()?.id;
        if (!me || !window.Lowcord.RestAPI) { toast("Couldn't start deleting. Try again in a moment.", true); return; }
        const nuke = scope === "nuke";
        const includeReactions = options.reactions ?? nuke;
        const includeChannelIds = nuke && Array.isArray(options.channelIds) ? new Set(options.channelIds) : null;
        const excludeChannelIds = nuke && !includeChannelIds && Array.isArray(options.excludedChannelIds) && options.excludedChannelIds.length
            ? new Set(options.excludedChannelIds) : null;
        const blockAfter = nuke && options.blockAfter === true;
        const count = ui("span", { className: "lowcord-toast-title lowcord-purge-count" });
        const detail = ui("span", { className: "lowcord-toast-detail" });
        const stopButton = ui("button", { type: "button", className: "lowcord-toast-action", onClick: stop }, "Stop");
        const scopeLabel = nuke ? (includeChannelIds || excludeChannelIds ? "selected DMs" : "all DMs") : scope === "server" ? target.guildName : target.channelName;
        const node = ui("div", { className: "lowcord-purge-bar", role: "status", "aria-label": includeReactions ? "Deleting your messages and removing your reactions" : "Deleting your messages" },
            extensions.toastBadge("progress"), ui("span", { className: "lowcord-toast-copy" }, count, ui("span", { className: "lowcord-purge-more" }, detail)),
            ui("span", { className: "lowcord-purge-stop" }, ui("div", {}, stopButton)));
        const current = job = { target, scope, me, scopeLabel, scopeText: nuke ? (includeChannelIds || excludeChannelIds ? "Nuke · Selected DMs" : "Nuke · All DMs") : scope === "server" ? `${scopeLabel} · All channels` : scopeLabel, reactions: includeReactions === true, reactionsRemoved: 0, reactionsSkipped: 0, blockAfter, blocked: 0, blockFailed: 0, includeChannelIds, excludeChannelIds, deleted: 0, skipped: 0, remaining: 0, phase: nuke ? "discover" : "search", historyTotal: 0, historyDone: 0, historyScanned: 0, failedChannels: new Set(), unwritableChannels: new Set(), lanes: new Map(), bucketMap: new Map(), effectiveGlobalRps: pacing.globalRps, globalStamps: [], globalHead: 0, pausedUntil: 0, rateLimitedUntil: 0, failures: 0, unchecked: 0, waiters: new Set(), stopHooks: new Set(),
            // A fixed upper bound keeps messages sent during the job out of it.
            before: ((BigInt(Date.now()) - DISCORD_EPOCH) << 22n).toString(),
            stopped: false, indexing: false, searchIncomplete: false, bar: { node, count, detail, stopButton } };
        extensions.mountComposerPopup(node);
        render();
        current.promise = (async () => {
            let failure;
            try { await run(current); }
            catch (error) { failure = error; }
            finally {
                node.remove();
                if (job === current) job = undefined;
            }
            const count = `${current.deleted.toLocaleString()} message${current.deleted === 1 ? "" : "s"}`;
            const doneDuration = 8000;
            const incompleteText = nuke ? " Some DM histories could not be checked." : " Some channel histories could not be checked.";
            const blockText = [
                current.blocked ? ` Blocked ${current.blocked.toLocaleString()} user${current.blocked === 1 ? "" : "s"}.` : "",
                current.blockFailed ? ` ${current.blockFailed.toLocaleString()} user${current.blockFailed === 1 ? "" : "s"} could not be blocked.` : "",
            ].join("");
            if (current.reactions) {
                const summary = `Deleted ${count} and removed ${current.reactionsRemoved.toLocaleString()} reaction${current.reactionsRemoved === 1 ? "" : "s"}.`;
                const problem = failure ? " Discord did not respond; try again later."
                    : current.stopped ? " Cleanup stopped." : current.unchecked ? incompleteText : ` Finished cleaning ${scopeLabel}.`;
                const skipped = current.skipped + current.reactionsSkipped;
                toast(summary + problem + blockText + (skipped ? ` ${skipped.toLocaleString()} messages or reactions could not be removed.` : ""), Boolean(failure || current.unchecked), null, doneDuration);
            } else if (failure) toast(`Deleting stopped after ${count} because Discord did not respond. Try again later to continue.${blockText}`, true, null, doneDuration);
            else if (current.stopped) toast(`Stopped after deleting ${count}.${blockText}`, false, null, doneDuration);
            else if (current.unchecked) toast(`Deleted ${count}.${incompleteText} Try again later to continue.${blockText}`, true, null, doneDuration);
            else if (current.skipped) toast(`Deleted ${count}. ${current.skipped.toLocaleString()} could not be deleted, such as system messages or archived threads.${blockText}`, false, null, doneDuration);
            else toast((current.deleted ? `Deleted ${count}. Finished cleaning ${scopeLabel}.` : `No messages from you were found in ${scopeLabel}.`) + blockText, false, null, doneDuration);
            return { deleted: current.deleted, skipped: current.skipped, reactionsRemoved: current.reactionsRemoved, reactionsSkipped: current.reactionsSkipped, blocked: current.blocked, blockFailed: current.blockFailed, stopped: current.stopped, failed: Boolean(failure), incomplete: current.unchecked > 0 };
        })();
        return current.promise;
    }
    function stop() {
        if (!job || job.stopped) return;
        job.stopped = true;
        for (const resume of job.waiters) resume();
        for (const hook of job.stopHooks) hook();
        render();
    }

    // ----- Confirmation -------------------------------------------------------
    function confirm(initialScope) {
        if (job) { toast("A deletion is already running. Stop it before starting another.", true); return; }
        if (document.querySelector(".lowcord-purge-backdrop")) return;
        const target = currentTarget();
        const isNukeScope = value => value === "nuke" || value === "nukeSelected";
        let scope = isNukeScope(initialScope) ? initialScope : target ? "channel" : "nuke";
        let rememberedReactions = false;
        let confirmingNuke = false;
        const defaultReactionNote = "Takes longer. Archived threads may be missed. Super reactions stay.";
        const nukeReactionNote = "Super reactions stay.";
        const reactionNote = ui("p", { id: "lowcord-purge-reaction-note", className: "lowcord-purge-note", hidden: !isNukeScope(scope) },
            isNukeScope(scope) ? nukeReactionNote : defaultReactionNote);
        const reactions = ui("input", { type: "checkbox", "aria-describedby": "lowcord-purge-reaction-note", onChange: () => {
            if (!isNukeScope(scope)) rememberedReactions = reactions.checked;
            reactionNote.hidden = !reactions.checked;
        } });
        if (isNukeScope(scope)) reactions.checked = true;
        const step1ButtonLabel = () => scope === "nuke" ? "Nuke" : scope === "nukeSelected" ? "Select DMs" : "Delete";
        const syncScope = next => {
            const wasNuke = isNukeScope(scope);
            scope = next;
            const nowNuke = isNukeScope(scope);
            if (nowNuke && !wasNuke) {
                rememberedReactions = reactions.checked;
                reactions.checked = true;
            } else if (!nowNuke && wasNuke) {
                reactions.checked = rememberedReactions;
            }
            reactionNote.textContent = nowNuke ? nukeReactionNote : defaultReactionNote;
            reactionNote.hidden = !reactions.checked;
            confirmButton.textContent = step1ButtonLabel();
        };
        const option = (value, label, hint, danger = false) => ui("label", { className: danger ? "lowcord-purge-option lowcord-purge-option-danger" : "lowcord-purge-option" },
            ui("input", { type: "radio", name: "lowcord-purge-scope", value, onChange: () => syncScope(value) }),
            ui("span", {}, ui("strong", {}, label), ui("span", {}, hint)));
        const rows = [];
        if (target?.guildId) {
            rows.push(
                option("channel", target.channelName, "This channel, not its threads"),
                option("server", `All of ${target.guildName}`, "Channels and threads you can open"),
            );
        } else if (target) {
            rows.push(option("channel", target.channelName, "Only this DM. Other people's messages stay."));
        }
        rows.push(
            option("nuke", "Nuke all DMs", "Every message and reaction in every DM. DMs stay open.", true),
            option("nukeSelected", "Nuke selected DMs", "Pick which DMs to nuke or exclude. DMs stay open.", true),
        );
        const options = ui("div", { className: "lowcord-purge-options", role: "radiogroup", "aria-label": "Delete from" }, ...rows);
        const selectedInput = options.querySelector(`input[value="${scope}"]`) ?? options.querySelector("input");
        selectedInput.checked = true;
        selectedInput.setAttribute("checked", "");
        const title = ui("h2", { id: "lowcord-purge-title" }, "Delete your messages?");
        const subtitle = ui("p", { className: "lowcord-purge-subtitle" }, "Choose where to clean up your messages.");
        const closeIcon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        closeIcon.setAttribute("viewBox", "0 0 24 24");
        closeIcon.setAttribute("width", "16");
        closeIcon.setAttribute("height", "16");
        closeIcon.setAttribute("aria-hidden", "true");
        closeIcon.innerHTML = '<path d="M18 6 6 18M6 6l12 12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>';
        const closeButton = ui("button", { type: "button", className: "lowcord-purge-close", "aria-label": "Close", tabIndex: -1, onClick: () => close() }, closeIcon);
        const header = ui("div", { className: "lowcord-purge-header" }, ui("div", { className: "lowcord-purge-heading" }, title, subtitle), closeButton);
        const reactionsWrap = ui("div", { className: "lowcord-purge-reactions" },
            ui("label", {}, reactions, "Also remove my reactions"), reactionNote);
        const nukeWarning = ui("p", { className: "lowcord-voice-status", hidden: true });

        // Step 2: DM picker (shown for "Nuke selected DMs") plus an opt-in
        // checkbox to block each 1-on-1 DM user after their DM finishes nuking.
        const me = store("UserStore")?.getCurrentUser?.()?.id;
        let closed = false;
        let dmsLoaded = false;
        let dmsLoading = false;
        let dmEntries = [];
        let selectByDefault = true;
        const selectedIds = new Set();
        const excludedIds = new Set();

        const dmSearch = ui("input", {
            type: "search",
            className: "lowcord-purge-dm-search",
            placeholder: "Filter DMs…",
            "aria-label": "Filter DMs",
            onInput: () => renderDmList(),
        });
        const toggleAllBtn = ui("button", {
            type: "button",
            className: "lowcord-purge-dm-toggle",
            onClick: () => {
                const visible = filteredDms();
                const anyVisibleChecked = visible.some(dm => selectedIds.has(dm.id));
                if (!dmSearch.value.trim()) selectByDefault = !anyVisibleChecked;
                for (const dm of visible) {
                    if (anyVisibleChecked) { selectedIds.delete(dm.id); excludedIds.add(dm.id); }
                    else { selectedIds.add(dm.id); excludedIds.delete(dm.id); }
                }
                renderDmList();
            },
        }, "Deselect all");
        const dmList = ui("div", { className: "lowcord-purge-dm-list", role: "group", "aria-label": "DMs to nuke" });
        const dmCount = ui("span", { className: "lowcord-purge-dm-count" });
        const dmPicker = ui("div", { className: "lowcord-purge-nuke-config" },
            ui("div", { className: "lowcord-purge-dm-bar" }, dmSearch, toggleAllBtn),
            dmList,
            dmCount);
        const blockNote = ui("p", { id: "lowcord-purge-block-note", className: "lowcord-purge-note", hidden: true },
            "1-on-1 DMs only. Blocks each user only after their DM finishes cleaning.");
        const blockAfterCheckbox = ui("input", {
            type: "checkbox",
            "aria-describedby": "lowcord-purge-block-note",
            onChange: () => { blockNote.hidden = !blockAfterCheckbox.checked; },
        });
        const blockWrap = ui("div", { className: "lowcord-purge-reactions lowcord-purge-block" },
            ui("label", {}, blockAfterCheckbox, "Block each user after nuking their DM"), blockNote);

        const filteredDms = () => {
            const query = dmSearch.value.trim().toLowerCase();
            return query ? dmEntries.filter(dm => dm.searchText.includes(query)) : dmEntries;
        };

        const updateNukeAction = () => {
            if (!confirmingNuke || scope !== "nukeSelected") return;
            const total = dmEntries.length;
            const count = selectedIds.size;
            if (total === 0) {
                confirmButton.disabled = !dmsLoading;
                confirmButton.textContent = "Nuke selected DMs";
                dmCount.textContent = dmsLoading ? "Loading DMs…" : "No DMs found";
                return;
            }
            confirmButton.disabled = count === 0;
            confirmButton.textContent = count === total
                ? "Nuke all DMs"
                : count === 0 ? "Select DMs to nuke"
                : `Nuke ${count} DM${count === 1 ? "" : "s"}`;
            dmCount.textContent = `${count} of ${total} DM${total === 1 ? "" : "s"} selected`;
        };

        const renderDmList = () => {
            const visible = filteredDms();
            const anyVisibleChecked = visible.some(dm => selectedIds.has(dm.id));
            toggleAllBtn.textContent = anyVisibleChecked ? "Deselect all" : "Select all";
            toggleAllBtn.disabled = visible.length === 0;
            dmList.replaceChildren();
            if (!visible.length) {
                dmList.append(ui("p", { className: "lowcord-purge-dm-empty" },
                    dmEntries.length ? "No matching DMs" : dmsLoading ? "Loading DMs…" : "No DMs found"));
            } else {
                for (const dm of visible) {
                    const box = ui("input", {
                        type: "checkbox",
                        onChange: () => {
                            if (box.checked) { selectedIds.add(dm.id); excludedIds.delete(dm.id); }
                            else { selectedIds.delete(dm.id); excludedIds.add(dm.id); }
                            updateNukeAction();
                            const anyNow = filteredDms().some(item => selectedIds.has(item.id));
                            toggleAllBtn.textContent = anyNow ? "Deselect all" : "Select all";
                        },
                    });
                    box.checked = selectedIds.has(dm.id);
                    const avatar = ui("span", { className: "lowcord-purge-dm-avatar", "aria-hidden": "true" }, dmInitial(dm.label));
                    avatar.style.background = dmAccent(dm.id);
                    dmList.append(ui("label", { className: "lowcord-purge-dm-item" },
                        avatar, ui("span", { className: "lowcord-purge-dm-copy" }, ui("strong", {}, dm.label), ui("span", {}, dm.sublabel)), box));
                }
            }
            updateNukeAction();
        };

        const loadNukeDms = () => {
            if (dmsLoaded || dmsLoading) return;
            const map = collectLocalDms(me, target);
            const applyMap = () => {
                dmEntries = sortDms(map);
                for (const dm of dmEntries) {
                    if (selectByDefault && !excludedIds.has(dm.id)) selectedIds.add(dm.id);
                }
                renderDmList();
            };
            dmsLoading = true;
            applyMap();
            if (!window.Lowcord.RestAPI?.get) { dmsLoading = false; dmsLoaded = true; renderDmList(); return; }
            window.Lowcord.RestAPI.get({ url: "/users/@me/channels", retries: 0 }).then(response => {
                if (closed) return;
                if (Array.isArray(response?.body)) {
                    for (const channel of response.body) mergeDmRecord(map, channel, me, true);
                }
            }).catch(() => {}).finally(() => {
                if (closed) return;
                dmsLoading = false;
                dmsLoaded = true;
                applyMap();
            });
        };

        const setNukeConfirmStep = active => {
            confirmingNuke = active;
            const picking = active && scope === "nukeSelected";
            dialog.dataset.step = picking ? "nuke" : active ? "nuke-all" : "scope";
            title.textContent = !active ? "Delete your messages?"
                : picking ? "Nuke selected DMs" : "Nuke all DMs?";
            subtitle.hidden = active;
            options.hidden = active;
            reactionsWrap.hidden = active;
            nukeWarning.hidden = !active;
            if (active) {
                if (picking) {
                    if (!dmPicker.isConnected) body.append(dmPicker);
                    nukeWarning.textContent = reactions.checked
                        ? "Choose which DMs to nuke. Your messages and standard reactions will be deleted; DMs stay open."
                        : "Choose which DMs to nuke. Your messages will be deleted; DMs stay open.";
                    loadNukeDms();
                    updateNukeAction();
                } else {
                    dmPicker.remove();
                    nukeWarning.textContent = reactions.checked
                        ? "This permanently deletes every message and standard reaction you've sent across every DM and group DM. Your DMs stay open."
                        : "This permanently deletes every message you've sent across every DM and group DM. Your DMs stay open.";
                    confirmButton.disabled = false;
                    confirmButton.textContent = "Nuke all DMs";
                }
                if (!blockWrap.isConnected) body.append(blockWrap);
            } else {
                dmPicker.remove();
                blockWrap.remove();
                confirmButton.disabled = false;
                confirmButton.textContent = step1ButtonLabel();
            }
            cancel.textContent = active ? "Back" : "Cancel";
            cancel.focus();
        };
        const confirmButton = ui("button", { type: "button", className: "lowcord-button lowcord-button-danger", onClick: () => {
            if (isNukeScope(scope) && !confirmingNuke) { setNukeConfirmStep(true); return; }
            const runOptions = { reactions: reactions.checked };
            const runScope = isNukeScope(scope) ? "nuke" : scope;
            if (isNukeScope(scope)) {
                runOptions.blockAfter = blockAfterCheckbox.checked;
                if (scope === "nukeSelected") {
                    if (!selectByDefault || (dmsLoaded && selectedIds.size < dmEntries.length)) {
                        runOptions.channelIds = [...selectedIds];
                    } else if (excludedIds.size) {
                        runOptions.excludedChannelIds = [...excludedIds];
                    }
                }
            }
            close(); start(target, runScope, runOptions);
        } }, step1ButtonLabel());
        const cancel = ui("button", { type: "button", className: "lowcord-button lowcord-purge-cancel", onClick: () => {
            if (confirmingNuke) { setNukeConfirmStep(false); return; }
            close();
        } }, "Cancel");
        const body = ui("div", { className: "lowcord-purge-body" }, options, reactionsWrap, nukeWarning);
        const actionsRow = ui("div", { className: "lowcord-dialog-actions" }, cancel, confirmButton);
        const dialog = ui("div", { className: "lowcord-voice lowcord-purge", role: "dialog", "aria-modal": "true", "aria-labelledby": "lowcord-purge-title", "data-step": "scope" },
            header, body, actionsRow);
        const backdrop = ui("div", { className: "lowcord-voice-backdrop lowcord-purge-backdrop", onMousedown: event => { if (event.target === backdrop) close(); } }, dialog);
        const previousFocus = document.activeElement;
        const onKey = event => {
            if (event.key === "Escape") { event.stopPropagation(); close(); }
            if (event.key === "Tab") {
                const controls = [...dialog.querySelectorAll('input, button')]
                    .filter(node => !node.disabled && node.tabIndex >= 0 && !node.closest("[hidden]") && (node.type !== "radio" || node.checked));
                const index = controls.indexOf(document.activeElement);
                if (event.shiftKey && index <= 0) { event.preventDefault(); controls.at(-1).focus(); }
                else if (!event.shiftKey && index === controls.length - 1) { event.preventDefault(); controls[0].focus(); }
            }
        };
        function close() { closed = true; window.removeEventListener("keydown", onKey, true); backdrop.remove(); if (previousFocus?.isConnected) previousFocus.focus(); }
        window.addEventListener("keydown", onKey, true);
        document.body.append(backdrop);
        cancel.focus();
    }

    // ----- Message bar action ---------------------------------------------------
    extensions.addComposerAction({ id: "massDelete", order: 2, label: "Delete my messages", path: trashPath, danger: true, run: confirm });
    window.Lowcord.massDelete = { confirm, start, stop, pacing, get active() { return Boolean(job); } };
})();
