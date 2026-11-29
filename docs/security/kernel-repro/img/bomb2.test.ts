// Default chunkSize (256 KiB): a stored chunk is at most 256 KiB, but inflate() runs to the end of the deflate
// stream before decode() compares the output with the chunk's raw size. 3 chunks of one file, read in one run.
import { ROOT } from '../lib.ts';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';
import { bootH5Box, installFile, mountImage } from '../../../../src/node/index.ts';
import { buildImage, sha, DIR, REG } from './craft.ts';
const MiB = 1 << 20, K256 = 262144;
test('three 256 KiB chunks that each inflate to ~200 MiB', async () => {
  // A deflate stream of 200 MiB of zeros is ~200 KiB: under the 256 KiB a chunk may store.
  const stored = new Uint8Array(deflateRawSync(new Uint8Array(200 * MiB), { level: 9 }));
  console.log(`stored chunk: ${stored.length} bytes`);
  const chunks = [[stored.length, sha(stored)], [stored.length, sha(stored)], [stored.length, sha(stored)]];
  const data = new Uint8Array(stored.length * 3);
  data.set(stored, 0); data.set(stored, stored.length); data.set(stored, 2 * stored.length);
  const index = { id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', chunkSize: K256, size: 3 * K256, chunks,
    root: { n: '', m: DIR, t: 0, c: [{ n: 'f', m: REG, t: 0, s: 3 * K256, o: 0 }] } };
  const { bytes, sha256 } = buildImage(JSON.stringify(index), data);
  const { box, kernel } = bootH5Box({ limits: { fsBytes: 8 * MiB } });
  installFile(kernel, ROOT + '/userland/bin/toolbox.wasm', '/bin/toolbox');
  for (const n of JSON.parse(readFileSync(ROOT + '/userland/applets.json', 'utf8')) as string[]) kernel.symlink('toolbox', `/bin/${n}`);
  try {
    await mountImage(kernel, bytes, { sha256 });
    const base = process.memoryUsage().rss; let peak = base;
    const t = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 2);
    const started = performance.now();
    const r = await box.exec('cat /f | wc -c', { timeoutMs: 60000 });
    clearInterval(t);
    console.log(`cat /f: ${r.stdout.trim()} ${r.stderr.trim()}; peak RSS +${Math.round((peak - base) / MiB)} MiB in ${Math.round(performance.now() - started)} ms`);
  } finally { await box.shutdown(); }
});
