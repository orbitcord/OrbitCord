import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page }) => {
    await page.goto('/uploads');
    await page.addScriptTag({ url: '/injection/discord.js' });
    await page.addStyleTag({ url: '/injection/lowcord-ui.css' });
    await page.evaluate(async () => {
        window.Lowcord.storage = localStorage;
        const wrap = document.createElement('form');
        wrap.className = 'channelTextArea_test';
        document.body.append(wrap);
        const input = document.querySelector('#files');
        input.multiple = true;
        wrap.append(input);
        const editor = document.createElement('textarea');
        editor.setAttribute('aria-label', 'Message');
        wrap.append(editor);

        window.fixtureChannel = { id: '200', type: 1 };
        const listeners = new Set();
        window.switchChat = id => { window.fixtureChannel = { id, type: 1 }; for (const fn of listeners) fn(); };

        window.fixtureMessages = new Map();
        window.Lowcord.store = name => ({
            SelectedChannelStore: {
                getChannelId: () => window.fixtureChannel.id,
                addChangeListener: fn => listeners.add(fn),
                removeChangeListener: fn => listeners.delete(fn),
            },
            MessageStore: {
                getMessage: (channelId, messageId) => window.fixtureMessages.get(`${channelId}-${messageId}`) ?? null,
            },
            UserStore: { getCurrentUser: () => ({ id: 'self', premiumType: 0 }) },
            ChannelStore: { getChannel: id => window.fixtureChannel.id === id ? window.fixtureChannel : null },
        })[name];

        window.downloadedUrls = [];
        window.failUrls = new Set();
        window.clipboardWritten = '';
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: {
                writeText: async text => { window.clipboardWritten = text; },
            },
        });

        const png = new Uint8Array(await (await fetch('/media/sample.png')).arrayBuffer());
        window.__LOWCORD_NATIVE__ = {
            downloadDroppedImage: async url => {
                window.downloadedUrls.push(url);
                await new Promise(resolve => setTimeout(resolve, 15));
                if (window.failUrls.has(url)) return { error: 'download-failed' };
                const name = url.split('/').pop().split('?')[0] || 'image.png';
                return { name, type: 'image/png', data: png };
            },
        };

        window.addMessageRow = (channelId, messageId, attachments, { forwarded = false } = {}) => {
            const msg = forwarded
                ? { id: messageId, attachments: [], embeds: [], messageSnapshots: [{ message: { attachments, embeds: [] } }] }
                : { id: messageId, attachments, embeds: [] };
            window.fixtureMessages.set(`${channelId}-${messageId}`, msg);
            const row = document.createElement('li');
            row.id = `chat-messages-${channelId}-${messageId}`;
            row.textContent = `Message ${messageId}`;
            document.body.append(row);
            return row;
        };

        window.openContextMenuOn = row => {
            document.querySelector('#message')?.remove();
            row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
            const menu = document.createElement('div');
            menu.id = 'message';
            menu.setAttribute('role', 'menu');
            const copyText = document.createElement('div');
            copyText.id = 'message-copy-text';
            copyText.setAttribute('role', 'menuitem');
            copyText.className = 'item_abc';
            copyText.innerHTML = '<div class="label_abc">Copy Text</div><svg width="18" height="18"></svg>';
            menu.append(copyText);
            document.body.append(menu);
        };
    });
    await page.addScriptTag({ url: '/social-links.js' });
    await page.addScriptTag({ url: '/music-links.js' });
    await page.addScriptTag({ url: '/injection/extensions.js' });
    await page.addScriptTag({ url: '/injection/copy-all-images.js' });
    await page.evaluate(() => Lowcord.extensions.set('anonymiseFileNames', false));
});

test('copies all 10 images from a multi-image message and attaches them all in order on paste', async ({ page }) => {
    await page.evaluate(() => {
        const attachments = Array.from({ length: 10 }, (_, i) => ({
            url: `https://cdn.discordapp.com/attachments/100/200/photo_${i + 1}.png?ex=abc`,
            filename: i === 0 ? 'SPOILER_photo_1.png' : `photo_${i + 1}.png`,
            content_type: 'image/png',
        }));
        const row = window.addMessageRow('100', '9001', attachments);
        window.openContextMenuOn(row);
    });

    const item = page.locator('#message-lowcord-copy-all-images');
    await expect(item).toBeVisible();
    await expect(item).toHaveText('Copy All Images (10)');
    await item.click();

    await expect(page.locator('.lowcord-toast')).toContainText('Copied 10 images');
    expect(await page.evaluate(() => window.clipboardWritten.split('\n').length)).toBe(10);

    // Switch to another chat and paste.
    await page.evaluate(() => {
        window.switchChat('300');
        const data = new DataTransfer();
        data.setData('text/plain', window.clipboardWritten);
        document.querySelector('textarea').dispatchEvent(new ClipboardEvent('paste', {
            bubbles: true, cancelable: true, clipboardData: data,
        }));
    });

    await expect.poll(() => page.evaluate(() => prepared.length)).toBe(10);
    expect(await page.evaluate(() => prepared.map(entry => entry.file.name))).toEqual([
        'SPOILER_photo_1.png',
        ...Array.from({ length: 9 }, (_, i) => `photo_${i + 2}.png`),
    ]);
    await expect(page.locator('.lowcord-toast')).toContainText('Attached 10 images');
});

test('ignores normal text pastes and does not offer menu item for single-image messages', async ({ page }) => {
    await page.evaluate(() => {
        const row = window.addMessageRow('100', '9002', [
            { url: 'https://cdn.discordapp.com/attachments/100/200/only.png', filename: 'only.png', content_type: 'image/png' },
        ]);
        window.openContextMenuOn(row);
    });
    await page.waitForTimeout(100);
    await expect(page.locator('#message-lowcord-copy-all-images')).toHaveCount(0);

    // Copy 2 images, then paste unrelated text -> must not hijack.
    await page.evaluate(() => {
        const row = window.addMessageRow('100', '9003', [
            { url: 'https://cdn.discordapp.com/attachments/100/200/a.png', filename: 'a.png', content_type: 'image/png' },
            { url: 'https://cdn.discordapp.com/attachments/100/200/b.png', filename: 'b.png', content_type: 'image/png' },
        ]);
        window.openContextMenuOn(row);
    });
    await page.locator('#message-lowcord-copy-all-images').click();

    const prevented = await page.evaluate(() => {
        const data = new DataTransfer();
        data.setData('text/plain', 'just normal text');
        const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data });
        document.querySelector('textarea').dispatchEvent(event);
        return event.defaultPrevented;
    });
    expect(prevented).toBe(false);
    expect(await page.evaluate(() => window.downloadedUrls.length)).toBe(0);
});

test('extracts images from forwarded message snapshots and handles partial download failures gracefully', async ({ page }) => {
    await page.evaluate(() => {
        window.failUrls.add('https://cdn.discordapp.com/attachments/100/200/bad.png');
        const row = window.addMessageRow('100', '9004', [
            { url: 'https://cdn.discordapp.com/attachments/100/200/ok1.png', filename: 'ok1.png', content_type: 'image/png' },
            { url: 'https://cdn.discordapp.com/attachments/100/200/bad.png', filename: 'bad.png', content_type: 'image/png' },
            { url: 'https://cdn.discordapp.com/attachments/100/200/ok2.png', filename: 'ok2.png', content_type: 'image/png' },
        ], { forwarded: true });
        window.openContextMenuOn(row);
    });

    const item = page.locator('#message-lowcord-copy-all-images');
    await expect(item).toHaveText('Copy All Images (3)');
    await item.click();

    await page.evaluate(() => {
        const data = new DataTransfer();
        data.setData('text/plain', window.clipboardWritten);
        document.querySelector('textarea').dispatchEvent(new ClipboardEvent('paste', {
            bubbles: true, cancelable: true, clipboardData: data,
        }));
    });

    await expect.poll(() => page.evaluate(() => prepared.length)).toBe(2);
    expect(await page.evaluate(() => prepared.map(entry => entry.file.name))).toEqual(['ok1.png', 'ok2.png']);
    await expect(page.locator('.lowcord-toast')).toContainText("Attached 2 of 3 images (1 couldn't be downloaded).");
});
