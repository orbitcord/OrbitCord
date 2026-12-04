'use strict';
const { existsSync } = require('node:fs');
const { join, dirname, basename } = require('node:path');

let cached;
let attempted = false;

function isLowcordBinary(executable) {
    if (!executable) return true;
    const name = basename(executable).toLowerCase();
    return name === 'lowcord-native' || name === 'lowcord-native.exe' || name === 'lowcord-native.node';
}

function candidatePaths(hintExecutable) {
    const list = [];
    if (process.env.LOWCORD_NATIVE_ADDON) list.push(process.env.LOWCORD_NATIVE_ADDON);
    const lib = process.platform === 'darwin' ? 'liblowcord_native.dylib'
        : process.platform === 'win32' ? 'lowcord_native.dll' : 'liblowcord_native.so';
    if (hintExecutable) {
        const dir = dirname(hintExecutable);
        list.push(join(dir, 'lowcord-native.node'));
        list.push(join(dir, lib));
    }
    if (process.resourcesPath) {
        list.push(join(process.resourcesPath, 'native', 'lowcord-native.node'));
    }
    const root = join(__dirname, '..');
    list.push(join(root, '.lowcord', 'native', 'lowcord-native.node'));
    list.push(join(root, 'src-tauri', 'target', 'release', lib));
    list.push(join(root, 'src-tauri', 'target', 'debug', lib));
    return list;
}

function dlopenAddon(file) {
    if (file.endsWith('.node')) return require(file);
    const mod = { exports: {} };
    process.dlopen(mod, file);
    return mod.exports;
}

function loadAddon(hintExecutable) {
    if (process.env.LOWCORD_DISABLE_NAPI === '1') return null;
    if (hintExecutable && (!isLowcordBinary(hintExecutable) || !existsSync(hintExecutable))) return null;
    if (cached) return cached;
    if (attempted && !hintExecutable) return null;
    attempted = true;
    for (const file of candidatePaths(hintExecutable)) {
        if (!file || !existsSync(file)) continue;
        try {
            const mod = dlopenAddon(file);
            if (mod && typeof mod.backendCall === 'function') {
                cached = mod;
                return cached;
            }
        } catch {
            // Fall through to next candidate or CLI fallback.
        }
    }
    return null;
}

function resetAddonCache() {
    cached = undefined;
    attempted = false;
}

module.exports = { loadAddon, resetAddonCache, isLowcordBinary };
