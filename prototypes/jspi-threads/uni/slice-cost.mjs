// What counting at loop heads costs against the check programs have now (the
// signal word), in programs that compute: the same runs on the same-thread
// kernel with the programs as they are (the word is never set there, so the
// check costs what it costs and nothing interrupts) and rewritten by fuel.mjs
// (which adds a poll of the clock every 65536 turns, and a yield every 4 ms).
//
//   node prototypes/jspi-threads/uni/slice-cost.mjs [--reps N]      (Node.js 24 or later)

import { cpuProgram } from './cpu-wat.mjs';
import { fuelize } from './fuel.mjs';
import { bootUni } from './node.mjs';

const args = process.argv.slice(2);
const REPS = args.includes('--reps') ? Number(args[args.indexOf('--reps') + 1]) : 7;

// 16 MiB of text: lines of 40 to 79 characters.
const big = (() => {
  const out = new Uint8Array(16 << 20);
  let x = 12345;
  let col = 0;
  let width = 60;
  for (let i = 0; i < out.length; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    if (col === width) {
      out[i] = 10;
      col = 0;
      width = 40 + ((x >>> 16) % 40);
    } else {
      out[i] = 97 + ((x >>> 16) % 26);
      col++;
    }
  }
  return out;
})();

const WORKLOADS = [
  ['cpu 1 (200 million turns of a bare loop)', ['cpu', '1']],
  ['wc on 16 MiB', ['wc', '/tmp/big']],
  ['grep -c on 16 MiB', ['grep', '-c', 'qzj', '/tmp/big']],
  ['sort of 2 MiB', ['sort', '/tmp/small']],
  ['seq 1 2000000 > /dev/null', ['sh', '-c', 'seq 1 2000000 > /dev/null']],
];

const boxes = {};
for (const mode of ['word', 'counted']) {
  const b = bootUni({ warnings: false, transform: mode === 'counted' ? (bytes) => fuelize(bytes) : undefined });
  const cpu = cpuProgram();
  b.kernel.writeFile('/bin/cpu', mode === 'counted' ? fuelize(cpu) : cpu, 0o755);
  b.kernel.writeFile('/tmp/big', big, 0o644);
  b.kernel.writeFile('/tmp/small', big.subarray(0, 2 << 20), 0o644);
  boxes[mode] = b;
}

const median = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1];
const out = {};
for (const [name, argv] of WORKLOADS) {
  const ms = { word: [], counted: [] };
  let same = null;
  // Warm both, then alternate.
  for (const mode of ['word', 'counted']) await boxes[mode].exec(argv, { timeoutMs: 120000 });
  for (let i = 0; i < REPS; i++) {
    const outputs = [];
    for (const mode of ['word', 'counted']) {
      const t = performance.now();
      const r = await boxes[mode].exec(argv, { timeoutMs: 120000 });
      ms[mode].push(performance.now() - t);
      if (r.code !== 0) throw new Error(`${name} (${mode}): ${JSON.stringify(r).slice(0, 300)}`);
      outputs.push(r.stdout);
    }
    same = same === false ? false : outputs[0] === outputs[1];
  }
  const w = median(ms.word);
  const c = median(ms.counted);
  out[name] = { wordMs: Number(w.toFixed(1)), countedMs: Number(c.toFixed(1)), change: `${c >= w ? '+' : ''}${(((c - w) / w) * 100).toFixed(1)}%`, sameOutput: same };
}
out.counted = { ...boxes.counted.kernel.uni.stats };
console.log(JSON.stringify(out, null, 2));
for (const b of Object.values(boxes)) b.stop();
process.exit(0);
