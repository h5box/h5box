// What `npm run regress` runs for a change (docs/testing.md): the lanes, and in each lane the test files
// or browser step files the change reaches. A test file depends on what it imports (esbuild's metafile,
// literal dynamic imports included), on the repository files its code names in string literals
// (path.join(root, 'gateway/server.ts'), new URL('./x', import.meta.url)), and on what RULES give it. A
// browser step depends on that and on the bundles its page loads (the build's metafile): every step on
// the core bundles, a step file on an edge bundle when its source uses it (USES). A changed path that
// none of these covers and that is not documentation makes the plan run everything (`unknown`).

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';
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
  display: { bundles: ['display.js', 'screen.js', 'display.worker.js', 'shell.js', 'desktop.js', 'webwin.js', 'gpu.worker.js', 'gpu.webgpu.js'], source: /\.display\.\w|\bdisplay\.js\b/ },
  audio: { bundles: ['audio.js', 'audio.worklet.js'], source: /\.audio\.\w|\baudio\.js\b|\/dev\/dsp\b/ },
};

/** Where a rule sends a path: lanes as a whole, the tests that read it through a module, or browser steps. */
export type Target =
  | { all: Lane[] }
  | { readers: string[] }
  | { steps: 'all' }
  | { uses: keyof typeof USES };

export interface Rule {
  id: string;
  match: RegExp;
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
    id: 'test-programs',
    match: /^tests\/programs\//,
    why: 'the C test programs and their builds (bin/): boot() installs every one, the demo image has them in /opt/tests',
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
  { id: 'demo-page', match: /^demo\/index\.html$/, why: 'the page every step runs on', select: [{ steps: 'all' }] },
  { id: 'browsers', match: /^tests\/e2e\/Dockerfile$/, why: 'the browsers and the Playwright the steps run on', select: [{ steps: 'all' }] },
  {
    id: 'harness',
    match: /^(tests\/e2e\/run\.mjs|scripts\/(serve|build)\.mjs)$/,
    why: 'the step runner, the page server and the build every step runs on',
    select: [{ steps: 'all' }],
  },
  { id: 'frame-page', match: /^src\/frame\/frame\.html$/, why: 'scripts/build.mjs copies it next to frame.js', select: [{ uses: 'frame' }] },
  {
    id: 'node-runtime',
    match: /^src\/nodejs\/.+(?<!\.d)\.(ts|cjs)$/,
    why: 'the Node.js runtime: npm run build:node makes demo/apps/node.jsexe of it, which boot() installs and the demo image has',
    select: [{ readers: ['tests/integration/helpers.ts'] }, { steps: 'all' }],
  },
  {
    id: 'toolchain',
    match: /^tools\/(toolchain\/|build-programs\.mjs$|prepare-wasm\.mjs$|fetch-wali-apps\.mjs$|nodejs\/(build|run-node-tests)\.mjs$)/,
    why: 'builds programs: what it builds is in the repository (tests/programs/bin, userland/bin) or outside it (demo/apps), and changes there select',
    select: [],
    follow: false,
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
    match: /^(tests\/e2e\/[^/]+|tests\/integration\/[^/]*-(bench|probe)\.ts|tests\/images\/make\.py|bin\/[^/]+|relay\/main\.ts|examples\/.+|tools\/cors-proxy\.mjs)$/,
    why: 'benches, manual checks, command lines, the CORS proxy embedders deploy and the maker of the sample images (the tests read what it made): run by hand (the type check covers the .ts ones)',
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
  { id: 'docs', match: /\.md$|^docs\/|^LICENSES\/|(^|\/)\.gitignore$/, why: 'documentation', select: [] },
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
  closure(file: string): Set<string>;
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
  const reach = (file: string, eager: boolean): Set<string> => {
    const seen = new Set([file]);
    const todo = [file];
    while (todo.length) {
      const f = todo.pop() as string;
      for (const d of deps.get(f) ?? []) if (!seen.has(d) && !(eager && lazy.has(`${f} ${d}`))) (seen.add(d), todo.push(d));
    }
    return seen;
  };
  const memo = new Map<string, Set<string>>();
  const closure = (file: string): Set<string> => memo.get(file) ?? (memo.set(file, reach(file, false)).get(file) as Set<string>);
  const steps = [...list.filter((f) => path.posix.dirname(f) === STEPS_DIR && f.endsWith('.mjs')).map((f) => path.posix.basename(f)), OWN_STEPS].sort();
  const uses = new Map<string, Set<string>>();
  for (const s of steps) {
    const own = s === OWN_STEPS ? RUNNER : `${STEPS_DIR}/${s}`;
    const local = [...closure(own)].filter((f) => f === own || (f.startsWith('tests/e2e/') && !f.startsWith(`${STEPS_DIR}/`)));
    const text = local.map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');
    uses.set(s, new Set(Object.keys(USES).filter((k) => USES[k].source.test(text))));
  }
  return {
    root,
    files,
    deps,
    bundles,
    uses,
    // Its dynamic import runs a kernel to list BusyBox's applets: what that kernel is made of is not in the image.
    image: reach('tools/mkrootfs.mjs', true),
    types,
    tests: { unit: list.filter((f) => testFile('unit', f)), integration: list.filter((f) => testFile('integration', f)) },
    steps,
    closure,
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

/** What `changed` (paths relative to the root; deleted ones too) runs in `tier`. */
export function plan(graph: Graph, changed: string[], tier: Tier = 'affected'): Plan {
  const picked = new Map<Lane, Map<string, Set<string>>>();
  const add = (lane: Lane, file: string, why: string) => {
    const files = picked.get(lane) ?? new Map<string, Set<string>>();
    picked.set(lane, files);
    files.set(file, (files.get(file) ?? new Set()).add(why));
  };
  const unknown: string[] = [];
  const quiet: { path: string; why: string }[] = [];
  const nodeLanes = Object.keys(NODE_TESTS) as NodeLane[];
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
    // The type check alone does not cover a path, nor does the wall clock check.
    if (TYPED.test(p)) add('typecheck', ALL, p);
    if (CLOCK_CHECKED.test(p) && graph.tests.unit.includes(CLOCK_TEST)) add('unit', CLOCK_TEST, `${p}: code the wall clock check reads`);
    // Imports and named files.
    for (const lane of nodeLanes) {
      const preload = NODE_TESTS[lane].preload;
      for (const t of graph.tests[lane]) {
        if (t === p) pick(lane, t, `${p}: changed`);
        else if (graph.closure(t).has(p) || (preload && graph.closure(preload).has(p))) pick(lane, t, `${p}: imported or named`);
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
