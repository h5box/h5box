// worker_threads of the experimental Node.js runtime in the browser: threads
// of one box process in workers of their own, a synchronous call through
// shared memory (Atomics.wait and receiveMessageOnPort), a pool doing CPU
// work, and a worker terminated while it spins. Boots a box of its own with
// jsExecutables, as 50-nodejs does. Skipped without /usr/bin/node.
export default async function ({ page, step, assert, has, requested }) {
  if (!(await has('/usr/bin/node'))) return;
  const seen = requested.length;
  const script = `
const { Worker, MessageChannel, receiveMessageOnPort, isMainThread, parentPort, workerData } = require('worker_threads');
const { once } = require('events');
if (!isMainThread) {
  if (workerData === 'echo') parentPort.on('message', (m) => parentPort.postMessage(m));
  else if (workerData === 'spin') { parentPort.postMessage('spinning'); for (;;); }
  else {
    const { port, flag } = workerData;
    port.on('message', (x) => { port.postMessage(x * x); Atomics.store(flag, 0, 1); Atomics.notify(flag, 0); });
  }
} else (async () => {
  // A thread that never answers fails the step at once, saying where.
  let stage = 'the first worker coming online';
  setTimeout(() => (console.log(\`timed out waiting for \${stage}\`), process.exit(2)), 60000).unref();
  const t0 = performance.now();
  const echo = new Worker(__filename, { workerData: 'echo' });
  await once(echo, 'online');
  const online = performance.now() - t0;
  const n = 500;
  let t = performance.now();
  for (let i = 0; i < n; i++) { echo.postMessage(i); await once(echo, 'message'); }
  const roundTrip = ((performance.now() - t) / n) * 1000;
  await echo.terminate();
  stage = 'the synchronous calls';

  const flag = new Int32Array(new SharedArrayBuffer(4));
  const { port1, port2 } = new MessageChannel();
  const sync = new Worker(__filename, { workerData: { port: port2, flag }, transferList: [port2] });
  // Until the flag is set: a wait can end early, woken by the notify of the call before when the worker was held up
  // between its store and its notify, and this thread saw the flag without waiting.
  const call = (x) => {
    Atomics.store(flag, 0, 0);
    port1.postMessage(x);
    while (Atomics.load(flag, 0) === 0) if (Atomics.wait(flag, 0, 0, 10000) === 'timed-out') throw new Error('no answer');
    return receiveMessageOnPort(port1).message;
  };
  await new Promise((r) => setTimeout(r, 10));
  t = performance.now();
  const squares = [3, 4, 5].map(call);
  for (let i = 0; i < n; i++) call(i);
  const syncTrip = ((performance.now() - t) / (n + 3)) * 1000;
  await sync.terminate();
  stage = 'the pool';

  const pool = Array.from({ length: 4 }, () => new Worker(\`
    require('worker_threads').parentPort.on('message', ({ from, to }) => {
      let count = 0;
      for (let k = Math.max(from, 2); k < to; k++) { let p = true; for (let d = 2; d * d <= k; d++) if (k % d === 0) { p = false; break; } if (p) count++; }
      require('worker_threads').parentPort.postMessage(count);
    });\`, { eval: true }));
  const counts = await Promise.all(pool.map((w, i) => { w.postMessage({ from: i * 50000, to: (i + 1) * 50000 }); return once(w, 'message'); }));
  await Promise.all(pool.map((w) => w.terminate()));
  stage = 'terminating a spinning worker';

  const spin = new Worker(__filename, { workerData: 'spin' });
  await once(spin, 'message');
  const code = await spin.terminate();
  console.log(JSON.stringify({ squares, primes: counts.reduce((a, [c]) => a + c, 0), code, online, roundTrip, syncTrip }));
})();
`;
  try {
    await step('Node.js: worker_threads (sync calls through shared memory, a pool, terminate)', async () => {
      const r = await page.evaluate(async (script) => {
        window.workerbox = await window.boot({ rootfs: new URL('rootfs.h5img', location.href).href, jsExecutables: true });
        await window.workerbox.writeFile('/tmp/workers.js', script);
        let out = '';
        const code = await window.workerbox.run('/usr/bin/node', ['/tmp/workers.js'], {
          onStdout: (d) => (out += new TextDecoder().decode(d)),
          onStderr: (d) => (out += new TextDecoder().decode(d)),
        });
        return { code, out };
      }, script);
      assert.equal(r.code, 0, r.out);
      const m = JSON.parse(r.out);
      assert.deepEqual([m.squares, m.primes, m.code], [[9, 16, 25], 17984, 1]);
      console.log(
        `  worker online in ${m.online.toFixed(0)} ms; round trip ${m.roundTrip.toFixed(0)} µs (events), ${m.syncTrip.toFixed(0)} µs (Atomics.wait + receiveMessageOnPort)`,
      );
    });
  } finally {
    await page.evaluate(async () => {
      await window.workerbox?.shutdown();
      delete window.workerbox;
    });
    // The runner checks one worker-script download per page load: this box's is not one of those.
    for (let i = requested.length - 1; i >= seen; i--) {
      if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
    }
  }
}
