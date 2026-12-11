// npm run regress's planner (scripts/regress-plan.ts) on this tree: what a set of changed paths selects
// (a table), that every file of the tree is covered by an import, a name, a rule or documentation, that
// every step file can be selected, that shards split the step files, and how shards' outcomes merge.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { before, describe, it } from 'node:test';
import {
  CLOCK_CHECKED,
  CLOCK_TEST,
  CORE_BUNDLES,
  LAZY_IMPORTS,
  LISTS,
  NODE_TESTS,
  OWN_STEPS,
  PLANNER_TEST,
  RULES,
  STEPS_DIR,
  USES,
  buildGraph,
  checkPlan,
  listChange,
  plan,
  planWithoutGraph,
  shard,
  type Graph,
  type Lane,
  type Plan,
} from '../../scripts/regress-plan.ts';
import { inPool, mergeRuns, mergeTimes, withoutHeapSizes, type LaneResult, type RunFile } from '../../scripts/regress.ts';

const root = path.join(import.meta.dirname, '../..');
let graph: Graph;
before(async () => {
  graph = await buildGraph(root);
});

const lane = (p: Plan, l: Lane) => p.lanes.find((x) => x.lane === l);
/** A lane's files: null for all of them, undefined when the lane does not run. */
const filesOf = (p: Plan, l: Lane) => (lane(p, l) ? (lane(p, l)?.files ?? null) : undefined);

interface Case {
  name: string;
  changed: string[];
  /** The lanes that run, exactly. */
  lanes: Lane[];
  /** Per lane: all of it (null), exactly these, or at least these (`includes`) and not those (`excludes`). */
  files?: Partial<Record<Lane, null | string[] | { includes?: string[]; excludes?: string[] }>>;
  unknown?: string[];
  quiet?: number;
}

const BROWSERS: Lane[] = ['e2e:chromium', 'e2e:firefox'];
const GATE: Lane[] = ['typecheck', 'unit', 'integration', ...BROWSERS];
const CASES: Case[] = [
  {
    name: 'documentation only runs nothing',
    changed: ['docs/status.md', 'README.md', 'src/nodejs/AGENTS.md', 'docs/demo.png', 'LICENSES/MIT.txt'],
    lanes: [],
    quiet: 5,
  },
  {
    name: 'a path nothing covers runs the Node, Chromium and Firefox lanes in full',
    changed: ['docs/status.md', 'newdir/thing.txt'],
    lanes: GATE,
    files: { unit: null, integration: null, 'e2e:chromium': null, 'e2e:firefox': null },
    unknown: ['newdir/thing.txt'],
  },
  {
    name: 'a step file alone: that file in both browsers and without demo/apps, the wall clock check and the planner test',
    changed: ['tests/e2e/steps/12-image-integrity.mjs'],
    lanes: ['unit', ...BROWSERS, 'e2e-noapps:chromium'],
    files: {
      unit: [CLOCK_TEST, PLANNER_TEST],
      'e2e:chromium': ['12-image-integrity.mjs'],
      'e2e:firefox': ['12-image-integrity.mjs'],
      'e2e-noapps:chromium': ['12-image-integrity.mjs'],
    },
  },
  {
    name: 'the change that added 12-image-integrity (c509af6) selects it, and the bench runs nothing',
    changed: ['tests/e2e/integrity-bench.mjs', 'tests/e2e/steps/12-image-integrity.mjs'],
    lanes: ['unit', ...BROWSERS, 'e2e-noapps:chromium'],
    files: { 'e2e:chromium': ['12-image-integrity.mjs'] },
    quiet: 1,
  },
  {
    name: 'the changes of 4f49ed3..d8b2de7 select the rootfs test whose chown failed off root',
    changed: [
      'docs/architecture.md',
      'docs/images.md',
      'tests/e2e/steps/12-image-integrity.mjs',
      'tests/e2e/steps/55-frame.mjs',
      'tests/integration/rootfs.test.ts',
      'tools/mkimage.d.mts',
      'tools/mkimage.mjs',
      'tools/mkrootfs.d.mts',
      'tools/mkrootfs.mjs',
    ],
    lanes: [...GATE, 'e2e-noapps:chromium'],
    files: { integration: { includes: ['tests/integration/rootfs.test.ts'] }, 'e2e:chromium': null },
  },
  {
    name: 'an edge bundle: the step files that use it',
    changed: ['src/lite/worker.web.ts'],
    lanes: GATE,
    files: {
      'e2e:chromium': ['56-lite-mount.mjs', '56-lite.mjs', '77-volumes.mjs', '88-dist-package.mjs'],
      integration: ['tests/integration/npm-build.test.ts', 'tests/integration/pack-dist.test.ts'],
    },
  },
  {
    name: 'the frame page: the step files that use a frame',
    changed: ['src/frame/frame.html'],
    lanes: ['unit', 'integration', ...BROWSERS],
    files: { 'e2e:chromium': { includes: ['55-frame.mjs', '56-frame-isolation.mjs', '82-snapshots.mjs'], excludes: ['41-udp.mjs', OWN_STEPS] } },
  },
  {
    name: 'the portal service worker: the steps written in run.mjs and the portal steps',
    changed: ['src/portal/sw.ts'],
    lanes: GATE,
    files: { 'e2e:chromium': { includes: [OWN_STEPS, '42-portal-routing.mjs', '40-portal-streams.mjs'], excludes: ['41-udp.mjs'] } },
  },
  {
    name: 'a server-side subproject: the step files that start it',
    changed: ['relay/server.ts'],
    lanes: GATE,
    files: {
      'e2e:chromium': ['45-relay.mjs', '55-frame.mjs'],
      unit: { includes: ['tests/unit/relay.test.ts', 'tests/unit/share.test.ts'], excludes: ['tests/unit/vfs.test.ts'] },
    },
  },
  {
    name: 'the kernel: every step, the tests that import it',
    changed: ['src/kernel/kernel.ts'],
    lanes: GATE,
    files: { 'e2e:chromium': null, integration: { includes: ['tests/integration/basic.test.ts'] }, unit: { excludes: ['tests/unit/relay.test.ts'] } },
  },
  {
    name: 'the process worker under Node, which no import reaches (new URL)',
    changed: ['src/runtime/worker.node.ts'],
    lanes: GATE,
    files: { integration: { includes: ['tests/integration/basic.test.ts', 'tests/integration/reuse.test.ts'] } },
  },
  {
    name: 'shared cases: the Node tests and the steps that import them, run.mjs among them',
    changed: ['tests/integration/git-cases.ts'],
    lanes: GATE,
    files: { integration: { includes: ['tests/integration/git.test.ts'], excludes: ['tests/integration/basic.test.ts'] }, 'e2e:chromium': { includes: [OWN_STEPS, '40-http.mjs'] } },
  },
  {
    name: 'a test program: what names it, and the test that reads every build',
    changed: ['tests/programs/bin/spin.wasm'],
    lanes: ['unit', 'integration', ...BROWSERS],
    files: {
      unit: { includes: ['tests/unit/wasm.test.ts'] },
      integration: { includes: ['tests/integration/sigpoll.test.ts', 'tests/integration/limits.test.ts'], excludes: ['tests/integration/basic.test.ts'] },
      // 99-display-egui.mjs says spin as a key alone (the GPU worker's spin time).
      'e2e:chromium': { includes: ['50-signal-poll.mjs', '85-limits.mjs'], excludes: ['41-udp.mjs', '99-display-egui.mjs', OWN_STEPS] },
    },
  },
  {
    name: 'a test program named like a module (fs): not where code imports node:fs and calls fs.readFileSync',
    changed: ['tests/programs/fs.c'],
    lanes: ['unit', 'integration', ...BROWSERS],
    files: {
      integration: { includes: ['tests/integration/syscalls.test.ts', 'tests/integration/image.test.ts'], excludes: ['tests/integration/git.test.ts'] },
      'e2e:chromium': { excludes: ['95-display-gl.mjs'] },
    },
  },
  {
    name: "the test programs' builds: what boot() installs, and the demo image",
    changed: ['tests/programs/dl/build.sh'],
    lanes: ['unit', 'integration', ...BROWSERS],
    files: { integration: { includes: ['tests/integration/basic.test.ts'] }, 'e2e:chromium': null },
  },
  {
    name: 'the Node.js runtime: what runs JavaScript executables',
    changed: ['src/nodejs/bindings/fs.ts'],
    lanes: GATE,
    files: {
      integration: { includes: ['tests/integration/nodejs.test.ts', 'tests/integration/stop-portal.test.ts'], excludes: ['tests/integration/basic.test.ts', 'tests/integration/wheels.test.ts'] },
      unit: { includes: ['tests/unit/regress-docker.test.ts'], excludes: ['tests/unit/lite.test.ts'] },
      'e2e:chromium': { includes: ['50-nodejs.mjs', '42-portal-capture.mjs', '55-frame.mjs'], excludes: ['41-udp.mjs', '89-display.mjs', OWN_STEPS] },
    },
  },
  {
    name: "node.jsexe's build: what runs JavaScript executables",
    changed: ['tools/nodejs/build.mjs'],
    lanes: ['unit', 'integration', ...BROWSERS],
    files: { 'e2e:chromium': { includes: ['50-nodejs.mjs', '60-vite.mjs'], excludes: ['41-udp.mjs', '89-display.mjs'] } },
  },
  {
    name: 'the display: the steps that attach it, whatever more they load',
    changed: ['src/display/painter.ts'],
    lanes: GATE,
    files: { 'e2e:chromium': { includes: ['90-display-page.mjs', '95-display-gl.mjs', '99-display-desktop.mjs'], excludes: ['41-udp.mjs', '50-nodejs.mjs'] } },
  },
  {
    name: 'the desktop, and WebGPU: only the steps that ask for them',
    changed: ['src/display/desktop.ts', 'src/gpu/webgpu.ts'],
    lanes: GATE,
    files: {
      'e2e:chromium': { includes: ['99-display-desktop.mjs', '98-agent-desktop.mjs', '99-display-webgpu.mjs', '99-display-wgpu-rs.mjs'], excludes: ['90-display-page.mjs', '95-display-gl.mjs', '92-display-foot.mjs'] },
    },
  },
  {
    name: "a display file behind the Node host's on-demand import alone: the integration tests that enable the display, and the build's",
    changed: ['src/display/display.ts'],
    lanes: GATE,
    files: {
      integration: [
        'tests/integration/agent-desktop.test.ts',
        'tests/integration/cadcraft.test.ts',
        'tests/integration/deckcraft.test.ts',
        'tests/integration/desktop.test.ts',
        'tests/integration/display-data-control.test.ts',
        'tests/integration/display-drop.test.ts',
        'tests/integration/display.test.ts',
        'tests/integration/egui.test.ts',
        'tests/integration/gridcraft.test.ts',
        'tests/integration/modeling.test.ts',
        'tests/integration/npm-build.test.ts',
        'tests/integration/pack-dist.test.ts',
        'tests/integration/pdfcraft.test.ts',
        'tests/integration/session-bus.test.ts',
        'tests/integration/shell-files.test.ts',
        'tests/integration/shell-tasks.test.ts',
        'tests/integration/shell-trash.test.ts',
        'tests/integration/wgpu-rs.test.ts',
        'tests/integration/wordcraft.test.ts',
      ],
    },
  },
  {
    name: "the Node platform: the steps that run it, not those whose images mkrootfs makes with it (a kernel lists BusyBox's applets)",
    changed: ['src/node/platform.ts'],
    lanes: GATE,
    files: { integration: { includes: ['tests/integration/basic.test.ts'] }, 'e2e:chromium': { includes: ['40-outbound.mjs'], excludes: ['95-display-gl.mjs', '46-wheels.mjs'] } },
  },
  {
    name: 'a fixture: the tests that install fixtures',
    changed: ['tests/fixtures/vite/package-lock.json'],
    lanes: ['unit', 'integration', ...BROWSERS],
    files: { integration: { includes: ['tests/integration/localdir.test.ts'] }, 'e2e:chromium': { includes: ['60-vite.mjs'], excludes: ['41-udp.mjs'] } },
  },
  {
    name: 'NOTICE: the tests that pack the release and the npm package',
    changed: ['NOTICE'],
    lanes: ['unit', 'integration', ...BROWSERS],
    files: { integration: ['tests/integration/npm-build.test.ts', 'tests/integration/pack-dist.test.ts'], 'e2e:chromium': ['88-dist-package.mjs'] },
  },
  { name: 'the toolchain runs nothing', changed: ['tools/toolchain/build-git.sh', 'tools/build-programs.mjs'], lanes: [], quiet: 2 },
  {
    name: 'a module imported for its types alone: the type check, and the wall clock check that reads all code',
    changed: ['src/lite/protocol.ts'],
    lanes: ['typecheck', 'unit'],
    files: { unit: [CLOCK_TEST, PLANNER_TEST] },
    quiet: 1,
  },
  { name: 'a script run by hand: the wall clock check', changed: ['tests/e2e/browser-quirks.mjs'], lanes: ['unit'], files: { unit: [CLOCK_TEST, PLANNER_TEST] }, quiet: 1 },
  { name: 'a dependency: everything of the gate', changed: ['package-lock.json'], lanes: GATE, files: { unit: null, 'e2e:firefox': null } },
];

describe('regress plan: what changed paths select', () => {
  for (const c of CASES) {
    it(c.name, () => {
      const p = plan(graph, c.changed);
      assert.deepEqual(p.unknown, c.unknown ?? [], 'not covered');
      if (c.quiet !== undefined) assert.equal(p.quiet.length, c.quiet, JSON.stringify(p.quiet));
      assert.deepEqual(
        p.lanes.map((l) => l.lane),
        c.lanes,
      );
      for (const [l, want] of Object.entries(c.files ?? {})) {
        const got = filesOf(p, l as Lane);
        if (want === null || Array.isArray(want)) assert.deepEqual(got, want === null ? null : [...want].sort(), l);
        else {
          assert.ok(Array.isArray(got), `${l}: ${JSON.stringify(got)}`);
          for (const f of want.includes ?? []) assert.ok(got.includes(f), `${l} has ${f}`);
          for (const f of want.excludes ?? []) assert.ok(!got.includes(f), `${l} has not ${f}`);
        }
      }
    });
  }

  it('full: every lane in full, WebKit for the record', () => {
    const p = plan(graph, ['docs/status.md'], 'full');
    assert.deepEqual(
      p.lanes.map((l) => [l.lane, l.files, l.recordOnly]),
      [
        ['typecheck', null, false],
        ['unit', null, false],
        ['integration', null, false],
        ['e2e:chromium', null, false],
        ['e2e:firefox', null, false],
        ['e2e:webkit', null, true],
        ['e2e-noapps:chromium', null, false],
      ],
    );
  });

  it('the check at the end of run.mjs that caught 12-image-integrity runs with any selection', () => {
    const runner = fs.readFileSync(path.join(root, 'tests/e2e/run.mjs'), 'utf8');
    assert.match(runner, /'the process worker script is downloaded once per boot, not once per process',\n\s+async \(\) => \{[\s\S]*?\n\s+\},\n\s+\{ always: true \},/);
  });
});

describe("regress plan: a change of the image maker's lists alone", () => {
  const MKROOTFS = 'tools/mkrootfs.mjs';
  const now = () => fs.readFileSync(path.join(root, MKROOTFS), 'utf8');
  /** mkrootfs as it was before `edit` (old text, new text) made it what it is. */
  const before = (edit: [string, string]) => (p: string) => (p === MKROOTFS ? now().replace(edit[1], edit[0]) : undefined);
  const LINE = "'fonts-noto-sans-sc.tar.gz', 'fonts-office.tar.gz', 'wl-copy.wasm', 'wl-paste.wasm',";

  it('entries added to NAMED_ONLY (as 33e93d0..cd2466d added wl-copy and wl-paste): what names them or the list', () => {
    assert.ok(now().includes(LINE), 'the line is still there');
    const p = plan(graph, [MKROOTFS], 'affected', before(["'fonts-noto-sans-sc.tar.gz', 'fonts-office.tar.gz',", LINE]));
    assert.deepEqual(p.unknown, []);
    assert.deepEqual(p.lanes.map((l) => l.lane), ['unit', 'integration', ...BROWSERS]);
    const steps = filesOf(p, 'e2e:chromium') ?? [];
    assert.ok(steps.includes('99-display-data-control.mjs') && !steps.includes('41-udp.mjs') && !steps.includes(OWN_STEPS), steps.join(' '));
    for (const t of ['tests/integration/display-data-control.test.ts', 'tests/integration/rootfs.test.ts']) assert.ok(filesOf(p, 'integration')?.includes(t), t);
    assert.ok(!filesOf(p, 'integration')?.includes('tests/integration/basic.test.ts'));
  });

  it('of the node tests, those alone that make the image (as 0280c9b..dbf0d36 put foot on demand)', () => {
    const USERLAND = 'tools/userland.mjs';
    const text = fs.readFileSync(path.join(root, USERLAND), 'utf8');
    assert.ok(text.includes("  { app: 'foot' },\n"));
    const p = plan(graph, [USERLAND], 'affected', (f) => (f === USERLAND ? text.replace("  { app: 'foot' },\n", '') : undefined));
    const unit = filesOf(p, 'unit') ?? [];
    // tests/unit/desktop.test.ts names foot, but makes no image.
    assert.ok(unit.includes('tests/unit/userland.test.ts') && !unit.includes('tests/unit/desktop.test.ts'), unit.join(' '));
    assert.ok(filesOf(p, 'integration')?.includes('tests/integration/desktop.test.ts'));
    assert.ok(filesOf(p, 'e2e:chromium')?.includes('92-display-foot.mjs'));
  });

  it('without the text before (--changed), or with code changed besides: the image maker as any code', () => {
    for (const p of [plan(graph, [MKROOTFS]), plan(graph, [MKROOTFS], 'affected', before(['export function appFiles(dirs, programs) {', 'export function appFiles(appsDir, programs) {']))]) {
      assert.equal(filesOf(p, 'e2e:chromium'), null);
    }
  });

  it('comments of a list alone run nothing; an entry that is code is code', () => {
    const p = plan(graph, [MKROOTFS], 'affected', before([LINE, `${LINE} // the clipboard`]));
    assert.deepEqual([p.lanes, p.quiet.length], [[], 1]);
    const userland = fs.readFileSync(path.join(root, 'tools/userland.mjs'), 'utf8');
    const entry = "  { app: 'coreutils', commands: COREUTILS },";
    assert.ok(userland.includes(entry) && LISTS['tools/userland.mjs'].includes('ON_DEMAND'));
    assert.equal(listChange('tools/userland.mjs', userland.replace(entry, "  { app: 'coreutils', commands: ['ls'] },"), userland), null);
    assert.deepEqual(listChange('tools/userland.mjs', userland.replace("  { app: 'sed' },\n", ''), userland), ['ON_DEMAND', 'sed']);
  });
});

describe('regress plan: the rules against the tree', () => {
  it('every file of the tree is covered by an import, a name, a rule or documentation', () => {
    const uncovered = [...graph.files].filter((f) => plan(graph, [f]).unknown.length);
    assert.deepEqual(uncovered, [], 'give these a rule in scripts/regress-plan.ts (RULES), or import them from a test');
  });

  it('a change of any code the wall clock check reads runs it', () => {
    const unchecked = [...graph.files].filter((f) => {
      const unit = CLOCK_CHECKED.test(f) ? filesOf(plan(graph, [f]), 'unit') : null;
      return unit === undefined || (unit !== null && !unit.includes(CLOCK_TEST));
    });
    assert.deepEqual(unchecked, []);
  });

  // The tests run as root here and not where the gate runs them: one that gives a host file another owner (or takes
  // another uid) passes here only. Each such file says what it does when not root, by process.getuid().
  it('a test that does what only root may (another owner for a host file, another uid) branches on process.getuid()', () => {
    const ROOT_ONLY = /\b[lf]?chownSync\s*\(|\b(?:fs|fsp|promises)\.[lf]?chown\s*\(|\bprocess\.(?:set(?:e?[ug]id|groups))\s*\(/;
    const bare = [...graph.files].filter((f) => f.startsWith('tests/') && /\.(?:[cm]?[jt]s)$/.test(f) && ((text) => ROOT_ONLY.test(text) && !/\bprocess\.getuid\b/.test(text))(fs.readFileSync(path.join(root, f), 'utf8')));
    assert.deepEqual(bare, [], 'branch these on process.getuid() (or skip where it is not 0)');
  });

  it('every step file can be selected, in both browser lanes', () => {
    const files = fs.readdirSync(path.join(root, STEPS_DIR)).filter((f) => f.endsWith('.mjs'));
    assert.deepEqual(graph.steps, [...files, OWN_STEPS].sort());
    for (const f of files) {
      const p = plan(graph, [`${STEPS_DIR}/${f}`]);
      for (const l of BROWSERS) assert.ok(filesOf(p, l)?.includes(f), `${l}: ${f}`);
    }
  });

  it('every on-demand import is one of the tree, and some test asks for it', () => {
    for (const l of LAZY_IMPORTS) {
      const spec = path.posix.relative(path.posix.dirname(l.from), l.to);
      assert.ok(fs.readFileSync(path.join(root, l.from), 'utf8').includes(`import('${spec.startsWith('.') ? spec : `./${spec}`}')`), `${l.from}: import() of ${l.to}`);
      assert.ok(graph.deps.get(l.from)?.has(l.to), `${l.from} → ${l.to}`);
      assert.ok(Object.values(graph.tests).some((ts) => ts.some((f) => l.asks.test(graph.local(f)))), `no test asks for ${l.to}`);
    }
  });

  it('every rule matches a file and names readers that are there', () => {
    for (const r of RULES) {
      assert.ok([...graph.files].some((f) => r.match.test(f)), `rule ${r.id} matches nothing`);
      for (const t of r.select) if ('readers' in t) for (const f of t.readers) assert.ok(graph.files.has(f), `rule ${r.id}: ${f}`);
    }
  });

  it('every bundle of the build is a core one or an edge one that steps say they use', () => {
    const known = [...CORE_BUNDLES, ...Object.values(USES).flatMap((u) => u.bundles)];
    for (const out of graph.bundles.keys()) assert.ok(known.includes(path.basename(out)), out);
    for (const [kind, u] of Object.entries(USES)) assert.ok([...graph.uses.values()].some((s) => s.has(kind)), `no step uses ${kind}: ${u.bundles}`);
  });

  it('the Node lanes run what npm run test:unit and test:integration run', () => {
    const scripts = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts as Record<string, string>;
    assert.ok(scripts['test:unit'].includes(`--import ./${NODE_TESTS.unit.preload}`), scripts['test:unit']);
    for (const l of ['unit', 'integration'] as const) {
      assert.ok(scripts[`test:${l}`].includes(`"${NODE_TESTS[l].dir}/*.test.ts"`), scripts[`test:${l}`]);
      const files = fs.readdirSync(path.join(root, NODE_TESTS[l].dir)).filter((f) => f.endsWith('.test.ts'));
      assert.deepEqual(graph.tests[l], files.map((f) => `${NODE_TESTS[l].dir}/${f}`).sort());
    }
  });
});

describe('regress: the command itself', () => {
  const regress = (script: string, ...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });

  it('runs when it is started through a link and a path with a space (it once did nothing there, and exited with 0)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-regress-'));
    try {
      fs.symlinkSync(root, path.join(dir, 'a tree'));
      fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify({ tier: 'affected', changed: ['README.md'], unknown: [], quiet: [], lanes: [] }));
      const r = regress(path.join(dir, 'a tree/scripts/regress.ts'), 'summary', dir);
      assert.match(r.stdout, /result: nothing ran/, r.stderr);
      assert.equal(r.status, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('no script of the tree tells that it is the one started by comparing its URL with argv', () => {
    // import.meta.main is right where that comparison is not: a path with a space, a non-ASCII letter or a link.
    const old = [...graph.files].filter((f) => /\.(ts|mjs)$/.test(f) && f !== PLANNER_TEST && /import\.meta\.url\s*===\s*`file:\/\//.test(fs.readFileSync(path.join(root, f), 'utf8')));
    assert.deepEqual(old, [], 'use `if (import.meta.main)`');
  });

  it('no browser step waits with an async predicate', () => {
    // Playwright's waitForFunction takes the promise for the answer and returns at once, whatever it resolves to.
    const steps = [...graph.files].filter((f) => /^tests\/e2e\/.*\.(ts|mjs|cjs)$/.test(f));
    assert.ok(steps.length > 50, 'the step files are among the files looked at');
    const bad = steps.filter((f) => /waitForFunction\(\s*async\b/.test(fs.readFileSync(path.join(root, f), 'utf8')));
    assert.deepEqual(bad, [], 'poll with page.evaluate in a loop instead');
  });

  it('a plan file written by hand that gives a file no reasons is refused where it is read (it once failed in the middle of printing the plan)', () => {
    const lane = (files: string[] | null, why: Record<string, string[]>) => ({ tier: 'affected', changed: [], unknown: [], quiet: [], lanes: [{ lane: 'unit', files, why, recordOnly: false }] });
    assert.throws(() => checkPlan(lane(['tests/unit/a.test.ts'], { '*': ['by hand'] })), /unit: why has no list of reasons for "tests\/unit\/a\.test\.ts"/);
    assert.throws(() => checkPlan(lane(null, { 'tests/unit/a.test.ts': ['by hand'] })), /unit: why has no list of reasons for "\*"/);
    assert.throws(() => checkPlan({ ...lane(null, { '*': ['x'] }), lanes: [{ lane: 'e2e', files: null, why: { '*': ['x'] }, recordOnly: false }] }), /no lane "e2e"/);
    assert.throws(() => checkPlan(null), /not an object/);
    assert.equal(checkPlan(lane(null, { '*': ['by hand'] })).lanes[0]!.files, null);
    assert.deepEqual(checkPlan(lane(['a'], { a: ['by hand'] })).lanes[0]!.files, ['a']);
    const made = planWithoutGraph(['x'], 'affected', 'why');
    assert.equal(checkPlan(JSON.parse(JSON.stringify(made))).lanes.length, made.lanes.length);
  });

  it('a summary of a directory with no results and no plan is an error, not a pass', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-regress-'));
    try {
      const r = regress(path.join(root, 'scripts/regress.ts'), 'summary', dir);
      assert.equal(r.status, 2, r.stdout);
      assert.match(r.stderr, /no result files and no plan\.json/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('regress: like the containers of regress:docker', () => {
  it("the lanes run without the host's heap sizes in NODE_OPTIONS, the rest of it kept", () => {
    assert.deepEqual(withoutHeapSizes('--use-openssl-ca --max-old-space-size=8192'), { options: '--use-openssl-ca', dropped: ['--max-old-space-size=8192'] });
    assert.deepEqual(withoutHeapSizes('--max_semi_space_size 64 --enable-source-maps --max-heap-size=900'), {
      options: '--enable-source-maps',
      dropped: ['--max_semi_space_size 64', '--max-heap-size=900'],
    });
    assert.deepEqual(withoutHeapSizes(''), { options: '', dropped: [] });
  });

  it("a lane's times are merged file by file: a run of a few files keeps the others' times, and files that are gone go", () => {
    const result = (lane: LaneResult['lane'], files: [string, number][], ms: number, shards?: number): LaneResult => ({
      lane,
      ok: true,
      recordOnly: false,
      ms,
      counts: { passed: 0, failed: 0, skipped: 0, todo: 0, cancelled: 0, skippedGroups: 0 },
      files: files.map(([file, t]) => ({ file, ms: t, passed: 1, failed: 0, skipped: 0 })),
      failures: [],
      skips: [],
      cases: [],
      notes: [],
      env: { node: 'v', cpus: 1, apps: 1, shards },
    });
    const there = (f: string) => f !== 'tests/unit/gone.test.ts';
    const full = mergeTimes(undefined, result('unit', [['tests/unit/a.test.ts', 100], ['tests/unit/b.test.ts', 200], ['tests/unit/gone.test.ts', 5]], 300), there);
    assert.deepEqual(full, { files: [{ file: 'tests/unit/a.test.ts', ms: 100 }, { file: 'tests/unit/b.test.ts', ms: 200 }] });
    const after = mergeTimes(full, result('unit', [['tests/unit/b.test.ts', 250], ['tests/unit/c.test.ts', 50]], 300), there);
    assert.deepEqual(after.files, [{ file: 'tests/unit/a.test.ts', ms: 100 }, { file: 'tests/unit/b.test.ts', ms: 250 }, { file: 'tests/unit/c.test.ts', ms: 50 }]);
    // A browser lane on one page: its time besides the step units is the page's; on several, the earlier one stays.
    const page = mergeTimes(undefined, result('e2e:chromium', [[OWN_STEPS, 40], ['45-relay.mjs', 60]], 1100, 1), there);
    assert.equal(page.page, 1000);
    assert.equal(mergeTimes(page, result('e2e:chromium', [['45-relay.mjs', 70]], 3000, 4), there).page, 1000);
  });
});

describe('regress shards', () => {
  const units = () => graph.steps;
  for (const timed of [false, true]) {
    it(`split the step files, each once, ${timed ? 'by the times of an earlier run' : 'evenly without times'}`, () => {
      const times = timed ? new Map(units().map((u, i) => [u, ((i * 7919) % 97) * 1000 + 500])) : undefined;
      for (let n = 1; n <= 8; n++) {
        const shards = shard(units(), n, times);
        assert.equal(shards.length, n);
        assert.deepEqual(shards.flat().sort(), [...units()].sort(), `${n} shards`);
        assert.ok(shards[0].includes(OWN_STEPS), 'run.mjs in the first shard');
        for (const s of shards) assert.deepEqual(s, [...s].sort(), 'in name order');
        if (timed && times) {
          const loads = shards.map((s) => s.reduce((t, u) => t + (times.get(u) ?? 0), 0));
          const largest = Math.max(...times.values());
          assert.ok(Math.max(...loads) - Math.min(...loads) <= largest, `${n} shards: ${loads}`);
        } else {
          const sizes = shards.map((s) => s.length);
          assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 1, `${n} shards: ${sizes}`);
        }
      }
    });
  }

  it('many shards, a few pages at once: never more at once, the outcomes in shard order', async () => {
    for (const [items, n] of [[12, 3], [5, 1], [2, 4]]) {
      let running = 0;
      let most = 0;
      const out = await inPool([...Array(items).keys()], n, async (x) => {
        most = Math.max(most, ++running);
        // The later ones end first: the order of the results is still the order of the shards.
        await new Promise((r) => setTimeout(r, (items - x) * 2));
        running--;
        return x * 10;
      });
      assert.equal(most, Math.min(n, items), `${items} shards, ${n} at once`);
      assert.deepEqual(out, [...Array(items).keys()].map((x) => x * 10));
    }
  });

  it('a few step files: no empty shards', () => {
    assert.deepEqual(shard(['45-relay.mjs', '55-frame.mjs'], 4), [['45-relay.mjs'], ['55-frame.mjs']]);
  });

  it("merge the shards' outcomes: steps that run in every shard once, the others where they ran", () => {
    const step = (file: string, name: string, status: 'ok' | 'fail' | 'skip', always = false): RunFile['steps'][number] => ({ file, name, status, ms: 10, always });
    const one: RunFile = {
      browser: 'chromium',
      version: '1',
      ms: 100,
      steps: [step(OWN_STEPS, 'boots', 'ok', true), step(OWN_STEPS, 'own step', 'ok'), step('a.mjs', 'a', 'ok'), step(OWN_STEPS, 'the end', 'ok', true)],
      files: [{ file: 'a.mjs', ms: 40 }],
    };
    const two: RunFile = {
      browser: 'chromium',
      version: '1',
      ms: 100,
      steps: [
        step(OWN_STEPS, 'boots', 'ok', true),
        step(OWN_STEPS, 'own step', 'skip'),
        step('b.mjs', 'b', 'fail'),
        step('b.mjs', 'b', 'ok'),
        // A step file that cannot run a step here says why (skip()).
        { ...step('c.mjs', 'c', 'skip'), reason: 'needs the c fixture' },
        step(OWN_STEPS, 'the end', 'fail', true),
      ],
      files: [{ file: 'b.mjs', ms: 50 }],
    };
    const r = mergeRuns('e2e:chromium', [{ code: 0, run: one, tail: [] }, { code: 1, run: two, tail: [] }, { code: 1, run: null, tail: ['crashed'] }], 200, { node: 'v', cpus: 1, apps: 1 });
    assert.deepEqual(r.counts, { passed: 4, failed: 2, skipped: 1, todo: 0, cancelled: 0, skippedGroups: 0 });
    // Its reason is in the result (the summary lists it); a step another shard ran is no skip of anyone's.
    assert.deepEqual(r.skips, [{ file: 'c.mjs', name: 'c', reason: 'needs the c fixture', group: false }]);
    assert.deepEqual(r.failures.map((f) => f.name), ['the end', 'b', 'run 3: exited with 1 and no failed step']);
    assert.deepEqual(new Map(r.files.map((f) => [f.file, f.ms])), new Map([[OWN_STEPS, 10], ['a.mjs', 40], ['b.mjs', 50]]));
    assert.equal(r.ok, false);
  });
});
