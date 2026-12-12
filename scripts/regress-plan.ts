// What `npm run regress` runs for a change (docs/testing.md): the lanes, and in each lane the test files
// or browser step files the change reaches. A test file depends on what it imports (esbuild's metafile,
// literal dynamic imports included), on the repository files its code names in string literals
// (path.join(root, 'gateway/server.ts'), new URL('./x', import.meta.url)), and on what RULES give it. A
// browser step depends on that and on the bundles its page loads (the build's metafile): every step on
// the core bundles, a step file on an edge bundle when its source uses it (USES). A change of the image maker's
// lists alone (LISTS) runs what names their changed entries. A changed path that none of these covers and that
// is not documentation makes the plan run everything (`unknown`).

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';
import { isNodeInput } from './regress-node.ts';
import { treeFiles } from './tree.ts';

export type Tier = 'affected' | 'full';
export const LANES = ['typecheck', 'unit', 'integration', 'e2e:chromium', 'e2e:firefox', 'e2e:webkit', 'e2e-noapps:chromium'] as const;
export type Lane = (typeof LANES)[number];
/** The lanes of a change in `affected`, and of a path nothing covers. */
const GATE: Lane[] = ['typecheck', 'unit', 'integration', 'e2e:chromium', 'e2e:firefox'];
const BROWSER_GATE: Lane[] = ['e2e:chromium', 'e2e:firefox'];
/** Lanes whose failures are listed but do not fail the run (docs/status.md, 回归与各浏览器). */
export const RECORD_ONLY: Lane[] = ['e2e:webkit'];

/** The test files of the Node lanes, as `npm run test:unit` and `test:integration` give them (a test keeps the two in step). */
export const NODE_TESTS = {
  unit: { dir: 'tests/unit', preload: 'src/lite/just-bash-register.ts' },
  integration: { dir: 'tests/integration', preload: null },
} as const;
export type NodeLane = keyof typeof NODE_TESTS;
const testFile = (lane: NodeLane, f: string): boolean => path.posix.dirname(f) === NODE_TESTS[lane].dir && f.endsWith('.test.ts');
export const STEPS_DIR = 'tests/e2e/steps';
/** The step unit for the steps written in tests/e2e/run.mjs itself (run.mjs's STEP_FILES name for them). */
export const OWN_STEPS = 'run.mjs';
const RUNNER = 'tests/e2e/run.mjs';
/** Checks the rules against the whole tree: in the unit lane whenever a plan runs any test. */
export const PLANNER_TEST = 'tests/unit/regress.test.ts';
/** Reads the code of src/, tests/ and scripts/ for reads of the wall clock that do not say why: in the unit lane whenever that code changes. */
export const CLOCK_TEST = 'tests/unit/wall-clock.test.ts';
export const CLOCK_CHECKED = /^(src|tests|scripts)\/.+\.(ts|mts|cts|mjs|cjs|js)$/;

/** The browser bundles (scripts/build.mjs's outputs, by file name): every step loads the core ones. */
export const CORE_BUNDLES = ['main.js', 'h5box.js', 'kernel.worker.js', 'process.worker.js'];
/** The edge bundles, and how a step's source shows it uses one (its file or a tests/e2e helper it imports). */
export const USES: Record<string, { bundles: string[]; source: RegExp }> = {
  lite: { bundles: ['lite.js', 'lite.worker.js'], source: /fallback:\s*['"]lite['"]|\blite(?:\.worker)?\.js\b/ },
  frame: { bundles: ['frame.js'], source: /\bframe\.(?:html|js)\b|[{,]\s*frame\s*[:,}]|[?&]frame=/ },
  portal: { bundles: ['portal.sw.js', 'portal.capture.js'], source: /portal/i },
  agent: { bundles: ['agent.js', 'agent.desktop.js'], source: /\bagent\.js\b/ },
  // The display: the kernel's side, the screen on a page, its painter and the default shell (unless shell: false).
  display: { bundles: ['display.js', 'display.png.js', 'display.apps.js', 'screen.js', 'display.worker.js', 'shell.js'], source: /\.display\.\w|\bdisplay\.js\b/ },
  // What the screen loads when attach() asks for the desktop (with the first file window, desktop.files.js), and with the first web window.
  desktop: { bundles: ['desktop.js', 'desktop.files.js', 'desktop.tasks.js', 'desktop.notepad.js'], source: /\bdesktop\s*:(?!\s*false\b)|[{,]\s*desktop\s*[,}]|\bdesktop(?:\.files|\.tasks|\.notepad)?\.js\b/ },
  webwin: { bundles: ['webwin.js'], source: /web ?windows?\b|\bwebwin|app ?windows?\b|\bappwin|pywebview|webview-nodejs/i },
  // A process's GPU worker, which a program that draws with OpenGL ES or WebGPU starts (each such program says so in its
  // name or its step), and its WebGPU.
  gpu: { bundles: ['gpu.worker.js'], source: /gpu|gles|opengl|\begl\b|webgl|es2gears|raylib|imgui|egui|sdl3-gl|wordcraft|gridcraft|deckcraft|pdfcraft|modeling|cadcraft|photocraft/i },
  webgpu: { bundles: ['gpu.webgpu.js'], source: /webgpu|wgpu|cadcraft|photocraft/i },
  vulkan: { bundles: ['gpu.vulkan.js', 'vulkan-bench.js'], source: /\bvulkan\b/i },
  // The display's session bus, which the kernel's worker loads when a program first connects to it.
  bus: { bundles: ['display.bus.js'], source: /\bdisplay\.bus\.js\b|DBUS_SESSION_BUS_ADDRESS|session-bus-cases|cadcraft|photocraft/ },
  audio: { bundles: ['audio.js', 'audio.worklet.js'], source: /\.audio\.\w|\baudio\.js\b|\/dev\/dsp\b/ },
  // The serial ports' driver, which the kernel's worker loads when a box's serial ports are first asked for.
  serial: { bundles: ['serial.js', 'serial.page.js'], source: /\.serial\.\w|\bserial\.js\b|\/dev\/ttyUSB/ },
  browser: { bundles: ['browser.host.js', 'desktop.browser.js', 'portal.agent.js'], source: /\b(?:browser\.host|desktop\.browser|portal\.agent)\.js\b|\bopenBrowser\b|playwright|display-browser|appwin|pywebview|webview-nodejs/i },
  // The runtime and persistent cache of AArch64 Linux programs, loaded on demand (docs/arm64-jit.md).
  arm64: { bundles: ['arm64.js', 'arm64.cache.js'], source: /\barm64\b/ },
  // The site's front page, the desktop (demo/index.html, demo/desktop.ts) with its replay column: the steps that open it name its scripts.
  'desktop-page': { bundles: ['computer.js', 'replay.js'], source: /\b(?:computer|replay)\.js\b/ },
};

/**
 * Where a rule sends a path: lanes as a whole, the tests that read it through a module, browser steps, or the tests and
 * steps whose own code (local(): what runs the thing) matches a pattern of the path.
 */
export type Target =
  | { all: Lane[] }
  | { readers: string[] }
  | { steps: 'all' }
  | { uses: keyof typeof USES }
  | { source: (path: string) => RegExp };

/** What runs a JavaScript executable: a box that allows them (BootOptions.jsExecutables), the CLI's flag, the demo's ?node=1. */
export const JS_EXECUTABLES = /jsExecutables\s*:(?!\s*false\b)|--js-executables\b|[?&]node=1\b/;
/** A test program by itself: its C file, or what it is built into in bin/ (boot() installs it as /bin/<name>, the demo image as /opt/tests/<name>). */
const TEST_PROGRAM = /^tests\/programs\/(?:bin\/)?([\w-]+)\.(?:c|wasm)$/;
const escaped = (names: string[]) => names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
/** A name where code says it: not part of a longer one. */
export const named = (names: string[]): RegExp => new RegExp(`(?<![\\w-])(?:${escaped(names)})(?![\\w-])`);
/** A program's name where code runs it (/bin/fs, 'fs', fs.wasm, a command line), not a module's (node:fs, import fs, fs.readFileSync) nor a key's (spin: …). */
export const programNamed = (name: string): RegExp => new RegExp(`(?<![\\w:.-]|import\\s|as\\s)(?:${escaped([name])})(?![\\w/-]|\\.(?!(?:wasm|c)\\b)|\\s*:)`);

export interface Rule {
  id: string;
  match: { test(path: string): boolean };
  why: string;
  /** Empty: the path is known and runs nothing. */
  select: Target[];
  /** false: the files a matching file names are what it builds, not what a test that imports it reads. */
  follow?: false;
}

/** What tests read without importing it, and what nothing runs; imports and path literals come first. */
export const RULES: Rule[] = [
  {
    id: 'dependencies',
    match: /^(package(-lock)?\.json|(gateway|relay|tools\/empty-package)\/package\.json)$/,
    why: 'the npm dependencies and scripts every lane runs with',
    select: [{ all: GATE }],
  },
  { id: 'tsconfig', match: /^tsconfig\.json$/, why: 'the type check, and esbuild reads it for every bundle', select: [{ all: ['typecheck'] }, { steps: 'all' }] },
  {
    id: 'test-program',
    match: TEST_PROGRAM,
    why: 'a C test program or its build: what runs it names it (the programs run only themselves and the toolbox), and wasm.test.ts reads every build',
    select: [{ source: (p) => programNamed(TEST_PROGRAM.exec(p)?.[1] as string) }, { readers: ['tests/unit/wasm.test.ts'] }],
  },
  {
    id: 'test-programs',
    match: { test: (p) => p.startsWith('tests/programs/') && !TEST_PROGRAM.test(p) },
    why: "the test programs' builds and libraries: boot() installs bin/, the demo image has it in /opt/tests",
    select: [{ readers: ['tests/integration/helpers.ts', 'tests/unit/wasm.test.ts', 'tools/mkrootfs.mjs'] }, { steps: 'all' }],
  },
  {
    id: 'userland',
    match: /^userland\//,
    why: 'the toolbox (toolbox.c, bin/toolbox.wasm, applets.json): boot() installs it, every image has it',
    select: [{ readers: ['tests/integration/helpers.ts', 'tools/mkrootfs.mjs'] }, { steps: 'all' }],
  },
  {
    id: 'fixtures',
    match: /^tests\/fixtures\//,
    why: 'the npm projects Node.js tests install: fetch-fixtures.mjs keys each by its package.json and lockfile',
    select: [{ readers: ['tools/nodejs/fetch-fixtures.mjs', 'tests/integration/localdir.test.ts'] }],
  },
  { id: 'demo-page', match: /^demo\/dev\.html$/, why: 'the page every step runs on (the developer view)', select: [{ steps: 'all' }] },
  { id: 'desktop-page', match: /^demo\/index\.html$/, why: "the site's front page, the desktop: the steps that open it", select: [{ uses: 'desktop-page' }] },
  { id: 'vulkan-bench-page', match: /^demo\/vulkan-bench\.html$/, why: 'the ARM64 Vulkan vs WebGPU benchmark demo page', select: [{ uses: 'vulkan' }] },
  { id: 'browsers', match: /^tests\/e2e\/Dockerfile$/, why: 'the browsers and the Playwright the steps run on', select: [{ steps: 'all' }] },
  {
    id: 'harness',
    match: /^(tests\/e2e\/run\.mjs|scripts\/(serve|build)\.mjs)$/,
    why: 'the step runner, the page server and the build every step runs on',
    select: [{ steps: 'all' }],
  },
  { id: 'arm64-core-build', match: /^src\/arm64\/core\.wasm$/, why: 'scripts/build.mjs copies it next to arm64.js (the Node lanes read it where it is)', select: [{ uses: 'arm64' }] },
  { id: 'gpu-naga-build', match: /^src\/gpu\/naga\.wasm$/, why: 'scripts/build.mjs copies it next to gpu.vulkan.js (the Node tests read it where it is)', select: [{ uses: 'vulkan' }] },
  { id: 'frame-page', match: /^src\/frame\/frame\.html$/, why: 'scripts/build.mjs copies it next to frame.js', select: [{ uses: 'frame' }] },
  {
    id: 'node-runtime',
    match: { test: (p) => isNodeInput(p) && !/\.d\.(m|c)?ts$|\.md$/.test(p) },
    why: 'what demo/apps/node.jsexe is made of (scripts/regress-node.ts NODE_INPUTS; npm run regress builds it): it runs where JavaScript executables do',
    select: [{ source: () => JS_EXECUTABLES }],
  },
  {
    id: 'toolchain',
    match: /^tools\/(toolchain\/|build-programs\.mjs$|prepare-wasm\.mjs$|fetch-wali-apps\.mjs$|nodejs\/(build|run-node-tests)\.mjs$)/,
    why: 'builds programs: what it builds is in the repository (tests/programs/bin, userland/bin) or outside it (demo/apps), and changes there select',
    select: [],
    follow: false,
  },
  {
    id: 'arm64-core',
    match: /^(src\/arm64\/core\/|tools\/arm64\/)/,
    why: "the source of the AArch64 translator's core (Rust) and its build: what they build is src/arm64/core.wasm, in the repository, and a change there selects",
    select: [],
    follow: false,
  },
  {
    id: 'ci',
    match: /^\.github\/workflows\//,
    why: 'GitHub Actions jobs (the AArch64 memory-order check on an ARM host): run on GitHub, by hand and at most a few times a day, not a gate',
    select: [],
  },
  {
    id: 'site-tools',
    match: /^scripts\/(?:pack-pages|record-replay)\.mjs$/,
    why: "the site's Cloudflare Pages package and the replays' videos: made by hand from a build, nothing in the repository runs them",
    select: [],
  },
  {
    id: 'replay-data',
    match: /^demo\/replay-data\/(?!.*\.md$)/,
    why: 'the public data a replay analyses (demo/replay/scripts.ts, `data`): the replay column fetches it when one plays',
    select: [{ uses: 'desktop-page' }],
  },
  {
    id: 'replay-trails',
    match: /^demo\/replay\/trails\/[^/]+\.json$/,
    why: "a model's runs and their curation (scripts/trail-to-replay.mjs makes trails/<id>.ts of them): the steps that compare a play with them",
    select: [{ source: () => /demo\/replay\/trails\b/ }],
  },
  { id: 'compat', match: /^tests\/compat\//, why: 'npm run test:compat and the profiles: run by hand, not a gate', select: [] },
  {
    id: 'release',
    match: /^tools\/release\//,
    why: "makes a release's program package attachments on a build machine, by hand: nothing in the repository runs it",
    select: [],
    follow: false,
  },
  {
    id: 'by-hand',
    match: /^(bench\/.+|tests\/e2e\/[^/]+|tests\/integration\/[^/]*-(bench|probe)\.ts|tests\/images\/make\.py|relay\/main\.ts|examples\/.+|tools\/cors-proxy\.mjs|scripts\/pyserial-tests\.ts|scripts\/wasi-testsuite\.ts)$/,
    why: "the benchmark suite (bench/), benches, manual checks, command lines of their own, the CORS proxy embedders deploy, the maker of the sample images (the tests read what it made), the runner of pyserial's own tests (which downloads them) and the runner of wasi-testsuite (a checkout outside the repository): run by hand (the type check covers the .ts ones)",
    select: [],
  },
  {
    id: 'prototypes',
    match: /^prototypes\//,
    why: 'what is left of the dynamic-loading research (C++ exceptions, Rust, probes; docs/dynamic-loading.md, 重跑原型): run by hand on the product runtime',
    select: [],
    follow: false,
  },
  { id: 'declarations', match: /\.d\.(m|c)?ts$/, why: 'types only: the type check', select: [] },
  {
    id: 'site-icons',
    match: /^demo\/(favicon\.(ico|svg)|apple-touch-icon\.png|manifest\.json|icons\/)/,
    why: "the demo site's icons, logo and web app manifest: static files the pages link to, which no test reads",
    select: [],
  },
  { id: 'docs', match: /\.md$|^docs\/|^LICENSES\/|(^|\/)\.gitignore$|^\.gitleaksignore$/, why: 'documentation', select: [] },
];

/** The image maker's lists (tools/mkrootfs.mjs, tools/userland.mjs): which programs and files an image has, with what, and why. */
export const LISTS: Record<string, string[]> = {
  'tools/mkrootfs.mjs': ['DOCUMENT_FONTS', 'NEEDS', 'NAMED_ONLY', 'WANTS', 'WHY'],
  'tools/userland.mjs': ['ON_DEMAND'],
};

/**
 * What a change of `file` from `before` to `after` changed of its LISTS alone: the names its changed lines there
 * have in literals (a program's file also by the program's name) and the names of those lists; null when the change
 * is not one of the lists' entries alone (code outside them, or a changed line that is more than literals).
 */
export function listChange(file: string, before: string, after: string): string[] | null {
  const lists = LISTS[file];
  if (!lists) return null;
  const split = (text: string) => {
    const lines = text.split('\n');
    const rest: string[] = [];
    const entries = new Map<string, string[]>();
    for (let i = 0; i < lines.length; i++) {
      const m = /^(?:export )?const (\w+) = /.exec(lines[i]);
      if (!m || !lists.includes(m[1])) {
        rest.push(lines[i]);
        continue;
      }
      // To the line that closes it at the start, or this one when it ends here.
      let j = i;
      if (!/;\s*$/.test(lines[i])) while (j + 1 < lines.length && !/^[\]})]/.test(lines[j])) j++;
      rest.push(`const ${m[1]}`);
      entries.set(m[1], lines.slice(i, j + 1));
      i = j;
    }
    return { rest: rest.join('\n'), entries };
  };
  const [a, b] = [split(before), split(after)];
  if (a.rest !== b.rest) return null;
  const names = new Set<string>();
  for (const list of lists) {
    const [was, now] = [a.entries.get(list) ?? [], b.entries.get(list) ?? []];
    const changed = [...was.filter((l) => !now.includes(l)), ...now.filter((l) => !was.includes(l))];
    for (const line of changed) {
      const code = line.replace(/\s*\/\/.*$/, '');
      const literals = [...code.matchAll(/'([^'\\]*)'|"([^"\\]*)"/g)].map((m) => m[1] ?? m[2]);
      // Besides literals: keys, commas and brackets; anything else (a name, a call, a template) is code.
      if (/[\w$`]/.test(code.replace(/'[^'\\]*'|"[^"\\]*"/g, '').replace(/^(?:export )?const \w+ = (?:new Set\()?|\b\w+\s*:/g, ''))) return null;
      for (const l of literals) names.add(l).add(l.replace(/\.(wasm|jsexe|tar\.gz|crt)$/, ''));
      names.add(list);
    }
  }
  return [...names].sort();
}

/**
 * Dynamic imports that run when the code using them asks: what lies behind one is a dependency of a test or step unit
 * only if its own code (local()) matches `asks`. Code that asks through src/ (a helper there that enables the display)
 * is not seen: a test written so runs in full runs alone.
 */
export const LAZY_IMPORTS: { from: string; to: string; asks: RegExp }[] = [
  // The Node host's display: the kernel loads it at a box's first display.enable() (src/kernel/display.ts).
  { from: 'src/node/platform.ts', to: 'src/display/index.ts', asks: /\bdisplay\.enable\(/ },
  // The agent's desktop tools: Toolkit.desktop() loads them at their first call (src/agent/toolkit.ts), from the desktop
  // tools, Claude's computer tool and OpenAI's computer calls.
  { from: 'src/agent/toolkit.ts', to: 'src/agent/desktop.ts', asks: /\.desktop\(\)|\bdesktop_(?:look|input|manage)\b|['"]computer['"]|\brunComputerCall\(/ },
];

/** A path the type check reads. */
const TYPED = /\.(ts|mts|cts)$|^tsconfig\.json$|^package(-lock)?\.json$/;
const CODE = /\.(ts|mts|cts|mjs|cjs|js)$/;

export interface Graph {
  root: string;
  /** The tree's files (git's tracked and untracked-but-not-ignored ones, else the tree minus .gitignore). */
  files: Set<string>;
  /** Direct dependencies of each file: imports and path literals. */
  deps: Map<string, Set<string>>;
  /** Each bundle (scripts/build.mjs's output path) and the files of the tree that go into it. */
  bundles: Map<string, Set<string>>;
  /** The edge bundles each step unit uses (USES). */
  uses: Map<string, Set<string>>;
  /** Files that go into the demo's image: what tools/mkrootfs.mjs depends on. */
  image: Set<string>;
  /** Files imported for their types alone (no import of them runs). */
  types: Set<string>;
  tests: Record<NodeLane, string[]>;
  /** Step units: the step files' names, and OWN_STEPS. */
  steps: string[];
  /** What a file reaches: through a LAZY_IMPORTS one only if its own code asks; a step file not what the image maker loads lazily (as `image`). */
  closure(file: string): Set<string>;
  /** The own code of a test file or step unit: its file and what it reaches of tests/ besides other tests and steps. */
  local(test: string): string;
}

/**
 * Repository files named by string literals of `file`: as import specifiers (esbuild follows those that
 * run), and otherwise, relative to the file or (outside src/) to the root.
 */
function namedFiles(root: string, file: string, files: Set<string>): { named: string[]; imported: string[] } {
  const text = fs.readFileSync(path.join(root, file), 'utf8');
  const named = new Set<string>();
  const imported = new Set<string>();
  for (const m of text.matchAll(/(['"`])((?:\.{1,2}\/)*[\w@][\w@.+-]*(?:\/[\w@.+-]+)*)\1/g)) {
    const lit = m[2];
    const relative = lit.startsWith('./') || lit.startsWith('../');
    const specifier = /(\bfrom|\bimport|\brequire\s*\(|\bimport\s*\()\s*$/.test(text.slice(Math.max(0, m.index - 12), m.index));
    const bases = (file.startsWith('src/') || specifier) && !relative ? [] : relative ? [path.posix.dirname(file)] : [path.posix.dirname(file), ''];
    for (const base of bases) {
      const p = path.posix.normalize(path.posix.join(base, lit));
      if (p !== file && files.has(p) && !p.endsWith('.md')) (specifier ? imported : named).add(p);
    }
  }
  return { named: [...named], imported: [...imported] };
}

/** Marks what a page imports by URL ('/dist/h5box.js' in page.evaluate) as outside the graph. */
const pageUrls = (root: string): esbuild.Plugin => ({
  name: 'page-urls',
  setup(build) {
    build.onResolve({ filter: /^\// }, (args) => (args.path.startsWith(root) ? undefined : { path: args.path, external: true }));
  },
});

/** The import graph of every source file of the tree as esbuild resolves it (packages stay outside), and which imports are dynamic. */
async function importGraph(root: string, files: string[]): Promise<{ deps: Map<string, Set<string>>; lazy: Set<string> }> {
  const entryPoints = files.filter((f) => CODE.test(f) && !/\.d\.(m|c)?ts$/.test(f));
  const r = await esbuild.build({
    entryPoints,
    absWorkingDir: root,
    bundle: true,
    write: false,
    metafile: true,
    packages: 'external',
    platform: 'node',
    format: 'esm',
    outdir: 'out',
    outbase: '.',
    logLevel: 'silent',
    loader: { '.node': 'empty', '.wasm': 'empty', '.html': 'empty', '.css': 'empty' },
    plugins: [pageUrls(root)],
  });
  const deps = new Map<string, Set<string>>();
  const lazy = new Set<string>();
  for (const [file, input] of Object.entries(r.metafile.inputs)) {
    const to = new Set<string>();
    for (const i of input.imports) {
      // run.mjs imports every step file by a pattern: its own steps do not depend on them.
      if (i.external || (file === RUNNER && i.path.startsWith(`${STEPS_DIR}/`))) continue;
      to.add(i.path);
      if (i.kind === 'dynamic-import') lazy.add(`${file} ${i.path}`);
    }
    deps.set(file, to);
  }
  return { deps, lazy };
}

/** What goes into each bundle of scripts/build.mjs (its esbuild options, run on `root` without writing). */
async function bundleInputs(root: string, files: Set<string>): Promise<Map<string, Set<string>>> {
  const { builds } = (await import(pathToFileURL(path.join(import.meta.dirname, 'build.mjs')).href)) as { builds: esbuild.BuildOptions[] };
  const results = await Promise.all(
    builds.map((b) => esbuild.build({ ...b, absWorkingDir: root, write: false, metafile: true, logLevel: 'silent', sourcemap: false, minify: false })),
  );
  const bundles = new Map<string, Set<string>>();
  for (const r of results) {
    for (const [out, o] of Object.entries(r.metafile.outputs)) {
      if (o.entryPoint) bundles.set(out, new Set(Object.keys(o.inputs).filter((i) => files.has(i))));
    }
  }
  return bundles;
}

export async function buildGraph(root: string): Promise<Graph> {
  const list = treeFiles(root);
  const files = new Set(list);
  const [{ deps, lazy }, bundles] = await Promise.all([importGraph(root, list), bundleInputs(root, files)]);
  const imported = new Set<string>();
  for (const f of list) {
    if (!CODE.test(f)) continue;
    const d = deps.get(f) ?? new Set<string>();
    const names = namedFiles(root, f, files);
    // The planner's test names paths to plan, not files it reads.
    if (f !== PLANNER_TEST && !RULES.some((r) => r.follow === false && r.match.test(f))) for (const n of names.named) d.add(n);
    for (const i of names.imported) imported.add(i);
    deps.set(f, d);
  }
  // Imported for its types alone: esbuild leaves those imports out.
  const used = new Set([...deps.values()].flatMap((d) => [...d]));
  const types = new Set([...imported].filter((i) => !used.has(i)));
  // The build depends on what it bundles.
  const build = deps.get('scripts/build.mjs');
  if (build) for (const inputs of bundles.values()) for (const i of inputs) build.add(i);
  const reach = (file: string, skip: (from: string, to: string) => boolean): Set<string> => {
    const seen = new Set([file]);
    const todo = [file];
    while (todo.length) {
      const f = todo.pop() as string;
      for (const d of deps.get(f) ?? []) if (!seen.has(d) && !skip(f, d)) (seen.add(d), todo.push(d));
    }
    return seen;
  };
  // Its dynamic imports run a kernel to list BusyBox's applets and Python to make matplotlib's font cache: what that
  // kernel is made of is not in the image. A step makes images with it: neither is it what the step runs.
  const image = reach('tools/mkrootfs.mjs', (f, d) => lazy.has(`${f} ${d}`));
  const isStep = (f: string) => f === RUNNER || path.posix.dirname(f) === STEPS_DIR;
  const madeWith = (f: string, d: string) => image.has(f) && lazy.has(`${f} ${d}`);
  const asks = new Map(LAZY_IMPORTS.map((l) => [`${l.from} ${l.to}`, l.asks]));
  const texts = new Map<string, string>();
  // A file's own code: it and what it reaches of tests/ besides other tests and steps (src/ reaches nothing of tests/).
  const own = (file: string): string => {
    if (!texts.has(file)) {
      const mine = (f: string) => f === file || (f.startsWith('tests/') && !f.endsWith('.test.ts') && !isStep(f));
      const seen = reach(file, (f, d) => asks.has(`${f} ${d}`) || (isStep(file) && madeWith(f, d)));
      texts.set(file, [...seen].filter(mine).map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n'));
    }
    return texts.get(file) as string;
  };
  const memo = new Map<string, Set<string>>();
  const closure = (file: string): Set<string> => {
    const skip = (f: string, d: string) => (isStep(file) && madeWith(f, d)) || asks.get(`${f} ${d}`)?.test(own(file)) === false;
    if (!memo.has(file)) memo.set(file, reach(file, skip));
    return memo.get(file) as Set<string>;
  };
  const local = (test: string): string => own(testFile('unit', test) || testFile('integration', test) ? test : stepSource(test));
  const steps = [...list.filter((f) => path.posix.dirname(f) === STEPS_DIR && f.endsWith('.mjs')).map((f) => path.posix.basename(f)), OWN_STEPS].sort();
  const uses = new Map(steps.map((s) => [s, new Set(Object.keys(USES).filter((k) => USES[k].source.test(local(s))))]));
  return {
    root,
    files,
    deps,
    bundles,
    uses,
    image,
    types,
    tests: { unit: list.filter((f) => testFile('unit', f)), integration: list.filter((f) => testFile('integration', f)) },
    steps,
    closure,
    local,
  };
}

/** The file a step unit's steps are written in. */
export const stepSource = (unit: string): string => (unit === OWN_STEPS ? RUNNER : `${STEPS_DIR}/${unit}`);

export interface LanePlan {
  lane: Lane;
  /** Test files, or step units (a step file's name, OWN_STEPS); null: all of the lane's. */
  files: string[] | null;
  /** Why each file (or '*', all of them) is in. */
  why: Record<string, string[]>;
  recordOnly: boolean;
}

export interface Plan {
  tier: Tier;
  changed: string[];
  /** Changed paths nothing covers: the plan runs the typecheck, unit, integration and Chromium and Firefox lanes in full. */
  unknown: string[];
  /** Changed paths that run nothing, and why. */
  quiet: { path: string; why: string }[];
  lanes: LanePlan[];
}

const ALL = '*';

/** A plan read from a file is somebody's JSON: what is wrong with it is said here, not somewhere in the run. */
export function checkPlan(p: unknown): Plan {
  const bad = (what: string): never => {
    throw new Error(`plan file: ${what}`);
  };
  const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string');
  if (typeof p !== 'object' || p === null) bad('not an object');
  const plan = p as Plan;
  if (plan.tier !== 'affected' && plan.tier !== 'full') bad('tier is "affected" or "full"');
  if (!strings(plan.changed) || !strings(plan.unknown) || !Array.isArray(plan.quiet) || !Array.isArray(plan.lanes)) bad('changed, unknown, quiet and lanes are lists');
  for (const l of plan.lanes) {
    if (!LANES.includes(l.lane)) bad(`no lane ${JSON.stringify(l.lane)}`);
    if (l.files !== null && !strings(l.files)) bad(`${l.lane}: files is a list of names, or null for all of the lane`);
    if (typeof l.why !== 'object' || l.why === null) bad(`${l.lane}: why maps each file (with files null: "${ALL}") to its reasons`);
    for (const f of l.files ?? [ALL]) if (!strings(l.why[f])) bad(`${l.lane}: why has no list of reasons for ${JSON.stringify(f)}`);
  }
  return plan;
}

/** The plan when the graph cannot be made (an import that does not resolve): what an uncovered path runs. */
export function planWithoutGraph(changed: string[], tier: Tier, why: string): Plan {
  const lanes = tier === 'full' ? [...LANES] : GATE;
  return {
    tier,
    changed,
    unknown: tier === 'full' ? [] : changed,
    quiet: [],
    lanes: lanes.map((lane) => ({ lane, files: null, why: { [ALL]: [why] }, recordOnly: RECORD_ONLY.includes(lane) })),
  };
}

/**
 * What `changed` (paths relative to the root; deleted ones too) runs in `tier`. `before`: a changed file's text before
 * the change, when it is known (git's): a change of LISTS alone runs only what names its entries.
 */
export function plan(graph: Graph, changed: string[], tier: Tier = 'affected', before?: (path: string) => string | undefined): Plan {
  const picked = new Map<Lane, Map<string, Set<string>>>();
  const add = (lane: Lane, file: string, why: string) => {
    const files = picked.get(lane) ?? new Map<string, Set<string>>();
    picked.set(lane, files);
    files.set(file, (files.get(file) ?? new Set()).add(why));
  };
  const unknown: string[] = [];
  const quiet: { path: string; why: string }[] = [];
  const nodeLanes = Object.keys(NODE_TESTS) as NodeLane[];
  /** A node test reaches `p`: it imports or names it, or its lane's preload does. */
  const reaches = (lane: NodeLane, t: string, p: string) => {
    const preload = NODE_TESTS[lane].preload;
    return graph.closure(t).has(p) || (preload !== null && graph.closure(preload).has(p));
  };
  const readersOf = (lane: NodeLane | 'steps', readers: string[]) =>
    (lane === 'steps' ? graph.steps : graph.tests[lane]).filter((t) => {
      const c = graph.closure(lane === 'steps' ? stepSource(t) : t);
      return readers.some((r) => c.has(r));
    });

  if (tier === 'full') {
    for (const lane of LANES) add(lane, ALL, 'full: everything');
  }
  for (const p of tier === 'full' ? [] : changed) {
    let covered = false;
    const pick = (lane: Lane, file: string, why: string) => {
      covered = true;
      add(lane, file, why);
    };
    const steps = (file: string, why: string) => BROWSER_GATE.forEach((lane) => pick(lane, file, why));
    /** The tests and steps whose own code matches `re`; of the node tests, `reaching` those alone that reach it. */
    const byCode = (re: RegExp, why: string, reaching?: string) => {
      covered = true;
      for (const lane of nodeLanes) {
        for (const t of graph.tests[lane]) if ((reaching === undefined || reaches(lane, t, reaching)) && re.test(graph.local(t))) pick(lane, t, why);
      }
      for (const s of graph.steps) if (re.test(graph.local(s))) steps(s, why);
    };
    // The type check alone does not cover a path, nor does the wall clock check.
    if (TYPED.test(p)) add('typecheck', ALL, p);
    if (CLOCK_CHECKED.test(p) && graph.tests.unit.includes(CLOCK_TEST)) add('unit', CLOCK_TEST, `${p}: code the wall clock check reads`);
    // A change of the image maker's lists alone: what names an entry it changed, or a list it changed. A step runs
    // the image, a node test only one it makes: through the image maker, which it reaches.
    const was = LISTS[p] && graph.files.has(p) ? before?.(p) : undefined;
    const entries = was === undefined ? null : listChange(p, was, fs.readFileSync(path.join(graph.root, p), 'utf8'));
    if (entries?.length) {
      byCode(named(entries), `${p}: its lists alone, and this names ${entries.filter((e) => LISTS[p].includes(e)).join(', ')} or one of the entries changed there`, p);
      continue;
    }
    if (entries) {
      quiet.push({ path: p, why: 'comments of its lists alone' });
      continue;
    }
    // Imports and named files.
    for (const lane of nodeLanes) {
      for (const t of graph.tests[lane]) {
        if (t === p) pick(lane, t, `${p}: changed`);
        else if (reaches(lane, t, p)) pick(lane, t, `${p}: imported or named`);
      }
    }
    for (const s of graph.steps) {
      const src = stepSource(s);
      if (src === p) {
        steps(s, `${p}: changed`);
        // A step written as if demo/apps were always there fails only without it, in a lane the gate leaves out else.
        pick('e2e-noapps:chromium', s, `${p}: changed (run without demo/apps too)`);
      } else if (graph.closure(src).has(p)) steps(s, `${p}: imported or named`);
    }
    // Bundles.
    for (const [out, inputs] of graph.bundles) {
      if (!inputs.has(p)) continue;
      const name = path.posix.basename(out);
      if (CORE_BUNDLES.includes(name)) steps(ALL, `${p}: in ${out}`);
      else {
        const kind = Object.keys(USES).find((k) => USES[k].bundles.includes(name));
        // A bundle neither list knows: every step.
        if (!kind) steps(ALL, `${p}: in ${out}`);
        else for (const s of graph.steps) if (graph.uses.get(s)?.has(kind)) steps(s, `${p}: in ${out}, which it uses`);
        // Still covered when no step uses the bundle.
        covered = true;
      }
    }
    if (graph.image.has(p)) steps(ALL, `${p}: goes into the demo image`);
    // Rules.
    let quietRule: Rule | undefined;
    for (const rule of RULES) {
      if (!rule.match.test(p)) continue;
      if (rule.select.length === 0) quietRule ??= rule;
      for (const t of rule.select) {
        const why = `${p}: rule ${rule.id}`;
        if ('all' in t) for (const lane of t.all) pick(lane, ALL, why);
        else if ('steps' in t) steps(ALL, why);
        else if ('source' in t) byCode(t.source(p), why);
        else if ('uses' in t) {
          covered = true;
          for (const s of graph.steps) if (graph.uses.get(s)?.has(t.uses)) steps(s, why);
        } else {
          covered = true;
          for (const lane of nodeLanes) for (const f of readersOf(lane, t.readers)) pick(lane, f, why);
          for (const s of readersOf('steps', t.readers)) steps(s, why);
        }
      }
    }
    if (covered) continue;
    if (quietRule) quiet.push({ path: p, why: `rule ${quietRule.id}: ${quietRule.why}` });
    else if (graph.types.has(p)) quiet.push({ path: p, why: 'imported for its types alone: the type check' });
    else unknown.push(p);
  }
  if (unknown.length) for (const lane of GATE) add(lane, ALL, `not covered: ${unknown.join(', ')}`);
  const planner = graph.tests.unit.includes(PLANNER_TEST);
  if (planner && tier === 'affected' && [...picked.keys()].some((l) => l !== 'typecheck') && !picked.get('unit')?.has(ALL)) {
    add('unit', PLANNER_TEST, 'checks the rules against the whole tree');
  }
  const lanes = LANES.filter((l) => picked.has(l)).map((lane): LanePlan => {
    const files = picked.get(lane) as Map<string, Set<string>>;
    const all = files.has(ALL);
    return {
      lane,
      files: all ? null : [...files.keys()].sort(),
      why: Object.fromEntries([...files].map(([f, w]) => [f, [...w]]).filter(([f]) => !all || f === ALL)),
      recordOnly: RECORD_ONLY.includes(lane),
    };
  });
  return { tier, changed, unknown, quiet, lanes };
}

/**
 * Splits step units into `n` shards: OWN_STEPS in the first; by the times of an earlier run when there
 * are some (the longest first, each into the shard with the least so far), else the same number in each.
 * Each shard is in name order, as run.mjs runs them.
 */
export function shard(units: string[], n: number, times?: Map<string, number>): string[][] {
  const shards: string[][] = Array.from({ length: Math.max(1, Math.min(n, units.length)) }, () => []);
  const rest = units.filter((u) => u !== OWN_STEPS).sort();
  if (units.includes(OWN_STEPS)) shards[0].push(OWN_STEPS);
  const known = [...(times?.values() ?? [])];
  if (known.length) {
    const typical = known.sort((a, b) => a - b)[Math.floor(known.length / 2)];
    const time = (u: string) => times?.get(u) ?? typical;
    const load = shards.map((s) => s.reduce((t, u) => t + time(u), 0));
    for (const u of rest.sort((a, b) => time(b) - time(a) || a.localeCompare(b))) {
      const i = load.indexOf(Math.min(...load));
      shards[i].push(u);
      load[i] += time(u);
    }
  } else {
    for (const u of rest) {
      const sizes = shards.map((s) => s.length);
      shards[sizes.indexOf(Math.min(...sizes))].push(u);
    }
  }
  return shards.filter((s) => s.length).map((s) => s.sort());
}
