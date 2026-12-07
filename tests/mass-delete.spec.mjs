import { test, expect } from '@playwright/test';

// All requests use this in-page fixture. No Discord account or live deletion.
test.beforeEach(async ({ page }) => {
    await page.goto('/extensions');
    await page.waitForFunction(() => window.fixtureReady);
    await page.evaluate(() => {
        window.deletion = { messages: [], deletes: [], searches: [], history: [], calls: [] };
        const store = Lowcord.store;
        Lowcord.store = name => name === 'UserStore' ? { getCurrentUser: () => ({ id: '1' }) } : store(name);
        Object.assign(Lowcord.massDelete.pacing, { search: 1, indexing: 1 });
        Object.defineProperty(Lowcord, 'RestAPI', { configurable: true, value: {
            async get({ url, query }) {
                deletion.calls.push({ method: 'GET', url, at: performance.now() });
                if (!url.endsWith('/search')) { deletion.history.push(url); return { body: [] }; }
                deletion.searches.push(query.max_id);
                const hits = deletion.messages.filter(m => BigInt(m.id) <= BigInt(query.max_id)).slice(0, 25);
                return { body: { messages: hits.map(m => [m]) } };
            },
            async del({ url }) {
                deletion.calls.push({ method: 'DELETE', url, at: performance.now() });
                if (deletion.del) return deletion.del(url);
                deletion.deletes.push(url);
                return { headers: { 'x-ratelimit-remaining': '100', 'x-ratelimit-reset-after': '0' } };
            },
        } });
        deletion.start = () => {
            deletion.done = Lowcord.massDelete.start(deletion.target ?? { channelId: '500', channelName: 'Fixture' }, deletion.scope ?? 'channel')
                .then(result => { deletion.result = result; });
        };
    });
});

async function pauseFixtureClock(page) {
    const start = Date.now();
    await page.clock.install({ time: start });
    // Leave room for the browser call before pausing the running clock.
    await page.clock.pauseAt(start + 60_000);
}

test('a slow channel does not block deletion from later search pages', async ({ page }) => {
    await page.evaluate(() => {
        deletion.target = { channelId: '500', guildId: '900', guildName: 'Fixture' };
        deletion.scope = 'server';
        deletion.messages = Array.from({ length: 100 }, (_, i) => ({ id: String(10000 - i),
            channel_id: i < 25 ? '500' : '501', author: { id: '1' } }));
        const gate = new Promise(resolve => { deletion.release = resolve; });
        deletion.del = async url => {
            if (url.includes('/500/')) await gate;
            deletion.deletes.push(url);
            return { headers: { 'x-ratelimit-remaining': '100', 'x-ratelimit-reset-after': '0' } };
        };
        deletion.start();
    });
    await expect.poll(() => page.evaluate(() => deletion.deletes.filter(url => url.includes('/501/')).length), { timeout: 2000 }).toBe(75);
    expect(await page.evaluate(() => deletion.deletes.some(url => url.includes('/500/')))).toBe(false);
    await page.evaluate(async () => { deletion.release(); await deletion.done; });
    expect(await page.evaluate(() => deletion.result)).toMatchObject({ deleted: 100, skipped: 0, failed: false });
    expect(await page.evaluate(() => new Set(deletion.deletes).size)).toBe(100);
});

test('subsecond rate-limit delays do not become a one-second pause', async ({ page }) => {
    await pauseFixtureClock(page);
    await page.evaluate(() => {
        deletion.messages = [{ id: '100', channel_id: '500', author: { id: '1' } }];
        let attempts = 0;
        deletion.del = async url => {
            if (++attempts === 1) throw { status: 429, body: { retry_after: 0.12 } };
            deletion.deletes.push(url);
            return { headers: { 'x-ratelimit-remaining': '1', 'x-ratelimit-reset-after': '0' } };
        };
        deletion.start();
    });
    await page.clock.runFor(119);
    expect(await page.evaluate(() => deletion.deletes.length)).toBe(0);
    await page.clock.runFor(30);
    expect(await page.evaluate(() => deletion.deletes.length)).toBe(1);
    await page.clock.runFor(5);
    expect(await page.evaluate(() => deletion.result)).toMatchObject({ deleted: 1, failed: false });
});

// Hold requests open to prove both memory and network concurrency stay bounded.
test('lookahead is bounded and Stop settles active requests without draining queued messages', async ({ page }) => {
    await page.evaluate(() => {
        Object.assign(Lowcord.massDelete.pacing, { lanes: 4, lookahead: 100 });
        deletion.target = { channelId: '500', guildId: '900', guildName: 'Fixture' };
        deletion.scope = 'server';
        deletion.messages = Array.from({ length: 400 }, (_, i) => ({ id: String(10000 - i),
            channel_id: String(500 + Math.floor(i / 25)), author: { id: '1' } }));
        deletion.active = 0; deletion.maxActive = 0;
        const channels = new Set(); deletion.overlappingChannel = false;
        const gate = new Promise(resolve => { deletion.release = resolve; });
        deletion.del = async url => {
            const channel = url.split('/')[2];
            if (channels.has(channel)) deletion.overlappingChannel = true;
            channels.add(channel);
            deletion.maxActive = Math.max(deletion.maxActive, ++deletion.active);
            await gate;
            deletion.active--; channels.delete(channel); deletion.deletes.push(url);
        };
        deletion.start();
    });
    await expect.poll(() => page.evaluate(() => deletion.searches.length)).toBe(5);
    expect(await page.evaluate(() => deletion.maxActive)).toBe(4);
    await page.evaluate(() => Lowcord.massDelete.stop());
    expect(await page.evaluate(() => Lowcord.massDelete.active)).toBe(true);
    await page.evaluate(async () => { deletion.release(); await deletion.done; });
    expect(await page.evaluate(() => ({ searches: deletion.searches.length, result: deletion.result,
        active: deletion.active, overlap: deletion.overlappingChannel, history: deletion.history })))
        .toMatchObject({ searches: 5, result: { deleted: 4, stopped: true, failed: false }, active: 0, overlap: false, history: [] });
});

test('mixed-case rate-limit headers pause the channel until its quota resets', async ({ page }) => {
    await pauseFixtureClock(page);
    await page.evaluate(() => {
        deletion.messages = [200, 100].map(id => ({ id: String(id), channel_id: '500', author: { id: '1' } }));
        deletion.del = async url => {
            deletion.deletes.push(url);
            return { headers: { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset-After': '0.12' } };
        };
        deletion.start();
    });
    await page.clock.runFor(119);
    expect(await page.evaluate(() => deletion.deletes.length)).toBe(1);
    await page.clock.runFor(30);
    expect(await page.evaluate(() => deletion.deletes.length)).toBe(2);
    expect(await page.evaluate(() => deletion.result)).toMatchObject({ deleted: 2, failed: false });
});

test('a global Retry-After header pauses discovery as well as deletion', async ({ page }) => {
    await pauseFixtureClock(page);
    await page.evaluate(() => {
        deletion.messages = Array.from({ length: 30 }, (_, i) => ({ id: String(1000 - i), channel_id: '500', author: { id: '1' } }));
        let attempts = 0;
        deletion.del = async url => {
            if (++attempts === 1) {
                deletion.limitedAt = performance.now();
                throw { status: 429, body: { global: true }, headers: { 'Retry-After': '0.12' } };
            }
            deletion.deletes.push(url);
            return { headers: { 'x-ratelimit-remaining': '100', 'x-ratelimit-reset-after': '0' } };
        };
        deletion.start();
    });
    await page.clock.runFor(119);
    expect(await page.evaluate(() => deletion.searches.length)).toBe(1);
    expect(await page.evaluate(() => deletion.deletes.length)).toBe(0);
    await page.clock.runFor(40);
    expect(await page.evaluate(() => deletion.calls.filter(call => call.at > deletion.limitedAt + 1 && call.at < deletion.limitedAt + 120))).toEqual([]);
    expect(await page.evaluate(() => deletion.result)).toMatchObject({ deleted: 30, failed: false });
});

test('indexing follows a supplied retry delay instead of always waiting three seconds', async ({ page }) => {
    await pauseFixtureClock(page);
    await page.evaluate(() => {
        const get = Lowcord.RestAPI.get;
        let attempts = 0;
        Lowcord.RestAPI.get = async request => {
            if (request.url.endsWith('/search') && ++attempts === 1) return { status: 202, body: { retry_after: 0.12 } };
            return get(request);
        };
        deletion.start();
    });
    await page.clock.runFor(119);
    expect(await page.evaluate(() => deletion.result)).toBeUndefined();
    await page.clock.runFor(30);
    expect(await page.evaluate(() => deletion.result)).toMatchObject({ deleted: 0, failed: false });
});

test('Stop interrupts a long cooldown and leaves no delayed requests behind', async ({ page }) => {
    await pauseFixtureClock(page);
    await page.evaluate(() => {
        deletion.messages = [{ id: '100', channel_id: '500', author: { id: '1' } }];
        deletion.del = async () => { throw { status: 429, body: { global: true, retry_after: 30 } }; };
        deletion.start();
    });
    await page.clock.runFor(1);
    await page.evaluate(async () => { Lowcord.massDelete.stop(); await deletion.done; });
    expect(await page.evaluate(() => deletion.result)).toMatchObject({ deleted: 0, stopped: true, failed: false });
    const calls = await page.evaluate(() => deletion.calls.length);
    await page.clock.runFor(31_000);
    expect(await page.evaluate(() => deletion.calls.length)).toBe(calls);
    expect(await page.evaluate(() => Lowcord.massDelete.active)).toBe(false);
});

test('missing retry information uses the fallback instead of retrying immediately', async ({ page }) => {
    await pauseFixtureClock(page);
    await page.evaluate(() => {
        deletion.messages = [{ id: '100', channel_id: '500', author: { id: '1' } }];
        let attempts = 0;
        deletion.del = async url => {
            if (++attempts === 1) throw { status: 429, body: {} };
            deletion.deletes.push(url);
        };
        deletion.start();
    });
    await page.clock.runFor(1999);
    expect(await page.evaluate(() => deletion.deletes.length)).toBe(0);
    await page.clock.runFor(10);
    expect(await page.evaluate(() => deletion.result)).toMatchObject({ deleted: 1, failed: false });
});

test('a 1200-message DM overlaps request latency only within reported quota', async ({ page }) => {
    await pauseFixtureClock(page);
    await page.evaluate(() => {
        deletion.messages = Array.from({ length: 1200 }, (_, i) => ({ id: String(20000 - i), channel_id: '500', author: { id: '1' } }));
        deletion.active = 0; deletion.maxActive = 0; deletion.rateLimited = 0;
        let remaining = 60, resetAt = performance.now() + 1000;
        deletion.del = async url => {
            const now = performance.now();
            if (now >= resetAt) { remaining = 60; resetAt = now + 1000; }
            if (!remaining) { deletion.rateLimited++; throw { status: 429, body: { retry_after: (resetAt - now) / 1000 } }; }
            const left = --remaining, reset = resetAt;
            deletion.maxActive = Math.max(deletion.maxActive, ++deletion.active);
            await new Promise(resolve => setTimeout(resolve, 100));
            deletion.active--; deletion.deletes.push(url);
            return { headers: { 'x-ratelimit-remaining': String(left), 'x-ratelimit-reset-after': String(Math.max(0, reset - performance.now()) / 1000) } };
        };
        deletion.start();
    });
    await page.clock.runFor(35_000);
    expect(await page.evaluate(() => deletion.result)).toMatchObject({ deleted: 1200, skipped: 0, failed: false });
    expect(await page.evaluate(() => ({ unique: new Set(deletion.deletes).size, active: deletion.maxActive, rateLimited: deletion.rateLimited })))
        .toEqual({ unique: 1200, active: 5, rateLimited: 0 });
});

test('DM rounds handle out-of-order quota responses without exceeding the bucket', async ({ page }) => {
    await pauseFixtureClock(page);
    await page.evaluate(() => {
        deletion.messages = Array.from({ length: 30 }, (_, i) => ({ id: String(1000 - i), channel_id: '500', author: { id: '1' } }));
        deletion.rateLimited = 0; deletion.active = 0; deletion.maxActive = 0;
        let remaining = 5, resetAt = performance.now() + 1000;
        deletion.del = async url => {
            const now = performance.now();
            if (now >= resetAt) { remaining = 5; resetAt = now + 1000; }
            if (!remaining) { deletion.rateLimited++; throw { status: 429, body: { retry_after: (resetAt - now) / 1000 } }; }
            const left = --remaining, reset = resetAt;
            deletion.maxActive = Math.max(deletion.maxActive, ++deletion.active);
            await new Promise(resolve => setTimeout(resolve, [100, 40, 10][Number(url.split('/').pop()) % 3]));
            deletion.active--; deletion.deletes.push(url);
            return { headers: { 'x-ratelimit-remaining': String(left), 'x-ratelimit-reset-after': String(Math.max(0, reset - performance.now()) / 1000) } };
        };
        deletion.start();
    });
    await page.clock.runFor(6500);
    expect(await page.evaluate(() => deletion.result)).toMatchObject({ deleted: 30, failed: false });
    expect(await page.evaluate(() => deletion.rateLimited)).toBe(0);
    expect(await page.evaluate(() => deletion.maxActive)).toBe(4);
});

test('DM deletion ramps up adaptive burst concurrency even when quota headers are missing', async ({ page }) => {
    await pauseFixtureClock(page);
    await page.evaluate(() => {
        deletion.messages = Array.from({ length: 40 }, (_, i) => ({ id: String(1000 - i), channel_id: '500', author: { id: '1' } }));
        deletion.active = 0; deletion.maxActive = 0;
        deletion.del = async url => {
            deletion.maxActive = Math.max(deletion.maxActive, ++deletion.active);
            await new Promise(resolve => setTimeout(resolve, 100));
            deletion.active--; deletion.deletes.push(url);
        };
        deletion.start();
    });
    // Finishes in ~1.2s with adaptive concurrency instead of 4.0s sequentially.
    await page.clock.runFor(1500);
    expect(await page.evaluate(() => deletion.result)).toMatchObject({ deleted: 40, failed: false });
    expect(await page.evaluate(() => deletion.maxActive)).toBe(5);
});

test('Stop waits for the active DM round and does not start another', async ({ page }) => {
    await pauseFixtureClock(page);
    await page.evaluate(() => {
        deletion.messages = Array.from({ length: 40 }, (_, i) => ({ id: String(1000 - i), channel_id: '500', author: { id: '1' } }));
        deletion.active = 0;
        deletion.del = async url => {
            deletion.active++;
            await new Promise(resolve => setTimeout(resolve, 100));
            deletion.active--; deletion.deletes.push(url);
            return { headers: { 'x-ratelimit-remaining': '10', 'x-ratelimit-reset-after': '0' } };
        };
        deletion.start();
    });
    await page.clock.runFor(101);
    expect(await page.evaluate(() => deletion.active)).toBe(5);
    await page.evaluate(() => Lowcord.massDelete.stop());
    expect(await page.evaluate(() => Lowcord.massDelete.active)).toBe(true);
    await page.clock.runFor(200);
    expect(await page.evaluate(() => deletion.result)).toMatchObject({ deleted: 6, stopped: true, failed: false });
    const calls = await page.evaluate(() => deletion.calls.length);
    await page.clock.runFor(3000);
    expect(await page.evaluate(() => deletion.calls.length)).toBe(calls);
});

test('a throttled DM cools down on 429 and recovers bucket concurrency afterwards', async ({ page }) => {
    await pauseFixtureClock(page);
    await page.evaluate(() => {
        deletion.messages = Array.from({ length: 40 }, (_, i) => ({ id: String(1000 - i), channel_id: '500', author: { id: '1' } }));
        deletion.active = 0; deletion.maxAfterCooldown = 0;
        let attempts = 0;
        deletion.del = async url => {
            if (++attempts === 2) {
                deletion.limitedAt = performance.now();
                throw { status: 429, body: { retry_after: 0.12 } };
            }
            deletion.active++;
            if (performance.now() >= deletion.limitedAt + 120) deletion.maxAfterCooldown = Math.max(deletion.maxAfterCooldown, deletion.active);
            await new Promise(resolve => setTimeout(resolve, 50));
            deletion.active--; deletion.deletes.push(url);
            return { headers: { 'x-ratelimit-remaining': '10', 'x-ratelimit-reset-after': '0' } };
        };
        deletion.start();
    });
    await page.clock.runFor(1500);
    expect(await page.evaluate(() => deletion.result)).toMatchObject({ deleted: 40, failed: false });
    expect(await page.evaluate(() => deletion.maxAfterCooldown)).toBe(5);
    expect(await page.evaluate(() => new Set(deletion.deletes).size)).toBe(40);
});

test('progress capsule follows the composer and Stop settles active requests', async ({ page }) => {
    await page.evaluate(() => {
        const composer = document.querySelector('.channelTextArea_test');
        composer.style.cssText = 'position:fixed;left:300px;right:100px;bottom:20px;height:60px';
        deletion.messages = [{ id: '100', channel_id: '500', author: { id: '1' } }];
        deletion.del = () => new Promise(resolve => { deletion.release = resolve; });
        deletion.start();
    });
    const bar = page.locator('.lowcord-purge-bar');
    await expect(bar.locator('.lowcord-purge-count')).toHaveText('0 deleted');
    const composer = await page.locator('.channelTextArea_test').boundingBox();
    await expect.poll(async () => {
        const box = await bar.boundingBox();
        return Math.round(box.x + box.width - composer.x - composer.width);
    }).toBe(0);
    await expect.poll(async () => {
        const box = await bar.boundingBox();
        return Math.round(composer.y - box.y - box.height);
    }).toBe(12);
    expect(Math.round((await bar.boundingBox()).height)).toBe(28);
    const opened = () => bar.locator('.lowcord-purge-more').evaluate(node => node.getBoundingClientRect().height);
    expect(await opened()).toBe(0);
    expect(await bar.locator('.lowcord-toast-badge').evaluate(node => getComputedStyle(node).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
    await bar.hover();
    await expect.poll(opened).toBeGreaterThan(10);
    await expect.poll(async () => Math.round((await bar.boundingBox()).width)).toBe(340);
    await page.getByRole('button', { name: 'Stop', exact: true }).click();
    await expect(bar).toContainText('Stopping…');
    await expect(bar.getByRole('button')).toBeDisabled();
    await page.evaluate(async () => { deletion.release(); await deletion.done; });
    await expect(bar).toHaveCount(0);
});

async function reactionFixture(page, { guild = false } = {}) {
    await page.evaluate(guild => {
        document.querySelector('.channelTextArea_test').style.cssText = 'position:fixed;bottom:16px;left:16px;width:calc(100vw - 32px)';
        deletion.target = { channelId: '500', channelName: 'Fixture', ...(guild ? { guildId: '900', guildName: 'Server' } : {}) };
        deletion.scope = guild ? 'server' : 'channel';
        deletion.reactionDeletes = [];
        deletion.pages = [];
        // One indexed own message newer than the reactions: cleanup must scan
        // beyond that boundary and past a full history page of other authors.
        deletion.messages = [{ id: '2000', channel_id: '500', author: { id: '1' } }];
        deletion.records = Array.from({ length: 101 }, (_, i) => ({ id: String(1000 - i), channel_id: '500', author: { id: '2' },
            reactions: i === 100 ? [
                { me: true, emoji: { name: '👍', id: null } },
                { me: true, emoji: { name: 'party', id: '123' } },
                { me: false, emoji: { name: '💛', id: null } },
                { me: false, me_burst: true, emoji: { name: '🔥', id: null } }
            ] : [] }));
        if (guild) deletion.records.push(...['501', '503'].map((channel_id, i) => ({ id: String(800 - i), channel_id, author: { id: '2' },
            reactions: [{ me: true, emoji: { name: '✅' } }] })));
        const rest = Lowcord.RestAPI, get = rest.get, del = rest.del;
        rest.get = async request => {
            const { url, query } = request;
            if (url === '/guilds/900/channels') return { body: [{ id: '500', type: 0 }, { id: '501', type: 0 }] };
            if (url === '/guilds/900/threads/active') return { body: { threads: [{ id: '503', type: 11 }] } };
            if (url.endsWith('/messages')) {
                deletion.pages.push({ url, query });
                if (deletion.historyGate) await deletion.historyGate;
                const channelId = url.split('/')[2];
                if (deletion.denied && channelId === '501') throw { status: 403 };
                return { body: deletion.records.filter(m => m.channel_id === channelId && BigInt(m.id) < BigInt(query.before)).slice(0, 100) };
            }
            return get(request);
        };
        rest.del = async request => {
            if (!request.url.includes('/reactions/')) return del(request);
            if (deletion.reactionGate) await deletion.reactionGate;
            if (deletion.retryReaction && !deletion.retried) {
                deletion.retried = true;
                throw { status: 429, body: { retry_after: 0.001, global: true } };
            }
            deletion.reactionDeletes.push(request.url);
            return { headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '0.001' } };
        };
    }, guild);
}

test('reaction cleanup scans beyond own-message search boundaries and only removes own emoji reactions', async ({ page }) => {
    await reactionFixture(page);
    const result = await page.evaluate(() => Lowcord.massDelete.start(deletion.target, 'channel', { reactions: true }));
    expect(result).toMatchObject({ deleted: 1, reactionsRemoved: 2, reactionsSkipped: 1, failed: false });
    expect(await page.evaluate(() => deletion.reactionDeletes)).toEqual([
        `/channels/500/messages/900/reactions/${encodeURIComponent('👍')}/@me`,
        `/channels/500/messages/900/reactions/${encodeURIComponent('party:123')}/@me`
    ]);
    expect(await page.evaluate(() => deletion.pages.length)).toBe(2);
    expect(await page.evaluate(() => deletion.deletes)).toEqual(['/channels/500/messages/2000']);
    await expect(page.locator('.lowcord-toast')).toContainText('removed 2 reactions');
});

test('reaction cleanup respects server scope, active threads and rate limits', async ({ page }) => {
    await reactionFixture(page, { guild: true });
    await page.evaluate(() => { deletion.retryReaction = true; });
    const result = await page.evaluate(() => Lowcord.massDelete.start(deletion.target, 'server', { reactions: true }));
    expect(result).toMatchObject({ reactionsRemoved: 4, failed: false });
    expect(await page.evaluate(() => deletion.retried)).toBe(true);
    expect(await page.evaluate(() => new Set(deletion.reactionDeletes.map(url => url.split('/')[2])).size)).toBe(3);
});

test('channel cleanup does not remove reactions from other server channels or newer messages', async ({ page }) => {
    await reactionFixture(page, { guild: true });
    await page.evaluate(() => deletion.records.unshift({ id: '9999999999999999999', channel_id: '500', author: { id: '2' }, reactions: [{ me: true, emoji: { name: '👍' } }] }));
    const result = await page.evaluate(() => Lowcord.massDelete.start(deletion.target, 'channel', { reactions: true }));
    expect(result).toMatchObject({ reactionsRemoved: 2, failed: false });
    expect(await page.evaluate(() => deletion.reactionDeletes.every(url => url.startsWith('/channels/500/')))).toBe(true);
});

test('message-only cleanup makes no reaction requests', async ({ page }) => {
    await reactionFixture(page);
    const result = await page.evaluate(() => Lowcord.massDelete.start(deletion.target, 'channel'));
    expect(result).toMatchObject({ deleted: 1, reactionsRemoved: 0 });
    expect(await page.evaluate(() => deletion.reactionDeletes)).toEqual([]);
});

test('Stop settles an active reaction removal and prevents the next request', async ({ page }) => {
    await reactionFixture(page);
    await page.evaluate(() => {
        deletion.reactionGate = new Promise(resolve => { deletion.releaseReaction = resolve; });
        deletion.done = Lowcord.massDelete.start(deletion.target, 'channel', { reactions: true }).then(value => { deletion.result = value; });
    });
    await expect(page.locator('.lowcord-purge-bar')).toContainText('Removing reactions');
    await page.locator('.lowcord-purge-bar').hover();
    await page.locator('.lowcord-purge-bar').getByRole('button', { name: 'Stop' }).click();
    await page.evaluate(async () => { deletion.releaseReaction(); await deletion.done; });
    expect(await page.evaluate(() => deletion.result)).toMatchObject({ stopped: true, reactionsRemoved: 1 });
    expect(await page.evaluate(() => deletion.reactionDeletes.length)).toBe(1);
});

test('unavailable reaction histories report incomplete cleanup', async ({ page }) => {
    await reactionFixture(page, { guild: true });
    await page.evaluate(() => { deletion.denied = true; });
    const result = await page.evaluate(() => Lowcord.massDelete.start(deletion.target, 'server', { reactions: true }));
    expect(result).toMatchObject({ incomplete: true, reactionsRemoved: 3 });
    await expect(page.locator('.lowcord-toast')).toContainText('Some channel histories could not be checked');
});

test('switching accounts while history loads stops reaction removal', async ({ page }) => {
    await reactionFixture(page);
    await page.evaluate(() => {
        deletion.historyGate = new Promise(resolve => { deletion.releaseHistory = resolve; });
        deletion.done = Lowcord.massDelete.start(deletion.target, 'channel', { reactions: true }).then(value => { deletion.result = value; });
    });
    await expect.poll(() => page.evaluate(() => deletion.pages.length)).toBe(1);
    await page.evaluate(async () => {
        const store = Lowcord.store;
        Lowcord.store = name => name === 'UserStore' ? { getCurrentUser: () => ({ id: 'different' }) } : store(name);
        deletion.releaseHistory(); await deletion.done;
    });
    expect(await page.evaluate(() => deletion.result.stopped)).toBe(true);
    expect(await page.evaluate(() => deletion.reactionDeletes)).toEqual([]);
});

test('confirmation reaction option is opt-in and passes its selection to cleanup', async ({ page }) => {
    await reactionFixture(page);
    await page.evaluate(() => {
        const store = Lowcord.store;
        Lowcord.store = name => ({ SelectedChannelStore: { getChannelId: () => '500' },
            ChannelStore: { getChannel: () => ({ id: '500', recipients: [] }) } })[name] ?? store(name);
        Lowcord.massDelete.confirm();
    });
    const dialog = page.getByRole('dialog', { name: 'Delete your messages?' });
    await expect(dialog.getByRole('checkbox', { name: 'Also remove my reactions' })).not.toBeChecked();
    await dialog.getByRole('checkbox', { name: 'Also remove my reactions' }).check();
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect.poll(() => page.evaluate(() => deletion.reactionDeletes.length)).toBe(2);
    await expect(page.locator('.lowcord-purge-bar')).toHaveCount(0);
    await page.evaluate(() => Lowcord.massDelete.confirm());
    await expect(dialog.getByRole('checkbox', { name: 'Also remove my reactions' })).not.toBeChecked();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
});

test('repeat message cleanup reuses completed history checks and still finds new unindexed messages', async ({ page }) => {
    await reactionFixture(page);
    await page.evaluate(() => {
        deletion.messages = [];
        deletion.records = Array.from({ length: 350 }, (_, i) => ({ id: String(1000 - i), channel_id: '500', author: { id: '2' } }));
    });
    await page.evaluate(() => Lowcord.massDelete.start(deletion.target, 'channel'));
    expect(await page.evaluate(() => deletion.pages.length)).toBe(4);
    await page.evaluate(() => {
        const id = (BigInt(deletion.pages[0].query.before) + 1n).toString();
        deletion.records.unshift({ id, channel_id: '500', author: { id: '1' } });
        deletion.pages = [];
    });
    const result = await page.evaluate(() => Lowcord.massDelete.start(deletion.target, 'channel'));
    expect(result).toMatchObject({ deleted: 1, failed: false });
    expect(await page.evaluate(() => deletion.pages.length)).toBe(1);
});

test('history verification shows channel and message progress while no deletions are pending', async ({ page }) => {
    await reactionFixture(page);
    await page.evaluate(() => {
        deletion.messages = [];
        deletion.historyGate = new Promise(resolve => { deletion.releaseHistory = resolve; });
        deletion.done = Lowcord.massDelete.start(deletion.target, 'channel');
    });
    await expect.poll(() => page.evaluate(() => deletion.pages.length)).toBe(1);
    await expect(page.locator('.lowcord-purge-bar')).toContainText('Checking message history');
    await expect(page.locator('.lowcord-purge-bar')).toContainText('0 of 1 chats checked');
    await expect(page.locator('.lowcord-purge-bar')).not.toContainText('Looking for more');
    await page.evaluate(async () => { deletion.releaseHistory(); await deletion.done; });
});

test('history pages use available read quota instead of a fixed delay', async ({ page }) => {
    await pauseFixtureClock(page);
    await reactionFixture(page);
    await page.evaluate(() => {
        deletion.messages = [];
        deletion.records = Array.from({ length: 350 }, (_, i) => ({ id: String(1000 - i), channel_id: '500', author: { id: '2' } }));
        Lowcord.massDelete.pacing.search = 250;
        const get = Lowcord.RestAPI.get;
        Lowcord.RestAPI.get = async request => ({ ...await get(request), headers: { 'x-ratelimit-remaining': '10', 'x-ratelimit-reset-after': '1' } });
        deletion.done = Lowcord.massDelete.start(deletion.target, 'channel').then(result => { deletion.result = result; });
    });
    await page.clock.runFor(10);
    expect(await page.evaluate(() => deletion.result)).toMatchObject({ deleted: 0, failed: false });
    expect(await page.evaluate(() => deletion.pages.length)).toBe(4);
});

test('reaction cleanup bypasses completed message history checks', async ({ page }) => {
    await reactionFixture(page);
    await page.evaluate(() => { deletion.messages = []; });
    await page.evaluate(() => Lowcord.massDelete.start(deletion.target, 'channel'));
    await page.evaluate(() => { deletion.pages = []; });
    const result = await page.evaluate(() => Lowcord.massDelete.start(deletion.target, 'channel', { reactions: true }));
    expect(result).toMatchObject({ reactionsRemoved: 2, failed: false });
    expect(await page.evaluate(() => deletion.pages.length)).toBe(2);
});

test('failed history checks are not reused as completed scans', async ({ page }) => {
    await reactionFixture(page);
    await page.evaluate(() => {
        deletion.messages = [];
        const get = Lowcord.RestAPI.get;
        let pages = 0;
        Lowcord.RestAPI.get = async request => {
            if (request.url.endsWith('/messages') && ++pages === 2) throw { status: 403 };
            return get(request);
        };
    });
    expect(await page.evaluate(() => Lowcord.massDelete.start(deletion.target, 'channel'))).toMatchObject({ incomplete: true });
    await page.evaluate(() => { deletion.pages = []; });
    expect(await page.evaluate(() => Lowcord.massDelete.start(deletion.target, 'channel'))).toMatchObject({ incomplete: false });
    expect(await page.evaluate(() => deletion.pages.length)).toBe(2);
});

test('completed history checks belong only to the account that ran them', async ({ page }) => {
    await reactionFixture(page);
    await page.evaluate(() => { deletion.messages = []; });
    await page.evaluate(() => Lowcord.massDelete.start(deletion.target, 'channel'));
    await page.evaluate(() => {
        deletion.pages = [];
        const store = Lowcord.store;
        Lowcord.store = name => name === 'UserStore' ? { getCurrentUser: () => ({ id: '99' }) } : store(name);
    });
    await page.evaluate(() => Lowcord.massDelete.start(deletion.target, 'channel'));
    expect(await page.evaluate(() => deletion.pages.length)).toBe(2);
});

test('history paging waits for an exhausted read quota to reset', async ({ page }) => {
    await pauseFixtureClock(page);
    await reactionFixture(page);
    await page.evaluate(() => {
        deletion.messages = [];
        const get = Lowcord.RestAPI.get;
        Lowcord.RestAPI.get = async request => ({ ...await get(request), headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '.12' } });
        deletion.done = Lowcord.massDelete.start(deletion.target, 'channel').then(result => { deletion.result = result; });
    });
    await page.clock.runFor(119);
    expect(await page.evaluate(() => deletion.pages.length)).toBe(1);
    expect(await page.evaluate(() => deletion.result)).toBeUndefined();
    await page.clock.runFor(10);
    expect(await page.evaluate(() => deletion.pages.length)).toBe(2);
    expect(await page.evaluate(() => deletion.result)).toMatchObject({ failed: false });
});

test('a stale search cursor stops instead of cycling through the same results', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const get = Lowcord.RestAPI.get;
        Lowcord.RestAPI.get = async request => request.url.endsWith('/search')
            ? { body: { messages: [[{ id: '100', channel_id: '500', author: { id: '1' } }]] } }
            : get(request);
        return Lowcord.massDelete.start({ channelId: '500', channelName: 'Fixture' }, 'channel');
    });
    expect(result).toMatchObject({ deleted: 1, failed: true });
    expect(await page.evaluate(() => deletion.deletes)).toEqual(['/channels/500/messages/100']);
    await expect(page.locator('.lowcord-purge-bar')).toHaveCount(0);
});

test('scope rows, reaction choice and actions fit desktop and narrow dialogs', async ({ page }) => {
    await page.evaluate(() => {
        const store = Lowcord.store;
        Lowcord.store = name => ({
            SelectedChannelStore: { getChannelId: () => '500' },
            ChannelStore: { getChannel: () => ({ id: '500', name: 'general', guild_id: '900' }) },
            GuildStore: { getGuild: () => ({ name: 'Test server' }) },
        })[name] ?? store(name);
        Lowcord.massDelete.confirm();
    });
    const dialog = page.getByRole('dialog', { name: 'Delete your messages?' });
    const rows = dialog.locator('.lowcord-purge-options > label');
    const first = await rows.nth(0).boundingBox(), second = await rows.nth(1).boundingBox();
    expect(second.y).toBeGreaterThan(first.y);
    expect(first.width).toBe(second.width);
    await expect(dialog).not.toContainText('cannot be undone');
    const buttons = dialog.locator('.lowcord-dialog-actions button');
    const note = dialog.locator('.lowcord-purge-note');
    await expect(dialog.getByRole('checkbox')).not.toBeChecked();
    await expect(note).toBeHidden();
    await dialog.getByRole('checkbox').check();
    await expect(note).toBeVisible();
    await dialog.getByRole('checkbox').uncheck();
    await expect(note).toBeHidden();
    await dialog.getByRole('radio', { name: /All of Test server/ }).check();
    await page.screenshot({ path: '/tmp/lowcord-delete-dialog-b.png' });
    await buttons.nth(1).focus();
    await page.keyboard.press('Tab');
    await expect(dialog.getByRole('radio', { name: /All of Test server/ })).toBeFocused();
    await page.setViewportSize({ width: 360, height: 600 });
    expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeInViewport();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
});

test('keyboard focus opens the delete banner without a pointer', async ({ page }) => {
    await page.evaluate(() => {
        deletion.messages = [{ id: '100', channel_id: '500', author: { id: '1' } }];
        deletion.del = () => new Promise(resolve => { deletion.release = resolve; });
        deletion.start();
    });
    const bar = page.locator('.lowcord-purge-bar');
    const stop = bar.getByRole('button', { name: 'Stop' });
    await expect(bar).toBeVisible();
    await stop.focus();
    await expect.poll(() => bar.locator('.lowcord-purge-more').evaluate(node => node.getBoundingClientRect().height)).toBeGreaterThan(10);
    await expect.poll(async () => (await stop.boundingBox()).width).toBeGreaterThan(30);
    await page.keyboard.press('Enter');
    await expect(bar).toContainText('Stopping…');
    await page.evaluate(async () => { deletion.release(); await deletion.done; });
});

test('reaction progress separates counts and keeps long scope names inside the banner', async ({ page }) => {
    await reactionFixture(page);
    await page.evaluate(() => {
        document.querySelector('.channelTextArea_test').style.cssText = 'position:fixed;left:300px;right:32px;bottom:24px;height:60px';
        deletion.historyGate = new Promise(resolve => { deletion.releaseHistory = resolve; });
        deletion.done = Lowcord.massDelete.start({ ...deletion.target, channelName: '#a-long-channel-name-for-checking-layout' }, 'channel', { reactions: true });
    });
    const bar = page.locator('.lowcord-purge-bar');
    await expect(bar.locator('.lowcord-purge-count')).toHaveText(/^\d+ deleted · \d+ reactions?$/);
    await bar.hover();
    await expect.poll(async () => (await bar.boundingBox()).height).toBeLessThan(80);
    await page.screenshot({ path: '/tmp/lowcord-delete-progress-b.png' });
    await page.setViewportSize({ width: 360, height: 600 });
    await page.evaluate(() => { document.querySelector('.channelTextArea_test').style.left = '16px'; });
    await bar.hover();
    await expect.poll(async () => (await bar.boundingBox()).x >= 16).toBe(true);
    await expect.poll(() => bar.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await expect(bar.getByRole('button', { name: 'Stop' })).toBeInViewport();
    await bar.getByRole('button', { name: 'Stop' }).click();
    await page.evaluate(async () => { deletion.releaseHistory(); await deletion.done; });
    await expect(bar).toHaveCount(0);
});

test('recent history stops at the 24-hour recency window for real snowflakes and still deletes recent unindexed messages', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const EPOCH = 1420070400000n;
        const snowflake = (msAgo, seq = 0n) => (((BigInt(Date.now() - msAgo) - EPOCH) << 22n) + seq).toString();
        const ownOld = { id: snowflake(10 * 86_400_000), channel_id: '500', author: { id: '1' } };
        const ownRecent = { id: snowflake(60_000), channel_id: '500', author: { id: '1' } };
        deletion.messages = [ownOld];
        // 1 recent own message + 120 messages from 3 days ago (outside 24h window)
        const history = [
            ownRecent,
            ...Array.from({ length: 120 }, (_, i) => ({
                id: snowflake(3 * 86_400_000 + i * 1000, BigInt(i)),
                channel_id: '500',
                author: { id: '2' },
            })),
        ];
        deletion.pages = [];
        const get = Lowcord.RestAPI.get;
        Lowcord.RestAPI.get = async request => {
            if (request.url === '/channels/500/messages') {
                deletion.pages.push(request.query);
                return { body: history.filter(m => BigInt(m.id) < BigInt(request.query.before)).slice(0, 100) };
            }
            return get(request);
        };
        return Lowcord.massDelete.start({ channelId: '500', channelName: 'Fixture' }, 'channel');
    });
    expect(result).toMatchObject({ deleted: 2, failed: false, incomplete: false });
    // Stops after page 1 because oldest message on page 1 is older than 24h.
    expect(await page.evaluate(() => deletion.pages.length)).toBe(1);
    await expect(page.locator('.lowcord-purge-bar')).toHaveCount(0);
    await expect(page.locator('.lowcord-toast')).toContainText('Deleted 2 messages');
    await expect(page.locator('.lowcord-toast')).toContainText('Finished cleaning Fixture');
});

test('server cleanup skips unreadable, empty, and inactive channels without false incomplete warnings', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const EPOCH = 1420070400000n;
        const snowflake = msAgo => ((BigInt(Date.now() - msAgo) - EPOCH) << 22n).toString();
        const oldSnowflake = snowflake(5 * 86_400_000);
        const recentSnowflake = snowflake(60_000);
        const store = Lowcord.store;
        Lowcord.store = name => {
            if (name === 'ChannelStore') return {
                getChannel: id => ({ id, guild_id: '900', last_message_id: id === '502' ? null : oldSnowflake }),
            };
            if (name === 'PermissionStore') return {
                can: (_bit, channel) => channel.id !== '504',
            };
            return store(name);
        };
        deletion.messages = [{ id: oldSnowflake, channel_id: '500', author: { id: '1' } }];
        deletion.historyChannels = [];
        const get = Lowcord.RestAPI.get;
        Lowcord.RestAPI.get = async request => {
            if (request.url === '/guilds/900/channels') {
                return { body: [
                    { id: '500', type: 0, last_message_id: oldSnowflake },      // at boundary -> skip
                    { id: '501', type: 0, last_message_id: recentSnowflake },   // recent -> check
                    { id: '502', type: 0, last_message_id: null },              // empty -> skip
                    { id: '503', type: 0, last_message_id: oldSnowflake },      // inactive >24h -> skip
                    { id: '504', type: 0, last_message_id: recentSnowflake },   // unreadable -> skip
                ] };
            }
            if (request.url === '/guilds/900/threads/active') return { body: { threads: [] } };
            if (request.url.endsWith('/messages')) {
                const ch = request.url.split('/')[2];
                deletion.historyChannels.push(ch);
                return { body: ch === '501' ? [{ id: recentSnowflake, channel_id: '501', author: { id: '1' } }] : [] };
            }
            return get(request);
        };
        return Lowcord.massDelete.start({ channelId: '500', guildId: '900', channelName: '#general', guildName: 'Server' }, 'server');
    });
    expect(result).toMatchObject({ deleted: 2, failed: false, incomplete: false });
    expect(await page.evaluate(() => deletion.historyChannels)).toEqual(['501']);
    await expect(page.locator('.lowcord-purge-bar')).toHaveCount(0);
});

test('stuck 202 indexing falls back to full history scan instead of spinning forever', async ({ page }) => {
    const result = await page.evaluate(async () => {
        const EPOCH = 1420070400000n;
        const oldSnowflake = ((BigInt(Date.now() - 10 * 86_400_000) - EPOCH) << 22n).toString();
        Lowcord.massDelete.pacing.maxIndexingAttempts = 2;
        deletion.indexingCalls = 0;
        const get = Lowcord.RestAPI.get;
        Lowcord.RestAPI.get = async request => {
            if (request.url.endsWith('/search')) {
                deletion.indexingCalls++;
                return { status: 202, body: { retry_after: 0 } };
            }
            if (request.url === '/channels/500/messages') {
                return { body: [{ id: oldSnowflake, channel_id: '500', author: { id: '1' } }] };
            }
            return get(request);
        };
        return Lowcord.massDelete.start({ channelId: '500', channelName: 'Fixture' }, 'channel');
    });
    expect(result).toMatchObject({ deleted: 1, failed: false });
    expect(await page.evaluate(() => deletion.indexingCalls)).toBe(3);
    await expect(page.locator('.lowcord-purge-bar')).toHaveCount(0);
    await expect(page.locator('.lowcord-toast')).toContainText('Deleted 1 message');
});

test('persistent 429 rate limits stop cleanly and remove the spinner instead of hanging forever', async ({ page }) => {
    const result = await page.evaluate(async () => {
        Lowcord.massDelete.pacing.maxRateLimitRetries = 2;
        const get = Lowcord.RestAPI.get;
        Lowcord.RestAPI.get = async request => {
            if (request.url.endsWith('/search')) throw { status: 429, body: { retry_after: 0.001 } };
            return get(request);
        };
        return Lowcord.massDelete.start({ channelId: '500', channelName: 'Fixture' }, 'channel');
    });
    expect(result).toMatchObject({ deleted: 0, failed: true });
    await expect(page.locator('.lowcord-purge-bar')).toHaveCount(0);
    await expect(page.locator('.lowcord-toast')).toContainText('Discord did not respond');
});

test('archived or inaccessible channels skip remaining queued messages without redundant delete requests', async ({ page }) => {
    const result = await page.evaluate(async () => {
        deletion.messages = Array.from({ length: 5 }, (_, i) => ({ id: String(1000 - i), channel_id: '500', author: { id: '1' } }));
        deletion.delCalls = 0;
        deletion.del = async () => {
            deletion.delCalls++;
            throw { status: 400, body: { code: 50083 } };
        };
        return Lowcord.massDelete.start({ channelId: '500', channelName: 'Fixture' }, 'channel');
    });
    expect(result).toMatchObject({ deleted: 0, skipped: 5, failed: false });
    expect(await page.evaluate(() => deletion.delCalls)).toBe(1);
    await expect(page.locator('.lowcord-purge-bar')).toHaveCount(0);
});

test('nuke deletes own messages and reactions across every DM and group DM without closing DMs', async ({ page }) => {
    const outcome = await page.evaluate(async () => {
        const store = Lowcord.store;
        Lowcord.store = name => {
            if (name === 'ChannelStore') return {
                getSortedPrivateChannels: () => [
                    { id: 'dm-extra', type: 1, last_message_id: '500' },
                    { id: 'guild-ch', type: 0, guild_id: '900', last_message_id: '999' },
                ],
                getChannel: id => id === 'dm-extra' ? { id: 'dm-extra', type: 1, last_message_id: '500' } : null,
            };
            return store(name);
        };
        const records = {
            'dm-1': [
                // 105 messages to force multi-page pagination
                { id: '3000', channel_id: 'dm-1', author: { id: '1' }, reactions: [{ me: true, emoji: { name: '🔥' } }] },
                ...Array.from({ length: 103 }, (_, i) => ({
                    id: String(2900 - i), channel_id: 'dm-1', author: { id: '2' },
                    reactions: i === 102 ? [
                        { me: true, emoji: { name: '👍', id: null } },
                        { me: true, emoji: { name: 'wave', id: '777' } },
                        { me: false, me_burst: true, emoji: { name: '⚡', id: null } },
                    ] : [],
                })),
                { id: '100', channel_id: 'dm-1', author: { id: '1' } },
            ],
            'dm-group': [
                { id: '600', channel_id: 'dm-group', author: { id: '1' } },
                // System call message: cannot be deleted (50021), but own reaction on it should still be removed
                { id: '550', channel_id: 'dm-group', author: { id: '1' }, type: 3, reactions: [{ me: true, emoji: { name: '❤️' } }] },
                // Message newer than cutoff must stay untouched
                { id: '9999999999999999999', channel_id: 'dm-group', author: { id: '1' } },
            ],
            'dm-extra': [
                { id: '500', channel_id: 'dm-extra', author: { id: '1' } },
            ],
            'guild-ch': [
                { id: '999', channel_id: 'guild-ch', author: { id: '1' } },
            ],
        };
        const fetched = [], messageDeletes = [], reactionDeletes = [], channelCloses = [];
        Object.assign(Lowcord.RestAPI, {
            async get({ url, query }) {
                fetched.push(url);
                if (url === '/users/@me/channels') {
                    return { body: [
                        { id: 'dm-1', type: 1, last_message_id: '3000' },
                        { id: 'dm-group', type: 3, last_message_id: '600' },
                        { id: 'dm-empty', type: 1, last_message_id: null },
                    ] };
                }
                if (url.endsWith('/messages')) {
                    const id = url.split('/')[2];
                    const list = (records[id] ?? []).filter(m => BigInt(m.id) < BigInt(query.before));
                    return { body: list.slice(0, query.limit ?? 100), headers: { 'x-ratelimit-remaining': '5', 'x-ratelimit-reset-after': '1' } };
                }
                return { body: [] };
            },
            async del({ url }) {
                if (/^\/channels\/[^/]+$/.test(url)) channelCloses.push(url);
                if (url.includes('/reactions/')) {
                    reactionDeletes.push(url);
                    return { headers: { 'x-ratelimit-remaining': '5', 'x-ratelimit-reset-after': '0.25' } };
                }
                if (url === '/channels/dm-group/messages/550') throw { status: 400, body: { code: 50021 } };
                messageDeletes.push(url);
                return { headers: { 'x-ratelimit-remaining': '5', 'x-ratelimit-reset-after': '1' } };
            },
        });
        const result = await Lowcord.massDelete.start(null, 'nuke');
        return { result, fetched, messageDeletes, reactionDeletes, channelCloses };
    });
    expect(outcome.result).toMatchObject({ deleted: 4, skipped: 1, reactionsRemoved: 3, reactionsSkipped: 1, stopped: false, failed: false, incomplete: false });
    expect(outcome.channelCloses).toEqual([]);
    expect(outcome.fetched.some(url => url.endsWith('/search'))).toBe(false);
    expect(outcome.fetched.some(url => url.includes('dm-empty'))).toBe(false);
    expect(outcome.fetched.some(url => url.includes('guild-ch'))).toBe(false);
    expect(outcome.messageDeletes.sort()).toEqual([
        '/channels/dm-1/messages/100',
        '/channels/dm-1/messages/3000',
        '/channels/dm-extra/messages/500',
        '/channels/dm-group/messages/600',
    ]);
    // Reaction on deleted own message 3000 was NOT redundantly requested; reaction on undeletable 550 WAS removed.
    expect(outcome.reactionDeletes.sort()).toEqual([
        `/channels/dm-1/messages/2798/reactions/${encodeURIComponent('👍')}/@me`,
        `/channels/dm-1/messages/2798/reactions/${encodeURIComponent('wave:777')}/@me`,
        `/channels/dm-group/messages/550/reactions/${encodeURIComponent('❤️')}/@me`,
    ]);
    await expect(page.locator('.lowcord-purge-bar')).toHaveCount(0);
    await expect(page.locator('.lowcord-toast')).toContainText('Deleted 4 messages and removed 3 reactions');
    await expect(page.locator('.lowcord-toast')).toContainText('Finished cleaning all DMs');
});

test('nuke rotates across ready DMs during per-channel rate-limit cooldowns and runs reactions on their own bucket', async ({ page }) => {
    await pauseFixtureClock(page);
    await page.evaluate(() => {
        const dms = Array.from({ length: 10 }, (_, i) => `dm-${i}`);
        const buckets = new Map();
        const getBucket = (key, limit, windowMs) => {
            const now = performance.now();
            let b = buckets.get(key);
            if (!b || now >= b.resetAt) { b = { remaining: limit, resetAt: now + windowMs }; buckets.set(key, b); }
            return b;
        };
        deletion.active = 0; deletion.maxActive = 0; deletion.rateLimited = 0;
        deletion.reactionFinishedAt = 0; deletion.secondMsgAt = 0;
        const records = Object.fromEntries(dms.map((id, idx) => [id, [
            ...Array.from({ length: 10 }, (_, m) => ({ id: String(1000 - m), channel_id: id, author: { id: '1' } })),
            ...(idx === 0 ? [{ id: '500', channel_id: id, author: { id: '2' }, reactions: [{ me: true, emoji: { name: '✅' } }] }] : []),
        ]]));
        Object.assign(Lowcord.RestAPI, {
            async get({ url, query }) {
                if (url === '/users/@me/channels') {
                    return { body: dms.map(id => ({ id, type: 1, last_message_id: '1000' })) };
                }
                const id = url.split('/')[2];
                const list = (records[id] ?? []).filter(m => BigInt(m.id) < BigInt(query.before));
                return { body: list, headers: { 'x-ratelimit-remaining': '5', 'x-ratelimit-reset-after': '1' } };
            },
            async del({ url }) {
                const isReaction = url.includes('/reactions/');
                const ch = url.split('/')[2];
                const b = getBucket(`${isReaction ? 'rx' : 'msg'}:${ch}`, isReaction ? 4 : 5, isReaction ? 1000 : 5000);
                if (b.remaining <= 0) {
                    deletion.rateLimited++;
                    throw { status: 429, body: { retry_after: Math.max(0.05, (b.resetAt - performance.now()) / 1000) } };
                }
                const left = --b.remaining, resetAt = b.resetAt;
                deletion.maxActive = Math.max(deletion.maxActive, ++deletion.active);
                await new Promise(resolve => setTimeout(resolve, 20));
                deletion.active--;
                deletion.deletes.push(url);
                if (isReaction) deletion.reactionFinishedAt = performance.now();
                return { headers: { 'x-ratelimit-remaining': String(left), 'x-ratelimit-reset-after': String(Math.max(0, resetAt - performance.now()) / 1000) } };
            },
        });
        deletion.startedAt = performance.now();
        deletion.done = Lowcord.massDelete.start(null, 'nuke').then(result => {
            deletion.elapsed = performance.now() - deletion.startedAt;
            deletion.result = result;
        });
    });
    // 100 deletes across 10 DMs (5/5s each): rotating across ready DMs completes in ~6s, not 50s!
    await page.clock.runFor(10_000);
    expect(await page.evaluate(() => deletion.result)).toMatchObject({ deleted: 100, reactionsRemoved: 1, failed: false });
    expect(await page.evaluate(() => ({ rateLimited: deletion.rateLimited, maxActive: deletion.maxActive })))
        .toMatchObject({ rateLimited: 0 });
    expect(await page.evaluate(() => deletion.maxActive)).toBeLessThanOrEqual(32);
    expect(await page.evaluate(() => deletion.maxActive)).toBeGreaterThan(8);
    expect(await page.evaluate(() => deletion.elapsed)).toBeLessThan(7000);
    // Reaction in dm-0 completed immediately (~<500ms), not blocked by dm-0's 5s message cooldown.
    expect(await page.evaluate(() => deletion.reactionFinishedAt - deletion.startedAt)).toBeLessThan(500);
});

test('nuke confirmation requires a second step, auto-checks reactions, and works without an open chat', async ({ page }) => {
    await page.evaluate(() => {
        const store = Lowcord.store;
        Lowcord.store = name => ({
            SelectedChannelStore: { getChannelId: () => '500' },
            ChannelStore: { getChannel: () => ({ id: '500', recipients: ['2'] }) },
            UserStore: { getCurrentUser: () => ({ id: '1' }), getUser: () => ({ username: 'Sam' }) },
        })[name] ?? store(name);
        deletion.nukeCalls = [];
        Object.assign(Lowcord.RestAPI, {
            async get({ url }) {
                deletion.nukeCalls.push(`GET ${url}`);
                if (url === '/users/@me/channels') return { body: [{ id: '500', type: 1, last_message_id: '100' }] };
                return { body: [{ id: '100', channel_id: '500', author: { id: '1' } }] };
            },
            async del({ url }) {
                deletion.nukeCalls.push(`DELETE ${url}`);
                return { headers: { 'x-ratelimit-remaining': '5', 'x-ratelimit-reset-after': '1' } };
            },
        });
        Lowcord.massDelete.confirm();
    });
    const dialog = page.getByRole('dialog', { name: 'Delete your messages?' });
    await expect(dialog.getByRole('radio', { name: /Sam/ })).toBeChecked();
    await expect(dialog.getByRole('checkbox', { name: 'Also remove my reactions' })).not.toBeChecked();
    await expect(dialog.getByRole('button', { name: 'Delete', exact: true })).toBeVisible();

    // Selecting Nuke auto-checks reactions and updates button label
    await dialog.getByRole('radio', { name: /Nuke all DMs/ }).check();
    await expect(dialog.getByRole('checkbox', { name: 'Also remove my reactions' })).toBeChecked();
    await expect(dialog.getByRole('button', { name: 'Nuke', exact: true })).toBeVisible();

    // Switching back restores previous reaction checkbox state
    await dialog.getByRole('radio', { name: /Sam/ }).check();
    await expect(dialog.getByRole('checkbox', { name: 'Also remove my reactions' })).not.toBeChecked();

    // Re-select Nuke -> Step 2 confirmation
    await dialog.getByRole('radio', { name: /Nuke all DMs/ }).check();
    await dialog.getByRole('button', { name: 'Nuke', exact: true }).click();
    const nukeDialog = page.getByRole('dialog', { name: 'Nuke all DMs?' });
    await expect(nukeDialog).toBeVisible();
    await expect(nukeDialog.getByRole('button', { name: 'Back', exact: true })).toBeFocused();
    await expect(nukeDialog.getByRole('radiogroup')).toBeHidden();
    // Going back returns to Step 1
    await nukeDialog.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(dialog.getByRole('radiogroup')).toBeVisible();
    // Confirm Nuke
    await dialog.getByRole('button', { name: 'Nuke', exact: true }).click();
    await nukeDialog.getByRole('button', { name: 'Nuke all DMs', exact: true }).click();
    await expect(nukeDialog).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => deletion.nukeCalls)).toEqual([
        'GET /users/@me/channels',
        'GET /channels/500/messages',
        'DELETE /channels/500/messages/100',
    ]);
    await expect(page.locator('.lowcord-purge-bar')).toHaveCount(0);

    // Also works when no DM or channel is currently open (e.g. Friends screen)
    await page.evaluate(() => {
        const store = Lowcord.store;
        Lowcord.store = name => name === 'SelectedChannelStore' ? { getChannelId: () => null } : store(name);
        Lowcord.massDelete.confirm();
    });
    const homeDialog = page.getByRole('dialog', { name: 'Delete your messages?' });
    await expect(homeDialog.getByRole('radio', { name: /Nuke all DMs/ })).toBeChecked();
    await expect(homeDialog.getByRole('checkbox', { name: 'Also remove my reactions' })).toBeChecked();
    await homeDialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(homeDialog).toHaveCount(0);
});

test('nuke Stop settles active requests and reports partial 403 DMs cleanly', async ({ page }) => {
    const partial = await page.evaluate(async () => {
        Object.assign(Lowcord.RestAPI, {
            async get({ url }) {
                if (url === '/users/@me/channels') return { body: [
                    { id: 'dm-ok', type: 1, last_message_id: '100' },
                    { id: 'dm-denied', type: 3, last_message_id: '200' },
                ] };
                if (url === '/channels/dm-denied/messages') throw { status: 403 };
                return { body: [{ id: '100', channel_id: 'dm-ok', author: { id: '1' } }] };
            },
            async del() { return { headers: { 'x-ratelimit-remaining': '5', 'x-ratelimit-reset-after': '1' } }; },
        });
        return Lowcord.massDelete.start(null, 'nuke');
    });
    expect(partial).toMatchObject({ deleted: 1, incomplete: true, failed: false });
    await expect(page.locator('.lowcord-toast')).toContainText('Some DM histories could not be checked');

    // Now verify Stop during an active nuke settles in-flight requests and stops cleanly
    await page.evaluate(() => {
        const gate = new Promise(resolve => { deletion.release = resolve; });
        deletion.delCount = 0;
        Object.assign(Lowcord.RestAPI, {
            async get({ url }) {
                if (url === '/users/@me/channels') return { body: [{ id: 'dm-1', type: 1, last_message_id: '200' }] };
                return { body: Array.from({ length: 10 }, (_, i) => ({ id: String(200 - i), channel_id: 'dm-1', author: { id: '1' } })) };
            },
            async del() {
                deletion.delCount++;
                await gate;
                return { headers: { 'x-ratelimit-remaining': '5', 'x-ratelimit-reset-after': '1' } };
            },
        });
        deletion.done = Lowcord.massDelete.start(null, 'nuke').then(r => { deletion.result = r; });
    });
    await expect.poll(() => page.evaluate(() => deletion.delCount)).toBe(1);
    await page.evaluate(() => Lowcord.massDelete.stop());
    expect(await page.evaluate(() => Lowcord.massDelete.active)).toBe(true);
    await page.evaluate(async () => { deletion.release(); await deletion.done; });
    expect(await page.evaluate(() => deletion.result)).toMatchObject({ deleted: 1, stopped: true, failed: false });
    expect(await page.evaluate(() => Lowcord.massDelete.active)).toBe(false);
});

test('nuke lets you exclude or select specific DMs via filter and checkboxes', async ({ page }) => {
    await page.evaluate(() => {
        const store = Lowcord.store;
        Lowcord.store = name => ({
            SelectedChannelStore: { getChannelId: () => 'dm-alice' },
            ChannelStore: {
                getChannel: id => id === 'dm-alice' ? { id: 'dm-alice', type: 1, recipients: ['u-alice'] } : null,
                getSortedPrivateChannels: () => [],
            },
            UserStore: {
                getCurrentUser: () => ({ id: '1' }),
                getUser: id => ({ 'u-alice': { id: 'u-alice', username: 'alice', globalName: 'Alice' } })[id],
            },
        })[name] ?? store(name);
        deletion.touched = [];
        Object.assign(Lowcord.RestAPI, {
            async get({ url }) {
                if (url === '/users/@me/channels') {
                    return { body: [
                        { id: 'dm-alice', type: 1, last_message_id: '300', recipients: [{ id: 'u-alice', username: 'alice', global_name: 'Alice' }] },
                        { id: 'dm-bob', type: 1, last_message_id: '200', recipients: [{ id: 'u-bob', username: 'bob', global_name: 'Bob' }] },
                        { id: 'dm-group', type: 3, last_message_id: '100', name: 'Weekend Crew', recipients: [{ id: 'u-alice' }, { id: 'u-bob' }] },
                    ] };
                }
                const id = url.split('/')[2];
                return { body: [{ id: '100', channel_id: id, author: { id: '1' } }], headers: { 'x-ratelimit-remaining': '5', 'x-ratelimit-reset-after': '1' } };
            },
            async del({ url }) {
                deletion.touched.push(url);
                return { headers: { 'x-ratelimit-remaining': '5', 'x-ratelimit-reset-after': '1' } };
            },
        });
        Lowcord.massDelete.confirm();
    });
    const dialog = page.getByRole('dialog', { name: 'Delete your messages?' });
    const nukeAllRadio = dialog.getByRole('radio', { name: /Nuke all DMs/ });
    const nukeSelectedRadio = dialog.getByRole('radio', { name: /Nuke selected DMs/ });
    const allBox = await nukeAllRadio.locator('..').boundingBox();
    const selBox = await nukeSelectedRadio.locator('..').boundingBox();
    expect(selBox.y).toBeGreaterThan(allBox.y);
    await nukeSelectedRadio.check();
    await expect(dialog.getByRole('checkbox', { name: 'Also remove my reactions' })).toBeChecked();
    await dialog.getByRole('button', { name: 'Select DMs', exact: true }).click();
    const nukeDialog = page.getByRole('dialog', { name: 'Nuke selected DMs' });
    await expect(nukeDialog.locator('.lowcord-purge-dm-count')).toHaveText('3 of 3 DMs selected');
    await expect(nukeDialog.getByRole('button', { name: 'Nuke all DMs', exact: true })).toBeEnabled();

    // Exclude Bob -> 2 of 3 selected
    await nukeDialog.getByRole('checkbox', { name: /Bob/ }).uncheck();
    await expect(nukeDialog.locator('.lowcord-purge-dm-count')).toHaveText('2 of 3 DMs selected');
    await expect(nukeDialog.getByRole('button', { name: 'Nuke 2 DMs', exact: true })).toBeEnabled();

    // Deselect all disables the button; filter and select only Weekend Crew
    await nukeDialog.getByRole('button', { name: 'Deselect all' }).click();
    await expect(nukeDialog.getByRole('button', { name: 'Select DMs to nuke', exact: true })).toBeDisabled();
    await nukeDialog.getByRole('searchbox', { name: 'Filter DMs' }).fill('weekend');
    await expect(nukeDialog.locator('.lowcord-purge-dm-item')).toHaveCount(1);
    await nukeDialog.getByRole('checkbox', { name: /Weekend Crew/ }).check();
    await expect(nukeDialog.getByRole('button', { name: 'Nuke 1 DM', exact: true })).toBeEnabled();

    await nukeDialog.getByRole('button', { name: 'Nuke 1 DM', exact: true }).click();
    await expect(nukeDialog).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => deletion.touched)).toEqual(['/channels/dm-group/messages/100']);
    await expect(page.locator('.lowcord-toast')).toContainText('Finished cleaning selected DMs');
});

test('block-after-nuke blocks 1-on-1 DM users only after their DM finishes, skipping groups, failures, and stopped DMs', async ({ page }) => {
    const outcome = await page.evaluate(async () => {
        const events = [];
        Object.assign(Lowcord.RestAPI, {
            async get({ url }) {
                if (url === '/users/@me/channels') {
                    return { body: [
                        { id: 'dm-1', type: 1, last_message_id: '500', recipients: [{ id: 'u-1', username: 'sam' }] },
                        { id: 'dm-group', type: 3, last_message_id: '400', name: 'Group', recipients: [{ id: 'u-1' }, { id: 'u-2' }] },
                        { id: 'dm-denied', type: 1, last_message_id: '300', recipients: [{ id: 'u-3', username: 'denied' }] },
                        { id: 'dm-empty', type: 1, last_message_id: null, recipients: [{ id: 'u-4', username: 'empty' }] },
                    ] };
                }
                if (url === '/channels/dm-denied/messages') throw { status: 403 };
                if (url === '/channels/dm-1/messages') {
                    return { body: [
                        { id: '500', channel_id: 'dm-1', author: { id: '1' } },
                        { id: '490', channel_id: 'dm-1', author: { id: 'u-1' }, reactions: [{ me: true, emoji: { name: '👍' } }] },
                    ], headers: { 'x-ratelimit-remaining': '5', 'x-ratelimit-reset-after': '1' } };
                }
                return { body: [{ id: '400', channel_id: 'dm-group', author: { id: '1' } }], headers: { 'x-ratelimit-remaining': '5', 'x-ratelimit-reset-after': '1' } };
            },
            async del({ url }) {
                events.push(`DEL ${url}`);
                return { headers: { 'x-ratelimit-remaining': '5', 'x-ratelimit-reset-after': '1' } };
            },
            async put({ url, body }) {
                events.push(`PUT ${url} ${JSON.stringify(body)}`);
                return { headers: { 'x-ratelimit-remaining': '5', 'x-ratelimit-reset-after': '1' } };
            },
        });
        const result = await Lowcord.massDelete.start(null, 'nuke', { blockAfter: true });
        return { result, events };
    });
    expect(outcome.result).toMatchObject({ deleted: 2, reactionsRemoved: 1, blocked: 2, blockFailed: 0, incomplete: true, failed: false });
    // u-1 must be blocked ONLY AFTER both message 500 AND reaction on 490 were deleted
    const msgIdx = outcome.events.indexOf('DEL /channels/dm-1/messages/500');
    const rxIdx = outcome.events.indexOf(`DEL /channels/dm-1/messages/490/reactions/${encodeURIComponent('👍')}/@me`);
    const blockU1Idx = outcome.events.indexOf('PUT /users/@me/relationships/u-1 {"type":2}');
    expect(blockU1Idx).toBeGreaterThan(msgIdx);
    expect(blockU1Idx).toBeGreaterThan(rxIdx);
    // Empty DM u-4 was blocked; group DM u-2 and failed DM u-3 were NOT blocked
    expect(outcome.events).toContain('PUT /users/@me/relationships/u-4 {"type":2}');
    expect(outcome.events.some(e => e.includes('u-2'))).toBe(false);
    expect(outcome.events.some(e => e.includes('u-3'))).toBe(false);
    await expect(page.locator('.lowcord-toast')).toContainText('Blocked 2 users');
});

test('single DM splits <14d and >=14d messages across dual search cursors and independent age buckets', async ({ page }) => {
    await pauseFixtureClock(page);
    await page.evaluate(() => {
        const EPOCH = 1420070400000n;
        const snowflake = (msAgo, seq = 0n) => (((BigInt(Date.now() - msAgo) - EPOCH) << 22n) + seq).toString();
        const recentMsgs = Array.from({ length: 30 }, (_, i) => ({
            id: snowflake(2 * 86_400_000 + i * 1000, BigInt(i)),
            channel_id: '500',
            author: { id: '1' },
        }));
        const oldMsgs = Array.from({ length: 30 }, (_, i) => ({
            id: snowflake(30 * 86_400_000 + i * 1000, BigInt(i)),
            channel_id: '500',
            author: { id: '1' },
        }));
        deletion.messages = [...recentMsgs, ...oldMsgs];
        const buckets = new Map();
        const fourteenDaysAgo = Date.now() - 14 * 86_400_000;
        const getBucket = key => {
            const now = performance.now();
            let b = buckets.get(key);
            if (!b || now >= b.resetAt) { b = { remaining: 5, resetAt: now + 5000 }; buckets.set(key, b); }
            return b;
        };
        deletion.rateLimited = 0;
        deletion.del = async url => {
            const id = url.split('/').pop();
            const createdMs = Number((BigInt(id) >> 22n) + EPOCH);
            const tier = createdMs >= fourteenDaysAgo ? 'recent' : 'old';
            const b = getBucket(tier);
            if (b.remaining <= 0) {
                deletion.rateLimited++;
                throw { status: 429, body: { retry_after: Math.max(0.05, (b.resetAt - performance.now()) / 1000) } };
            }
            const left = --b.remaining, resetAt = b.resetAt;
            await new Promise(resolve => setTimeout(resolve, 20));
            deletion.deletes.push(url);
            return { headers: { 'x-ratelimit-remaining': String(left), 'x-ratelimit-reset-after': String(Math.max(0, resetAt - performance.now()) / 1000) } };
        };
        deletion.startedAt = performance.now();
        deletion.done = Lowcord.massDelete.start({ channelId: '500', channelName: 'Fixture' }, 'channel').then(r => {
            deletion.elapsed = performance.now() - deletion.startedAt;
            deletion.result = r;
        });
    });
    // 60 messages (30 recent + 30 old) at 5/5s per bucket completes in ~26s (2x parallel), NOT 55s!
    await page.clock.runFor(30_000);
    expect(await page.evaluate(() => deletion.result)).toMatchObject({ deleted: 60, failed: false });
    expect(await page.evaluate(() => deletion.rateLimited)).toBe(0);
    expect(await page.evaluate(() => deletion.elapsed)).toBeLessThan(28_000);
});

test('server mode rotates across ready channels without stalling on sleeping 429 buckets', async ({ page }) => {
    await pauseFixtureClock(page);
    await page.evaluate(() => {
        deletion.target = { channelId: '500', guildId: '900', guildName: 'Server' };
        deletion.scope = 'server';
        // 20 channels x 10 messages = 200 messages total
        deletion.messages = Array.from({ length: 200 }, (_, i) => ({
            id: String(50000 - i),
            channel_id: String(500 + (i % 20)),
            author: { id: '1' },
        }));
        const buckets = new Map();
        const getBucket = ch => {
            const now = performance.now();
            let b = buckets.get(ch);
            if (!b || now >= b.resetAt) { b = { remaining: 5, resetAt: now + 5000 }; buckets.set(ch, b); }
            return b;
        };
        deletion.rateLimited = 0;
        deletion.del = async url => {
            const ch = url.split('/')[2];
            const b = getBucket(ch);
            if (b.remaining <= 0) {
                deletion.rateLimited++;
                throw { status: 429, body: { retry_after: Math.max(0.05, (b.resetAt - performance.now()) / 1000) } };
            }
            const left = --b.remaining, resetAt = b.resetAt;
            await new Promise(resolve => setTimeout(resolve, 20));
            deletion.deletes.push(url);
            return { headers: { 'x-ratelimit-remaining': String(left), 'x-ratelimit-reset-after': String(Math.max(0, resetAt - performance.now()) / 1000) } };
        };
        deletion.startedAt = performance.now();
        deletion.done = Lowcord.massDelete.start(deletion.target, 'server').then(r => {
            deletion.elapsed = performance.now() - deletion.startedAt;
            deletion.result = r;
        });
    });
    // 200 messages across 20 channels (5/5s each) finishes in ~9s (vs ~50s+ with old 4-lane blocking queue)!
    await page.clock.runFor(12_000);
    expect(await page.evaluate(() => deletion.result)).toMatchObject({ deleted: 200, failed: false });
    expect(await page.evaluate(() => deletion.rateLimited)).toBe(0);
    expect(await page.evaluate(() => deletion.elapsed)).toBeLessThan(10_000);
});

test('headerless adaptive AIMD learns bucket size and avoids artificial per-message delay spirals', async ({ page }) => {
    await pauseFixtureClock(page);
    await page.evaluate(() => {
        deletion.messages = Array.from({ length: 25 }, (_, i) => ({ id: String(5000 - i), channel_id: '500', author: { id: '1' } }));
        let remaining = 5, resetAt = performance.now() + 5000;
        deletion.rateLimited = 0;
        deletion.del = async url => {
            const now = performance.now();
            if (now >= resetAt) { remaining = 5; resetAt = now + 5000; }
            if (remaining <= 0) {
                deletion.rateLimited++;
                throw { status: 429, body: { retry_after: Math.max(0.05, (resetAt - now) / 1000) } };
            }
            remaining--;
            await new Promise(resolve => setTimeout(resolve, 20));
            deletion.deletes.push(url);
            // No X-RateLimit-* headers returned, matching real Discord user-token responses.
            return {};
        };
        deletion.startedAt = performance.now();
        deletion.done = Lowcord.massDelete.start({ channelId: '500', channelName: 'Fixture' }, 'channel').then(r => {
            deletion.elapsed = performance.now() - deletion.startedAt;
            deletion.result = r;
        });
    });
    // 25 messages at hard 5/5s ceiling: 5 windows = ~20.2s theoretical minimum. Must finish < 22s!
    await page.clock.runFor(23_000);
    expect(await page.evaluate(() => deletion.result)).toMatchObject({ deleted: 25, failed: false });
    expect(await page.evaluate(() => deletion.elapsed)).toBeLessThan(22_000);
    expect(await page.evaluate(() => deletion.rateLimited)).toBeLessThanOrEqual(8);
});

test('nuke with reactions disabled uses search-first to skip non-user messages and old DMs', async ({ page }) => {
    const outcome = await page.evaluate(async () => {
        const EPOCH = 1420070400000n;
        const oldSnowflake = ((BigInt(Date.now() - 10 * 86_400_000) - EPOCH) << 22n).toString();
        const searchCalls = [], historyCalls = [], deletedUrls = [];
        Object.assign(Lowcord.RestAPI, {
            async get({ url }) {
                if (url === '/users/@me/channels') {
                    return { body: [
                        { id: 'dm-old-empty', type: 1, last_message_id: oldSnowflake },
                        { id: 'dm-old-hits', type: 1, last_message_id: oldSnowflake },
                    ] };
                }
                if (url.endsWith('/search')) {
                    searchCalls.push(url);
                    if (url.includes('dm-old-hits') && searchCalls.filter(u => u.includes('dm-old-hits')).length === 1) {
                        return { body: { total_results: 2, messages: [
                            [{ id: oldSnowflake, channel_id: 'dm-old-hits', author: { id: '1' } }],
                        ] } };
                    }
                    return { body: { total_results: 0, messages: [] } };
                }
                historyCalls.push(url);
                return { body: [] };
            },
            async del({ url }) {
                deletedUrls.push(url);
                return { headers: { 'x-ratelimit-remaining': '5', 'x-ratelimit-reset-after': '1' } };
            },
        });
        const result = await Lowcord.massDelete.start(null, 'nuke', { reactions: false });
        return { result, searchCalls, historyCalls, deletedUrls };
    });
    expect(outcome.result).toMatchObject({ deleted: 1, reactionsRemoved: 0, failed: false, incomplete: false });
    expect(outcome.searchCalls).toContain('/channels/dm-old-empty/messages/search');
    expect(outcome.searchCalls).toContain('/channels/dm-old-hits/messages/search');
    // Zero full-history scans were needed because both DMs are older than 24h!
    expect(outcome.historyCalls).toEqual([]);
    expect(outcome.deletedUrls.length).toBe(1);
});

test('global sliding-window rate governor keeps total requests within globalRps per second', async ({ page }) => {
    await pauseFixtureClock(page);
    await page.evaluate(() => {
        Lowcord.massDelete.pacing.globalRps = 20;
        deletion.target = { channelId: '500', guildId: '900', guildName: 'Server' };
        deletion.scope = 'server';
        deletion.messages = Array.from({ length: 60 }, (_, i) => ({
            id: String(10000 - i),
            channel_id: String(500 + (i % 10)),
            author: { id: '1' },
        }));
        deletion.timestamps = [];
        deletion.del = async url => {
            deletion.timestamps.push(performance.now());
            deletion.deletes.push(url);
            return { headers: { 'x-ratelimit-remaining': '100', 'x-ratelimit-reset-after': '0' } };
        };
        deletion.start();
    });
    await page.clock.runFor(5000);
    expect(await page.evaluate(() => deletion.result)).toMatchObject({ deleted: 60, failed: false });
    const maxPerSec = await page.evaluate(() => {
        let best = 0;
        for (const t of deletion.timestamps) {
            const count = deletion.timestamps.filter(x => x >= t && x < t + 1000).length;
            if (count > best) best = count;
        }
        return best;
    });
    expect(maxPerSec).toBeLessThanOrEqual(20);
});
