// /dev/hostcmd partial records: kernel memory held per descriptor, and the cost of small writes (no command registered).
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

test('hostcmd partial records', { timeout: 300_000 }, async () => {
  const { box, kernel } = bootH5Box({ limits: { memoryBytes: 256 << 20, fsBytes: 64 << 20 } });
  try {
    installFile(kernel, HERE + '/stress.wasm', '/bin/stress');
    gc();
    console.log(`before: ${mem()}`);
    const args = (process.env.HC ?? 'hostcmd 4 1024').split(' ');
    let out = '';
    const proc = box.run('/bin/stress', args, { onStdout: (d) => (out += new TextDecoder().decode(d)), onStderr: (d) => (out += new TextDecoder().decode(d)) });
    await proc.started;
    let peak = 0;
    const sample = setInterval(() => (peak = Math.max(peak, process.memoryUsage().arrayBuffers + process.memoryUsage().heapUsed)), 20);
    const end = performance.now() + 280_000;
    while (!out.includes('\n') && performance.now() < end) await new Promise((r) => setTimeout(r, 20));
    clearInterval(sample);
    console.log(`at the end: ${mem()} (peak heap+arrayBuffers ${mib(peak)})`);
    console.log(`program said: ${out.trim()}`);
    proc.kill(9);
  } finally {
    await box.shutdown();
  }
});
