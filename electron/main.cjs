const { app, BrowserWindow, Menu, Tray, nativeImage, ipcMain, session, screen, dialog, protocol, net, shell, clipboard, ClipboardItem, systemPreferences } = require('electron');
const { join } = require('node:path');
const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const { writeFile } = require('node:fs/promises');
const { NativeBackend } = require('./native.cjs');
const { setupEmbedPlugins } = require('./embed-plugins.cjs');
const { createBackgroundSaver } = require('./background.cjs');
const { watchNetwork } = require('./network-watch.cjs');

app.setName('OrbitCord');
app.setAppUserModelId('dev.lowcord.app'); // Stable identity preserves existing installs and notifications.
const testing = !app.isPackaged && process.env.LOWCORD_TEST === '1';
const dev = !app.isPackaged && process.env.LOWCORD_DEV === '1';
const testURL = testing ? new URL(process.env.LOWCORD_TEST_URL) : null;
if (testURL && (testURL.hostname !== '127.0.0.1' || testURL.protocol !== 'http:')) throw new Error('Test URL must be local');
const userData = testing ? process.env.LOWCORD_TEST_DATA : join(app.getPath('appData'), 'dev.lowcord.app');
if (!userData) throw new Error('Missing test data directory');
app.setPath('userData', userData);
app.setPath('sessionData', join(userData, 'Chromium'));
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// One helper fewer on macOS. Network stays out of process because it parses
// remote data in a sandbox, and in-process video capture hangs getUserMedia.
if (process.platform === 'darwin') app.commandLine.appendSwitch('disable-features', 'AudioServiceOutOfProcess');
// System sound for screen share on macOS 14.2+, through a Core Audio tap.
if (process.platform === 'darwin') app.commandLine.appendSwitch('enable-features', 'MacCatapLoopbackAudioForScreenShare');
// Chromium sizes its decoded image cache by system RAM, so large Macs keep
// hundreds of MB after scrolling media. 64 MB cost 0.2s of CPU in a 16s scroll.
app.commandLine.appendSwitch('force-gpu-mem-discardable-limit-mb', '64');
// social-posts.cjs serves this scheme and checks the name when it loads.
const mediaScheme = 'lowcord-media';
// Social card media is proxied through tokens minted in social-posts.cjs, so
// Discord's CSP stays untouched and remote hosts never see Discord's origin.
protocol.registerSchemesAsPrivileged([{ scheme: mediaScheme,
    privileges: { standard: true, secure: true, bypassCSP: true, stream: true, supportFetchAPI: true, corsEnabled: true } }]);
if (dev) app.commandLine.appendSwitch('remote-debugging-port', '9222');
let mainWindow, tray, backend, autoUpdater, quitting = false, finished = false;
let downloadedUpdate = null, updateDismissed = false, updateRestarting = false, updateError = null;
// Every open Discord window by its webContents id. The main window uses the
// default session; each extra account has a persistent partition of its own,
// so separate windows stay logged into different accounts.
const discordWindows = new Map();
const configuredSessions = new WeakSet();
const openingAccounts = new Map();
let lastFocused;

const trusted = value => {
    try {
        const url = new URL(value);
        return url.origin === 'https://discord.com' || (testing && url.origin === testURL.origin);
    } catch { return false; }
};
const recordFor = contents => {
    const record = contents && discordWindows.get(contents.id);
    return record && !record.window.isDestroyed() && record.window.webContents === contents ? record : undefined;
};
const assertSender = event => {
    const record = recordFor(event.sender);
    if (!record || event.senderFrame !== event.sender.mainFrame || !trusted(event.senderFrame.url)) throw new Error('Untrusted native request');
    return record;
};
// A media download must be an actual resource, never a local file, executable
// URL or a streaming manifest. Preserve signed query parameters verbatim.
const mediaDownloadUrl = value => {
    if (typeof value !== 'string' || value.length > 8192) return null;
    try {
        const url = new URL(value);
        if (url.username || url.password || /\.(?:m3u8|mpd)$/i.test(url.pathname)) return null;
        if (url.protocol === 'https:' || url.protocol === 'http:') return url.href;
        if (/^lowcord-media:\/\/media\/[a-f0-9]{24}$/.test(value)) return value;
    } catch {}
    return null;
};
const showWindow = window => {
    if (!window || window.isDestroyed()) return;
    window.show();
    if (window.isMinimized()) window.restore();
    window.focus();
};
const show = () => showWindow(mainWindow);
// Another launch or a Dock click returns to the window last used.
const showLast = () => {
    const last = lastFocused && !lastFocused.window.isDestroyed() && lastFocused.window.isVisible() ? lastFocused.window : null;
    if (last) showWindow(last); else show();
};
const openExternal = url => backend.call('open_external', { url }).catch(error => console.error('[lowcord]', error.message));

// Feature backends load on first use. Most launches never open a picker,
// compress a video or play a proxied clip, so their code stays unloaded.
const features = {};
const feature = (name, create) => () => features[name] ??= create();
const socialResolver = feature('socialResolver', () => require('./social-resolver.cjs').createSocialResolver());
const socialPosts = feature('socialPosts', () => {
    const { createSocialPosts, scheme } = require('./social-posts.cjs');
    if (scheme !== mediaScheme) throw new Error('Media scheme changed');
    return createSocialPosts();
});
const redgifs = feature('redgifs', () => require('./redgifs.cjs').createRedgifs());
const reddit = feature('reddit', () => require('./reddit.cjs').createReddit({
    fetchAccount: (url, init) => redditSession().fetch(url, { ...init, credentials: 'include' }) }));
const videoAttachments = feature('videoAttachments', () => require('./video-attachments.cjs').createVideoAttachments());
const mediaSources = feature('mediaSources', () => {
    const { createMediaSources, SOURCES } = require('./media-sources.cjs');
    const sourceFixture=testing&&process.env.LOWCORD_TEST_MEDIA_SOURCES==='1';
    const sourceFixtureURL=async value=>{if(new URL(value).origin!==testURL.origin)throw new Error('Invalid fixture URL');return value;};
    return createMediaSources({
        storageFile:join(userData,'media-source-pages.json'),
        ...(sourceFixture?{
            sources:SOURCES.map(source=>({...source,home:`${testURL.origin}/source-browser?source=${source.id}`})),
            allowNavigation:(_source,value)=>{try{return new URL(value).origin===testURL.origin;}catch{return false;}},
            files:require('./media-source-files.cjs').createSourceFiles({validateURL:sourceFixtureURL}),validateURL:sourceFixtureURL,
        }:{}),
        onEvent:(owner,value)=>{if(!owner.isDestroyed()&&trusted(owner.getURL()))owner.send('lowcord:media-source',value);},
    });
});
const traces = feature('traces', () => require('./traces.cjs').createTraces({ file: join(userData, 'leave-no-trace.json'),
    sessions: () => [session.defaultSession, ...accounts.filter(account => account.id !== 'main').map(account => session.fromPartition(`persist:${account.id}`)), redditSession(),
        ...accounts.flatMap(account => require('./media-sources.cjs').SOURCES.map(source => session.fromPartition(`persist:orbitcord-source-${account.id}-${source.id}`)))],
    windows: () => [...discordWindows.values()].map(({ window }) => ({ window, session: window.webContents.session })) }));
let nativeMedia;
const getNativeMedia = () => {
    if (!nativeMedia) {
        nativeMedia = require('./native-media.cjs');
        nativeMedia.configure(backend.executable);
    }
    return nativeMedia;
};
// Work a window started ends with it. Unloaded backends have none.
const cancelFeatures = id => {
    features.redgifs?.cancel(id); features.reddit?.cancel(id);
    void features.videoAttachments?.cancel(id); void features.mediaSources?.cancel(id);
};

const accountsFile = join(userData, 'accounts.json');
const accountId = /^account-\d{1,6}$/;
const labelText = value => typeof value === 'string' && value.trim() ? value.trim().slice(0, 100) : null;
function readAccounts() {
    const list = [{ id: 'main', label: null }];
    let saved;
    try { saved = JSON.parse(readFileSync(accountsFile, 'utf8')).accounts; } catch {}
    for (const entry of Array.isArray(saved) ? saved : []) {
        if (entry?.id === 'main') list[0].label = labelText(entry.label);
        else if (accountId.test(entry?.id) && !list.some(account => account.id === entry.id)) list.push({ id: entry.id, label: labelText(entry.label) });
    }
    return list;
}
const accounts = readAccounts();
const saveAccounts = () => {
    try { writeFileSync(accountsFile, JSON.stringify({ accounts })); } catch (error) { console.error('[lowcord]', error.message); }
};
const accountName = account => account.label ?? (account.id === 'main' ? 'Main account' : `Account ${accounts.indexOf(account) + 1}`);
const windowFor = account => [...discordWindows.values()].find(record => record.account === account && !record.window.isDestroyed());
const windowTitle = record => accounts.length > 1 ? `OrbitCord · ${accountName(record.account)}` : 'OrbitCord';
const accountList = record => accounts.map(account => ({ id: account.id, name: accountName(account), main: account.id === 'main',
    current: record?.account === account, open: Boolean(windowFor(account)) }));
// Window titles, the tray, the app menu and open Accounts pages follow the list.
function accountsChanged() {
    for (const record of discordWindows.values()) {
        if (record.window.isDestroyed()) continue;
        record.window.setTitle(windowTitle(record));
        if (trusted(record.window.webContents.getURL())) record.window.webContents.send('lowcord:accounts-changed', accountList(record));
    }
    tray?.setContextMenu(trayMenu());
    Menu.setApplicationMenu(appMenu());
}
function openAccount(account) {
    const record = windowFor(account);
    if (record) { showWindow(record.window); return Promise.resolve(); }
    // Two quick clicks must not open the same profile twice.
    if (!openingAccounts.has(account)) openingAccounts.set(account, createDiscordWindow(account)
        .catch(error => console.error('[lowcord] Account window:', error.message))
        .finally(() => openingAccounts.delete(account)));
    return openingAccounts.get(account);
}
function newAccount(label = null) {
    const next = Math.max(0, ...accounts.map(account => Number(account.id.slice(8)) || 0)) + 1;
    const account = { id: `account-${next}`, label };
    accounts.push(account);
    saveAccounts();
    accountsChanged();
    return openAccount(account);
}
async function removeAccount(account, parent) {
    const { response } = await dialog.showMessageBox(parent, {
        type: 'warning', title: 'Remove account',
        message: `Remove ${accountName(account)} from OrbitCord?`,
        detail: 'Its window closes and OrbitCord signs it out on this computer. Your Discord account is not affected.',
        buttons: ['Remove', 'Cancel'], defaultId: 1, cancelId: 1,
    });
    if (response !== 0 || !accounts.includes(account)) return false;
    windowFor(account)?.window.destroy();
    accounts.splice(accounts.indexOf(account), 1);
    saveAccounts();
    accountsChanged();
    const ses = session.fromPartition(`persist:${account.id}`);
    await Promise.all([ses.clearStorageData(), ses.clearCache()]).catch(error => console.error('[lowcord]', error.message));
    return true;
}
// The App lock shortcut, as privacy.js stores it ("Mod+Shift+L"; Mod is
// Command on macOS, Ctrl elsewhere). Matched in before-input-event, which runs
// before Discord's own key handling could swallow it, and shown in the menu.
function lockShortcutMatcher(value) {
    const match = typeof value === 'string' && /^(Mod\+)?(Ctrl\+)?(Alt\+)?(Shift\+)?([A-Z0-9]|F(?:[1-9]|1[0-2]))$/.exec(value);
    if (!match) return null;
    const [, mod, ctrl, alt, shift, key] = match, mac = process.platform === 'darwin';
    if ((ctrl && !mac) || (!mod && !ctrl && !alt && !key.startsWith('F'))) return null;
    const code = /^[A-Z]$/.test(key) ? `Key${key}` : /^\d$/.test(key) ? `Digit${key}` : key;
    return input => input.type === 'keyDown' && input.code === code && Boolean(input.shift) === Boolean(shift) && Boolean(input.alt) === Boolean(alt)
        && (mac ? Boolean(input.meta) === Boolean(mod) && Boolean(input.control) === Boolean(ctrl) : Boolean(input.control) === Boolean(mod) && !input.meta);
}
const lockAccelerator = value => value ? value.replace('Mod', 'CmdOrCtrl') : undefined;
// Locks every account window that has App lock on; only the window in front
// explains how to turn it on.
const lockAll = () => {
    const focused = (BrowserWindow.getFocusedWindow() ?? mainWindow)?.webContents;
    eachTrustedWindow(contents => void contents.executeJavaScript(`window.Lowcord?.privacy?.lockNow?.(${contents === focused})`).catch(() => {}));
};
const trayMenu = () => Menu.buildFromTemplate([
    ...(accounts.length > 1 ? accounts.map(account => ({ label: accountName(account), click: () => void openAccount(account) }))
        : [{ label: 'Show OrbitCord', click: show }]),
    { label: 'New account window', click: () => void newAccount() },
    { label: 'Lock OrbitCord', click: lockAll },
    { type: 'separator' },
    { label: 'OrbitCord Settings', click: () => { show(); void mainWindow?.webContents.executeJavaScript('window.__lowcordOpenSettings?.()'); } },
    { type: 'separator' }, { label: 'Quit', click: () => app.quit() },
]);
const appMenu = () => Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ label: 'OrbitCord', submenu: [{ role: 'about' }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' }] }] : []),
    { label: 'File', submenu: [
        { label: 'New account window', accelerator: 'CmdOrCtrl+Shift+A', click: () => void newAccount() },
        // The key itself is matched in before-input-event; the menu only shows it.
        { label: 'Lock OrbitCord', accelerator: lockAccelerator(mainWindow && recordFor(mainWindow.webContents)?.privacy?.lockShortcut), registerAccelerator: false, click: lockAll },
        ...(accounts.length > 1 ? [{ type: 'separator' }, ...accounts.map(account => ({ label: accountName(account), click: () => void openAccount(account) }))] : []),
    ] },
    { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' },
]);
const eachTrustedWindow = callback => {
    for (const record of discordWindows.values()) {
        if (!record.window.isDestroyed() && trusted(record.window.webContents.getURL())) callback(record.window.webContents);
    }
};
let notifiedMacVersion;
async function checkForMacUpdates() {
    const state = await updates().check();
    if (state.status !== 'available' || state.version === notifiedMacVersion || !mainWindow || mainWindow.isDestroyed()) return;
    notifiedMacVersion = state.version;
    const result = await dialog.showMessageBox(mainWindow, {
        type: 'info', title: 'OrbitCord update available',
        message: `OrbitCord ${state.version} is ready to download.`,
        detail: 'Download the Mac installer, then open it to replace OrbitCord in Applications.',
        buttons: ['Download update', 'Later'], defaultId: 0, cancelId: 1,
    });
    if (result.response !== 0) return;
    const downloaded = await updates().download();
    if (downloaded.status === 'error') {
        dialog.showErrorBox('OrbitCord update failed', downloaded.error);
        return;
    }
    if (downloaded.status !== 'downloaded' || !mainWindow || mainWindow.isDestroyed()) return;
    const install = await dialog.showMessageBox(mainWindow, {
        type: 'info', title: 'OrbitCord update ready',
        message: `OrbitCord ${downloaded.version} has downloaded.`,
        detail: 'Open the installer, quit OrbitCord, and drag the new app to Applications to replace the old version.',
        buttons: ['Open installer', 'Later'], defaultId: 0, cancelId: 1,
    });
    if (install.response === 0) await updates().install();
}
function initializeUpdater() {
    if (autoUpdater) return;
    autoUpdater = require('electron-updater').autoUpdater;
    autoUpdater.on('error', updateFailed);
    autoUpdater.on('update-downloaded', ({ version }) => {
        if (typeof version !== 'string' || !version || downloadedUpdate === version) return;
        downloadedUpdate = version;
        updateDismissed = updateRestarting = false;
        updateError = null;
        publishUpdateNotice();
    });
}
function startUpdater() {
    if (process.platform === 'win32') updates().initialize();
    const check = () => void (process.platform === 'darwin' ? checkForMacUpdates() : updates().check()).catch(error =>
        console.error('[lowcord] Update check failed:', error.message));
    setTimeout(check, 10_000).unref();
    setInterval(check, 24 * 60 * 60 * 1000).unref();
}
const updateNoticeState = () => downloadedUpdate && !updateDismissed
    ? { version: downloadedUpdate, restarting: updateRestarting, error: updateError } : null;
const publishUpdateNotice = () => eachTrustedWindow(contents => contents.send('lowcord:update-state', updateNoticeState()));
const updateFailed = error => {
    console.error('[lowcord] Update failed:', error.message);
    if (!updateRestarting) return;
    updateRestarting = false;
    updateError = 'Could not restart. Try again, or quit OrbitCord to install.';
    publishUpdateNotice();
};
const updates = feature('updates', () => {
    const { createUpdateController, latestRelease, macAsset, downloadMacInstaller } = require('./updates.cjs');
    return createUpdateController({
        currentVersion: app.getVersion(), platform: process.platform, packaged: app.isPackaged,
        getUpdater: () => { initializeUpdater(); return autoUpdater; },
        getRelease: () => latestRelease(net.fetch),
        downloadInstaller: (release, onProgress) => downloadMacInstaller({
            fetch: net.fetch, directory: join(userData, 'updates'), asset: macAsset(release, process.arch), onProgress,
        }),
        openInstaller: path => shell.openPath(path),
        publish: state => eachTrustedWindow(contents => contents.send('lowcord:updates-status', state)),
    });
});
// Window bounds are saved per account; the main window keeps its old file.
const stateAccount = account => account.id === 'main' ? {} : { account: account.id };
const saveState = record => {
    clearTimeout(record.stateTimer);
    if (record.window.isDestroyed()) return Promise.resolve();
    return backend.call('save_window_state', { ...stateAccount(record.account), ...record.window.getNormalBounds(), maximized: record.window.isMaximized() });
};
const scheduleState = record => {
    clearTimeout(record.stateTimer);
    record.stateTimer = setTimeout(() => saveState(record).catch(error => console.error('[lowcord]', error.message)), 300);
};
const saveAllStates = () => Promise.all([...discordWindows.values()].map(saveState));
const sendToDiscord = (channel, value) => {
    for (const { window } of discordWindows.values()) {
        if (!window.isDestroyed() && trusted(window.webContents.getURL())) window.webContents.send(channel, value);
    }
};
// The Dock/taskbar badge counts unread messages across every account.
const updateBadge = () => app.setBadgeCount([...discordWindows.values()].reduce((total, record) => total + record.badge, 0));

const appIcons = ['default', 'candy', 'champagne', 'graphite', 'midnight', 'sun', 'ember', 'fjord', 'marine', 'scarlet'];
let windowsIconUpdate = Promise.resolve();
const iconPath = (id, dock) => join(__dirname, '..', 'src-tauri', 'icons', 'app', `${id}${dock ? '-dock' : ''}.png`);
function readAppIcon() {
    try {
        const { icon } = JSON.parse(readFileSync(join(userData, 'app-icon.json'), 'utf8'));
        if (appIcons.includes(icon)) return icon;
    } catch {}
    return 'default';
}
// Changes the live dock/taskbar/window icon. Windows pins need their own icon
// resource updated too, and macOS shows the bundle's icon once the app quits.
function applyAppIcon(id, changed) {
    if (process.platform === 'darwin') {
        app.dock.setIcon(nativeImage.createFromPath(iconPath(id, true)));
        if (app.isPackaged && !testing) require('./mac-icon.cjs').applyMacBundleIcon(id === 'default' ? null : iconPath(id, true),
            { executable: process.execPath, userData, changed }).catch(error => console.error('[lowcord] Bundle icon:', error.message));
    }
    else if (process.platform === 'win32') {
        // Finish each shell refresh before applying the next selection. A fast
        // series of clicks must leave every surface on the last selected icon.
        windowsIconUpdate = windowsIconUpdate.catch(() => {}).then(async () => {
            if (mainWindow) await require('./windows-icon.cjs').applyWindowsIcon(mainWindow, iconPath(id), {
                userData, nativeImage, shell: require('electron').shell, appData: app.getPath('appData'),
                desktop: app.getPath('desktop'), programData: process.env.ProgramData, publicDirectory: process.env.PUBLIC,
                executable: process.execPath, packaged: app.isPackaged && !testing, tray,
            });
            for (const record of discordWindows.values()) {
                if (record.window !== mainWindow && !record.window.isDestroyed()) record.window.setIcon(windowIcon(id));
            }
        });
        return windowsIconUpdate;
    }
    else for (const record of discordWindows.values()) if (!record.window.isDestroyed()) record.window.setIcon(windowIcon(id));
}
const windowIcon = id => nativeImage.createFromPath(process.platform === 'win32'
    ? require('./windows-icon.cjs').windowsIconPath(iconPath(id), userData, nativeImage) : iconPath(id));

const permitted = new Set(['media', 'notifications', 'clipboard-sanitized-write', 'display-capture', 'speaker-selection']);
// Session-wide handlers, installed once per account session. Each one looks
// up the window that owns the request, so a reopened account window reuses them.
function configureSession(ses) {
    if (configuredSessions.has(ses)) return;
    configuredSessions.add(ses);
    ses.on('will-download', (_event, item, contents) => {
        const record = recordFor(contents);
        if (!record || record.privacy?.inspector === false) return;
        item.once('done', async (_event, state) => {
            if (state !== 'completed' || !recordFor(contents) || record.privacy?.inspector === false) return;
            let report;
            try { report = await require('./privacy-files.cjs').inspectPath(item.getSavePath(), item.getFilename()); }
            catch { report = { status: 'uninspectable', reasons: ['Unable to inspect this download.'], entries: [], note: 'Not an antivirus scan.' }; }
            if (!recordFor(contents)) return;
            contents.send('lowcord:attachment-inspection', { name: item.getFilename(), ...report });
            // Only concrete risks interrupt with a dialog; the page notes the rest.
            if (report.status !== 'warning') return;
            // No automatic open action. Inspection never extracts the download,
            // changes its native Save As path or removes OS quarantine metadata.
            const printable = value => String(value).replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, '\uFFFD');
            const result = await dialog.showMessageBox(record.window, { type: 'warning',
                title: 'Attachment inspection', message: 'This download needs care',
                detail: [printable(item.getFilename()), ...report.reasons, ...report.entries.slice(0, 8).map(printable), report.note].join('\n\n'),
                buttons: ['Close', 'Show in folder'], defaultId: 0, cancelId: 0, noLink: true }).catch(() => ({ response: 0 }));
            if (result.response === 1) shell.showItemInFolder(item.getSavePath());
        });
    });
    // Set the browser identity before creating WebContents: session changes
    // do not update an existing window's navigator.userAgent.
    ses.setUserAgent(ses.getUserAgent().replace(/\s(?:Electron|Lowcord|Datcord|OrbitCord)\/[\w.-]+/gi, ''));
    ses.protocol.handle(mediaScheme, request => {
        const host = new URL(request.url).hostname;
        return host === 'redgifs' ? redgifs().serve(request) : host === 'reddit' ? reddit().serve(request) : host === 'sources' ? mediaSources().serve(request) : socialPosts().serve(request);
    });
    // Discord delegates fullscreen to cross-origin video players through its
    // iframe policy. Chromium still requires that delegation and a user gesture;
    // requiring the player's URL to be discord.com makes its button do nothing.
    // Device/capture and other permissions remain restricted to Discord's origin.
    const allowsPermission = (contents, permission, requestingUrl) =>
        Boolean(recordFor(contents)) && contents.session === ses && trusted(contents.getURL())
        && (permission === 'fullscreen' || (trusted(requestingUrl) && permitted.has(permission)));
    // Full-quality images: send attachment previews to the original file. Only
    // images are touched; the switch lives on the window's embed preferences.
    ses.webRequest.onBeforeRequest({ urls: ['https://media.discordapp.net/attachments/*'] }, (details, callback) => {
        const redirectURL = details.method === 'GET' && details.resourceType === 'image'
            && recordFor(details.webContents)?.embedPlugins.fullQualityImages ? require('./remote-fetch.cjs').fullQualityUrl(details.url) : null;
        callback(redirectURL ? { redirectURL } : {});
    });
    ses.setPermissionRequestHandler((contents, permission, callback, details) =>
        callback(allowsPermission(contents, permission, details.requestingUrl)));
    ses.setPermissionCheckHandler((contents, permission, origin) =>
        allowsPermission(contents, permission, origin));
    const sessionWindow = () => [...discordWindows.values()].find(record =>
        !record.window.isDestroyed() && record.window.webContents.session === ses)?.window;
    // OrbitCord's own picker (electron/screen-picker.cjs): thumbnails, and
    // system sound on Windows and macOS 14.2+. macOS's system picker can't
    // share sound, so it is not used.
    ses.setDisplayMediaRequestHandler(async (request, callback) => {
        const window = sessionWindow();
        if (!window || request.frame !== window.webContents.mainFrame || !trusted(request.securityOrigin)) { callback({}); return; }
        try {
            const choice = await require('./screen-picker.cjs').pick({ parent: window, audioRequested: request.audioRequested });
            callback(choice ? { video: choice.source, ...(choice.audio ? { audio: 'loopback' } : {}) } : {});
        } catch (error) { console.error('[lowcord] Screen share:', error.message); callback({}); }
    });
    // A security key holding several Discord passkeys asks which one to use.
    ses.on('select-webauthn-account', (_event, details, callback) => {
        let answered = false;
        const answer = id => { if (!answered) { answered = true; callback(id); } };
        const window = sessionWindow();
        if (!window || !trusted(`https://${details.relyingPartyId}`) || !details.accounts.length) { answer(); return; }
        Menu.buildFromTemplate([
            ...details.accounts.map(account => ({ label: account.displayName || account.name || 'Passkey',
                click: () => answer(account.credentialId) })),
            { type: 'separator' }, { label: 'Cancel', click: () => answer() },
        ]).popup({ window, callback: () => setTimeout(answer) });
    });
}

// Opens one Discord window for an account. Only the main window hides to the
// tray; extra account windows are destroyed on close to free their memory.
let initialWindowState;
async function createDiscordWindow(account) {
    const main = account.id === 'main';
    const ses = main ? session.defaultSession : session.fromPartition(`persist:${account.id}`);
    configureSession(ses);
    const pendingState = main && initialWindowState ? initialWindowState : null;
    if (pendingState) initialWindowState = null;
    const saved = await (pendingState ?? backend.call('get_window_state', main ? null : stateAccount(account)).catch(() => null));
    const onScreen = saved && screen.getAllDisplays().some(({ workArea }) =>
        saved.x + saved.width > workArea.x + 64 && saved.x < workArea.x + workArea.width - 64
        && saved.y + saved.height > workArea.y + 64 && saved.y < workArea.y + workArea.height - 64);
    // A new account window opens offset from the window in front.
    const front = !main && !onScreen ? (BrowserWindow.getFocusedWindow() ?? mainWindow) : null;
    const cascade = front && !front.isDestroyed() ? (({ x, y, width, height }) => ({ x: x + 32, y: y + 32, width, height }))(front.getNormalBounds()) : null;
    const window = new BrowserWindow({
        ...(onScreen ? { x: saved.x, y: saved.y, width: saved.width, height: saved.height } : cascade ?? { width: 1280, height: 800 }),
        minWidth: 520, minHeight: 400, title: 'OrbitCord', backgroundColor: '#313338', show: !testing && process.platform !== 'win32',
        icon: join(__dirname, '..', 'src-tauri', 'icons', '128x128.png'), autoHideMenuBar: true,
        webPreferences: {
            session: ses, preload: join(__dirname, '..', '.lowcord', 'preload.cjs'), sandbox: true,
            contextIsolation: true, nodeIntegration: false, webSecurity: true, spellcheck: true,
        },
    });
    const contents = window.webContents;
    const id = contents.id;
    contents.on('did-start-navigation', details => {
        if (details.isMainFrame && !details.isInPlace) cancelFeatures(id);
    });
    contents.on('render-process-gone', () => cancelFeatures(id));
    contents.on('before-input-event', (event, input) => {
        if (discordWindows.get(id)?.lockMatch?.(input)) { event.preventDefault(); lockAll(); return; }
        // Handled here, before the window menu's Close shortcut can see it.
        if (input.type === 'keyDown' && !input.isAutoRepeat && input.key.toLowerCase() === 'w' && !input.alt && !input.shift
            && (process.platform === 'darwin' ? input.meta && !input.control : input.control && !input.meta)
            && discordWindows.get(id)?.tabsCloseable) { event.preventDefault(); contents.send('lowcord:close-tab'); }
    });
    const record = { account, window, badge: 0, stateTimer: undefined,
        embedPlugins: setupEmbedPlugins(contents),
        // LOWCORD_FAST_SLEEP counts sleep delays in seconds for manual testing.
        background: createBackgroundSaver({ window, userData, trusted,
            minute: dev && process.env.LOWCORD_FAST_SLEEP === '1' ? 1000 : 60_000,
            setPriority: (pid, background) => backend.call('process_priority', { pid, background }) }) };
    discordWindows.set(id, record);
    if (main) mainWindow = window;
    window.setTitle(windowTitle(record));
    const deferMacIcon = main && process.platform === 'darwin';
    if (main && !deferMacIcon) await applyAppIcon(readAppIcon());
    else if (!main && process.platform !== 'darwin') window.setIcon(windowIcon(readAppIcon()));
    if (saved?.maximized && onScreen) window.maximize();
    // Let Explorer see the selected icon and updated launch shortcuts before
    // it creates the taskbar button. Showing first can cache the default icon.
    if (!testing && process.platform === 'win32') window.show();
    contents.setWindowOpenHandler(({ url }) => { void openExternal(url); return { action: 'deny' }; });
    contents.on('will-navigate', (event, url) => {
        if (!trusted(url)) { event.preventDefault(); void openExternal(url); }
    });
    contents.on('will-attach-webview', event => event.preventDefault());
    contents.on('context-menu', async (_event, params) => {
        // Embedded players live in their own frames, outside the chat hover
        // control's DOM. A native user action can request PiP in that frame
        // without exposing Lowcord's bridge to third-party content.
        if (params.mediaType === 'video' && params.frame && trusted(params.pageURL)) {
            const frame = params.frame;
            try {
                const embedded = frame !== contents.mainFrame;
                // Timeline actions join Discord's existing message menu.
                if (!embedded && (!Number.isInteger(params.x) || !Number.isInteger(params.y)
                    || !await contents.executeJavaScript(`Boolean(document.elementFromPoint(${params.x}, ${params.y})?.closest('[role="dialog"]'))`))) return;
                const enabled = await contents.executeJavaScript('window.Lowcord?.extensions.state || {}');
                if (contents.isDestroyed() || contents.getURL() !== params.pageURL || frame.detached) return;
                const items = [];
                const source = mediaDownloadUrl(params.srcURL);
                if (enabled.downloadVideos && source) items.push({ label: 'Download video…', click: () => {
                    if (!contents.isDestroyed()) contents.downloadURL(source);
                } });
                if (embedded && enabled.pictureInPicture) items.push({ label: params.mediaFlags.isShowingPictureInPicture ? 'Exit picture-in-picture' : 'Picture-in-picture',
                    click: () => {
                        if (contents.isDestroyed() || frame.detached) return;
                        void frame.executeJavaScript(`(async () => {
                            if (document.pictureInPictureElement) { await document.exitPictureInPicture(); return; }
                            const source = ${JSON.stringify(params.srcURL)};
                            const video = [...document.querySelectorAll('video')].find(video => video.currentSrc === source || video.src === source);
                            if (!video || !video.videoWidth) return;
                            const disabled = video.disablePictureInPicture;
                            const restore = () => { video.removeEventListener('leavepictureinpicture', restore); video.disablePictureInPicture = disabled; };
                            video.addEventListener('leavepictureinpicture', restore, { once: true });
                            video.disablePictureInPicture = false;
                            try { await video.requestPictureInPicture(); } catch (error) { restore(); throw error; }
                        })()`, true).catch(error => console.error('[lowcord] Embedded picture-in-picture:', error.message));
                    } });
                if (items.length) Menu.buildFromTemplate(items).popup({ window });
            } catch (error) { if (!contents.isDestroyed()) console.error('[lowcord] Embedded video menu:', error.message); }
            return;
        }
        // Discord handles its own menus; Electron has no default one for text,
        // so text fields and selections get a native edit menu.
        if ((params.isEditable || params.selectionText) && params.frame === contents.mainFrame && trusted(params.pageURL)) {
            const { editFlags, isEditable, misspelledWord, dictionarySuggestions } = params;
            const edit = (label, action, enabled) => ({ label, enabled,
                click: () => { if (!contents.isDestroyed()) contents[action](); } });
            Menu.buildFromTemplate([
                ...(isEditable && misspelledWord ? [
                    ...dictionarySuggestions.slice(0, 5).map(word => ({ label: word,
                        click: () => { if (!contents.isDestroyed()) contents.replaceMisspelling(word); } })),
                    ...(dictionarySuggestions.length ? [] : [{ label: 'No suggestions', enabled: false }]),
                    { label: 'Add to dictionary', click: () => ses.addWordToSpellCheckerDictionary(misspelledWord) },
                    { type: 'separator' },
                ] : []),
                ...(isEditable ? [edit('Cut', 'cut', editFlags.canCut)] : []),
                edit('Copy', 'copy', editFlags.canCopy),
                ...(isEditable ? [edit('Paste', 'paste', editFlags.canPaste),
                    edit('Paste and Match Style', 'pasteAndMatchStyle', editFlags.canPaste)] : []),
                { type: 'separator' }, edit('Select All', 'selectAll', editFlags.canSelectAll),
            ]).popup({ window });
            return;
        }
        if (params.mediaType !== 'image' || !params.hasImageContents || !params.srcURL
            || params.frame !== contents.mainFrame || !trusted(params.pageURL)
            || !Number.isInteger(params.x) || !Number.isInteger(params.y)) return;
        try {
            const protocol = new URL(params.srcURL).protocol;
            if (!['https:', 'http:', 'blob:', 'data:'].includes(protocol)) return;
            // Discord keeps its own context menus in the timeline. Only add
            // native image actions inside an opened media/profile dialog.
            const inViewer = await contents.executeJavaScript(
                `Boolean(document.elementFromPoint(${params.x}, ${params.y})?.closest('[role="dialog"]'))`);
            if (!inViewer || contents.isDestroyed() || contents.getURL() !== params.pageURL) return;
            Menu.buildFromTemplate([
                { label: 'Copy image', click: () => {
                    if (!contents.isDestroyed()) contents.copyImageAt(params.x, params.y);
                } },
                { label: 'Save image…', click: () => {
                    // Chromium uses the existing session and a native Save As
                    // dialog, keeping the original file rather than a screenshot.
                    if (!contents.isDestroyed()) contents.downloadURL(params.srcURL);
                } },
            ]).popup({ window });
        } catch (error) {
            if (!contents.isDestroyed()) console.error('[lowcord] Image menu:', error.message);
        }
    });
    contents.on('page-title-updated', event => { event.preventDefault(); window.setTitle(windowTitle(record)); });
    contents.on('console-message', details => {
        if (details.level === 'error') console.error('[page]', details.message.slice(0, 600));
    });
    window.on('focus', () => { lastFocused = record; });
    window.on('close', event => {
        if (main && !quitting && !testing) { event.preventDefault(); window.hide(); void saveState(record).catch(console.error); }
        else if (!main) void saveState(record).catch(console.error);
    });
    window.on('closed', () => {
        cancelFeatures(id);
        clearTimeout(record.stateTimer);
        discordWindows.delete(id);
        if (window === mainWindow) mainWindow = null;
        if (lastFocused === record) lastFocused = undefined;
        updateBadge();
        if (!quitting) accountsChanged();
    });
    for (const event of ['resize', 'move', 'maximize', 'unmaximize']) window.on(event, () => scheduleState(record));
    if (!main) accountsChanged();
    const loading = window.loadURL(testing ? testURL.href : 'https://discord.com/channels/@me');
    if (deferMacIcon) applyAppIcon(readAppIcon());
    await loading;
    return record;
}

function registerIpc() {
    const gifOwners = new Map();
    ipcMain.handle('lowcord:media-process', async (event, op, args = {}, bytes) => {
        assertSender(event);
        const media = getNativeMedia().service();
        if (!args || typeof args !== 'object') throw new Error('Invalid media arguments');
        if (bytes !== undefined && (!(bytes instanceof Uint8Array || bytes instanceof Uint8ClampedArray) || bytes.byteLength > 16 * 1024 * 1024)) throw new Error('Invalid media bytes');
        if (op === 'gif_new') {
            if ([...gifOwners.values()].some(entry => entry.owner === event.sender.id)) throw new Error('GIF encoder busy');
            const result = await media.call(op, {width:args.width,height:args.height,fps:args.fps});
            const nativeHandle = result.value;
            const handle = require('node:crypto').randomBytes(18).toString('hex');
            if (event.sender.isDestroyed()) { await media.call('gif_close',{handle:nativeHandle}); throw new Error('Window closed'); }
            gifOwners.set(handle,{owner:event.sender.id,media,handle:nativeHandle});
            const cleanup = () => { gifCleanups.delete(handle); if(gifOwners.delete(handle)) void media.call('gif_close',{handle:nativeHandle}).catch(()=>{}); };
            event.sender.once('destroyed',cleanup);
            // Remove the lifecycle listener as soon as this conversion ends.
            gifCleanups.set(handle,()=>event.sender.removeListener('destroyed',cleanup));
            return handle;
        }
        if (!['gif_sample','gif_start','gif_frame','gif_close'].includes(op) || gifOwners.get(args.handle)?.owner !== event.sender.id) throw new Error('Expired GIF encoder');
        try {
            const entry = gifOwners.get(args.handle);
            const result = await entry.media.call(op,{handle:entry.handle,index:args.index},bytes);
            return op === 'gif_sample' || op === 'gif_close' ? null : result.bytes;
        } finally {
            if(op === 'gif_close') {gifOwners.delete(args.handle);gifCleanups.get(args.handle)?.();gifCleanups.delete(args.handle);}
        }
    });
    const gifCleanups = new Map();
    let sanitizing = 0;
    ipcMain.handle('lowcord:sanitize-image', async (event, bytes) => {
        const record = assertSender(event);
        if (!(bytes instanceof Uint8Array) || bytes.byteLength > 64 * 1024 * 1024 || !bytes.byteLength)
            throw new Error('Invalid image or image larger than 64 MiB');
        if (sanitizing >= 2 || record.sanitizing) throw new Error('Image preparation is busy. Try again.');
        record.sanitizing = true; sanitizing++;
        const controller = new AbortController();
        const cancel = () => controller.abort(new Error('Window closed'));
        event.sender.once('destroyed', cancel);
        try {
            return await require('./native-image.cjs').sanitizeNativeImage(backend.executable, bytes, { signal: controller.signal });
        } finally {
            event.sender.removeListener('destroyed', cancel);
            record.sanitizing = false; sanitizing--;
        }
    });
    ipcMain.handle('lowcord:privacy-preferences', (event, value) => {
        const record = assertSender(event);
        if (!value || typeof value.inspector !== 'boolean') throw new Error('Invalid privacy preferences');
        const lockShortcut = value.lockShortcut === undefined ? '' : value.lockShortcut;
        const lockMatch = lockShortcut === '' ? null : lockShortcutMatcher(lockShortcut);
        if (lockShortcut !== '' && !lockMatch) throw new Error('Invalid lock shortcut');
        record.lockMatch = lockMatch;
        const menuChanged = record.privacy?.lockShortcut !== lockShortcut && record.window === mainWindow;
        record.privacy = { inspector: value.inspector, lockShortcut };
        if (menuChanged) Menu.setApplicationMenu(appMenu());
        return record.privacy;
    });
    ipcMain.handle('lowcord:traces', async (event, action, value) => {
        const { window } = assertSender(event);
        if (action === 'status') return traces().status();
        if (action === 'clear') { await traces().clearCache(); return traces().status(); }
        if (action !== 'set' || !value) throw new Error('Unknown action');
        // The settings bridge is visible to Discord's main world, so signing
        // out on every quit is only turned on from a native confirmation.
        if (value.signOut === true && !traces().settings.signOut) {
            const { response } = await dialog.showMessageBox(window, {
                type: 'warning', title: 'Sign out when quitting',
                message: 'Sign out of Discord every time OrbitCord quits?',
                detail: 'You will need your password, and possibly a security code, each time you open OrbitCord. Accounts without an open window also lose their OrbitCord settings.',
                buttons: ['Sign out when quitting', 'Cancel'], defaultId: 1, cancelId: 1,
            });
            if (response !== 0) return traces().status();
        }
        await traces().set(value);
        return traces().status();
    });
    ipcMain.handle('lowcord:download-dropped-image', async (event, url, kind) => {
        assertSender(event);
        try { return await require('./image-drop.cjs').downloadImage(url, { fetchPage: (url, init) => net.fetch(url, init),
            kind: kind === 'file' ? 'file' : undefined }); }
        catch (error) { return { error: error.code ?? 'download-failed' }; }
    });
    // Edit-on-paste: the page arms its editor, then asks for a real paste,
    // because the shortcut's own paste-and-match-style carries text only.
    ipcMain.handle('lowcord:paste', (event, plain) => {
        assertSender(event);
        if (plain === true) event.sender.pasteAndMatchStyle(); else event.sender.paste();
    });
    ipcMain.handle('lowcord:app-icon', async (event, id) => {
        assertSender(event);
        if (id === undefined) return readAppIcon();
        if (id === 'previews') return Object.fromEntries(appIcons.map(name =>
            [name, nativeImage.createFromPath(iconPath(name)).resize({ width: 160, height: 160, quality: 'best' }).toDataURL()]));
        if (!appIcons.includes(id)) throw new Error('Unknown icon');
        await applyAppIcon(id, true);
        try { writeFileSync(join(userData, 'app-icon.json'), JSON.stringify({ icon: id })); } catch (error) { console.error('[lowcord]', error.message); }
        return id;
    });
    ipcMain.handle('lowcord:notify', (event, title, body) => {
        const record = assertSender(event);
        // With several accounts, a notification names the one it came from.
        if (accounts.length > 1 && typeof title === 'string') title = `${title.slice(0, 150)} · ${accountName(record.account).slice(0, 100)}`;
        return backend.call('notify', { title, body });
    });
    ipcMain.handle('lowcord:log', (event, message) => { assertSender(event); return backend.call('log', { message }); });
    ipcMain.handle('lowcord:open-external', (event, url) => { assertSender(event); return backend.call('open_external', { url }); });
    ipcMain.handle('lowcord:download-media', (event, value) => {
        assertSender(event);
        const url = mediaDownloadUrl(value);
        if (!url) throw new Error('This video does not expose a downloadable media file.');
        event.sender.downloadURL(url);
    });
    ipcMain.handle('lowcord:embed-preferences', (event, settings) => { assertSender(event).embedPlugins.set(settings); });
    ipcMain.handle('lowcord:spellcheck', (event, settings) => {
        assertSender(event);
        return require('./spellcheck.cjs').applySpellcheck(event.sender.session, settings, { preferred: app.getPreferredSystemLanguages() });
    });
    ipcMain.handle('lowcord:fetch-remote', (event, url, options) => {
        assertSender(event);
        return require('./remote-fetch.cjs').fetchRemote(url, options, (target, init) => net.fetch(target, init));
    });
    ipcMain.handle('lowcord:touch-id-available', event => {
        assertSender(event);
        return process.platform === 'darwin' && systemPreferences.canPromptTouchID();
    });
    ipcMain.handle('lowcord:touch-id', async (event, reason) => {
        assertSender(event);
        if (process.platform !== 'darwin' || !systemPreferences.canPromptTouchID()) return { ok: false, unavailable: true };
        try { await systemPreferences.promptTouchID(String(reason).slice(0, 120)); return { ok: true }; }
        catch (error) { return { ok: false, error: String(error?.message ?? error).slice(0, 200) }; }
    });
    ipcMain.handle('lowcord:background', (event, settings) => {
        const { background } = assertSender(event);
        if (settings === undefined) return background.get();
        const saved = background.set(settings);
        // The setting is app-wide; other open windows pick it up too.
        for (const record of discordWindows.values()) if (record.background !== background && !record.window.isDestroyed()) record.background.set(saved);
        return saved;
    });
    ipcMain.handle('lowcord:account', (event, name) => {
        const { account } = assertSender(event);
        const label = labelText(name);
        if (!label || typeof name !== 'string' || name.length > 100) throw new Error('Invalid account name');
        if (account.label === label || !accounts.includes(account)) return;
        account.label = label;
        saveAccounts();
        accountsChanged();
    });
    ipcMain.handle('lowcord:accounts', async (event, action, id) => {
        const record = assertSender(event);
        if (action === undefined) return accountList(record);
        if (action === 'new') { void newAccount(); return accountList(record); }
        if (action === 'open-named') {
            // From Discord's Switch Accounts menu: reuse the window signed into
            // that account, or open a new one named after it until login.
            const name = labelText(id?.name);
            if (!name) throw new Error('Invalid account name');
            const existing = accounts.find(account => account.label === name);
            void (existing ? openAccount(existing) : newAccount(name));
            return accountList(record);
        }
        const account = accounts.find(entry => entry.id === id);
        if (!account) throw new Error('Unknown account');
        if (action === 'open') void openAccount(account);
        else if (action === 'remove') {
            if (account.id === 'main') throw new Error('The main account cannot be removed');
            // The settings bridge is visible to Discord's main world, so removal
            // always asks natively first.
            await removeAccount(account, record.window);
        } else throw new Error('Unknown action');
        return accountList(recordFor(event.sender));
    });
    ipcMain.handle('lowcord:resolve-social-link', (event, url, provider) => {
        assertSender(event);
        if (typeof url !== 'string' || url.length > 2048 || typeof provider !== 'string') throw new Error('Invalid link');
        return socialResolver().resolve(url, provider);
    });
    ipcMain.handle('lowcord:social-post', (event, url) => {
        assertSender(event);
        if (typeof url !== 'string' || url.length > 2048) throw new Error('Invalid link');
        return socialPosts().get(url);
    });
    ipcMain.handle('lowcord:social-video', async (event, url, limit, compress) => {
        assertSender(event);
        if (typeof url !== 'string' || url.length > 2048) throw new Error('Invalid link');
        try { return await socialPosts().socialVideo(url, limit, { compress: compress === true }); }
        catch (error) { return { error: error.code ?? 'failed' }; }
    });
    ipcMain.handle('lowcord:social-media', async (event, url, limit, compress, pick) => {
        assertSender(event);
        if (typeof url !== 'string' || url.length > 2048) throw new Error('Invalid link');
        try { return await socialPosts().socialMedia(url, limit, { compress: compress === true, pick: pick ?? null }); }
        catch (error) { return { error: error.code ?? 'failed' }; }
    });
    ipcMain.handle('lowcord:redgifs-search', async (event, query, page, options) => {
        assertSender(event);
        try { return await redgifs().search(event.sender.id, query, page, options); }
        catch (error) { return { error: error.code ?? 'failed' }; }
    });
    ipcMain.handle('lowcord:redgifs-prepare', async (event, key, limit) => {
        assertSender(event);
        try { return await redgifs().prepare(event.sender.id, key, limit); }
        catch (error) { return { error: error.code ?? 'failed' }; }
    });
    ipcMain.handle('lowcord:redgifs-cancel', (event, scope) => { assertSender(event); features.redgifs?.cancel(event.sender.id, scope); });
    ipcMain.handle('lowcord:redgifs-resolve', async (event, id) => {
        assertSender(event);
        try { return await redgifs().resolve(event.sender.id, id); }
        catch (error) { return { error: error.code ?? 'failed' }; }
    });
    ipcMain.handle('lowcord:redgifs-release', (event, handle) => { assertSender(event); return redgifs().release(event.sender.id, handle); });
    ipcMain.handle('lowcord:reddit', async (event, action, ...args) => {
        const record = assertSender(event);
        if (!['account', 'login', 'logout', 'search', 'prepare', 'resolve', 'cancel', 'release'].includes(action)) return { error: 'invalid-action' };
        try {
            if (action === 'login') return { account: await redditLogin(record.window) };
            if (action === 'logout') { await redditSession().clearStorageData(); features.reddit?.signedOut(); return { account: null }; }
            if (action === 'account') return { account: await reddit().account() };
            return await reddit()[action](event.sender.id, ...args) ?? null;
        } catch (error) { return { error: error.code ?? 'failed' }; }
    });
    ipcMain.handle('lowcord:video-compression', async (event, action, ...args) => {
        assertSender(event);
        if (!['begin', 'append', 'finish', 'read', 'cancel'].includes(action)) return { error: 'invalid-action' };
        try { return await videoAttachments()[action](event.sender.id, ...args); }
        catch (error) { return { error: error.code ?? 'failed' }; }
    });
    ipcMain.handle('lowcord:media-sources',async(event,action,...args)=>{
        const record=assertSender(event);
        try{
            if(action==='open')return await mediaSources().open(event.sender,record.account.id,args[0]);
            if(action==='command')return await mediaSources().command(event.sender.id,...args);
            if(action==='read')return await mediaSources().read(event.sender.id,...args);
            if(action==='release')return await mediaSources().release(event.sender.id,...args);
            if(action==='close')return await features.mediaSources?.cancel(event.sender.id);
            return {error:'Unknown media source action'};
        }catch(error){return {error:error.code||error.message||'Could not open media sources'};}
    });
    // Chat screenshots. The page captures only its own window, one visible
    // screenful at a time; files are written only where the user picks.
    ipcMain.handle('lowcord:capture-region', async (event, rect) => {
        const { window } = assertSender(event);
        const [width, height] = window.getContentSize();
        const { x, y, width: w, height: h } = rect ?? {};
        if (![x, y, w, h].every(Number.isInteger) || x < 0 || y < 0 || w < 1 || h < 1) throw new Error('Invalid region');
        // The page measures CSS pixels; capturePage takes window points.
        const zoom = window.webContents.getZoomFactor();
        const region = { x: Math.round(x * zoom), y: Math.round(y * zoom), width: Math.round(w * zoom), height: Math.round(h * zoom) };
        region.width = Math.min(region.width, width - region.x);
        region.height = Math.min(region.height, height - region.y);
        if (region.width < 1 || region.height < 1) throw new Error('Invalid region');
        return (await window.webContents.capturePage(region)).toPNG();
    });
    const capturedImage = bytes => {
        if (!(bytes instanceof Uint8Array) || bytes.length > 256 * 1024 * 1024) throw new Error('Invalid image');
        const image = nativeImage.createFromBuffer(Buffer.from(bytes));
        if (image.isEmpty()) throw new Error('Invalid image');
        return image;
    };
    ipcMain.handle('lowcord:copy-image', async (event, bytes) => {
        assertSender(event);
        capturedImage(bytes);
        await clipboard.write([new ClipboardItem({ 'image/png': new Blob([bytes], { type: 'image/png' }) })]);
    });
    ipcMain.handle('lowcord:save-image', async (event, bytes, name) => {
        const { window } = assertSender(event);
        capturedImage(bytes);
        const fileName = typeof name === 'string' ? name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').trim().slice(0, 80) : '';
        const { canceled, filePath } = await dialog.showSaveDialog(window, {
            title: 'Save chat image', defaultPath: join(app.getPath('pictures'), fileName.endsWith('.png') ? fileName : 'Chat.png'),
            filters: [{ name: 'PNG image', extensions: ['png'] }],
        });
        if (canceled || !filePath) return false;
        await writeFile(filePath, bytes);
        return true;
    });
    ipcMain.handle('lowcord:stitch-images', async (event, frames) => {
        assertSender(event);
        if (!Array.isArray(frames) || !frames.length || frames.length > 64) throw new Error('Invalid image frames');
        const addon = require('./native-addon.cjs').loadAddon();
        if (!addon?.stitchPngVertical) throw new Error('Native stitch unavailable');
        return addon.stitchPngVertical(frames);
    });
    ipcMain.handle('lowcord:edit-image', async (event, bytes, spec) => {
        assertSender(event);
        if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > 64 * 1024 * 1024) throw new Error('Invalid image');
        const addon = require('./native-addon.cjs').loadAddon();
        if (!addon?.editImage) throw new Error('Native edit unavailable');
        return addon.editImage(bytes, JSON.stringify(spec ?? {}));
    });
    ipcMain.handle('lowcord:plan-iso-scrub', (event, bytes) => {
        assertSender(event);
        if (!(bytes instanceof Uint8Array) || bytes.byteLength > 64 * 1024 * 1024) throw new Error('Invalid media bytes');
        const addon = require('./native-addon.cjs').loadAddon();
        if (!addon?.planIsoMediaScrub) throw new Error('Native ISO scrubber unavailable');
        return addon.planIsoMediaScrub(bytes);
    });
    ipcMain.handle('lowcord:zip-parse', (event, bytes, count) => {
        assertSender(event);
        if (!(bytes instanceof Uint8Array) || bytes.byteLength > 8 * 1024 * 1024) throw new Error('Invalid zip directory');
        const addon = require('./native-addon.cjs').loadAddon();
        if (!addon?.zipParseEntries) throw new Error('Native zip parser unavailable');
        return addon.zipParseEntries(bytes, count);
    });
    ipcMain.handle('lowcord:zip-inflate', (event, bytes, maxBytes) => {
        assertSender(event);
        if (!(bytes instanceof Uint8Array) || bytes.byteLength > 2 * 1024 * 1024) throw new Error('Invalid deflate payload');
        const addon = require('./native-addon.cjs').loadAddon();
        if (!addon?.inflateRaw) throw new Error('Native inflate unavailable');
        return addon.inflateRaw(bytes, maxBytes);
    });
    ipcMain.handle('lowcord:updates-status', event => { assertSender(event); return updates().snapshot(); });
    ipcMain.handle('lowcord:updates-check', event => { assertSender(event); return updates().check(); });
    ipcMain.handle('lowcord:updates-download', event => { assertSender(event); return updates().download(); });
    ipcMain.handle('lowcord:updates-install', async event => {
        const { window } = assertSender(event);
        const state = updates().snapshot();
        if (state.status !== 'downloaded') return state;
        // The settings bridge is visible to Discord's main world. Require a
        // native confirmation before a page script could restart or install.
        const confirmation = await dialog.showMessageBox(window, {
            type: 'question', title: 'Install OrbitCord update',
            message: `Install OrbitCord ${state.version}?`,
            detail: state.installMode === 'automatic' ? 'OrbitCord will close and restart to install the downloaded update.'
                : 'Open the downloaded installer, quit OrbitCord, and drag the new app to Applications.',
            buttons: [state.installMode === 'automatic' ? 'Restart and install' : 'Open installer', 'Cancel'],
            defaultId: 0, cancelId: 1,
        });
        return confirmation.response === 0 ? updates().install() : updates().snapshot();
    });
    ipcMain.handle('lowcord:update-state', event => { assertSender(event); return updateNoticeState(); });
    ipcMain.handle('lowcord:update-dismiss', event => {
        assertSender(event);
        if (updateRestarting) return;
        updateDismissed = true;
        publishUpdateNotice();
    });
    ipcMain.handle('lowcord:update-restart', event => {
        assertSender(event);
        if (!downloadedUpdate || updateDismissed || updateRestarting) return;
        updateRestarting = true;
        updateError = null;
        publishUpdateNotice();
        try { autoUpdater.quitAndInstall(); } catch (error) { updateFailed(error); }
    });
    // Tabs: while more than one tab is open, Cmd/Ctrl+W closes the tab
    // instead of the window (see before-input-event).
    ipcMain.handle('lowcord:tabs-closeable', (event, value) => {
        assertSender(event).tabsCloseable = value === true;
    });
    ipcMain.handle('lowcord:badge', (event, count) => {
        const record = assertSender(event);
        if (!Number.isSafeInteger(count) || count < 0 || count > 1000000) throw new Error('Invalid badge');
        record.badge = count;
        updateBadge();
        if (process.platform === 'win32') record.window.flashFrame(count > 0);
    });
}

// Reddit sign-in is Reddit's own login page in a small window with a session
// of its own: its cookies never mix with Discord's, and signing out clears
// only this partition. No Reddit app or client ID is needed. Nothing here
// loads at startup.
let redditSessionValue, redditLoginWindow, redditLoginWork;
function redditSession() {
    if (redditSessionValue) return redditSessionValue;
    const ses = redditSessionValue = session.fromPartition('persist:orbitcord-reddit');
    ses.setUserAgent(ses.getUserAgent().replace(/\s(?:Electron|Lowcord|Datcord|OrbitCord)\/[\w.-]+/gi, ''));
    ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    ses.setPermissionCheckHandler(() => false);
    // A build that signed in through the browser left a token and client ID behind.
    for (const file of ['reddit-auth.bin', 'reddit-client.json']) void require('node:fs/promises').rm(join(userData, file), { force: true }).catch(() => {});
    return ses;
}
const redditSignedIn = async () => (await redditSession().cookies.get({ name: 'reddit_session' }).catch(() => []))
    .some(cookie => /(?:^|\.)reddit\.com$/.test(cookie.domain.replace(/^\./, '')));
// Opens Reddit's login page and resolves with the account once it closes:
// by itself as soon as Reddit sets its session cookie, or when the person
// closes it. Asking again while it is open brings it to the front.
function redditLogin(parent) {
    if (redditLoginWindow && !redditLoginWindow.isDestroyed()) { redditLoginWindow.show(); redditLoginWindow.focus(); return redditLoginWork; }
    const ses = redditSession();
    const window = redditLoginWindow = new BrowserWindow({ parent, width: 460, height: 720, minWidth: 360, minHeight: 480,
        title: 'Log in to Reddit', autoHideMenuBar: true, backgroundColor: '#0e1113', show: false,
        webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true } });
    window.once('ready-to-show', () => { if (!window.isDestroyed()) window.show(); });
    const https = url => { try { return new URL(url).protocol === 'https:'; } catch { return false; } };
    // Sign in with Google or Apple opens a popup in this same session.
    window.webContents.setWindowOpenHandler(({ url }) => https(url)
        ? { action: 'allow', overrideBrowserWindowOptions: { parent: window, autoHideMenuBar: true } } : { action: 'deny' });
    window.webContents.on('will-navigate', event => { if (!https(event.url)) event.preventDefault(); });
    const changed = (_event, cookie, _cause, removed) => {
        if (!removed && cookie.name === 'reddit_session' && !window.isDestroyed()) window.close();
    };
    ses.cookies.on('changed', changed);
    window.webContents.on('did-navigate', async () => { if (await redditSignedIn() && !window.isDestroyed()) window.close(); });
    redditLoginWork = new Promise(resolve => window.once('closed', async () => {
        ses.cookies.removeListener('changed', changed);
        redditLoginWindow = undefined;
        if (!await redditSignedIn()) { resolve(null); return; }
        const account = await reddit().account(true).catch(() => null);
        if (account && parent && !parent.isDestroyed()) showWindow(parent);
        resolve(account);
    }));
    void window.loadURL('https://www.reddit.com/login/');
    return redditLoginWork;
}

const nativeBinary = () => app.isPackaged
    ? join(process.resourcesPath, 'native', `lowcord-native${process.platform === 'win32' ? '.exe' : ''}`)
    : join(__dirname, '..', '.lowcord', 'native', `lowcord-native${process.platform === 'win32' ? '.exe' : ''}`);

async function start() {
    if (!testing) {
        const sessionData = app.getPath('sessionData');
        if (!existsSync(join(sessionData, 'lowcord-migrated'))) {
            await require('./profile.cjs').migrateProfile(sessionData);
        }
    }
    backend ??= new NativeBackend(nativeBinary(), userData);
    if (testing && process.env.LOWCORD_TEST_UPDATER === '1') updates().initialize();
    registerIpc();
    const { powerMonitor } = require('electron');
    watchNetwork({ powerMonitor, onChange: () => sendToDiscord('lowcord:network-changed') });
    // Linux has no lock event, so it responds to sleep only.
    for (const [name, state] of [['lock-screen', 'away'], ['suspend', 'away'], ['unlock-screen', 'back'], ['resume', 'back']])
        powerMonitor.on(name, () => sendToDiscord('lowcord:walk-away', state));
    Menu.setApplicationMenu(appMenu());
    if (!testing) {
        const image = process.platform === 'win32'
            ? nativeImage.createFromPath(require('./windows-icon.cjs').windowsIconPath(iconPath(readAppIcon()), userData, nativeImage))
            : nativeImage.createFromPath(join(__dirname, '..', 'src-tauri', 'icons',
                process.platform === 'darwin' ? 'trayTemplate.png' : '32x32.png')).resize({ width: 18, height: 18 });
        image.setTemplateImage(process.platform === 'darwin');
        tray = new Tray(image);
        tray.setToolTip('OrbitCord');
        tray.setContextMenu(trayMenu());
        tray.on('click', show);
    }
    // Schedule independently of Discord's load event so a slow page cannot
    // delay the initial update check.
    if (!testing && app.isPackaged && ['win32', 'darwin'].includes(process.platform)) startUpdater();
    // Extra account windows open only on demand.
    await createDiscordWindow(accounts[0]);
}

if (!testing && !app.requestSingleInstanceLock()) app.quit();
else {
    // Boot the Rust helper and read saved bounds in parallel with Electron's app.whenReady().
    backend = new NativeBackend(nativeBinary(), userData);
    initialWindowState = backend.call('get_window_state', null).catch(() => null);
    app.on('second-instance', showLast);
    app.on('activate', showLast);
    app.on('window-all-closed', () => { if (testing) app.quit(); });
    app.on('before-quit', event => {
        if (finished) return;
        event.preventDefault();
        if (quitting) return;
        quitting = true;
        void saveAllStates().catch(console.error).finally(async () => {
            for (const value of Object.values(features)) await value.close?.().catch(console.error);
            // An update restart is not the person leaving.
            if (features.traces || existsSync(join(userData, 'leave-no-trace.json'))) {
                await traces().onQuit({ keepSignIn: updateRestarting }).catch(console.error);
            }
            finished = true; nativeMedia?.close(); backend?.close(); app.quit();
        });
    });
    app.whenReady().then(start).catch(error => {
        if (quitting || finished) return;
        console.error('[lowcord] Startup failed:', error);
        if (!testing) dialog.showErrorBox('OrbitCord could not start', error.message);
        app.quit();
    });
}
