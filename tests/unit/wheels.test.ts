// tools/wheels.mjs on wheels made up here (wheel-forge.ts): zip files read and written back, the tags the
// box's pip takes, what checkWheel finds wrong, what installEntries puts into an image, the static index.
// The real wheels, cross-compiled and run in a box, are tests/integration/wheels.test.ts.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  checkWheel,
  entryData,
  EXT_SUFFIX,
  INSTALLER,
  installEntries,
  markerApplies,
  parseCsv,
  readZip,
  recordHash,
  supportedTag,
  writeIndex,
  writeZip,
} from '../../tools/wheels.mjs';
import { BOX_TAG, forgeWheel, PREPARED, sideModule, UNPREPARED } from './wheel-forge.ts';

const text = (d: Uint8Array): string => new TextDecoder().decode(d);
const problems = (w: { file: string; bytes: Uint8Array }): string[] => checkWheel(w.file, w.bytes).problems;
const SITE = '/usr/lib/python3.14/site-packages';

describe('wheels: zip files', () => {
  it('read back as written; entries kept as stored are written back byte for byte', () => {
    const w = forgeWheel();
    const entries = readZip(w.bytes);
    assert.deepEqual(
      entries.map((e) => e.name),
      ['demo/__init__.py', `demo/_c${EXT_SUFFIX}`, 'demo-1.0.dist-info/METADATA', 'demo-1.0.dist-info/WHEEL', 'demo-1.0.dist-info/RECORD'],
    );
    assert.equal(text(entryData(entries[0])), 'x = 1\n');
    assert.deepEqual(entryData(entries[1]), PREPARED);
    assert.deepEqual(writeZip(entries), w.bytes);
    // A changed entry: only it is compressed anew.
    const again = readZip(writeZip(entries.map((e, i) => (i === 0 ? { ...e, content: new TextEncoder().encode('x = 2\n') } : e))));
    assert.equal(text(entryData(again[0])), 'x = 2\n');
    assert.deepEqual(again.slice(1).map((e) => e.raw), entries.slice(1).map((e) => e.raw));
    assert.throws(() => readZip(new TextEncoder().encode('not a zip')), /not a zip file/);
  });

  it('RECORD: fields with commas and quotes are quoted', () => {
    assert.deepEqual(parseCsv('a,b,1\n"x,y","q""t",2\r\nlast,,\n'), [['a', 'b', '1'], ['x,y', 'q"t', '2'], ['last', '', '']]);
    assert.equal(recordHash(new Uint8Array(0)), 'sha256=47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU');
  });
});

describe('wheels: what the box takes', () => {
  it("the tags are the 48 the box's pip takes (python-ext-cases.ts prints them in a box)", () => {
    const P = 'linux_wasm32_wali';
    const minors = Array.from({ length: 14 }, (_, i) => 13 - i); // 13 .. 0
    const box = [
      `cp314-cp314-${P}`,
      `cp314-abi3-${P}`,
      `cp314-none-${P}`,
      ...minors.filter((m) => m >= 2).map((m) => `cp3${m}-abi3-${P}`),
      ...['py314', 'py3', ...minors.map((m) => `py3${m}`)].map((p) => `${p}-none-${P}`),
      'cp314-none-any',
      ...['py314', 'py3', ...minors.map((m) => `py3${m}`)].map((p) => `${p}-none-any`),
    ];
    assert.equal(box.length, 48);
    for (const t of box) assert.ok(supportedTag(t), t);
    for (const t of [
      'cp314-cp314-linux_x86_64',
      'cp314-cp314-manylinux_2_17_x86_64',
      'cp314-cp314-emscripten_4_0_9_wasm32',
      'cp314-cp314-pyodide_2025_0_wasm32',
      `cp313-cp313-${P}`,
      `cp315-abi3-${P}`,
      `cp314-abi3-any`,
      `py315-none-${P}`,
      `cp314-cp314-${P}-x`,
    ]) {
      assert.ok(!supportedTag(t), t);
    }
  });

  it('checkWheel: a wheel for the box with prepared extension modules is fine; a pure one too', () => {
    assert.deepEqual(problems(forgeWheel()), []);
    assert.equal(checkWheel(forgeWheel().file, forgeWheel().bytes).summary, `${BOX_TAG}, 5 files, 1 .so (plain)`);
    assert.deepEqual(problems(forgeWheel({ tag: 'py3-none-any', files: { 'p/__init__.py': '' } })), []);
    // A compressed tag set (six's, python-dateutil's): pip takes a wheel when it takes one of its tags.
    const both = forgeWheel({ name: 'six', version: '1.17.0', tag: 'py2.py3-none-any', files: { 'six.py': '' } });
    assert.deepEqual(problems(both), []);
    assert.equal(checkWheel(both.file, both.bytes).summary, 'py2-none-any.py3-none-any, 4 files, 0 .so');
    const asyncified = sideModule(['env.__asyncify_state', 'h5box.signal_poll']);
    assert.match(checkWheel('d-1-cp314-cp314-linux_wasm32_wali.whl', forgeWheel({ name: 'd', version: '1', files: { [`d${EXT_SUFFIX}`]: asyncified } }).bytes).summary, /1 \.so \(--side-asyncify\)$/);
  });

  it('checkWheel: what keeps the box from installing a wheel or loading its modules', () => {
    const so = `demo/_c${EXT_SUFFIX}`;
    const cases: [ReturnType<typeof forgeWheel>, RegExp][] = [
      [forgeWheel({ tag: 'cp314-cp314-linux_x86_64' }), /no tag the box's pip takes \(cp314-cp314-linux_x86_64\)/],
      [forgeWheel({ tag: 'py2.cp27-none-any', files: { 'p.py': '' } }), /no tag the box's pip takes \(py2-none-any cp27-none-any\)/],
      [forgeWheel({ wheelTag: 'cp314-abi3-linux_wasm32_wali' }), /WHEEL says the tags cp314-abi3-linux_wasm32_wali, the name cp314-cp314-linux_wasm32_wali/],
      [forgeWheel({ tamper: (rows) => (rows[0][1] = recordHash(new Uint8Array(1))) }), /RECORD says sha256=\S+,6 for demo\/__init__.py, which is sha256=\S+,6/],
      [forgeWheel({ tamper: (rows) => rows.splice(0, 1) }), /demo\/__init__.py is not in RECORD/],
      [forgeWheel({ tamper: (rows) => rows.push(['demo/gone.py', 'sha256=x', '1']) }), /RECORD lists demo\/gone.py, which the wheel does not have/],
      [forgeWheel({ files: { [so]: UNPREPARED } }), /_c\.cpython-314-wasm32-linux-muslwali\.so did not go through tools\/prepare-wasm\.mjs/],
      [forgeWheel({ files: { [so]: sideModule(['h5box.side_depth']) } }), /has no signal poll/],
      [forgeWheel({ files: { [so]: new TextEncoder().encode('ELF') } }), /is no side module for the box: not a WebAssembly module/],
      [forgeWheel({ files: { 'demo/_c.cpython-314-x86_64-linux-gnu.so': PREPARED } }), /is for another interpreter/],
      [forgeWheel({ files: { 'demo/__init__.py': '' } }), /tagged for linux_wasm32_wali, but has no extension modules/],
      [forgeWheel({ tag: 'py3-none-any' }), /has extension modules \(\.so\), but is tagged for any platform/],
    ];
    for (const [w, why] of cases) assert.match(problems(w).join('; '), why);
    assert.deepEqual(problems({ file: 'x-1-py3-none-any.whl', bytes: new TextEncoder().encode('no zip') }), ['not a zip file']);
    assert.deepEqual(problems({ file: 'x.zip', bytes: forgeWheel().bytes }), ['x.zip is not the name of a wheel']);
  });
});

describe('wheels: compiled modules in a wheel (.pyc)', () => {
  // A .pyc's header: the magic number, the flags (1: hash-based, unchecked), the source's hash; then the code.
  const pyc = (magic: number, flags: number) => {
    const b = Buffer.alloc(24);
    b.writeUInt16LE(magic, 0);
    b.write('\r\n', 2, 'latin1');
    b.writeUInt32LE(flags, 4);
    return new Uint8Array(b);
  };
  const withPyc = (files: Record<string, Uint8Array>) =>
    forgeWheel({ files: { 'demo/__init__.py': 'x = 1\n', [`demo/_c${EXT_SUFFIX}`]: PREPARED, ...files } });

  it("unchecked-hash .pyc of python3.14 beside their sources are fine, and go into an image as they are", () => {
    const w = withPyc({ 'demo/__pycache__/__init__.cpython-314.pyc': pyc(3627, 1) });
    assert.deepEqual(problems(w), []);
    const paths = installEntries(w.file, w.bytes, { site: SITE, python: 'python3.14' }).entries.map((e) => e.path);
    assert.ok(paths.includes(`${SITE}/demo/__pycache__/__init__.cpython-314.pyc`), paths.join(' '));
  });

  it('a .pyc for another Python, a timestamp one, one without its source or out of __pycache__ is a problem', () => {
    const cases: [Record<string, Uint8Array>, RegExp][] = [
      [{ 'demo/__pycache__/__init__.cpython-314.pyc': pyc(3571, 1) }, /__init__\.cpython-314\.pyc is not python3\.14's bytecode/],
      [{ 'demo/__pycache__/__init__.cpython-314.pyc': pyc(3627, 0) }, /is not an unchecked-hash \.pyc \(Python would compile the module again\)/],
      [{ 'demo/__pycache__/__init__.cpython-314.pyc': pyc(3627, 3) }, /is not an unchecked-hash \.pyc/],
      [{ 'demo/__pycache__/gone.cpython-314.pyc': pyc(3627, 1) }, /gone\.cpython-314\.pyc has no demo\/gone\.py beside it/],
      [{ 'demo/__pycache__/__init__.cpython-313.pyc': pyc(3627, 1) }, /is not in __pycache__\/<module>\.cpython-314\.pyc/],
      [{ 'demo/__init__.pyc': pyc(3627, 1) }, /demo\/__init__\.pyc is not in __pycache__/],
    ];
    for (const [files, why] of cases) assert.match(problems(withPyc(files)).join('; '), why);
  });
});

describe('wheels: installing into an image (installEntries)', () => {
  it('the files in site-packages, scripts and entry points in /usr/bin, and the .dist-info that pip reads', () => {
    const w = forgeWheel({
      files: {
        'demo/__init__.py': 'x = 1\n',
        [`demo/_c${EXT_SUFFIX}`]: PREPARED,
        'demo-1.0.data/scripts/demo-tool': '#!python\nprint("tool")\n',
        'demo-1.0.data/headers/demo.h': '#define DEMO 1\n',
        'demo-1.0.data/purelib/demo_extra.py': 'y = 2\n',
      },
      modes: { [`demo/_c${EXT_SUFFIX}`]: 0o755 },
      metadata: 'Requires-Dist: Other_Pkg>=1\nRequires-Dist: colorama; sys_platform == "win32"\n',
      entryPoints: '[console_scripts]\ndemo = demo.cli:main\ndemo-obj = demo.cli:App.run\n\n[other]\nskip = demo:x\n',
    });
    const r = installEntries(w.file, w.bytes, { site: SITE, python: 'python3.14' });
    assert.equal(r.project, 'demo');
    assert.equal(r.version, '1.0');
    assert.deepEqual(r.requires, ['other-pkg']);
    const byPath = new Map(r.entries.map((e) => [e.path, e]));
    assert.deepEqual([...byPath.keys()].sort(), [
      '/usr/bin/demo',
      '/usr/bin/demo-obj',
      '/usr/bin/demo-tool',
      '/usr/include/python3.14/demo/demo.h',
      `${SITE}/demo-1.0.dist-info/INSTALLER`,
      `${SITE}/demo-1.0.dist-info/METADATA`,
      `${SITE}/demo-1.0.dist-info/RECORD`,
      `${SITE}/demo-1.0.dist-info/REQUESTED`,
      `${SITE}/demo-1.0.dist-info/WHEEL`,
      `${SITE}/demo-1.0.dist-info/entry_points.txt`,
      `${SITE}/demo/__init__.py`,
      `${SITE}/demo/_c${EXT_SUFFIX}`,
      `${SITE}/demo_extra.py`,
    ]);
    assert.equal(byPath.get(`${SITE}/demo/_c${EXT_SUFFIX}`)!.mode, 0o755);
    assert.equal(byPath.get(`${SITE}/demo/__init__.py`)!.mode, 0o644);
    assert.equal(text(byPath.get('/usr/bin/demo-tool')!.data), '#!/usr/bin/python3.14\nprint("tool")\n');
    assert.equal(
      text(byPath.get('/usr/bin/demo-obj')!.data),
      "#!/usr/bin/python3.14\n# -*- coding: utf-8 -*-\nimport re\nimport sys\nfrom demo.cli import App\nif __name__ == '__main__':\n" +
        "    sys.argv[0] = re.sub(r'(-script\\.pyw|\\.exe)?$', '', sys.argv[0])\n    sys.exit(App.run())\n",
    );
    assert.equal(text(byPath.get(`${SITE}/demo-1.0.dist-info/INSTALLER`)!.data), `${INSTALLER}\n`);
    // RECORD: every file installed, relative to site-packages, with its hash and size; RECORD itself without.
    const rows = parseCsv(text(byPath.get(`${SITE}/demo-1.0.dist-info/RECORD`)!.data));
    assert.equal(rows.length, byPath.size);
    for (const [p, hash, size] of rows) {
      if (p === 'demo-1.0.dist-info/RECORD') {
        assert.deepEqual([hash, size], ['', '']);
        continue;
      }
      const e = byPath.get(join(SITE, p))!;
      assert.ok(e, p);
      assert.deepEqual([hash, size], [recordHash(e.data), String(e.data.length)], p);
    }
    assert.ok(rows.some(([p]) => p === '../../../bin/demo'));
    // Installed because another package needs it: no REQUESTED (pip's way), and RECORD without it.
    const dep = installEntries(w.file, w.bytes, { site: SITE, python: 'python3.14', requested: false });
    assert.deepEqual(dep.entries.map((e) => e.path).sort(), [...byPath.keys()].filter((p) => !p.endsWith('/REQUESTED')).sort());
    assert.ok(!text(dep.entries.find((e) => e.path.endsWith('/RECORD'))!.data).includes('REQUESTED'));
  });

  it('what a wheel needs in the box: Requires-Dist with the markers evaluated as for the box (pandas needs numpy only past a marker)', () => {
    const needs = [
      'numpy>=2.0.2; python_version < "3.14"',
      'numpy>=2.3.3; python_version >= "3.14"',
      'python-dateutil>=2.9.0',
      "tzdata; sys_platform == 'win32'",
      "tzdata; sys_platform == 'emscripten'",
      'pytest>=8; extra == "test"',
      'importlib-metadata; python_version < "3.10" and platform_system != "Windows"',
      "typing_extensions; (python_version >= '3.8' or os_name == 'nt') and platform_machine == 'wasm32'",
      'newer; python_full_version >= "3.14.1"',
      'later; python_version > "3.9"',
      'compatible; python_version ~= "3.11"',
      'not-cp; implementation_name != "cpython"',
      'contains; "linux" in sys_platform and "arm" not in platform_machine',
      'unreadable; python_version >> "3"',
    ];
    const w = forgeWheel({ metadata: needs.map((r) => `Requires-Dist: ${r}\n`).join('') });
    const r = installEntries(w.file, w.bytes, { site: SITE, python: 'python3.14' });
    assert.deepEqual(r.requires, ['numpy', 'python-dateutil', 'typing-extensions', 'newer', 'later', 'compatible', 'contains', 'unreadable']);
    assert.equal(markerApplies('python_version >= "3.14" or'), true, 'a marker it cannot read applies (warn rather than miss)');
  });

  it('a wheel the box cannot use, or one for another Python, is an error naming it', () => {
    const bad = forgeWheel({ files: { [`demo/_c${EXT_SUFFIX}`]: UNPREPARED } });
    assert.throws(() => installEntries(bad.file, bad.bytes, { site: SITE, python: 'python3.14' }), {
      message: `${bad.file}: demo/_c${EXT_SUFFIX} did not go through tools/prepare-wasm.mjs`,
    });
    const w = forgeWheel();
    assert.throws(() => installEntries(w.file, w.bytes, { site: '/usr/lib/python3.13/site-packages', python: 'python3.13' }), /the wheels are for python3\.14, the image has python3\.13/);
  });
});

describe('wheels: a static package index (writeIndex)', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'h5box-index-'));
  after(() => rmSync(tmp, { recursive: true, force: true }));

  it('one page per project, links with the sha256 and Requires-Python; the wheels next to them, or where --url says', () => {
    const a = forgeWheel({ name: 'Demo_Pkg', version: '1.0', metadata: 'Requires-Python: >=3.14\n' });
    const b = forgeWheel({ name: 'Demo_Pkg', version: '2.0' });
    for (const w of [a, b]) writeFileSync(join(tmp, w.file), w.bytes);
    const files = [a, b].map((w) => join(tmp, w.file));
    assert.deepEqual(writeIndex(join(tmp, 'local'), files), ['demo-pkg']);
    const sha = (w: { bytes: Uint8Array }) => createHash('sha256').update(w.bytes).digest('hex');
    const page = readFileSync(join(tmp, 'local/simple/demo-pkg/index.html'), 'utf8');
    assert.ok(page.includes(`<a href="${a.file}#sha256=${sha(a)}" data-requires-python="&gt;=3.14">${a.file}</a>`), page);
    assert.ok(page.includes(`<a href="${b.file}#sha256=${sha(b)}">${b.file}</a>`), page);
    assert.deepEqual(readFileSync(join(tmp, 'local/simple/demo-pkg', a.file)), Buffer.from(a.bytes));
    assert.match(readFileSync(join(tmp, 'local/simple/index.html'), 'utf8'), /<a href="demo-pkg\/">demo-pkg<\/a>/);
    writeIndex(join(tmp, 'remote'), files, { url: 'https://example.test/wheels/' });
    assert.ok(readFileSync(join(tmp, 'remote/simple/demo-pkg/index.html'), 'utf8').includes(`href="https://example.test/wheels/${a.file}#sha256=${sha(a)}"`));
  });
});
