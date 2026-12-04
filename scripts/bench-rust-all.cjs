'use strict';
const { performance } = require('node:perf_hooks');
const { resolve, join } = require('node:path');
const fs = require('node:fs/promises');
const { readFileSync, existsSync } = require('node:fs');
const { tmpdir, cpus } = require('node:os');
const { createServer } = require('node:http');
const { createHash, randomFillSync } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const { deflateSync } = require('node:zlib');

const root = resolve(__dirname, '..');
const phase = process.argv.find(a => a.startsWith('--phase='))?.split('=')[1] || 'before';
const outPath = resolve(root, process.argv.find(a => a.startsWith('--output='))?.split('=')[1] || `output/rust-all-${phase}.json`);
const executable = resolve(root, 'src-tauri/target/release', `lowcord-native${process.platform === 'win32' ? '.exe' : ''}`);

const median = arr => {
    const s = arr.slice().sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
};

async function bench(name, fn, { warmups = 2, iterations = 7 } = {}) {
    for (let i = 0; i < warmups; i++) await fn();
    const samples = [];
    for (let i = 0; i < iterations; i++) {
        const t0 = performance.now();
        await fn();
        samples.push(performance.now() - t0);
    }
    const med = median(samples);
    const entry = { name, medianMs: Number(med.toFixed(3)), minMs: Number(Math.min(...samples).toFixed(3)), maxMs: Number(Math.max(...samples).toFixed(3)), iterations, samples: samples.map(v => Number(v.toFixed(3))) };
    console.log(JSON.stringify(entry));
    return entry;
}

function makeSyntheticPng(width, height, seed = 42) {
    const { pngChunk } = require('../electron/privacy-files.cjs');
    const stride = width * 4 + 1;
    const raw = Buffer.alloc(height * stride);
    let x = seed >>> 0;
    for (let y = 0; y < height; y++) {
        const row = y * stride;
        raw[row] = 0;
        for (let i = 1; i < stride; i += 4) {
            x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
            raw[row + i] = (x >>> 24) & 255;
            raw[row + i + 1] = (x >>> 16) & 255;
            raw[row + i + 2] = (x >>> 8) & 255;
            raw[row + i + 3] = 255;
        }
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
    return Buffer.concat([
        Buffer.from('89504e470d0a1a0a', 'hex'),
        pngChunk('IHDR', ihdr),
        pngChunk('tEXt', Buffer.from('Author\0Private')),
        pngChunk('IDAT', deflateSync(raw, { level: 1 })),
        pngChunk('IEND', Buffer.alloc(0)),
    ]);
}

function makeMp4ForScrub(sampleCount = 20000) {
    const box = (type, ...parts) => {
        const body = Buffer.concat(parts.map(p => Buffer.isBuffer(p) ? p : Buffer.from(p)));
        const head = Buffer.alloc(8); head.writeUInt32BE(body.length + 8); head.write(type, 4, 'latin1');
        return Buffer.concat([head, body]);
    };
    const full = (type, ...parts) => box(type, Buffer.alloc(4), ...parts);
    const dated = (type, rest = 12) => { const b = Buffer.alloc(8 + rest); b.fill(7, 0, 8); return full(type, b); };
    const uint = (...values) => { const b = Buffer.alloc(values.length * 4); values.forEach((v, i) => b.writeUInt32BE(v, i * 4)); return b; };
    const handler = kind => full('hdlr', Buffer.alloc(4), kind, Buffer.alloc(16));
    const ftyp = box('ftyp', 'isom', uint(0), 'isom');
    const stsz = Buffer.alloc(8 + sampleCount * 4);
    stsz.writeUInt32BE(0, 0); stsz.writeUInt32BE(sampleCount, 4);
    for (let i = 0; i < sampleCount; i++) stsz.writeUInt32BE(16, 8 + i * 4);
    const build = offset => box('moov', dated('mvhd', 90),
        box('udta', box('\xa9xyz', 'GPS +37.7749-122.4194/')),
        box('meta', full('hdlr', Buffer.alloc(20)), box('ilst', 'iPhone 16 Pro')),
        box('trak', dated('tkhd', 70), box('udta', 'track note'), box('mdia', dated('mdhd'), handler('vide'), box('minf', 'video table'))),
        box('trak', dated('tkhd', 70), box('mdia', dated('mdhd'), handler('meta'), box('minf', box('stbl',
            full('stsz', stsz), full('stsc', uint(1, 1, sampleCount, 1)), full('stco', uint(1, offset)))))));
    const size = build(0).length;
    const offset = ftyp.length + size + 8 + 1024;
    const sensorData = Buffer.alloc(sampleCount * 16, 0x53);
    return Buffer.concat([ftyp, build(offset), box('mdat', Buffer.alloc(1024, 0x50), sensorData, Buffer.alloc(1024, 0x41))]);
}

function makeLargeHtml() {
    const metas = [];
    for (let i = 0; i < 40; i++) {
        metas.push(`<meta property="og:extra_${i}" content="Value &amp; &#x27;test&#x27; ${i}">`);
    }
    metas.push('<meta property="og:title" content="Example Social Post &amp; Video">');
    metas.push('<meta property="og:description" content="Description with &quot;quotes&quot; &amp; entities">');
    metas.push('<meta property="og:image" content="https://example.com/poster.jpg">');
    metas.push('<meta property="og:video" content="https://example.com/video.mp4">');
    return `<!doctype html><html><head>${metas.join('\n')}</head><body>${'<div>hello world</div>\n'.repeat(8000)}</body></html>`;
}

function makeTags() {
    const words = ['nature', 'anime', 'gaming', 'music', 'funny', 'cat', 'dog', 'space', 'ocean', 'retro', 'pixel', 'neon', 'dance', 'art', 'tech', 'movie'];
    return Array.from({ length: 7500 }, (_, i) => {
        const name = `${words[i % words.length]}-${words[(i * 7) % words.length]}-${i}`;
        return { name, lower: name.toLowerCase(), count: 100000 - i };
    });
}

function makeHlsPlaylist(segments = 500) {
    const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:4', '#EXT-X-MEDIA-SEQUENCE:0'];
    for (let i = 0; i < segments; i++) {
        lines.push('#EXTINF:4.000,', `https://cdn.example.com/stream/seg-${String(i).padStart(4, '0')}.ts`);
    }
    lines.push('#EXT-X-ENDLIST');
    return lines.join('\n');
}

async function main() {
    const dir = await fs.mkdtemp(join(tmpdir(), `lowcord-bench-all-${phase}-`));
    const results = [];
    let httpServer, nativeBackend, nativeMedia;
    try {
        // --- Setup fixtures ---
        const png8M = makeSyntheticPng(1024, 2048, 1);
        const png4K = makeSyntheticPng(2560, 1440, 2);
        const png4KPath = join(dir, '4k.png');
        await fs.writeFile(png4KPath, png4K);

        // Synthetic 10s 1080p H.264 MP4 via ffmpeg for Step 4
        const videoSrcPath = join(dir, 'sample-1080p.mp4');
        execFileSync('ffmpeg', [
            '-hide_banner', '-loglevel', 'error', '-y',
            '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=6',
            '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
            '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '4000k',
            '-c:a', 'aac', '-b:a', '128k', '-pix_fmt', 'yuv420p',
            videoSrcPath,
        ]);

        // Synthetic 24-frame animated GIF for Step 3c
        const gifSrcPath = join(dir, 'sample.gif');
        execFileSync('ffmpeg', [
            '-hide_banner', '-loglevel', 'error', '-y',
            '-f', 'lavfi', '-i', 'testsrc2=size=480x270:rate=12:duration=2',
            '-vf', 'split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse',
            gifSrcPath,
        ]);

        // 5000-entry ZIP for Step 7
        const { zipBuilder, gifWorkload, bridge } = require('../tests/helpers/native-media.cjs');
        const archive = zipBuilder()(Array.from({ length: 5000 }, (_, i) => ({ name: `folder/sub-${i % 20}/item-${i}.txt`, data: `Content for entry ${i}\n`.repeat(4) })));
        const zipPath = join(dir, 'archive.zip');
        await fs.writeFile(zipPath, archive);

        // 64 MiB fragmented MP4 fixture for Step 2
        const redditFixture = require('../tests/fixtures/reddit-playback.cjs').createRedditFixture(root, { clipMiB: 32 });
        const dashVideoBytes = Buffer.from(await (await redditFixture.fetchPage('https://v.redd.it/abc/DASH_480.mp4')).arrayBuffer());
        const dashAudioBytes = redditFixture.audio;
        const dashVideoPath = join(dir, 'dash-v.mp4');
        const dashAudioPath = join(dir, 'dash-a.mp4');
        await fs.writeFile(dashVideoPath, dashVideoBytes);
        await fs.writeFile(dashAudioPath, dashAudioBytes);

        // 64 MiB installer blob for Step 6
        const installerBytes = Buffer.alloc(64 * 1024 * 1024);
        randomFillSync(installerBytes.subarray(0, 1024 * 1024));
        for (let off = 1024 * 1024; off < installerBytes.length; off += 1024 * 1024) {
            installerBytes.copy(installerBytes, off, 0, 1024 * 1024);
        }
        const installerDigest = `sha256:${createHash('sha256').update(installerBytes).digest('hex')}`;

        // Local HTTP server for Step 2b (media pipeline) and Step 6 (updater)
        httpServer = createServer((req, res) => {
            if (req.url === '/installer.dmg') {
                const range = req.headers.range;
                if (range) {
                    const m = /^bytes=(\d+)-$/.exec(range);
                    const start = m ? Number(m[1]) : 0;
                    res.writeHead(206, {
                        'content-type': 'application/octet-stream',
                        'content-length': installerBytes.length - start,
                        'content-range': `bytes ${start}-${installerBytes.length - 1}/${installerBytes.length}`,
                    });
                    res.end(installerBytes.subarray(start));
                } else {
                    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': installerBytes.length });
                    res.end(installerBytes);
                }
                return;
            }
            if (req.url === '/DASH_480.mp4') {
                res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': dashVideoBytes.length });
                res.end(dashVideoBytes);
                return;
            }
            if (req.url === '/DASH_AUDIO_128.mp4') {
                res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': dashAudioBytes.length });
                res.end(dashAudioBytes);
                return;
            }
            res.writeHead(404); res.end();
        });
        await new Promise(r => httpServer.listen(0, '127.0.0.1', r));
        const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;

        // MP4 scrub fixture for Step 5
        const mp4ScrubBytes = makeMp4ForScrub(20000);

        // HTML, tags, HLS fixtures for Step 2c
        const htmlSample = makeLargeHtml();
        const tagSample = makeTags();
        const hlsSample = makeHlsPlaylist(500);

        // App icon PNG for Step 8a
        const iconPngPath = join(root, 'src-tauri/icons/icon.png');
        const iconPngBytes = await fs.readFile(iconPngPath);

        // Check if N-API addon is present
        let addon = null;
        if (phase === 'after') {
            addon = require('../electron/native-addon.cjs').loadAddon();
            assert(addon, 'Rust N-API addon must be built and loaded for --phase=after');
        }

        // === STEP 1: N-API vs stdio IPC ===
        const stateDir = join(dir, 'state');
        await fs.mkdir(stateDir, { recursive: true });
        if (phase === 'before') {
            const { NativeBackend } = require('../electron/native.cjs');
            nativeBackend = new NativeBackend(executable, stateDir);
            await nativeBackend.call('save_window_state', { x: 100, y: 100, width: 1280, height: 800, maximized: false });
            results.push(await bench('1a_backend_rpc_100x', async () => {
                for (let i = 0; i < 100; i++) {
                    const s = await nativeBackend.call('get_window_state');
                    assert.equal(s.width, 1280);
                }
            }, { warmups: 1, iterations: 7 }));

            const { sanitizeNativeImage } = require('../electron/native-image.cjs');
            results.push(await bench('1b_sanitize_image_8mib_png', async () => {
                const r = await sanitizeNativeImage(executable, png8M);
                assert.equal(r.status, 'processed');
            }, { warmups: 2, iterations: 9 }));

            nativeMedia = require('../electron/native-media.cjs');
            nativeMedia.configure(executable);
            const gifRunner = gifWorkload(bridge);
            results.push(await bench('1c_gif_encode_30f_240x135', async () => {
                const b = await gifRunner.encode({ size: 240 });
                assert.equal(Buffer.from(b).toString('ascii', 0, 6), 'GIF89a');
            }, { warmups: 2, iterations: 9 }));
        } else {
            const { NativeBackend } = require('../electron/native.cjs');
            nativeBackend = new NativeBackend(executable, stateDir);
            await nativeBackend.call('save_window_state', { x: 100, y: 100, width: 1280, height: 800, maximized: false });
            results.push(await bench('1a_backend_rpc_100x', async () => {
                for (let i = 0; i < 100; i++) {
                    const s = await nativeBackend.call('get_window_state');
                    assert.equal(s.width, 1280);
                }
            }, { warmups: 1, iterations: 7 }));

            const { sanitizeNativeImage } = require('../electron/native-image.cjs');
            results.push(await bench('1b_sanitize_image_8mib_png', async () => {
                const r = await sanitizeNativeImage(executable, png8M);
                assert.equal(r.status, 'processed');
            }, { warmups: 2, iterations: 9 }));

            nativeMedia = require('../electron/native-media.cjs');
            nativeMedia.configure(executable);
            const gifRunner = gifWorkload(bridge);
            results.push(await bench('1c_gif_encode_30f_240x135', async () => {
                const b = await gifRunner.encode({ size: 240 });
                assert.equal(Buffer.from(b).toString('ascii', 0, 6), 'GIF89a');
            }, { warmups: 2, iterations: 9 }));
        }

        // === STEP 2: MP4 Mux, End-to-End Media Pipeline, Parsers ===
        const { muxToFile } = require('../electron/mp4-mux.cjs');
        let muxSeq = 0;
        results.push(await bench('2a_mp4_mux_32mib_to_file', async () => {
            const out = join(dir, `muxed-${muxSeq++}.mp4`);
            try {
                const r = await muxToFile(dashVideoPath, dashAudioPath, out);
                assert(r.size > dashVideoBytes.length);
            } finally { await fs.rm(out, { force: true }); }
        }, { warmups: 2, iterations: 9 }));

        // 2b: End-to-end HTTP download video + audio -> mux -> cache -> range read
        if (phase === 'before') {
            const { createMediaCache } = require('../electron/media-cache.cjs');
            const { createWriteStream } = require('node:fs');
            const { Readable } = require('node:stream');
            const { pipeline } = require('node:stream/promises');
            let e2eSeq = 0;
            results.push(await bench('2b_e2e_http_download_mux_serve_32mib', async () => {
                const cache = createMediaCache({ directory: dir });
                try {
                    const entry = await cache.get(`k-${e2eSeq++}`, async (d) => {
                        const vp = join(d, 'v.mp4'), ap = join(d, 'a.mp4'), op = join(d, 'out.mp4');
                        await Promise.all([
                            fetch(`${baseUrl}/DASH_480.mp4`).then(r => pipeline(Readable.fromWeb(r.body), createWriteStream(vp))),
                            fetch(`${baseUrl}/DASH_AUDIO_128.mp4`).then(r => pipeline(Readable.fromWeb(r.body), createWriteStream(ap))),
                        ]);
                        const { size } = await muxToFile(vp, ap, op);
                        await Promise.all([fs.rm(vp), fs.rm(ap)]);
                        return { path: op, size };
                    });
                    const resp = cache.response(entry, new Request('http://local/v', { headers: { range: 'bytes=0-65535' } }));
                    const chunk = Buffer.from(await resp.arrayBuffer());
                    assert.equal(chunk.length, 65536);
                } finally { await cache.close(); }
            }, { warmups: 1, iterations: 7 }));
        } else {
            let e2eSeq = 0;
            results.push(await bench('2b_e2e_http_download_mux_serve_32mib', async () => {
                const out = join(dir, `e2e-rust-${e2eSeq++}.mp4`);
                try {
                    const info = await addon.downloadAndMuxMp4(`${baseUrl}/DASH_480.mp4`, `${baseUrl}/DASH_AUDIO_128.mp4`, out, 80 * 1024 * 1024);
                    assert(info.size > dashVideoBytes.length);
                    const chunk = await addon.readFileRange(out, 0, 65536);
                    assert.equal(chunk.length, 65536);
                } finally { await fs.rm(out, { force: true }); }
            }, { warmups: 1, iterations: 7 }));
        }

        // 2c: HTML meta extraction + 7500 tag filter + 500-segment HLS parse
        if (phase === 'before') {
            const { createSocialPosts } = require('../electron/social-posts.cjs');
            const sp = createSocialPosts();
            results.push(await bench('2c_parsers_html_tags_hls', async () => {
                const m = sp.metadata(htmlSample);
                assert.equal(m.get('og:title'), 'Example Social Post & Video');
                for (let q = 0; q < 50; q++) {
                    const needle = q % 2 ? 'ani' : 'pix';
                    const matches = [...tagSample.filter(t => t.lower.startsWith(needle)), ...tagSample.filter(t => !t.lower.startsWith(needle) && t.lower.includes(needle))];
                    assert(matches.length > 0);
                }
                const lines = hlsSample.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
                const segs = lines.filter(l => !l.startsWith('#'));
                assert.equal(segs.length, 500);
            }, { warmups: 2, iterations: 9 }));
        } else {
            const tagIndex = addon.createTagIndex(tagSample.map(t => [t.name, t.count]));
            results.push(await bench('2c_parsers_html_tags_hls', async () => {
                const m = addon.parseHtmlMetadata(htmlSample);
                assert.equal(m['og:title'][0], 'Example Social Post & Video');
                for (let q = 0; q < 50; q++) {
                    const needle = q % 2 ? 'ani' : 'pix';
                    const matches = addon.searchTagIndex(tagIndex, needle, 1, 24);
                    assert(matches.tags.length > 0);
                }
                const hls = addon.parseHlsPlaylist(hlsSample, 'https://cdn.example.com/stream/index.m3u8');
                assert.equal(hls.segments.length, 500);
            }, { warmups: 2, iterations: 9 }));
            addon.dropTagIndex(tagIndex);
        }

        // === STEP 3: Native Image Compression, Thumbnails, GIF Optimization, Pixel Ops ===
        const { compressImage, compressGif, compressVideo } = require('../electron/video-compress.cjs');
        let imgSeq = 0;
        results.push(await bench('3a_compress_image_4k_png', async () => {
            const sub = join(dir, `img-${imgSeq++}`);
            await fs.mkdir(sub, { recursive: true });
            try {
                const out = await compressImage(png4KPath, sub, 2_000_000);
                const st = await fs.stat(out);
                assert(st.size > 0 && st.size < 2_000_000);
            } finally { await fs.rm(sub, { recursive: true, force: true }); }
        }, { warmups: 1, iterations: 3 }));

        // 3b: Batch thumbnail resize (16 × 1024×768 PNG -> ≤320px JPEG)
        const thumbSrc = makeSyntheticPng(1024, 768, 99);
        const thumbSrcPath = join(dir, 'thumb-src.png');
        await fs.writeFile(thumbSrcPath, thumbSrc);
        if (phase === 'before') {
            results.push(await bench('3b_thumbnail_batch_16x_1024px', async () => {
                // In before mode, resize via ffmpeg (Node has no Electron nativeImage; we also benchmark Electron nativeImage separately)
                await Promise.all(Array.from({ length: 16 }, async (_, i) => {
                    const out = join(dir, `t-${i}.jpg`);
                    await new Promise((res, rej) => {
                        const c = require('node:child_process').spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', thumbSrcPath, '-vf', 'scale=320:-1', '-q:v', '6', out]);
                        c.on('close', code => code === 0 ? res() : rej(new Error(`ffmpeg ${code}`)));
                    });
                    await fs.rm(out, { force: true });
                }));
            }, { warmups: 1, iterations: 3 }));
        } else {
            results.push(await bench('3b_thumbnail_batch_16x_1024px', async () => {
                const batch = Array.from({ length: 16 }, () => thumbSrc);
                const outs = await addon.thumbnailBatch(batch, 320, 60);
                assert.equal(outs.length, 16);
                assert(outs[0].length > 100);
            }, { warmups: 1, iterations: 5 }));
        }

        // 3c: Animated GIF compression (480x270 24 frames -> fit under 350 KiB)
        let gifSeq = 0;
        results.push(await bench('3c_compress_gif_480x270', async () => {
            const sub = join(dir, `gif-${gifSeq++}`);
            await fs.mkdir(sub, { recursive: true });
            try {
                const out = await compressGif(gifSrcPath, sub, 350_000);
                const st = await fs.stat(out);
                assert(st.size > 12 && st.size < 350_000);
            } finally { await fs.rm(sub, { recursive: true, force: true }); }
        }, { warmups: 1, iterations: 3 }));

        // 3d: Vertical stitch 4 × (1200×800) PNG frames into one PNG
        const framePng = makeSyntheticPng(1200, 800, 77);
        if (phase === 'before') {
            const framePaths = [];
            for (let i = 0; i < 4; i++) {
                const p = join(dir, `stitch-${i}.png`);
                await fs.writeFile(p, framePng);
                framePaths.push(p);
            }
            results.push(await bench('3d_stitch_4_screenshots_1200x3200', async () => {
                const out = join(dir, 'stitched.png');
                execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', framePaths[0], '-i', framePaths[1], '-i', framePaths[2], '-i', framePaths[3], '-filter_complex', 'vstack=inputs=4', out]);
                await fs.rm(out, { force: true });
            }, { warmups: 1, iterations: 3 }));
        } else {
            results.push(await bench('3d_stitch_4_screenshots_1200x3200', async () => {
                const out = await addon.stitchPngVertical([framePng, framePng, framePng, framePng]);
                assert(out.length > 1000);
            }, { warmups: 1, iterations: 5 }));
        }

        // === STEP 4: Video Attachment Pipeline & Hardware-Accelerated Video Compression ===
        let vidSeq = 0;
        results.push(await bench('4a_compress_video_720p_6s', async () => {
            const sub = join(dir, `vid-${vidSeq++}`);
            await fs.mkdir(sub, { recursive: true });
            try {
                const out = await compressVideo(videoSrcPath, sub, 1_500_000, undefined, { general: true });
                const st = await fs.stat(out);
                assert(st.size > 0 && st.size < 1_500_000);
            } finally { await fs.rm(sub, { recursive: true, force: true }); }
        }, { warmups: 1, iterations: 3 }));

        // === STEP 5: MP4/MOV/HEIF Privacy Metadata Scrubber ===
        if (phase === 'before') {
            const { plan } = require('../src-tauri/injection/privacy-media.js');
            const reader = bytes => async (offset, length) => new Uint8Array(bytes.subarray(offset, offset + length));
            results.push(await bench('5_scrub_iso_mp4_20k_samples', async () => {
                const patches = await plan(reader(mp4ScrubBytes), mp4ScrubBytes.length);
                assert(Array.isArray(patches) && patches.length > 0);
            }, { warmups: 2, iterations: 9 }));
        } else {
            results.push(await bench('5_scrub_iso_mp4_20k_samples', async () => {
                const patches = addon.planIsoMediaScrub(mp4ScrubBytes);
                assert(Array.isArray(patches) && patches.length > 0);
            }, { warmups: 2, iterations: 9 }));
        }

        // === STEP 6: Resumable App Updater & SHA-256 Verifier (64 MiB) ===
        const { downloadMacInstaller } = require('../electron/updates.cjs');
        let upSeq = 0;
        results.push(await bench('6_updater_download_sha256_64mib', async () => {
            const sub = join(dir, `up-${upSeq++}`);
            try {
                const downloaded = await downloadMacInstaller({
                    fetch,
                    directory: sub,
                    asset: { name: 'OrbitCord-test.dmg', browser_download_url: `${baseUrl}/installer.dmg`, size: installerBytes.length, digest: installerDigest },
                });
                assert(existsSync(downloaded));
            } finally { await fs.rm(sub, { recursive: true, force: true }); }
        }, { warmups: 1, iterations: 5 }));

        // === STEP 7: Attachment Inspector & ZIP Preview (5,000 entries) ===
        const { inspectPath } = require('../electron/privacy-files.cjs');
        results.push(await bench('7a_inspect_zip_5000_entries', async () => {
            const r = await inspectPath(zipPath, 'archive.zip');
            assert.equal(r.status, 'checked');
        }, { warmups: 2, iterations: 11 }));

        const zipWindow = { Lowcord: {} };
        new Function('window', readFileSync(join(root, 'src-tauri/injection/zip-preview.js'), 'utf8'))(zipWindow);
        const zip = zipWindow.Lowcord.zipPreview;
        const found = zip.findDirectory(archive.subarray(-65536));
        const central = archive.subarray(found.offset, found.offset + found.size);
        if (phase === 'before') {
            results.push(await bench('7b_zip_preview_5000_entries', async () => {
                const r = zip.parseEntries(central, found.count);
                assert.equal(r.entries.length, 5000);
            }, { warmups: 2, iterations: 11 }));
        } else {
            results.push(await bench('7b_zip_preview_5000_entries', async () => {
                const r = addon.zipParseEntries(central, found.count);
                assert.equal(r.entries.length, 5000);
            }, { warmups: 2, iterations: 11 }));
        }

        // === STEP 8: Platform Icons (Windows ICO + macOS Bundle Icon) ===
        // 8a: Build 9-size Windows DIB ICO (16..256) with identical pre-sized bitmaps
        {
            const { windowsIconPath } = require('../electron/windows-icon.cjs');
            const sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256];
            const bitmaps = new Map(sizes.map(s => [s, Buffer.alloc(s * s * 4, 200)]));
            const fakeNativeImage = {
                createFromBuffer: () => ({
                    isEmpty: () => false,
                    resize: ({ width }) => ({ toBitmap: () => bitmaps.get(width) }),
                }),
            };
            let icoSeq = 0;
            results.push(await bench('8a_windows_ico_9_sizes', async () => {
                const sub = join(dir, `ico-${icoSeq++}`);
                const out = windowsIconPath(iconPngPath, sub, fakeNativeImage);
                const st = await fs.stat(out);
                assert(st.size > 10000);
                await fs.rm(sub, { recursive: true, force: true });
            }, { warmups: 2, iterations: 11 }));
        }

        // 8b: macOS bundle icon (real temp .app folder)
        if (process.platform === 'darwin') {
            const fakeApp = join(dir, 'TestBundle.app');
            await fs.mkdir(join(fakeApp, 'Contents/MacOS'), { recursive: true });
            const fakeExe = join(fakeApp, 'Contents/MacOS/TestBundle');
            await fs.writeFile(fakeExe, '');
            const { applyMacBundleIcon } = require('../electron/mac-icon.cjs');
            results.push(await bench('8b_macos_bundle_icon', async () => {
                await applyMacBundleIcon(iconPngPath, { executable: fakeExe, userData: dir, changed: true });
                await applyMacBundleIcon(null, { executable: fakeExe, userData: dir, changed: true });
            }, { warmups: 1, iterations: 5 }));
        }

        const report = {
            phase,
            recordedAt: new Date().toISOString(),
            platform: process.platform,
            arch: process.arch,
            cpu: cpus()[0]?.model,
            node: process.version,
            results,
        };
        await fs.mkdir(join(root, 'output'), { recursive: true });
        await fs.writeFile(outPath, JSON.stringify(report, null, 2) + '\n');
        console.log(`Saved ${phase} report to ${outPath}`);
    } finally {
        nativeBackend?.close();
        nativeMedia?.close();
        httpServer?.close();
        await fs.rm(dir, { recursive: true, force: true });
    }
}

main().catch(err => {
    console.error(err);
    process.exitCode = 1;
});
