#!/usr/bin/env node
// Builds h5box.
//
//   dist/                the library: h5box.js (+ agent.js, with agent.desktop.js) + kernel.worker.js + process.worker.js (+ display.js,
//                        and screen.js + display.worker.js + shell.js + desktop.js + desktop.files.js + webwin.js, which show the display on a page,
//                        and gpu.worker.js, a process's OpenGL ES on WebGL, with gpu.webgpu.js, its webgpu.h on WebGPU),
//                        portal.sw.js with portal.capture.js (what a portal document loads to
//                        draw itself, box.capturePortal()) and portal.app.js (window.h5box of a package's
//                        page), frame.html + frame.js (a box on an origin of its own: everything that
//                        origin serves is in this directory), and apps/<id>/, the built-in application
//                        packages (APPS: the file manager), which every image has
//   demo/dist/           the demo app bundle (with its own copies of the above)
//   demo/rootfs.h5img    the demo's root filesystem image: demo/apps' programs and the built-in packages, with numpy and pandas
//                        installed when the program package has their wheels (DEMO_WHEELS)
//
// Flags: --watch (rebuild on change)  --serve (also start the dev server)
//        --no-minify (readable output, for debugging without source maps)

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { JUST_BASH_BROWSER, patchJustBash } from '../src/lite/just-bash-patch.ts';
import { buildRootfs } from '../tools/mkrootfs.mjs';
import { appLicenses, packagesIn } from './licenses.mjs';
import { normalizeName, wheelName } from '../tools/wheels.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const watch = args.has('--watch');

const common = {
  bundle: true,
  minify: !args.has('--no-minify'),
  target: 'es2022',
  sourcemap: true,
  logLevel: 'info',
  absWorkingDir: root,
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
    // around its view (src/display/files/window.ts), which desktop.js loads with the first file window;
    // webwin.js: web windows' content (src/display/webwin.ts), which screen.js loads with the first web window.
    // audio.js: the document's side of the sound (src/audio/page.ts, docs/audio.md), loaded when a program first plays.
    {
      ...common,
      entryPoints: { ...entry, lite: 'src/lite/box.ts', screen: 'src/display/page.ts', shell: 'src/display/shell.ts', desktop: 'src/display/desktop.ts', 'desktop.files': 'src/display/files/window.ts', webwin: 'src/display/webwin.ts', audio: 'src/audio/page.ts' },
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
        // And window.h5box's calls, which a package's page loads the first time it uses them (portal/app-stub.ts).
        'portal.app': 'src/portal/app.ts',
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
    // gpu.webgpu.js: a GPU worker's webgpu.h (src/gpu/webgpu.ts, docs/webgpu.md), which it loads (importScripts) when a process first asks.
    { ...common, entryPoints: { 'gpu.webgpu': 'src/gpu/webgpu.ts' }, outdir, format: 'iife', globalName: 'h5boxWebGpu' },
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

/**
 * The built-in application packages (apps/<dir>, docs/app-packages.md): each built into dist/apps/<id>/ (its manifest,
 * entry page and icon copied, its script and stylesheet bundled), which every image the build makes has at
 * /usr/share/h5box/apps/<id>/ (tools/mkrootfs.mjs `packages`). The file manager (apps/files): react-file-manager, with
 * its uploads written into the box (apps/files/src/upload.ts in place of XMLHttpRequest) and without the font its
 * stylesheet embeds (the page's own font).
 */
export const APPS = [{ id: 'org.h5box.files', dir: 'apps/files', entry: 'src/main.tsx', out: 'files', copy: ['manifest.json', 'index.html', 'icon.svg'] }];
export const APPS_OUT = 'dist/apps';

/** react-file-manager's stylesheet without its @font-face (Nunito Sans, some 150 KB of base64). */
const noEmbeddedFont = {
  name: 'no-embedded-font',
  setup(build) {
    build.onLoad({ filter: /react-file-manager[\\/]dist[\\/]style\.css$/ }, async (args) => ({
      contents: (await fs.promises.readFile(args.path, 'utf8')).replace(/@font-face\s*\{[^}]*\}/g, ''),
      loader: 'css',
    }));
  },
};

/** The npm packages an application package's build (its `metafile`) bundles: name -> its built files they are in. */
export function appPackages(metafile) {
  const outputs = Object.entries(metafile.outputs).filter(([out]) => !out.endsWith('.map'));
  return packagesIn(outputs.map(([out, o]) => [path.basename(out), Object.keys(o.inputs)]));
}

/**
 * Copies an application package's own files next to its bundle once it is built, and writes LICENSES.txt (the
 * licences of what it bundles, scripts/licenses.mjs), which goes into images with it; not by a build that writes
 * nothing (regress-plan's).
 */
const appFiles = (app) => ({
  name: 'app-files',
  setup(build) {
    build.onEnd((result) => {
      if (build.initialOptions.write === false || result.errors.length) return;
      const out = path.join(root, APPS_OUT, app.id);
      fs.mkdirSync(out, { recursive: true });
      for (const f of app.copy) fs.copyFileSync(path.join(root, app.dir, f), path.join(out, f));
      fs.writeFileSync(path.join(out, 'LICENSES.txt'), appLicenses(app.id, appPackages(result.metafile)));
    });
  },
});

export const appBuilds = APPS.map((app) => ({
  ...common,
  entryPoints: { [app.out]: path.join(app.dir, app.entry) },
  outdir: path.join(APPS_OUT, app.id),
  format: 'iife',
  metafile: true,
  // No source maps in the image; pack-dist reads the bundled packages off them (dist/apps/<id>/*.map, not in the image).
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
  inject: [path.join(app.dir, 'src/upload.ts')],
  plugins: [noEmbeddedFont, appFiles(app)],
}));

/** The bundles, as esbuild options; npm run regress reads what goes into each (scripts/regress-plan.ts). */
export const builds = [
  // agent.js: the tools for AI agents (src/agent), a module of their own over the public API; agent.desktop.js its desktop tools.
  ...targets('dist', { h5box: 'src/index.ts', agent: 'src/agent/index.ts', 'agent.desktop': 'src/agent/desktop.ts' }),
  ...targets('demo/dist', { main: 'demo/main.ts', agent: 'src/agent/index.ts', 'agent.desktop': 'src/agent/desktop.ts' }),
  // The portal service worker of the demo's own page, with the script its documents draw themselves with. Its URL
  // determines its scope, so the demo serves it from the site root.
  { ...common, entryPoints: { 'portal.sw': 'src/portal/sw.ts', 'portal.capture': 'src/portal/capture-draw.ts', 'portal.app': 'src/portal/app.ts' }, outdir: 'demo', format: 'iife', sourcemap: false },
  ...appBuilds,
];

/** The Python packages the demo's image has installed, with what they need (mkrootfs --wheels). */
const DEMO_WHEELS = ['numpy', 'pandas'];

/** DEMO_WHEELS if the program package has Python and a wheel of each (one before them, or none, has not). */
function demoWheels(appsDir) {
  const dir = path.join(appsDir, 'wheels');
  if (!fs.existsSync(path.join(appsDir, 'python3.wasm')) || !fs.existsSync(dir)) return [];
  const there = new Set(fs.readdirSync(dir).filter((f) => f.endsWith('.whl')).map((f) => normalizeName(wheelName(f).distribution)));
  return DEMO_WHEELS.every((w) => there.has(w)) ? DEMO_WHEELS : [];
}

async function copyAssets() {
  for (const dir of ['dist', 'demo/dist']) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.copyFileSync(path.join(root, 'src/frame/frame.html'), path.join(root, dir, 'frame.html'));
  }
  fs.copyFileSync(
    path.join(root, 'node_modules/@xterm/xterm/css/xterm.css'),
    path.join(root, 'demo/dist/xterm.css'),
  );
  const appsDir = path.join(root, 'demo/apps');
  const wheels = demoWheels(appsDir);
  const m = await buildRootfs(path.join(root, 'demo/rootfs.h5img'), {
    appsDir,
    wheels,
    packages: APPS.map((app) => path.join(root, APPS_OUT, app.id)),
    onWarning: (w) => console.warn(`demo rootfs: warning: ${w}`),
  });
  const packages = wheels.length ? `, with ${wheels.join(' and ')} installed` : '';
  console.log(`demo rootfs: ${m.entries} entries, ${(m.size / 1024).toFixed(0)} KiB in a ${(m.bytes / 1024).toFixed(0)} KiB image${packages}, sha256 ${m.sha256}`);
}

if (import.meta.main) {
  // The built-in packages first, once: the demo's image has them (with --watch, the build watch() starts with).
  if (watch) {
    const built = appBuilds.map((b) => new Promise((resolve) => b.plugins.push({ name: 'built', setup: (x) => x.onEnd(() => resolve()) })));
    for (const b of appBuilds) await (await esbuild.context(b)).watch();
    await Promise.all(built);
  } else {
    await Promise.all(appBuilds.map((b) => esbuild.build(b)));
  }
  await copyAssets();
  const rest = builds.filter((b) => !appBuilds.includes(b));
  if (watch) {
    for (const b of rest) {
      const ctx = await esbuild.context(b);
      await ctx.watch();
    }
    console.log('watching for changes...');
  } else {
    await Promise.all(rest.map((b) => esbuild.build(b)));
  }
  if (args.has('--serve')) {
    spawn(process.execPath, [path.join(root, 'scripts/serve.mjs')], { stdio: 'inherit' });
  }
}
