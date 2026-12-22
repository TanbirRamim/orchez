// Turns build/sea/host.cjs into a Node single executable named the way Tauri's externalBin
// wants it: src-tauri/binaries/orchez-host-<target triple>[.exe].
//   SEA_NODE=/path/to/node   the Node binary to embed (default: this one). Use the target's
//                            official binary when cross-building (macOS x64 on arm64).
//   TARGET_TRIPLE=...        default: rustc's host triple.
import { chmodSync, copyFileSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const APP = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const node = process.env.SEA_NODE || process.execPath;
const triple = process.env.TARGET_TRIPLE || /host: (\S+)/.exec(execFileSync('rustc', ['-vV'], { encoding: 'utf8' }))[1];
const win = triple.includes('windows');
const mac = triple.includes('apple-darwin');
const out = join(APP, 'src-tauri/binaries', `orchez-host-${triple}${win ? '.exe' : ''}`);
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', cwd: APP, ...opts });

// The blob is made by the same Node that will run it.
run(node, ['--experimental-sea-config', join(APP, 'build/sea/sea-config.json')]);
mkdirSync(dirname(out), { recursive: true });
copyFileSync(node, out);
chmodSync(out, 0o755);
if (mac) run('codesign', ['--remove-signature', out]);
if (win) {
  // node.exe is signed by the OpenJS Foundation; postject needs that signature gone.
  try {
    run('signtool', ['remove', '/s', out]);
  } catch {
    process.stderr.write('signtool not found: leaving the signature (postject may warn)\n');
  }
}
const postject = join(APP, 'node_modules/postject/dist/cli.js');
run(process.execPath, [postject, out, 'NODE_SEA_BLOB', join(APP, 'build/sea/host.blob'), '--sentinel-fuse', 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2', ...(mac ? ['--macho-segment-name', 'NODE_SEA'] : [])]);
// Ad-hoc: Tauri signs it again with the app's entitlements when it bundles.
if (mac) run('codesign', ['--sign', '-', '--force', out]);
process.stderr.write(`${out} (${(statSync(out).size / 1048576).toFixed(1)} MiB)\n`);
