// Only fill the URL -> File gap for external browser image drags. Actual file
// drops and the attachment composer remain entirely under Discord's control.
(() => {
    const composerSelector = '[class*="channelTextArea_"]';
    const editorSelector = `${composerSelector} [contenteditable="true"][role="textbox"], ${composerSelector} textarea`;
    const selected = () => window.Lowcord.store('SelectedChannelStore')?.getChannelId?.();
    const toast = (message, error = false) => window.Lowcord.extensions?.toast(message, error);
    const replayed = new WeakSet();
    let internal = false, active;
    window.addEventListener('dragstart', () => { internal = true; }, true);
    window.addEventListener('dragend', () => { internal = false; }, true);

    function destination(event) {
        const target = event.target;
        if (internal || !(target instanceof Element) || target.closest('[role="dialog"]')
            || !target.closest(`${composerSelector}, main, [role="main"], [class*="uploadArea_"]`)) return null;
        return document.querySelector(editorSelector);
    }
    function source(data) {
        const uri = data.getData('text/uri-list').split(/\r?\n/).find(line => line.trim() && !line.startsWith('#'))?.trim();
        const html = data.getData('text/html');
        if (html.length > 256 * 1024) return null;
        let value = uri;
        if (html) {
            const template = document.createElement('template');
            template.innerHTML = html;
            const image = template.content.querySelector('img[src]');
            // A browser link also supplies uri-list. Only an image should turn
            // into an attachment; prefer its src over an enclosing link's URL.
            if (!image) return null;
            value = image.getAttribute('src');
            try { value = new URL(value, template.content.querySelector('base[href]')?.getAttribute('href') || uri).href; } catch { return null; }
        }
        if (!value || value.length > 16384) return null;
        try {
            const url = new URL(value);
            return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
        } catch { return null; }
    }
    window.addEventListener('dragover', event => {
        const types = event.dataTransfer?.types ?? [];
        if (types.includes('Files') || !types.some(type => type === 'text/uri-list' || type === 'text/html')
            || !destination(event)) return;
        // Drag data is protected until drop. Opt into receiving it, then decide
        // whether it is an image once the browser exposes the actual payload.
        event.preventDefault();
        // Discord's body-level UploadArea rejects uri-list drags by resetting
        // effectAllowed/dropEffect to none. Keep this accepted external drag
        // from reaching that handler, otherwise Chromium never emits drop.
        event.stopImmediatePropagation();
        event.dataTransfer.dropEffect = 'copy';
    }, true);
    window.addEventListener('drop', event => {
        if (replayed.has(event) || event.defaultPrevented || !window.__LOWCORD_NATIVE__?.downloadDroppedImage || event.dataTransfer?.files.length) return;
        const editor = destination(event), channel = selected();
        if (!editor || !channel || !event.dataTransfer) return;
        const url = source(event.dataTransfer);
        if (!url) return;
        // URI-only drags can also be ordinary links. If the resource is not an
        // image, return the original string payload to Discord's drop handler.
        const strings = [...event.dataTransfer.types].map(type => [type, event.dataTransfer.getData(type)]);
        const explicitImage = Boolean(event.dataTransfer.getData('text/html'));
        const originalTarget = event.target;
        const replayLink = () => {
            const data = new DataTransfer();
            for (const [type, value] of strings) data.setData(type, value);
            const replay = new DragEvent('drop', { bubbles: true, cancelable: true, composed: true, dataTransfer: data,
                clientX: event.clientX, clientY: event.clientY, shiftKey: event.shiftKey,
                ctrlKey: event.ctrlKey, altKey: event.altKey, metaKey: event.metaKey });
            replayed.add(replay);
            (originalTarget.isConnected ? originalTarget : editor).dispatchEvent(replay);
        };
        event.preventDefault(); event.stopImmediatePropagation();
        // The asynchronous result uses paste; allow native drop cleanup to
        // remove Discord's overlay without inserting the original URL.
        document.body.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() }));
        if (active) { toast('An image is still downloading. Wait before dropping another.', true); return; }
        const job = { cancelled: false };
        active = job;
        const store = window.Lowcord.store('SelectedChannelStore');
        const changed = () => { if (selected() !== channel) job.cancelled = true; };
        store?.addChangeListener?.(changed);
        toast('Downloading image…');
        void (async () => {
            try {
                const result = await window.__LOWCORD_NATIVE__.downloadDroppedImage(url);
                if (job.cancelled || selected() !== channel) { toast('Image was not attached because you switched chats.', true); return; }
                if (result?.error) {
                    if (result.error === 'not-image' && !explicitImage) { replayLink(); return; }
                    toast(result.error === 'too-large' ? 'This image exceeds the 50 MB download limit.'
                        : 'Could not download that image. Try saving it in your browser, then attach the file.', true);
                    return;
                }
                if (!editor.isConnected || document.querySelector(editorSelector) !== editor) {
                    toast('The message box closed. Drop the image again.', true); return;
                }
                const data = new DataTransfer();
                data.items.add(new File([result.data], result.name, { type: result.type }));
                editor.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true, clipboardData: data }));
            } catch {
                toast('Could not attach that image. Try saving it in your browser, then attach the file.', true);
            } finally {
                store?.removeChangeListener?.(changed);
                if (active === job) active = null;
            }
        })();
    }, true);

    // ----- Paste links as files ----------------------------------------------
    // A paste made only of links to files (an .html page, image, video, audio
    // or PDF), one or several, or copied page HTML that holds only images
    // and videos, downloads them and attaches them through Discord's own paste
    // handling, so they show in the composer before sending. Other pastes are
    // left alone, and links that fail to download paste as text.
    const fileLink = /\.(?:x?html?|png|apng|jpe?g|jfif|gif|webp|avif|bmp|ico|svg|tiff?|heic|heif|mp4|m4v|webm|mov|mp3|m4a|ogg|oga|wav|flac|pdf)$/i;
    // Discord sends at most ten attachments in one message.
    const maximumFiles = 10;
    function webUrl(value, base) {
        if (!value || value.length > 16384) return null;
        let url;
        try { url = new URL(value, base); } catch { return null; }
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
        // A GitHub file page is GitHub's own HTML; fetch the file itself.
        const blob = url.hostname === 'github.com' && /^\/([^/]+)\/([^/]+)\/blob\/(.+)$/.exec(url.pathname);
        return blob ? new URL(`https://raw.githubusercontent.com/${blob[1]}/${blob[2]}/${blob[3]}`) : url;
    }
    function pastedLinks(text) {
        const values = text?.trim().split(/\s+/).filter(Boolean) ?? [];
        if (!values.length || values.length > maximumFiles) return null;
        const links = values.map(value => {
            const url = webUrl(value);
            return url && fileLink.test(url.pathname) ? { url: url.href, text: value } : null;
        });
        return links.every(Boolean) ? links : null;
    }
    // Copied images and videos arrive as page HTML holding only their tags,
    // while the plain text is empty or just their links. Some apps embed each
    // one as a data: URL, often the only working copy once its link has
    // expired, so those become files at once with no download; others need
    // their src. A copied video can be an <img> with a video data: URL.
    const embeddedTypes = { 'image/png': 'png', 'image/apng': 'apng', 'image/jpeg': 'jpg', 'image/gif': 'gif',
        'image/webp': 'webp', 'image/avif': 'avif', 'image/bmp': 'bmp', 'image/svg+xml': 'svg',
        'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/x-m4v': 'm4v' };
    const maximumHtml = 200 * 1024 * 1024;
    function embeddedFile(src, name) {
        const match = /^data:([\w.+/-]+)(?:;[^,;]*)*;base64,/i.exec(src);
        const type = match?.[1].toLowerCase();
        if (!type || !embeddedTypes[type]) return null;
        try {
            const binary = atob(src.slice(match[0].length).replace(/\s+/g, ''));
            const bytes = new Uint8Array(binary.length);
            for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
            const base = (name || type.split('/')[0]).replace(/\.[a-z0-9]{1,5}$/i, '');
            return new File([bytes], `${base}.${embeddedTypes[type]}`, { type });
        } catch { return null; }
    }
    function linkName(text) {
        try { return decodeURIComponent(new URL(text).pathname.split('/').pop()).replace(/[\x00-\x1f\x7f/\\:*?"<>|]/g, '_').slice(0, 180); }
        catch { return ''; }
    }
    function pastedMedia(html, text) {
        if (!html || html.length > maximumHtml) return null;
        const words = text?.trim().split(/\s+/).filter(Boolean) ?? [];
        if (words.some(word => !webUrl(word))) return null;
        const template = document.createElement('template');
        template.innerHTML = html;
        // A video names its file itself or in a <source>. Anything else inside
        // is fallback for browsers without video, not part of the paste.
        for (const video of template.content.querySelectorAll('video')) {
            const src = video.getAttribute('src') || video.querySelector('source[src]')?.getAttribute('src');
            if (src) video.setAttribute('src', src);
            video.replaceChildren();
        }
        // Media alone: no other visible text beside it.
        if (template.content.textContent.trim().split(/\s+/).some(word => word && !webUrl(word))) return null;
        const base = template.content.querySelector('base[href]')?.getAttribute('href') || undefined;
        const media = [...template.content.querySelectorAll('img[src], video[src]')];
        if (!media.length || media.length > maximumFiles) return null;
        const links = media.map((element, index) => {
            const src = element.getAttribute('src');
            const textLink = words.length === media.length ? words[index] : null;
            if (/^data:/i.test(src)) {
                const file = embeddedFile(src, textLink ? linkName(textLink) : `${/^data:video\//i.test(src) ? 'video' : 'image'}-${index + 1}`);
                return file && { file, text: textLink ?? '' };
            }
            const url = webUrl(src, base);
            return url && { url: url.href, text: textLink ?? url.href };
        });
        return links.every(Boolean) ? links : null;
    }
    const pastedText = new WeakSet();
    function pasteText(editor, text) {
        const data = new DataTransfer();
        data.setData('text/plain', text);
        const paste = new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true, clipboardData: data });
        pastedText.add(paste);
        editor.dispatchEvent(paste);
    }
    const draftSize = channel => {
        const uploads = window.Lowcord.store('UploadAttachmentStore')?.getUploads?.(channel, 0);
        return Array.isArray(uploads) ? uploads.length : null;
    };
    // Metadata removal and compression take a pasted file, work on it, then
    // paste the result themselves. A video can keep them busy for minutes.
    const preparing = () => Boolean(window.Lowcord.privacy?.busy?.() || window.Lowcord.videoCompression?.busy?.());
    const prepared = async () => { while (preparing()) await new Promise(resolve => setTimeout(resolve, 50)); };
    // Discord's composer keeps only the first file of a paste and drops a
    // paste that arrives while it is still taking the previous one, so each
    // file is its own paste, sent once the draft has grown.
    async function pasteFile(target, file, channel) {
        await prepared();
        if (selected() !== channel) return false;
        const before = draftSize(channel);
        const data = new DataTransfer();
        data.items.add(file);
        target.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true, clipboardData: data }));
        // Those hooks report their own failures; pasting a file they took
        // again would attach it twice.
        const handedOver = preparing();
        if (handedOver) await prepared();
        if (before === null) { await new Promise(resolve => setTimeout(resolve, 150)); return true; }
        for (let waited = 0; waited < 1500; waited += 25) {
            await new Promise(resolve => setTimeout(resolve, 25));
            if (draftSize(channel) > before) return true;
        }
        return handedOver;
    }
    window.addEventListener('paste', event => {
        if (event.defaultPrevented || pastedText.has(event) || event.clipboardData?.files.length
            || !window.Lowcord.extensions?.enabled('pasteLinksAsFiles') || !window.__LOWCORD_NATIVE__?.downloadDroppedImage) return;
        const editor = event.target instanceof Element ? event.target.closest('[contenteditable="true"][role="textbox"], textarea') : null;
        if (!editor?.closest(composerSelector) || editor.closest('[role="dialog"]')) return;
        const text = event.clipboardData?.getData('text/plain');
        const links = pastedMedia(event.clipboardData?.getData('text/html'), text) ?? pastedLinks(text);
        const channel = selected();
        if (!links || !channel) return;
        // Embedded media has no link to paste instead.
        if (active && !links.some(link => link.file)) return;
        event.preventDefault(); event.stopImmediatePropagation();
        if (active) { toast('Other files are still being attached. Paste again when they finish.', true); return; }
        const job = { cancelled: false };
        active = job;
        const store = window.Lowcord.store('SelectedChannelStore');
        const changed = () => { if (selected() !== channel) job.cancelled = true; };
        store?.addChangeListener?.(changed);
        const asText = failed => {
            const target = editor.isConnected ? editor : document.querySelector(editorSelector);
            const text = failed.map(link => link.text).filter(Boolean).join('\n');
            if (text && target && selected() === channel) pasteText(target, text);
        };
        const one = links.length === 1;
        if (links.some(link => link.url)) toast(one ? 'Downloading file…' : `Downloading ${links.length} files…`);
        void (async () => {
            const failed = [];
            let reason;
            try {
                const results = await Promise.all(links.map(link => link.file ? { file: link.file }
                    : window.__LOWCORD_NATIVE__.downloadDroppedImage(link.url, 'file').catch(() => ({ error: 'download-failed' }))));
                if (job.cancelled || selected() !== channel) { toast('The files were not attached because you switched chats.', true); return; }
                for (let index = 0; index < links.length; index++) {
                    const result = results[index];
                    if (result?.error) { failed.push(links[index]); reason ??= result.error; continue; }
                    const target = editor.isConnected ? editor : document.querySelector(editorSelector);
                    if (!target || job.cancelled) { failed.push(...links.slice(index)); break; }
                    const file = result.file ?? new File([result.data], result.name, { type: result.type });
                    let taken = false;
                    for (let attempt = 0; attempt < 3 && !taken; attempt++) taken = await pasteFile(target, file, channel);
                    if (!taken) { failed.push(links[index]); reason ??= 'attach-failed'; }
                }
                if (failed.length) {
                    const which = one ? 'that file' : failed.length === links.length ? 'those files' : `${failed.length} of ${links.length} files`;
                    toast(reason === 'too-large' ? `${one ? 'This file exceeds' : 'Some files exceed'} the 50 MB download limit, so ${one ? 'the link was' : 'their links were'} pasted.`
                        : reason === 'not-image' ? `OrbitCord can't attach ${which}, so ${one ? 'the link was' : 'the links were'} pasted.`
                        : `Could not attach ${which}, so ${one ? 'the link was' : 'the links were'} pasted.`, true);
                }
            } catch {
                toast('Could not attach those files, so the links were pasted.', true);
                failed.splice(0, failed.length, ...links);
            } finally {
                if (!job.cancelled && selected() === channel) asText(failed);
                store?.removeChangeListener?.(changed);
                if (active === job) active = null;
            }
        })();
    }, true);
    window.Lowcord.imageDrop = { busy: () => Boolean(active) };
})();
