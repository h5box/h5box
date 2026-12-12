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
//   /usr/share/applications, icons    with a program: its desktop entry and icon (<name>.desktop, .svg, .png
//   /etc/skel/Desktop                  next to it), and a link on a new home's desktop (desktopEntries)
//   /usr/bin/<command>                the commands of the on-demand userland (tools/userland.mjs: GNU
//                                     coreutils, grep, ...), also where BusyBox had the same name,
//                                     and the files they read (tzdata, terminfo, file's magic)
//   /usr/bin/sudo, apt, docker, ...   shims: sudo runs the command, the others say what to do instead
//   /bin/bash, /etc/bash.bashrc       with bash
//   /usr/libexec/git-core, /usr/share/git-core/templates   with git
//   /usr/lib/python3.*, python, pip    with python3 (python3-lib.tar.gz; pip -> pip3 added here)
//   /usr/lib/python3.*/site-packages   with `wheels`: those Python packages (<apps>/wheels/*.whl) and what
//                                      they need of them, as pip installs them (tools/wheels.mjs)
//   /usr/bin/node, npm, npx           with the Node.js runtime (node.jsexe; npm from npm.tar.gz)
//   /usr/lib/node, /usr/lib/h5box     with it: stand-ins for native packages (src/nodejs/standins.cjs); with
//                                     node-amaro.js next to node.jsexe, it in /usr/lib/h5box (only .ts files want it)
//   /etc/profile, /etc/shells         login files: PATH and a root@h5box:~# prompt
//   wherever `extra` puts them        the embedder's own files (Node.js modules, fonts), last
//   /root/.cache/matplotlib/fontlist-*.json   with matplotlib: its font cache, made after all of them
//                                      by the image's python3 (fontCacheEntries)
//
// The apps directory decides what the image has (appFiles below, docs/images.md): all of it but NAMED_ONLY (foot, lvgl-demo, GL demos),
// or with `programs` the files named and what they need; of its Python packages (wheels/), those `wheels` names
// and what they need.
//
// Usage: node tools/mkrootfs.mjs <out.h5img> [--apps <dir>] [--programs <name,...>] [--extra <dir>:<path>]...
//                                [--wheels <name,...>] [--first <path>]...
//        (--help says more)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import os from 'node:os';
import { parseArgs } from 'node:util';
import { imageSeconds } from './image-epoch.mjs';
import { buildImage, entriesFromDirectory, splitDirSpec, writeImage } from './mkimage.mjs';
import { agentNotes, officeCtlEntries, ON_DEMAND, onDemandEntries, shimEntries } from './userland.mjs';
import { installEntries, normalizeName, wheelName } from './wheels.mjs';
import { AMARO_FILE } from '../src/nodejs/lib.ts';
import { SCRIPT_MAGIC } from '../src/shared/jsexe.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * The files of an apps directory an image is made from; a program's name is its file's name without this.
 * Not its directories: a program package's wheels/ (Python packages, tools/wheels.mjs) is no program.
 */
const APP_FILE = /^(.+)\.(wasm|jsexe|tar\.gz|crt)$/;
const CA = 'ca-certificates.crt';
const DOCUMENT_FONTS = ['foot-data.tar.gz', 'fonts-noto-sans-sc.tar.gz', 'fonts-office.tar.gz'];

/** Files that cannot work without others: the image leaves them out when those are missing. */
export const NEEDS = {
  'npm.tar.gz': ['node.jsexe'],
  'python3.wasm': ['python3-lib.tar.gz'],
  'python3-lib.tar.gz': ['python3.wasm'],
  'git-remote-http.wasm': ['git.wasm'],
  'foot.wasm': ['foot-data.tar.gz'],
  'fonts-office.tar.gz': ['foot-data.tar.gz'],
};

/**
 * Files an image has only when `programs` names them or a named file needs them. The graphical programs use the
 * display (docs/display.md, docs/gui.md). fonts-noto-sans-sc is the optional 8 MB CJK font layer (docs/images.md).
 */
export const NAMED_ONLY = new Set([
  'foot.wasm', 'foot-data.tar.gz', 'lvgl-demo.wasm',
  'gles2-demo.wasm', 'gles3-check.wasm', 'es2gears.wasm', 'sdl3-gl-demo.wasm', 'raylib-demo.wasm', 'imgui-demo.wasm',
  'wgpu-triangle.wasm', 'wgpu-compute.wasm', 'wgpu-windows.wasm', 'imgui-wgpu-demo.wasm', 'wgpu-rs-triangle.wasm',
  'wgpu-rs-triangle-webgpu.wasm', 'wgpu-rs-triangle-both.wasm', 'wgpu-rs-compute.wasm',
  'egui-glow-demo.wasm', 'egui-wgpu-demo.wasm', 'egui-webgpu-demo.wasm', 'egui-webgpu-gl-demo.wasm',
  'fonts-noto-sans-sc.tar.gz', 'fonts-office.tar.gz', 'wl-copy.wasm', 'wl-paste.wasm',
  // Standalone *-cli.wasm entries remain for older program packages that ship them separately.
  'wordcraft.wasm', 'wordcraft-cli.wasm',
  'gridcraft.wasm', 'gridcraft-cli.wasm',
  'deckcraft.wasm',
  'pdfcraft.wasm',
  'modeling.wasm',
  'cadcraft.wasm',
  'photocraft.wasm',
]);

/**
 * Combined binaries that also serve their `*-cli` name (and llama its other tools) by argv[0] (docs/craft-onebin.md).
 * When an apps directory has `<app>.wasm` without `<cli>.wasm`, `--programs <cli>` selects `<app>.wasm`
 * and the image installs `/usr/bin/<cli>` as a symlink to `<app>`.
 */
export const CLI_ALIASES = {
  'wordcraft-cli': 'wordcraft',
  'gridcraft-cli': 'gridcraft',
  'deckcraft-cli': 'deckcraft',
  'pdfcraft-cli': 'pdfcraft',
  'modeling-cli': 'modeling',
  'cadcraft-cli': 'cadcraft',
  'photocraft-cli': 'photocraft',
  'llama-cli': 'llama',
  'llama-server': 'llama',
  'llama-bench': 'llama',
  'llama-perplexity': 'llama',
};

/** Files without which a part of a program does not work: the image has the program all the same. */
export const WANTS = {
  'git.wasm': ['git-remote-http.wasm', CA],
  'curl.wasm': [CA],
  'python3.wasm': [CA],
  'node.jsexe': [CA],
  'llama.wasm': [CA],
  'wordcraft.wasm': DOCUMENT_FONTS,
  'wordcraft-cli.wasm': DOCUMENT_FONTS,
  'gridcraft.wasm': ['fonts-noto-sans-sc.tar.gz', 'fonts-office.tar.gz'],
  'deckcraft.wasm': ['fonts-noto-sans-sc.tar.gz', 'fonts-office.tar.gz'],
  'pdfcraft.wasm': ['fonts-noto-sans-sc.tar.gz', 'fonts-office.tar.gz'],
  'modeling.wasm': ['fonts-noto-sans-sc.tar.gz'],
  'cadcraft.wasm': ['fonts-noto-sans-sc.tar.gz', 'fonts-office.tar.gz'],
  'photocraft.wasm': ['fonts-noto-sans-sc.tar.gz', 'fonts-office.tar.gz'],
  ...Object.fromEntries(ON_DEMAND.filter((l) => l.app && l.data).map((l) => [`${l.app}.wasm`, [`${l.data}.tar.gz`]])),
};

const WHY = {
  [CA]: 'HTTPS over a gateway or the direct network cannot verify servers (the fetch network brings its own authority)',
  'git-remote-http.wasm': 'git has no HTTP(S) transport',
  'foot-data.tar.gz': 'fontconfig configuration and the base fonts are missing',
  'fonts-noto-sans-sc.tar.gz': 'documents lack the bundled CJK font',
  'fonts-office.tar.gz': 'documents lack the metrics-compatible office fonts',
};

export const programName = (file) => APP_FILE.exec(file)[1];

/** The names of every file of `appsDir` an image can have, NAMED_ONLY's too: `programs` for an image with all of them (appFiles). */
export function allPrograms(appsDir) {
  const { files } = appFiles(appsDir);
  const there = appsDir && fs.existsSync(appsDir) ? fs.readdirSync(appsDir) : [];
  const named = there.filter((f) => NAMED_ONLY.has(f) && (NEEDS[f] ?? []).every((g) => there.includes(g)));
  return [...new Set([...files.keys(), ...named].map(programName))];
}

/**
 * The files of `appsDir` an image is made of (file name -> host path, in name order) and warnings about
 * what falls short: every file of the directory but NAMED_ONLY's, or with `programs` (names: file names without
 * their extension) those and the files they need or want, transitively. A file whose needs are missing is left
 * out. Throws on a name the directory has no file for, on a named program whose needs it lacks, and on a node.jsexe
 * the kernel would not run (checkNodeRuntime).
 */
export function appFiles(appsDir, programs) {
  const all = new Map();
  if (appsDir && fs.existsSync(appsDir)) {
    for (const f of fs.readdirSync(appsDir).sort()) {
      if (APP_FILE.test(f) && fs.statSync(path.join(appsDir, f)).isFile()) all.set(f, path.join(appsDir, f));
    }
  }
  let files = new Map([...all].filter(([f]) => !NAMED_ONLY.has(f)));
  if (programs) {
    const byName = new Map([...all.keys()].map((f) => [programName(f), f]));
    for (const [cli, app] of Object.entries(CLI_ALIASES)) {
      if (!byName.has(cli) && byName.has(app)) byName.set(cli, byName.get(app));
    }
    const unknown = programs.filter((name) => !byName.has(name));
    if (unknown.length) {
      throw new Error(`no ${unknown.join(', ')} in ${appsDir ?? '(no apps directory)'}; it has: ${[...byName.keys()].sort().join(' ') || 'nothing'}`);
    }
    for (const name of programs) {
      const missing = (NEEDS[byName.get(name)] ?? []).filter((f) => !all.has(f));
      if (missing.length) throw new Error(`${name} needs ${missing.join(', ')}, which ${appsDir} does not have`);
    }
    const chosen = new Set();
    const take = (f) => {
      if (chosen.has(f) || !all.has(f)) return;
      chosen.add(f);
      for (const g of [...(NEEDS[f] ?? []), ...(WANTS[f] ?? [])]) take(g);
    };
    for (const name of programs) take(byName.get(name));
    files = new Map([...all].filter(([f]) => chosen.has(f)));
  }
  const warnings = [];
  for (let again = true; again; ) {
    again = false;
    for (const f of files.keys()) {
      const missing = (NEEDS[f] ?? []).filter((g) => !files.has(g));
      if (missing.length === 0) continue;
      files.delete(f);
      warnings.push(`${f} is left out: it needs ${missing.join(', ')}`);
      again = true;
    }
  }
  for (const f of files.keys()) {
    for (const g of WANTS[f] ?? []) if (!files.has(g)) warnings.push(`${f} without ${g}: ${WHY[g] ?? `${programName(f)} misses its data`}`);
  }
  if (files.size && !files.has('busybox.wasm') && !files.has('bash.wasm')) {
    warnings.push("neither busybox.wasm nor bash.wasm: /bin/sh is the toolbox's small shell, and an agent's shell session cannot start");
  }
  if (files.has('node.jsexe')) checkNodeRuntime(files.get('node.jsexe'));
  return { files, warnings };
}

/** Throws unless `file` is a JavaScript executable the kernel of this tree runs: one of an older build is not (loader.ts). */
function checkNodeRuntime(file) {
  const head = Buffer.alloc(64);
  const fd = fs.openSync(file, 'r');
  const n = fs.readSync(fd, head, 0, head.length, 0);
  fs.closeSync(fd);
  const line = head.subarray(0, n).toString('latin1').split('\n')[0];
  if (`${line}\n` !== SCRIPT_MAGIC) {
    throw new Error(
      `${file} starts with ${JSON.stringify(line)}, not ${SCRIPT_MAGIC.trimEnd()}: the kernel would not run it; ` +
        'build it again (npm run build:node) or take it from the program package of this version',
    );
  }
}

/**
 * A program's desktop entry and icon (docs/desktop.md), files next to it in the apps directory named after it, with it in
 * an image: <name>.desktop in /usr/share/applications and, unless NoDisplay, linked from /etc/skel/Desktop (what a new
 * home's desktop starts with); <name>.svg in the hicolor theme's scalable/apps, <name>.png in its NxN/apps by its size
 * (/usr/share/pixmaps if it is not square).
 */
export function desktopEntries(appsDir, name) {
  const out = [];
  const at = (ext) => {
    const p = appsDir ? path.join(appsDir, `${name}.${ext}`) : null;
    return p && fs.existsSync(p) && fs.statSync(p).isFile() ? p : null;
  };
  const desktop = at('desktop');
  if (desktop) {
    const id = `/usr/share/applications/${name}.desktop`;
    out.push({ path: id, source: desktop, mode: 0o644 });
    if (!/^NoDisplay\s*=\s*(true|1)\s*$/m.test(fs.readFileSync(desktop, 'utf8'))) out.push({ path: `/etc/skel/Desktop/${name}.desktop`, type: 'symlink', target: id });
  }
  const svg = at('svg');
  if (svg) out.push({ path: `/usr/share/icons/hicolor/scalable/apps/${name}.svg`, source: svg, mode: 0o644 });
  const png = at('png');
  if (png) {
    const head = fs.readFileSync(png).subarray(0, 24);
    const side = head.length === 24 && head.readUInt32BE(16) === head.readUInt32BE(20) ? head.readUInt32BE(16) : 0;
    out.push({ path: side ? `/usr/share/icons/hicolor/${side}x${side}/apps/${name}.png` : `/usr/share/pixmaps/${name}.png`, source: png, mode: 0o644 });
  }
  return out;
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

/** Throws, naming it, on an `extra` whose host directory is not one or whose path in the image is not absolute. */
function checkExtra(extra) {
  for (const { from, to } of extra) {
    const st = fs.statSync(from, { throwIfNoEntry: false });
    if (!st) throw new Error(`extra: ${from}: no such directory`);
    if (!st.isDirectory()) throw new Error(`extra: ${from} is not a directory`);
    if (typeof to !== 'string' || !to.startsWith('/') || to.split('/').includes('..')) {
      throw new Error(`extra: ${to} (for ${from}) is not an absolute path in the image (without "..")`);
    }
  }
}

// The prompt of login shells: root@h5box:~# in colour (ash and bash read the same escapes).
const PS1 = String.raw`\[\e[1;32m\]\u@\h\[\e[0m\]:\[\e[1;34m\]\w\[\e[0m\]\$ `;

/**
 * The entries of the Python packages `names` (project names, as pip compares them), installed into the
 * image's site-packages (`entries` has Python's library) as the box's pip would (tools/wheels.mjs
 * installEntries): each from the one wheel of its project in <appsDir>/wheels, with the packages it
 * needs in the box (its Requires-Dist whose marker holds there) that wheels/ has and the image has not,
 * and theirs: as pip installs dependencies (no REQUESTED). Throws on a name without a wheel there or
 * with several, on a wheel the box cannot use (installEntries), on a file that another package or the
 * system has, and without Python in the image. A package needed that neither wheels/ nor the image has
 * is a warning: pip would fetch it, an image takes what it is given.
 */
function wheelEntries(appsDir, names, entries, onWarning) {
  const dir = appsDir && path.join(appsDir, 'wheels');
  const files = dir && fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.whl')).sort() : [];
  const lib = entries.map((e) => /^\/usr\/lib\/(python3\.\d+)\/site-packages\//.exec(e.path)).find(Boolean);
  if (!lib) throw new Error(`wheels: ${names.join(', ')}: the image has no Python (python3.wasm and python3-lib.tar.gz)`);
  const site = `/usr/lib/${lib[1]}/site-packages`;
  const taken = new Map(entries.map((e) => [e.path, 'the system']));
  // What site-packages has already (pip): <name>-<version>.dist-info.
  const installed = new Set(entries.map((e) => /\/site-packages\/([^/]+)-[^-/]+\.dist-info\//.exec(e.path)?.[1]).filter(Boolean).map(normalizeName));
  const wheelsOf = (project) => files.filter((f) => normalizeName(wheelName(f).distribution) === project);
  const out = [];
  const needs = [];
  // The packages named, then those they need (as they come up); each once.
  const queue = names.map((name) => ({ name, requested: true }));
  const queued = new Set(names.map(normalizeName));
  for (const { name, requested } of queue) {
    const mine = wheelsOf(normalizeName(name));
    if (mine.length !== 1) {
      throw new Error(mine.length ? `wheels: ${dir} has several wheels of ${name}: ${mine.join(', ')}` : `wheels: no wheel of ${name} in ${dir ?? '(no apps directory)'}; it has: ${files.join(' ') || 'none'}`);
    }
    const r = installEntries(mine[0], new Uint8Array(fs.readFileSync(path.join(dir, mine[0]))), { site, python: lib[1], requested });
    if (installed.has(r.project)) throw new Error(`wheels: ${name}: the image has ${r.project} already`);
    for (const e of r.entries) {
      if (taken.has(e.path)) throw new Error(`wheels: ${mine[0]} has ${e.path}, which ${taken.get(e.path)} has too`);
      taken.set(e.path, mine[0]);
    }
    installed.add(r.project);
    out.push(...r.entries);
    for (const q of r.requires) {
      needs.push([mine[0], q]);
      if (installed.has(q) || queued.has(q) || !wheelsOf(q).length) continue;
      queued.add(q);
      queue.push({ name: q, requested: false });
    }
  }
  for (const [w, q] of needs) if (!installed.has(q)) onWarning?.(`wheels: ${w} needs ${q}, which the image does not have`);
  return out;
}

/**
 * The entries of the demo's root filesystem, for tools/mkimage.mjs: with the files of `appsDir` (all, or
 * the `programs` among them; appFiles) and the Python packages `wheels` names (its wheels/; wheelEntries),
 * then the embedder's own (`extra`: each host directory `from` at `to` in the image), passing what falls
 * short, and their files that replace the system's, to `onWarning`.
 */
export async function rootfsEntries({ appsDir, programs: only, wheels = [], extra = [], onWarning } = {}) {
  checkExtra(extra);
  const entries = [];
  const addFile = (guestPath, data, mode = 0o644) => entries.push({ path: guestPath, data, mode });
  const addHostFile = (guestPath, hostPath, mode) => entries.push({ path: guestPath, source: hostPath, mode });
  /** Packs a Wasm executable pre-normalized so runtime prepareModule() hits its zero-copy fast path. */
  const addWasmFile = (guestPath, hostPath, mode) => entries.push({ path: guestPath, source: hostPath, mode, prepareWasm: true });
  const addLink = (guestPath, target) => entries.push({ path: guestPath, type: 'symlink', target });
  // Python packages need Python: picked by name, it comes along.
  const { files, warnings } = appFiles(appsDir, only && wheels.length && !only.includes('python3') ? [...only, 'python3'] : only);
  for (const w of warnings) onWarning?.(w);
  // The programs (name -> host file), in name order.
  const apps = new Map([...files].filter(([f]) => f.endsWith('.wasm')).map(([f, host]) => [programName(f), host]));
  const busybox = apps.has('busybox');
  const bash = apps.has('bash');

  // The bundled userland: one binary, many names. With BusyBox it only keeps its own.
  addWasmFile('/bin/toolbox', path.join(root, 'userland/bin/toolbox.wasm'), 0o755);
  if (busybox) {
    addWasmFile('/bin/busybox', apps.get('busybox'), 0o755);
    for (const applet of await busyboxApplets(apps.get('busybox'))) addLink(`/${applet}`, '/bin/busybox');
  } else {
    const applets = JSON.parse(fs.readFileSync(path.join(root, 'userland/applets.json'), 'utf8'));
    for (const name of applets) addLink(`/bin/${name}`, 'toolbox');
  }

  // Fake Chromium executable for Playwright (docs/browser.md): playwright-cli defaults to channel 'chrome'
  // (/opt/google/chrome/chrome); @playwright/test uses ~/.cache/ms-playwright/chromium[_headless_shell]-<rev>/...
  addFile('/opt/google/chrome/chrome', '#!/bin/toolbox chrome\n', 0o755);
  addLink('/usr/bin/h5box-chrome', '/opt/google/chrome/chrome');
  addLink('/usr/bin/h5box-webapp', '/bin/toolbox');
  for (const base of ['/root/.cache/ms-playwright', '/etc/skel/.cache/ms-playwright']) {
    for (const [dir, bin] of [
      ['chromium_headless_shell-1255', 'chrome-headless-shell-linux64/chrome-headless-shell'],
      ['chromium-1255', 'chrome-linux64/chrome'],
    ]) {
      addFile(`${base}/${dir}/INSTALLATION_COMPLETE`, '', 0o644);
      addLink(`${base}/${dir}/${bin}`, '/opt/google/chrome/chrome');
    }
  }

  // The kernel test programs double as demos. Only the files of the directory itself: the
  // fixtures in its subdirectories (dl/, py/) go into a box from the tests that use them.
  const testsDir = path.join(root, 'tests/programs/bin');
  if (fs.existsSync(testsDir)) {
    for (const f of fs.readdirSync(testsDir).sort()) {
      if (f.endsWith('.wasm')) addHostFile(`/opt/tests/${f.replace(/\.wasm$/, '')}`, path.join(testsDir, f), 0o755);
    }
  }

  // AArch64 example programs (our own static ELF fixtures, docs/arm64-jit.md). The raw ELF binaries
  // live under /opt/arm64/bin/ and /opt/arm64/<name> runs them through /bin/toolbox env so that when
  // arm64 is off (ENOEXEC), BusyBox ash does not fall back to parsing the ELF bytes as a shell script
  // and prints a clear hint pointing to ?arm64=1 instead.
  const arm64Dir = path.join(root, 'tests/programs/arm64/bin');
  const arm64Demos = ['hello', 'compute', 'threads'].filter((name) => fs.existsSync(path.join(arm64Dir, name)));
  if (arm64Demos.length) {
    const hint = 'ARM64 execution is off. Reload the demo with ?arm64=1 (or ?arm64=interp), or run h5box --arm64. See /opt/arm64/README.';
    for (const name of arm64Demos) {
      addHostFile(`/opt/arm64/bin/${name}`, path.join(arm64Dir, name), 0o755);
      const wrapper = busybox
        ? `#!/bin/sh\n/bin/toolbox env /opt/arm64/bin/${name} "$@"\nrc=$?\nif [ "$rc" -eq 126 ]; then\n  echo '${hint}' >&2\nfi\nexit "$rc"\n`
        : `#!/bin/sh\n/bin/toolbox env /opt/arm64/bin/${name} && exit 0\necho '${hint}' > /dev/stderr\nexit 126\n`;
      addFile(`/opt/arm64/${name}`, wrapper, 0o755);
    }
    addFile(
      '/opt/arm64/README',
      [
        'AArch64 Linux example programs (static ELF binaries in /opt/arm64/bin/).',
        '',
        'AArch64 execution is off by default. Turn it on before running them:',
        '  - Demo page: add ?arm64=1 to the URL (JIT translation), or ?arm64=interp (interpreter only)',
        '  - CLI / API: h5box --arm64, or boot({ arm64: true }) / boot({ arm64: { jit: false } })',
        '',
        'Examples:',
        '  /opt/arm64/hello [args...]   libc start-up, uname -m (aarch64), 64-bit math, file I/O',
        '  /opt/arm64/compute           integer checks (exits 0; try: time /opt/arm64/compute)',
        '  /opt/arm64/threads           pthreads, signals, alternate stack, fork',
        '',
        'Run your own aarch64 Linux binaries:',
        '  Drop or pick static executables (or dynamically linked musl binaries along with',
        '  /lib/ld-musl-aarch64.so.1 and any shared libraries they need) in the Files panel',
        '  (/mnt/files), copy them to /tmp or /root, chmod +x, and run them directly.',
        '',
      ].join('\n'),
    );
  }

  // Optional third-party programs (see tools/fetch-wali-apps.mjs and tools/toolchain): every one
  // is in /usr/bin, after BusyBox's links of the same name.
  for (const [name, host] of apps) {
    if (name === 'busybox') addLink('/usr/bin/busybox', '/bin/busybox');
    else addWasmFile(`/usr/bin/${name}`, host, 0o755);
    entries.push(...desktopEntries(appsDir, name));
  }
  for (const [cli, app] of Object.entries(CLI_ALIASES)) {
    if (apps.has(app) && !apps.has(cli) && !(appsDir && fs.existsSync(path.join(appsDir, `${cli}.wasm`)))) {
      addLink(`/usr/bin/${cli}`, app);
    }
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
    const file = files.get(`${name}.tar.gz`);
    return file ? unpackEntries(file, '/') : null;
  };
  // The programs of the image, with node for the Node.js runtime: what the shims and the notes may point to.
  const nodeRuntime = files.get('node.jsexe');
  const programs = new Set([...apps.keys(), ...(nodeRuntime ? ['node'] : [])]);
  entries.push(...onDemandEntries(apps, entries, archive));
  entries.push(...shimEntries((p) => entries.some((e) => e.path === p), programs));
  entries.push(...officeCtlEntries(apps));
  // What an AI agent working in the box should know (the tool interface hands it to models).
  addFile('/etc/h5box/agent.md', agentNotes(programs));
  // --- nodejs (begin) ---
  // The experimental Node.js runtime (tools/nodejs/build.mjs), a JavaScript executable, and the
  // npm of the same Node.js release as that script packs it (npm.tar.gz: one directory, npm/).
  if (nodeRuntime) {
    addHostFile('/usr/bin/node', nodeRuntime, 0o755);
    // TypeScript's type stripping (src/nodejs/lib.ts LIB_FILES), in the runtime's data directory: off require()'s paths.
    const amaro = path.join(path.dirname(nodeRuntime), AMARO_FILE);
    if (fs.existsSync(amaro)) addHostFile(`/usr/lib/h5box/${AMARO_FILE}`, amaro, 0o644);
    const npm = files.get('npm.tar.gz');
    if (npm) {
      entries.push(...unpackEntries(npm, '/usr/lib/node_modules'));
      for (const name of ['npm', 'npx']) addLink(`/usr/bin/${name}`, `../lib/node_modules/npm/bin/${name}-cli.js`);
      // The global configuration: no notices about newer versions of npm (it comes with the image).
      addFile('/usr/etc/npmrc', 'update-notifier=false\n');
    }
    entries.push(...standinEntries());
    // Pure-JS app-window library over /run/h5box/browser (App Protocol v1, docs/browser.md),
    // API-compatible with Winterreisender/webview-nodejs (resolvable via require/import 'webview-nodejs').
    for (const f of ['package.json', 'index.cjs', 'esm.mjs', 'index.d.ts']) {
      addHostFile(`/usr/lib/node/webview-nodejs/${f}`, path.join(root, 'userland/webview', f), 0o644);
    }
  }
  // --- nodejs (end) ---
  // Certificate authorities for TLS clients (curl, git): the bundle fetched by tools/toolchain/build-curl.sh.
  const caBundle = files.get(CA);
  if (caBundle) addHostFile('/etc/ssl/certs/ca-certificates.crt', caBundle, 0o644);
  // OpenSSL's default CA file, as on Alpine: Python's ssl and llama.cpp's downloads use OpenSSL's defaults.
  if (caBundle && (files.has('python3-lib.tar.gz') || files.has('llama.wasm'))) addLink('/etc/ssl/cert.pem', 'certs/ca-certificates.crt');
  // --- python (begin) ---
  // CPython (tools/toolchain/build-python.sh): /usr/bin/python3 is python3.wasm, installed above;
  // python3-lib.tar.gz is the rest of /usr (the standard library, pip, scripts and links).
  const pythonLib = files.get('python3-lib.tar.gz');
  if (pythonLib) {
    entries.push(...unpackEntries(pythonLib, '/usr'));
    // The archive has python, pip3 and pip3.x; models write `pip install`.
    const has = (p) => entries.some((e) => e.path === p);
    if (has('/usr/bin/pip3') && !has('/usr/bin/pip')) addLink('/usr/bin/pip', 'pip3');
    // Everything in a box runs as root, as in a container; pip asks PyPI for a newer pip only when told.
    addFile('/etc/pip.conf', '[global]\nroot-user-action = ignore\ndisable-pip-version-check = true\n');
    // pywebview h5box backend and .pth startup hook (docs/browser.md): lets unmodified `pip install pywebview`
    // auto-select the h5box page-host backend with zero .pyc writes on startup when webview is not imported.
    const pyDir = entries.map((e) => /^\/usr\/lib\/(python3\.\d+)(?:\/|$)/.exec(e.path)?.[1]).find(Boolean);
    if (pyDir) {
      addHostFile(`/usr/lib/${pyDir}/h5box_pywebview.py`, path.join(root, 'userland/pywebview/h5box_pywebview.py'), 0o644);
      addHostFile(`/usr/lib/${pyDir}/site-packages/_h5box_pywebview.pth`, path.join(root, 'userland/pywebview/_h5box_pywebview.pth'), 0o644);
    }
  }
  if (wheels.length) entries.push(...wheelEntries(appsDir, wheels, entries, onWarning));
  // --- python (end) ---

  // Login files. The bundled toolbox shell reads neither; BusyBox's ash and bash do.
  addFile(
    '/etc/profile',
    [
      '# Login shells read this first (the demo\'s terminal runs one).',
      'export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      'export PLAYWRIGHT_HOST_PLATFORM_OVERRIDE="${PLAYWRIGHT_HOST_PLATFORM_OVERRIDE:-ubuntu24.04-x64}"',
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
  // unbroken; that includes the " (?node=1)" and " (?arm64=1)" the demo page adds when those options
  // are off (demo/main.ts). The colours are the terminal's own.
  const sgr = (code, text) => `\x1b[${code}m${text}\x1b[0m`;
  const here = (names) => names.filter((name) => programs.has(name)).join('  ');
  const rows = [
    ['Take a tour', 'sh demo.sh'],
    // The toolbox's shell explains itself; the help of BusyBox's only names its built-ins.
    ['The shell', busybox ? '' : 'help'],
    ['Web server', busybox ? 'httpd -fvv -p 8080 -h /srv/www &' : 'httpd /srv/www &'],
    ['Kernel tests', '/opt/tests/procs'],
    ['ARM64', arm64Demos.includes('hello') ? '/opt/arm64/hello' : ''],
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
      'On the demo page /root is a volume: what you change in it is saved in the browser and comes back\n' +
      'after a reload. The rest of the system starts afresh.\n',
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

  // The embedder's own files, last, put together as cp -r would: a later file replaces what is at its path,
  // directories merge, and one the system has keeps its attributes (a host directory made by mktemp is
  // 0700, and would make /usr one). Each file that replaces the system's is a warning: a wrong path in
  // the image would quietly replace /bin/sh. Owned by root, with the image's time, as the rest; but for
  // the directories kept, the same as appending entriesFromDirectory(from, to, { mtime }).
  const system = new Map([['/', 'dir']]); // path -> type of what the system has: its entries and the directories they are in
  if (extra.length) {
    for (const e of entries) {
      system.set(e.path, e.type ?? 'file');
      for (let p = e.path; (p = p.slice(0, p.lastIndexOf('/'))); ) if (!system.has(p)) system.set(p, 'dir');
    }
  }
  for (const { from, to } of extra) {
    for (const { mtime, ...e } of entriesFromDirectory(from, to)) {
      const was = system.get(e.path);
      if (was === 'dir' && e.type === 'dir') continue;
      if (was) {
        const what = was === 'dir' ? 'directory' : was === 'symlink' ? 'symlink' : 'file';
        const host = path.join(from, path.relative(to, e.path));
        onWarning?.(`extra: ${host} replaces the system's ${what} ${e.path}${was === 'dir' ? ' and everything in it' : ''}`);
        // Gone from the system, with what was in it: what comes there next replaces the embedder's own.
        for (const p of system.keys()) if (p === e.path || p.startsWith(`${e.path}/`)) system.delete(p);
      }
      entries.push(e);
    }
  }
  return entries;
}

/** matplotlib in an image's Python: what fontCacheEntries looks for. */
const FONT_MANAGER = /^\/usr\/lib\/python3\.\d+\/site-packages\/matplotlib\/font_manager\.py$/;
/** Python that imports matplotlib's font manager, which makes its cache, and prints the cache's path. */
const MAKE_FONT_CACHE = `import os, matplotlib, matplotlib.font_manager as fm
print(os.path.join(matplotlib.get_cachedir(), f"fontlist-v{fm.FontManager.__version__}.json"))`;

/**
 * matplotlib's font cache for an image of `entries` (all of its entries: rootfsEntries' and the files added
 * after, fonts among them), as entries to add: with matplotlib in the image, the fontlist-v<version>.json its
 * first import writes in a box (HOME=/root: /root/.cache/matplotlib/), which then every box starts with; without
 * matplotlib, none. The image's own python3 makes it, in a kernel under Node, with PYTHONHASHSEED=0: matplotlib
 * collects the font files in a set, whose order would differ from one run to the next. When it cannot be made,
 * a warning and no entries: a box makes the cache on its first import, as without this step.
 */
export async function fontCacheEntries(entries, { onWarning } = {}) {
  if (!entries.some((e) => FONT_MANAGER.test(e.path))) return [];
  const { createKernel, mountImage, run } = await import('../src/node/index.ts');
  const kernel = createKernel({ log: (level, message) => level === 'error' && console.error(`[${level}] ${message}`) });
  try {
    // Uncompressed: the image is looked into once.
    await mountImage(kernel, buildImage({ entries, level: 0 }).image);
    const env = { HOME: '/root', PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', PYTHONHASHSEED: '0' };
    const r = await run(kernel, { path: '/usr/bin/python3', argv: ['python3', '-c', MAKE_FONT_CACHE], env, cwd: '/root', timeoutMs: 600000 });
    const file = r.stdout.trim();
    if (r.code !== 0 || !file.startsWith('/')) throw new Error(`python3 ${r.code === null ? `got signal ${r.signal}` : `exited with ${r.code}`}: ${r.stderr.trim().split('\n').pop()}`);
    return [{ path: file, data: await kernel.readFile(file), mode: 0o644 }];
  } catch (err) {
    onWarning?.(`matplotlib: no font cache in the image (a box makes it on its first import): ${err.message}`);
    return [];
  } finally {
    kernel.stop();
  }
}

/**
 * Writes the demo's root filesystem image (options as rootfsEntries), with matplotlib's font cache made last
 * (fontCacheEntries). Every entry gets the same time ($SOURCE_DATE_EPOCH, or IMAGE_EPOCH), so that the same files
 * always give the same image, and a browser that has its chunks cached keeps them. The result says what fell
 * short (`warnings`) and gives the image's digest (`sha256`), which boot({ rootfsSha256 }) pins it by.
 */
export async function buildRootfs(outFile, options = {}) {
  const mtime = imageSeconds() * 1000;
  const warnings = [];
  const onWarning = (w) => (warnings.push(w), options.onWarning?.(w));
  const entries = await rootfsEntries({ ...options, onWarning });
  entries.push(...(await fontCacheEntries(entries, { onWarning })));
  // Paths that lead the image's data (buildImage's `first`): those it has; a program left out leaves its entry out.
  const present = (p) => entries.some((e) => e.path === p || e.path.startsWith(`${p}/`));
  const first = (options.first ?? []).map((p) => p.replace(/\/+$/, '')).filter((p) => present(p) || (onWarning(`first: ${p} is not in the image`), false));
  const colocate = (options.colocate ?? []).map((p) => p.replace(/\/+$/, '')).filter(present);
  const imageOpts = {
    entries,
    mtime,
    ...(options.level !== undefined && { level: options.level }),
    ...(first.length && { first }),
    ...(colocate.length && { colocate }),
  };
  return { ...writeImage(outFile, imageOpts), warnings };
}

const USAGE = `usage: node tools/mkrootfs.mjs <out.h5img> [--apps <dir>] [--programs <name,...>] [--extra <dir>:<path>]...
                               [--wheels <name,...>] [--first <path>]...

Writes a root filesystem image for boot({ rootfs }) and h5box --rootfs (docs/images.md), and prints
its SHA-256, which boot({ rootfsSha256 }) pins it by.

  --apps <dir>          the programs to put in it: every file of <dir> (<name>.wasm, node.jsexe,
                        <name>.tar.gz, ca-certificates.crt) except the named-only programs and data
                        in docs/images.md (node-amaro.js goes with node.jsexe); without it, only the
                        bundled toolbox
  --programs <names>    only these of them (a name is a file name without its extension, e.g.
                        busybox,node,npm), with the files they need (npm: node; python3: its library;
                        git: its HTTP transport; HTTPS clients: ca-certificates; foot and WordCraft: fonts)
  --wheels <names>      Python packages to install into the image (e.g. numpy,pyyaml): the wheel of each
                        in <dir>/wheels, as the box's pip installs it (pip list shows it, pip uninstall
                        removes it), with the packages it needs that <dir>/wheels has; python3 comes
                        along. A wheel the box cannot use is an error. With matplotlib, the image has
                        its font cache too, made last (the fonts of --extra in it)
  --extra <dir>:<path>  your own files: the host directory <dir> at <path> in the image (absolute; / for
                        the root), after the system. Repeatable; a later file replaces what is at its
                        path (a warning where that is the system's), directories merge, those of the
                        system keeping their mode
  --first <path>        a file of the image, or a directory with what is in it (an absolute path in the
                        image), which the image keeps at the start of its data, in the order given: what the
                        first read of the image brings with its header and index, and what the kernel asks for
                        at once when the first read cut it off (docs/images.md). Repeatable; without it, the
                        order is the tree's. A path the image does not have is a warning
  -h, --help            this text

Exit status: 0 written (warnings, if any, on stderr), 1 the image cannot be made, 2 wrong usage
(also: an --extra without a path in the image or with one that is not absolute, or whose directory is not one).`;

if (import.meta.main) {
  const usage = (message) => {
    console.error(`mkrootfs: ${message}\n\n${USAGE}`);
    process.exit(2);
  };
  let args;
  try {
    args = parseArgs({
      allowPositionals: true,
      options: {
        apps: { type: 'string' },
        programs: { type: 'string' },
        wheels: { type: 'string' },
        extra: { type: 'string', multiple: true },
        first: { type: 'string', multiple: true },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    usage(err.message);
  }
  const { values, positionals } = args;
  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }
  if (positionals.length !== 1) usage('one output file is needed');
  if (values.programs !== undefined && values.apps === undefined) usage('--programs needs --apps');
  if (values.wheels !== undefined && values.apps === undefined) usage('--wheels needs --apps');
  // The path in the image is to be said: left out, a directory of fonts would be spread over /.
  const bare = (values.extra ?? []).find((spec) => !spec.includes(':'));
  if (bare !== undefined) usage(`extra: ${bare} names no path in the image (write <dir>:<path>)`);
  const extra = (values.extra ?? []).map(splitDirSpec);
  try {
    checkExtra(extra);
  } catch (err) {
    usage(err.message);
  }
  const [out] = positionals;
  const programs = values.programs?.split(',').map((p) => p.trim()).filter(Boolean);
  const wheels = values.wheels?.split(',').map((p) => p.trim()).filter(Boolean);
  try {
    const info = await buildRootfs(path.resolve(out), {
      appsDir: values.apps && path.resolve(values.apps),
      programs,
      wheels,
      extra,
      first: values.first,
      onWarning: (w) => console.error(`mkrootfs: warning: ${w}`),
    });
    console.log(`rootfs: ${info.entries} entries, ${(info.size / 1024).toFixed(0)} KiB -> ${(info.bytes / 1024).toFixed(0)} KiB ${out}\nsha256 ${info.sha256}`);
  } catch (err) {
    console.error(`mkrootfs: ${err.message}`);
    process.exit(1);
  }
}
