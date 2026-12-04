//! Pure Rust OrbitCord injection bundler for the Tier 2 CEF shell.
//! Assembles all `src-tauri/injection/*.js` + `*.css` scripts and exposes
//! `window.__LOWCORD_NATIVE__` backed by our privileged `lowcord-ipc://` Rust scheme.
use std::fs;
use std::path::Path;

fn read_or_empty(path: &Path) -> String {
    fs::read_to_string(path).unwrap_or_default()
}

pub fn build_bundle(repo_root: &Path) -> Option<String> {
    let inj = repo_root.join("src-tauri/injection");
    if !inj.join("boot.js").exists() {
        return None;
    }

    let read = |name: &str| read_or_empty(&inj.join(name));
    let themes_css = read("themes.css");
    let appearance_css = read("chat-appearance.css");
    let ui_css = format!("{}\n{}", read("lowcord-ui.css"), read("ui-extras.css"));
    let lazy_styles = serde_json::json!({
        "privacy": read("privacy.css"),
        "videoCompression": read("video-compression.css"),
        "redgifs": read("redgifs.css"),
        "reddit": read("reddit.css"),
        "mediaSources": read("media-sources.css"),
        "pictureInPicture": read("picture-in-picture.css"),
        "gifCaptioner": read("gif-captioner.css"),
        "mediaExtras": read("media-extras.css"),
    });

    let social_links = read_or_empty(&repo_root.join("electron/social-links.cjs"));
    let music_links = read_or_empty(&repo_root.join("electron/music-links.cjs"));

    let ordered_scripts = [
        read("boot.js"),
        read("shim.js"),
        read("discord.js"),
    ];
    let feature_scripts = [
        read("themes.js"),
        "setupLowcordThemes();".to_string(),
        social_links,
        music_links,
        read("privacy-core.js"),
        read("privacy-media.js"),
        read("privacy.js"),
        read("video-compression.js"),
        read("extensions.js"),
        read("chat-capture.js"),
        read("image-cover.js"),
        read("mass-delete.js"),
        read("media-gallery.js"),
        read("dm-quick-reply.js"),
        read("background.js"),
        read("gif.js"),
        read("music-embeds.js"),
        read("social-embeds.js"),
        read("chat-appearance.js"),
        "setupLowcordChatAppearance();".to_string(),
        read("redgifs.js"),
        read("reddit.js"),
        read("media-sources.js"),
        read("image-drop.js"),
        read("picture-in-picture.js"),
        read("split-messages.js"),
        read("read-all.js"),
        read("call-timer.js"),
        read("online-friends.js"),
        read("translate.js"),
        read("spellcheck.js"),
        read("quick-reactions.js"),
        read("command-palette.js"),
        read("tabs.js"),
        read("embed-images.js"),
        read("zip-preview.js"),
        read("gif-captioner.js"),
        read("tenor.js"),
        read("settings.js"),
        "setupLowcordSettings();".to_string(),
    ];

    let native_bridge_js = r#"
(() => {
    if (window.__LOWCORD_NATIVE__) return;
    const rpc = async (method, payload) => {
        const res = await fetch(`lowcord-ipc://rpc/${method}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload ?? {}),
        });
        const data = await res.json();
        if (!res.ok || data?.error) throw new Error(data?.error || `RPC ${method} failed`);
        return data.result;
    };
    const rpcBin = async (method, bytes, extra = {}) => {
        const q = new URLSearchParams(Object.entries(extra).filter(([,v]) => v !== undefined && v !== null).map(([k,v]) => [k, String(v)]));
        const res = await fetch(`lowcord-ipc://rpc/${method}${q.toString() ? '?' + q : ''}`, {
            method: 'POST',
            headers: { 'content-type': 'application/octet-stream' },
            body: bytes instanceof Uint8Array ? bytes : new Uint8Array(0),
        });
        if (!res.ok) {
            const txt = await res.text().catch(() => '');
            throw new Error(txt || `RPC ${method} failed`);
        }
        const ct = res.headers.get('content-type') || '';
        if (ct.includes('application/octet-stream')) return new Uint8Array(await res.arrayBuffer());
        const data = await res.json();
        if (data?.error) throw new Error(data.error);
        return data.result;
    };
    const listeners = { attachmentInspection: new Set(), walkAway: new Set(), updateStatus: new Set(), closeTab: new Set(), accountsChanged: new Set(), mediaSource: new Set() };
    const sub = (set, cb) => { set.add(cb); return () => set.delete(cb); };
    window.__lowcordEmitAttachmentInspection = v => { for (const cb of listeners.attachmentInspection) try { cb(v); } catch {} };
    window.__LOWCORD_NATIVE__ = {
        notify: (title, body) => rpc('notify', { title, body }),
        setBadge: count => rpc('setBadge', { count }),
        setTabsCloseable: () => Promise.resolve(),
        onCloseTab: cb => sub(listeners.closeTab, cb),
        log: message => rpc('log', { message }),
        openExternal: url => rpc('openExternal', { url }),
        updateStatus: () => rpc('updateStatus'),
        checkForUpdates: () => rpc('checkForUpdates'),
        downloadUpdate: () => rpc('downloadUpdate'),
        installUpdate: () => rpc('installUpdate'),
        onUpdateStatus: cb => sub(listeners.updateStatus, cb),
        appIcon: id => rpc('appIcon', { id }),
        fetchRemote: (url, options) => rpc('fetchRemote', { url, options }),
        touchId: () => Promise.resolve(false),
        touchIdAvailable: () => rpc('touchIdAvailable'),
        setEmbedPreferences: settings => rpc('setEmbedPreferences', settings),
        spellcheck: () => Promise.resolve(),
        insertText: text => { document.execCommand?.('insertText', false, text); return true; },
        mediaProcess: (op, args, bytes) => rpcBin('mediaProcess', bytes, { op, ...(args || {}) }),
        sanitizeImage: async bytes => {
            const res = await fetch('lowcord-ipc://rpc/sanitizeImage', { method: 'POST', body: bytes });
            const meta = JSON.parse(res.headers.get('x-lowcord-meta') || '{}');
            if (meta.status === 'processed') meta.bytes = new Uint8Array(await res.arrayBuffer());
            return meta;
        },
        privacyPreferences: settings => rpc('privacyPreferences', settings),
        traces: (action, value) => rpc('traces', { action, value }),
        onWalkAway: cb => sub(listeners.walkAway, cb),
        onAttachmentInspection: cb => sub(listeners.attachmentInspection, cb),
        background: settings => rpc('background', settings),
        resolveSocialLink: (url, provider) => rpc('resolveSocialLink', { url, provider }),
        socialPost: url => rpc('socialPost', { url }),
        socialVideo: (url, limit, compress) => rpc('socialVideo', { url, limit, compress }),
        socialMedia: (url, limit, compress) => rpc('socialMedia', { url, limit, compress }),
        redgifsSearch: (query, page, count) => rpc('redgifsSearch', { query, page, count }),
        redgifsPrepare: url => rpc('redgifsPrepare', { url }),
        redgifsCancel: () => Promise.resolve(),
        redgifsResolve: url => rpc('resolveSocialLink', { url, provider: 'redgifs' }),
        redgifsRelease: token => rpc('redgifsRelease', { token }),
        reddit: (subreddit, sort, limit, after) => rpc('reddit', { subreddit, sort, limit, after }),
        videoCompression: () => Promise.reject(new Error('Unavailable')),
        mediaSources: payload => rpc('mediaSources', payload || {}),
        onMediaSource: cb => sub(listeners.mediaSource, cb),
        captureRegion: () => Promise.reject(new Error('Unavailable')),
        copyImage: () => Promise.resolve(),
        saveImage: () => Promise.resolve(false),
        stitchImages: frames => rpc('stitchImages', { count: frames?.length || 0 }),
        editImage: (bytes, spec) => rpcBin('editImage', bytes, { spec: JSON.stringify(spec || {}) }),
        planIsoMediaScrub: bytes => rpcBin('planIsoMediaScrub', bytes),
        zipParseEntries: (bytes, count) => rpcBin('zipParseEntries', bytes, { count }),
        zipInflateRaw: (bytes, maxBytes) => rpcBin('zipInflateRaw', bytes, { maxBytes }),
        downloadMedia: url => rpc('openExternal', { url }),
        downloadDroppedImage: url => rpc('downloadDroppedImage', { url }),
        paste: () => Promise.resolve(),
        reportAccount: () => Promise.resolve(),
        accounts: () => Promise.resolve([{ id: 'main', name: 'Main account', main: true, current: true, open: true }]),
        onAccountsChanged: cb => sub(listeners.accountsChanged, cb),
        cleanUrl: url => rpc('cleanUrl', { url }),
        translateText: (text, targetLang) => rpc('translateText', { text, targetLang }),
        extensionPrefs: patch => rpc('extensionPrefs', patch),
    };
})();
"#;

    let themes_json = serde_json::to_string(&themes_css).ok()?;
    let appearance_json = serde_json::to_string(&appearance_css).ok()?;
    let ui_json = serde_json::to_string(&ui_css).ok()?;
    let lazy_json = serde_json::to_string(&lazy_styles).ok()?;

    let mut out = String::with_capacity(900_000);
    out.push_str(native_bridge_js);
    out.push_str("\n(function initializeLowcord(themesCSS, chatAppearanceCSS, lowcordUiCSS, lazyStyles) {\n");
    out.push_str("if (window.self !== window.top || window.__LOWCORD_INIT__) return;\nwindow.__LOWCORD_INIT__ = true;\n");
    for s in ordered_scripts {
        out.push_str(&s);
        out.push('\n');
    }
    out.push_str(
        r#"
const loadedStyles = new Set();
window.Lowcord.ensureStyle = name => {
    if (loadedStyles.has(name)) return;
    const css = lazyStyles?.[name];
    if (!css) return;
    loadedStyles.add(name);
    delete lazyStyles[name];
    const node = document.createElement('style');
    node.id = `lowcord-style-${name}`;
    node.textContent = css;
    const mount = () => (document.head ?? document.documentElement).append(node);
    if (document.head || document.documentElement) mount();
    else document.addEventListener('DOMContentLoaded', mount, { once: true });
};
"#,
    );
    for s in feature_scripts {
        out.push_str(&s);
        out.push('\n');
    }
    out.push_str(&format!(
        "}})({themes_json}, {appearance_json}, {ui_json}, {lazy_json});\n"
    ));
    Some(out)
}
