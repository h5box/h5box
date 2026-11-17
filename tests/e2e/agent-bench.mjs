#!/usr/bin/env node
// What the agent tools' glob and grep cost when they walk a tree from the
// embedding page (src/agent/walk.ts), in Chromium, for a box on the page and a
// box in a frame (boot({ frame })): a tree of about 5,000 files and one of
// about 50,000 (100 files a directory, about 1 KB each). For each, the total
// time and the longest the page's main thread went without getting to run a
// task (a MessageChannel ticker, and the longest "longtask" Chromium
// reports), and the longest a call the kernel serves (box.processes(), every
// 20 ms) took meanwhile: how long processes' system calls may wait behind the
// search. For comparison, BusyBox's find and grep -r run as programs in the
// box over the same tree (their work is in a process worker; the page only
// receives the output), and ripgrep (rg --files, rg -n) when the image has it.
//
// Usage: npm run build && node tests/e2e/agent-bench.mjs [files...]   (default 5000 50000)

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../../scripts/serve.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const sizes = process.argv.slice(2).map(Number).filter(Boolean);
if (sizes.length === 0) sizes.push(5000, 50000);

const server = createServer(path.join(root, 'demo'));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const url = `http://127.0.0.1:${port}/`;
const frameUrl = `http://localhost:${port}/dist/frame.html`;

const browser = await chromium.launch();
const page = await browser.newPage();
page.on('console', (m) => m.type() === 'error' && console.log(`  [console] ${m.text()}`));
await page.goto(url);
await page.waitForFunction(() => window.h5box && window.boot, null, { timeout: 120000 });

const rows = [];
for (const mode of ['page', 'frame']) {
  for (const files of sizes) {
    const r = await page.evaluate(
      async ({ files, frame }) => {
        const agent = await import(new URL('dist/agent.js', location.href).href);
        // A box in a frame reads its image from the frame's origin.
        const box = await window.boot(frame ? { rootfs: new URL('../rootfs.h5img', frame).href, frame } : { rootfs: new URL('rootfs.h5img', location.href).href });
        try {
          // The tree: /bench/dNN/sMM/fKKK.{ts,txt}, 100 files a directory, "needle" in one file in a hundred.
          const words = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau'.split(' ');
          const text = (i) => {
            let s = '';
            for (let k = 0; s.length < 1000; k++) s += words[(i * 7 + k * 13) % words.length] + (k % 12 === 11 ? '\n' : ' ');
            return i % 100 === 42 ? `${s}\nthe needle is here\n` : `${s}\n`;
          };
          const paths = [];
          for (let i = 0; i < files; i++) {
            const dir = Math.floor(i / 100);
            paths.push(`/bench/d${Math.floor(dir / 10)}/s${dir % 10}/f${i}.${i % 4 === 0 ? 'ts' : 'txt'}`);
          }
          let t0 = performance.now();
          for (let i = 0; i < paths.length; i += 500) {
            await Promise.all(paths.slice(i, i + 500).map((p, k) => box.writeFile(p, text(i + k))));
          }
          const populateMs = performance.now() - t0;

          // The longest the main thread went without running a task, while `fn` ran.
          const measure = async (fn) => {
            const ch = new MessageChannel();
            let last = performance.now();
            let worst = 0;
            let on = true;
            ch.port1.onmessage = () => {
              const now = performance.now();
              worst = Math.max(worst, now - last);
              last = now;
              if (on) ch.port2.postMessage(0);
            };
            let kernelMs = 0;
            let probing = true;
            const probe = (async () => {
              while (probing) {
                const t = performance.now();
                await box.processes();
                kernelMs = Math.max(kernelMs, performance.now() - t);
                await new Promise((r) => setTimeout(r, 20));
              }
            })();
            let longtask = 0;
            const obs = new PerformanceObserver((list) => {
              for (const e of list.getEntries()) longtask = Math.max(longtask, e.duration);
            });
            obs.observe({ type: 'longtask' });
            ch.port2.postMessage(0);
            const t = performance.now();
            const result = await fn();
            const ms = performance.now() - t;
            on = false;
            probing = false;
            await probe;
            await new Promise((r) => setTimeout(r, 50));
            obs.disconnect();
            ch.port1.close();
            return { ms: Math.round(ms), stallMs: Math.round(worst), longtaskMs: Math.round(longtask), kernelMs: Math.round(kernelMs), result };
          };
          const fs = new agent.Files(box, { cwd: '/' });
          const glob = await measure(async () => (await fs.glob('**/*.ts', { path: '/bench', limit: 1e6 })).paths.length);
          const grep = await measure(async () => (await fs.grep('needle', { path: '/bench', maxMatches: 1e6 })).matches.length);
          const count = async (cmd) => Number((await box.exec(cmd)).stdout.trim());
          const find = await measure(() => count("find /bench -name '*.ts' | wc -l"));
          const bbgrep = await measure(() => count('grep -rn needle /bench | wc -l'));
          const idle = await measure(() => new Promise((r) => setTimeout(() => r(0), 500)));
          const rg = (await box.exists('/usr/bin/rg'))
            ? { files: await measure(() => count("rg --files -g '*.ts' /bench | wc -l")), grep: await measure(() => count('rg -n needle /bench | wc -l')) }
            : null;
          return { populateMs: Math.round(populateMs), glob, grep, find, bbgrep, idle, rg };
        } finally {
          await box.shutdown();
        }
      },
      { files, frame: mode === 'frame' ? frameUrl : null },
    );
    const show = (m) => `${m.ms} ms (main thread stall ${m.stallMs} ms, longtask ${m.longtaskMs} ms, kernel call ${m.kernelMs} ms) → ${m.result}`;
    console.log(`${mode} ${files} files (written in ${r.populateMs} ms)`);
    console.log(`  glob   ${show(r.glob)}`);
    console.log(`  grep   ${show(r.grep)}`);
    console.log(`  find   ${show(r.find)}   [BusyBox in the box]`);
    console.log(`  grep-r ${show(r.bbgrep)}   [BusyBox in the box]`);
    if (r.rg) console.log(`  rg --files ${show(r.rg.files)}\n  rg -n  ${show(r.rg.grep)}   [ripgrep in the box]`);
    console.log(`  idle   ${show(r.idle)}`);
    rows.push({ mode, files, ...r });
  }
}
await browser.close();
server.close();
console.log(JSON.stringify(rows));
