#!/usr/bin/env node
// Compare GridCraft CLI behavior across three invocations inside h5box (Node host):
//   1. baseline gridcraft-cli.wasm  (argv[0] = gridcraft-cli)
//   2. combined gridcraft.wasm      (argv[0] = gridcraft, subcommand dispatch)
//   3. symlink gridcraft-cli -> gridcraft.wasm (argv[0] = gridcraft-cli)
//
// Asserts byte-for-byte identical stdout and exitCode across all three for:
//   cat (aligned, --csv, --formulas), eval (formula & --in --json),
//   run (--in --cmd --out --print), info --json, error exit code, --version, help.
//
// Usage:
//   node prototypes/craft-onebin/compare-gridcraft-cli.mjs \
//     --apps-dir <dir-with-busybox-and-fonts> \
//     --ctrl-cli <path/to/gridcraft-cli.wasm> \
//     --onebin <path/to/gridcraft.wasm>

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { bootH5Box, mountImage } = await import(path.join(ROOT, 'src/node/index.ts'));
const { buildRootfs } = await import(path.join(ROOT, 'tools/mkrootfs.mjs'));

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

const appsDir = path.resolve(arg('--apps-dir') ?? path.join(ROOT, 'demo/apps'));
const ctrlCliPath = path.resolve(arg('--ctrl-cli') ?? path.join(appsDir, 'gridcraft-cli.wasm'));
const onebinPath = path.resolve(arg('--onebin') ?? path.join(appsDir, 'gridcraft.wasm'));

assert.ok(fs.existsSync(ctrlCliPath), `missing --ctrl-cli: ${ctrlCliPath}`);
assert.ok(fs.existsSync(onebinPath), `missing --onebin: ${onebinPath}`);

const ENV = {
  HOME: '/root',
  LANG: 'en_US.UTF-8',
  PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
};

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-gc-onebin-cmp-'));
const imgPath = path.join(tmpDir, 'rootfs.h5img');
try {
  const stageApps = path.join(tmpDir, 'apps');
  fs.mkdirSync(stageApps, { recursive: true });
  for (const f of ['busybox.wasm', 'fonts-noto-sans-sc.tar.gz', 'fonts-office.tar.gz']) {
    const src = path.join(appsDir, f);
    assert.ok(fs.existsSync(src), `missing ${src} in --apps-dir`);
    fs.symlinkSync(src, path.join(stageApps, f));
  }
  fs.symlinkSync(ctrlCliPath, path.join(stageApps, 'gridcraft-cli.wasm'));
  fs.symlinkSync(onebinPath, path.join(stageApps, 'gridcraft.wasm'));

  await buildRootfs(imgPath, {
    appsDir: stageApps,
    programs: ['busybox', 'gridcraft', 'gridcraft-cli'],
    level: 0,
  });

  const imageBytes = new Uint8Array(fs.readFileSync(imgPath));
  const { box, kernel } = bootH5Box();
  try {
    await mountImage(kernel, imageBytes);

    // Create symlink /opt/onebin/gridcraft-cli -> /usr/bin/gridcraft
    await box.createDirectory('/opt/onebin', { recursive: true });
    const ln = await box.exec(['/bin/ln', '-s', '/usr/bin/gridcraft', '/opt/onebin/gridcraft-cli']);
    assert.equal(ln.exitCode, 0, JSON.stringify(ln));

    const MODES = [
      { id: 'ctrl', bin: '/usr/bin/gridcraft-cli', dir: '/tmp/g-ctrl' },
      { id: 'subcmd', bin: '/usr/bin/gridcraft', dir: '/tmp/g-subcmd' },
      { id: 'symlink', bin: '/opt/onebin/gridcraft-cli', dir: '/tmp/g-symlink' },
    ];
    for (const m of MODES) await box.createDirectory(m.dir, { recursive: true });

    // Generate sample workbook via `run --sample sales --out`
    const samplePath = '/tmp/sample.xlsx';
    const mkSample = await box.exec(
      ['/usr/bin/gridcraft-cli', 'run', '--sample', 'sales', '--out', samplePath, '--quiet'],
      { env: ENV, timeoutMs: 60000 },
    );
    assert.equal(mkSample.exitCode, 0, `make sample failed: ${JSON.stringify(mkSample)}`);
    const sampleBytes = await box.readFile(samplePath);
    assert.ok(sampleBytes.length > 1000, `sample.xlsx unexpectedly small: ${sampleBytes.length}`);
    console.log(`sample.xlsx generated: ${sampleBytes.length} bytes`);

    async function runAll(label, args, extraCheck) {
      const results = {};
      for (const m of MODES) {
        const r = await box.exec([m.bin, ...args], { cwd: m.dir, env: ENV, timeoutMs: 60000 });
        results[m.id] = r;
      }
      const base = results.ctrl;
      for (const id of ['subcmd', 'symlink']) {
        const cur = results[id];
        assert.equal(
          cur.exitCode,
          base.exitCode,
          `${label} [${id}] exitCode ${cur.exitCode} !== ctrl ${base.exitCode}\nstderr: ${cur.stderr}`,
        );
        assert.equal(
          Buffer.compare(Buffer.from(cur.stdout, 'utf8'), Buffer.from(base.stdout, 'utf8')),
          0,
          `${label} [${id}] stdout differs from ctrl!\n--- ctrl (${base.stdout.length} B) ---\n${base.stdout.slice(0, 400)}\n--- ${id} (${cur.stdout.length} B) ---\n${cur.stdout.slice(0, 400)}`,
        );
      }
      if (extraCheck) await extraCheck(results);
      console.log(`PASS  ${label.padEnd(30)} exit=${base.exitCode} stdout=${Buffer.byteLength(base.stdout)} B (ctrl == subcmd == symlink)`);
    }

    await runAll('cat aligned', ['cat', samplePath, '--range', 'A1:E8'], (res) => {
      assert.equal(res.ctrl.exitCode, 0);
      assert.ok(res.ctrl.stdout.trim().length > 20);
    });

    await runAll('cat --csv', ['cat', samplePath, '--range', 'A1:E8', '--csv'], (res) => {
      assert.equal(res.ctrl.exitCode, 0);
      assert.ok(res.ctrl.stdout.includes(','));
    });

    await runAll('cat --formulas', ['cat', samplePath, '--range', 'A1:E8', '--formulas'], (res) => {
      assert.equal(res.ctrl.exitCode, 0);
      assert.ok(res.ctrl.stdout.trim().length > 20);
    });

    await runAll('eval standalone', ['eval', '=SUM(1,2,3,4,5)*10'], (res) => {
      assert.equal(res.ctrl.exitCode, 0);
      assert.equal(res.ctrl.stdout.trim(), '150');
    });

    await runAll('eval --in --json', ['eval', '=COUNTA(A1:E8)', '--in', samplePath, '--json'], (res) => {
      assert.equal(res.ctrl.exitCode, 0);
      const val = JSON.parse(res.ctrl.stdout);
      assert.ok(typeof val === 'number' && val > 0, `expected positive count, got ${res.ctrl.stdout}`);
    });

    await runAll(
      'run --in --cmd --out --print',
      [
        'run',
        '--in',
        samplePath,
        '--cmd',
        'cell.set={"cell":"A1","input":"OnebinCheck"}',
        '--cmd',
        'cell.set={"cell":"G1","input":"=100+23"}',
        '--out',
        'out.xlsx',
        '--print',
        'A1:G3',
      ],
      async (res) => {
        assert.equal(res.ctrl.exitCode, 0);
        assert.ok(res.ctrl.stdout.includes('OnebinCheck'));
        assert.ok(res.ctrl.stdout.includes('123'));
        const cats = {};
        for (const m of MODES) {
          const r = await box.exec([m.bin, 'cat', `${m.dir}/out.xlsx`, '--range', 'A1:G3', '--csv'], { env: ENV, timeoutMs: 60000 });
          assert.equal(r.exitCode, 0, JSON.stringify(r));
          assert.ok(r.stdout.includes('OnebinCheck') && r.stdout.includes('123'));
          cats[m.id] = r.stdout;
        }
        assert.equal(cats.subcmd, cats.ctrl);
        assert.equal(cats.symlink, cats.ctrl);
      },
    );

    await runAll('info --json', ['info', samplePath, '--json'], (res) => {
      assert.equal(res.ctrl.exitCode, 0);
      const parsed = JSON.parse(res.ctrl.stdout);
      assert.ok(Array.isArray(parsed.sheets) && parsed.sheets.length >= 1);
    });

    await runAll('cat missing file (exit 1)', ['cat', '/tmp/does-not-exist.xlsx'], (res) => {
      assert.equal(res.ctrl.exitCode, 1);
      assert.equal(res.subcmd.stderr, res.ctrl.stderr);
      assert.equal(res.symlink.stderr, res.ctrl.stderr);
    });

    await runAll('help', ['help'], (res) => {
      assert.equal(res.ctrl.exitCode, 0);
      assert.match(res.ctrl.stdout, /usage:/);
    });

    // --version: symlink matches ctrl, desktop gridcraft keeps its own --version output
    const verCtrl = await box.exec(['/usr/bin/gridcraft-cli', '--version'], { env: ENV });
    const verSym = await box.exec(['/opt/onebin/gridcraft-cli', '--version'], { env: ENV });
    const verGui = await box.exec(['/usr/bin/gridcraft', '--version'], { env: ENV });
    assert.equal(verCtrl.exitCode, 0);
    assert.equal(verSym.exitCode, 0);
    assert.equal(verGui.exitCode, 0);
    assert.equal(verSym.stdout, verCtrl.stdout, 'symlink --version must match ctrl');
    assert.match(verGui.stdout, /^GridCraft /);
    console.log(`PASS  --version                      ctrl=${verCtrl.stdout.trim()} | symlink=${verSym.stdout.trim()} | gridcraft=${verGui.stdout.trim()}`);

    console.log('ALL GRIDCRAFT BEHAVIOR COMPARISONS PASSED');
  } finally {
    await box.shutdown();
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
