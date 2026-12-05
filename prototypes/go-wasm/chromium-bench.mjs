#!/usr/bin/env node
// Measures Part A3 (g: T1 & T2 with TS 6 stand-in `e` vs tsc.wasm `f`) and
// Part B3 (Chromium: sha, chan, walk via node:wasi) inside a real Chromium page
// using Playwright and scripts/serve.mjs (same model as tests/e2e/nodejs-bench.mjs).
//
// Usage (inside h5box-playwright:1.63-all container):
//   node prototypes/go-wasm/chromium-bench.mjs --measure-dir /measure --out /measure/out

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../../scripts/serve.mjs';
import { serveHostFiles } from '../../tests/e2e/host-files.mjs';

const argv = process.argv.slice(2);
let measureDir = null;
let outDir = null;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--measure-dir') measureDir = path.resolve(argv[++i]);
  else if (argv[i] === '--out') outDir = path.resolve(argv[++i]);
}
if (!measureDir || !outDir) {
  console.error('usage: chromium-bench.mjs --measure-dir <dir> --out <dir>');
  process.exit(2);
}

const { chromium } = createRequire(import.meta.url)('playwright');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const logsDir = path.join(outDir, 'logs');
fs.mkdirSync(logsDir, { recursive: true });

const logLines = [];
function log(s) {
  console.log(s);
  logLines.push(s);
}
function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}
function parseWasiStats(text) {
  const m = /\[run-wasi\] compile_ms=([\d.]+) run_ms=([\d.]+) mem_bytes=(\d+) exit=(\d+)/.exec(text);
  if (!m) return { compileMs: '', runMs: '', memBytes: '' };
  return { compileMs: Number(m[1]), runMs: Number(m[2]), memBytes: Number(m[3]) };
}

const scales = JSON.parse(fs.readFileSync(path.join(measureDir, 'b3-scales.json'), 'utf8'));

// Pack required host directories into uncompressed tarballs in /tmp (tmpfs) for fast single-fetch transfer into the browser box.
const tarDir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-chr-tars-'));
function makeTar(name, srcDir) {
  const dst = path.join(tarDir, `${name}.tar`);
  execFileSync('tar', ['-cf', dst, '-C', srcDir, '.']);
  return dst;
}
const runnerTmp = path.join(tarDir, 'runner-src');
fs.mkdirSync(runnerTmp, { recursive: true });
fs.copyFileSync(path.join(root, 'prototypes/go-wasm/run-wasi.mjs'), path.join(runnerTmp, 'run-wasi.mjs'));
for (const p of ['sha', 'chan', 'walk']) {
  fs.copyFileSync(path.join(measureDir, 'bins/wasm', `${p}.wasm`), path.join(runnerTmp, `${p}.wasm`));
}

const tars = {
  '/t1.tar': makeTar('t1', path.join(measureDir, 'workloads/t1')),
  '/t2.tar': makeTar('t2', path.join(measureDir, 'workloads/t2')),
  '/ts71.tar': makeTar('ts71', path.join(measureDir, 'pkgs/ts71/node_modules/typescript')),
  '/ts60.tar': makeTar('ts60', path.join(measureDir, 'pkgs/ts60')),
  '/ts71-wasm.tar': makeTar('ts71-wasm', path.join(measureDir, 'pkgs/ts71-wasm/node_modules/@typescript/typescript-wasip1-wasm')),
  '/bins.tar': makeTar('bins', runnerTmp),
  '/walktree.tar': makeTar('walktree', path.join(measureDir, 'walktree')),
};

const demoServer = createServer(path.join(root, 'demo'));
await new Promise((resolve) => demoServer.listen(0, '127.0.0.1', resolve));
const fileServer = await serveHostFiles((p) => tars[p] ?? null);

const runRows = [['section', 'workload', 'config', 'phase', 'iter', 'wall_ms', 'compile_ms', 'run_ms', 'wasm_mem_bytes', 'exit_code']];
const sumRows = [['section', 'workload', 'config', 'cold_ms', 'median_ms', 'min_ms', 'max_ms', 'median_compile_ms', 'median_run_ms', 'wasm_mem_bytes']];

function record(section, workload, config, cold, warm) {
  const ws = warm.map((x) => x.wallMs);
  const cs = warm.map((x) => x.compileMs).filter((v) => v !== '');
  const rs = warm.map((x) => x.runMs).filter((v) => v !== '');
  const ms = warm.map((x) => x.memBytes).filter((v) => v !== '');
  sumRows.push([
    section,
    workload,
    config,
    cold.wallMs.toFixed(2),
    median(ws).toFixed(2),
    Math.min(...ws).toFixed(2),
    Math.max(...ws).toFixed(2),
    cs.length ? median(cs).toFixed(2) : '',
    rs.length ? median(rs).toFixed(2) : '',
    ms.length ? median(ms) : (cold.memBytes ?? ''),
  ]);
  log(
    `CHROMIUM ${section} ${workload.padEnd(8)} ${config.padEnd(10)} cold=${cold.wallMs.toFixed(1)}ms med=${median(ws).toFixed(1)}ms [${Math.min(...ws).toFixed(1)}..${Math.max(...ws).toFixed(1)}] wasm_mem=${ms.length ? median(ms) : ''}`,
  );
}

const browser = await chromium.launch();
log(`Browser: chromium ${browser.version()}`);
try {
  const page = await browser.newPage();
  page.on('pageerror', (err) => log(`[pageerror] ${err}`));
  await page.goto(`http://127.0.0.1:${demoServer.address().port}/dev.html?node=1`);
  await page.waitForSelector('#status[data-state="ready"]', { timeout: 60000 });
  // Shut down the default demo box before booting clean measurement boxes.
  await page.evaluate(async () => {
    await window.h5box?.shutdown();
    delete window.h5box;
  });

  async function withFreshBox(tarList, fn) {
    const bootMs = await page.evaluate(async () => {
      const t0 = performance.now();
      window.mbox = await window.boot({ rootfs: new URL('rootfs.h5img', location.href).href, jsExecutables: true });
      return performance.now() - t0;
    });
    log(`  fresh box booted in ${bootMs.toFixed(1)} ms`);
    for (const [tarUrl, dest] of tarList) {
      const untarMs = await page.evaluate(
        async ({ origin, tarUrl, dest }) => {
          const box = window.mbox;
          const t0 = performance.now();
          const res = await fetch(origin + tarUrl);
          if (!res.ok) throw new Error(`fetch ${tarUrl}: ${res.status}`);
          const buf = new Uint8Array(await res.arrayBuffer());
          await box.writeFile('/tmp/stage.tar', buf);
          const r = await box.exec(['/bin/sh', '-c', `mkdir -p ${dest} && busybox tar -xf /tmp/stage.tar -C ${dest} && rm -f /tmp/stage.tar`], { timeoutMs: 300000 });
          if (r.exitCode !== 0) throw new Error(`untar ${tarUrl} failed: ${r.stderr}`);
          return performance.now() - t0;
        },
        { origin: fileServer.origin, tarUrl, dest },
      );
      log(`  staged ${tarUrl} -> ${dest} in ${untarMs.toFixed(0)} ms`);
    }
    try {
      const execBox = async (cmd, cwd = '/root', timeoutMs = 180000) => {
        const res = await page.evaluate(
          async ({ cmd, cwd, timeoutMs }) => {
            const box = window.mbox;
            const t0 = performance.now();
            const r = await box.exec(['/bin/sh', '-c', cmd], { cwd, timeoutMs });
            const wallMs = performance.now() - t0;
            return { wallMs, exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
          },
          { cmd, cwd, timeoutMs },
        );
        if (res.exitCode !== 0) {
          throw new Error(`Chromium box cmd failed (${cmd} cwd=${cwd}) exit=${res.exitCode}\nstdout=${res.stdout}\nstderr=${res.stderr}`);
        }
        const ws = parseWasiStats(res.stderr + '\n' + res.stdout);
        return { ...res, compileMs: ws.compileMs, runMs: ws.runMs, memBytes: ws.memBytes };
      };
      const writeBoxFile = (p, content) =>
        page.evaluate(async ({ p, content }) => window.mbox.writeFile(p, content), { p, content });
      await fn({ execBox, writeBoxFile, bootMs });
    } finally {
      await page.evaluate(async () => {
        await window.mbox?.shutdown();
        delete window.mbox;
      });
    }
  }

  // --- 1. A3 g: e (TS 6 stand-in) on T1 & T2 ---
  log('\n=== CHROMIUM A3 (g): e (TS 6 stand-in) on T1 & T2 ===');
  await withFreshBox(
    [
      ['/ts71.tar', '/opt/ts71'],
      ['/ts60.tar', '/root/.cache/h5box/standins/typescript@~6.0.3'],
      ['/t1.tar', '/work/t1'],
      ['/t2.tar', '/work/t2'],
    ],
    async ({ execBox, writeBoxFile }) => {
      // T1
      const t1Cmd = 'node /opt/ts71/bin/tsc -b';
      await execBox('rm -rf node_modules/.tmp', '/work/t1');
      const cold1 = await execBox(t1Cmd, '/work/t1');
      runRows.push(['A3-g', 'T1', 'e', 'cold', 0, cold1.wallMs.toFixed(2), '', '', '', cold1.exitCode]);
      const warm1 = [];
      for (let i = 1; i <= 5; i++) {
        await execBox('rm -rf node_modules/.tmp', '/work/t1');
        const r = await execBox(t1Cmd, '/work/t1');
        warm1.push(r);
        runRows.push(['A3-g', 'T1', 'e', 'warm', i, r.wallMs.toFixed(2), '', '', '', r.exitCode]);
      }
      record('A3-g', 'T1', 'e', cold1, warm1);

      // T2-cold, T2-noop, T2-incr
      const t2Cmd = 'node /opt/ts71/bin/tsc -b';
      const cleanT2 = async () => {
        await writeBoxFile('/work/t2/pkg-a/src/index.ts', 'export function greet(name: string): string {\n  return "hi " + name;\n}\n');
        await execBox('rm -rf pkg-a/dist pkg-b/dist pkg-a/tsconfig.tsbuildinfo pkg-b/tsconfig.tsbuildinfo', '/work/t2');
      };
      await cleanT2();
      const c2c = await execBox(t2Cmd, '/work/t2');
      runRows.push(['A3-g', 'T2-cold', 'e', 'cold', 0, c2c.wallMs.toFixed(2), '', '', '', c2c.exitCode]);
      const w2c = [];
      for (let i = 1; i <= 5; i++) {
        await cleanT2();
        const r = await execBox(t2Cmd, '/work/t2');
        w2c.push(r);
        runRows.push(['A3-g', 'T2-cold', 'e', 'warm', i, r.wallMs.toFixed(2), '', '', '', r.exitCode]);
      }
      record('A3-g', 'T2-cold', 'e', c2c, w2c);

      // T2-noop (artifacts already built from last T2-cold run)
      const c2n = await execBox(t2Cmd, '/work/t2');
      runRows.push(['A3-g', 'T2-noop', 'e', 'cold', 0, c2n.wallMs.toFixed(2), '', '', '', c2n.exitCode]);
      const w2n = [];
      for (let i = 1; i <= 5; i++) {
        const r = await execBox(t2Cmd, '/work/t2');
        w2n.push(r);
        runRows.push(['A3-g', 'T2-noop', 'e', 'warm', i, r.wallMs.toFixed(2), '', '', '', r.exitCode]);
      }
      record('A3-g', 'T2-noop', 'e', c2n, w2n);

      // T2-incr
      let rev = 10;
      const bump = async () => {
        rev++;
        await writeBoxFile('/work/t2/pkg-a/src/index.ts', `export const rev = ${rev};\nexport function greet(name: string): string {\n  return "hi " + name;\n}\n`);
        await execBox(`node -e "const fs=require('fs');const t=new Date(Date.now()+${rev * 3000});fs.utimesSync('pkg-a/src/index.ts',t,t);"`, '/work/t2');
      };
      await bump();
      const c2i = await execBox(t2Cmd, '/work/t2');
      runRows.push(['A3-g', 'T2-incr', 'e', 'cold', 0, c2i.wallMs.toFixed(2), '', '', '', c2i.exitCode]);
      const w2i = [];
      for (let i = 1; i <= 5; i++) {
        await bump();
        const r = await execBox(t2Cmd, '/work/t2');
        w2i.push(r);
        runRows.push(['A3-g', 'T2-incr', 'e', 'warm', i, r.wallMs.toFixed(2), '', '', '', r.exitCode]);
      }
      record('A3-g', 'T2-incr', 'e', c2i, w2i);
    },
  );

  // --- 2. A3 g: f (tsc.wasm) on T1 & T2 ---
  log('\n=== CHROMIUM A3 (g): f (tsc.wasm) on T1 & T2 ===');
  await withFreshBox(
    [
      ['/ts71-wasm.tar', '/opt/ts71-wasm'],
      ['/bins.tar', '/opt/bins'],
      ['/t1.tar', '/work/t1'],
      ['/t2.tar', '/work/t2'],
    ],
    async ({ execBox, writeBoxFile }) => {
      const fCmd = 'node --no-warnings /opt/bins/run-wasi.mjs --stats --preopen / /opt/ts71-wasm/lib/tsc.wasm -b';
      await execBox('rm -rf node_modules/.tmp', '/work/t1');
      const cold1 = await execBox(fCmd, '/work/t1');
      runRows.push(['A3-g', 'T1', 'f', 'cold', 0, cold1.wallMs.toFixed(2), cold1.compileMs, cold1.runMs, cold1.memBytes, cold1.exitCode]);
      const warm1 = [];
      for (let i = 1; i <= 5; i++) {
        await execBox('rm -rf node_modules/.tmp', '/work/t1');
        const r = await execBox(fCmd, '/work/t1');
        warm1.push(r);
        runRows.push(['A3-g', 'T1', 'f', 'warm', i, r.wallMs.toFixed(2), r.compileMs, r.runMs, r.memBytes, r.exitCode]);
      }
      record('A3-g', 'T1', 'f', cold1, warm1);

      const cleanT2 = async () => {
        await writeBoxFile('/work/t2/pkg-a/src/index.ts', 'export function greet(name: string): string {\n  return "hi " + name;\n}\n');
        await execBox('rm -rf pkg-a/dist pkg-b/dist pkg-a/tsconfig.tsbuildinfo pkg-b/tsconfig.tsbuildinfo', '/work/t2');
      };
      await cleanT2();
      const c2c = await execBox(fCmd, '/work/t2');
      runRows.push(['A3-g', 'T2-cold', 'f', 'cold', 0, c2c.wallMs.toFixed(2), c2c.compileMs, c2c.runMs, c2c.memBytes, c2c.exitCode]);
      const w2c = [];
      for (let i = 1; i <= 5; i++) {
        await cleanT2();
        const r = await execBox(fCmd, '/work/t2');
        w2c.push(r);
        runRows.push(['A3-g', 'T2-cold', 'f', 'warm', i, r.wallMs.toFixed(2), r.compileMs, r.runMs, r.memBytes, r.exitCode]);
      }
      record('A3-g', 'T2-cold', 'f', c2c, w2c);

      const c2n = await execBox(fCmd, '/work/t2');
      runRows.push(['A3-g', 'T2-noop', 'f', 'cold', 0, c2n.wallMs.toFixed(2), c2n.compileMs, c2n.runMs, c2n.memBytes, c2n.exitCode]);
      const w2n = [];
      for (let i = 1; i <= 5; i++) {
        const r = await execBox(fCmd, '/work/t2');
        w2n.push(r);
        runRows.push(['A3-g', 'T2-noop', 'f', 'warm', i, r.wallMs.toFixed(2), r.compileMs, r.runMs, r.memBytes, r.exitCode]);
      }
      record('A3-g', 'T2-noop', 'f', c2n, w2n);

      let rev = 20;
      const bump = async () => {
        rev++;
        await writeBoxFile('/work/t2/pkg-a/src/index.ts', `export const rev = ${rev};\nexport function greet(name: string): string {\n  return "hi " + name;\n}\n`);
        await execBox(`node -e "const fs=require('fs');const t=new Date(Date.now()+${rev * 3000});fs.utimesSync('pkg-a/src/index.ts',t,t);"`, '/work/t2');
      };
      await bump();
      const c2i = await execBox(fCmd, '/work/t2');
      runRows.push(['A3-g', 'T2-incr', 'f', 'cold', 0, c2i.wallMs.toFixed(2), c2i.compileMs, c2i.runMs, c2i.memBytes, c2i.exitCode]);
      const w2i = [];
      for (let i = 1; i <= 5; i++) {
        await bump();
        const r = await execBox(fCmd, '/work/t2');
        w2i.push(r);
        runRows.push(['A3-g', 'T2-incr', 'f', 'warm', i, r.wallMs.toFixed(2), r.compileMs, r.runMs, r.memBytes, r.exitCode]);
      }
      record('A3-g', 'T2-incr', 'f', c2i, w2i);
    },
  );

  // --- 3. B3 Chromium: sha, chan, walk ---
  log('\n=== CHROMIUM B3: sha, chan, walk ===');
  await withFreshBox(
    [
      ['/bins.tar', '/opt/bins'],
      ['/walktree.tar', '/work/walktree'],
    ],
    async ({ execBox }) => {
      for (const prog of ['sha', 'chan', 'walk']) {
        const extra = prog === 'walk' ? ['-dir', '/work/walktree', ...(scales.args.walk ?? [])] : (scales.args[prog] ?? []);
        const cmd = `node --no-warnings /opt/bins/run-wasi.mjs --stats --preopen / /opt/bins/${prog}.wasm ${extra.join(' ')}`;
        const cold = await execBox(cmd, '/root', 300000);
        log(`  [${prog}] sample out: ${cold.stdout.trim()}`);
        runRows.push(['B3-chr', prog, 'chromium', 'cold', 0, cold.wallMs.toFixed(2), cold.compileMs, cold.runMs, cold.memBytes, cold.exitCode]);
        const warm = [];
        for (let i = 1; i <= 5; i++) {
          const r = await execBox(cmd, '/root', 300000);
          warm.push(r);
          runRows.push(['B3-chr', prog, 'chromium', 'warm', i, r.wallMs.toFixed(2), r.compileMs, r.runMs, r.memBytes, r.exitCode]);
        }
        record('B3-chr', prog, 'chromium', cold, warm);
      }
    },
  );
} finally {
  await browser.close();
  await fileServer.close();
  demoServer.close();
  fs.rmSync(tarDir, { recursive: true, force: true });
}

fs.writeFileSync(path.join(outDir, 'chromium-runs.tsv'), runRows.map((r) => r.join('\t')).join('\n') + '\n');
fs.writeFileSync(path.join(outDir, 'chromium-summary.tsv'), sumRows.map((r) => r.join('\t')).join('\n') + '\n');
fs.writeFileSync(path.join(logsDir, 'chromium.log'), logLines.join('\n') + '\n');
log('CHROMIUM_DONE');
