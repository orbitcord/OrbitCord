const { spawn } = require('node:child_process');
const { loadAddon } = require('./native-addon.cjs');
let executable = process.env.LOWCORD_NATIVE_MEDIA, shared;
const services = new Set();

class MediaService {
    constructor(binary = executable) {
        this.addon = loadAddon(binary);
        if (this.addon && typeof this.addon.gifNew === 'function') {
            this.error = null;
            this.handles = new Set();
            services.add(this);
            return;
        }
        if (!binary) throw new Error('Native media backend is not configured');
        this.child = spawn(binary, ['--media-service'], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
        this.pending = new Map(); this.next = 0; this.parts = []; this.length = 0; this.expected = 8;
        this.header = null; this.error = null; services.add(this);
        this.child.on('error', error => this.fail(error));
        this.child.once('exit', () => { this.fail(new Error('Native media backend exited')); services.delete(this); });
        this.child.stdin.on('error', error => this.fail(error));
        this.child.stdout.on('data', chunk => this.receive(chunk));
        this.active(false);
    }
    active(value) {
        if (!this.child) return;
        for (const stream of [this.child, this.child.stdin, this.child.stdout]) stream[value ? 'ref' : 'unref']?.();
    }
    receive(chunk) {
        while (chunk.length) {
            const n = Math.min(chunk.length, this.expected - this.length);
            this.parts.push(chunk.subarray(0, n)); this.length += n; chunk = chunk.subarray(n);
            if (this.length !== this.expected) continue;
            const bytes = Buffer.concat(this.parts, this.length); this.parts = []; this.length = 0;
            if (!this.header) {
                const h = bytes.readUInt32LE(0), n = bytes.readUInt32LE(4);
                if (h < 2 || h > 8 * 1024 * 1024 || n > 64 * 1024 * 1024) { this.fail(new Error('Invalid media response')); this.child.kill(); return; }
                this.header = { h, n }; this.expected = h + n;
            } else {
                const { h } = this.header; this.header = null; this.expected = 8;
                try {
                    const result = JSON.parse(bytes.toString('utf8', 0, h)); const entry = this.pending.get(result.id);
                    if (!entry) continue;
                    this.pending.delete(result.id); clearTimeout(entry.timer);
                    if (!this.pending.size) this.active(false);
                    if (result.error) entry.reject(new Error(result.error)); else entry.resolve({ value: result.result, bytes: bytes.subarray(h) });
                } catch (error) { this.fail(error); this.child.kill(); return; }
            }
        }
    }
    call(command, args = {}, bytes = Buffer.alloc(0), timeout = 30_000) {
        if (this.addon) {
            if (this.error) return Promise.reject(this.error);
            try {
                if (command === 'gif_new') {
                    const id = this.addon.gifNew(args.width, args.height, args.fps);
                    this.handles.add(id);
                    return Promise.resolve({ value: id, bytes: Buffer.alloc(0) });
                }
                if (command === 'gif_sample') {
                    this.addon.gifSample(args.handle, bytes);
                    return Promise.resolve({ value: null, bytes: Buffer.alloc(0) });
                }
                if (command === 'gif_start') {
                    const out = this.addon.gifStart(args.handle);
                    return Promise.resolve({ value: null, bytes: out });
                }
                if (command === 'gif_frame') {
                    const out = this.addon.gifFrame(args.handle, bytes, args.index);
                    return Promise.resolve({ value: null, bytes: out });
                }
                if (command === 'gif_close') {
                    this.addon.gifClose(args.handle);
                    this.handles.delete(args.handle);
                    return Promise.resolve({ value: null, bytes: Buffer.alloc(0) });
                }
                return Promise.reject(new Error('unknown media command'));
            } catch (error) {
                return Promise.reject(error);
            }
        }
        if (this.error) return Promise.reject(this.error);
        if (this.pending.size >= 128) return Promise.reject(new Error('Native media busy'));
        return new Promise((resolve, reject) => {
            const id = ++this.next, json = Buffer.from(JSON.stringify({ id, command, args }));
            if (json.length > 65536 || bytes.length > 64 * 1024 * 1024) { reject(new Error('Media request too large')); return; }
            this.active(true);
            const timer = setTimeout(() => { this.fail(new Error(`Native media timed out: ${command}`)); this.child.kill(); }, timeout);
            this.pending.set(id, { resolve, reject, timer });
            const head = Buffer.alloc(8); head.writeUInt32LE(json.length); head.writeUInt32LE(bytes.length, 4);
            this.child.stdin.cork(); this.child.stdin.write(head); this.child.stdin.write(json); this.child.stdin.write(bytes); this.child.stdin.uncork();
        });
    }
    fail(error) {
        this.error = error;
        if (!this.pending) return;
        for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(error); }
        this.pending.clear();
    }
    close() {
        if (this.addon) {
            for (const id of this.handles) { try { this.addon.gifClose(id); } catch {} }
            this.handles.clear();
            this.error = new Error('Native media backend closed');
            services.delete(this);
            return;
        }
        this.child.stdin.end();
    }
}
function configure(binary) { executable = binary; }
function enabled() { return Boolean(executable || loadAddon()); }
function service() { if (!shared || shared.error) shared = new MediaService(); return shared; }
function close() { for (const s of [...services]) s.close(); shared = null; }
module.exports = { MediaService, configure, enabled, service, close };
