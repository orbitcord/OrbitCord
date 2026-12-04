const { spawn } = require('node:child_process');
const { stat, open, rename, rm } = require('node:fs/promises');
const { join } = require('node:path');
const { loadAddon } = require('./native-addon.cjs');

const failure = code => Object.assign(new Error(code), { code });
let executable, encoding = false;
const waiting = [];

async function acquire(signal) {
    signal?.throwIfAborted();
    if (!encoding) { encoding = true; return; }
    if (waiting.length >= 8) throw failure('encode-busy');
    await new Promise((resolve, reject) => {
        const entry = { resolve: () => { signal?.removeEventListener('abort', abort); resolve(); } };
        const abort = () => { waiting.splice(waiting.indexOf(entry), 1); reject(signal.reason); };
        signal?.addEventListener('abort', abort, { once: true });
        waiting.push(entry);
    });
}

function run(command, args, signal, timeout = 180_000) {
    return new Promise((resolve, reject) => {
        signal?.throwIfAborted();
        const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
        let diagnostic = '', expired = false;
        child.stderr.on('data', part => { diagnostic = (diagnostic + part).slice(-65_536); });
        const abort = () => child.kill('SIGKILL');
        signal?.addEventListener('abort', abort, { once: true });
        const timer = setTimeout(() => { expired = true; abort(); }, timeout);
        child.on('error', error => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(error); });
        child.on('close', code => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
            if (signal?.aborted) reject(signal.reason);
            else if (expired) reject(failure('encode-timeout'));
            else resolve({ code, diagnostic });
        });
    });
}

async function findFFmpeg(signal) {
    if (executable) return executable;
    const candidates = ['ffmpeg', ...(process.platform === 'darwin' ? ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'] : [])];
    for (const candidate of candidates) {
        try {
            const result = await run(candidate, ['-version'], signal, 5000);
            if (result.code === 0) return executable = candidate;
        } catch (error) { if (signal?.aborted) throw error; }
    }
    throw failure('ffmpeg-missing');
}

// Only local files reach FFmpeg. No remote URL, renderer-supplied command or
// credentials are passed to the child process. Nothing is loaded at startup.
async function compressVideo(input, directory, limit, signal, { general = false, audioInput = null, remux = false } = {}) {
    await acquire(signal);
    try {
        signal?.throwIfAborted();
        if (!Number.isSafeInteger(limit) || limit < 1000 || limit > 100_000_000) throw failure('invalid-limit');
        const addon = loadAddon();
        if (addon && typeof addon.compressVideo === 'function') {
            try {
                const out = await addon.compressVideo(input, directory, limit, Boolean(general), audioInput || null, Boolean(remux));
                signal?.throwIfAborted();
                return out;
            } catch (err) {
                if (signal?.aborted) throw signal.reason;
                throw failure(err.message || 'encode-failed');
            }
        }
        const command = await findFFmpeg(signal);
        // Only self-contained media containers: playlists and network protocols
        // never reach a demuxer. RedGIFs keeps its explicit MP4 input contract.
        const demux = general ? ['-format_whitelist', 'mov,matroska,webm,avi,mpeg,mpegts,asf,flv,ogg,gif,apng,webp_pipe'] : ['-f', 'mp4'];
        const inputs = [...demux, '-i', input, ...(audioInput ? [...demux, '-i', audioInput] : [])];
        const maps = ['-map', '0:v:0', '-map', audioInput ? '1:a:0?' : '0:a:0?', '-sn', '-dn', '-map_metadata', '-1'];
        const probe = await run(command, ['-hide_banner', '-nostdin', '-protocol_whitelist', 'file', ...inputs], signal, 10_000);
        const match = /Duration: (\d+):(\d+):([\d.]+)/.exec(probe.diagnostic);
        const seconds = match ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) : NaN;
        if (!Number.isFinite(seconds) || seconds <= 0 || seconds > (general ? 21_600 : 600)) throw failure('unsupported-duration');
        const output = join(directory, 'compressed.mp4');
        if (general && remux && /Video:\s*h264\b/i.test(probe.diagnostic) && (!/Audio:/i.test(probe.diagnostic) || /Audio:\s*aac\b/i.test(probe.diagnostic))) {
            const inputBytes = (await stat(input)).size + (audioInput ? (await stat(audioInput)).size : 0);
            if (inputBytes > 0 && inputBytes < limit * 0.92) {
                const copy = await run(command, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
                    '-protocol_whitelist', 'file', ...inputs, ...maps,
                    '-c:v', 'copy', '-c:a', 'copy', '-movflags', '+faststart', output], signal, 60_000);
                if (copy.code === 0) {
                    const { size } = await stat(output).catch(() => ({ size: 0 }));
                    if (size > 0 && size < limit) return output;
                }
            }
        }
        // Aim for about 91% of the limit (18.2 MB of 20 MB) with average
        // bitrate encoding, which lands close to its target. A maxrate equal
        // to the bitrate, and halving it after an overshoot, used to leave
        // files far under the limit. Check real bytes after each pass:
        // a file over the limit is retried at a proportionally lower rate,
        // and one well under it (below 85%, 17 MB) gets up to two passes at a
        // higher rate, keeping the largest file that fits.
        const budget = limit * 0.91;
        let bitrate = Math.floor(budget * 8 / seconds - 64_000), best = null;
        for (let attempt = 0; attempt < 3; attempt++) {
            if (bitrate < 32_000) break;
            const pass = join(directory, `pass-${attempt}.mp4`);
            const result = await run(command, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
                '-protocol_whitelist', 'file', '-threads', '2', ...inputs, ...maps,
                '-vf', "scale=w='min(720,iw)':h='min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,fps=30,setsar=1",
                '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-threads', '2', '-filter_threads', '1',
                '-b:v', String(bitrate), '-maxrate', String(Math.floor(bitrate * 1.5)), '-bufsize', String(bitrate * 3),
                '-c:a', 'aac', '-b:a', '64000', '-movflags', '+faststart', pass], signal, general ? 900_000 : 180_000);
            if (result.code !== 0) { if (best) break; throw failure('encode-failed'); }
            const { size } = await stat(pass);
            if (size > 0 && size < limit) {
                if (best && best.size >= size) { await rm(pass, { force: true }); break; }
                if (best) await rm(best.path, { force: true });
                best = { path: pass, size };
                if (size >= limit * 0.85) break;
                bitrate = Math.floor(bitrate * Math.min(2, budget / size));
                continue;
            }
            await rm(pass, { force: true });
            if (best) break;
            bitrate = Math.floor(bitrate * Math.min(0.9, (budget / Math.max(size, 1)) * 0.97));
        }
        if (best) { await rename(best.path, output); return output; }
        throw failure('too-large');
    } finally { if (waiting.length) waiting.shift().resolve(); else encoding = false; }
}

// Still images use PNG to retain transparency with FFmpeg’s built-in encoder.
// Reduce dimensions only as needed; share the video queue to bound encoding work.
async function compressImage(input, directory, limit, signal) {
    await acquire(signal);
    try {
        signal?.throwIfAborted();
        if (!Number.isSafeInteger(limit) || limit < 1000 || limit > 100_000_000) throw failure('invalid-limit');
        const addon = loadAddon();
        if (addon && typeof addon.compressImage === 'function') {
            try {
                const out = await addon.compressImage(input, directory, limit);
                signal?.throwIfAborted();
                return out;
            } catch (err) {
                if (signal?.aborted) throw signal.reason;
                if (err.message !== 'unsupported-image') throw failure(err.message || 'encode-failed');
            }
        }
        const command = await findFFmpeg(signal);
        const output = join(directory, 'compressed.png');
        let edge = 4096;
        for (let attempt = 0; attempt < 4; attempt++) {
            const result = await run(command, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
                '-protocol_whitelist', 'file', '-format_whitelist', 'image2,png_pipe,jpeg_pipe,webp_pipe,bmp_pipe,tiff_pipe,mov',
                '-threads', '2', '-i', input, '-map', '0:v:0', '-frames:v', '1', '-an', '-sn', '-dn', '-map_metadata', '-1',
                '-vf', `scale=w='min(${edge},iw)':h='min(${edge},ih)':force_original_aspect_ratio=decrease`,
                '-c:v', 'png', '-compression_level', '6',
                '-threads', '2', '-filter_threads', '1', output], signal);
            if (result.code !== 0) throw failure('encode-failed');
            const { size } = await stat(output);
            if (size > 0 && size < limit) return output;
            edge = Math.max(1, Math.floor(edge * Math.min(.8, Math.sqrt(limit * .85 / size))));
        }
        throw failure('too-large');
    } finally { if (waiting.length) waiting.shift().resolve(); else encoding = false; }
}

// GIFs keep their format. Gifsicle is optional: use its lossless optimizer
// first, then modest lossy settings. FFmpeg supplies a portable fallback using
// a two-pass palette, so palette generation never buffers the whole animation.
async function compressGif(input, directory, limit, signal) {
    await acquire(signal);
    try {
        signal?.throwIfAborted();
        if (!Number.isSafeInteger(limit) || limit < 1000 || limit > 100_000_000) throw failure('invalid-limit');
        const addon = loadAddon();
        if (addon && typeof addon.compressGif === 'function') {
            try {
                const out = await addon.compressGif(input, directory, limit);
                signal?.throwIfAborted();
                return out;
            } catch (err) {
                if (signal?.aborted) throw signal.reason;
                throw failure(err.message || 'encode-failed');
            }
        }
        const output = join(directory, 'compressed.gif');
        const fits = async () => { const { size } = await stat(output); return size >= 12 && size < limit; };
        const candidates = ['gifsicle', ...(process.platform === 'darwin' ? ['/opt/homebrew/bin/gifsicle', '/usr/local/bin/gifsicle'] : [])];
        for (const candidate of candidates) {
            try {
                const probe = await run(candidate, ['--version'], signal, 5000);
                if (probe.code !== 0) continue;
            } catch (error) { if (signal?.aborted) throw error; continue; }
            for (const options of [[], ['--lossy=30'], ['--lossy=60', '--colors=128']]) {
                const result = await run(candidate, ['--no-ignore-errors', '-O3', ...options, input, '-o', output], signal);
                if (result.code !== 0) break;
                if (await fits()) return output;
            }
            break;
        }
        const command = await findFFmpeg(signal);
        // Read the loop extension without loading the source into JS memory.
        const file = await open(input, 'r'), prefix = Buffer.alloc(65_536);
        let length;
        try { length = (await file.read(prefix, 0, prefix.length, 0)).bytesRead; } finally { await file.close(); }
        if (length < 13 || !/^GIF8[79]a/.test(prefix.toString('ascii', 0, 6))) throw failure('invalid-input');
        let loop = -1;
        for (const name of ['NETSCAPE2.0', 'ANIMEXTS1.0']) {
            const index = prefix.subarray(0, length).indexOf(Buffer.from(name));
            if (index >= 0 && index + 16 <= length && prefix[index + 11] === 3 && prefix[index + 12] === 1)
                loop = prefix.readUInt16LE(index + 13);
        }
        let edge = Math.min(960, Math.max(prefix.readUInt16LE(6), prefix.readUInt16LE(8)));
        for (let attempt = 0; attempt < 5; attempt++) {
            const colors = attempt === 0 ? 256 : attempt === 1 ? 128 : 64;
            // First pass keeps dimensions and timing; later passes cap frame
            // rate without increasing it, and shrink dimensions to fit.
            const resize = attempt === 0 ? 'null' : `scale=w='min(${edge},iw)':h='min(${edge},ih)':force_original_aspect_ratio=decrease:flags=lanczos,fps=fps='min(source_fps,${attempt < 3 ? 20 : 12})'`;
            const inputs = ['-protocol_whitelist', 'file', '-format_whitelist', 'gif', '-threads', '2', '-ignore_loop', '1', '-i', input];
            const palette = join(directory, 'gif-palette.png');
            const generated = await run(command, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
                ...inputs, '-vf', `${resize},palettegen=max_colors=${colors}:reserve_transparent=1`,
                '-frames:v', '1', '-filter_threads', '1', '-threads', '1', palette], signal);
            if (generated.code !== 0) throw failure('encode-failed');
            const result = await run(command, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
                ...inputs, '-protocol_whitelist', 'file', '-format_whitelist', 'png_pipe', '-i', palette,
                '-an', '-sn', '-dn', '-map_metadata', '-1', '-filter_complex',
                `[0:v]${resize}[v];[v][1:v]paletteuse=dither=bayer:bayer_scale=3:alpha_threshold=128`,
                '-filter_complex_threads', '1', '-threads', '2', '-c:v', 'gif', '-loop', String(loop), output], signal);
            if (result.code !== 0) throw failure('encode-failed');
            if (await fits()) return output;
            const { size } = await stat(output);
            edge = Math.max(Math.min(128, edge), Math.floor(edge * Math.min(.8, Math.sqrt(limit * .85 / size))));
        }
        throw failure('gif-too-large');
    } finally { if (waiting.length) waiting.shift().resolve(); else encoding = false; }
}

// Edit photos for videos: trim and join up to five clips, fit each into the
// first clip's frame, rotate or flip, black out cover boxes, crop, and
// optionally drop the sound. The page sends numbers only; every filter string
// is built and checked here.
const MAX_CLIPS = 5;
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const seconds = value => Number.isFinite(value) && value >= 0 && value <= 21_600;
const even = value => Math.max(2, value - value % 2);
// Checks an edit and returns it with the frame rounded to even sizes, as H.264
// in 4:2:0 needs; crop and boxes are clamped to that frame.
function checkEdit(edit, clipCount) {
    if (!edit || typeof edit !== 'object') throw failure('invalid-edit');
    const { transpose, hflip, vflip, width, height, crop, boxes, mute = false, clips } = edit;
    if (!(transpose === null || integer(transpose, 0, 3)) || typeof hflip !== 'boolean' || typeof vflip !== 'boolean' || typeof mute !== 'boolean'
        || !integer(width, 2, 16384) || !integer(height, 2, 16384) || !Array.isArray(boxes) || boxes.length > 64
        || !Array.isArray(clips) || clips.length < 1 || clips.length > MAX_CLIPS || (clipCount !== undefined && clips.length !== clipCount)) throw failure('invalid-edit');
    for (const clip of clips) if (!clip || !seconds(clip.start) || !seconds(clip.end) || clip.end - clip.start < .1) throw failure('invalid-edit');
    const rect = value => {
        if (!value || !integer(value.x, 0, width - 1) || !integer(value.y, 0, height - 1)
            || !integer(value.width, 1, width - value.x) || !integer(value.height, 1, height - value.y)) throw failure('invalid-edit');
        return value;
    };
    const frame = { width: even(width), height: even(height) };
    const fit = value => ({ x: Math.min(value.x, frame.width - 1), y: Math.min(value.y, frame.height - 1),
        width: Math.max(1, Math.min(value.width, frame.width - Math.min(value.x, frame.width - 1))),
        height: Math.max(1, Math.min(value.height, frame.height - Math.min(value.y, frame.height - 1))) });
    return { transpose, hflip, vflip, mute, frame, crop: fit(rect(crop)), boxes: boxes.map(rect).map(fit),
        clips: clips.map(({ start, end }) => ({ start: Math.round(start * 1000) / 1000, end: Math.round(end * 1000) / 1000 })) };
}
// The filter for the joined clips. `audio` says which clips have sound.
function editGraph(edit, audio) {
    const { transpose, hflip, vflip, mute, frame, crop, boxes, clips } = edit;
    // Clips are fitted in the source orientation, before any turn.
    const source = transpose === null ? frame : { width: frame.height, height: frame.width };
    const sound = !mute && audio.some(Boolean), many = clips.length > 1, parts = [], joined = [];
    clips.forEach((clip, index) => {
        parts.push(`[${index}:v]scale=${source.width}:${source.height}:force_original_aspect_ratio=decrease,pad=${source.width}:${source.height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1${many ? ',fps=30' : ''},format=yuv420p[v${index}]`);
        joined.push(`[v${index}]`);
        if (!sound) return;
        parts.push(audio[index] ? `[${index}:a]aresample=48000,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS[a${index}]`
            : `anullsrc=r=48000:cl=stereo,atrim=duration=${(clip.end - clip.start).toFixed(3)}[a${index}]`);
        joined.push(`[a${index}]`);
    });
    parts.push(`${joined.join('')}concat=n=${clips.length}:v=1:a=${sound ? 1 : 0}[joined${sound ? '][sound' : ''}]`);
    const filters = [];
    if (transpose !== null) filters.push(`transpose=${transpose}`);
    if (hflip) filters.push('hflip');
    if (vflip) filters.push('vflip');
    for (const box of boxes) filters.push(`drawbox=x=${box.x}:y=${box.y}:w=${box.width}:h=${box.height}:color=black:t=fill`);
    filters.push(`crop=${even(crop.width)}:${even(crop.height)}:${crop.x}:${crop.y}`, 'setsar=1', 'format=yuv420p');
    parts.push(`[joined]${filters.join(',')}[out]`);
    return { graph: parts.join(';'), sound };
}
async function editVideo(inputs, directory, signal, edit) {
    const checked = checkEdit(edit, inputs.length);
    await acquire(signal);
    try {
        signal?.throwIfAborted();
        const command = await findFFmpeg(signal);
        const demux = ['-format_whitelist', 'mov,matroska,webm'];
        const audio = [];
        for (const [index, input] of inputs.entries()) {
            const probe = await run(command, ['-hide_banner', '-nostdin', '-protocol_whitelist', 'file', ...demux, '-i', input], signal, 10_000);
            const match = /Duration: (\d+):(\d+):([\d.]+)/.exec(probe.diagnostic);
            const length = match ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) : NaN;
            if (!Number.isFinite(length) || length <= 0 || length > 21_600 || checked.clips[index].start >= length) throw failure('unsupported-duration');
            audio.push(/Stream #\d+:\d+[^:]*: Audio:/.test(probe.diagnostic));
        }
        const { graph, sound } = editGraph(checked, audio);
        const output = join(directory, 'edited.mp4');
        const sources = checked.clips.flatMap((clip, index) => ['-ss', clip.start.toFixed(3), '-t', (clip.end - clip.start).toFixed(3), ...demux, '-i', inputs[index]]);
        const result = await run(command, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
            '-protocol_whitelist', 'file', '-threads', '2', ...sources,
            '-filter_complex', graph, '-filter_complex_threads', '1', '-map', '[out]', ...(sound ? ['-map', '[sound]', '-c:a', 'aac', '-b:a', '160000'] : ['-an']),
            '-sn', '-dn', '-map_metadata', '-1',
            '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-threads', '2', '-movflags', '+faststart', output], signal, 1_800_000);
        if (result.code !== 0) throw failure('encode-failed');
        return output;
    } finally { if (waiting.length) waiting.shift().resolve(); else encoding = false; }
}

module.exports = { compressVideo, compressImage, compressGif, editVideo, checkEdit, editGraph, MAX_CLIPS };
