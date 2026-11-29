// E2: what a worker costs in Chromium, to set against a suspended stack
// (micro-bench.mjs): starting one, keeping one blocked as a process worker is,
// and switching between two through shared memory.
//
//   node prototypes/jspi-threads/worker-cost.mjs [--browser firefox|webkit] [--json <file>]

import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { microModule } from './micro-wat.mjs';
import { pssMb, serveIsolated, threadCount } from './serve.mjs';

/**
 * A worker blocked in Atomics.wait, as a process worker is while its thread is in a call, with nothing else in
 * it: no runtime, no instance (a page holds only some hundred WebAssembly memories, so not one each). The least
 * a worker costs; what a process worker costs with the runtime in it, uni/bench.mjs measures on the real thing.
 */
const BLOCKED_WORKER = `
onmessage = (e) => {
  postMessage('ready');
  Atomics.wait(new Int32Array(e.data.sab), 0, 0);
};`;

/** Two workers that hand a turn to each other N times over one word; `spin` iterations of looking before each sleep. */
const PING_WORKER = `
onmessage = (e) => {
  const { sab, me, turns, spin } = e.data;
  const w = new Int32Array(sab);
  const t0 = performance.now();
  for (let i = 0; i < turns; i++) {
    // Wait for my turn.
    for (;;) {
      let v = Atomics.load(w, 0);
      for (let s = 0; s < spin && v !== me; s++) v = Atomics.load(w, 0);
      if (v === me) break;
      Atomics.wait(w, 0, v);
    }
    Atomics.store(w, 0, 1 - me);
    Atomics.notify(w, 0);
  }
  postMessage(performance.now() - t0);
};`;

async function inPage(list) {
  const bytes = new Uint8Array(list);
  const R = {};
  const url = (src) => URL.createObjectURL(new Blob([src]));
  const blocked = url(window.BLOCKED_WORKER);
  const ping = url(window.PING_WORKER);
  const median = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1];
  const round = (v, d = 2) => Number(v.toFixed(d));
  const start = (sab) =>
    new Promise((resolve, reject) => {
      const t = performance.now();
      const w = new Worker(blocked);
      w.onerror = (e) => reject(new Error(e.message));
      w.onmessage = () => resolve({ w, ms: performance.now() - t });
      w.postMessage({ bytes, sab });
    });

  // One after another, then sixteen at once.
  const sab = new SharedArrayBuffer(4);
  const held = [];
  const one = [];
  for (let i = 0; i < 24; i++) {
    const s = await start(sab);
    held.push(s.w);
    one.push(s.ms);
  }
  R.startOneMs = { first: round(one[0]), median: round(median(one.slice(1))), max: round(Math.max(...one.slice(1))) };
  const t = performance.now();
  const many = await Promise.all(Array.from({ length: 16 }, () => start(sab)));
  R.startSixteenAtOnceMs = round(performance.now() - t);
  for (const w of [...held, ...many.map((m) => m.w)]) w.terminate();

  // A switch between two workers: sleeping every time, and looking for a while first (shared/channel.ts looks 4000 times).
  R.switchUs = {};
  for (const spin of [0, 4000]) {
    const turns = 20000;
    const word = new SharedArrayBuffer(4);
    const run = (me) =>
      new Promise((resolve) => {
        const w = new Worker(ping);
        w.onmessage = (e) => (w.terminate(), resolve(e.data));
        w.postMessage({ sab: word, me, turns, spin });
      });
    const samples = [];
    for (let i = 0; i < 3; i++) {
      new Int32Array(word)[0] = 0;
      const [a, b] = await Promise.all([run(0), run(1)]);
      samples.push((Math.max(a, b) / (2 * turns)) * 1e3);
    }
    R.switchUs[spin === 0 ? 'sleeping' : 'spinning'] = round(median(samples));
  }
  return R;
}

async function main() {
  const argv = process.argv.slice(2);
  const name = argv.includes('--browser') ? argv[argv.indexOf('--browser') + 1] : 'chromium';
  const chromium = createRequire(import.meta.url)('playwright')[name];
  const bytes = [...microModule()];
  const server = await serveIsolated();
  const out = {};
  const settle = () => new Promise((r) => setTimeout(r, 500));
  const open = async () => {
    const browser = await chromium.launch();
    const page = await browser.newPage();
    await page.goto(server.url);
    await page.addScriptTag({ content: `window.BLOCKED_WORKER = ${JSON.stringify(BLOCKED_WORKER)}; window.PING_WORKER = ${JSON.stringify(PING_WORKER)};` });
    return { browser, page };
  };
  try {
    {
      const { browser, page } = await open();
      out.browser = name;
      out.version = browser.version();
      out.timing = await page.evaluate(inPage, bytes);
      await browser.close();
    }
    // Memory and threads of N blocked workers, each count in a browser of its own, three times.
    out.memory = [];
    for (const n of [16, 64, 256]) {
      const mb = [];
      const threads = [];
      for (let i = 0; i < 3; i++) {
        const { browser, page } = await open();
        try {
          await settle();
          const pids = server.browserPids();
          const before = pssMb(pids);
          const threadsBefore = threadCount(pids);
          await page.evaluate(
            async ([b, count]) => {
              const sab = new SharedArrayBuffer(4);
              const url = URL.createObjectURL(new Blob([window.BLOCKED_WORKER]));
              window.held = await Promise.all(
                Array.from({ length: count }, () => new Promise((resolve, reject) => {
                  const w = new Worker(url);
                  w.onerror = (e) => reject(new Error(e.message));
                  w.onmessage = () => resolve(w);
                  w.postMessage({ bytes: new Uint8Array(b), sab });
                })),
              );
            },
            [bytes, n],
          );
          await settle();
          const now = server.browserPids();
          mb.push(pssMb(now) - before);
          threads.push(threadCount(now) - threadsBefore);
        } finally {
          await browser.close();
        }
      }
      mb.sort((a, b) => a - b);
      threads.sort((a, b) => a - b);
      out.memory.push({ workers: n, kbPerWorker: Math.round((mb[1] * 1024) / n), threadsPerWorker: Number((threads[1] / n).toFixed(2)) });
    }
  } finally {
    server.close();
  }
  const text = JSON.stringify(out, null, 2);
  const args = process.argv.slice(2);
  if (args.includes('--json')) writeFileSync(args[args.indexOf('--json') + 1], text + '\n');
  console.log(text);
}

await main();
