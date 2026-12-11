#!/usr/bin/env node
// Builds h5box.
//
//   dist/                the library: h5box.js (+ agent.js, with agent.desktop.js) + kernel.worker.js + process.worker.js (+ display.js with display.bus.js,
//                        and screen.js + display.worker.js + shell.js + desktop.js + desktop.files.js + desktop.tasks.js + desktop.notepad.js + webwin.js, which show the display on a page,
//                        and gpu.worker.js, a process's OpenGL ES on WebGL, with gpu.webgpu.js, its webgpu.h on WebGPU),
//                        portal.sw.js with portal.capture.js (what a portal document loads to
//                        draw itself, box.capturePortal()), frame.html + frame.js (a box on an origin
//                        of its own: everything that origin serves is in this directory)
//   demo/dist/           the demo app bundle (with its own copies of the above)
//   demo/rootfs.h5img    the demo's root filesystem image (the developer view's, and the browser tests'):
//                        demo/apps' programs, with numpy and pandas installed when the program package has
//                        their wheels (DEMO_WHEELS)
//   demo/desktop.h5img   the desktop page's image (demo/index.html): every program of demo/apps, with every
//                        Python package of its wheels/ installed (desktopPrograms, wheelsOf)
//
// Flags: --watch (rebuild on change)  --serve (also start the dev server)
//        --no-minify (readable output, for debugging without source maps)

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { JUST_BASH_BROWSER, patchJustBash } from '../src/lite/just-bash-patch.ts';
import { allPrograms, appFiles, buildRootfs, programName } from '../tools/mkrootfs.mjs';
import { normalizeName, wheelName } from '../tools/wheels.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const watch = args.has('--watch');

const common = {
  bundle: true,
  minify: !args.has('--no-minify'),
  target: 'es2022',
  sourcemap: true,
  // Positions only, no sources inside: the release package stays small; the sources are in the repository.
  sourcesContent: false,
  logLevel: 'info',
  absWorkingDir: root,
  // None of these bundles has node:wasi, which is the Node.js runtime's (tools/nodejs/build.mjs): the process worker's
  // WASI calls leave out what only it does (src/shared/wasi.ts).
  define: { H5BOX_UVWASI: 'false' },
};

/** just-bash's browser bundle as h5box patches it (src/lite/just-bash-patch.ts; a patch that does not fit fails the build). */
const justBashPatch = {
  name: 'just-bash-patch',
  setup(build) {
    build.onLoad({ filter: JUST_BASH_BROWSER }, async (args) => ({ contents: patchJustBash(await fs.promises.readFile(args.path, 'utf8'), args.path), loader: 'js' }));
  },
};

/**
 * agent.desktop.js: the agent's desktop tools (src/agent/desktop.ts), which agent.js loads when they are first used
 * (Toolkit.desktop()): its import of them stays an import of the file next to it. Node runs the sources as they are.
 */
const agentDesktop = {
  name: 'agent-desktop',
  setup(build) {
    const toolkit = path.join(root, 'src/agent/toolkit.ts');
    build.onResolve({ filter: /^\.\/desktop\.ts$/ }, (args) => (args.kind === 'dynamic-import' && args.importer === toolkit ? { path: './agent.desktop.js', external: true } : undefined));
  },
};

/** One library/app module plus the scripts it needs next to it: workers, portal service worker, frame page. */
function targets(outdir, entry) {
  return [
    // lite.js: the page's side of a lite box (src/lite, docs/lite.md), which boot() loads only when it falls back;
    // screen.js: the page's side of the display (src/display/page.ts), which box.display.attach() loads, and
    // shell.js: the default shell (src/display/shell.ts), which screen.js loads unless attach() is told not to;
    // desktop.js: its desktop mode (src/display/desktop.ts), which screen.js loads when attach() asks for it, with the
    // file layer its icons and its file windows share (src/display/files); desktop.files.js: what a file window has
    // around its view (src/display/files/window.ts), which desktop.js loads with the first file window; desktop.tasks.js:
    // the task manager (src/display/tasks.ts), which desktop.js loads with it; desktop.notepad.js: the notepad
    // (src/display/notepad.ts), which desktop.js loads with the first;
    // webwin.js: web windows' content (src/display/webwin.ts), which screen.js loads with the first web window.
    // audio.js: the document's side of the sound (src/audio/page.ts, docs/audio.md), loaded when a program first plays.
    // serial.page.js: the page's side of the serial ports (src/serial/page.ts, docs/serial.md), which the desktop loads with
    // its "Connect a serial device…" and a frame's document with box.serial.request().
    {
      ...common,
      entryPoints: { ...entry, lite: 'src/lite/box.ts', screen: 'src/display/page.ts', shell: 'src/display/shell.ts', desktop: 'src/display/desktop.ts', 'desktop.files': 'src/display/files/window.ts', 'desktop.tasks': 'src/display/tasks.ts', 'desktop.notepad': 'src/display/notepad.ts', 'desktop.browser': 'src/display/browser.ts', 'browser.host': 'src/browser/host.ts', webwin: 'src/display/webwin.ts', audio: 'src/audio/page.ts', 'serial.page': 'src/serial/page.ts' },
      outdir,
      format: 'esm',
      plugins: [agentDesktop],
    },
    {
      ...common,
      entryPoints: {
        'kernel.worker': 'src/kernel/worker.web.ts',
        'process.worker': 'src/runtime/worker.web.ts',
        'portal.sw': 'src/portal/sw.ts',
        // Next to portal.sw.js, which portal documents load it from when asked for a picture (not in every document).
        'portal.capture': 'src/portal/capture-draw.ts',
        // Next to portal.sw.js, loaded only in registered browser/automation tabs (docs/browser.md).
        'portal.agent': 'src/browser/agent.ts',
        frame: 'src/frame/frame.ts',
        // The display's painter (src/display/painter.ts), which screen.js starts.
        'display.worker': 'src/display/painter.ts',
        // A process's GPU worker (src/gpu), which the page (or the frame's document) starts when the kernel asks.
        'gpu.worker': 'src/gpu/worker.ts',
        // A stream's AudioWorklet (src/audio/worklet.ts), which audio.js adds to each stream's context.
        'audio.worklet': 'src/audio/worklet.ts',
      },
      outdir,
      format: 'iife',
    },
    // display.js: the display (src/display, docs/display.md), which the kernel's worker loads (importScripts) when it is enabled.
    { ...common, entryPoints: { display: 'src/display/index.ts' }, outdir, format: 'iife', globalName: 'h5boxDisplay' },
    // display.bus.js: the display's session bus with its file chooser portal (src/display/portal.ts), which the kernel's
    // worker loads (importScripts) when a process first connects to the bus.
    { ...common, entryPoints: { 'display.bus': 'src/display/portal.ts' }, outdir, format: 'iife', globalName: 'h5boxBus' },
    // display.png.js: PNG encoding for Display.capture() / screenshot() (src/display/png.ts), loaded on first capture.
    { ...common, entryPoints: { 'display.png': 'src/display/png.ts' }, outdir, format: 'iife', globalName: 'h5boxPng' },
    // display.apps.js: applications registry (src/display/apps.ts), loaded on first apps()/icon()/launch()/watchApps()/desktop attach.
    { ...common, entryPoints: { 'display.apps': 'src/display/apps.ts' }, outdir, format: 'iife', globalName: 'h5boxApps' },
    // serial.js: the serial ports' driver (src/serial/driver.ts, docs/serial.md), which the kernel's worker loads (importScripts)
    // when a box's serial ports are first asked for.
    { ...common, entryPoints: { serial: 'src/serial/driver.ts' }, outdir, format: 'iife', globalName: 'h5boxSerial' },
    // arm64.js: the runtime of AArch64 Linux programs (src/arm64/runtime.ts, docs/arm64-jit.md), which a process worker loads
    // (importScripts) when it first runs one.
    { ...common, entryPoints: { arm64: 'src/arm64/runtime.ts' }, outdir, format: 'iife', globalName: 'h5boxArm64' },
    // arm64.cache.js: persistent IndexedDB translation cache for AArch64 programs (src/arm64/cache-store.web.ts), which the
    // kernel's worker loads (importScripts) on demand only when arm64.cache is enabled.
    { ...common, entryPoints: { 'arm64.cache': 'src/arm64/cache-store.web.ts' }, outdir, format: 'iife', globalName: 'h5boxArm64Cache' },
    // gpu.webgpu.js: a GPU worker's webgpu.h (src/gpu/webgpu.ts, docs/webgpu.md), which it loads (importScripts) when a process first asks.
    { ...common, entryPoints: { 'gpu.webgpu': 'src/gpu/webgpu.ts' }, outdir, format: 'iife', globalName: 'h5boxWebGpu' },
    // gpu.vulkan.js: a GPU worker's Vulkan-on-WebGPU backend (src/gpu/vulkan.ts), loaded on first Vulkan command.
    { ...common, entryPoints: { 'gpu.vulkan': 'src/gpu/vulkan.ts' }, outdir, format: 'iife', globalName: 'h5boxVulkan' },
    // A lite box's worker: just-bash, whose browser build imports node:zlib for commands it leaves out, with h5box's patches.
    {
      ...common,
      entryPoints: { 'lite.worker': 'src/lite/worker.web.ts' },
      outdir,
      format: 'iife',
      alias: { 'node:zlib': './src/lite/zlib.ts' },
      plugins: [justBashPatch],
    },
  ];
}

/** The bundles, as esbuild options; npm run regress reads what goes into each (scripts/regress-plan.ts). */
export const builds = [
  // agent.js: the tools for AI agents (src/agent), a module of their own over the public API; agent.desktop.js its desktop tools.
  ...targets('dist', { h5box: 'src/index.ts', agent: 'src/agent/index.ts', 'agent.desktop': 'src/agent/desktop.ts' }),
  // computer.js: the desktop page (demo/index.html); not desktop.js, which is the display's desktop next to it. replay.js: the page's
  // replay column (demo/replay), with h5box/agent's tools in it, which computer.js loads once the desktop is up.
  ...targets('demo/dist', { main: 'demo/main.ts', computer: 'demo/desktop.ts', replay: 'demo/replay/index.ts', 'vulkan-bench': 'demo/vulkan-bench.ts', agent: 'src/agent/index.ts', 'agent.desktop': 'src/agent/desktop.ts' }).map((b) =>
    b.entryPoints && 'computer' in b.entryPoints ? { ...b, define: { ...b.define, __DESKTOP_ROOTFS_SHA256__: '""' } } : b,
  ),
  // The portal service worker of the demo's own page, with the script its documents draw themselves with. Its URL
  // determines its scope, so the demo serves it from the site root.
  { ...common, entryPoints: { 'portal.sw': 'src/portal/sw.ts', 'portal.capture': 'src/portal/capture-draw.ts', 'portal.agent': 'src/browser/agent.ts' }, outdir: 'demo', format: 'iife', sourcemap: false },
];

/** The Python packages demo/apps has a wheel of, when it has Python (mkrootfs --wheels). */
function wheelsOf(appsDir) {
  const dir = path.join(appsDir, 'wheels');
  if (!fs.existsSync(path.join(appsDir, 'python3.wasm')) || !fs.existsSync(dir)) return [];
  return [...new Set(fs.readdirSync(dir).filter((f) => f.endsWith('.whl')).map((f) => normalizeName(wheelName(f).distribution)))].sort();
}

/** The Python packages the demo's image has installed, with what they need: when the program package has a wheel of each. */
const DEMO_WHEELS = ['numpy', 'pandas'];

/**
 * The programs of the desktop page's image (mkrootfs --programs): every one demo/apps has, those an image leaves out
 * unless named (NAMED_ONLY: the graphical examples, the desktop's applications) too, so that the demo's desktop has
 * all there is to try. A file whose needs demo/apps lacks stays out. Null without demo/apps: the toolbox only.
 */
function desktopPrograms(appsDir) {
  const { files } = appFiles(appsDir, allPrograms(appsDir));
  return files.size ? [...new Set([...files.keys()].map(programName))] : null;
}

/**
 * What the desktop reads while it comes up: the programs' desktop entries (box.display.apps()) and their icons (attach()). They lead the
 * image's data (mkrootfs --first), where its first read brings them with the index, instead of two reads of their own after boot().
 */
const DESKTOP_FIRST = ['/usr/share/applications', '/usr/share/icons/hicolor'];

async function copyAssets() {
  for (const dir of ['dist', 'demo/dist']) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.copyFileSync(path.join(root, 'src/frame/frame.html'), path.join(root, dir, 'frame.html'));
    // The core of the AArch64 translator (docs/arm64-jit.md), which the kernel fetches when the first such program is loaded.
    fs.copyFileSync(path.join(root, 'src/arm64/core.wasm'), path.join(root, dir, 'arm64.core.wasm'));
    // SPIR-V -> WGSL translator (naga) fetched lazily by gpu.vulkan.js when a process uses Vulkan.
    fs.copyFileSync(path.join(root, 'src/gpu/naga.wasm'), path.join(root, dir, 'gpu.naga.wasm'));
  }
  fs.copyFileSync(
    path.join(root, 'node_modules/@xterm/xterm/css/xterm.css'),
    path.join(root, 'demo/dist/xterm.css'),
  );
  const appsDir = path.join(root, 'demo/apps');
  const there = wheelsOf(appsDir);
  const wheels = DEMO_WHEELS.every((w) => there.includes(w)) ? DEMO_WHEELS : [];
  const m = await buildRootfs(path.join(root, 'demo/rootfs.h5img'), {
    appsDir,
    wheels,
    onWarning: (w) => console.warn(`demo rootfs: warning: ${w}`),
  });
  const packages = wheels.length ? `, with ${wheels.join(' and ')} installed` : '';
  console.log(`demo rootfs: ${m.entries} entries, ${(m.size / 1024).toFixed(0)} KiB in a ${(m.bytes / 1024).toFixed(0)} KiB image${packages}, sha256 ${m.sha256}`);
  const programs = desktopPrograms(appsDir);
  const d = await buildRootfs(path.join(root, 'demo/desktop.h5img'), {
    appsDir: programs ? appsDir : undefined,
    programs: programs ?? undefined,
    wheels: programs ? there : [],
    first: programs ? DESKTOP_FIRST : undefined,
    // Keep /bin (high-compression BusyBox) right after DESKTOP_FIRST so Chunk 0 stays inside HEAD_PROBE (384 KiB),
    // followed immediately by /usr/share/fonts so font directories remain contiguous before Python wheel duplicates.
    colocate: programs ? ['/bin', '/usr/share/fonts'] : undefined,
    onWarning: (w) => console.warn(`desktop rootfs: warning: ${w}`),
  });
  console.log(`desktop rootfs: ${d.entries} entries, ${(d.size / 1024).toFixed(0)} KiB in a ${(d.bytes / 1024).toFixed(0)} KiB image, ${programs ? there.length : 0} Python packages, sha256 ${d.sha256}`);
  return { desktopSha256: d.sha256 };
}

if (import.meta.main) {
  const { desktopSha256 } = await copyAssets();
  const runBuilds = builds.map((b) =>
    b.outdir === 'demo/dist' && b.entryPoints && 'computer' in b.entryPoints
      ? { ...b, define: { ...b.define, __DESKTOP_ROOTFS_SHA256__: JSON.stringify(desktopSha256) } }
      : b,
  );
  if (watch) {
    for (const b of runBuilds) {
      const ctx = await esbuild.context(b);
      await ctx.watch();
    }
    console.log('watching for changes...');
  } else {
    await Promise.all(runBuilds.map((b) => esbuild.build(b)));
  }
  if (args.has('--serve')) {
    spawn(process.execPath, [path.join(root, 'scripts/serve.mjs')], { stdio: 'inherit' });
  }
}
