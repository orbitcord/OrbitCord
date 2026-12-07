// Copy all images from a multi-image message and paste them as real attachments
// in any chat (not a Discord Forward). Stores only lightweight URLs on copy,
// then fetches in parallel via Electron's net.fetch on paste.
(() => {
    const ID = 'copyAllImages';
    const MENU_ITEM_ID = 'message-lowcord-copy-all-images';
    const MAX_IMAGES = 10;
    const CONCURRENCY = 6;
    const composerSelector = '[class*="channelTextArea_"]';
    const editorSelector = `${composerSelector} [contenteditable="true"][role="textbox"], ${composerSelector} textarea`;
    const skipImages = '.emoji, [class*="emoji"], [class*="avatar"], [class*="sticker"], [class*="reaction"] img, [class*="repliedTextPreview"] img, [class*="roleIcon"]';
    const imageExtension = /\.(?:png|apng|jpe?g|webp|gif|avif|bmp|ico|tiff?|heic|heif)$/i;
    const nonImageExtension = /\.(?:mp4|m4v|mov|webm|mkv|avi|mp3|wav|ogg|flac|m4a|pdf|zip|rar|7z|tar|gz|txt|json|csv|docx?|xlsx?|pptx?)$/i;
    // Stacked-photos icon matching Discord's 24x24 menu icon grid.
    const iconPath = 'M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6Zm2 0v9h12V6H6Zm2.5 7 2.2-2.8a.75.75 0 0 1 1.18 0l1.42 1.8 1.2-1.4a.75.75 0 0 1 1.16.02L17 13H8.5ZM10 8.5a1 1 0 1 1-2 0 1 1 0 0 1 2 0ZM2 9.5a.75.75 0 0 1 .75.75V18a1.25 1.25 0 0 0 1.25 1.25h11.75a.75.75 0 0 1 0 1.5H4A2.75 2.75 0 0 1 1.25 18v-7.75A.75.75 0 0 1 2 9.5Z';

    const extensions = () => window.Lowcord.extensions;
    const enabled = () => Boolean(extensions()?.enabled(ID));
    const channelId = () => window.Lowcord.store('SelectedChannelStore')?.getChannelId?.();

    let copied = null;
    let active = null;
    let menuRequest = 0;

    const baseKey = url => {
        try { const parsed = new URL(url); return `${parsed.origin}${parsed.pathname}`; }
        catch { return url.split('?')[0]; }
    };
    const isHttpUrl = value => {
        if (typeof value !== 'string' || value.length > 16384) return false;
        try { const parsed = new URL(value); return parsed.protocol === 'https:' || parsed.protocol === 'http:'; }
        catch { return false; }
    };
    const isImageAttachment = attachment => {
        if (!attachment || !isHttpUrl(attachment.url)) return false;
        if (/^image\//i.test(attachment.content_type || '')) return true;
        if (/^(?:video|audio)\//i.test(attachment.content_type || '')) return false;
        const name = attachment.filename || '';
        if (imageExtension.test(name)) return true;
        try { return imageExtension.test(new URL(attachment.url).pathname); } catch { return false; }
    };
    const isLikelyImageUrl = url => {
        if (!isHttpUrl(url)) return false;
        try {
            const path = new URL(url).pathname;
            if (nonImageExtension.test(path)) return false;
            return imageExtension.test(path) || /(?:cdn\.discordapp\.com|media\.discordapp\.net)\/attachments\//i.test(url);
        } catch { return false; }
    };

    function messageImages(row) {
        if (!(row instanceof Element)) return [];
        const items = [];
        const seen = new Set();
        const add = (url, name = '', type = '') => {
            if (items.length >= MAX_IMAGES || !isHttpUrl(url)) return;
            const key = baseKey(url);
            if (seen.has(key)) return;
            seen.add(key);
            items.push({ url, name, type });
        };

        // Primary: read full-quality attachment & embed URLs from MessageStore
        // (also handles forwarded messageSnapshots).
        const match = /^chat-messages-(\d+)-(\d+)$/.exec(row.id || '');
        if (match) {
            const message = window.Lowcord.store('MessageStore')?.getMessage?.(match[1], match[2]);
            if (message) {
                const sources = [message, ...(Array.isArray(message.messageSnapshots) ? message.messageSnapshots.map(s => s?.message).filter(Boolean) : [])];
                for (const source of sources) {
                    for (const attachment of source.attachments ?? []) {
                        if (isImageAttachment(attachment)) add(attachment.url, attachment.filename || '', attachment.content_type || '');
                    }
                    for (const embed of source.embeds ?? []) {
                        const url = embed?.image?.url || (embed?.type === 'image' ? embed?.thumbnail?.url : null);
                        if (url && isLikelyImageUrl(url)) add(url);
                    }
                }
                if (items.length) return items;
            }
        }

        // Fallback: scan message accessories DOM in order.
        const accessories = row.querySelector('[id^="message-accessories-"]');
        if (!accessories) return items;
        for (const anchor of accessories.querySelectorAll('a[class*="originalLink_"][href]')) {
            if (anchor.closest('[class*="reactions_"], [data-lowcord-social-hidden]')) continue;
            if (isLikelyImageUrl(anchor.href)) add(anchor.href);
        }
        for (const img of accessories.querySelectorAll('img[src]')) {
            if (img.matches(skipImages) || img.closest('[class*="reactions_"], [data-lowcord-social-hidden], a[class*="originalLink_"]')) continue;
            const src = img.currentSrc || img.src;
            if (isHttpUrl(src)) add(src);
        }
        return items;
    }

    async function writeClipboardText(text) {
        try {
            if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; }
        } catch {}
        try {
            const area = document.createElement('textarea');
            area.value = text;
            area.style.cssText = 'position:fixed;left:-9999px;opacity:0';
            document.body.append(area);
            area.select();
            const ok = document.execCommand('copy');
            area.remove();
            return ok;
        } catch { return false; }
    }

    async function copyImages(images) {
        if (!images.length) return;
        const text = images.map(item => item.url).join('\n');
        copied = { items: images, text, at: Date.now() };
        await writeClipboardText(text);
        extensions()?.toast(`Copied ${images.length} images. Paste in any chat to attach them.`);
    }

    function addMenuItem(menu, images) {
        if (menu.querySelector(`#${MENU_ITEM_ID}`)) return;
        const model = ['#message-copy-text', '#message-actions-copy-text', '#message-copy-link', '#message-actions-copy-link', '[role="menuitem"]:not([id*="quickreact"])']
            .map(selector => menu.querySelector(selector)).find(Boolean);
        if (!model) return;
        const item = model.cloneNode(true);
        item.id = MENU_ITEM_ID;
        item.removeAttribute('aria-disabled');
        item.className = [...item.classList].filter(name => !/^(focused|disabled)_/.test(name)).join(' ') + ' lowcord-copy-media';
        const suffix = /^item(_\w+)$/.exec([...item.classList].find(name => /^item_/.test(name)) ?? '')?.[1];
        const focusedClass = suffix ? `focused${suffix}` : 'lowcord-copy-media-focused';
        const highlight = on => {
            item.classList.toggle(focusedClass, on);
            menu.toggleAttribute('data-lowcord-media-hover', on);
        };
        const label = `Copy All Images (${images.length})`;
        const text = item.querySelector('[data-text-variant], [class*="label_"]');
        item.removeAttribute('aria-labelledby');
        item.setAttribute('aria-label', label);
        if (text) text.textContent = label; else item.textContent = label;
        const icon = item.querySelector('svg');
        if (icon) {
            icon.setAttribute('viewBox', '0 0 24 24');
            icon.innerHTML = `<path fill="currentColor" fill-rule="evenodd" clip-rule="evenodd" d="${iconPath}"/>`;
        }
        const choose = event => {
            event.preventDefault(); event.stopPropagation();
            void copyImages(images);
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
        };
        item.addEventListener('click', choose);
        item.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') choose(event); });
        item.addEventListener('pointerenter', () => highlight(true));
        item.addEventListener('pointerleave', () => highlight(false));
        item.addEventListener('focus', () => highlight(true));
        item.addEventListener('blur', () => highlight(false));
        model.before(item);
        const plain = getComputedStyle(item);
        menu.style.setProperty('--lowcord-menu-item-bg', plain.backgroundColor);
        menu.style.setProperty('--lowcord-menu-item-color', plain.color);
    }

    function offerMenu(row) {
        const request = ++menuRequest;
        document.querySelectorAll(`#${MENU_ITEM_ID}`).forEach(node => node.remove());
        if (!enabled() || !row) return;
        const images = messageImages(row);
        if (images.length < 2) return;
        let frames = 0;
        const look = () => {
            if (request !== menuRequest) return;
            const menu = document.querySelector('#message[role="menu"], #message-actions[role="menu"]');
            if (menu) addMenuItem(menu, images);
            else if (++frames < 30) requestAnimationFrame(look);
        };
        requestAnimationFrame(() => requestAnimationFrame(look));
    }

    function finalFileName(item, downloadedName) {
        if (!item.name) return downloadedName || 'image.png';
        // Preserve SPOILER_ prefix and original basename, keeping downloaded extension if original had none.
        if (/\.[a-z0-9]{1,5}$/i.test(item.name)) return item.name;
        const ext = /\.([a-z0-9]{1,5})$/i.exec(downloadedName || '')?.[1];
        return ext ? `${item.name}.${ext}` : item.name;
    }

    async function downloadAll(items, job, onProgress) {
        const results = new Array(items.length).fill(null);
        let next = 0, completed = 0;
        const worker = async () => {
            while (!job.cancelled) {
                const index = next++;
                if (index >= items.length) return;
                const item = items[index];
                try {
                    const result = await window.__LOWCORD_NATIVE__.downloadDroppedImage(item.url);
                    if (job.cancelled) return;
                    if (result && !result.error && result.data) {
                        const type = result.type || item.type || 'image/png';
                        const name = finalFileName(item, result.name);
                        results[index] = new File([result.data], name, { type });
                    }
                } catch {}
                completed++;
                onProgress(completed, items.length);
            }
        };
        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
        return results.filter(Boolean);
    }

    const transfer = files => {
        const data = new DataTransfer();
        for (const file of files) data.items.add(file);
        return data;
    };

    async function attachToComposer(editor, files, channel) {
        const input = document.querySelector(`${composerSelector} input[type="file"]`);
        if (input && !input.closest('[role="dialog"]') && !input.disabled && input.multiple) {
            input.files = transfer(files).files;
            input.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
        }
        const store = window.Lowcord.store('UploadAttachmentStore');
        const draftSize = () => {
            const uploads = store?.getUploads?.(channel, 0);
            return Array.isArray(uploads) ? uploads.length : null;
        };
        let coalesced = false;
        for (const file of files) {
            if (!editor.isConnected || channelId() !== channel) return false;
            const before = draftSize();
            const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true, clipboardData: transfer([file]) });
            editor.dispatchEvent(event);
            // If compression or privacy intercepted the first paste, dispatch
            // the rest in the same synchronous burst so they coalesce into one batch.
            if (event.defaultPrevented) { coalesced = true; continue; }
            if (coalesced || before === null) continue;
            for (let waited = 0; waited < 1000 && draftSize() <= before; waited += 20) {
                await new Promise(resolve => setTimeout(resolve, 20));
            }
        }
        return true;
    }

    window.addEventListener('contextmenu', event => {
        if (!enabled() || !(event.target instanceof Element)) return;
        offerMenu(event.target.closest('[id^="chat-messages-"]'));
    }, true);

    document.addEventListener('click', event => {
        if (!enabled() || !(event.target instanceof Element)) return;
        const row = event.target.closest('[class*="buttonContainer_"]')?.closest('[id^="chat-messages-"]');
        if (row) offerMenu(row);
    }, true);

    window.addEventListener('paste', event => {
        if (!enabled() || !copied || event.defaultPrevented || !window.__LOWCORD_NATIVE__?.downloadDroppedImage) return;
        if (event.clipboardData?.files?.length) return;
        const target = event.target;
        if (!(target instanceof Element) || !target.closest(composerSelector) || target.closest('[role="dialog"]')) return;
        const pasted = (event.clipboardData?.getData('text/plain') ?? '').trim();
        if (!pasted || pasted !== copied.text) return;

        event.preventDefault(); event.stopImmediatePropagation();
        if (active) { extensions()?.toast('Images are still being attached. Wait a moment.', true); return; }

        const channel = channelId();
        const editor = target.isConnected ? target : document.querySelector(editorSelector);
        if (!channel || !editor) return;

        const items = copied.items;
        const job = { cancelled: false, channel };
        active = job;
        const bar = extensions().progress(`Attaching ${items.length} images…`, `0 of ${items.length}`);
        const store = window.Lowcord.store('SelectedChannelStore');
        const onChannelChange = () => { if (channelId() !== channel) job.cancelled = true; };
        store?.addChangeListener?.(onChannelChange);

        void (async () => {
            try {
                const files = await downloadAll(items, job, (done, total) => {
                    if (!job.cancelled) bar.update(`Attaching ${total} images…`, `${done} of ${total}`);
                });
                bar.end();
                if (job.cancelled || channelId() !== channel) {
                    extensions()?.toast('Images were not attached because you switched chats.', true);
                    return;
                }
                if (!files.length) {
                    extensions()?.toast('Could not download those images. Try again.', true);
                    return;
                }
                const destination = editor.isConnected ? editor : document.querySelector(editorSelector);
                if (!destination) {
                    extensions()?.toast('The message box closed. Paste again.', true);
                    return;
                }
                const attached = await attachToComposer(destination, files, channel);
                if (!attached) {
                    extensions()?.toast('Images were not attached because you switched chats.', true);
                    return;
                }
                if (files.length === items.length) {
                    extensions()?.toast(`Attached ${files.length} images. Press Enter to send.`);
                } else {
                    const failed = items.length - files.length;
                    extensions()?.toast(`Attached ${files.length} of ${items.length} images (${failed} couldn't be downloaded).`, true);
                }
            } catch {
                bar.end();
                extensions()?.toast('Could not attach those images. Try again.', true);
            } finally {
                store?.removeChangeListener?.(onChannelChange);
                if (active === job) active = null;
            }
        })();
    }, true);

    window.addEventListener('lowcord-extensions-change', () => {
        if (!enabled()) {
            document.querySelectorAll(`#${MENU_ITEM_ID}`).forEach(node => node.remove());
            if (active) active.cancelled = true;
        }
    });

    window.Lowcord.copyAllImages = {
        messageImages,
        get copied() { return copied; },
        busy: () => Boolean(active),
        clear: () => { copied = null; },
    };
})();
