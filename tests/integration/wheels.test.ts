// Wheels of C extensions built for the box (tools/toolchain/wheels/; wheel-cases.ts says where they
// come from): in a box booted from the demo's root filesystem, the box's pip installs each one offline,
// its recipe's check() passes, and pip uninstall leaves nothing behind; in a box booted from an image
// with them installed (mkrootfs --wheels), they import right away and pip knows them. Then the other
// ways in (a package index over HTTP on this machine, --find-links), the wheels pip refuses, and
// installing and importing numpy under the box's limits. Skipped without the interpreter or without
// the program package's wheels.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, normalize } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { installTree, run } from '../../src/node/index.ts';
import { rootfsEntries } from '../../tools/mkrootfs.mjs';
import { checkWheel, csvText, entryData, readZip, recordHash, writeIndex, writeZip } from '../../tools/wheels.mjs';
import { registryEntries } from './dl-cases.ts';
import { APPS_DIR, bootRootfs, hasApp, type TestKernel } from './helpers.ts';
import { BOX_WHEELS, installCheckUninstall, packageWheels, RECIPE_DIR, recipeFiles, RECIPES, WHEELS_DIR } from './wheel-cases.ts';

const ENV = { HOME: '/root', PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin' };
const wheels = packageWheels();
const skip = !hasApp('python3') || !hasApp('busybox') ? 'needs python3 and BusyBox in demo/apps' : wheels.size === 0 ? `no wheels in ${WHEELS_DIR}` : false;

/** The most libraries the program package's interpreter loads: 255, or 63 if built before h5box-toolchain:d7l (h5box_dl.h). */
function interpreterLibraries(): number {
  const n = registryEntries(new Uint8Array(readFileSync(join(APPS_DIR, 'python3.wasm'))));
  assert.ok(n === 64 || n === 256, `the registry of python3.wasm has ${n} entries`);
  return n - 1;
}

/** Runs a BusyBox shell script, whatever its exit status: the status and stdout with stderr. */
async function shAll(t: TestKernel, script: string, timeoutMs = 300000): Promise<{ code: number; out: string }> {
  const r = await run(t.kernel, { path: '/bin/busybox', argv: ['sh', '-c', `${script} 2>&1`], env: ENV, cwd: '/root', timeoutMs });
  return { code: r.code ?? -1, out: r.stdout + r.stderr };
}

/** Runs a BusyBox shell script; fails on a non-zero exit or any stderr. */
async function sh(t: TestKernel, script: string, timeoutMs = 300000): Promise<string> {
  const r = await run(t.kernel, { path: '/bin/busybox', argv: ['sh', '-c', script], env: ENV, cwd: '/root', timeoutMs });
  assert.equal(r.code, 0, `exit ${r.code}, signal ${r.signal}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}\n--- log\n${t.logs.slice(-20).join('\n')}`);
  assert.equal(r.stderr, '', `unexpected output on stderr\n--- stdout\n${r.stdout}`);
  return r.stdout;
}

describe('wheels: C extensions built for the box, installed with its pip', { skip }, () => {
  let t: TestKernel;
  before(async () => {
    t = await bootRootfs();
    installTree(t.kernel, WHEELS_DIR, BOX_WHEELS);
    for (const f of recipeFiles()) {
      t.kernel.mkdirp(f.path.slice(0, f.path.lastIndexOf('/')));
      t.kernel.writeFile(f.path, f.data, 0o644);
    }
  });
  after(() => t?.stop());

  for (const project of Object.keys(RECIPES)) {
    const wheel = wheels.get(project);
    it(`${project}: pip installs the wheel offline, its check passes, pip uninstall leaves nothing`, { skip: !wheel && `no wheel of ${project}` }, async () => {
      const t0 = performance.now();
      const out = await sh(t, installCheckUninstall(project, wheel!));
      assert.match(out, new RegExp(`(^|\\n)${project} ok\\n$`), out);
      console.log(`  ${wheel}: ${Math.round(performance.now() - t0)} ms\n${out.replace(/^/gm, '    ').trimEnd()}`);
    });
  }

  it('no process faulted or called an unimplemented system call', () => {
    assert.deepEqual(
      t.logs.filter((l) => /fatal:|unimplemented import /.test(l)),
      [],
    );
  });
});

describe('wheels: an image with the packages installed (mkrootfs --wheels)', { skip }, () => {
  let t: TestKernel;
  const projects = [...wheels.keys()];
  before(async () => {
    t = await bootRootfs({ wheels: projects });
    for (const f of recipeFiles()) {
      t.kernel.mkdirp(f.path.slice(0, f.path.lastIndexOf('/')));
      t.kernel.writeFile(f.path, f.data, 0o644);
    }
  });
  after(() => t?.stop());

  for (const project of projects) {
    it(`${project}: imports right after boot, its check passes`, async () => {
      const out = await sh(t, `. ${RECIPE_DIR}/${project}.sh && check`);
      assert.match(out, new RegExp(`(^|\\n)${project} ok\\n$`), out);
    });
  }

  it('mkrootfs --wheels pandas, matplotlib: what they need comes along from the program package, and nothing is missing', { skip: !wheels.has('pandas') && 'no wheel of pandas' }, async () => {
    // What the wheels warn of (not what a program package without node.jsexe does).
    const warnings: string[] = [];
    const onWarning = (w: string) => w.startsWith('wheels:') && warnings.push(w);
    // The packages in site-packages (pip's in python3-lib.tar.gz among them), "(named)" where REQUESTED says so.
    const packages = async (named: string[]) =>
      (await rootfsEntries({ appsDir: APPS_DIR, programs: ['python3'], wheels: named, onWarning }))
        .map((e) => /\/site-packages\/([^/]+)-[^-/]+\.dist-info\/(RECORD|REQUESTED)$/.exec(e.path))
        .filter((m) => m !== null)
        .map((m) => `${m[1].toLowerCase().replace(/_/g, '-')}${m[2] === 'REQUESTED' ? ' (named)' : ''}`)
        .filter((p, _, all) => !all.includes(`${p} (named)`));
    const system = await packages([]);
    const installed = async (named: string[]) => (await packages(named)).filter((p) => !system.includes(p)).sort();
    assert.deepEqual(await installed(['pandas']), ['numpy', 'pandas (named)', 'python-dateutil', 'six']);
    if (wheels.has('matplotlib')) {
      assert.deepEqual(await installed(['matplotlib']), ['contourpy', 'cycler', 'fonttools', 'kiwisolver', 'matplotlib (named)', 'numpy', 'packaging', 'pillow', 'pyparsing', 'python-dateutil', 'six']);
    }
    assert.deepEqual(warnings, []);
  });

  it('mkrootfs --wheels pydantic warns of nothing: pydantic-core, annotated-types, typing-extensions and typing-inspection come along', { skip: !wheels.has('pydantic') && 'no wheel of pydantic' }, async () => {
    const warnings: string[] = [];
    const onWarning = (w: string) => w.startsWith('wheels:') && warnings.push(w);
    const records = (await rootfsEntries({ appsDir: APPS_DIR, programs: ['python3'], wheels: ['pydantic'], onWarning }))
      .map((e) => /\/site-packages\/([^/]+)-[^-/]+\.dist-info\/RECORD$/.exec(e.path)?.[1])
      .filter((n) => n !== undefined);
    for (const p of ['pydantic', 'pydantic_core', 'annotated_types', 'typing_extensions', 'typing_inspection']) assert.ok(records.includes(p), `${p}: ${records}`);
    assert.deepEqual(warnings, []);
  });

  it("pandas and numpy: the libraries a process loads; each of their 64 extension modules imported, past the interpreter's most (63 before d7l) an ImportError, and it goes on", { skip: !wheels.has('pandas') && 'no wheel of pandas' }, async () => {
    const out = await sh(
      t,
      `python3 - <<'EOF'
import importlib, os, sys
SUFFIX = ".cpython-314-wasm32-linux-muslwali.so"
def libraries():
    return len({f for m in list(sys.modules.values()) if (f := getattr(m, "__file__", None) or "").endswith(".so")})
import numpy
print("import numpy:", libraries())
import pandas
print("import pandas:", libraries())
names = sorted(os.path.relpath(os.path.join(d, f), os.path.dirname(os.path.dirname(p.__file__)))[: -len(SUFFIX)].replace("/", ".")
               for p in (numpy, pandas) for d, _, files in os.walk(os.path.dirname(p.__file__)) for f in files if f.endswith(SUFFIX))
refused = []
for name in names:
    try:
        importlib.import_module(name)
    except ImportError as e:
        refused.append(f"{name}: {e}")
print(f"{len(names)} modules, {libraries()} loaded; refused: {refused}")
print("goes on", sum(range(10)))
EOF`,
    );
    console.log(out.replace(/^/gm, '    ').trimEnd());
    const [numpy, pandas] = [/^import numpy: (\d+)$/m, /^import pandas: (\d+)$/m].map((re) => Number(re.exec(out)?.[1]));
    const max = interpreterLibraries();
    assert.ok(numpy >= 2 && pandas > numpy && pandas <= max, out);
    assert.match(out, max >= 64 ? /^64 modules, 64 loaded; refused: \[\]\ngoes on 45\n$/m : /^64 modules, 63 loaded; refused: \['[\w.]+: [^']*more than 63 libraries are loaded'\]\ngoes on 45\n$/m);
  });

  it('numpy, pandas, pillow and lxml in one process: what each part loads; all of their modules, or with an interpreter from before d7l their usual parts (63 libraries at most)', { skip: !['pandas', 'pillow', 'lxml'].every((p) => wheels.has(p)) && 'no wheel of pandas, pillow or lxml' }, async () => {
    const out = await sh(
      t,
      `python3 - <<'EOF'
import importlib, json, os, sys
SUFFIX = ".cpython-314-wasm32-linux-muslwali.so"
def libraries():
    return len({f for m in list(sys.modules.values()) if (f := getattr(m, "__file__", None) or "").endswith(".so")})
seen = []
def step(name, code):
    try:
        exec(code, {})
        seen.append([name, libraries()])
    except ImportError as e:
        seen.append([name, str(e).rsplit(": ", 1)[-1]])
step("numpy, pandas", "import numpy, pandas")
step("PIL.Image, ImageFont, WebP", "from PIL import Image, ImageFont, WebPImagePlugin; ImageFont.load_default(size=12)")
step("lxml.etree, objectify, html", "import lxml.etree, lxml.objectify, lxml.html")
for m in ("PIL.ImageMath", "PIL.ImageMorph", "lxml.builder", "lxml.sax", "lxml.html.diff"):
    step(m, f"import {m}")
print(json.dumps(seen))
# Then every extension module of the four (but PIL._imagingtk: Pillow imports it for ImageTk, after tkinter, which the box has not).
import numpy, pandas, PIL, lxml
names = sorted(os.path.relpath(os.path.join(d, f), os.path.dirname(os.path.dirname(p.__file__)))[: -len(SUFFIX)].replace("/", ".")
               for p in (numpy, pandas, PIL, lxml) for d, _, files in os.walk(os.path.dirname(p.__file__))
               for f in files if f.endswith(SUFFIX) and f != "_imagingtk" + SUFFIX)
refused = set()
for name in names:
    try:
        importlib.import_module(name)
    except ImportError as e:
        refused.add(str(e).rsplit(": ", 1)[-1])
print(f"all {len(names)} modules: {libraries()} loaded; refused: {sorted(refused)}")
print("goes on", sum(range(10)))
EOF`,
    );
    console.log(`    ${out.trim()}`);
    const lines = out.split('\n');
    const seen = JSON.parse(lines[0]) as [string, number | string][];
    const max = interpreterLibraries();
    // pillow's three, lxml's three (etree with _elementpath, objectify): 60 with pandas' 54.
    const [pandas, pillow, lxml] = seen.map(([, n]) => n as number);
    assert.ok(pandas >= 54 && pillow === pandas + 3 && lxml === pillow + 3 && lxml <= max, out);
    const more = seen.slice(3).map(([, n]) => n);
    const all = /^all (\d+) modules: (\d+) loaded; refused: (.*)$/.exec(lines[1]);
    assert.ok(all, out);
    if (max >= Number(all[1])) {
      // The other five of their 12 modules, lxml.html.diff with lxml.html._difflib: 66 libraries; then every module.
      assert.deepEqual(more, [lxml + 1, lxml + 2, lxml + 3, lxml + 4, lxml + 6], out);
      assert.deepEqual([all[2], all[3]], [all[1], '[]'], out);
    } else {
      // Up to the 63rd, then an ImportError each.
      assert.deepEqual(more, more.map((_, i) => (lxml + i + 1 <= max ? lxml + i + 1 : `more than ${max} libraries are loaded`)), out);
      assert.deepEqual([Number(all[2]), all[3]], [max, `['more than ${max} libraries are loaded']`], out);
    }
    assert.equal(lines.slice(2).join('\n'), 'goes on 45\n');
  });

  // matplotlib with pandas, Pillow and lxml in one process: what each step adds. Steps after the last of `fits`
  // need more than 63 libraries (contourpy's, matplotlib's _tri and _qhull): a case of its own, for an interpreter
  // that takes them (h5box-toolchain:d7l on).
  const together = (steps: [string, string][]) => `python3 - <<'EOF'
import io, json, sys
def libraries():
    return len({f for m in list(sys.modules.values()) if (f := getattr(m, "__file__", None) or "").endswith(".so")})
seen = []
for name, code in ${JSON.stringify(steps)}:
    try:
        exec(code, globals())
        seen.append([name, libraries()])
    except ImportError as e:
        seen.append([name, str(e).rsplit(": ", 1)[-1]])
print(json.dumps(seen))
EOF`;
  const fits: [string, string][] = [
    ['import matplotlib.pyplot', 'import matplotlib.pyplot as plt'],
    ['a PNG', 'fig, ax = plt.subplots(); ax.plot([1, 2, 3]); fig.savefig(io.BytesIO(), format="png")'],
    ['pandas', 'import pandas as pd'],
    ['DataFrame.plot', 'pd.DataFrame({"a": [1, 2]}, index=pd.date_range("2026-01-01", periods=2)).plot(ax=ax); fig.savefig(io.BytesIO(), format="png")'],
    ['PIL.Image', 'import PIL.Image'],
    ['lxml.etree', 'import lxml.etree'],
  ];
  const needsAll = !['matplotlib', 'pandas', 'lxml'].every((p) => wheels.has(p)) && 'no wheel of matplotlib, pandas or lxml';
  it('matplotlib, pandas, PIL.Image and lxml.etree in one process: the libraries each step loads, within 63', { skip: needsAll }, async () => {
    const out = await sh(t, together(fits));
    console.log(`    ${out.trim()}`);
    assert.deepEqual(JSON.parse(out), fits.map(([name], i) => [name, [8, 9, 61, 61, 61, 63][i]]));
  });
  it('matplotlib, pandas, PIL.Image and lxml.etree with contours and a triangulation: 66 libraries', { skip: needsAll || (!skip && interpreterLibraries() < 66 && "this program package's interpreter loads 63 libraries at most") }, async () => {
    const more: [string, string][] = [
      ['contour', 'ax.contour([[1, 2], [3, 4]]); fig.savefig(io.BytesIO(), format="png")'],
      ['triangulation', 'ax.triplot([0, 1, 0], [0, 0, 1]); fig.savefig(io.BytesIO(), format="png")'],
    ];
    assert.deepEqual(JSON.parse(await sh(t, together([...fits, ...more]))).slice(fits.length), [['contour', 64], ['triangulation', 66]]);
  });

  // build.sh puts the modules' unchecked-hash .pyc into the wheels it builds (add_pyc); a program package from
  // before has none.
  // The packages (top-level directories) that have them.
  const compiled = [
    ...new Set(
      projects.flatMap((p) =>
        readZip(new Uint8Array(readFileSync(join(WHEELS_DIR, wheels.get(p)!))))
          .map((e) => /^([A-Za-z_]\w*)\/(.*\/)?__pycache__\/[^/]+\.pyc$/.exec(e.name)?.[1])
          .filter((n): n is string => !!n),
      ),
    ),
  ].sort();
  it(`the wheels' .pyc serve the first import: Python compiles none of their modules (${compiled.join(', ') || 'no wheel has them'})`, { skip: !compiled.length && 'no wheel with .pyc' }, async () => {
    // A .pyc that Python wrote (in these imports or the checks before) is newer than the image's files. A process each:
    // together they load more libraries than a process takes.
    const dirs = compiled.map((n) => `/usr/lib/python3.14/site-packages/${n}`);
    const out = await sh(t, `for m in ${compiled.join(' ')}; do python3 -c "import $m" || exit 1; done
      find ${dirs.join(' ')} -name '*.pyc' -newer ${dirs[0]}/__init__.py | grep -v /tests/ | head -5; echo end`);
    assert.equal(out, 'end\n');
  });

  it("pip lists them as installed by mkrootfs, takes them for installed, and uninstalls one without a trace", async () => {
    const list = await sh(t, 'pip3 list -v --disable-pip-version-check 2>/dev/null');
    for (const [project, wheel] of wheels) {
      const version = wheel.split('-')[1];
      // pip lists the name its metadata gives (pydantic_core, typing_extensions): -, _ and . are one (PEP 503).
      const name = project.replace(/-/g, '[-_.]');
      assert.match(list, new RegExp(`^${name}\\s+${version.replace(/\./g, '\\.')}\\s+/usr/lib/python3\\.14/site-packages\\s+mkrootfs$`, 'im'), list);
    }
    const project = projects.includes('regex') ? 'regex' : projects[0];
    const again = await sh(t, `pip3 install --no-index ${project} 2>&1`);
    assert.match(again, new RegExp(`^Requirement already satisfied: ${project} in /usr/lib/python3\\.14/site-packages`, 'm'), again);
    const gone = await sh(t, `pip3 uninstall -y ${project} 2>&1 && ls /usr/lib/python3.14/site-packages | grep -ci "^${project}" ; python3 -c 'import ${project}' 2>&1 | tail -1`);
    assert.match(gone, new RegExp(`Successfully uninstalled ${project}-[^\\n]+\\n0\\nModuleNotFoundError: No module named '${project}'\\n$`), gone);
  });

  it('no process faulted or called an unimplemented system call', () => {
    assert.deepEqual(
      t.logs.filter((l) => /fatal:|unimplemented import /.test(l)),
      [],
    );
  });
});

describe('wheels: the other ways in, and what pip refuses', { skip }, () => {
  let t: TestKernel;
  let server: http.Server;
  let port = 0;
  const tmp = mkdtempSync(join(tmpdir(), 'h5box-wheels-'));
  const project = wheels.has('numpy') ? 'numpy' : [...wheels.keys()][0];
  before(async () => {
    // The index: tools/wheels.mjs index of the package's wheels, served as files by this machine's Node.
    writeIndex(tmp, [...wheels.values()].map((w) => join(WHEELS_DIR, w)));
    server = http.createServer((req, res) => {
      const file = normalize(join(tmp, decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname)));
      const page = file.endsWith('/') ? join(file, 'index.html') : file;
      if (!page.startsWith(tmp) || !statSync(page, { throwIfNoEntry: false })?.isFile()) return void res.writeHead(404).end();
      res.writeHead(200, { 'content-type': page.endsWith('.html') ? 'text/html' : 'application/octet-stream' }).end(readFileSync(page));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    // The direct network: 10.0.2.2 is this machine's loopback in the box.
    t = await bootRootfs({ kernel: { network: { direct: true, allowPrivate: true } } });
    installTree(t.kernel, WHEELS_DIR, BOX_WHEELS);
    for (const f of recipeFiles()) {
      t.kernel.mkdirp(f.path.slice(0, f.path.lastIndexOf('/')));
      t.kernel.writeFile(f.path, f.data, 0o644);
    }
  });
  after(async () => {
    t?.stop();
    await new Promise((resolve) => server?.close(resolve));
    rmSync(tmp, { recursive: true, force: true });
  });

  it(`a package index over HTTP (wheels.mjs index): pip install --index-url ... ${project}`, async () => {
    const t0 = performance.now();
    const out = await sh(t, `pip3 install -q --no-cache-dir --index-url http://10.0.2.2:${port}/simple/ --trusted-host 10.0.2.2 ${project} 2>&1
      . ${RECIPE_DIR}/${project}.sh && check | tail -1
      pip3 uninstall -q -y ${project}`);
    assert.equal(out, `${project} ok\n`);
    console.log(`  pip install ${project} from the index: ${Math.round(performance.now() - t0)} ms with the check`);
  });

  it(`a directory of wheels: pip install --no-index --find-links ${BOX_WHEELS} ${project}`, async () => {
    const out = await sh(t, `pip3 install -q --no-index --find-links ${BOX_WHEELS} ${project}
      . ${RECIPE_DIR}/${project}.sh && check | tail -1
      pip3 uninstall -q -y ${project}`);
    assert.equal(out, `${project} ok\n`);
  });

  it('pip refuses a wheel tagged for another platform; one whose RECORD does not match it, pip installs (wheels.mjs check and mkrootfs refuse it)', async () => {
    const [name, file] = [...wheels].find(([p]) => p === 'regex') ?? [...wheels][0];
    const entries = readZip(new Uint8Array(readFileSync(join(WHEELS_DIR, file))));
    const record = entries.find((e) => e.name.endsWith('.dist-info/RECORD'))!;
    // A file's hash in RECORD is not that file's.
    const rows = csvText(
      new TextDecoder()
        .decode(entryData(record))
        .trimEnd()
        .split('\n')
        .map((l, i) => (i === 0 ? [l.split(',')[0], recordHash(new Uint8Array([1])), l.split(',')[2]] : l.split(','))),
    );
    const broken = writeZip(entries.map((e) => (e === record ? { ...e, content: new TextEncoder().encode(rows) } : e)));
    assert.match(checkWheel(file, broken).problems.join('; '), /^RECORD says sha256=\S+ for \S+, which is sha256=/);
    t.kernel.mkdirp('/tmp/bad');
    t.kernel.writeFile(`/tmp/bad/${file}`, broken, 0o644);
    t.kernel.writeFile(`/tmp/bad/${file.replace('linux_wasm32_wali', 'linux_x86_64')}`, readFileSync(join(WHEELS_DIR, file)), 0o644);
    const tag = await shAll(t, `pip3 install --no-index /tmp/bad/${file.replace('linux_wasm32_wali', 'linux_x86_64')}`);
    assert.equal(tag.code, 1);
    assert.match(tag.out, /is not a supported wheel on this platform\.$/m);
    // pip 26.2.2 does not compare a local wheel's files with its RECORD.
    const changed = await sh(t, `pip3 install -q --no-index /tmp/bad/${file} && python3 -c 'import ${name}; print("imported")' && pip3 uninstall -q -y ${name}`);
    assert.equal(changed, 'imported\n');
  });

  it('no process faulted or called an unimplemented system call', () => {
    assert.deepEqual(
      t.logs.filter((l) => /fatal:|unimplemented import /.test(l)),
      [],
    );
  });
});

describe('wheels: numpy under the box\'s limits', { skip: skip || (!wheels.has('numpy') && 'no wheel of numpy') }, () => {
  it('too few files for it: pip says so (no space left) and the box goes on', async () => {
    const t = await bootRootfs({ kernel: { limits: { fsFiles: 300 } } });
    try {
      installTree(t.kernel, WHEELS_DIR, BOX_WHEELS);
      const t0 = performance.now();
      const r = await shAll(t, `pip3 install --no-index ${BOX_WHEELS}/${wheels.get('numpy')}`, 600000);
      console.log(`  pip install numpy with 300 files: exit ${r.code} after ${Math.round(performance.now() - t0)} ms: ${r.out.trim().split('\n').slice(-1)[0]}`);
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, /No space left on device/);
      assert.equal(await sh(t, "python3 -c 'print(6 * 7)'"), '42\n');
    } finally {
      t.stop();
    }
  });

  it('too little memory for it: import numpy is an ImportError or a MemoryError, and the interpreter goes on', async () => {
    const t = await bootRootfs({ wheels: ['numpy'] });
    try {
      const python = (code: string, memoryBytes?: number) =>
        run(t.kernel, { path: '/usr/bin/python3', argv: ['python3', '-c', code], env: ENV, limits: memoryBytes ? { memoryBytes } : undefined, timeoutMs: 120000 });
      const vm = 'import re; print(re.search(r"VmSize:\\s+(\\d+) kB", open("/proc/self/status").read()).group(1))';
      const before = Number((await python(vm)).stdout);
      const after = Number((await python(`import numpy\n${vm}`)).stdout);
      console.log(`  VmSize: python3 ${before} kB, after import numpy ${after} kB`);
      assert.ok(after > before + 8192, `${before} -> ${after}`);
      const r = await python(
        'try:\n    import numpy\n    print("imported")\nexcept ImportError as e:\n    print("ImportError", " ".join(str(e).split()).rsplit(": ", 1)[-1])\nexcept MemoryError:\n    print("MemoryError")\nprint("still alive", sum(range(10)))',
        (before + 4096) * 1024,
      );
      console.log(`  import numpy with ${before + 4096} kB: ${r.stdout.trim().replace(/\n/g, ' | ')}`);
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /^(ImportError .+|MemoryError)\nstill alive 45\n$/);
    } finally {
      t.stop();
    }
  });
});
