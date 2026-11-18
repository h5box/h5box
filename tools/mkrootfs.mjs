#!/usr/bin/env node
// Assembles the demo's root filesystem image (see tools/mkimage.mjs), which
// boot({ rootfs }) mounts and `h5box --rootfs` boots from: a small
// distribution, the kernel test programs, the optional third-party programs
// (demo/apps/*.wasm) and a few files to look at.
//
//   /bin/toolbox                      the bundled userland, in every image
//   /bin/<applet> -> toolbox          without BusyBox, toolbox is the whole userland
//   /bin/busybox                      with BusyBox: /bin/sh and every applet, linked
//   /{bin,sbin,usr/bin,usr/sbin}/*    where `busybox --install -s` puts them
//   /usr/bin/<name>                   every program in the apps directory (BusyBox by a link)
//   /usr/bin/<command>                the commands of the on-demand userland (tools/userland.mjs: GNU
//                                     coreutils, grep, ...), also where BusyBox had the same name,
//                                     and the files they read (tzdata, terminfo, file's magic)
//   /usr/bin/sudo, apt, docker, ...   shims: sudo runs the command, the others say what to do instead
//   /bin/bash, /etc/bash.bashrc       with bash
//   /usr/libexec/git-core, /usr/share/git-core/templates   with git
//   /usr/lib/python3.*, python, pip    with python3 (python3-lib.tar.gz; pip -> pip3 added here)
//   /usr/bin/node, npm, npx           with the Node.js runtime (node.jsexe; npm from npm.tar.gz)
//   /usr/lib/node, /usr/lib/h5box     with it: stand-ins for native packages (src/nodejs/standins.cjs)
//   /etc/profile, /etc/shells         login files: PATH and a root@h5box:~# prompt
//
// Usage: node tools/mkrootfs.mjs <out.h5img> [--apps <dir of extra .wasm programs>]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeImage } from './mkimage.mjs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import os from 'node:os';
import { entriesFromDirectory } from './mkimage.mjs';
import { agentNotes, onDemandEntries, shimEntries } from './userland.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nodeRuntimePath = (appsDir) => (appsDir ? path.join(appsDir, 'node.jsexe') : '');

/** The programs in `appsDir` (name -> host file), in name order. */
function listApps(appsDir) {
  const apps = new Map();
  if (!appsDir || !fs.existsSync(appsDir)) return apps;
  for (const f of fs.readdirSync(appsDir).sort()) {
    if (f.endsWith('.wasm')) apps.set(f.slice(0, -'.wasm'.length), path.join(appsDir, f));
  }
  return apps;
}

/**
 * BusyBox's applets with the directories `busybox --install` puts them in
 * ("bin/sh", "usr/sbin/httpd"), as the binary itself lists them: it runs in
 * a kernel under Node.
 */
export async function busyboxApplets(binary) {
  const { createKernel, installFile, run } = await import('../src/node/index.ts');
  const kernel = createKernel({ log: (level, message) => level === 'error' && console.error(`[${level}] ${message}`) });
  try {
    installFile(kernel, binary, '/bin/busybox');
    const r = await run(kernel, { path: '/bin/busybox', argv: ['busybox', '--list-full'], timeoutMs: 60000 });
    if (r.code !== 0) throw new Error(`${binary}: busybox --list-full failed (status ${r.status}) ${r.stderr}`);
    const applets = r.stdout.split('\n').filter((l) => l !== '');
    const bad = applets.find((a) => !/^(usr\/)?s?bin\/[^/\s]+$/.test(a) || a.endsWith('/.') || a.endsWith('/..'));
    if (bad !== undefined || applets.length === 0) throw new Error(`${binary}: unexpected applet list entry ${JSON.stringify(bad)}`);
    return applets;
  } finally {
    kernel.stop();
  }
}

/**
 * The entries of a .tar.gz archive unpacked at `guestDir` (owned by root, with the image's time).
 * The host's tar unpacks it into a temporary directory; the contents are read before it goes.
 */
function unpackEntries(archive, guestDir) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-unpack-'));
  try {
    execFileSync('tar', ['-xzf', archive, '-C', dir]);
    return entriesFromDirectory(dir, guestDir)
      .filter((e) => e.path !== guestDir)
      .map(({ mtime, source, ...e }) => (source === undefined ? e : { ...e, data: fs.readFileSync(source) }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The stand-ins for native packages without a wasm32 build (src/nodejs/standins.cjs, which says how they
 * work): the shared code in /usr/lib/h5box, one package per missing package in /usr/lib/node (Node's global
 * folder), one script per executable in /usr/lib/h5box/bin, and for the runtime, standins.json: the
 * environment variables that name those scripts and the files that get a stand-in when they throw.
 */
export function standinEntries() {
  const source = path.join(root, 'src/nodejs/standins.cjs');
  const { PACKAGES, FILES, EXECUTABLES } = createRequire(import.meta.url)(source);
  const shared = '/usr/lib/h5box/standins.cjs';
  const out = [{ path: shared, source, mode: 0o644 }];
  const script = (name, command) => `#!/usr/bin/env node\nrequire(${JSON.stringify(shared)}).run(${JSON.stringify(name)}, ${JSON.stringify(command)});\n`;
  for (const [name, entry] of Object.entries(PACKAGES)) {
    const dir = `/usr/lib/node/${name}`;
    const description = `h5box: stands in for ${entry.for}'s missing build for linux-wasm32 (see ${shared})`;
    out.push({ path: `${dir}/package.json`, data: `${JSON.stringify({ name, version: '0.0.0-h5box', description, main: 'index.js' }, null, 2)}\n`, mode: 0o644 });
    out.push({ path: `${dir}/index.js`, data: `module.exports = require(${JSON.stringify(shared)}).binding(${JSON.stringify(name)}, module);\n`, mode: 0o644 });
    for (const command of Object.keys(entry.commands ?? {})) out.push({ path: `${dir}/lib/${command}`, data: script(name, command), mode: 0o755 });
  }
  const env = [];
  for (const [name, entry] of Object.entries(EXECUTABLES)) {
    out.push({ path: `/usr/lib/h5box/bin/${name}`, data: script(name, name), mode: 0o755 });
    env.push(`${entry.env}=/usr/lib/h5box/bin/${name}`);
  }
  const index = { env, files: Object.keys(FILES) };
  out.push({ path: '/usr/lib/h5box/standins.json', data: `${JSON.stringify(index, null, 2)}\n`, mode: 0o644 });
  return out;
}

// The prompt of login shells: root@h5box:~# in colour (ash and bash read the same escapes).
const PS1 = String.raw`\[\e[1;32m\]\u@\h\[\e[0m\]:\[\e[1;34m\]\w\[\e[0m\]\$ `;

/** The entries of the demo's root filesystem, for tools/mkimage.mjs. */
export async function rootfsEntries({ appsDir } = {}) {
  const entries = [];
  const addFile = (guestPath, data, mode = 0o644) => entries.push({ path: guestPath, data, mode });
  const addHostFile = (guestPath, hostPath, mode) => entries.push({ path: guestPath, source: hostPath, mode });
  const addLink = (guestPath, target) => entries.push({ path: guestPath, type: 'symlink', target });
  const apps = listApps(appsDir);
  const busybox = apps.has('busybox');
  const bash = apps.has('bash');

  // The bundled userland: one binary, many names. With BusyBox it only keeps its own.
  addHostFile('/bin/toolbox', path.join(root, 'userland/bin/toolbox.wasm'), 0o755);
  if (busybox) {
    addHostFile('/bin/busybox', apps.get('busybox'), 0o755);
    for (const applet of await busyboxApplets(apps.get('busybox'))) addLink(`/${applet}`, '/bin/busybox');
  } else {
    const applets = JSON.parse(fs.readFileSync(path.join(root, 'userland/applets.json'), 'utf8'));
    for (const name of applets) addLink(`/bin/${name}`, 'toolbox');
  }

  // The kernel test programs double as demos.
  const testsDir = path.join(root, 'tests/programs/bin');
  if (fs.existsSync(testsDir)) {
    for (const f of fs.readdirSync(testsDir).sort()) {
      if (f.endsWith('.wasm')) addHostFile(`/opt/tests/${f.replace(/\.wasm$/, '')}`, path.join(testsDir, f), 0o755);
    }
  }

  // Optional third-party programs (see tools/fetch-wali-apps.mjs and tools/toolchain): every one
  // is in /usr/bin, after BusyBox's links of the same name.
  for (const [name, host] of apps) {
    if (name === 'busybox') addLink('/usr/bin/busybox', '/bin/busybox');
    else addHostFile(`/usr/bin/${name}`, host, 0o755);
  }
  if (bash) {
    addLink('/bin/bash', '/usr/bin/bash');
    addFile(
      '/etc/bash.bashrc',
      [
        '# Interactive bash shells read this: login shells from /etc/profile, the others from ~/.bashrc.',
        '[ -z "$PS1" ] && return',
        `PS1='${PS1}'`,
        'HISTCONTROL=ignoredups',
        'shopt -s checkwinsize',
        '',
      ].join('\n'),
    );
    addFile('/root/.bashrc', '[ -r /etc/bash.bashrc ] && . /etc/bash.bashrc\n');
  }
  if (apps.has('git')) {
    // Git's exec path: the dashed names that its transports run through /bin/sh
    // (see the top of tools/toolchain/build-git.sh), and the templates `git init` copies.
    for (const c of ['upload-pack', 'receive-pack', 'upload-archive']) addLink(`/usr/libexec/git-core/git-${c}`, '/usr/bin/git');
    entries.push({ path: '/usr/share/git-core/templates', type: 'dir', mode: 0o755 });
    // The HTTP transport is one more multi-call binary, found by these names.
    if (apps.has('git-remote-http')) {
      for (const c of ['remote-http', 'remote-https', 'remote-ftp', 'remote-ftps', 'http-fetch', 'http-push', 'http-backend']) {
        addLink(`/usr/libexec/git-core/git-${c}`, '/usr/bin/git-remote-http');
      }
    }
  }
  // The on-demand userland (tools/userland.mjs): the commands of multi-call programs (ffprobe is
  // ffmpeg), the GNU programs in place of BusyBox's applets of the same name, the files they read
  // (demo/apps/<name>.tar.gz), and answers for sudo, apt, docker, systemctl and the like.
  const archive = (name) => {
    const file = appsDir ? path.join(appsDir, `${name}.tar.gz`) : null;
    return file && fs.existsSync(file) ? unpackEntries(file, '/') : null;
  };
  // The programs of the image, with node for the Node.js runtime: what the shims and the notes may point to.
  const programs = new Set([...apps.keys(), ...(fs.existsSync(nodeRuntimePath(appsDir)) ? ['node'] : [])]);
  entries.push(...onDemandEntries(apps, entries, archive));
  entries.push(...shimEntries((p) => entries.some((e) => e.path === p), programs));
  // What an AI agent working in the box should know (the tool interface hands it to models).
  addFile('/etc/h5box/agent.md', agentNotes(programs));
  // --- nodejs (begin) ---
  // The experimental Node.js runtime (tools/nodejs/build.mjs), a JavaScript executable, and the
  // npm of the same Node.js release as that script packs it (npm.tar.gz: one directory, npm/).
  const nodeRuntime = appsDir ? path.join(appsDir, 'node.jsexe') : null;
  if (nodeRuntime && fs.existsSync(nodeRuntime)) {
    addHostFile('/usr/bin/node', nodeRuntime, 0o755);
    const npm = path.join(appsDir, 'npm.tar.gz');
    if (fs.existsSync(npm)) {
      entries.push(...unpackEntries(npm, '/usr/lib/node_modules'));
      for (const name of ['npm', 'npx']) addLink(`/usr/bin/${name}`, `../lib/node_modules/npm/bin/${name}-cli.js`);
      // The global configuration: no notices about newer versions of npm (it comes with the image).
      addFile('/usr/etc/npmrc', 'update-notifier=false\n');
    }
    entries.push(...standinEntries());
  }
  // --- nodejs (end) ---
  // Certificate authorities for TLS clients (curl, git): the bundle fetched by tools/toolchain/build-curl.sh.
  const caBundle = appsDir ? path.join(appsDir, 'ca-certificates.crt') : null;
  if (caBundle && fs.existsSync(caBundle)) addHostFile('/etc/ssl/certs/ca-certificates.crt', caBundle, 0o644);
  // --- python (begin) ---
  // CPython (tools/toolchain/build-python.sh): /usr/bin/python3 is python3.wasm, installed above;
  // python3-lib.tar.gz is the rest of /usr (the standard library, pip, scripts and links).
  const pythonLib = appsDir ? path.join(appsDir, 'python3-lib.tar.gz') : null;
  if (apps.has('python3') && pythonLib && fs.existsSync(pythonLib)) {
    entries.push(...unpackEntries(pythonLib, '/usr'));
    // The archive has python, pip3 and pip3.x; models write `pip install`.
    const has = (p) => entries.some((e) => e.path === p);
    if (has('/usr/bin/pip3') && !has('/usr/bin/pip')) addLink('/usr/bin/pip', 'pip3');
    // Everything in a box runs as root, as in a container; pip asks PyPI for a newer pip only when told.
    addFile('/etc/pip.conf', '[global]\nroot-user-action = ignore\ndisable-pip-version-check = true\n');
    // OpenSSL's default CA file, as on Alpine (Python's ssl uses OpenSSL's defaults).
    if (fs.existsSync(caBundle)) addLink('/etc/ssl/cert.pem', 'certs/ca-certificates.crt');
  }
  // --- python (end) ---

  // Login files. The bundled toolbox shell reads neither; BusyBox's ash and bash do.
  addFile(
    '/etc/profile',
    [
      '# Login shells read this first (the demo\'s terminal runs one).',
      'export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      'export PAGER=less',
      'umask 022',
      `PS1='${PS1}'`,
      'if [ -n "$BASH_VERSION" ] && [ -r /etc/bash.bashrc ]; then . /etc/bash.bashrc; fi',
      'for f in /etc/profile.d/*.sh; do [ -r "$f" ] && . "$f"; done',
      'unset f',
      '',
    ].join('\n'),
  );
  addFile('/etc/shells', ['/bin/sh', busybox && '/bin/ash', bash && '/bin/bash'].filter(Boolean).join('\n') + '\n');

  for (const [dir, mode] of [['/root', 0o700], ['/home/user', 0o755], ['/tmp', 0o1777]]) {
    entries.push({ path: dir, type: 'dir', mode });
  }
  // Vim looks for runtime defaults unless a vimrc exists; the box has no runtime files.
  if (apps.has('vim')) addFile('/root/.vimrc', 'set nocompatible\nset backspace=indent,eol,start\n');

  // The welcome text, which the demo's terminal prints: a label, then what to type. The labels are short
  // and what follows them is at most 40 characters, so no line is wider than 56 columns whatever programs
  // the image has (tests/integration/rootfs.test.ts): a terminal that narrow still shows the columns
  // unbroken; that includes the " (?node=1)" the demo page adds after node when it runs no JavaScript
  // executables (demo/main.ts). The colours are the terminal's own.
  const sgr = (code, text) => `\x1b[${code}m${text}\x1b[0m`;
  const here = (names) => names.filter((name) => programs.has(name)).join('  ');
  const rows = [
    ['Take a tour', 'sh demo.sh'],
    // The toolbox's shell explains itself; the help of BusyBox's only names its built-ins.
    ['The shell', busybox ? '' : 'help'],
    ['Web server', busybox ? 'httpd -fvv -p 8080 -h /srv/www &' : 'httpd /srv/www &'],
    ['Kernel tests', '/opt/tests/procs'],
    ['Languages', here(['python3', 'node', 'lua'])],
    ['Tools', here(['git', 'curl', 'vim', 'sqlite3', 'ffmpeg', 'jq', 'rg'])],
    ['What differs', 'cat /etc/h5box/agent.md'],
  ].filter(([, command]) => command);
  addFile(
    '/etc/motd',
    [
      '',
      `  ${sgr(1, 'Welcome to ')}${sgr('1;32', 'h5box')}`,
      '  A Linux-compatible kernel running in this browser tab.',
      '',
      sgr(2, '  Every command is a real process: a WebAssembly program'),
      sgr(2, '  in its own worker, making Linux system calls.'),
      '',
      ...rows.map(([label, command]) => `  ${sgr(2, label.padEnd(14))}${sgr(36, command)}`),
      '',
      '',
    ].join('\n'),
  );
  addFile(
    '/root/demo.sh',
    [
      '#!/bin/sh',
      '# A small tour. Run it with:  sh demo.sh',
      'echo "--- kernel ---"',
      'uname -a',
      'echo "--- processes ---"',
      'ps',
      'echo "--- a pipeline ---"',
      'seq 1 20 | grep 1 | sort -r | head -n 5',
      'echo "--- files ---"',
      'mkdir -p /tmp/demo && echo "written by pid $$" > /tmp/demo/note.txt',
      'ls -l /tmp/demo && cat /tmp/demo/note.txt',
      '',
    ].join('\n'),
    0o755,
  );
  addFile(
    '/root/README.txt',
    'This filesystem lives in memory, inside your browser tab.\n' +
      'What you change is saved in the browser and comes back after a reload, except in /tmp and /run.\n',
  );

  // A tiny site for trying portals:  httpd -p 8080 /srv/www &
  addFile(
    '/srv/www/index.html',
    [
      '<!doctype html>',
      '<meta charset="utf-8">',
      '<title>Served from a box</title>',
      '<link rel="stylesheet" href="/style.css">',
      '<h1>Hello from inside the box</h1>',
      '<p>This page was served by <code>httpd</code>, a WebAssembly process listening on a TCP port',
      'of a kernel that runs in your browser tab.</p>',
      '<p id="clock"></p>',
      '<script src="app.js"></script>',
      '',
    ].join('\n'),
  );
  addFile(
    '/srv/www/style.css',
    'body { font: 15px/1.5 system-ui, sans-serif; margin: 24px; color: #1f2328; background: #fff; }\n' +
      'h1 { font-size: 20px; } code { background: #eff1f3; padding: 1px 5px; border-radius: 4px; }\n',
  );
  addFile(
    '/srv/www/app.js',
    "document.getElementById('clock').textContent = 'Script loaded through the portal at ' + new Date().toLocaleTimeString() + '.';\n",
  );

  return entries;
}

/**
 * Writes the demo's root filesystem image. Every entry gets the same time
 * ($SOURCE_DATE_EPOCH, or the epoch), so that the same files always give the
 * same image, and a browser that has its chunks cached keeps them.
 */
export async function buildRootfs(outFile, options = {}) {
  const mtime = Number(process.env.SOURCE_DATE_EPOCH ?? 0) * 1000;
  return writeImage(outFile, { entries: await rootfsEntries(options), mtime });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const out = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--apps');
  const appsIndex = args.indexOf('--apps');
  if (!out) {
    console.error('usage: mkrootfs.mjs <out.h5img> [--apps <dir>]');
    process.exit(2);
  }
  const info = await buildRootfs(path.resolve(out), { appsDir: appsIndex >= 0 ? path.resolve(args[appsIndex + 1]) : undefined });
  console.log(`rootfs: ${info.entries} entries, ${(info.size / 1024).toFixed(0)} KiB -> ${(info.bytes / 1024).toFixed(0)} KiB ${out}`);
}
