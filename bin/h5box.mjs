#!/usr/bin/env node
// Runs a program in a box under Node.js, with this terminal attached.
//
//   h5box                      an interactive shell
//   h5box ls -l /bin           one command
//   h5box --add ./prog.wasm prog arg...   install a program, then run it
//   h5box --mount ./dir:/work sh          mount a host directory: the box reads and writes it in place
//   h5box --mount ./dir:/work:ro sh       ... read-only
//   h5box --copy ./dir:/work sh           copy a host directory into the box's memory instead
//   h5box --image demo/rootfs.h5img       mount a root filesystem image (tools/mkimage.mjs)
//   h5box --rootfs demo/rootfs.h5img      boot from an image alone, as the demo does (npm run build
//                                         makes this one); without a command, a login shell
//   h5box --net direct --add busybox.wasm busybox wget -O - http://example.com/
//                                         reach the network (or --net wss://host/token/: a Wisp server;
//                                         --net fetch: HTTP(S) through Node's fetch(), docs/fetch-network.md)
//
// Needs Node 22.18+ (it runs h5box's TypeScript sources directly).

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { createKernel, installFile, installTree, mount, mountImage } = await import(path.join(root, 'src/node/index.ts'));

const argv = process.argv.slice(2);
const adds = [];
const mounts = [];
const copies = [];
const images = [];
let rootfs = null;
let trace = false;
// Outbound network: "direct" (this machine's network) or a Wisp server's URL.
let net = null;
let netAllowPrivate = false;
// An upstream DNS resolver for the box's DNS server (MX, TXT, SRV, ... queries).
let dns;
let jsExecutables = false;
let arm64 = false;
let arm64Jit = true;
let arm64Cache = true;
let arm64CacheDir;
while (argv.length && argv[0].startsWith('--')) {
  const flag = argv.shift();
  if (flag === '--add') adds.push(argv.shift());
  else if (flag === '--mount') mounts.push(argv.shift());
  else if (flag === '--copy') copies.push(argv.shift());
  else if (flag === '--image') images.push(argv.shift());
  else if (flag === '--rootfs') rootfs = argv.shift();
  else if (flag === '--trace') trace = true;
  else if (flag === '--net') net = argv.shift();
  else if (flag === '--net-allow-private') netAllowPrivate = true;
  else if (flag === '--dns') dns = argv.shift();
  else if (flag === '--js-executables') jsExecutables = true;
  else if (flag === '--arm64') {
    arm64 = true;
    arm64Jit = true;
  } else if (flag === '--arm64-no-jit') {
    arm64 = true;
    arm64Jit = false;
  } else if (flag === '--no-arm64-cache') arm64Cache = false;
  else if (flag === '--arm64-cache-dir') arm64CacheDir = argv.shift();
  else if (flag === '--help') {
    console.log(
      'usage: h5box [--rootfs file.h5img] [--add file.wasm]... [--mount hostdir:/path[:ro]]... [--copy hostdir:/path]...\n' +
        '             [--image file.h5img]... [--trace]\n' +
        '             [--net direct [--net-allow-private] | --net fetch | --net ws(s)://host/token/] [--dns host[:port]]\n' +
        '             [--js-executables] [--arm64 | --arm64-no-jit] [--no-arm64-cache] [--arm64-cache-dir dir]\n' +
        '             [command [args...]]\n' +
        '  --rootfs FILE        boot from an image alone, as the demo does; without a command, a login shell\n' +
        '  --mount DIR:PATH     the host directory DIR at PATH in the box, read and written in place (:ro, read-only);\n' +
        '                       regular files and directories only: no symlinks, modes or owners (docs/architecture.md)\n' +
        '  --copy DIR:PATH      a copy of DIR in the box\'s memory (symlinks and modes included); the host\'s stays untouched\n' +
        '  --net direct         reach other hosts (TCP and UDP) with this machine\'s network (public addresses\n' +
        '                       only, unless --net-allow-private; 10.0.2.2 in the box is this machine\'s loopback)\n' +
        '  --net fetch          HTTP, HTTPS and WebSocket only, made with Node\'s fetch() (the browser\'s way, without CORS)\n' +
        '  --net URL            connect through a Wisp server (such as gateway/main.ts; UDP where it allows it)\n' +
        '  --dns HOST[:PORT]    a resolver for the record types the box\'s DNS server does not answer itself\n' +
        '                       (MX, TXT, SRV, ...), asked over TCP through the network\n' +
        '  --js-executables     let JavaScript executables run (the experimental Node.js runtime): they are\n' +
        '                       not sandboxed, their code runs in this Node.js process with all its access\n' +
        '  --arm64              let AArch64 Linux programs (ELF executables) run, the code they run often\n' +
        '                       translated to WebAssembly (docs/arm64-jit.md); persists cache unless --no-arm64-cache\n' +
        '  --arm64-no-jit       the same, every instruction interpreted\n' +
        '  --no-arm64-cache     disable on-disk AArch64 translation caching\n' +
        '  --arm64-cache-dir D  store persisted AArch64 translation cache files in directory D (overrides H5BOX_CACHE_DIR)',
    );
    process.exit(0);
  } else {
    console.error(`unknown option ${flag}`);
    process.exit(2);
  }
}

const arm64Option = !arm64
  ? false
  : !arm64Jit
    ? { jit: false }
    : arm64Cache
      ? { cache: arm64CacheDir ? { dir: arm64CacheDir } : true }
      : { cache: false };

let network;
if (net === 'direct') network = { direct: true, allowPrivate: netAllowPrivate, dns };
else if (net === 'fetch') network = { fetch: true };
else if (net) network = { wisp: net, dns };
const kernel = createKernel({
  trace,
  network,
  jsExecutables,
  arm64: arm64Option,
  log: (level, message) => (trace || level !== 'debug') && level !== 'info' && console.error(`[${level}] ${message}`),
});
const readImage = (file) => {
  try {
    return new Uint8Array(readFileSync(path.resolve(file)));
  } catch (err) {
    console.error(`h5box: cannot read ${file} (${err.code}); npm run build writes demo/rootfs.h5img`);
    process.exit(2);
  }
};
const exists = (file) => {
  try {
    kernel.vfs.resolveInode(kernel.hostCtx, kernel.vfs.root, file, true, null);
    return true;
  } catch {
    return false;
  }
};
// The userland: the image given with --rootfs, or the bundled toolbox.
if (rootfs) {
  await mountImage(kernel, readImage(rootfs));
} else {
  installFile(kernel, path.join(root, 'userland/bin/toolbox.wasm'), '/bin/toolbox');
  for (const name of JSON.parse(readFileSync(path.join(root, 'userland/applets.json'), 'utf8'))) kernel.symlink('toolbox', `/bin/${name}`);
}
for (const file of images) await mountImage(kernel, readImage(file));
for (const file of adds) installFile(kernel, path.resolve(file), `/usr/bin/${path.basename(file).replace(/\.wasm$/, '')}`);
for (const spec of copies) {
  const [hostDir, guest] = spec.split(':');
  installTree(kernel, path.resolve(hostDir), guest || '/mnt');
}
for (const spec of mounts) {
  const [hostDir, guest, ro] = spec.split(':');
  try {
    await mount(kernel, guest || '/mnt', { type: 'host', directory: path.resolve(hostDir) }, ro === 'ro');
  } catch (err) {
    console.error(`h5box: cannot mount ${hostDir}: ${err.message}`);
    process.exit(2);
  }
}

// The image's login shell reads /etc/profile; the toolbox shell takes no options.
const command = argv.length ? argv : rootfs && exists('/bin/busybox') ? ['sh', '-l'] : ['sh'];
const PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const program = command[0].includes('/') ? command[0] : null;
const tty = kernel.createTty();
tty.onOutput = (data) => process.stdout.write(data);
const resize = () => tty.resize(process.stdout.columns || 80, process.stdout.rows || 24);
resize();
process.stdout.on('resize', resize);
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.on('data', (chunk) => tty.input(new Uint8Array(chunk)));
process.stdin.on('end', () => tty.input(Uint8Array.of(4)));

const resolved = program ?? PATH.split(':').map((dir) => `${dir}/${command[0]}`).find(exists);
if (!resolved) {
  console.error(`h5box: ${command[0]}: command not found`);
  process.exit(127);
}

try {
  const proc = await kernel.spawn({
    path: resolved,
    argv: command,
    env: { PATH, HOME: '/root', USER: 'root', TERM: process.env.TERM || 'xterm-256color' },
    cwd: '/root',
    tty,
  });
  const status = await kernel.waitExit(proc);
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  kernel.stop();
  process.exit((status & 0x7f) === 0 ? (status >> 8) & 0xff : 128 + (status & 0x7f));
} catch (err) {
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  console.error(`h5box: ${err.message}`);
  kernel.stop();
  process.exit(126);
}
