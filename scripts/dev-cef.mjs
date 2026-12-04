import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const cefCrate = join(root, 'crates', 'lowcord-cef');
const outDir = join(root, '.lowcord', 'cef-bundle');

function run(command, args, opts = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { cwd: cefCrate, stdio: 'inherit', ...opts });
        child.on('error', reject);
        child.on('exit', code => code === 0 ? resolve() : reject(new Error(`${command} exited ${code}`)));
    });
}

const releaseFlag = process.argv.includes('--debug') ? [] : ['--release'];
await run('cargo', ['run', '--features', 'bundle', '--bin', 'lowcord-cef', '--', '--bundle', ...releaseFlag], {
    env: { ...process.env, LOWCORD_CEF_OUT: outDir, LOWCORD_REPO_ROOT: root },
});

if (process.platform === 'darwin') {
    const appExe = join(outDir, 'lowcord-cef.app', 'Contents', 'MacOS', 'lowcord-cef');
    await run(appExe, [], { cwd: root, env: { ...process.env, LOWCORD_REPO_ROOT: root } });
} else if (process.platform === 'win32') {
    await run(join(outDir, 'lowcord-cef.exe'), [], { cwd: root, env: { ...process.env, LOWCORD_REPO_ROOT: root } });
} else {
    await run(join(outDir, 'lowcord-cef'), [], { cwd: root, env: { ...process.env, LOWCORD_REPO_ROOT: root } });
}
