// Browser drags provide a URL, not a File. Fetch the original without sharing
// Discord's cookies; Discord still owns preview, validation and upload.
const { loadAddon } = require('./native-addon.cjs');
const maximumBytes = 50 * 1024 * 1024;
const types = { 'image/png': 'png', 'image/apng': 'apng', 'image/jpeg': 'jpg',
    'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif', 'image/bmp': 'bmp',
    'image/svg+xml': 'svg', 'image/x-icon': 'ico', 'image/vnd.microsoft.icon': 'ico',
    'image/tiff': 'tiff', 'image/heic': 'heic', 'image/heif': 'heif' };
// Pasted file links also bring HTML pages, videos, audio and PDFs. A page is
// taken only when the link itself names an HTML file, so an error or login
// page served in place of an image is never attached.
const fileTypes = { ...types, 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
    'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/mp4': 'm4a',
    'audio/flac': 'flac', 'application/pdf': 'pdf' };
const htmlTypes = { 'text/html': 'html', 'application/xhtml+xml': 'xhtml' };
const htmlPath = /\.x?html?$/i;
const failure = code => Object.assign(new Error(code), { code });

function imageUrl(value) {
    if (typeof value !== 'string' || value.length > 16384) throw failure('invalid-url');
    let url;
    try { url = new URL(value); } catch { throw failure('invalid-url'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw failure('invalid-url');
    return url;
}
function filename(url, type, accepted = types) {
    let name;
    try { name = decodeURIComponent(url.pathname.split('/').pop()); } catch {}
    const fallback = accepted === types ? 'image' : 'file';
    name = (name || fallback).replace(/[\x00-\x1f\x7f/\\:*?"<>|]/g, '_').replace(/^\.+/, '').slice(0, 180) || fallback;
    const extension = accepted[type];
    if (!name.toLowerCase().endsWith(`.${extension}`) && !(type === 'image/jpeg' && /\.jpe?g$/i.test(name))
        && !(extension === 'html' && /\.html?$/i.test(name)))
        name = name.replace(/\.[a-z0-9]{1,5}$/i, '') + `.${extension}`;
    return name;
}
// With kind 'file', a pasted link: images plus the types in fileTypes.
async function downloadImage(value, { fetchPage = fetch, kind } = {}) {
    let url = imageUrl(value);
    const linked = kind === 'file';
    const accepted = linked ? { ...fileTypes, ...(htmlPath.test(url.pathname) ? htmlTypes : {}) } : types;
    const addon = fetchPage === fetch && !linked ? loadAddon() : null;
    if (addon && typeof addon.downloadDroppedImage === 'function') {
        try {
            const res = await addon.downloadDroppedImage(url.href);
            return {
                name: res.name,
                type: res.type,
                data: new Uint8Array(res.data.buffer, res.data.byteOffset, res.data.byteLength),
            };
        } catch (err) {
            throw failure(err.message || 'download-failed');
        }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    let reader;
    try {
        let response;
        for (let redirects = 0; ; redirects++) {
            response = await fetchPage(url.href, { credentials: 'omit', redirect: 'manual', signal: controller.signal,
                headers: { accept: linked ? '*/*' : 'image/*' } });
            if (![301, 302, 303, 307, 308].includes(response.status)) break;
            await response.body?.cancel();
            if (redirects >= 5 || !response.headers.get('location')) throw failure('download-failed');
            url = imageUrl(new URL(response.headers.get('location'), url).href);
        }
        if (!response.ok) throw failure('download-failed');
        let type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
        // Raw file hosts such as raw.githubusercontent.com serve HTML as plain text.
        if (type === 'text/plain' && Object.hasOwn(accepted, 'text/html')) type = 'text/html';
        if (!Object.hasOwn(accepted, type) || !response.body) throw failure('not-image');
        if (Number(response.headers.get('content-length')) > maximumBytes) throw failure('too-large');
        reader = response.body.getReader();
        const chunks = [];
        let size = 0;
        for (;;) {
            const { done, value: chunk } = await reader.read();
            if (done) break;
            size += chunk.byteLength;
            if (size > maximumBytes) throw failure('too-large');
            chunks.push(chunk);
        }
        if (!size) throw failure('not-image');
        const bytes = Buffer.concat(chunks, size);
        return { name: filename(url, type, accepted), type, data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
    } finally {
        clearTimeout(timer);
        controller.abort();
        await reader?.cancel().catch(() => {});
    }
}
module.exports = { downloadImage };
