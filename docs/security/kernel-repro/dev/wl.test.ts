// Runs wlkept.wasm against the display (headless, as box.display.enable() makes it under Node) and reports the
// kernel's memory (the compositor runs on the kernel's thread, this one). WL env: "kept 1024 1024 64", "region 200000".
import { workdir } from '../lib.ts';
import { test } from 'node:test';
import v8 from 'node:v8';
import vm from 'node:vm';
import { bootH5Box, installFile } from '../../../../src/node/index.ts';
const HERE = await workdir(import.meta.dirname);

v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc') as () => void;
const mib = (n: number): string => `${(n / 2 ** 20).toFixed(0)} MiB`;
const mem = (): string => {
  const m = process.memoryUsage();
  return `heapUsed ${mib(m.heapUsed)}, arrayBuffers ${mib(m.arrayBuffers)}, rss ${mib(m.rss)}`;
};

test('wayland client vs compositor memory', { timeout: 300_000 }, async () => {
  const { box, kernel } = bootH5Box({ limits: { memoryBytes: 256 << 20, fsBytes: 64 << 20 } });
  try {
    installFile(kernel, HERE + '/wlkept.wasm', '/bin/wlkept');
    const info = await box.display.enable();
    gc();
    console.log(`before: ${mem()}`);
    const args = (process.env.WL ?? 'kept 1024 1024 64').split(' ');
    let out = '';
    const proc = box.run('/bin/wlkept', args, {
      env: { ...(info as { env: Record<string, string> }).env },
      onStdout: (d) => (out += new TextDecoder().decode(d)),
      onStderr: (d) => (out += new TextDecoder().decode(d)),
    });
    await proc.started;
    let worst = 0;
    let last = performance.now();
    const tick = setInterval(() => {
      const now = performance.now();
      worst = Math.max(worst, now - last - 20);
      last = now;
    }, 20);
    const end = performance.now() + 280_000;
    const lines = args[0] === 'kept' ? 2 : 2;
    while ((out.match(/\n/g)?.length ?? 0) < lines && !/failed/.test(out) && performance.now() < end) await new Promise((r) => setTimeout(r, 20));
    clearInterval(tick);
    await new Promise((r) => setTimeout(r, 200));
    gc();
    console.log(`after: ${mem()}`);
    console.log(`usage: ${JSON.stringify((await box.usage()).box)}`);
    console.log(`program said: ${out.trim()}`);
    console.log(`longest the kernel thread was busy (20 ms timer late by): ${worst.toFixed(0)} ms`);
    proc.kill(9);
  } finally {
    await box.shutdown();
  }
});
