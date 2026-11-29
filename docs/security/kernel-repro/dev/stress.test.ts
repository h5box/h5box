// Runs one mode of stress.wasm in a box under Node (the kernel is on this thread) and reports the kernel's heap.
// MODE env: "pty 8192", "sem 100", "epoll 40", "hostcmd 64 4032", "hcbyte 2000".
import { workdir } from '../lib.ts';
import { test } from 'node:test';
import { boot } from '../../../../tests/integration/helpers.ts';
import { installFile } from '../../../../src/node/index.ts';
import v8 from 'node:v8';
import vm from 'node:vm';
const HERE = await workdir(import.meta.dirname);
v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc') as () => void;

const mode = (process.env.MODE ?? 'pty 1024').split(' ');
const mib = (n: number): string => `${(n / 2 ** 20).toFixed(0)} MiB`;
const mem = (): string => {
  const m = process.memoryUsage();
  return `heapUsed ${mib(m.heapUsed)}, arrayBuffers ${mib(m.arrayBuffers)}, rss ${mib(m.rss)}`;
};

test(`stress ${mode.join(' ')}`, { timeout: 300_000 }, async () => {
  // Box limits as an embedder that runs untrusted code would set them.
  const t = boot({ kernel: { limits: { memoryBytes: 256 << 20, fsBytes: 64 << 20 } } });
  try {
    installFile(t.kernel, HERE + '/stress.wasm', '/bin/stress');
    gc();
    console.log(`before: ${mem()}`);
    const s = await t.session(['/bin/stress', ...mode]);
    // Sample the kernel's memory and responsiveness while it runs.
    let worst = 0;
    let last = performance.now();
    const tick = setInterval(() => {
      const now = performance.now();
      worst = Math.max(worst, now - last - 50);
      last = now;
    }, 50);
    try {
      await s.waitFor(/(ms|failed|\d+\n)/, 240_000);
      await new Promise((r) => setTimeout(r, 300));
      gc();
      console.log(`after: ${mem()}`);
      console.log(`program said: ${s.output.trim()}`);
      console.log(`longest the kernel thread did not run a 50 ms timer: ${worst.toFixed(0)} ms late`);
      if (mode[0] === 'epoll') await s.waitFor(/wait 2 -> \d+ in \d+ ms/, 240_000).catch((e) => console.log(String(e).slice(0, 200)));
      if (mode[0] === 'epoll') console.log(`program said: ${s.output.trim()}\nlongest stall ${worst.toFixed(0)} ms`);
    } finally {
      clearInterval(tick);
    }
  } finally {
    t.stop();
  }
});
