#!/usr/bin/env node
// Compare CLI behavior across three invocations inside h5box (Node host):
//   1. baseline wordcraft-cli.wasm  (argv[0] = wordcraft-cli)
//   2. combined wordcraft.wasm      (argv[0] = wordcraft, subcommand dispatch)
//   3. symlink wordcraft-cli -> wordcraft.wasm (argv[0] = wordcraft-cli)
//
// Asserts byte-for-byte identical stdout and exitCode across all three for:
//   info, text, inspect, commands --json, run --file ... --cmd ... --save out.docx,
//   convert a.docx a.pdf, render, plus error exit codes, --version/--help, and mcp smoke.
//
// Usage:
//   node prototypes/craft-onebin/compare-cli.mjs \
//     --apps-dir <dir-with-busybox-and-fonts> \
//     --ctrl-cli <path/to/wordcraft-cli.wasm> \
//     --onebin <path/to/wordcraft.wasm>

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
const ctrlCliPath = path.resolve(arg('--ctrl-cli') ?? path.join(appsDir, 'wordcraft-cli.wasm'));
const onebinPath = path.resolve(arg('--onebin') ?? path.join(appsDir, 'wordcraft.wasm'));

assert.ok(fs.existsSync(ctrlCliPath), `missing --ctrl-cli: ${ctrlCliPath}`);
assert.ok(fs.existsSync(onebinPath), `missing --onebin: ${onebinPath}`);

const ENV = {
  HOME: '/root',
  LANG: 'zh_CN.UTF-8',
  WORDCRAFT_REGION: 'en-US',
  PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
};

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-onebin-cmp-'));
const imgPath = path.join(tmpDir, 'rootfs.h5img');
try {
  // Build an uncompressed image with busybox, font layers, and both wasms.
  const stageApps = path.join(tmpDir, 'apps');
  fs.mkdirSync(stageApps, { recursive: true });
  for (const f of ['busybox.wasm', 'foot-data.tar.gz', 'fonts-noto-sans-sc.tar.gz', 'fonts-office.tar.gz']) {
    const src = path.join(appsDir, f);
    assert.ok(fs.existsSync(src), `missing ${src} in --apps-dir`);
    fs.symlinkSync(src, path.join(stageApps, f));
  }
  fs.symlinkSync(ctrlCliPath, path.join(stageApps, 'wordcraft-cli.wasm'));
  fs.symlinkSync(onebinPath, path.join(stageApps, 'wordcraft.wasm'));

  await buildRootfs(imgPath, {
    appsDir: stageApps,
    programs: ['busybox', 'wordcraft', 'wordcraft-cli'],
    level: 0,
  });

  const imageBytes = new Uint8Array(fs.readFileSync(imgPath));
  const { box, kernel } = bootH5Box();
  try {
    await mountImage(kernel, imageBytes);

    // Create symlink /opt/onebin/wordcraft-cli -> /usr/bin/wordcraft
    await box.createDirectory('/opt/onebin', { recursive: true });
    const ln = await box.exec(['/bin/ln', '-s', '/usr/bin/wordcraft', '/opt/onebin/wordcraft-cli']);
    assert.equal(ln.exitCode, 0, JSON.stringify(ln));

    const MODES = [
      { id: 'ctrl', bin: '/usr/bin/wordcraft-cli', dir: '/tmp/w-ctrl' },
      { id: 'subcmd', bin: '/usr/bin/wordcraft', dir: '/tmp/w-subcmd' },
      { id: 'symlink', bin: '/opt/onebin/wordcraft-cli', dir: '/tmp/w-symlink' },
    ];
    for (const m of MODES) await box.createDirectory(m.dir, { recursive: true });

    // Generate the sample document via `run --template sample --save`
    const samplePath = '/tmp/sample.docx';
    const mkSample = await box.exec(
      ['/usr/bin/wordcraft-cli', 'run', '--template', 'sample', '--save', samplePath],
      { env: ENV, timeoutMs: 60000 },
    );
    assert.equal(mkSample.exitCode, 0, `make sample failed: ${JSON.stringify(mkSample)}`);
    const sampleBytes = await box.readFile(samplePath);
    assert.ok(sampleBytes.length > 1000, `sample.docx unexpectedly small: ${sampleBytes.length}`);
    console.log(`sample.docx generated: ${sampleBytes.length} bytes`);

    async function runAll(label, args, extraCheck, normalize) {
      const results = {};
      for (const m of MODES) {
        const r = await box.exec([m.bin, ...args], { cwd: m.dir, env: ENV, timeoutMs: 60000 });
        results[m.id] = r;
      }
      const norm = (s) => (normalize ? normalize(s) : s);
      const base = results.ctrl;
      const baseOut = norm(base.stdout);
      for (const id of ['subcmd', 'symlink']) {
        const cur = results[id];
        assert.equal(cur.exitCode, base.exitCode, `${label} [${id}] exitCode ${cur.exitCode} !== ctrl ${base.exitCode}\nstderr: ${cur.stderr}`);
        const curOut = norm(cur.stdout);
        assert.equal(
          Buffer.compare(Buffer.from(curOut, 'utf8'), Buffer.from(baseOut, 'utf8')),
          0,
          `${label} [${id}] stdout differs from ctrl!\n--- ctrl (${baseOut.length} B) ---\n${baseOut.slice(0, 400)}\n--- ${id} (${curOut.length} B) ---\n${curOut.slice(0, 400)}`,
        );
      }
      if (extraCheck) await extraCheck(results);
      console.log(`PASS  ${label.padEnd(28)} exit=${base.exitCode} stdout=${Buffer.byteLength(base.stdout)} B (ctrl == subcmd == symlink${normalize ? ', ignoring layoutMs' : ''})`);
    }

    await runAll(
      'info',
      ['info', samplePath],
      (res) => {
        for (const id of ['ctrl', 'subcmd', 'symlink']) {
          assert.equal(res[id].exitCode, 0);
          const parsed = JSON.parse(res[id].stdout);
          assert.ok(parsed.words > 0, `expected words > 0 in info: ${res[id].stdout}`);
          assert.ok(typeof parsed.layoutMs === 'number' && parsed.layoutMs >= 0);
        }
      },
      (s) => s.replace(/"layoutMs": [0-9.eE+-]+/g, '"layoutMs": <ms>'),
    );

    await runAll('text', ['text', samplePath], (res) => {
      assert.equal(res.ctrl.exitCode, 0);
      assert.ok(res.ctrl.stdout.length > 50);
    });

    await runAll('inspect', ['inspect', samplePath], (res) => {
      assert.equal(res.ctrl.exitCode, 0);
      JSON.parse(res.ctrl.stdout);
    });

    await runAll('commands --json', ['commands', '--json'], (res) => {
      assert.equal(res.ctrl.exitCode, 0);
      const list = JSON.parse(res.ctrl.stdout);
      assert.ok(Array.isArray(list) && list.length > 200);
    });

    await runAll(
      'run --file --cmd --save',
      ['run', '--file', samplePath, '--cmd', 'caret.docEnd', '--cmd', 'text.insert={"text":"\\nOnebin smoke line."}', '--save', 'out.docx'],
      async (res) => {
        assert.equal(res.ctrl.exitCode, 0);
        // Verify each produced out.docx reads back identically via `text`
        const texts = {};
        for (const m of MODES) {
          const r = await box.exec([m.bin, 'text', `${m.dir}/out.docx`], { env: ENV, timeoutMs: 60000 });
          assert.equal(r.exitCode, 0, JSON.stringify(r));
          assert.ok(r.stdout.includes('Onebin smoke line.'));
          texts[m.id] = r.stdout;
        }
        assert.equal(texts.subcmd, texts.ctrl);
        assert.equal(texts.symlink, texts.ctrl);
      },
    );

    await runAll('convert a.docx a.pdf', ['convert', 'out.docx', 'a.pdf'], async (res) => {
      assert.equal(res.ctrl.exitCode, 0);
      for (const m of MODES) {
        const pdf = await box.readFile(`${m.dir}/a.pdf`);
        assert.equal(Buffer.from(pdf.slice(0, 5)).toString('ascii'), '%PDF-', `${m.id} a.pdf header`);
        assert.ok(pdf.length > 1000, `${m.id} a.pdf size ${pdf.length}`);
      }
    });

    await runAll('render', ['render', 'out.docx', 'page1.png', '--page', '1', '--scale', '1'], async (res) => {
      assert.equal(res.ctrl.exitCode, 0);
      const pngs = {};
      for (const m of MODES) {
        const png = await box.readFile(`${m.dir}/page1.png`);
        assert.deepEqual([...png.slice(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], `${m.id} PNG magic`);
        pngs[m.id] = Buffer.from(png);
      }
      assert.equal(Buffer.compare(pngs.subcmd, pngs.ctrl), 0, 'subcmd PNG bytes differ from ctrl');
      assert.equal(Buffer.compare(pngs.symlink, pngs.ctrl), 0, 'symlink PNG bytes differ from ctrl');
    });

    // Error exit code parity
    await runAll('info missing file (exit 1)', ['info', '/tmp/does-not-exist.docx'], (res) => {
      assert.equal(res.ctrl.exitCode, 1);
      assert.equal(res.subcmd.stderr, res.ctrl.stderr);
      assert.equal(res.symlink.stderr, res.ctrl.stderr);
    });

    // MCP refusal checks (without roots, and with --connect)
    await runAll('mcp no roots (exit 1)', ['mcp'], (res) => {
      assert.equal(res.ctrl.exitCode, 1);
      assert.equal(res.subcmd.stderr, res.ctrl.stderr);
      assert.equal(res.symlink.stderr, res.ctrl.stderr);
    });

    await runAll('mcp --connect refused', ['mcp', '--connect', '127.0.0.1:7981'], (res) => {
      assert.equal(res.ctrl.exitCode, 1);
      assert.match(res.ctrl.stderr, /--connect is refused/);
      assert.equal(res.subcmd.stderr, res.ctrl.stderr);
      assert.equal(res.symlink.stderr, res.ctrl.stderr);
    });

    // Live MCP initialize + tools/list smoke on combined binary
    await box.createDirectory('/tmp/mcp-root', { recursive: true });
    for (const [label, argv] of [
      ['wordcraft mcp (subcmd)', ['/usr/bin/wordcraft', 'mcp', '--automation-read-root', '/tmp/mcp-root', '--automation-write-root', '/tmp/mcp-root']],
      ['wordcraft-cli mcp (symlink)', ['/opt/onebin/wordcraft-cli', 'mcp', '--automation-read-root', '/tmp/mcp-root', '--automation-write-root', '/tmp/mcp-root']],
    ]) {
      const initReq = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cmp', version: '1' } } });
      const notif = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' });
      const listReq = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      const r = await box.exec(argv, { env: ENV, stdin: `${initReq}\n${notif}\n${listReq}\n`, timeoutMs: 30000 });
      assert.equal(r.exitCode, 0, `${label} failed: ${JSON.stringify(r)}`);
      const lines = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(lines.length, 2, `${label} expected 2 responses, got ${lines.length}`);
      assert.ok(lines[1].result.tools.length >= 18, `${label} expected >=18 MCP tools`);
      console.log(`PASS  ${label.padEnd(28)} exit=0 tools=${lines[1].result.tools.length}`);
    }

    // --version and --help checks
    const verCtrl = await box.exec(['/usr/bin/wordcraft-cli', '--version'], { env: ENV });
    const verSym = await box.exec(['/opt/onebin/wordcraft-cli', '--version'], { env: ENV });
    const verGui = await box.exec(['/usr/bin/wordcraft', '--version'], { env: ENV });
    assert.equal(verCtrl.exitCode, 0);
    assert.equal(verSym.exitCode, 0);
    assert.equal(verGui.exitCode, 0);
    assert.equal(verSym.stdout, verCtrl.stdout, 'symlink --version must match ctrl');
    assert.match(verGui.stdout, /^wordcraft /);
    console.log(`PASS  --version                    ctrl=${verCtrl.stdout.trim()} | symlink=${verSym.stdout.trim()} | wordcraft=${verGui.stdout.trim()}`);

    const helpCtrl = await box.exec(['/usr/bin/wordcraft-cli', '--help'], { env: ENV });
    const helpSym = await box.exec(['/opt/onebin/wordcraft-cli', '--help'], { env: ENV });
    const helpGui = await box.exec(['/usr/bin/wordcraft', '--help'], { env: ENV });
    assert.equal(helpCtrl.exitCode, 0);
    assert.equal(helpSym.exitCode, 0);
    assert.equal(helpGui.exitCode, 0);
    assert.equal(helpSym.stdout, helpCtrl.stdout, 'symlink --help must match ctrl');
    assert.match(helpGui.stdout, /--control PORT/);
    console.log(`PASS  --help                       ctrl=${helpCtrl.stdout.length} B == symlink | wordcraft=${helpGui.stdout.length} B`);

    console.log('ALL BEHAVIOR COMPARISONS PASSED');
  } finally {
    await box.shutdown();
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
