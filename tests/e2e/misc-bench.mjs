#!/usr/bin/env node
// Frame overhead, host-command cost, localdir git/npm comparison, and Git
// 1,000-file/50-commit benchmarks moved out of the browser regression gate
// (docs/testing.md).
//
// Usage: npm run build && [BROWSER=chromium|firefox|webkit] node tests/e2e/misc-bench.mjs [--only <regex>]
//
// Benchmarks:
//   frame      boot, exists(), terminal echo, and 50,000 lines with and without frame
//   hostcmd    50 host command calls & shell loop vs /bin/true (page & frame)
//   localdir   git on 300 files & npm ci (local node_modules vs on OPFS folder)
//   git        GIT_PERF_STEPS: 1,000 files, 50 commits

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../../scripts/serve.mjs';
import { GIT_PERF_STEPS } from '../integration/git-cases.ts';
import { serveHostFiles } from './host-files.mjs';

const playwright = createRequire(import.meta.url)('playwright');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const onlyIdx = process.argv.indexOf('--only');
const only = onlyIdx >= 0 ? new RegExp(process.argv[onlyIdx + 1], 'i') : null;
const browserName = process.env.BROWSER ?? 'chromium';

async function runAll() {
  const server = createServer(path.join(root, 'demo'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}/`;
  const frameOrigin = `http://localhost:${port}`;
  const frameUrl = `${frameOrigin}/dist/frame.html`;
  const browser = await playwright[browserName].launch();
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(url);
  await page.waitForFunction(() => !!window.h5box, null, { timeout: 60000 });

  const has = (p) => page.evaluate((p) => window.h5box.exists(p), p);
  const runBench = async (name, fn) => {
    if (only && !only.test(name)) return;
    console.log(`\n=== ${name} (${browserName}) ===`);
    await fn();
  };

  try {
    await runBench('frame', async () => {
      const m = await page.evaluate(async ([frameUrl, frameOrigin]) => {
        const at = (xs, q) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length * q)];
        const measure = async (options) => {
          const boots = [];
          let box;
          for (let i = 0; i < 4; i++) {
            await box?.shutdown();
            const t0 = performance.now();
            box = await window.boot(options);
            boots.push(performance.now() - t0);
          }
          const calls = [];
          for (let i = 0; i < 300; i++) {
            const t0 = performance.now();
            await box.exists('/');
            calls.push(performance.now() - t0);
          }
          let echoed = null;
          const term = await box.createCustomTerminal({ onOutput: () => echoed?.() });
          const echoes = [];
          for (let i = 0; i < 100; i++) {
            const t0 = performance.now();
            await new Promise((resolve) => { echoed = resolve; term.input('x'); });
            echoes.push(performance.now() - t0);
          }
          let bytes = 0;
          const sink = await box.createCustomTerminal({ onOutput: (d) => (bytes += d.byteLength) });
          const t0 = performance.now();
          await box.run('/bin/sh', ['-c', 'seq 1 50000'], { terminal: sink });
          const output = performance.now() - t0;
          await box.shutdown();
          return { firstBoot: boots[0], boot: at(boots.slice(1), 0.5), call: at(calls, 0.5), call90: at(calls, 0.9), echo: at(echoes, 0.5), echo90: at(echoes, 0.9), output, bytes };
        };
        return {
          page: await measure({ rootfs: new URL('rootfs.h5img', location.href).href }),
          frame: await measure({ rootfs: `${frameOrigin}/rootfs.h5img`, frame: frameUrl }),
        };
      }, [frameUrl, frameOrigin]);
      const ms = (x) => `${x.toFixed(2)} ms`;
      for (const [name, r] of Object.entries(m)) {
        console.log(`  ${name === 'page' ? 'in the page' : 'in a frame '}: boot ${ms(r.boot)} (first ${ms(r.firstBoot)}), call ${ms(r.call)} (p90 ${ms(r.call90)}), echo ${ms(r.echo)} (p90 ${ms(r.echo90)}), ${r.bytes} B in ${r.output.toFixed(0)} ms`);
      }
    });

    await runBench('hostcmd', async () => {
      const busybox = await has('/bin/busybox');
      for (const where of ['page', 'frame']) {
        const r = await page.evaluate(async ([frameUrl, busybox]) => {
          const N = 50;
          const commands = { t: () => 0 };
          const options = frameUrl ? { frame: frameUrl, rootfs: `${new URL(frameUrl).origin}/rootfs.h5img`, commands } : { rootfs: 'rootfs.h5img', commands };
          const box = await window.boot(options);
          try {
            const times = async (argv) => {
              const all = [];
              for (let i = 0; i < N; i++) {
                const s = performance.now();
                await box.exec(argv);
                all.push(performance.now() - s);
              }
              all.sort((a, b) => a - b);
              return { avg: all.reduce((a, b) => a + b, 0) / all.length, p95: all[Math.floor(all.length * 0.95)] };
            };
            const cost = { call: await times(['/usr/local/bin/t']), truecall: await times(['/bin/true']) };
            if (busybox) {
              const loop = async (cmd) => {
                const s = performance.now();
                await box.exec(`i=0; while [ $i -lt ${N} ]; do ${cmd}; i=$((i+1)); done`);
                return (performance.now() - s) / N;
              };
              cost.loop = { call: await loop('t'), truecall: await loop('/bin/true') };
            }
            return cost;
          } finally {
            await box.shutdown();
          }
        }, [where === 'frame' ? frameUrl : null, busybox]);
        const ms = (a) => `${a.avg.toFixed(1)} / p95 ${a.p95.toFixed(1)} ms`;
        console.log(`  ${where}: call ${ms(r.call)}, /bin/true ${ms(r.truecall)}${r.loop ? `; loop ${r.loop.call.toFixed(2)} vs ${r.loop.truecall.toFixed(2)} ms/call` : ''}`);
      }
    });

    await runBench('localdir', async () => {
      const sh = (script) =>
        page.evaluate(async (s) => {
          const t0 = performance.now();
          const r = await window.h5box.exec(['/bin/sh', '-c', `set -e\n${s}`]);
          if (r.exitCode !== 0) throw new Error(r.stdout + r.stderr);
          return { ms: Math.round(performance.now() - t0), out: r.stdout };
        }, script);
      if (await has('/usr/bin/git')) {
        await page.evaluate(async () => {
          const top = await navigator.storage.getDirectory();
          await top.removeEntry('bench-git', { recursive: true }).catch(() => {});
          const dir = await top.getDirectoryHandle('bench-git', { create: true });
          await window.h5box.mount('/mnt/git', { type: 'directory', handle: dir });
        });
        const make = 'mkdir -p src && i=0; while [ $i -lt 300 ]; do echo "line $i" > src/f$i.txt; i=$((i+1)); done';
        for (const [where, at] of [['directory', '/mnt/git'], ['memory', '/tmp/git']]) {
          const git = (s) => sh(`mkdir -p ${at} && cd ${at} && ${s}`);
          await git('git init -q && git config user.email t@h5box.test && git config user.name t');
          const m = await git(make);
          const a = await git('git add -A');
          const c = await git('git commit -qm all');
          await sh(`echo edit >> ${at}/src/f7.txt`);
          const s = await git('git status --short');
          const s2 = await git('git status --short');
          const r = await git('rm -rf src .git');
          console.log(`  git 300 files (${where}): make ${m.ms}, add ${a.ms}, commit ${c.ms}, status ${s.ms}, again ${s2.ms}, rm ${r.ms} ms`);
        }
        await page.evaluate(async () => {
          await window.h5box.unmount('/mnt/git');
          await (await navigator.storage.getDirectory()).removeEntry('bench-git', { recursive: true });
        });
      }
      const npmCache = path.join(root, 'node_modules/.cache/h5box-localdir-npm');
      const fixture = path.join(root, 'tests/fixtures/vite-react-ts');
      if ((await has('/usr/bin/node')) && fs.existsSync(path.join(npmCache, '_cacache'))) {
        const work = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-localdir-bench-'));
        const served = new Map();
        const files = await serveHostFiles((p) => served.get(p) ?? null);
        try {
          const tar = path.join(work, 'npm-cache.tar');
          execFileSync('tar', ['-cf', tar, '-C', npmCache, '_cacache']);
          served.set('/npm-cache.tar', tar);
          for (const f of ['package.json', 'package-lock.json']) served.set(`/${f}`, path.join(fixture, f));
          const contents = await page.evaluate(async (origin) => {
            await window.h5box.writeFile('/tmp/npm-cache.tar', new Uint8Array(await (await fetch(`${origin}/npm-cache.tar`)).arrayBuffer()));
            const out = {};
            for (const f of ['package.json', 'package-lock.json']) out[f] = await (await fetch(`${origin}/${f}`)).text();
            return out;
          }, files.origin);
          await sh('mkdir -p /root/.npm && tar -xf /tmp/npm-cache.tar -C /root/.npm && rm /tmp/npm-cache.tar');
          for (const local of [true, false]) {
            await page.evaluate(async ([contents, local]) => {
              const top = await navigator.storage.getDirectory();
              await top.removeEntry('bench-app', { recursive: true }).catch(() => {});
              const dir = await top.getDirectoryHandle('bench-app', { create: true });
              for (const [f, text] of Object.entries(contents)) {
                const w = await (await dir.getFileHandle(f, { create: true })).createWritable();
                await w.write(text);
                await w.close();
              }
              await window.h5box.mount('/mnt/app', { type: 'directory', handle: dir, local: local ? ['**/node_modules'] : [] });
            }, [contents, local]);
            const r = await sh('cd /mnt/app && npm ci --offline --ignore-scripts --no-audit --no-fund --loglevel=error >/dev/null && find node_modules -type f | wc -l');
            const g = await sh('cd /mnt/app && grep -rl "export" node_modules/vite/dist | wc -l');
            console.log(`  npm ci (node_modules ${local ? 'in box' : 'on folder'}): ${r.ms} ms (${r.out.trim()} files), grep ${g.ms} ms`);
            await page.evaluate(() => window.h5box.unmount('/mnt/app'));
          }
          await page.evaluate(async () => (await navigator.storage.getDirectory()).removeEntry('bench-app', { recursive: true }));
        } finally {
          await files.close();
          fs.rmSync(work, { recursive: true, force: true });
        }
      }
    });

    await runBench('git', async () => {
      if (!(await has('/usr/bin/git')) || !(await has('/bin/busybox'))) return console.log('  skipped: needs git & busybox');
      const env = 'export GIT_AUTHOR_NAME=T GIT_AUTHOR_EMAIL=t@h5box GIT_COMMITTER_NAME=T GIT_COMMITTER_EMAIL=t@h5box GIT_AUTHOR_DATE="1700000000 +0000" GIT_COMMITTER_DATE="1700000000 +0000"\n';
      const times = [];
      for (const [name, script] of GIT_PERF_STEPS) {
        const t0 = performance.now();
        const r = await page.evaluate(async (s) => window.h5box.exec(['/bin/sh', '-c', s]), env + script);
        if (r.exitCode !== 0) throw new Error(`${name}: ${r.stdout + r.stderr}`);
        times.push(`${name} ${Math.round(performance.now() - t0)} ms`);
      }
      console.log(`  git (${browserName}): ${times.join(', ')}`);
    });
  } finally {
    await context.close();
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

if (import.meta.main) await runAll();
