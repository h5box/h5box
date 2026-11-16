#!/usr/bin/env node
// Measures the experimental Node.js runtime in Chromium, on the demo page
// (scripts/serve.mjs): the size of the runtime, `node -e 0` (first run, which
// loads /usr/bin/node from the image, and later runs), require() of a
// 100-module tree, the heap of an idle node process and of a worker thread,
// a worker thread's start and a message's round trip between threads, and a
// CPU-bound script against native Node.js on this machine.
//
// Usage: node tools/nodejs/build.mjs && npm run build && node tests/e2e/nodejs-bench.mjs

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { createServer } from '../../scripts/serve.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const runtime = path.join(root, 'demo/apps/node.jsexe');
if (!fs.existsSync(runtime)) {
  console.error('needs demo/apps/node.jsexe: node tools/nodejs/build.mjs, then npm run build');
  process.exit(2);
}
const bytes = fs.readFileSync(runtime);
console.log(`runtime: ${(bytes.length / 1024).toFixed(0)} KiB, gzip ${(gzipSync(bytes, { level: 9 }).length / 1024).toFixed(0)} KiB`);

// A CPU-bound script: the same file natively and in the box.
const CPU = `let n = 0; for (let i = 2; i < 3e6; i++) { let p = true; for (let d = 2; d * d <= i; d++) if (i % d === 0) { p = false; break; } if (p) n++; }
const t0 = Date.now(); const o = {}; for (let i = 0; i < 3e5; i++) o['k' + (i % 1000)] = JSON.stringify({ i, s: 'x'.repeat(i % 50) }).length;
console.log(n, Object.keys(o).length);`;
// worker_threads: a worker's start, a message's round trip (events; Atomics.wait and receiveMessageOnPort).
const THREADS = `const { Worker, MessageChannel, receiveMessageOnPort, isMainThread, parentPort, workerData } = require('worker_threads');
const { once } = require('events');
if (!isMainThread) {
  if (workerData) workerData.port.on('message', (x) => { workerData.port.postMessage(x); Atomics.store(workerData.flag, 0, 1); Atomics.notify(workerData.flag, 0); });
  else parentPort.on('message', (m) => parentPort.postMessage(m));
} else (async () => {
  const starts = [];
  for (let i = 0; i < 5; i++) { const t = performance.now(); const w = new Worker(__filename); await once(w, 'online'); starts.push(performance.now() - t); await w.terminate(); }
  const echo = new Worker(__filename);
  await once(echo, 'online');
  let t = performance.now();
  for (let i = 0; i < 1000; i++) { echo.postMessage(i); await once(echo, 'message'); }
  const events = (performance.now() - t);
  const flag = new Int32Array(new SharedArrayBuffer(4));
  const { port1, port2 } = new MessageChannel();
  const sync = new Worker(__filename, { workerData: { port: port2, flag }, transferList: [port2] });
  await once(sync, 'online');
  await new Promise((r) => setTimeout(r, 50));
  t = performance.now();
  for (let i = 0; i < 1000; i++) { Atomics.store(flag, 0, 0); port1.postMessage(i); Atomics.wait(flag, 0, 0, 5000); receiveMessageOnPort(port1); }
  const blocking = (performance.now() - t);
  console.log(JSON.stringify({ starts: starts.sort((a, b) => a - b), events, blocking }));
  await Promise.all([echo.terminate(), sync.terminate()]);
})();`;
const cpuFile = path.join(root, 'node_modules/.cache/h5box-nodejs-bench.js');
fs.mkdirSync(path.dirname(cpuFile), { recursive: true });
fs.writeFileSync(cpuFile, CPU);
let t0 = performance.now();
execFileSync(process.execPath, [cpuFile]);
const nativeMs = performance.now() - t0;

const server = createServer(path.join(root, 'demo'));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/?node=1`);
  await page.waitForSelector('#status[data-state="ready"]', { timeout: 30000 });
  const results = await page.evaluate(async ([cpu, threadsScript]) => {
    const box = window.h5box;
    const run = async (args) => {
      let out = '';
      const t = performance.now();
      const code = await box.run('/usr/bin/node', args, { onStdout: (d) => (out += new TextDecoder().decode(d)), onStderr: (d) => (out += new TextDecoder().decode(d)) }).exited;
      return { ms: performance.now() - t, code: code.code, out };
    };
    const first = await run(['-e', '0']);
    const again = [];
    for (let i = 0; i < 5; i++) again.push((await run(['-e', '0'])).ms);
    // A tree of 100 modules: each one requires up to three below it.
    for (let i = 0; i < 100; i++) {
      const kids = [3 * i + 1, 3 * i + 2, 3 * i + 3].filter((k) => k < 100);
      await box.writeFile(`/tmp/tree/m${i}.js`, `${kids.map((k) => `require('./m${k}');`).join('\n')}\nmodule.exports = ${i};\n`);
    }
    await box.writeFile('/tmp/tree/main.js', "require('./m0'); console.log(Object.keys(require.cache).length);");
    const tree = [];
    for (let i = 0; i < 3; i++) tree.push(await run(['/tmp/tree/main.js']));
    await box.writeFile('/tmp/cpu.js', cpu);
    const cpuRun = await run(['/tmp/cpu.js']);
    await box.writeFile('/tmp/threads.js', threadsScript);
    const threads = JSON.parse((await run(['/tmp/threads.js'])).out);
    return { first, again, tree, cpuRun, threads };
  }, [CPU, THREADS]);
  const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  console.log(`node -e 0: first ${results.first.ms.toFixed(0)} ms (code ${results.first.code}), then median ${median(results.again).toFixed(0)} ms (${results.again.map((m) => m.toFixed(0)).join(', ')})`);
  const treeMs = median(results.tree.map((r) => r.ms));
  console.log(`require() of 100 modules: ${treeMs.toFixed(0)} ms in all, ${(treeMs - median(results.again)).toFixed(0)} ms more than node -e 0 (${results.tree[0].out.trim()} modules loaded)`);
  console.log(`CPU-bound script: ${results.cpuRun.ms.toFixed(0)} ms in the box (${results.cpuRun.out.trim()}), ${nativeMs.toFixed(0)} ms native: ${(results.cpuRun.ms / nativeMs).toFixed(2)}x`);
  const { starts, events, blocking } = results.threads;
  console.log(`worker_threads: a worker online in median ${starts[2].toFixed(0)} ms (${starts.map((m) => m.toFixed(0)).join(', ')}); ` +
    `round trip ${events.toFixed(0)} µs with events, ${blocking.toFixed(0)} µs with Atomics.wait + receiveMessageOnPort (1000 each, per message)`);

  // The heap of idle node processes and of the other workers, as Chromium's DevTools protocol reports it.
  await page.evaluate(async () => {
    const box = window.h5box;
    await box.writeFile('/tmp/idle.js', "setInterval(() => {}, 1000); console.log('idle');");
    // The last one also has two idle worker threads.
    await box.writeFile(
      '/tmp/idle-threads.js',
      "const { Worker } = require('worker_threads'); let n = 0;\n" +
        "for (let i = 0; i < 2; i++) new Worker('setInterval(() => {}, 1000); require(\"worker_threads\").parentPort.postMessage(1)', { eval: true }).once('message', () => ++n === 2 && console.log('idle'));",
    );
    window.idle = [];
    for (const script of ['/tmp/idle.js', '/tmp/idle.js', '/tmp/idle.js', '/tmp/idle-threads.js']) {
      let out = '';
      window.idle.push(box.run('/usr/bin/node', [script], { onStdout: (d) => (out += new TextDecoder().decode(d)) }));
      while (!out.includes('idle')) await new Promise((r) => setTimeout(r, 20));
    }
  });
  const cdp = await browser.newBrowserCDPSession();
  const { targetInfos } = await cdp.send('Target.getTargets');
  const heaps = [];
  let id = 0;
  const pending = new Map();
  cdp.on('Target.receivedMessageFromTarget', ({ message }) => {
    const m = JSON.parse(message);
    pending.get(m.id)?.(m.result);
  });
  for (const t of targetInfos.filter((t) => t.type === 'worker')) {
    const attached = await cdp.send('Target.attachToTarget', { targetId: t.targetId, flatten: false }).catch(() => null);
    if (!attached) continue;
    const { sessionId } = attached;
    const ask = (method) =>
      new Promise((resolve) => {
        const n = ++id;
        pending.set(n, resolve);
        // A worker can end meanwhile: its session is gone.
        cdp.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id: n, method }) }).catch(() => resolve(null));
        setTimeout(() => resolve(null), 5000);
      });
    await ask('HeapProfiler.collectGarbage');
    const usage = await ask('Runtime.getHeapUsage');
    if (usage) heaps.push(usage.usedSize);
  }
  await page.evaluate(async () => {
    for (const p of window.idle) await p.kill(9);
  });
  heaps.sort((a, b) => b - a);
  console.log(`worker heaps after GC (MiB, largest first; four idle node processes, two worker threads of the last, the kernel lead): ${heaps.map((b) => (b / 2 ** 20).toFixed(1)).join(', ')}`);
} finally {
  await browser.close();
  server.close();
}
