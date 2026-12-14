// Lowcord's built-in extensions use Discord's own HTTP requests and official
// embed frames, so no Discord code is patched; voice messages use Discord's
// uploader and REST client from its module cache. Quick reply uses the native
// pending-reply action without modifying Discord's modules or message sending;
// so does Click to reply.
// Fake Nitro also wraps Discord's emoji helpers, an object of methods.
(() => {
    const storageKey = "lowcord.extensions";
    const catalog = [
        { id: "anonymiseFileNames", title: "Anonymise file names", description: "Give uploads random names. Keep file types and spoiler tags." },
        { id: "compressVideos", title: "Compress media", description: "Shrink large videos, images and GIFs to fit Discord's upload limit. Only active for accounts without Nitro. Needs FFmpeg." },
        { id: "voiceMessages", title: "Voice messages", description: "Record a voice message with the waveform button." },
        { id: "redgifsPicker", title: "RedGIFs picker", description: "Find RedGIFs videos and send them as MP4 files." },
        { id: "mediaSources", title: "Media sources", description: "Browse GifReels and XXXTik. Send photos and videos as files." },
        { id: "redditPicker", title: "Reddit picker", description: "Browse Reddit and send photos and videos as files. Compress large videos below 20 MB." },
        { id: "chatCapture", title: "Chat screenshots", description: "Use the camera button to capture a range of messages in one image." },
        { id: "coverImages", title: "Edit photos", description: "Crop, rotate, flip or cover parts of photos and videos, and trim, mute or join videos, before you send them." },
        { id: "mediaGallery", title: "Media gallery", description: "Browse photos and videos from the chat header. Select an item to jump to its message." },
        { id: "pictureInPicture", title: "Picture-in-picture", description: "Hover a chat video and use the pop-out button, or press Alt+P, to watch in a floating window." },
        { id: "downloadVideos", title: "Download linked videos", description: "Right-click a linked or embedded video to save its media file." },
        { id: "copyMediaLink", title: "Copy media link", description: "Right-click a photo or video to copy its link." },
        { id: "pasteLinksAsFiles", title: "Paste links as files", description: "Paste links to images, videos, HTML files or PDFs, one or several, to attach the files instead of the links." },
        { id: "copyAllImages", title: "Copy all images", description: "Right-click a message with multiple images to copy them all, then paste to attach them at once." },
        { id: "massDelete", title: "Bulk delete", description: "Delete your messages from a DM, channel, server, or nuke all DMs. Optionally remove your reactions too." },
        { id: "dmQuickReply", title: "DM quick reply", description: "Hover over a DM to read and reply without switching chats." },
        { id: "quickReply", title: "Quick reply", description: "In an empty message box, press Shift with the up or down arrow to choose a message to reply to. Replaces the edit shortcut." },
        { id: "clickReply", title: "Click to reply", description: "Click a message to reply. Requires chat bubbles." },
        { id: "fakeNitro", title: "Fake Nitro", description: "Use any server's emojis, stickers and Nitro themes without Nitro." },
        { id: "cleanUrls", title: "Clean links", description: "Remove tracking parameters from links you send." },
        { id: "silentTyping", title: "Silent typing", description: "Hide your typing indicator." },
        { id: "noTracking", title: "No tracking", description: "Block Discord analytics, crash reports and prompts to download the app." },
        { id: "youtubeAdblock", title: "YouTube ad block", description: "Block ads in YouTube embeds and Watch Together." },
        { id: "musicEmbeds", title: "Fix music embeds", description: "Play Spotify and Apple Music previews in chat." },
        { id: "socialEmbeds", title: "Auto social embeds", description: "Show previews for social post links." },
        { id: "socialCards", title: "Social post cards", description: "Show each social post and its photos or videos in one card." },
        { id: "redditVideoUpload", title: "Reddit videos as files", description: "Upload linked Reddit videos as files, with sound." },
        { id: "instagramVideoUpload", title: "Instagram Reels as files", description: "Upload linked Instagram Reels and videos as files." },
        { id: "twitterVideoUpload", title: "X videos as files", description: "Upload linked X videos as files." },
        { id: "tiktokVideoUpload", title: "TikTok videos as files", description: "Upload linked TikTok videos as files." },
        { id: "socialPhotoUpload", defaultEnabled: false, title: "Photos and carousels as files", description: "Upload linked Instagram, Reddit, X and TikTok photos or carousels as files." },
        { id: "splitMessages", title: "Split long messages", description: "Send messages over the length limit as several messages." },
        { id: "commandPalette", title: "Command palette", description: "Press ⌘⇧K or Ctrl+Shift+K to jump to any chat or run any OrbitCord action." },
        { id: "tabs", title: "Tabs", description: "Keep chats, threads, messages and pages open as tabs in the top bar. Save sets of tabs as workspaces." },
        { id: "readAll", defaultEnabled: false, title: "Mark all as read", description: "Adds a button to the server list that clears every unread badge." },
        { id: "callTimer", title: "Call timer", description: "Shows how long you've been in a voice call." },
        { id: "onlineFriendCount", defaultEnabled: false, title: "Online friend count", description: "Shows how many friends are online under the Home button." },
        { id: "spellcheck", title: "Spellcheck", description: "Underline misspelled words in the message box. Right-click one for suggestions." },
        { id: "autocorrect", defaultEnabled: false, title: "Autocorrect", description: "Fix common English typos as you type, like teh to the. Leaves code, links, mentions and emoji alone." },
        { id: "translate", defaultEnabled: false, title: "Translate", description: "Right-click a message to translate it. Text is sent to Google Translate only when you ask." },
        { id: "fullQualityImages", defaultEnabled: false, title: "Full-quality images", description: "Load original images instead of Discord's compressed previews. Uses more memory and data." },
        { id: "embedMoreImages", title: "Embed more images", description: "Preview BMP, ICO, AVIF, APNG and JFIF attachments in chat." },
        { id: "zipPreview", title: "Zip preview", description: "Browse the files inside zip attachments without downloading them." },
        { id: "gifCaptioner", title: "GIF captions", description: "Caption a GIF from the GIF picker, or right-click one in chat. Trim it and pick a style before sending." },
        { id: "miniChat", title: "Mini chat", description: "Pin a DM or channel as a small floating chat that stays open while you browse." },
        { id: "moreQuickReactions", title: "More quick reactions", description: "Show more of your frequently used reactions: five in the hover toolbar and eight when you right-click a message." },
        { id: "bringBackTenor", title: "Bring back Tenor", description: "Search Tenor instead of Klipy in the GIF picker." },
    ];
    const storage = window.Lowcord.storage;
    const changeEvent = "lowcord-extensions-change";
    function read() {
        let saved = {};
        try { saved = JSON.parse(storage.getItem(storageKey)) ?? {}; } catch {}
        return { ...Object.fromEntries(catalog.map(({ id, defaultEnabled = true }) => [id, typeof saved[id] === "boolean" ? saved[id] : defaultEnabled])),
            compressVideosWithNitro: saved.compressVideosWithNitro === true };
    }
    let state = read();
    const optionsKey = "lowcord.embed-options";
    const links = window.Lowcord.socialLinks;
    const musicLinks = window.Lowcord.musicLinks;
    // Chat screenshot review: on/off, and what it covers by default.
    const captureOptions = ["captureReview", "captureNames", "captureAvatars", "captureChannels"];
    const translateTargetPattern = /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/;
    // "auto" follows the system; otherwise one of Chromium's dictionary codes.
    const spellcheckLanguagePattern = /^(?:auto|[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)$/;
    function defaultTranslateTarget() {
        const language = (navigator.language || "en").split("-")[0].toLowerCase();
        return translateTargetPattern.test(language) ? language : "en";
    }
    function readOptions() {
        let saved = {}, privacy = {};
        try { saved = JSON.parse(storage.getItem(optionsKey)) ?? {}; } catch {}
        // These choices began on the Privacy page; carry them over once.
        try { privacy = JSON.parse(storage.getItem("lowcord.privacy.v1")) ?? {}; } catch {}
        const legacy = { captureReview: privacy.screenshots, captureNames: privacy.captureNames, captureAvatars: privacy.captureAvatars, captureChannels: privacy.captureChannels };
        return {
            musicVolume: Number.isFinite(saved.musicVolume) ? Math.max(0, Math.min(100, saved.musicVolume)) : 50,
            translateTarget: translateTargetPattern.test(saved.translateTarget) ? saved.translateTarget : defaultTranslateTarget(),
            spellcheckLanguage: spellcheckLanguagePattern.test(saved.spellcheckLanguage) ? saved.spellcheckLanguage : "auto",
            ...Object.fromEntries(captureOptions.map(id => [id, typeof saved[id] === "boolean" ? saved[id] : typeof legacy[id] === "boolean" ? legacy[id] : true])),
            ...Object.fromEntries(Object.entries(links.providers).map(([site, hosts]) =>
                [`${site}Provider`, hosts.includes(saved[`${site}Provider`]) ? saved[`${site}Provider`] : "auto"])),
        };
    }
    let options = readOptions();
    function setOption(id, value) {
        if (id === "musicVolume") {
            if (!Number.isFinite(value) || value < 0 || value > 100) throw new Error("Invalid volume");
        } else if (id === "translateTarget") {
            if (typeof value !== "string" || !translateTargetPattern.test(value)) throw new Error("Invalid language");
        } else if (id === "spellcheckLanguage") {
            if (typeof value !== "string" || !spellcheckLanguagePattern.test(value)) throw new Error("Invalid language");
        } else if (captureOptions.includes(id)) {
            if (typeof value !== "boolean") throw new Error("Invalid screenshot setting");
        } else {
            const site = /^(\w+)Provider$/.exec(id)?.[1];
            if (!site || !Object.hasOwn(links.providers, site) || (value !== "auto" && !links.providers[site].includes(value))) throw new Error("Invalid provider");
        }
        const next = { ...options, [id]: value };
        try { storage.setItem(optionsKey, JSON.stringify(next)); }
        catch { throw new Error("Couldn't save this setting. Try again."); }
        options = next;
        window.dispatchEvent(new Event(changeEvent));
    }
    let lastEmbedPrefs = "";
    function syncEmbedPreferences() {
        const key = `${state.youtubeAdblock}|${state.musicEmbeds}|${options.musicVolume}|${state.fullQualityImages === true}`;
        if (key === lastEmbedPrefs) return;
        lastEmbedPrefs = key;
        window.__LOWCORD_NATIVE__?.setEmbedPreferences?.({ youtubeAdblock: state.youtubeAdblock,
            musicEmbeds: state.musicEmbeds, musicVolume: options.musicVolume, fullQualityImages: state.fullQualityImages === true })?.catch(error => console.warn("[lowcord] Embed settings:", error.message));
    }
    window.addEventListener(changeEvent, syncEmbedPreferences);
    syncEmbedPreferences();
    // Discord leaves premiumType empty or 0 without Nitro, so only 1-3 mean
    // Nitro. Read the real account field, independently of Fake Nitro's helpers.
    // Compression is off with Nitro until chosen, in a setting of its own so an
    // earlier saved choice can't turn it on.
    const currentUser = () => window.Lowcord.store("UserStore")?.getCurrentUser?.();
    const compressionKey = () => currentUser()?.premiumType > 0 ? "compressVideosWithNitro" : "compressVideos";
    const enabled = id => id === "compressVideos" ? Boolean(currentUser()) && state[compressionKey()] === true : state[id] === true;
    function set(id, value) {
        const next = { ...state, [id === "compressVideos" ? compressionKey() : id]: Boolean(value) };
        try { storage.setItem(storageKey, JSON.stringify(next)); }
        catch { throw new Error("Couldn't save this setting. Try again."); }
        state = next;
        window.dispatchEvent(new Event(changeEvent));
    }
    window.addEventListener("storage", event => {
        if (event.key === storageKey || event.key === null) { state = read(); window.dispatchEvent(new Event(changeEvent)); }
        if (event.key === optionsKey || event.key === null) { options = readOptions(); window.dispatchEvent(new Event(changeEvent)); }
    });

    // ----- Social links -----------------------------------------------------
    const generatedSocial = new Map();
    function socialContent(content) {
        if (!enabled("socialEmbeds")) return content;
        return links.rewrite(content, (target, original) => {
            if (!target.original) return null; // Keep a deliberately chosen fix URL.
            const preference = options[`${target.site}Provider`];
            const host = preference === "auto" ? links.providers[target.site][0] : preference;
            const result = `https://${host}${target.path}`;
            if (generatedSocial.size >= 128) generatedSocial.delete(generatedSocial.keys().next().value);
            generatedSocial.set(result, original);
            return host;
        });
    }
    function musicContent(content) {
        return enabled("musicEmbeds") ? musicLinks.normalize(content, links.mapUrls) : content;
    }
    async function checkedSocialContent(content) {
        const resolve = window.__LOWCORD_NATIVE__?.resolveSocialLink;
        if (!enabled("socialEmbeds") || !resolve) return content;
        const targets = new Map();
        links.rewrite(content, (target, value) => {
            if ((target.original || generatedSocial.has(value)) && targets.size < 6)
                targets.set(value, { target, original: generatedSocial.get(value) ?? value });
            return null;
        });
        if (!targets.size) return content;
        // Whole URLs: short links (redd.it, vm.tiktok.com) use another path.
        const replacements = new Map();
        await Promise.all([...targets].map(async ([value, { target, original }]) => {
            let timer;
            try {
                const replacement = await Promise.race([resolve(original, options[`${target.site}Provider`]),
                    new Promise(resolve => { timer = setTimeout(() => resolve(original), links.lookupTimeout(target.site) + 300); })]);
                const valid = links.parse(replacement);
                replacements.set(value, valid?.site === target.site && valid.path === target.path ? replacement : original);
            } catch { replacements.set(value, original); }
            finally { clearTimeout(timer); }
        }));
        return enabled("socialEmbeds") ? links.mapUrls(content, value => replacements.get(value)) : content;
    }
    // Paste events Lowcord dispatched itself; its own paste hooks skip them.
    const replayed = new WeakSet();
    // Discord's editor keeps its own copy of the text and ignores DOM edits
    // made outside an input event it handles; a text DOM edit alone leaves the
    // box showing text it can't send. A replayed paste goes through Discord's
    // own paste handling, like the user's.
    function insertText(editor, text) {
        if (editor instanceof HTMLTextAreaElement) {
            editor.setRangeText(text, editor.selectionStart, editor.selectionEnd, "end");
            editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertFromPaste", data: text }));
            return true;
        }
        const data = new DataTransfer();
        data.setData("text/plain", text);
        const paste = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data });
        replayed.add(paste);
        editor.dispatchEvent(paste);
        return paste.defaultPrevented || document.execCommand("insertText", false, text);
    }
    window.addEventListener("paste", event => {
        if (event.defaultPrevented || replayed.has(event) || event.clipboardData?.files.length) return;
        const editor = event.target instanceof Element ? event.target.closest('[contenteditable="true"][role="textbox"], textarea') : null;
        if (!editor?.closest('[class*="channelTextArea_"]') || editor.closest('[role="dialog"]')) return;
        const text = event.clipboardData?.getData("text/plain");
        if (!text || /`/.test(editor.value ?? editor.textContent)) return;
        // A post on its way to becoming files keeps its own link: the send
        // drops it, or rewrites it if the download fails after all.
        if (prepareVideo(editor, text.trim())) return;
        if (!enabled("socialEmbeds") && !enabled("musicEmbeds")) return;
        const replacement = musicContent(socialContent(text));
        if (replacement === text) return;
        // If insertion is unavailable, let the original paste through; the
        // send hook covers it. Discord's editor inserts a paste even after
        // preventDefault, so the original must not reach it as well.
        if (insertText(editor, replacement)) { event.preventDefault(); event.stopImmediatePropagation(); }
        // Warm the bounded, shared cache while the user composes their message.
        void checkedSocialContent(replacement);
    }, true);

    // ----- Reddit, Instagram and X videos, photos and carousels as files -------
    // Discord's per-user limit, raised by the current server's boost tier.
    function uploadLimit() {
        const mb = 1024 * 1024;
        const premium = window.Lowcord.store("UserStore")?.getCurrentUser?.()?.premiumType;
        const guildId = window.Lowcord.store("SelectedGuildStore")?.getGuildId?.();
        const tier = guildId ? window.Lowcord.store("GuildStore")?.getGuild?.(guildId)?.premiumTier : 0;
        return Math.max(premium === 2 ? 500 * mb : premium === 1 || premium === 3 ? 50 * mb : 10 * mb,
            tier === 3 ? 100 * mb : tier === 2 ? 50 * mb : 0);
    }
    // The pasted link shows at once. A single-video post, or a photo post or
    // carousel, downloads in the background and joins the composer's
    // attachments through Discord's own uploader, so it sends like any file;
    // the send hook drops the link. Each draft is tracked per channel and
    // post, so the same link can wait unsent in several DMs at once.
    const videoToggles = { reddit: "redditVideoUpload", instagram: "instagramVideoUpload", twitter: "twitterVideoUpload", tiktok: "tiktokVideoUpload" };
    const videos = new Map();
    const draftId = (channelId, key) => `${channelId}:${key}`;
    function forgetVideo(id) {
        videos.delete(id);
    }
    // Names of the files in a channel's message draft; null when unknown.
    function draftFiles(channelId) {
        const uploads = window.Lowcord.store("UploadAttachmentStore")?.getUploads?.(channelId, 0);
        return Array.isArray(uploads) ? new Set(uploads.map(upload => upload?.filename ?? upload?.item?.file?.name)) : null;
    }
    // Discord's composer takes pasted files as attachments of the open channel.
    // It keeps only the first file of a paste, and drops a paste that arrives
    // while the previous one is still being taken, so each file is its own
    // paste, sent once the draft has grown.
    function composerFor(editor, channelId) {
        if (window.Lowcord.store("SelectedChannelStore")?.getChannelId?.() !== channelId) return null;
        const target = editor?.isConnected ? editor : document.querySelector('[class*="channelTextArea_"] [contenteditable="true"][role="textbox"]');
        return target && !target.closest('[role="dialog"]') ? target : null;
    }
    const draftSize = channelId => {
        const uploads = window.Lowcord.store("UploadAttachmentStore")?.getUploads?.(channelId, 0);
        return Array.isArray(uploads) ? uploads.length : null;
    };
    // Pastes one file and waits for the draft to take it; false if it never does.
    async function pasteFile(target, file, channelId) {
        const before = draftSize(channelId);
        const data = new DataTransfer();
        data.items.add(file);
        target.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
        // Without a view of the draft, leave the composer a moment instead.
        if (before === null) { await new Promise(resolve => setTimeout(resolve, 100)); return true; }
        for (let waited = 0; waited < 1500; waited += 25) {
            await new Promise(resolve => setTimeout(resolve, 25));
            if (draftSize(channelId) > before) return true;
        }
        return false;
    }
    // How many of the files are in the draft.
    async function attachFiles(target, files, channelId) {
        let attached = 0;
        for (const file of files) {
            let taken = false;
            for (let attempt = 0; attempt < 3 && !taken; attempt++) {
                if (!target.isConnected || window.Lowcord.store("SelectedChannelStore")?.getChannelId?.() !== channelId) return attached;
                taken = await pasteFile(target, file, channelId);
            }
            if (!taken) return attached;
            attached++;
        }
        return attached;
    }
    // Attaches a finished download to its draft. If the user has moved to
    // another channel, the files wait until they come back to it.
    async function deliver(editor, entry, files, message) {
        const target = composerFor(editor, entry.channelId);
        if (target) {
            entry.pending = null;
            // Set first, so a send while the files are still joining drops the link.
            entry.names = files.map(file => file.name);
            const attached = await attachFiles(target, files, entry.channelId);
            if (attached === files.length) {
                toast(message);
            } else {
                // The link stays in the message, since some of the post did not make it.
                entry.names = null;
                toast(`Only ${attached} of ${files.length} ${entry.service} files attached, so the link will be sent too.`, true);
            }
        } else if (window.Lowcord.store("SelectedChannelStore")?.getChannelId?.() !== entry.channelId) {
            entry.pending = { files, message };
            watchChannels();
        }
    }
    let watchingChannels = false;
    function watchChannels() {
        const store = window.Lowcord.store("SelectedChannelStore");
        if (watchingChannels || !store?.addChangeListener) return;
        watchingChannels = true;
        store.addChangeListener(() => {
            const channelId = store.getChannelId?.();
            const waiting = [...videos.values()].filter(entry => entry.pending && entry.channelId === channelId);
            if (!waiting.length) return;
            // The channel's composer mounts after the store changes.
            let tries = 0;
            const retry = () => {
                if (store.getChannelId?.() !== channelId) return;
                for (const entry of waiting) if (entry.pending) deliver(null, entry, entry.pending.files, entry.pending.message);
                if (waiting.some(entry => entry.pending) && ++tries < 40) setTimeout(retry, 100);
            };
            setTimeout(retry, 100);
        });
    }
    // A video over the upload limit is compressed natively with FFmpeg;
    // these are the ways that can fail, worded for the toast.
    function compressionFailure(error, what) {
        if (error === "ffmpeg-missing") return `${what} is too large to upload. Install FFmpeg to compress it; the link will be sent for now.`;
        if (/^(encode-\w+|unsupported-duration)$/.test(error ?? "")) return `Could not compress ${what} to fit, so the link will be sent.`;
        return null;
    }
    // Compression takes a while; say so once the download runs long.
    function noteCompression(entry, title) {
        return setTimeout(() => { if (!entry.announce) entry.status.update(title, "Large videos are compressed to fit, which can take a minute."); }, 6000);
    }
    function prepareVideo(editor, link) {
        const target = links.parse(link);
        const native = window.__LOWCORD_NATIVE__;
        const channelId = window.Lowcord.store("SelectedChannelStore")?.getChannelId?.();
        const id = target && channelId ? draftId(channelId, target.key) : null;
        if (!id || !videoToggles[target.site]) return false;
        const prior = videos.get(id);
        if (prior) {
            // Files the user removed (or a cleared draft) leave a finished
            // entry behind; pasting the post again must download it again.
            const inDraft = draftFiles(channelId);
            if (!prior.done || prior.pending || !inDraft || prior.names?.some(name => inDraft.has(name))) return true;
            forgetVideo(id);
        }
        const videoOn = enabled(videoToggles[target.site]) && Boolean(native?.socialVideo);
        const photosOn = enabled("socialPhotoUpload") && Boolean(native?.socialMedia && native.socialPost);
        if (!videoOn && !photosOn) return false;
        const service = links.sites[target.site].name;
        const entry = { id, key: target.key, channelId, service, kind: "video", names: null };
        // Shown at once: finding the post can take a few seconds.
        entry.status = progress(`Checking the ${service} post…`);
        entry.work = (async () => {
            // A single-video post downloads as a video, any other post with
            // media as photos (and the videos of a carousel).
            // A GIF arrives as an MP4 and is sent as a GIF file.
            let post = null;
            try { post = await native.socialPost?.(link); } catch {}
            // The lookup failed. The download reads the post again, and
            // gives files only if the whole post comes back.
            if (!post && photosOn) { await prepareWhole(editor, link, entry); return; }
            if (post && !(post.media?.length === 1 && post.media[0].type === "video")) {
                if (photosOn && post.media?.length) await preparePhotos(editor, link, entry, post);
                return;
            }
            if (!videoOn) return;
            if (post) {
                entry.video = true;
                if (post.media[0].gif) entry.kind = "GIF";
                if (entry.announce) entry.announce();
                else entry.status.update(`Getting the ${service} ${entry.kind}…`, "It will be sent instead of the link.");
            }
            let result;
            const slow = noteCompression(entry, `Getting the ${service} ${entry.kind}…`);
            try { result = await native.socialVideo(link, uploadLimit(), enabled("compressVideos")); }
            catch { result = { error: "failed" }; }
            finally { clearTimeout(slow); }
            if (videos.get(id) !== entry || result?.error === "not-video") return;
            if (result?.gif) entry.kind = "GIF";
            const compression = compressionFailure(result?.error, `This ${service} ${entry.kind}`);
            if (compression) { toast(compression, true); return; }
            if (result?.error === "too-large") { toast(`This ${service} ${entry.kind} is too large to upload, so the link will be sent.`, true); return; }
            if (!(result?.data instanceof Uint8Array)) { toast(`Could not download that ${service} ${entry.kind}, so the link will be sent.`, true); return; }
            // A Reddit GIF that fits arrives as the GIF itself.
            let file = new File([result.data], result.name, { type: result.type === "image/gif" ? "image/gif" : "video/mp4" });
            if (result.gif && file.type !== "image/gif") {
                if (!entry.announce) entry.status.update(`Making the ${service} GIF…`, "It will be sent instead of the link.");
                let gif = null;
                try { gif = await window.Lowcord.gif?.fromVideo(result.data, uploadLimit()); } catch {}
                if (videos.get(id) !== entry) return;
                if (!gif) { toast(`Could not make that ${service} GIF small enough to upload, so the link will be sent.`, true); return; }
                file = new File([gif], result.name.replace(/\.mp4$/, ".gif"), { type: "image/gif" });
            }
            file = anonymousFile(file);
            await deliver(editor, entry, [file], `${service} ${entry.kind} attached. It will be sent instead of the link.`);
        })().finally(() => { entry.status.end(); entry.done = true; if (!entry.names && !entry.pending) forgetVideo(id); });
        // An entry holds only file names (Discord keeps the files), and lasts
        // until its draft is sent; the bound covers drafts left behind.
        if (videos.size >= 30) forgetVideo(videos.keys().next().value);
        videos.set(id, entry);
        return true;
    }
    async function prepareWhole(editor, link, entry) {
        const { service } = entry;
        const native = window.__LOWCORD_NATIVE__;
        entry.video = true;
        entry.kind = "post";
        if (entry.announce) entry.announce();
        else entry.status.update(`Getting the ${service} post…`, "It will be sent instead of the link.");
        let result;
        const slow = noteCompression(entry, `Getting the ${service} post…`);
        try { result = await native.socialMedia(link, uploadLimit(), enabled("compressVideos")); }
        catch { result = { error: "failed" }; }
        finally { clearTimeout(slow); }
        if (videos.get(entry.id) !== entry) return;
        const compression = compressionFailure(result?.error, `A video in this ${service} post`);
        if (compression) { toast(compression, true); return; }
        const sent = result?.files;
        const files = Array.isArray(sent) ? sent.filter(file => file?.data instanceof Uint8Array) : [];
        if (result?.error === "too-large") { toast(`This ${service} post is too large to upload, so the link will be sent.`, true); return; }
        if (result?.error === "too-many") { toast(`This ${service} post has more than 10 items, so the link will be sent.`, true); return; }
        if (!files.length || files.length !== sent.length) { toast(`Could not get this ${service} post right now, so the link will be sent.`, true); return; }
        const attached = files.map(file => anonymousFile(new File([file.data], file.name, { type: file.type })));
        await deliver(editor, entry, attached, `${service} post attached. It will be sent instead of the link.`);
    }
    // ----- Choosing 10 of a larger post ----------------------------------------
    // Discord takes at most 10 files per message. A larger post opens a picker
    // above the composer, built from the thumbnails the lookup already has, so
    // nothing downloads until the choice is made. Resolves with batches of
    // indices, one message each, in send order: the chosen items, or every
    // item 10 at a time; null keeps the link.
    const pickLimit = 10;
    let openPicker = null;
    function pickMedia(editor, entry, media) {
        openPicker?.close(null);
        return new Promise(resolve => {
            const chosen = media.slice(0, pickLimit).map((_, index) => index);
            const count = ui("span", { className: "lowcord-pick-count" });
            const send = ui("button", { type: "button", className: "lowcord-pick-button lowcord-pick-primary", onClick: () => sendNow([[...chosen]]) });
            const batches = [];
            for (let from = 0; from < media.length; from += pickLimit) batches.push(media.slice(from, from + pickLimit).map((_, offset) => from + offset));
            const items = media.map((item, index) => {
                const video = item?.type === "video";
                const thumb = video ? item.poster : item?.src;
                const button = ui("button", { type: "button", className: "lowcord-pick-item", onClick: () => toggle(index) },
                    thumb ? ui("img", { src: thumb, alt: "", loading: "lazy", decoding: "async", draggable: "false" }) : null,
                    video ? ui("span", { className: "lowcord-pick-video", "aria-hidden": "true" }, svg("M8 5.14v13.72a1 1 0 0 0 1.52.85l11-6.86a1 1 0 0 0 0-1.7l-11-6.86A1 1 0 0 0 8 5.14Z")) : null,
                    ui("span", { className: "lowcord-pick-badge", "aria-hidden": "true" }));
                button.dataset.kind = video ? "Video" : "Photo";
                return button;
            });
            const pickRange = from => { chosen.splice(0, chosen.length, ...media.slice(from, from + pickLimit).map((_, offset) => from + offset)); render(); };
            const node = ui("div", { className: "lowcord-pick", role: "dialog", "aria-label": `Choose up to ${pickLimit} to send` },
                ui("div", { className: "lowcord-pick-head" },
                    ui("span", { className: "lowcord-pick-title" }, `${entry.service} post · `, count),
                    ui("button", { type: "button", className: "lowcord-pick-button lowcord-pick-small", onClick: () => pickRange(0) }, "First 10"),
                    ui("button", { type: "button", className: "lowcord-pick-button lowcord-pick-small", onClick: () => pickRange(media.length - pickLimit) }, "Last 10")),
                ui("div", { className: "lowcord-pick-detail" }, `${media.length} items. Discord sends up to ${pickLimit} per message; numbers show the send order.`),
                ui("div", { className: "lowcord-pick-grid" }, ...items),
                ui("div", { className: "lowcord-pick-buttons" },
                    ui("button", { type: "button", className: "lowcord-pick-button", onClick: () => close(null) }, "Cancel"),
                    ui("button", { type: "button", className: "lowcord-pick-button", title: `Sends all ${media.length}, ${pickLimit} per message`,
                        onClick: () => sendNow(batches) }, `Send all in ${batches.length} messages`),
                    send));
            function render() {
                items.forEach((button, index) => {
                    const place = chosen.indexOf(index);
                    button.setAttribute("aria-pressed", String(place >= 0));
                    button.setAttribute("aria-label", `${button.dataset.kind} ${index + 1}${place >= 0 ? `, sent ${place + 1} of ${chosen.length}` : ""}`);
                    button.lastChild.textContent = place >= 0 ? String(place + 1) : "";
                });
                node.toggleAttribute("data-full", chosen.length >= pickLimit);
                count.textContent = `${chosen.length} of ${pickLimit} selected`;
                send.textContent = chosen.length ? `Send ${chosen.length}` : "Send";
                send.disabled = !chosen.length;
            }
            function toggle(index) {
                const place = chosen.indexOf(index);
                if (place >= 0) chosen.splice(place, 1);
                else if (chosen.length < pickLimit) chosen.push(index);
                render();
            }
            const store = window.Lowcord.store("SelectedChannelStore");
            const left = () => { if (store?.getChannelId?.() !== entry.channelId) close(null); };
            function close(choice) {
                if (openPicker !== picker) return;
                openPicker = entry.choose = null;
                store?.removeChangeListener?.(left);
                node.remove();
                resolve(choice?.[0]?.length ? choice : null);
            }
            // Send from the picker: the composer's own send then waits for
            // the files, so the message goes out with them.
            function sendNow(choice) {
                close(choice);
                const target = composerFor(editor, entry.channelId);
                if (!target) return;
                target.focus();
                target.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
            }
            const picker = { close };
            openPicker = picker;
            // Enter in the composer sends what is selected.
            entry.choose = () => close([[...chosen]]);
            node.addEventListener("keydown", event => {
                if (event.key === "Escape") { event.stopPropagation(); close(null); }
            });
            store?.addChangeListener?.(left);
            render();
            mountComposerPopup(node);
        });
    }
    async function preparePhotos(editor, link, entry, post) {
        const { service } = entry;
        let media = post.media;
        let pick = null, rest = [];
        if (media.length > pickLimit) {
            entry.status.end();
            const batches = await pickMedia(editor, entry, media);
            if (!batches || videos.get(entry.id) !== entry) return;
            [pick, ...rest] = batches;
            media = pick.map(index => post.media[index]);
        }
        const count = media.length;
        const photos = media.every(item => item.type === "image");
        const many = count > 1;
        entry.kind = photos ? (many ? "photos" : "photo") : "carousel";
        const these = many ? `One of the ${service} ${photos ? "photos" : "carousel items"} is` : `This ${service} photo is`;
        entry.video = true;
        entry.plural = many && photos;
        entry.count = count;
        const what = photos ? (many ? `${count} ${service} photos` : `the ${service} photo`) : `the ${service} carousel with ${count} items`;
        const detail = `${many ? "They" : "It"} will be sent instead of the link.`;
        // The checking status closed when the picker opened.
        if (pick) entry.status = progress(`Getting ${what}…`, detail);
        if (entry.announce) entry.announce();
        else entry.status.update(`Getting ${what}…`, detail);
        let result;
        const slow = photos ? 0 : noteCompression(entry, `Getting ${what}…`);
        // Later batches download alongside the first, and send once it has.
        const later = rest.map(batch => window.__LOWCORD_NATIVE__.socialMedia(link, uploadLimit(), enabled("compressVideos"), batch)
            .catch(() => ({ error: "failed" })));
        try { result = await window.__LOWCORD_NATIVE__.socialMedia(link, uploadLimit(), enabled("compressVideos"), pick ?? undefined); }
        catch { result = { error: "failed" }; }
        finally { clearTimeout(slow); }
        if (videos.get(entry.id) !== entry || result?.error === "not-media") return;
        const compression = compressionFailure(result?.error, `A video in this ${service} carousel`);
        if (compression) { toast(compression, true); return; }
        if (result?.error === "too-large") { toast(`${these} too large to upload, so the link will be sent.`, true); return; }
        if (result?.error === "too-many") { toast(`This ${service} post has more than 10 items, so the link will be sent.`, true); return; }
        const files = Array.isArray(result?.files) ? result.files.filter(file => file?.data instanceof Uint8Array) : [];
        if (!files.length || files.length !== result.files.length) {
            toast(`Could not download ${entry.plural ? "those" : "that"} ${service} ${entry.kind}, so the link will be sent.`, true);
            return;
        }
        const attached = files.map(file => anonymousFile(new File([file.data], file.name, { type: file.type })));
        const done = entry.plural ? `${count} ${service} photos` : `${service} ${entry.kind}`;
        if (later.length) entry.after = () => { entry.after = null; void sendLater(editor, entry, later); };
        await deliver(editor, entry, attached, `${done} attached. ${entry.plural ? "They" : "It"} will be sent instead of the link.`);
    }
    // The rest of a post sent in batches: each batch joins the draft once the
    // previous message has left it, and sends as a message of its own.
    async function draftCleared(channelId) {
        for (let waited = 0; waited < 30_000; waited += 100) {
            if (window.Lowcord.store("SelectedChannelStore")?.getChannelId?.() !== channelId) return false;
            const size = draftSize(channelId);
            if (size === 0 || (size === null && waited >= 500)) return true;
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        return false;
    }
    async function sendLater(editor, entry, later) {
        const { service, channelId } = entry;
        const total = later.length + 1;
        for (const [index, work] of later.entries()) {
            const which = `batch ${index + 2} of ${total}`;
            const status = progress(`Sending the ${service} post, ${which}…`);
            try {
                const result = await work;
                const sent = result?.files;
                const files = Array.isArray(sent) ? sent.filter(file => file?.data instanceof Uint8Array) : [];
                if (!files.length || files.length !== sent.length) { toast(`Could not get ${which} of the ${service} post, so the rest was not sent.`, true); return; }
                const target = await draftCleared(channelId) && composerFor(editor, channelId);
                if (!target) { toast(`Stopped sending the ${service} post after ${index + 1} of ${total} messages.`, true); return; }
                const attached = await attachFiles(target, files.map(file => anonymousFile(new File([file.data], file.name, { type: file.type }))), channelId);
                if (attached !== files.length) { toast(`Only ${attached} of ${files.length} files in ${which} attached, so it was not sent.`, true); return; }
                target.focus();
                target.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
            } finally { status.end(); }
        }
        toast(`${service} post sent in ${total} messages.`);
    }
    const composerVideos = text => {
        const channelId = window.Lowcord.store("SelectedChannelStore")?.getChannelId?.();
        return links.collect(text, 10).map(target => videos.get(draftId(channelId, target.key))).filter(Boolean);
    };
    // A send before the download finishes waits for it, then sends with the file.
    window.addEventListener("keydown", event => {
        if (!videos.size || event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
        const editor = event.target instanceof Element ? event.target.closest('[contenteditable="true"][role="textbox"], textarea') : null;
        if (!editor?.closest('[class*="channelTextArea_"]') || editor.getAttribute("aria-expanded") === "true") return;
        const queued = composerVideos(editor.value ?? editor.textContent);
        const waiting = queued.filter(entry => !entry.done);
        if (!waiting.length) {
            // The link leaves the composer before the send, so Discord's
            // upload row shows only the video, not the link beside it.
            const ready = queued.filter(entry => entry.names && !entry.stripped);
            if (!ready.length) return;
            ready.forEach(entry => { entry.stripped = true; });
            if (!removeLinks(editor, new Set(ready.map(entry => entry.key)))) return;
            event.preventDefault(); event.stopImmediatePropagation();
            setTimeout(() => {
                if (!editor.isConnected) return;
                editor.focus();
                editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
            }, 50);
            return;
        }
        event.preventDefault(); event.stopImmediatePropagation();
        waiting.forEach(entry => entry.choose?.());
        if (waiting.some(entry => entry.held)) return;
        // Image posts are still being checked here; only a confirmed video
        // download is announced.
        let announced = false;
        const announce = () => {
            const video = waiting.find(entry => entry.video && !entry.done);
            if (announced || !video) return;
            announced = true;
            video.status.update(`Sending once the ${video.service} ${video.kind} ${video.plural ? "are" : "is"} ready…`, "Your message sends right after.");
        };
        waiting.forEach(entry => { entry.held = true; entry.announce = announce; });
        announce();
        void Promise.all(waiting.map(entry => entry.work)).then(() => {
            waiting.forEach(entry => { entry.held = false; entry.announce = null; });
            if (!editor.isConnected) return;
            // Let Discord add the attachment before the send reads it.
            setTimeout(() => {
                editor.focus();
                editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
            }, 50);
        });
    }, true);
    // Discord's composer is a Slate editor: DOM edits (even execCommand) are
    // repainted from its model and never reach the message it sends.
    function slateEditor(element) {
        const key = Object.keys(element).find(name => name.startsWith("__reactFiber$"));
        let fiber = key && element[key];
        for (let depth = 0; fiber && depth < 30; depth++, fiber = fiber.return) {
            const editor = fiber.memoizedProps?.editor;
            if (typeof editor?.apply === "function" && Array.isArray(editor.children)) return editor;
        }
        return null;
    }
    // Finds each link in `text` whose post is one of `keys`.
    function linkRanges(text, keys) {
        const found = [];
        let from = 0;
        links.mapUrls(text, value => {
            const start = text.indexOf(value, from);
            if (start < 0) return null;
            from = start + value.length;
            if (keys.has(links.parse(value)?.key)) found.push({ start, text: value });
            return null;
        });
        return found;
    }
    // Deletes the given links from the composer, through Discord's own editor.
    function removeLinks(editor, keys) {
        if (editor instanceof HTMLTextAreaElement) {
            const text = links.mapUrls(editor.value, value => keys.has(links.parse(value)?.key) ? "" : null).trim();
            if (text === editor.value) return false;
            editor.value = text;
            editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContent" }));
            return true;
        }
        const slate = slateEditor(editor);
        if (slate) {
            const removals = [];
            const visit = (nodes, path) => nodes.forEach((node, index) => {
                if (typeof node.text === "string") {
                    for (const range of linkRanges(node.text, keys)) removals.push({ path: [...path, index], ...range });
                } else if (Array.isArray(node.children)) visit(node.children, [...path, index]);
            });
            visit(slate.children, []);
            // Last first, so earlier offsets stay valid.
            for (const { path, start, text } of removals.reverse()) slate.apply({ type: "remove_text", path, offset: start, text });
            return removals.length > 0;
        }
        // A plain contenteditable takes the DOM edit directly.
        const found = [];
        const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode())
            for (const range of linkRanges(node.data, keys)) found.push({ node, ...range });
        for (const { node, start, text } of found.reverse()) node.deleteData(start, text.length);
        return found.length > 0;
    }
    // Drops the link of each post sent as files with this message.
    function withoutVideoLinks(data) {
        const names = new Set((data.attachments ?? []).map(attachment => attachment.filename));
        if (!videos.size || typeof data.content !== "string" || !names.size) return false;
        const sent = [...videos.values()].filter(entry => entry.names?.some(name => names.has(name)));
        if (!sent.length) return false;
        const keys = new Set(sent.map(entry => entry.key));
        data.content = links.mapUrls(data.content, value => keys.has(links.parse(value)?.key) ? "" : null).trim();
        sent.forEach(entry => { forgetVideo(entry.id); entry.after?.(); });
        return true;
    }

    function messageRequest(method, target) {
        if (method !== "POST" && method !== "PATCH") return false;
        const path = (typeof target === "string" ? route(target) : target)?.path;
        return Boolean(path && /^\/channels\/\d+\/messages(?:\/\d+)?$/.test(path));
    }
    function payloadOf(body) {
        try {
            const value = body instanceof FormData ? body.get("payload_json") : body;
            return typeof value === "string" ? JSON.parse(value) : null;
        } catch { return null; }
    }
    function withPayload(body, data) {
        if (!(body instanceof FormData)) return JSON.stringify(data);
        const form = new FormData();
        for (const [key, value] of body) form.append(key, key === "payload_json" ? JSON.stringify(data) : value);
        return form;
    }
    function hasSocialLinks(body) {
        if (typeof body === "string" && !body.includes("http")) return false;
        const content = payloadOf(body)?.content;
        if (typeof content !== "string" || !content.includes("http")) return false;
        let found = false;
        links.rewrite(content, (target, value) => { if (target.original || generatedSocial.has(value)) found = true; return null; });
        return found;
    }
    async function checkMessageBody(body) {
        const data = payloadOf(body);
        if (typeof data?.content !== "string") return body;
        const next = await checkedSocialContent(data.content);
        if (data.content === next) return body;
        data.content = next;
        return withPayload(body, data);
    }


    // ----- Keyboard reply ----------------------------------------------------
    let replySelection, replyRow, createReply;
    function clearReplyHighlight() {
        replyRow?.removeAttribute("data-lowcord-quick-reply");
        replyRow = replySelection = undefined;
    }
    function reconcileReply() {
        if (!replySelection) return;
        const channelId = window.Lowcord.store("SelectedChannelStore")?.getChannelId();
        const pending = window.Lowcord.store("PendingReplyStore")?.getPendingReply(channelId);
        if (!enabled("quickReply") || channelId !== replySelection.channelId
            || pending?.message?.id !== replySelection.messageId || !replyRow?.isConnected) clearReplyHighlight();
    }
    function cancelQuickReply() {
        const channelId = replySelection?.channelId;
        clearReplyHighlight();
        if (channelId) window.Lowcord.Dispatcher?.dispatch({ type: "DELETE_PENDING_REPLY", channelId });
    }
    function replyKey(event) {
        const isEscape = event.key === "Escape" && !event.shiftKey;
        const isArrow = event.shiftKey && (event.key === "ArrowUp" || event.key === "ArrowDown");
        if ((!isEscape && !isArrow) || (isEscape && !replySelection)
            || !enabled("quickReply") || event.defaultPrevented || event.isComposing || event.keyCode === 229
            || event.altKey || event.ctrlKey || event.metaKey) return;
        const editor = event.target instanceof Element ? event.target.closest('[contenteditable="true"][role="textbox"], textarea') : null;
        if (!editor?.closest('[class*="channelTextArea_"]') || editor.closest('[role="dialog"]')
            || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
        // Let Discord's completion menus keep their own keyboard navigation.
        if (editor.getAttribute("aria-expanded") === "true" || editor.getAttribute("aria-activedescendant")) return;
        reconcileReply();
        if (isEscape) {
            if (!replySelection) return;
            event.preventDefault(); event.stopImmediatePropagation();
            cancelQuickReply();
            return;
        }
        if ((editor.value ?? editor.textContent).replace(/[\u200b\ufeff]/g, "").trim()) return;
        const channelId = window.Lowcord.store("SelectedChannelStore")?.getChannelId();
        const channel = window.Lowcord.store("ChannelStore")?.getChannel(channelId);
        const messages = window.Lowcord.store("MessageStore");
        const pendingStore = window.Lowcord.store("PendingReplyStore");
        createReply ??= window.Lowcord.find(window.Lowcord.filters.byCode("CREATE_PENDING_REPLY", "shouldMention", "showMentionToggle"));
        if (!channelId || !channel || !messages || !pendingStore || !createReply || !window.Lowcord.Dispatcher) return;
        // Scan only on a shortcut press; Discord owns history loading and
        // virtualization. Media messages are eligible, system rows are not.
        const candidates = [];
        for (const row of document.querySelectorAll('[id^="chat-messages-"]')) {
            const match = /^chat-messages-(\d+)-(\d+)$/.exec(row.id);
            if (match?.[1] !== channelId || !row.getClientRects().length) continue;
            const message = messages.getMessage(channelId, match[2]);
            if (message?.author && [0, 19].includes(message.type ?? 0) && !(message.flags & 64)
                && (message.state == null || message.state === "SENT")) candidates.push({ row, message });
        }
        if (!candidates.length) return;
        const pending = pendingStore.getPendingReply(channelId);
        const current = candidates.findIndex(({ message }) => message.id === pending?.message?.id);
        let next;
        if (event.key === "ArrowUp") next = current < 0 ? candidates.length - 1 : Math.max(0, current - 1);
        else {
            if (current < 0) return;
            next = current + 1;
        }
        event.preventDefault(); event.stopImmediatePropagation();
        if (next === candidates.length) {
            clearReplyHighlight();
            window.Lowcord.Dispatcher.dispatch({ type: "DELETE_PENDING_REPLY", channelId });
            return;
        }
        const { row, message } = candidates[next];
        createReply({ channel, message,
            shouldMention: message.author.id !== window.Lowcord.store("UserStore")?.getCurrentUser()?.id,
            showMentionToggle: true });
        clearReplyHighlight();
        replySelection = { channelId, messageId: message.id };
        replyRow = row;
        row.setAttribute("data-lowcord-quick-reply", "true");
        row.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
        editor.focus({ preventScroll: true });
    }
    window.addEventListener("keydown", replyKey, true);
    window.addEventListener(changeEvent, reconcileReply);
    window.Lowcord.onDomChange(reconcileReply);
    for (const name of ["PendingReplyStore", "SelectedChannelStore", "MessageStore"]) {
        window.Lowcord.waitForStore(name, store => {
            store.addChangeListener?.(reconcileReply);
            reconcileReply();
        });
    }

    // ----- Click reply -------------------------------------------------------
    // A plain single click on a text bubble (or a media caption bubble) in the
    // main chat starts Discord's own pending reply. The bubble attributes come
    // from chat-appearance.js, so this is off whenever bubbles are. One
    // delegated listener; nothing runs per message.
    // Shorter than the pause inside an ordinary double click; slower ones
    // are taken back below.
    const clickReplyDelay = 80;
    const sendMessages = 1n << 11n;
    // Inside message text, these keep Discord's own click behaviour.
    const clickReplyExcluded = 'a, button, input, textarea, select, img, svg, video, audio, canvas, iframe, pre, code, time, '
        + '[role="button"], [role="link"], [role="img"], [role="textbox"], [contenteditable="true"], '
        + '[class*="mention"], [class*="spoiler"], [class*="emoji"], [class*="timestamp"], [class*="lowcord-"]';
    let clickPress, clickTimer, clickUndo;
    function selectionText() {
        try { return String(window.getSelection() ?? ""); } catch { return ""; }
    }
    const clickReplySurface = ':scope > [data-lowcord-bubble], :scope > [data-lowcord-media][data-lowcord-caption]';
    // The bubble row a click landed on, if the spot it hit isn't one of
    // Discord's own controls.
    function clickReplyRow(target) {
        if (!(target instanceof Element)) return null;
        const surface = target.closest('[id^="chat-messages-"] > [data-lowcord-bubble], [id^="chat-messages-"] > [data-lowcord-media][data-lowcord-caption]');
        const messageId = surface && /^chat-messages-\d+-(\d+)$/.exec(surface.parentElement.id)?.[1];
        if (!messageId) return null;
        const content = surface.querySelector(`[id="message-content-${messageId}"]`);
        if (content?.contains(target)) {
            for (let node = target; node && node !== content; node = node.parentElement) if (node.matches(clickReplyExcluded)) return null;
            return surface.parentElement;
        }
        if (!surface.hasAttribute("data-lowcord-bubble")) return null;
        // The rest of a text bubble: its padding, the contents column, and the
        // empty space around its reactions. The pills and the add-reaction
        // button keep their clicks; embeds and attachments aren't wrappers.
        const accessories = surface.querySelector(`:scope > [id="message-accessories-${messageId}"]`);
        const reactions = accessories?.querySelector(`[id="message-reactions-${messageId}"]`);
        if (reactions?.contains(target)) {
            for (let node = target; node !== reactions; node = node.parentElement) {
                if (node.matches(clickReplyExcluded) || node.matches('[class*="reaction"]')) return null;
            }
            return surface.parentElement;
        }
        if (target !== surface && target !== accessories
            && !(target.parentElement === surface && !target.id && target.matches('[class*="contents_"]'))) return null;
        return surface.parentElement;
    }
    // Everything needed to reply to a row, or null if it can't be replied to
    // right now. Checked on click and again when the delayed reply fires.
    function clickReplyContext(row) {
        const match = enabled("clickReply") && row?.isConnected && /^chat-messages-(\d+)-(\d+)$/.exec(row.id);
        const surface = match && row.querySelector(clickReplySurface);
        if (!surface) return null;
        const [, channelId, messageId] = match;
        // Main chat only: not threads beside it, pins, search, popouts or dialogs.
        const chat = row.closest("main");
        if (!chat || !row.closest('ol[data-list-id="chat-messages"]') || row.closest('[role="dialog"], [class*="layerContainer_"], [data-lowcord-capture-picking]')
            || document.querySelector('[role="dialog"][aria-modal="true"]')) return null;
        if (channelId !== window.Lowcord.store("SelectedChannelStore")?.getChannelId()) return null;
        if (surface.querySelector(`[id="message-content-${messageId}"]`)?.closest('[id^="message-reply-context-"], [class*="repliedMessage_"]')) return null;
        // Editing swaps the text for an inline editor inside the message.
        if (surface.querySelector('[role="textbox"], textarea, [contenteditable="true"]')
            || window.Lowcord.store("EditMessageStore")?.isEditing?.(channelId, messageId)) return null;
        const channel = window.Lowcord.store("ChannelStore")?.getChannel(channelId);
        const message = window.Lowcord.store("MessageStore")?.getMessage(channelId, messageId);
        if (!channel || !message?.author || ![0, 19, 20, 23].includes(message.type ?? 0) || message.flags & 64
            || (message.state != null && message.state !== "SENT")) return null;
        if (channel.guild_id && window.Lowcord.store("PermissionStore")?.can?.(sendMessages, channel) !== true) return null;
        // No usable composer means no permission to send here (blocked, system DM, read-only).
        const composer = chat.querySelector('[class*="channelTextArea_"] [role="textbox"][contenteditable="true"]');
        if (!composer || composer.getAttribute("aria-disabled") === "true" || composer.closest('[role="dialog"]')) return null;
        return { channel, message, composer };
    }
    function cancelClickReply() {
        if (clickTimer === undefined) return;
        clearTimeout(clickTimer);
        clickTimer = undefined;
    }
    function clickReplyDown(event) {
        cancelClickReply();
        // A late second click of a double click (slower than the delay above)
        // takes back the reply its first click started. The reply bar can
        // push the chat up, so that click may land on another message.
        if (event.detail > 1 && clickUndo && performance.now() - clickUndo.time < 800) {
            const { previous, channelId } = clickUndo;
            if (previous) createReply?.({ channel: previous.channel, message: previous.message,
                shouldMention: previous.shouldMention, showMentionToggle: previous.showMentionToggle });
            else window.Lowcord.Dispatcher?.dispatch({ type: "DELETE_PENDING_REPLY", channelId });
        }
        clickUndo = undefined;
        clickPress = enabled("clickReply") && event.button === 0 && event.detail <= 1
            ? { x: event.clientX, y: event.clientY, target: event.target, selection: selectionText() } : undefined;
    }
    function clickReply(event) {
        const press = clickPress;
        clickPress = undefined;
        if (!press || !event.isTrusted || event.defaultPrevented || event.button !== 0 || event.detail !== 1
            || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
            || Math.hypot(event.clientX - press.x, event.clientY - press.y) > 4
            || press.selection || selectionText()) return;
        const row = clickReplyRow(event.target);
        if (!row || row !== clickReplyRow(press.target) || !clickReplyContext(row)) return;
        // Wait out a double or triple click so word and line selection still
        // work. Discord may re-render the message text meanwhile; the row stays.
        clickTimer = setTimeout(() => {
            clickTimer = undefined;
            const current = !selectionText() && clickReplyContext(row.isConnected ? row : document.getElementById(row.id));
            if (!current) return;
            const { channel, message, composer } = current;
            const pendingStore = window.Lowcord.store("PendingReplyStore");
            createReply ??= window.Lowcord.find(window.Lowcord.filters.byCode("CREATE_PENDING_REPLY", "shouldMention", "showMentionToggle"));
            if (!pendingStore || !createReply) return;
            const previous = pendingStore.getPendingReply(channel.id);
            // Clicking the message already being replied to keeps that reply
            // (and its mention toggle) and just returns to the composer.
            if (previous?.message?.id !== message.id) {
                createReply({ channel, message,
                    shouldMention: message.author.id !== window.Lowcord.store("UserStore")?.getCurrentUser()?.id,
                    showMentionToggle: true });
                clickUndo = { channelId: channel.id, previous, time: performance.now() };
            }
            composer.focus({ preventScroll: true });
        }, clickReplyDelay);
    }
    // mousedown, not pointerdown: only mouse events carry the click count.
    window.addEventListener("mousedown", clickReplyDown, true);
    window.addEventListener("click", clickReply);
    window.addEventListener("keydown", cancelClickReply, true);
    window.addEventListener("blur", cancelClickReply);

    // ----- Request rules -----------------------------------------------------
    const api = /^\/api(?:\/v\d+)?(\/.*)$/;
    function route(url) {
        let parsed;
        try { parsed = new URL(url, location.href); } catch { return null; }
        const discord = parsed.origin === location.origin || parsed.hostname === "discord.com" || parsed.hostname.endsWith(".discord.com");
        return { url: parsed, path: discord ? api.exec(parsed.pathname)?.[1] ?? null : null };
    }
    const rpcPorts = port => Number(port) >= 6463 && Number(port) <= 6472;
    // Responders answer a Discord API GET themselves: respond(target) returns a
    // promise of a JSON-able body, or null to let the request go to Discord.
    const responders = [];
    function addResponder(respond) { responders.push(respond); return () => responders.splice(responders.indexOf(respond), 1); }
    function responderFor(method, target) {
        if (method !== "GET" || !responders.length) return null;
        const resolved = typeof target === "string" ? route(target) : target;
        if (!resolved?.path) return null;
        for (const respond of responders) { const answer = respond(resolved); if (answer) return answer; }
        return null;
    }
    // "ok" answers like the server would, so Discord drops the batch instead of retrying.
    function decide(method, target) {
        const resolved = typeof target === "string" ? route(target) : target;
        if (!resolved) return null;
        const { path } = resolved;
        const report = window.Lowcord.privacy?.count;
        if (enabled("silentTyping") && method === "POST" && /^\/channels\/\d+\/typing$/.test(path ?? "")) { report?.("typing"); return "ok"; }
        if (method === "PUT" && reactAsReply(path)) return "ok";
        if (enabled("noTracking")) {
            if (/^\/(science|track|metrics(\/v2)?)$/.test(path ?? "")) { report?.("analytics"); return "ok"; }
            // Discord tunnels Sentry crash reports through its own origin.
            if (resolved.url.pathname.startsWith("/error-reporting-proxy/") || /(^|\.)sentry\.io$/.test(resolved.url.hostname)) { report?.("analytics"); return "ok"; }
            // The desktop app's local RPC server, which Discord probes before deep linking.
            if (resolved.url.hostname === "127.0.0.1" && rpcPorts(resolved.url.port)) return "fail";
        }
        return null;
    }

    const random = length => {
        const letters = "abcdefghijklmnopqrstuvwxyz";
        const bytes = crypto.getRandomValues(new Uint8Array(length));
        return Array.from(bytes, byte => letters[byte % letters.length]).join("");
    };
    function anonymous(name) {
        const spoiler = /^SPOILER_/.test(name) ? "SPOILER_" : "";
        const base = name.slice(spoiler.length);
        const ext = /\.tar\.\w+$/i.exec(base)?.[0] ?? (base.lastIndexOf(".") > 0 ? base.slice(base.lastIndexOf(".")) : "");
        return spoiler + random(7) + ext;
    }
    // Files are renamed as they reach the composer, so Discord's preview and
    // upload progress already show the random name. Discord adds SPOILER_ itself.
    const generated = new Set();
    const isGenerated = name => generated.has(name.replace(/^SPOILER_/, ""));
    function anonymousFile(file) {
        if (!enabled("anonymiseFileNames") || isGenerated(file.name)) return file;
        const name = anonymous(file.name);
        if (generated.size >= 512) generated.delete(generated.values().next().value);
        generated.add(name);
        window.Lowcord.privacy?.count("files");
        return new File([file], name, { type: file.type, lastModified: file.lastModified });
    }
    function anonymousFiles(files) {
        const list = [...(files ?? [])];
        if (!enabled("anonymiseFileNames") || !list.length || list.every(file => isGenerated(file.name))) return null;
        const data = new DataTransfer();
        for (const file of list) data.items.add(anonymousFile(file));
        return data;
    }
    // Paste and drop data can't be edited, so the event is replayed with renamed files.
    function replayWithFiles(event, make) {
        if (replayed.has(event) || event.defaultPrevented) return;
        const data = anonymousFiles(event instanceof ClipboardEvent ? event.clipboardData?.files : event.dataTransfer?.files);
        if (!data) return;
        event.preventDefault(); event.stopImmediatePropagation();
        const replay = make(data);
        replayed.add(replay);
        window.Lowcord.videoCompression?.ignore(replay);
        event.target.dispatchEvent(replay);
    }
    window.addEventListener("change", event => {
        const input = event.target;
        if (!(input instanceof HTMLInputElement) || input.type !== "file") return;
        const data = anonymousFiles(input.files);
        if (data) input.files = data.files;
    }, true);
    window.addEventListener("drop", event => replayWithFiles(event, data => new DragEvent("drop", {
        bubbles: true, cancelable: true, composed: true, dataTransfer: data, clientX: event.clientX, clientY: event.clientY,
        screenX: event.screenX, screenY: event.screenY, shiftKey: event.shiftKey, ctrlKey: event.ctrlKey, altKey: event.altKey, metaKey: event.metaKey })), true);
    window.addEventListener("paste", event => replayWithFiles(event, data => new ClipboardEvent("paste", {
        bubbles: true, cancelable: true, composed: true, clipboardData: data })), true);

    // Discord registers each upload, then sends the message naming the same
    // files. Each original name maps to the random names given to it, in order.
    const renamed = new Map();
    function renameUpload(name) {
        if (isGenerated(name)) return name;
        const next = anonymous(name);
        renamed.set(name, [...(renamed.get(name) ?? []), next]);
        return next;
    }
    function renamedFor(name) {
        const queue = renamed.get(name);
        if (!queue?.length) return null;
        const next = queue.shift();
        if (!queue.length) renamed.delete(name);
        return next;
    }

    // Common tracking parameters, and ones that only mean tracking on one site.
    const trackingParams = /^(utm_\w+|fbclid|gclid|gclsrc|dclid|gbraid|wbraid|msclkid|yclid|twclid|ttclid|li_fat_id|igshid|igsh|mc_cid|mc_eid|_hsenc|_hsmi|__hssc|__hstc|__hsfp|hsctatracking|mkt_tok|vero_id|oly_anon_id|oly_enc_id|rb_clickid|s_cid|wickedid|_ga|_gl|ncid|ref_src|ref_url|spm|scm|_branch_match_id|_branch_referrer)$/i;
    const siteParams = [
        [/(^|\.)(youtube\.com|youtu\.be)$/, /^(si|pp|feature)$/],
        [/(^|\.)spotify\.com$/, /^(si|context|nd)$/],
        [/(^|\.)(x\.com|twitter\.com)$/, /^(s|t)$/],
        [/(^|\.)tiktok\.com$/, /^(_r|_t|is_from_webapp|sender_device|is_copy_url|share_app_id|share_link_id|share_item_id|tt_from|u_code|user_id|timestamp|social_share_type|source)$/],
        [/(^|\.)reddit\.com$/, /^(share_id|rdt|ref|ref_source|correlation_id)$/],
        [/(^|\.)amazon\.[a-z.]+$/, /^(ref|ref_|psc|pd_rd_\w+|pf_rd_\w+|content-id|crid|sprefix|dib|dib_tag|qid|sr|keywords|th|linkCode|tag|linkId|camp|creative)$/],
        [/(^|\.)linkedin\.com$/, /^(trk|trkInfo|lipi|trackingId|originalSubdomain)$/],
        [/(^|\.)facebook\.com$/, /^(mibextid|rdid|share_url|sfnsn)$/],
        [/(^|\.)(threads\.net|threads\.com)$/, /^(xmt|slof)$/],
    ];
    function cleanUrl(text) {
        let url;
        try { url = new URL(text); } catch { return text; }
        const site = siteParams.filter(([host]) => host.test(url.hostname)).map(([, params]) => params);
        const remove = [...url.searchParams.keys()].filter(key => trackingParams.test(key) || site.some(params => params.test(key)));
        if (!remove.length) return text;
        for (const key of remove) url.searchParams.delete(key);
        window.Lowcord.privacy?.count("links", remove.length);
        return url.toString().replace(/\?$/, "");
    }
    // Discord's link syntax ends at whitespace or an angle bracket; trailing
    // punctuation belongs to the sentence, not the link.
    const cleanContent = content => content.replace(/https?:\/\/[^\s<>]+/g, match => {
        const tail = /[.,;:!?)\]'"]+$/.exec(match)?.[0] ?? "";
        return cleanUrl(match.slice(0, match.length - tail.length)) + tail;
    });

    // ----- Fake Nitro ----------------------------------------------------------
    // Discord freezes its premium checks, but its emoji helpers, which the
    // picker, autocomplete and message parser call, take a flag that skips
    // the Nitro check. It is set for chat only, so reactions and statuses keep
    // Discord's answer. A locked sticker goes into Discord's own sticker draft.
    // On send, each emoji or sticker the account can't use natively becomes a
    // link to its image; received links show as the emoji or sticker again.
    let chatIntentions = new Set([3, 9]); // CHAT, AUTO_SUGGESTION
    let reactionIntention = 0;
    let premium, pickerStore;
    const store = name => window.Lowcord.store(name);
    window.Lowcord.waitFor(window.Lowcord.filters.byProps("getEmojiUnavailableReason", "getEmojiUnavailableReasons", "isEmojiPremiumLocked"), helpers => {
        for (const [name, helper] of Object.entries(helpers)) {
            if (typeof helper !== "function") continue;
            helpers[name] = function (options, ...rest) {
                if (enabled("fakeNitro") && options && typeof options === "object"
                    && (chatIntentions.has(options.intention) || options.intention === reactionIntention)) {
                    // This one drops the flag before checking each emoji, so a
                    // server's section would keep its locked look and upsell.
                    if (name === "isEmojiCategoryNitroLocked") return false;
                    options = { ...options, bypassPremiumEmojiEntitlement: true };
                }
                return helper.call(this, options, ...rest);
            };
        }
    });
    window.Lowcord.waitFor(value => typeof value?.isExternalEmojiAllowedForIntention === "function" && Number.isInteger(value.EmojiIntention?.CHAT),
        ({ EmojiIntention: intention }) => {
            chatIntentions = new Set([intention.CHAT, intention.AUTO_SUGGESTION].filter(Number.isInteger));
            if (Number.isInteger(intention.REACTION)) reactionIntention = intention.REACTION;
        });
    window.Lowcord.waitFor(window.Lowcord.filters.byProps("canUseEmojisEverywhere", "canUseAnimatedEmojis", "canUseCustomStickersEverywhere"), checks => { premium = checks; markStickers(); });
    // The expression picker's state store; clearing activeView closes it.
    window.Lowcord.waitFor(value => typeof value === "function" && typeof value.getState === "function" && typeof value.setState === "function"
        && value.getState()?.isNitroLockedSectionVisible !== undefined, picker => { pickerStore = picker; markStickers(); });

    // Discord's server refuses a new reaction with an emoji the account can't
    // use, but lets it join one already on the message. Any other locked
    // emoji picked as a reaction never shows as one: Discord's on-screen
    // reaction is held back, its request is answered here, and the emoji goes
    // as a reply that doesn't ping.
    function lockedReaction(channelId, messageId, id) {
        if (!enabled("fakeNitro") || !premium || !id || !/^\d+$/.test(id) || !window.Lowcord.RestAPI?.post) return null;
        const user = store("UserStore")?.getCurrentUser?.();
        if (!user || premium.canUseEmojisEverywhere(user)) return null;
        const emoji = store("EmojiStore")?.getCustomEmojiById?.(id);
        const guildId = store("ChannelStore")?.getChannel?.(channelId)?.guild_id ?? null;
        if (!emoji || (guildId && emoji.guildId === guildId) || emoji.managed) return null;
        const message = store("MessageStore")?.getMessage?.(channelId, messageId);
        if (message?.reactions?.some?.(reaction => reaction?.emoji?.id === id)) return null;
        return emoji;
    }
    const repliedReactions = new Set();
    function replyWithEmoji(channelId, messageId, emoji) {
        const key = `${channelId}:${messageId}:${emoji.id}`;
        if (repliedReactions.has(key)) return;
        repliedReactions.add(key);
        // Discord sends the request right after drawing the reaction; a retry
        // of the same pick within a few seconds is still the same reply.
        setTimeout(() => repliedReactions.delete(key), 5000);
        window.Lowcord.RestAPI.post({ url: `/channels/${channelId}/messages`, body: {
            content: `<${emoji.animated ? "a" : ""}:${emoji.name}:${emoji.id}>`, channel_id: channelId, type: 0, sticker_ids: [],
            nonce: String((BigInt(Date.now()) - 1420070400000n) << 22n),
            message_reference: { channel_id: channelId, message_id: messageId, fail_if_not_exists: false },
            allowed_mentions: { parse: ["users", "roles", "everyone"], replied_user: false } } })
            .catch(failure => { console.warn("[lowcord] Fake Nitro reaction:", failure); toast("Couldn't send that reaction. Try again.", true); });
    }
    // Discord's request path escapes the @ of @me.
    function reactAsReply(path) {
        const match = /^\/channels\/(\d+)\/messages\/(\d+)\/reactions\/([^/]+)\/(?:@|%40)me$/i.exec(path ?? "");
        if (!match) return false;
        let id;
        try { id = decodeURIComponent(match[3]).split(":")[1]; } catch { return false; }
        const emoji = lockedReaction(match[1], match[2], id);
        if (!emoji) return false;
        // Normally the reaction was held back already and its reply sent.
        if (!repliedReactions.has(`${match[1]}:${match[2]}:${id}`)) {
            setTimeout(() => window.Lowcord.Dispatcher?.dispatch({ type: "MESSAGE_REACTION_REMOVE", channelId: match[1], messageId: match[2],
                userId: store("UserStore")?.getCurrentUser?.()?.id, emoji: { id, name: emoji.name, animated: Boolean(emoji.animated) }, optimistic: true, reactionType: 0 }));
            replyWithEmoji(match[1], match[2], emoji);
        }
        return true;
    }

    // Only the Nitro lock is lifted. A server that turns off external stickers,
    // a sticker its server lost with its boosts, and Lottie stickers, which
    // have no image to link, stay Discord's.
    const externalStickers = 1n << 37n;
    function fakeableSticker(sticker, channelId) {
        const user = store("UserStore")?.getCurrentUser?.();
        if (!enabled("fakeNitro") || !premium || !user || !sticker?.guild_id || sticker.available === false || sticker.format_type === 3) return false;
        const channel = store("ChannelStore")?.getChannel?.(channelId);
        const guildId = channel?.guild_id ?? null;
        if (sticker.guild_id === guildId || premium.canUseCustomStickersEverywhere(user)) return false;
        return !guildId || store("PermissionStore")?.can?.(externalStickers, channel) !== false;
    }
    // Format 4 is GIF; PNG and APNG stickers are served as PNG.
    const stickerLink = sticker => `[${String(sticker.name ?? "").replace(/[[\]\\\n]/g, "").trim() || "sticker"}]`
        + `(https://media.discordapp.net/stickers/${sticker.id}.${sticker.format_type === 4 ? "gif" : "png"}?size=160)`;
    // Code spans keep their text; Discord doesn't render emojis inside them.
    const emojiSyntax = /(```[\s\S]*?```|`[^`\n]*`)|<(a?):(\w+):(\d+)>/g;
    // Sticker links of the account's own messages, which the edit box doesn't
    // show, so an edit keeps them.
    const ownStickerLinks = new Map();
    function fakeNitro(data, path) {
        if (!enabled("fakeNitro") || !premium) return false;
        const user = store("UserStore")?.getCurrentUser?.();
        if (!user) return false;
        const [, channelId, messageId] = /^\/channels\/(\d+)\/messages(?:\/(\d+))?/.exec(path) ?? [];
        const guildId = store("ChannelStore")?.getChannel?.(channelId)?.guild_id ?? null;
        let changed = false;
        if (typeof data.content === "string" && data.content.includes("<")) {
            const emojis = store("EmojiStore");
            const everywhere = premium.canUseEmojisEverywhere(user), animated = premium.canUseAnimatedEmojis(user);
            const content = data.content.replace(emojiSyntax, (match, code, isAnimated, name, id) => {
                if (code) return match;
                // Integration (managed) emojis work across servers without Nitro.
                const emoji = emojis?.getCustomEmojiById?.(id);
                if ((everywhere || emoji?.managed || (guildId && emoji?.guildId === guildId)) && (!isAnimated || animated)) return match;
                return `[${name}](https://cdn.discordapp.com/emojis/${id}.${isAnimated ? "gif" : "webp"}?size=48&name=${name})`;
            });
            if (content !== data.content) { data.content = content; changed = true; }
        }
        const urls = [];
        if (Array.isArray(data.sticker_ids) && data.sticker_ids.length) {
            const stickers = store("StickersStore");
            data.sticker_ids = data.sticker_ids.filter(id => {
                const sticker = stickers?.getStickerById?.(id);
                if (!fakeableSticker(sticker, channelId)) return true;
                urls.push(stickerLink(sticker));
                return false;
            });
        }
        if (messageId && typeof data.content === "string")
            urls.push(...(ownStickerLinks.get(messageId) ?? []).filter(link => !data.content.includes(link)));
        if (!urls.length) return changed;
        data.content = [data.content, ...urls].filter(Boolean).join("\n");
        return true;
    }

    function pickedSticker(event) {
        if (!enabled("fakeNitro") || !(event.target instanceof Element)) return null;
        let item = event.target.closest('[id^="sticker-picker-grid"] [role="button"][data-type="sticker"][data-id]');
        // In search, Enter picks the highlighted sticker; focus stays in the box.
        if (!item && event.type === "keydown" && event.key === "Enter" && event.target.matches("input"))
            item = document.querySelector('[id^="sticker-picker-grid"] [role="button"][data-type="sticker"][class*="stickerInspected_"]');
        return item;
    }
    function pickSticker(event) {
        const item = pickedSticker(event);
        if (!item) return;
        const selected = store("SelectedChannelStore")?.getChannelId?.();
        const channelId = pickerStore?.getState().activeChannelId ?? selected;
        const sticker = store("StickersStore")?.getStickerById?.(item.dataset.id);
        if (!channelId || !fakeableSticker(sticker, channelId) || !window.Lowcord.Dispatcher) return;
        event.preventDefault(); event.stopImmediatePropagation();
        // Like Discord: a sticker joins a draft that has text, files or a
        // sticker, keeping its reply; otherwise it sends at once.
        const editor = channelId === selected ? document.querySelector('main [class*="channelTextArea_"] [contenteditable="true"][role="textbox"]') : null;
        const draft = editor?.textContent.trim() || draftFiles(channelId)?.size
            || store("StickerMessagePreviewStore")?.getStickerPreview?.(channelId, 0)?.length;
        window.Lowcord.Dispatcher.dispatch({ type: "ADD_STICKER_PREVIEW", channelId, sticker, draftType: 0 });
        pickerStore?.setState(state => ({ activeView: null, activeViewType: null, activeChannelId: null, showEmojiPacks: false, lastActiveView: state.activeView }));
        if (!editor) return;
        editor.focus();
        if (!draft) editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
    }
    // Discord greys out or darkens locked stickers, adds a lock, and tints a
    // locked server's section with an upsell. Stickers OrbitCord can send are
    // marked so lowcord-ui.css drops that look; a section loses it only when
    // every sticker in it is marked.
    const stickerItems = '[id^="sticker-picker-grid"] [role="button"][data-type="sticker"][data-id]';
    function markStickers(records) {
        if (!window.Lowcord.domChanged(records, '[data-type="sticker"], [class*="categorySectionNitroLocked_"]')) return;
        const channelId = pickerStore?.getState().activeChannelId ?? store("SelectedChannelStore")?.getChannelId?.();
        const stickers = store("StickersStore");
        for (const item of document.querySelectorAll(stickerItems))
            item.toggleAttribute("data-lowcord-unlocked", fakeableSticker(stickers?.getStickerById?.(item.dataset.id), channelId));
        for (const grid of document.querySelectorAll('[id^="sticker-picker-grid"]')) {
            const picker = grid.closest('[class*="listWrapper_"]')?.parentElement;
            if (!picker) continue;
            const sections = [...picker.querySelectorAll('[class*="categorySectionNitroLocked_"]')];
            for (const section of sections) {
                const items = section.querySelectorAll('[role="button"][data-type="sticker"]');
                section.toggleAttribute("data-lowcord-unlocked", items.length > 0 && [...items].every(item => item.hasAttribute("data-lowcord-unlocked")));
            }
            picker.toggleAttribute("data-lowcord-unlocked-stickers", enabled("fakeNitro") && sections.every(section => section.hasAttribute("data-lowcord-unlocked")));
        }
    }
    window.Lowcord.onDomChange(markStickers);
    window.addEventListener(changeEvent, () => markStickers());
    // Capturing on window runs before Discord's root listeners.
    window.addEventListener("click", pickSticker, true);
    window.addEventListener("keydown", event => {
        if (event.key === "Enter" || (event.key === " " && event.target instanceof Element && event.target.getAttribute("data-type") === "sticker")) pickSticker(event);
    }, true);

    // Received links, from OrbitCord or Vencord's Fake Nitro, show as the emoji
    // or sticker they stand for, and their image previews are dropped. A bare
    // emoji link counts only with Fake Nitro's name parameter.
    const cdnImage = String.raw`https://(?:cdn|media)\.discordapp\.(?:com|net)/(emojis|stickers)/(\d+)\.(webp|gif|png|avif)(?:\?[^\s()<>]*)?`;
    const receivedLink = new RegExp(String.raw`(\`\`\`[\s\S]*?\`\`\`|\`[^\`\n]*\`)|\[([^[\]\n]{0,64})\]\(${cdnImage}\)|(?<!\()${cdnImage}`, "g");
    const shownMessages = new Set();
    function linkKey(url) {
        const match = /^https:\/\/(?:cdn|media)\.discordapp\.(?:com|net)\/(emojis|stickers)\/(\d+)\./.exec(url ?? "");
        return match && `${match[1]}/${match[2]}`;
    }
    function showFakeNitro(message) {
        if (!message || typeof message !== "object") return;
        if (message.referenced_message) showFakeNitro(message.referenced_message);
        const snapshots = message.message_snapshots;
        if (Array.isArray(snapshots)) {
            for (let i = 0; i < snapshots.length; i++) if (snapshots[i]?.message) showFakeNitro(snapshots[i].message);
        }
        let keys = null;
        if (typeof message.content === "string" && message.content.includes("discordapp.")) {
            const stickers = Array.isArray(message.sticker_items) ? message.sticker_items.slice() : [], links = [];
            const content = message.content.replace(receivedLink, (match, code, text, maskedKind, maskedId, maskedType, kind = maskedKind, id = maskedId, type = maskedType) => {
                if (code) return match;
                const url = new URL(text === undefined ? match : match.slice(match.lastIndexOf("](") + 2, -1));
                if (kind === "stickers") {
                    if (stickers.length >= 3) return match;
                    const known = store("StickersStore")?.getStickerById?.(id);
                    stickers.push({ id, name: known?.name ?? text ?? "Sticker", format_type: known?.format_type ?? (type === "gif" ? 4 : 1) });
                    links.push(match);
                    (keys ??= new Set()).add(`stickers/${id}`);
                    return "";
                }
                const name = (url.searchParams.get("name") ?? text ?? "").replace(/\W/g, "_").slice(0, 32);
                if (text === undefined && !url.searchParams.has("name")) return match;
                (keys ??= new Set()).add(`emojis/${id}`);
                return `<${type === "gif" || url.searchParams.get("animated") === "true" ? "a" : ""}:${name.length >= 2 ? name : "emoji"}:${id}>`;
            });
            if (keys?.size) {
                message.content = content.trim();
                if (stickers.length) message.sticker_items = stickers;
                if (links.length && message.id && message.author?.id === store("UserStore")?.getCurrentUser?.()?.id) {
                    if (ownStickerLinks.size >= 200) ownStickerLinks.delete(ownStickerLinks.keys().next().value);
                    ownStickerLinks.set(message.id, links);
                }
                if (message.id) {
                    if (shownMessages.size >= 1000) shownMessages.delete(shownMessages.values().next().value);
                    shownMessages.add(message.id);
                }
            }
        }
        // An embed update can arrive without the content it belongs to.
        if (Array.isArray(message.embeds) && message.embeds.length && (keys?.size || (message.content === undefined && shownMessages.has(message.id))))
            message.embeds = message.embeds.filter(embed => { const key = linkKey(embed?.url); return !key || (Boolean(keys?.size) && !keys.has(key)); });
    }
    window.Lowcord.waitFor(window.Lowcord.filters.byProps("dispatch", "subscribe", "addInterceptor"), dispatcher => {
        dispatcher.addInterceptor(action => {
            if (!enabled("fakeNitro")) return false;
            try {
                if (action.type === "MESSAGE_REACTION_ADD" && action.optimistic && action.userId === store("UserStore")?.getCurrentUser?.()?.id) {
                    const emoji = lockedReaction(action.channelId, action.messageId, action.emoji?.id);
                    if (emoji) { replyWithEmoji(action.channelId, action.messageId, emoji); return true; }
                }
                if (action.message) showFakeNitro(action.message);
                const list = action.messages;
                if (Array.isArray(list)) {
                    for (let i = 0; i < list.length; i++) {
                        const item = list[i];
                        if (Array.isArray(item)) {
                            for (let j = 0; j < item.length; j++) showFakeNitro(item[j]);
                        } else showFakeNitro(item);
                    }
                }
            } catch (error) { console.warn("[lowcord] Fake Nitro:", error); }
            return false;
        });
    });

    // Returns a replacement body, or undefined to send the original.
    function rewrite(method, target, body) {
        if (method !== "POST" && method !== "PATCH") return undefined;
        const path = (typeof target === "string" ? route(target) : target)?.path;
        if (!path || (!enabled("anonymiseFileNames") && !enabled("cleanUrls") && !enabled("socialEmbeds") && !enabled("musicEmbeds") && !enabled("fakeNitro") && !videos.size)) return undefined;
        const upload = method === "POST" && /^\/channels\/\d+\/attachments$/.test(path);
        const message = (method === "POST" || method === "PATCH") && /^\/channels\/\d+\/messages(\/\d+)?$/.test(path);
        if (!upload && !message) return undefined;
        if (body instanceof FormData) return rewriteForm(body, path);
        if (typeof body !== "string") return undefined;
        let data;
        try { data = JSON.parse(body); } catch { return undefined; }
        let changed = false;
        if (upload && enabled("anonymiseFileNames")) {
            for (const file of data.files ?? []) {
                if (typeof file.filename === "string") { file.filename = renameUpload(file.filename); changed = true; }
            }
        }
        if (message) {
            if (typeof data.content === "string") {
                const content = musicContent(socialContent(enabled("cleanUrls") ? cleanContent(data.content) : data.content));
                if (content !== data.content) { data.content = content; changed = true; }
            }
            if (enabled("anonymiseFileNames")) {
                for (const attachment of data.attachments ?? []) {
                    const name = typeof attachment.filename === "string" && renamedFor(attachment.filename);
                    if (name) { attachment.filename = name; changed = true; }
                }
            }
            if (method === "POST" && withoutVideoLinks(data)) changed = true;
            if (fakeNitro(data, path)) changed = true;
        }
        return changed ? JSON.stringify(data) : undefined;
    }
    // The older multipart path carries files and a payload_json part.
    function rewriteForm(form, path) {
        const next = new FormData();
        let changed = false;
        for (const [key, value] of form.entries()) {
            if (value instanceof File && enabled("anonymiseFileNames") && !isGenerated(value.name)) {
                next.append(key, value, anonymous(value.name));
                changed = true;
            } else if (key === "payload_json" && typeof value === "string" && (enabled("cleanUrls") || enabled("socialEmbeds") || enabled("musicEmbeds") || enabled("fakeNitro") || videos.size)) {
                try {
                    const payload = JSON.parse(value);
                    if (typeof payload.content === "string") payload.content = musicContent(socialContent(enabled("cleanUrls") ? cleanContent(payload.content) : payload.content));
                    withoutVideoLinks(payload);
                    fakeNitro(payload, path);
                    next.append(key, JSON.stringify(payload));
                    changed = true;
                } catch { next.append(key, value); }
            } else next.append(key, value);
        }
        return changed ? next : undefined;
    }

    // Discord retries a message POST (60 s timeout, 3 retries) without
    // enforce_nonce, so a slow first attempt, like a reply that accepts a
    // message request, could post twice. With it, the server returns the
    // message it already made for that nonce instead of a second copy.
    function withEnforcedNonce(method, target, body) {
        if (method !== "POST") return body;
        const path = (typeof target === "string" ? route(target) : target)?.path;
        if (!path || !/^\/channels\/\d+\/messages$/.test(path)) return body;
        const data = payloadOf(body);
        if (!data || data.nonce == null || data.nonce === "" || data.enforce_nonce !== undefined) return body;
        data.enforce_nonce = true;
        return withPayload(body, data);
    }

    // A sent message showed twice when Discord already held the real copy
    // (loaded with the chat's history, as when a reply accepts a message
    // request) beside its "sending" placeholder: the store swaps the
    // placeholder for the real message without checking, leaving two rows
    // with one id. Dropping the placeholder first lets the real copy update
    // in place. This runs before Discord's stores see the message.
    window.Lowcord.waitFor(window.Lowcord.filters.byProps("dispatch", "subscribe", "addInterceptor"), dispatcher => {
        window.Lowcord.waitFor(window.Lowcord.filters.byProps("getOrCreate", "commit", "clearCache", "hasPresent"), ChannelMessages => {
            dispatcher.addInterceptor(action => {
                if (action?.type !== "MESSAGE_CREATE" || action.isPushNotification) return false;
                const { channelId, message } = action;
                const nonce = message?.nonce;
                if (!channelId || nonce == null || !message.id || message.id === nonce) return false;
                try {
                    const messages = ChannelMessages.getOrCreate(channelId);
                    if (!messages?.has?.(nonce, true) || !messages.has(message.id, true)) return false;
                    ChannelMessages.commit(messages.remove(nonce));
                    // Discord skips its own update when it already has the
                    // message, so the chat is told the placeholder is gone.
                    setTimeout(() => window.Lowcord.store("MessageStore")?.emitChange?.());
                } catch (error) { console.warn("[lowcord] duplicate message guard:", error); }
                return false;
            });
        });
    });

    // ----- Request hooks -----------------------------------------------------
    const xhr = XMLHttpRequest.prototype;
    const open = xhr.open, send = xhr.send, abort = xhr.abort;
    xhr.open = function (method, url) {
        this.__lowcord = { method: String(method).toUpperCase(), url: String(url), async: arguments[2] !== false };
        return open.apply(this, arguments);
    };
    xhr.abort = function () {
        const meta = this.__lowcord;
        const deferred = meta?.pending && !meta.sent && this.readyState === 1;
        if (meta) meta.cancelled = true;
        const result = abort.apply(this, arguments);
        // Native send has not begun during a provider lookup; still complete
        // the caller's cancellation lifecycle rather than leaving it waiting.
        if (deferred) {
            this.dispatchEvent(new ProgressEvent("abort"));
            this.dispatchEvent(new ProgressEvent("loadend"));
        }
        return result;
    };
    xhr.send = function (body) {
        const meta = this.__lowcord;
        if (meta) {
            if (meta.pending) throw new DOMException("Request already sent", "InvalidStateError");
            const target = route(meta.url);
            const verdict = decide(meta.method, target);
            if (verdict) { answer(this, verdict); return; }
            const responding = meta.async && this.readyState === 1 ? responderFor(meta.method, target) : null;
            if (responding) {
                meta.pending = true;
                void Promise.resolve(responding).catch(() => null).then(result => {
                    if (meta.cancelled || this.__lowcord !== meta || this.readyState !== 1) return;
                    if (result == null) { meta.sent = true; send.call(this, body); return; }
                    answerJSON(this, result);
                });
                return;
            }
            if (body != null && (meta.method === "POST" || meta.method === "PATCH")) {
                const replacement = rewrite(meta.method, target, body);
                if (replacement !== undefined) body = replacement;
                body = withEnforcedNonce(meta.method, target, body);
                if (meta.async && enabled("socialEmbeds") && window.__LOWCORD_NATIVE__?.resolveSocialLink
                    && messageRequest(meta.method, target) && hasSocialLinks(body)) {
                    if (this.readyState !== 1) return send.call(this, body);
                    meta.pending = true;
                    void checkMessageBody(body).catch(() => body).then(next => {
                        if (meta.cancelled || this.__lowcord !== meta || this.readyState !== 1) return;
                        try { meta.sent = true; send.call(this, next); }
                        catch { this.dispatchEvent(new ProgressEvent("error")); this.dispatchEvent(new ProgressEvent("loadend")); }
                    });
                    return;
                }
            }
        }
        return send.call(this, body);
    };
    function answer(request, verdict) {
        const ok = verdict === "ok";
        const values = { readyState: 4, status: ok ? 204 : 0, statusText: ok ? "No Content" : "",
            responseText: "", response: request.responseType === "json" ? null : "", responseURL: request.__lowcord.url };
        for (const [key, value] of Object.entries(values)) Object.defineProperty(request, key, { configurable: true, get: () => value });
        request.getAllResponseHeaders = () => "";
        request.getResponseHeader = () => null;
        setTimeout(() => {
            for (const type of ["readystatechange", ok ? "load" : "error", "loadend"]) request.dispatchEvent(new ProgressEvent(type));
        });
    }
    function answerJSON(request, result) {
        const text = JSON.stringify(result);
        const response = request.responseType === "json" ? result : text;
        const values = { readyState: 4, status: 200, statusText: "OK", responseText: text, response, responseURL: request.__lowcord.url };
        for (const [key, value] of Object.entries(values)) Object.defineProperty(request, key, { configurable: true, get: () => value });
        request.getAllResponseHeaders = () => "content-type: application/json\r\n";
        request.getResponseHeader = name => /^content-type$/i.test(name) ? "application/json" : null;
        setTimeout(() => {
            for (const type of ["readystatechange", "load", "loadend"]) request.dispatchEvent(new ProgressEvent(type));
        });
    }
    const nativeFetch = window.fetch;
    window.fetch = async function (input, init) {
        const url = input instanceof Request ? input.url : String(input);
        const method = String(init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
        const target = route(url);
        const verdict = decide(method, target);
        if (verdict === "ok") return Promise.resolve(new Response(null, { status: 204 }));
        if (verdict === "fail") return Promise.reject(new TypeError("Failed to fetch"));
        const responding = responderFor(method, target);
        if (responding) {
            const result = await Promise.resolve(responding).catch(() => null);
            if (result != null) return new Response(JSON.stringify(result), { status: 200, headers: { "content-type": "application/json" } });
        }
        let body = init?.body;
        const isMsg = messageRequest(method, target);
        const requestBody = body === undefined && input instanceof Request && isMsg;
        if (requestBody) {
            try { body = await input.clone().text(); } catch { return nativeFetch.call(this, input, init); }
        }
        if (body !== undefined) {
            body = withEnforcedNonce(method, target, rewrite(method, target, body) ?? body);
            if (isMsg) body = await checkMessageBody(body);
            if (requestBody) input = new Request(input, { body });
            else init = { ...init, body };
        }
        return nativeFetch.call(this, input, init);
    };
    const beacon = navigator.sendBeacon?.bind(navigator);
    if (beacon) navigator.sendBeacon = (url, data) => decide("POST", String(url)) ? true : beacon(url, data);
    const NativeWebSocket = window.WebSocket;
    window.WebSocket = new Proxy(NativeWebSocket, {
        construct(target, args) {
            const url = route(String(args[0]))?.url;
            if (enabled("noTracking") && url?.hostname === "127.0.0.1" && rpcPorts(url.port)) {
                // Discord treats a constructor error as "desktop app not running".
                throw new DOMException("Blocked by OrbitCord", "SecurityError");
            }
            return Reflect.construct(target, args);
        }
    });

    // ----- Voice messages ----------------------------------------------------
    const ui = (tag, props = {}, ...children) => {
        const node = document.createElement(tag);
        for (const [key, value] of Object.entries(props)) {
            if (key.startsWith("on")) node.addEventListener(key.slice(2).toLowerCase(), value);
            else if (key === "className" || key === "textContent" || key === "disabled" || key === "hidden") node[key] = value;
            else node.setAttribute(key, value);
        }
        node.append(...children.filter(child => child != null));
        return node;
    };
    const svg = path => {
        const node = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        node.setAttribute("viewBox", "0 0 24 24"); node.setAttribute("width", "20"); node.setAttribute("height", "20");
        node.setAttribute("aria-hidden", "true");
        node.innerHTML = `<path fill="currentColor" fill-rule="evenodd" d="${path}"/>`;
        return node;
    };
    const micPath = "M12 2a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Zm7 9a1 1 0 1 0-2 0 5 5 0 0 1-10 0 1 1 0 1 0-2 0 7 7 0 0 0 6 6.92V20H8a1 1 0 1 0 0 2h8a1 1 0 1 0 0-2h-3v-2.08A7 7 0 0 0 19 11Z";
    const waveformPath = "M3 9a1.5 1.5 0 0 1 1.5 1.5v3a1.5 1.5 0 0 1-3 0v-3A1.5 1.5 0 0 1 3 9Zm4.5-4A1.5 1.5 0 0 1 9 6.5v11a1.5 1.5 0 0 1-3 0v-11A1.5 1.5 0 0 1 7.5 5ZM12 2a1.5 1.5 0 0 1 1.5 1.5v17a1.5 1.5 0 0 1-3 0v-17A1.5 1.5 0 0 1 12 2Zm4.5 4A1.5 1.5 0 0 1 18 7.5v9a1.5 1.5 0 0 1-3 0v-9A1.5 1.5 0 0 1 16.5 6ZM21 9a1.5 1.5 0 0 1 1.5 1.5v3a1.5 1.5 0 0 1-3 0v-3A1.5 1.5 0 0 1 21 9Z";

    // A shared right edge for every transient composer surface. Keep layout
    // observers alive only while a surface is open, never poll Discord at idle.
    let composerPopups, popupComposer, popupResize, stopPopupDom;
    function positionComposerPopups() {
        const rect = popupComposer?.getBoundingClientRect();
        const visible = rect?.width && rect.height && rect.bottom > 0 && rect.top < innerHeight;
        const right = visible ? Math.min(innerWidth - 8, rect.right) : innerWidth - 16;
        const left = visible ? Math.max(8, rect.left) : 16;
        composerPopups.style.right = `${innerWidth - right}px`;
        const below = visible && rect.top < 96;
        composerPopups.style.top = below ? `${rect.bottom + 12}px` : "auto";
        composerPopups.style.bottom = below ? "auto" : `${visible ? innerHeight - rect.top + 12 : 96}px`;
        composerPopups.style.maxWidth = `${Math.max(0, right - left)}px`;
        composerPopups.style.maxHeight = `${Math.max(0, (below ? innerHeight - rect.bottom - 12 : visible ? rect.top - 12 : innerHeight - 96) - 8)}px`;
    }
    function locatePopupComposer() {
        const focused = document.activeElement?.closest('[class*="channelTextArea_"]');
        const next = focused ?? [...document.querySelectorAll('[class*="channelTextArea_"]')]
            .reverse().find(node => node.getClientRects().length && node.getBoundingClientRect().height);
        if (next === popupComposer && popupComposer?.isConnected) return;
        popupResize.disconnect();
        popupComposer = next;
        if (next) popupResize.observe(next);
        // Parent resizing also catches sidebars opening without a window resize.
        if (next?.parentElement) popupResize.observe(next.parentElement);
        positionComposerPopups();
    }
    function mountComposerPopup(node) {
        if (!composerPopups) {
            composerPopups = ui("div", { className: "lowcord-composer-popups" });
            document.body.append(composerPopups);
            popupResize = new ResizeObserver(positionComposerPopups);
            stopPopupDom = window.Lowcord.onDomChange(records => {
                if (!popupComposer?.isConnected || window.Lowcord.domChanged(records, '[class*="channelTextArea_"]')) locatePopupComposer();
            });
            window.addEventListener("resize", positionComposerPopups);
            window.addEventListener("scroll", positionComposerPopups, true);
            window.addEventListener("focusin", locatePopupComposer);
            const children = new MutationObserver(() => {
                if (composerPopups.childElementCount) return;
                children.disconnect(); popupResize.disconnect(); stopPopupDom();
                window.removeEventListener("resize", positionComposerPopups);
                window.removeEventListener("scroll", positionComposerPopups, true);
                window.removeEventListener("focusin", locatePopupComposer);
                composerPopups.remove(); composerPopups = popupComposer = undefined;
            });
            children.observe(composerPopups, { childList: true });
        }
        composerPopups.append(node);
        locatePopupComposer();
        return node;
    }

    // ----- Toasts -------------------------------------------------------------
    // A headline and, quieter below it, what happens next. A message written
    // as one string splits at its first sentence, or at ", so ...".
    function splitMessage(message) {
        const so = /^(.+?),\s+so\s+(.+?)\.?$/s.exec(message);
        if (so) return [so[1], `${so[2][0].toUpperCase()}${so[2].slice(1)}.`];
        const sentence = /^(.+?[.!?])\s+(\S.*)$/s.exec(message);
        return sentence ? [sentence[1].replace(/\.$/, ""), sentence[2]] : [message, ""];
    }
    const svgNs = "http://www.w3.org/2000/svg";
    const toastIcons = {
        progress: [["circle", { cx: 12, cy: 12, r: 9, class: "lowcord-toast-track" }], ["path", { d: "M21 12a9 9 0 0 0-9-9", class: "lowcord-toast-arc" }]],
        success: [["path", { d: "M5.5 12.5 10 17l8.5-9.5", class: "lowcord-toast-check" }]],
        failure: [["path", { d: "M12 7v6.2M12 17.2v.1" }]],
        capture: [["path", { d: "M4 9V5a1 1 0 0 1 1-1h4M15 4h4a1 1 0 0 1 1 1v4M20 15v4a1 1 0 0 1-1 1h-4M9 20H5a1 1 0 0 1-1-1v-4" }]],
    };
    function toastIcon(tone) {
        const svg = document.createElementNS(svgNs, "svg");
        svg.setAttribute("viewBox", "0 0 24 24");
        svg.setAttribute("class", `lowcord-toast-icon lowcord-toast-icon-${tone}`);
        for (const [tag, attributes] of toastIcons[tone]) {
            const part = document.createElementNS(svgNs, tag);
            for (const [name, value] of Object.entries(attributes)) part.setAttribute(name, value);
            svg.append(part);
        }
        return svg;
    }
    const toastBadge = tone => ui("span", { className: "lowcord-toast-badge", "aria-hidden": "true" }, toastIcon(tone));
    function buildToast(tone, title, detail, action) {
        const copy = ui("span", { className: "lowcord-toast-copy" }, ui("span", { className: "lowcord-toast-title" }, title));
        if (detail) copy.append(ui("span", { className: "lowcord-toast-detail" }, detail));
        const button = action && ui("button", { type: "button", className: "lowcord-toast-action",
            onClick: () => { dismissToast(toast); action.onClick(); } }, action.label);
        const toast = ui("div", { className: `lowcord-toast lowcord-toast-${tone}`, role: "status" },
            toastBadge(tone), copy, button);
        return toast;
    }
    // One toast at a time. A toast that replaces another settles into its
    // place instead of arriving again.
    function showToast(toast) {
        const previous = document.querySelectorAll(".lowcord-toast");
        previous.forEach(old => old.remove());
        if (previous.length) toast.classList.add("lowcord-toast-swap");
        mountComposerPopup(toast);
    }
    function dismissToast(toast) {
        if (!toast?.isConnected) return;
        if (matchMedia("(prefers-reduced-motion: reduce)").matches) { toast.remove(); return; }
        toast.classList.add("lowcord-toast-out");
        // Only the exit counts: the entrance and the check-mark draw end too.
        toast.addEventListener("animationend", event => { if (event.target === toast && event.animationName === "lowcord-toast-out") toast.remove(); });
        setTimeout(() => toast.remove(), 400);
    }
    function toast(message, failure = false, action = null, duration = null) {
        // A message ending in an ellipsis is work still going on.
        const tone = failure ? "failure" : /…$/.test(message) ? "progress" : "success";
        const [title, detail] = splitMessage(message);
        const toast = buildToast(tone, title, detail, action);
        showToast(toast);
        // Leave time to reach an action button.
        setTimeout(() => dismissToast(toast), duration ?? (action ? 8000 : 4000));
        return toast;
    }
    // A status that stays, with a spinner, while work runs; a toast with the
    // outcome replaces it. Bounded, so a stuck download can't leave it up.
    function progress(title, detail = "") {
        const toast = buildToast("progress", title, detail);
        let ended = false;
        const timer = setTimeout(() => { ended = true; dismissToast(toast); }, 120_000);
        showToast(toast);
        return {
            update(nextTitle, nextDetail = "") {
                if (ended) return;
                toast.querySelector(".lowcord-toast-title").textContent = nextTitle;
                let line = toast.querySelector(".lowcord-toast-detail");
                if (nextDetail && !line) toast.querySelector(".lowcord-toast-copy").append(line = ui("span", { className: "lowcord-toast-detail" }));
                if (line) { line.textContent = nextDetail; line.hidden = !nextDetail; }
                // Come back only if no other toast took the place, such as
                // another download's.
                if (!toast.isConnected && !document.querySelector(".lowcord-toast:not(.lowcord-toast-out)")) showToast(toast);
            },
            end() { ended = true; clearTimeout(timer); dismissToast(toast); },
        };
    }

    async function measure(blob) {
        const context = new AudioContext();
        try {
            const audio = await context.decodeAudioData(await blob.arrayBuffer());
            const samples = audio.getChannelData(0);
            // Root mean square of up to 256 bins, eased so quiet recordings still show.
            const bins = new Uint8Array(Math.max(Math.min(32, samples.length), Math.min(256, Math.floor(audio.duration * 10))));
            const size = Math.floor(samples.length / bins.length) || 1;
            for (let bin = 0; bin < bins.length; bin++) {
                let squares = 0;
                for (let i = 0; i < size; i++) squares += (samples[bin * size + i] ?? 0) ** 2;
                bins[bin] = ~~(Math.sqrt(squares / size) * 0xff);
            }
            const max = Math.max(1, ...bins);
            const ratio = 1 + (0xff / max - 1) * Math.min(1, 100 * (max / 0xff) ** 3);
            for (let i = 0; i < bins.length; i++) bins[i] = Math.min(0xff, ~~(bins[i] * ratio));
            return { waveform: btoa(String.fromCharCode(...bins)), duration: audio.duration };
        } finally { context.close(); }
    }

    function sendVoice(blob, meta) {
        const { CloudUpload, RestAPI, Dispatcher } = window.Lowcord;
        const channelId = window.Lowcord.store("SelectedChannelStore")?.getChannelId();
        if (!CloudUpload || !RestAPI || !channelId) { toast("Couldn't send the voice message. Try again.", true); return; }
        const reply = window.Lowcord.store("PendingReplyStore")?.getPendingReply(channelId);
        if (reply) Dispatcher?.dispatch({ type: "DELETE_PENDING_REPLY", channelId });
        const upload = new CloudUpload({ file: new File([blob], "voice-message.ogg", { type: "audio/ogg; codecs=opus" }),
            isThumbnail: false, platform: 1 }, channelId);
        upload.on("complete", () => {
            RestAPI.post({
                url: `/channels/${channelId}/messages`,
                body: {
                    flags: 1 << 13, channel_id: channelId, content: "", type: 0, sticker_ids: [],
                    nonce: String((BigInt(Date.now()) - 1420070400000n) << 22n),
                    attachments: [{ id: "0", filename: upload.filename, uploaded_filename: upload.uploadedFilename,
                        waveform: meta.waveform, duration_secs: meta.duration }],
                    message_reference: reply ? { guild_id: reply.channel?.guild_id ?? undefined, channel_id: reply.message.channel_id,
                        message_id: reply.message.id } : undefined,
                },
            }).catch(() => toast("Couldn't send the voice message. Try again.", true));
        });
        upload.on("error", () => toast("Couldn't upload the voice message. Try again.", true));
        upload.upload();
    }

    // Analyse the same stream being recorded, without routing it to speakers.
    // History stays bounded; canvas redraws at most 30 times a second.
    function liveWaveform(stream, canvas, hint) {
        let context, source, analyser, frame, stopped = false;
        const stop = () => {
            if (stopped) return;
            stopped = true;
            cancelAnimationFrame(frame);
            source?.disconnect();
            analyser?.disconnect();
            if (context && context.state !== "closed") context.close().catch(() => {});
        };
        const unavailable = () => {
            stop();
            hint.textContent = "Live waveform unavailable. Recording continues.";
        };
        try {
            context = new AudioContext();
            source = context.createMediaStreamSource(stream);
            analyser = context.createAnalyser();
            analyser.fftSize = 1024;
            source.connect(analyser);
            const paint = canvas.getContext("2d");
            if (!paint) throw new Error("Canvas unavailable");
            const samples = new Float32Array(analyser.fftSize);
            const history = new Float32Array(80);
            const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
            const color = getComputedStyle(canvas).color;
            let lastDraw = 0, lastSample = 0, lastSound = -Infinity, signal = "", level = 0;
            const draw = now => {
                if (stopped) return;
                frame = requestAnimationFrame(draw);
                if (now - lastDraw < (reducedMotion.matches ? 100 : 33)) return;
                lastDraw = now;
                if (context.state !== "running") return;
                analyser.getFloatTimeDomainData(samples);
                let squares = 0;
                for (const sample of samples) squares += sample * sample;
                const rms = Math.sqrt(squares / samples.length);
                level = Math.min(1, Math.sqrt(rms) * 2.5);
                if (rms > 0.008) lastSound = now;
                const nextSignal = now - lastSound < 800 ? "sound" : "quiet";
                if (nextSignal !== signal) {
                    signal = nextSignal;
                    hint.dataset.signal = signal;
                    hint.textContent = signal === "sound" ? "Microphone is picking up sound" : "Listening for sound…";
                }
                if (now - lastSample >= 80) {
                    history.copyWithin(0, 1);
                    history[history.length - 1] = level;
                    lastSample = now;
                }
                // A fixed logical canvas avoids reading layout on each frame.
                const width = 420, height = 64;
                const ratio = Math.min(devicePixelRatio || 1, 2);
                const pixelWidth = Math.round(width * ratio), pixelHeight = Math.round(height * ratio);
                if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
                    canvas.width = pixelWidth;
                    canvas.height = pixelHeight;
                }
                paint.setTransform(ratio, 0, 0, ratio, 0, 0);
                paint.clearRect(0, 0, width, height);
                paint.strokeStyle = color;
                paint.lineWidth = 3;
                paint.lineCap = "round";
                if (reducedMotion.matches) {
                    // Keep real level feedback, without horizontal motion.
                    paint.globalAlpha = 0.2;
                    paint.beginPath(); paint.moveTo(8, height / 2); paint.lineTo(width - 8, height / 2); paint.stroke();
                    paint.globalAlpha = 1;
                    paint.beginPath(); paint.moveTo(8, height / 2); paint.lineTo(8 + (width - 16) * level, height / 2); paint.stroke();
                    return;
                }
                const step = width / (history.length - 1);
                const offset = Math.min(1, (now - lastSample) / 80) * step;
                for (let i = 0; i < history.length; i++) {
                    const x = i * step - offset;
                    const amplitude = Math.max(1, history[i] * (height - 12) / 2);
                    paint.globalAlpha = 0.25 + 0.75 * i / (history.length - 1);
                    paint.beginPath(); paint.moveTo(x, height / 2 - amplitude); paint.lineTo(x, height / 2 + amplitude); paint.stroke();
                }
            };
            context.resume().catch(unavailable);
            frame = requestAnimationFrame(draw);
        } catch { unavailable(); }
        return stop;
    }

    function openRecorder() {
        if (document.querySelector(".lowcord-voice-backdrop")) return;
        let recorder, stream, chunks = [], blob, meta, started = 0, ticker, stopWaveform, closed = false;
        const time = ui("span", { className: "lowcord-voice-time" }, "0:00");
        const record = ui("button", { type: "button", className: "lowcord-button lowcord-voice-record", onClick: toggle }, svg(micPath), "Record");
        const preview = ui("audio", { controls: "", hidden: true });
        const status = ui("p", { className: "lowcord-voice-status", role: "status" }, "Press Record to start. Press Stop when you are done.");
        const canvas = ui("canvas", { className: "lowcord-voice-waveform", width: "420", height: "64", "aria-hidden": "true" });
        const hint = ui("p", { className: "lowcord-voice-signal", role: "status" }, "Listening for sound…");
        const visualization = ui("div", { className: "lowcord-voice-visualization", hidden: true }, canvas, hint);
        const sendButton = ui("button", { type: "button", className: "lowcord-button lowcord-button-primary", disabled: true, onClick: submit }, "Send");
        const cancel = ui("button", { type: "button", className: "lowcord-button", onClick: close }, "Cancel");
        const dialog = ui("div", { className: "lowcord-voice", role: "dialog", "aria-modal": "true", "aria-label": "Record a voice message" },
            ui("h2", {}, "Voice message"), status, visualization, ui("div", { className: "lowcord-voice-controls" }, record, time), preview,
            ui("div", { className: "lowcord-dialog-actions" }, cancel, sendButton));
        const backdrop = ui("div", { className: "lowcord-voice-backdrop", onMousedown: event => { if (event.target === backdrop) close(); } }, dialog);
        const onKey = event => { if (event.key === "Escape") { event.stopPropagation(); close(); } };
        window.addEventListener("keydown", onKey, true);
        document.body.append(backdrop);
        record.focus();

        async function toggle() {
            if (recorder?.state === "recording") {
                record.disabled = true;
                stopWaveform?.();
                recorder.stop();
                return;
            }
            record.disabled = true;
            try {
                const deviceId = window.Lowcord.store("MediaEngineStore")?.getInputDeviceId?.();
                stream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: deviceId && deviceId !== "default" ? deviceId : undefined,
                    echoCancellation: true, noiseSuppression: true } });
                if (closed) { stream.getTracks().forEach(track => track.stop()); return; }
            } catch {
                status.textContent = "OrbitCord couldn't use the microphone. Allow microphone access for OrbitCord, then try again.";
                record.disabled = false;
                return;
            }
            try {
                const type = ["audio/ogg;codecs=opus", "audio/webm;codecs=opus"].find(candidate => MediaRecorder.isTypeSupported(candidate));
                recorder = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
                chunks = [];
                recorder.addEventListener("dataavailable", event => chunks.push(event.data));
                recorder.addEventListener("stop", finish);
                recorder.start();
            } catch {
                stream.getTracks().forEach(track => track.stop());
                status.textContent = "That recording couldn't start. Try again.";
                record.disabled = false;
                return;
            }
            if (preview.src) URL.revokeObjectURL(preview.src);
            preview.removeAttribute("src");
            preview.hidden = true;
            blob = meta = undefined;
            time.textContent = "0:00";
            started = Date.now();
            ticker = setInterval(() => {
                const seconds = Math.floor((Date.now() - started) / 1000);
                time.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
            }, 250);
            record.lastChild.textContent = "Stop";
            record.classList.add("lowcord-recording");
            record.disabled = false;
            status.textContent = "Recording…";
            sendButton.disabled = true;
            hint.textContent = "Listening for sound…";
            delete hint.dataset.signal;
            visualization.hidden = false;
            stopWaveform = liveWaveform(stream, canvas, hint);
        }
        async function finish() {
            clearInterval(ticker);
            stopWaveform?.();
            visualization.hidden = true;
            stream?.getTracks().forEach(track => track.stop());
            if (closed) return;
            record.disabled = true;
            record.lastChild.textContent = "Record again";
            record.classList.remove("lowcord-recording");
            status.textContent = "Preparing recording…";
            blob = new Blob(chunks, { type: "audio/ogg; codecs=opus" });
            preview.src = URL.createObjectURL(blob);
            preview.hidden = false;
            try {
                meta = await measure(blob);
                if (closed) return;
                status.textContent = "Listen back, then send it.";
                sendButton.disabled = false;
            } catch {
                if (closed) return;
                status.textContent = "That recording couldn't be read. Record again.";
            }
            record.disabled = false;
        }
        function submit() {
            if (!blob || !meta) return;
            sendVoice(blob, meta);
            toast("Sending voice message…");
            close();
        }
        function close() {
            closed = true;
            if (recorder?.state === "recording") { recorder.removeEventListener("stop", finish); recorder.stop(); }
            clearInterval(ticker);
            stopWaveform?.();
            stream?.getTracks().forEach(track => track.stop());
            if (preview.src) URL.revokeObjectURL(preview.src);
            window.removeEventListener("keydown", onKey, true);
            backdrop.remove();
        }
    }

    // ----- Message bar actions -------------------------------------------------
    // Lowcord's message bar actions share one button at the start of Discord's
    // buttons. With one action on, the button is that action; with more, a
    // chevron opens a small menu of them. Discord mutates the page constantly,
    // so a full scan runs only when a known bar went away, the actions changed,
    // or half a second has passed.
    const composerActions = [];
    const chevronPath = "M5.3 14.7a1 1 0 0 0 1.4 0L12 9.42l5.3 5.3a1 1 0 0 0 1.4-1.42l-6-6a1 1 0 0 0-1.4 0l-6 6a1 1 0 0 0 0 1.42Z";
    function addComposerAction(action) {
        composerActions.push(action);
        composerActions.sort((a, b) => a.order - b.order);
        placeActions(new Event(changeEvent));
    }
    let actionBars = [], actionsScanned = 0, placedActions = "", actionsMenu;
    function hasNewComposerBar(records) {
        for (let i = 0; i < records.length; i++) {
            const record = records[i];
            if (record.type === "childList") {
                const added = record.addedNodes;
                for (let j = 0; j < added.length; j++) {
                    const node = added[j];
                    if (node.nodeType !== 1) continue;
                    const cls = typeof node.className === "string" ? node.className : "";
                    if (cls.includes("channelTextArea_")) return true;
                    if (cls.includes("buttons_") && record.target instanceof Element && record.target.closest('[class*="channelTextArea_"]')) return true;
                    if (node.childElementCount > 0 && node.querySelector('[class*="channelTextArea_"]')) return true;
                }
            } else if (record.type === "attributes" && record.attributeName === "class") {
                const cls = typeof record.target?.className === "string" ? record.target.className : "";
                if (cls.includes("channelTextArea_") || cls.includes("buttons_")) return true;
            }
        }
        return false;
    }
    function placeActions(event) {
        if (!document.body) return;
        const isRecords = Array.isArray(event);
        const actions = composerActions.filter(action => enabled(action.id));
        const key = actions.map(action => action.id).join();
        const settled = key === placedActions && actionBars.length > 0
            && actionBars.every(bar => bar.isConnected && (!actions.length
                || bar.firstElementChild?.classList.contains("lowcord-actions-button")
                || bar.querySelector(":scope > .lowcord-actions-button")));
        if (isRecords) {
            if (settled) {
                if (!hasNewComposerBar(event)) return;
            } else if (!window.Lowcord.domChanged(event, '[class*="channelTextArea_"]')) {
                return;
            }
        }
        actionsScanned = performance.now();
        if (key !== placedActions) {
            closeActions(true);
            for (const button of document.querySelectorAll(".lowcord-actions-button")) button.remove();
            placedActions = key;
        }
        actionBars = [...document.querySelectorAll('[class*="channelTextArea_"] [class*="buttons_"]')];
        for (const bar of actionBars) {
            if (!actions.length || bar.firstElementChild?.classList.contains("lowcord-actions-button") || bar.querySelector(":scope > .lowcord-actions-button")) continue;
            const [only] = actions;
            const button = actions.length === 1
                ? ui("button", { type: "button", className: "lowcord-actions-button", "aria-label": only.label, title: only.label,
                    onClick: () => only.run() }, svg(only.path))
                : ui("button", { type: "button", className: "lowcord-actions-button", "aria-label": "Extensions", title: "Extensions",
                    "aria-haspopup": "menu", "aria-expanded": "false", onClick: () => toggleActions(button) }, svg(chevronPath));
            bar.prepend(button);
        }
    }
    function closeActions(instant = false) {
        if (!actionsMenu) return;
        const { node, button, listeners } = actionsMenu;
        actionsMenu = undefined;
        for (const [type, fn, capture] of listeners) window.removeEventListener(type, fn, capture);
        button.setAttribute("aria-expanded", "false");
        if (instant || matchMedia("(prefers-reduced-motion: reduce)").matches) { node.remove(); return; }
        node.setAttribute("data-closing", "");
        node.addEventListener("animationend", event => { if (event.target === node) node.remove(); });
        setTimeout(() => node.remove(), 250);
    }
    function toggleActions(button) {
        if (actionsMenu?.button === button) { closeActions(); return; }
        closeActions(true);
        const actions = composerActions.filter(action => enabled(action.id));
        const items = actions.map((action, index) => ui("button", { type: "button", role: "menuitem",
            className: `lowcord-actions-item${action.danger ? " lowcord-actions-danger" : ""}`, style: `--lowcord-index:${index}`,
            // The action takes over at once, so the menu doesn't linger in it.
            onClick: () => { closeActions(true); action.run(); } }, svg(action.path), ui("span", {}, action.label)));
        const node = ui("div", { className: "lowcord-actions", role: "menu", "aria-label": "Extensions" }, ...items);
        document.body.append(node);
        // Centred on its chevron, but clear of the whole message bar around it,
        // at the same 12px as the status cards.
        const box = button.getBoundingClientRect(), width = node.offsetWidth;
        const bar = (button.closest('[class*="channelTextArea_"]') ?? button).getBoundingClientRect();
        const left = Math.max(8, Math.min(box.left + box.width / 2 - width / 2, innerWidth - width - 8));
        const above = bar.top - 12 - 8, belowSpace = innerHeight - bar.bottom - 12 - 8;
        const below = node.offsetHeight > above && belowSpace > above;
        node.style.maxHeight = `${Math.max(0, below ? belowSpace : above)}px`;
        node.style.left = `${left}px`;
        if (below) node.style.top = `${bar.bottom + 12}px`; else node.style.bottom = `${innerHeight - bar.top + 12}px`;
        node.toggleAttribute("data-below", below);
        node.style.setProperty("--lowcord-origin", `${box.left + box.width / 2 - left}px`);
        button.setAttribute("aria-expanded", "true");
        const outside = event => { if (!node.contains(event.target) && !button.contains(event.target)) closeActions(); };
        const key = event => {
            const index = items.indexOf(document.activeElement);
            if (event.key === "Escape") { event.preventDefault(); event.stopImmediatePropagation(); closeActions(); button.focus(); }
            else if (event.key === "Tab") closeActions();
            else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) && index !== -1) {
                event.preventDefault();
                const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
                    : (index + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
                items[next].focus();
            }
        };
        const away = () => closeActions(true);
        actionsMenu = { node, button, listeners: [["pointerdown", outside, true], ["keydown", key, true], ["resize", away, false], ["blur", away, false]] };
        for (const [type, fn, capture] of actionsMenu.listeners) window.addEventListener(type, fn, capture);
        items[0]?.focus({ preventScroll: true });
    }
    window.Lowcord.onDomChange(placeActions);
    window.addEventListener(changeEvent, placeActions);
    addComposerAction({ id: "voiceMessages", order: 0, label: "Voice message", path: waveformPath, run: openRecorder });

    // Allow playback only for official music embeds. Save the original allow
    // attribute so disabling the plugin restores Discord's own frame policy.
    const musicAllows = new WeakMap();
    const liveFrames = document.getElementsByTagName("iframe");
    function fixMusicFrames(records) {
        if (!liveFrames.length) return;
        if (!window.Lowcord.domChanged(records, 'iframe[src]')) return;
        for (let i = 0; i < liveFrames.length; i++) {
            const frame = liveFrames[i];
            if (!frame.hasAttribute('src')) continue;
            let url;
            try { url = new URL(frame.src); } catch { continue; }
            if (url.protocol !== 'https:' || !(url.hostname === 'embed.music.apple.com'
                || (url.hostname === 'open.spotify.com' && /^\/(?:intl-[\w-]+\/)?embed\//.test(url.pathname)))) continue;
            if (enabled("musicEmbeds")) {
                if (!musicAllows.has(frame)) musicAllows.set(frame, frame.getAttribute('allow'));
                const allow = frame.getAttribute('allow') ?? '';
                const extra = ['autoplay', 'encrypted-media'].filter(feature => !allow.split(';').some(item => item.trim().split(/\s+/)[0] === feature));
                if (extra.length) frame.setAttribute('allow', [allow, ...extra].filter(Boolean).join('; '));
            } else if (musicAllows.has(frame)) {
                const original = musicAllows.get(frame);
                if (original === null) frame.removeAttribute('allow'); else frame.setAttribute('allow', original);
                musicAllows.delete(frame);
            }
        }
    }
    window.Lowcord.onDomChange(fixMusicFrames);
    window.addEventListener(changeEvent, fixMusicFrames);
    window.Lowcord.extensions = { catalog, enabled, set, setOption, changeEvent,
        get state() { const { compressVideosWithNitro, ...shown } = state; return { ...shown, compressVideos: enabled("compressVideos") }; }, get options() { return { ...options }; },
        cleanContent, socialContent, anonymous, openRecorder, toast, toastBadge, progress, ui, mountComposerPopup, addComposerAction, addResponder,
        get composerActions() { return [...composerActions]; } };
    window.Lowcord.waitForStore("UserStore", store => {
        let compressing = false;
        const update = () => {
            const next = enabled("compressVideos");
            if (next === compressing) return;
            compressing = next;
            window.dispatchEvent(new Event(changeEvent));
        };
        store.addChangeListener?.(update);
        update();
    });
})();
