import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page }) => {
    await page.goto('/uploads');
    await page.addScriptTag({ url: '/injection/discord.js' });
    await page.evaluate(() => {
        Lowcord.storage = localStorage;
        const wrap = document.createElement('div'); wrap.className = 'channelTextArea_test'; document.body.append(wrap);
        wrap.append(document.querySelector('#drop'));
        const editor = document.createElement('textarea'); editor.setAttribute('aria-label', 'Message'); editor.value = 'Keep this draft'; wrap.append(editor);
        editor.addEventListener('paste', event => {
            if (event.clipboardData.files.length) fixtureAdd([event.clipboardData.files[0]]);
            else window.pastedText = event.clipboardData.getData('text/plain');
        });
        window.channel = 'original'; const listeners = new Set();
        window.switchChat = value => { window.channel = value; for (const fn of listeners) fn(); };
        Lowcord.store = name => name === 'SelectedChannelStore' ? {
            getChannelId: () => window.channel, addChangeListener: fn => listeners.add(fn), removeChangeListener: fn => listeners.delete(fn),
        } : null;
        window.calls = []; window.toasts = []; window.hold = false;
        window.__LOWCORD_NATIVE__ = { downloadDroppedImage: async (url, kind) => {
            calls.push(kind ? `${kind}:${url}` : url);
            if (window.hold) await new Promise(resolve => { window.releaseImage = resolve; });
            if (window.downloadError) return { error: window.downloadError };
            if (window.failUrl && url.includes(window.failUrl)) return { error: 'download-failed' };
            const response = await fetch('/media/sample.png');
            return { name: 'browser-image.png', type: 'image/png', data: new Uint8Array(await response.arrayBuffer()) };
        } };
    });
    await page.addScriptTag({ url: '/social-links.js' });
    await page.addScriptTag({ url: '/music-links.js' });
    await page.addScriptTag({ url: '/injection/extensions.js' });
    await page.addScriptTag({ url: '/injection/image-drop.js' });
    await page.addScriptTag({ url: '/injection/background.js' });
    await page.evaluate(() => Lowcord.extensions.set('anonymiseFileNames', false));
});
async function drop(page, { uri = 'https://images.example/image', html = '', file = false, selector = '#drop' } = {}) {
    return page.evaluate(({ uri, html, file, selector }) => {
        const data = new DataTransfer();
        if (uri) data.setData('text/uri-list', uri);
        if (html) data.setData('text/html', html);
        if (file) data.items.add(new File(['native bytes'], 'native.png', { type: 'image/png' }));
        const event = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data });
        document.querySelector(selector).dispatchEvent(event);
        return event.defaultPrevented;
    }, { uri, html, file, selector });
}
async function done(page, count = 1) {
    await expect.poll(() => page.evaluate(() => Lowcord.imageDrop.busy())).toBe(false);
    await expect(page.locator('#drafts article')).toHaveCount(count);
}
test('browser drag stays accepted when Discord rejects URL drags in its body handler', async ({ page }) => {
    await page.evaluate(() => {
        window.nativeDragRejections = 0;
        // Discord's UploadArea.preventUnwantedDrop rejects uri-list drags
        // during dragover, before Chromium can deliver a drop event.
        document.body.addEventListener('dragover', event => {
            if (event.dataTransfer.types.includes('text/uri-list')) {
                window.nativeDragRejections++;
                event.preventDefault(); event.stopPropagation();
                event.dataTransfer.effectAllowed = 'none'; event.dataTransfer.dropEffect = 'none';
            }
        });
    });
    const target = await page.locator('#drop').boundingBox();
    const cdp = await page.context().newCDPSession(page);
    const data = { items: [
        { mimeType: 'text/uri-list', data: 'https://images.example/photo.jpg' },
        { mimeType: 'text/html', data: '<img src="https://images.example/photo.jpg">' },
        { mimeType: 'chromium/x-drag-id', data: 'helium-fixture' },
    ], dragOperationsMask: 1 };
    // Go through Chromium's real drag acceptance phase, rather than directly
    // dispatching a synthetic drop that bypasses a rejected operation.
    for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp.send('Input.dispatchDragEvent', {
        type, x: target.x + target.width / 2, y: target.y + target.height / 2, data,
    });
    await cdp.detach();
    expect(await page.evaluate(() => window.nativeDragRejections)).toBe(0);
    await done(page);
});
test('browser image URL attaches original bytes once, preserves text and only sends on demand', async ({ page }) => {
    await drop(page); await done(page);
    await expect(page.locator('article')).toHaveAttribute('data-preview', 'ready');
    await expect(page.getByLabel('Message')).toHaveValue('Keep this draft');
    expect(await page.evaluate(() => receipts.length)).toBe(0);
    expect(await page.evaluate(async () => Array.from(new Uint8Array(await prepared[0].file.arrayBuffer()))))
        .toEqual(await page.evaluate(async () => Array.from(new Uint8Array(await (await fetch('/media/sample.png')).arrayBuffer()))));
    await page.getByRole('button', { name: 'Send test upload' }).click();
    await expect(page.locator('#state')).toHaveText('Sent');
    expect(await page.evaluate(() => receipts.length)).toBe(1);
});
test('linked image chooses src instead of the surrounding page and decodes HTML entities', async ({ page }) => {
    await drop(page, { uri: 'https://example.com/article', html: '<a href="https://example.com/article"><img src="https://cdn.example/photo?x=1&amp;y=2"></a>' });
    await done(page);
    expect(await page.evaluate(() => calls)).toEqual(['https://cdn.example/photo?x=1&y=2']);
});
test('native file drops and ordinary links retain native behavior', async ({ page }) => {
    await drop(page, { file: true }); await done(page);
    await expect(page.locator('article span')).toHaveText('native.png');
    await drop(page, { html: '<a href="https://example.com/article">Article</a>' });
    expect(await page.evaluate(() => calls)).toEqual([]);
});
test('internal image drags, settings dialogs and unsafe sources are ignored', async ({ page }) => {
    await page.evaluate(() => document.querySelector('#drop').dispatchEvent(new DragEvent('dragstart', { bubbles: true })));
    await drop(page);
    await page.evaluate(() => document.querySelector('#drop').dispatchEvent(new DragEvent('dragend', { bubbles: true })));
    await page.evaluate(() => document.querySelector('.channelTextArea_test').setAttribute('role', 'dialog'));
    await drop(page);
    await page.evaluate(() => document.querySelector('.channelTextArea_test').removeAttribute('role'));
    await drop(page, { uri: 'file:///private/photo.png' });
    expect(await page.evaluate(() => calls)).toEqual([]);
    await done(page, 0);
});
test('overlay drop outside main clears native drag state and delivers prepared image through paste', async ({ page }) => {
    await page.evaluate(() => {
        const overlay = document.createElement('div'); overlay.className = 'uploadArea_test'; overlay.id = 'overlay'; document.body.append(overlay);
        window.cleanups = 0;
        document.body.addEventListener('drop', event => { if (!event.dataTransfer.types.length) { window.cleanups++; overlay.remove(); } });
    });
    await drop(page, { selector: '#overlay' }); await done(page);
    expect(await page.evaluate(() => window.cleanups)).toBe(1);
});
test('switching chats and back discards pending download; background sleep sees work and duplicate drops do not download', async ({ page }) => {
    await page.evaluate(() => { window.hold = true; });
    await drop(page);
    expect(await page.evaluate(() => __lowcordBusy())).toBe(true);
    await drop(page);
    expect(await page.evaluate(() => calls.length)).toBe(1);
    await page.evaluate(() => { switchChat('other'); switchChat('original'); releaseImage(); });
    await done(page, 0);
    await expect(page.locator('.lowcord-toast').last()).toContainText('switched chats');
    expect(await page.evaluate(() => __lowcordBusy())).toBe(false);
});
test('failed download explains retry without attaching or inserting a URL', async ({ page }) => {
    await page.evaluate(() => { window.downloadError = 'too-large'; });
    await drop(page); await done(page, 0);
    await expect(page.locator('.lowcord-toast').last()).toContainText('50 MB');
    await expect(page.getByLabel('Message')).toHaveValue('Keep this draft');
});
test('filename anonymization runs once on the prepared image', async ({ page }) => {
    await page.evaluate(() => Lowcord.extensions.set('anonymiseFileNames', true));
    await drop(page); await done(page);
    await expect(page.locator('article span')).toHaveText(/^[a-z]{7}\.png$/);
    expect(await page.evaluate(() => calls.length)).toBe(1);
});

test('URI-only nonimage link returns its original payload to the native drop handler', async ({ page }) => {
    await page.evaluate(() => {
        window.downloadError = 'not-image'; window.nativeLinks = [];
        document.querySelector('#drop').addEventListener('drop', event => {
            if (event.dataTransfer.getData('text/uri-list')) window.nativeLinks.push(event.dataTransfer.getData('text/uri-list'));
        });
    });
    await drop(page, { uri: 'https://example.com/article' }); await done(page, 0);
    expect(await page.evaluate(() => window.nativeLinks)).toEqual(['https://example.com/article']);
    expect(await page.evaluate(() => calls.length)).toBe(1);
});

test('replacing the composer during download does not deliver a file to an obsolete editor', async ({ page }) => {
    await page.evaluate(() => { window.hold = true; }); await drop(page);
    await page.evaluate(() => { const editor = document.querySelector('textarea'); editor.replaceWith(editor.cloneNode()); releaseImage(); });
    await done(page, 0);
    await expect(page.locator('.lowcord-toast').last()).toContainText('message box closed');
});

async function paste(page, text, html = '') {
    return page.evaluate(({ text, html }) => {
        const data = new DataTransfer();
        data.setData('text/plain', text);
        if (html) data.setData('text/html', html);
        const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data });
        document.querySelector('textarea').dispatchEvent(event);
        return event.defaultPrevented;
    }, { text, html });
}
test('pasted file links attach the file; other links and text paste normally', async ({ page }) => {
    expect(await paste(page, ' https://example.com/site/index.html ')).toBe(true);
    await done(page);
    expect(await paste(page, 'https://github.com/me/repo/blob/main/demo.html')).toBe(true);
    await done(page, 2);
    expect(await page.evaluate(() => calls)).toEqual(['file:https://example.com/site/index.html',
        'file:https://raw.githubusercontent.com/me/repo/main/demo.html']);
    for (const text of ['https://example.com/page', 'see https://example.com/a.png', 'https://example.com/a.zip',
        'https://example.com/a.png\nhttps://example.com/page'])
        expect(await paste(page, text)).toBe(false);
    await page.evaluate(() => Lowcord.extensions.set('pasteLinksAsFiles', false));
    expect(await paste(page, 'https://example.com/a.png')).toBe(false);
    expect(await page.evaluate(() => calls.length)).toBe(2);
});
test('a pasted file link that fails to download pastes as the link', async ({ page }) => {
    await page.evaluate(() => { window.downloadError = 'not-image'; });
    expect(await paste(page, 'https://example.com/photo.png')).toBe(true);
    await expect.poll(() => page.evaluate(() => window.pastedText)).toBe('https://example.com/photo.png');
    await expect(page.locator('#drafts article')).toHaveCount(0);
});
test('several pasted image links, with query strings, attach as separate files in order', async ({ page }) => {
    const links = ['https://img.example/panda/a.jpg?s=one', 'https://img.example/panda/b.jpg?s=two', 'https://img.example/panda/c.jpg?s=three'];
    expect(await paste(page, links.join('\n'))).toBe(true);
    await done(page, 3);
    expect(await page.evaluate(() => calls)).toEqual(links.map(link => `file:${link}`));
    expect(await page.evaluate(() => window.pastedText)).toBeUndefined();
});
test('links that fail to download paste as text while the rest attach', async ({ page }) => {
    await page.evaluate(() => { window.failUrl = 'b.jpg'; });
    expect(await paste(page, 'https://img.example/a.jpg https://img.example/b.jpg https://img.example/c.jpg')).toBe(true);
    await done(page, 2);
    await expect.poll(() => page.evaluate(() => window.pastedText)).toBe('https://img.example/b.jpg');
});
test('copied page HTML with only images attaches them; HTML with text does not', async ({ page }) => {
    expect(await paste(page, '', '<base href="https://site.example/gallery/"><img src="one"><img src="https://cdn.example/two">')).toBe(true);
    await done(page, 2);
    expect(await page.evaluate(() => calls)).toEqual(['file:https://site.example/gallery/one', 'file:https://cdn.example/two']);
    expect(await paste(page, 'A caption', '<p>A caption</p><img src="https://cdn.example/three">')).toBe(false);
});
test('images embedded in copied HTML attach without downloading their expired links', async ({ page }) => {
    const png = (await page.evaluate(async () => {
        const bytes = new Uint8Array(await (await fetch('/media/sample.png')).arrayBuffer());
        return btoa(String.fromCharCode(...bytes));
    }));
    const links = ['https://img.example/panda/a.jpg?s=one', 'https://img.example/panda/b.jpg?s=two'];
    const html = `<meta charset='utf-8'><html><body><img src="data:image/png;base64,${png}">\n<img src="data:image/png;base64,${png}"></body></html>`;
    await page.evaluate(() => { window.downloadError = 'download-failed'; window.names = [];
        document.querySelector('textarea').addEventListener('paste', event => {
            if (event.clipboardData.files.length) names.push(event.clipboardData.files[0].name); }); });
    expect(await paste(page, links.join('\n'), html)).toBe(true);
    await done(page, 2);
    expect(await page.evaluate(() => calls)).toEqual([]);
    expect(await page.evaluate(() => names)).toEqual(['a.png', 'b.png']);
    expect(await page.evaluate(() => window.pastedText)).toBeUndefined();
});
// Records what each attached file holds, to compare with the copied original.
async function recordFiles(page) {
    await page.evaluate(() => { window.files = [];
        document.querySelector('textarea').addEventListener('paste', async event => {
            const file = event.clipboardData.files[0];
            if (file) files.push({ name: file.name, type: file.type, size: file.size });
        }); });
}
const sampleVideo = page => page.evaluate(async () => {
    const bytes = new Uint8Array(await (await fetch('/media/sample.mp4')).arrayBuffer());
    let binary = ''; for (const byte of bytes) binary += String.fromCharCode(byte);
    return { size: bytes.length, base64: btoa(binary) };
});
test('a copied video embedded in page HTML attaches as a video file', async ({ page }) => {
    await recordFiles(page);
    const { size, base64 } = await sampleVideo(page);
    // Browsers copy a video shown on a page as an <img> holding its bytes.
    expect(await paste(page, '', `<meta charset='utf-8'><html><head></head><body><img src="data:video/mp4;base64,${base64}"></body></html>`)).toBe(true);
    await done(page);
    expect(await paste(page, 'https://v.example/walk.mov?s=1', `<video src="data:video/quicktime;codecs=avc1;base64,${base64}"></video>`)).toBe(true);
    await done(page, 2);
    expect(await page.evaluate(() => files)).toEqual([
        { name: 'video-1.mp4', type: 'video/mp4', size }, { name: 'walk.mov', type: 'video/quicktime', size }]);
    expect(await page.evaluate(() => calls)).toEqual([]);
});
test('copied video tags download their source; blob videos and captions paste normally', async ({ page }) => {
    expect(await paste(page, '', '<base href="https://site.example/a/"><video poster="p.jpg"><source src="clip.mp4"><source src="clip.webm">Your browser cannot play this. <img src="x.png"></video>')).toBe(true);
    await done(page);
    expect(await page.evaluate(() => calls)).toEqual(['file:https://site.example/a/clip.mp4']);
    expect(await paste(page, '', '<video src="blob:https://site.example/id"></video>')).toBe(false);
    expect(await paste(page, 'A caption', '<p>A caption</p><video src="https://cdn.example/clip.mp4"></video>')).toBe(false);
});
test('a pasted video that takes a while to compress attaches once with no failure message', async ({ page }) => {
    const { base64 } = await sampleVideo(page);
    await page.evaluate(() => {
        // Stands in for video-compression.js: takes the file, then pastes its result.
        let busy = false; const replayed = new WeakSet(); window.taken = 0;
        Lowcord.videoCompression = { busy: () => busy, ignore: () => {} };
        const uploads = []; const store = Lowcord.store;
        Lowcord.store = name => name === 'UploadAttachmentStore' ? { getUploads: () => uploads } : store(name);
        const editor = document.querySelector('textarea');
        editor.addEventListener('paste', event => { if (event.clipboardData.files.length) uploads.push(event.clipboardData.files[0]); });
        window.addEventListener('paste', event => {
            const file = event.clipboardData.files[0];
            if (!file || replayed.has(event)) return;
            event.preventDefault(); event.stopImmediatePropagation(); window.taken++;
            if (busy) return;
            busy = true;
            setTimeout(() => {
                const data = new DataTransfer(); data.items.add(file);
                const replay = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data });
                replayed.add(replay); editor.dispatchEvent(replay); busy = false;
            }, 2500);
        }, true);
    });
    const html = `<img src="data:video/mp4;base64,${base64}">`;
    expect(await paste(page, '', html)).toBe(true);
    // A second paste meanwhile says so instead of vanishing.
    expect(await paste(page, '', html)).toBe(true);
    await expect(page.locator('.lowcord-toast').last()).toContainText('still being attached');
    await done(page);
    expect(await page.evaluate(() => taken)).toBe(1);
    await expect(page.locator('.lowcord-toast', { hasText: 'Could not attach' })).toHaveCount(0);
});
