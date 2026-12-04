const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { loadAddon } = require('./native-addon.cjs');

class NativeBackend {
    constructor(executable, dataDir) {
        this.executable = executable;
        this.dataDir = dataDir;
        this.addon = loadAddon(executable);
        if (this.addon) {
            this.closed = false;
            return;
        }
        this.pending = new Map();
        this.nextId = 0;
        this.child = spawn(executable, ['--data-dir', dataDir], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
        this.child.on('error', error => this.fail(error));
        this.child.on('exit', (code, signal) => this.fail(new Error(`Rust backend exited (${code ?? signal})`)));
        this.child.stdin.on('error', error => this.fail(error));
        this.lines = createInterface({ input: this.child.stdout });
        this.lines.on('line', line => {
            let response;
            try { response = JSON.parse(line); } catch { this.fail(new Error('Invalid Rust response')); return; }
            const request = this.pending.get(response.id);
            if (!request) return;
            this.pending.delete(response.id);
            clearTimeout(request.timer);
            if (response.error) request.reject(new Error(response.error));
            else request.resolve(response.result);
        });
    }

    call(command, args = null) {
        if (this.addon) {
            if (this.closed) return Promise.reject(new Error('Rust backend closed'));
            try {
                const payload = args == null ? undefined : JSON.stringify(args);
                return Promise.resolve(this.addon.backendCall(this.dataDir, command, payload));
            } catch (error) {
                return Promise.reject(error);
            }
        }
        if (this.error) return Promise.reject(this.error);
        if (this.pending.size >= 100) return Promise.reject(new Error('Too many native requests'));
        return new Promise((resolve, reject) => {
            const id = ++this.nextId;
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`Rust request timed out: ${command}`));
            }, 8000);
            this.pending.set(id, { resolve, reject, timer });
            this.child.stdin.write(`${JSON.stringify({ id, command, args })}\n`);
        });
    }

    fail(error) {
        this.error = error;
        if (!this.pending) return;
        for (const request of this.pending.values()) {
            clearTimeout(request.timer);
            request.reject(error);
        }
        this.pending.clear();
    }

    close() {
        if (this.addon) {
            this.closed = true;
            return;
        }
        this.child.stdin.end();
        this.lines.close();
        this.child.kill();
    }
}

module.exports = { NativeBackend };
