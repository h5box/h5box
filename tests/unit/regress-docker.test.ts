// npm run regress:docker (scripts/regress-docker.ts): how it splits the cores over the lanes, the docker commands it
// makes, the keys of its caches (node.jsexe's with npm run regress: scripts/regress-node.ts), and that it runs before
// npm ci (it imports only Node's own modules).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import * as esbuild from 'esbuild';
import {
  LANES,
  LAYOUT,
  WORK,
  allocate,
  cpuList,
  depsInputs,
  dockerArgs,
  laneContainer,
  pagesOf,
  pairUp,
  parseCpus,
  parseOptions,
  parseSlots,
  slotsFor,
  type Lane,
} from '../../scripts/regress-docker.ts';
import { NODE_INPUTS, digest, filesUnder, isNodeInput } from '../../scripts/regress-node.ts';
import { LANES as PLAN_LANES } from '../../scripts/regress-plan.ts';
import { LAZY_MODULES } from '../../src/nodejs/lazy.ts';

const root = path.join(import.meta.dirname, '../..');
const script = path.join(root, 'scripts/regress-docker.ts');

describe('regress:docker: the cores', () => {
  it('knows the lanes of the planner, each in one slot of the layout', () => {
    assert.deepEqual([...LANES], [...PLAN_LANES]);
    assert.deepEqual(LAYOUT.flatMap((s) => s.lanes).sort(), [...LANES].sort());
  });

  it('reads and writes lists of cores as docker does', () => {
    assert.deepEqual(parseCpus('0-3,8,10-11'), [0, 1, 2, 3, 8, 10, 11]);
    assert.deepEqual(parseCpus('5'), [5]);
    assert.equal(cpuList([0, 1, 2, 3, 8, 10, 11]), '0-3,8,10-11');
    assert.equal(cpuList(parseCpus('3,1,2')), '1-3');
    assert.throws(() => parseCpus('4-2'), /not a list of cores/);
    assert.throws(() => parseCpus('a'), /not a list of cores/);
  });

  const check = (cores: number[], lanes: Lane[]) => {
    const slots = allocate(cores, lanes);
    const used = slots.flatMap((s) => s.cpus);
    assert.deepEqual([...used].sort((a, b) => a - b), cores, 'every core once, none twice');
    for (const s of slots) assert.ok(s.cpus.length >= 1, JSON.stringify(s));
    assert.deepEqual(slots.flatMap((s) => s.lanes).sort(), [...lanes].sort(), 'every lane once');
    return slots;
  };

  it('splits 16 cores over all the lanes by their shares, cores of their own each', () => {
    const slots = check(parseCpus('0-15'), [...LANES]);
    const of = (lane: Lane) => slots.find((s) => s.lanes.includes(lane))?.cpus.length ?? 0;
    assert.equal(slots.length, LAYOUT.length);
    assert.ok(of('e2e:firefox') > of('e2e:chromium'), JSON.stringify(slots));
    assert.equal(of('unit'), of('integration'), 'unit before integration, on its cores');
    assert.equal(of('e2e-noapps:chromium'), of('e2e:chromium'), 'the run without programs after Chromium, on its cores');
  });

  // The two threads of a core: next to each other (0-1, 2-3, …, as on the workstation) or half the list apart (0 and 8, …).
  const adjacent = (c: number) => [c - (c % 2), c - (c % 2) + 1];
  const apart = (c: number) => [c % 8, (c % 8) + 8];
  const GATE: Lane[] = ['typecheck', 'unit', 'integration', 'e2e:chromium', 'e2e:firefox'];

  it('whole cores to each slot where the threads pair up: 4 each for full, 6, 4 and 6 for the gate', () => {
    for (const siblings of [adjacent, apart]) {
      const sizes = (lanes: Lane[]) => slotsFor(parseCpus('0-15'), lanes, LAYOUT, false, siblings).map((s) => [s.lanes[0], s.cpus.length, s.cpus.every((c) => s.cpus.includes(siblings(c).find((x) => x !== c) as number))]);
      assert.deepEqual(sizes([...LANES]), [
        ['typecheck', 4, true],
        ['e2e:chromium', 4, true],
        ['e2e:firefox', 4, true],
        ['e2e:webkit', 4, true],
      ]);
      assert.deepEqual(sizes(GATE), [
        ['typecheck', 6, true],
        ['e2e:chromium', 4, true],
        ['e2e:firefox', 6, true],
      ]);
    }
    assert.deepEqual(pairUp([0, 1, 2, 3], apart), null, 'a list that splits cores');
    assert.deepEqual(pairUp([0, 8, 1, 9], apart), [0, 8, 1, 9]);
    assert.equal(cpuList(slotsFor(parseCpus('0-15'), GATE, LAYOUT, false, apart)[0].cpus), '0-2,8-10');
    // Without SMT (a core is its own sibling) the split is by threads.
    assert.equal(slotsFor(parseCpus('0-15'), GATE, LAYOUT, false, (c) => [c]).reduce((t, s) => t + s.cpus.length, 0), 16);
  });

  it('gives the cores of lanes that do not run to the others', () => {
    const slots = check(parseCpus('0-15'), ['typecheck', 'unit', 'integration', 'e2e:chromium', 'e2e:firefox']);
    assert.equal(slots.length, 3);
  });

  it('--slot: the cores as given, from the first of --cpus; slots without lanes to run take none', () => {
    const layout = parseSlots(['integration=5', 'e2e:chromium=4', 'e2e:firefox=4', 'typecheck+unit+e2e-noapps:chromium=2', 'e2e:webkit=1']);
    const slots = slotsFor(parseCpus('0-15'), ['typecheck', 'unit', 'integration', 'e2e:chromium', 'e2e:firefox'], layout, true);
    assert.deepEqual(
      slots.map((s) => [s.lanes.join('+'), cpuList(s.cpus)]),
      [
        ['integration', '0-4'],
        ['e2e:chromium', '5-8'],
        ['e2e:firefox', '9-12'],
        ['typecheck+unit', '13-14'],
      ],
    );
    assert.throws(() => slotsFor(parseCpus('0-7'), ['integration', 'e2e:chromium'], layout, true), /9 cores, more than the 8/);
    assert.throws(() => slotsFor(parseCpus('0-15'), ['unit'], parseSlots(['integration=4']), true), /no slot for unit/);
    assert.throws(() => parseSlots(['integration=4', 'integration+unit=2']), /in two slots/);
    assert.throws(() => parseSlots(['e2e:safari=2']), /--slot/);
    assert.deepEqual([...parseOptions(['integration=--jobs 6', 'e2e:webkit=--shards 12 --pages 3'])], [
      ['integration', ['--jobs', '6']],
      ['e2e:webkit', ['--shards', '12', '--pages', '3']],
    ]);
    assert.throws(() => parseOptions(['--jobs 6']), /--options/);
  });

  it('runs slots together when there are fewer cores than slots, still on cores of their own', () => {
    for (let n = 1; n <= 6; n++) check([...Array(n).keys()].map((i) => i + 2), [...LANES]);
    assert.equal(allocate([7], [...LANES]).length, 1);
  });
});

describe('regress:docker: the containers', () => {
  const run = { prefix: 'h5box-regress-1', user: '1000:115', images: { node: 'n:1', browser: 'b:1', integration: 'i:1' }, mounts: [['/t', WORK], ['/deps', `${WORK}/node_modules`, true]] as [string, string, boolean?][] };

  it('a lane: its image, cores, options; a browser has a /dev/shm for the pages it opens and its /tmp in memory', () => {
    const { c, options } = laneContainer('e2e:webkit', [10, 11, 12, 13], run);
    assert.equal(c.image, 'b:1');
    assert.equal(c.name, 'h5box-regress-1-e2e-webkit');
    // A page for each step file: after the 600 processes of 12-worker-reuse a WebKit page starts no process (ENOMEM).
    const units = fs.readdirSync(path.join(root, 'tests/e2e/steps')).filter((f) => f.endsWith('.mjs')).length + 1;
    assert.equal(options[0], '--shards');
    assert.ok(Number(options[1]) >= units, `${options[1]} shards for ${units} step files`);
    assert.equal(c.shm, `${pagesOf(options) + 1}g`);
    assert.equal(c.tmpfs, true);
    assert.deepEqual(c.cmd.slice(0, 6), ['node', 'scripts/regress.ts', '--plan-file', '/res/plan.json', '--lane', 'e2e:webkit']);
    assert.ok(c.cmd.includes('--no-build') && c.cmd.includes('/times'));
    const integration = laneContainer('integration', [0, 1, 2, 3, 4, 5], run);
    assert.equal(integration.c.image, 'i:1');
    assert.equal(integration.options[0], '--jobs');
    assert.equal(integration.c.shm, undefined);
    assert.equal(integration.c.tmpfs, false);
    assert.equal(laneContainer('unit', [0, 1], run).c.image, 'n:1');
    assert.deepEqual(laneContainer('typecheck', [0], run).options, []);
  });

  it('docker run: removed when done, named, on its cores, as the user, the tree as working directory', () => {
    const { c } = laneContainer('e2e:chromium', [6, 7, 8], run);
    const args = dockerArgs(c);
    const after = (flag: string) => args[args.indexOf(flag) + 1];
    assert.deepEqual(args.slice(0, 2), ['run', '--rm']);
    assert.equal(after('--name'), 'h5box-regress-1-e2e-chromium');
    assert.equal(after('--cpuset-cpus'), '6-8');
    assert.equal(after('--user'), '1000:115');
    assert.equal(after('-w'), WORK);
    assert.equal(after('--tmpfs'), '/tmp:rw,exec,nosuid,nodev,mode=1777');
    assert.ok(!dockerArgs(laneContainer('integration', [0], run).c).includes('--tmpfs'));
    assert.ok(args.includes('/deps:/work/node_modules:ro') && args.includes('/t:/work'));
    assert.equal(args[args.indexOf('b:1') + 1], 'node', 'the command follows the image');
    assert.throws(() => dockerArgs({ ...c, mounts: [['/a:b', WORK]] }), /cannot be mounted/);
  });

  it('a Node.js of its own: mounted and first on PATH', () => {
    const args = dockerArgs({ ...laneContainer('integration', [0], run).c, nodeDir: '/opt/hnode' });
    assert.ok(args.includes('/opt/hnode:/opt/h5box-node:ro'));
    const sh = args.indexOf('sh');
    assert.deepEqual(args.slice(sh, sh + 5), ['sh', '-c', 'PATH=/opt/h5box-node/bin:$PATH exec "$@"', 'sh', 'node']);
  });
});

describe('regress:docker: the caches', () => {
  it('npm ci reads the lockfile and the package.json of each workspace and file: package', () => {
    const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
    const inputs = depsInputs(lock);
    for (const f of ['package.json', 'package-lock.json', 'gateway/package.json', 'relay/package.json', 'tools/empty-package/package.json']) assert.ok(inputs.includes(f), f);
    for (const f of inputs) assert.ok(fs.existsSync(path.join(root, f)), f);
  });

  it('a key changes with what it is made of, and only with that', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-regress-docker-'));
    try {
      const put = (f: string, text: string) => (fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }), fs.writeFileSync(path.join(dir, f), text));
      put('src/nodejs/main.ts', 'a');
      put('src/shared/x.ts', 'b');
      put('package-lock.json', '{}');
      put('docs/x.md', 'c');
      const key = () => digest(filesUnder(dir, NODE_INPUTS));
      const k0 = key();
      put('docs/x.md', 'changed');
      assert.equal(key(), k0, 'documentation is not an input of node.jsexe');
      put('src/shared/x.ts', 'changed');
      const k1 = key();
      assert.notEqual(k1, k0);
      fs.renameSync(path.join(dir, 'src/shared/x.ts'), path.join(dir, 'src/shared/y.ts'));
      assert.notEqual(key(), k1, 'a renamed file');
      assert.notEqual(digest([['a', 'bc']]), digest([['ab', 'c']]));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("node.jsexe's inputs: every file of the tree that tools/nodejs/build.mjs imports or bundles is one", async () => {
    const inputs = async (entries: string[], options: esbuild.BuildOptions) =>
      Object.keys((await esbuild.build({ entryPoints: entries, absWorkingDir: root, outdir: 'out', bundle: true, write: false, metafile: true, logLevel: 'silent', ...options })).metafile?.inputs ?? {});
    const used = [
      // The runtime as the build bundles it (packages in): the program, and the modules it compiles when they are first
      // used (LAZY_MODULES); and the build script with what it imports of the tree.
      ...(await inputs(['src/nodejs/main.ts', ...Object.values(LAZY_MODULES).map((file) => `src/nodejs/${file}`)], { format: 'iife' })),
      ...(await inputs(['tools/nodejs/build.mjs'], { format: 'esm', platform: 'node', packages: 'external' })),
    ].filter((f) => !f.startsWith('node_modules/'));
    assert.ok(used.includes('src/runtime/mem.ts') && used.includes('src/nodejs/edits.ts'), used.join(' '));
    assert.deepEqual([...new Set(used.filter((f) => !isNodeInput(f)))], []);
    for (const i of NODE_INPUTS) assert.ok(fs.existsSync(path.join(root, i)), i);
  });
});

describe('regress:docker: the command', () => {
  it('imports only Node’s own modules, itself or through the scripts it imports: it runs before npm ci', () => {
    const imports = (file: string): string[] =>
      [...fs.readFileSync(file, 'utf8').matchAll(/^import .* from '([^']+)';$/gm)].flatMap((m) => (m[1].startsWith('./') ? imports(path.join(path.dirname(file), m[1])) : [m[1]]));
    const all = imports(script);
    assert.ok(all.length > 0);
    assert.deepEqual(all.filter((i) => !i.startsWith('node:')), []);
  });

  it('wants to be told which plan', () => {
    const r = spawnSync(process.execPath, [script, '--cpus', '0-3'], { encoding: 'utf8' });
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /which plan/);
  });

  it('--dry-run: one docker run a lane, on cores that do not overlap', () => {
    const r = spawnSync(process.execPath, [script, 'full', '--dry-run', '--cpus', '0-15', '--user', '1000:115'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const runs = r.stdout.trim().split('\n');
    assert.equal(runs.length, LANES.length);
    const sets = new Map<string, string>();
    for (const line of runs) sets.set(/--name (\S+)/.exec(line)?.[1] as string, /--cpuset-cpus (\S+)/.exec(line)?.[1] as string);
    const cores = [...new Set(sets.values())].flatMap(parseCpus);
    assert.equal(cores.length, new Set(cores).size, `overlapping: ${JSON.stringify([...sets])}`);
    assert.ok(cores.every((c) => c >= 0 && c < 16));
  });
});
