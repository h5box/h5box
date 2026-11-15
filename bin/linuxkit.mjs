#!/usr/bin/env node
// Runs a program in a linuxkit pod under Node.js, with this terminal attached.
//
//   linuxkit                      an interactive shell
//   linuxkit ls -l /bin           one command
//   linuxkit --add ./prog.wasm prog arg...   install a program, then run it
//   linuxkit --mount ./dir:/work sh          copy a host directory into the pod
//
// Needs Node 22.18+ (it runs linuxkit's TypeScript sources directly).

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { createKernel, installFile, installTree } = await import(path.join(root, 'src/node/index.ts'));

const argv = process.argv.slice(2);
const adds = [];
const mounts = [];
let trace = false;
while (argv.length && argv[0].startsWith('--')) {
  const flag = argv.shift();
  if (flag === '--add') adds.push(argv.shift());
  else if (flag === '--mount') mounts.push(argv.shift());
  else if (flag === '--trace') trace = true;
  else if (flag === '--help') {
    console.log('usage: linuxkit [--add file.wasm]... [--mount hostdir:/path]... [--trace] [command [args...]]');
    process.exit(0);
  } else {
    console.error(`unknown option ${flag}`);
    process.exit(2);
  }
}

const kernel = createKernel({ trace, log: (level, message) => (trace || level !== 'debug') && level !== 'info' && console.error(`[${level}] ${message}`) });
installFile(kernel, path.join(root, 'userland/bin/box.wasm'), '/bin/box');
for (const name of JSON.parse(readFileSync(path.join(root, 'userland/applets.json'), 'utf8'))) kernel.symlink('box', `/bin/${name}`);
for (const file of adds) installFile(kernel, path.resolve(file), `/usr/bin/${path.basename(file).replace(/\.wasm$/, '')}`);
for (const spec of mounts) {
  const [hostDir, guest] = spec.split(':');
  installTree(kernel, path.resolve(hostDir), guest || '/mnt');
}

const command = argv.length ? argv : ['sh'];
const program = command[0].includes('/') ? command[0] : null;
const tty = kernel.createTty();
tty.onOutput = (data) => process.stdout.write(data);
const resize = () => tty.resize(process.stdout.columns || 80, process.stdout.rows || 24);
resize();
process.stdout.on('resize', resize);
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.on('data', (chunk) => tty.input(new Uint8Array(chunk)));
process.stdin.on('end', () => tty.input(Uint8Array.of(4)));

let resolved = program;
if (!resolved) {
  for (const dir of ['/usr/local/bin', '/usr/bin', '/bin']) {
    try {
      kernel.vfs.resolveInode(kernel.hostCtx, kernel.vfs.root, `${dir}/${command[0]}`, true, null);
      resolved = `${dir}/${command[0]}`;
      break;
    } catch {
      /* keep looking */
    }
  }
}
if (!resolved) {
  console.error(`linuxkit: ${command[0]}: command not found`);
  process.exit(127);
}

try {
  const proc = await kernel.spawn({
    path: resolved,
    argv: command,
    env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/root', USER: 'root', TERM: process.env.TERM || 'xterm-256color' },
    cwd: '/root',
    tty,
  });
  const status = await kernel.waitExit(proc);
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  kernel.stop();
  process.exit((status & 0x7f) === 0 ? (status >> 8) & 0xff : 128 + (status & 0x7f));
} catch (err) {
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  console.error(`linuxkit: ${err.message}`);
  kernel.stop();
  process.exit(126);
}
