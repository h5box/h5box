// Sizes in a crafted image or layer are not bounded: the index is inflated whole before anything checks its
// size, and chunkSize may be anything, so one chunk can inflate to hundreds of MiB to read a 1-byte file.
import { ROOT, workdir } from '../lib.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bootH5Box, hostDirVolumeStore, installFile, mountImage } from '../../../../src/node/index.ts';
import { buildImage, chunk, DIR, REG } from './craft.ts';

const MiB = 1 << 20;
const SCRATCH = await workdir(import.meta.dirname);

/** Runs `fn`, sampling the process's RSS meanwhile: the peak above what it was before, in MiB, and the time taken. */
async function measure<T>(fn: () => Promise<T>): Promise<{ value: T | Error; peakMiB: number; ms: number }> {
  (globalThis as { gc?: () => void }).gc?.();
  const base = process.memoryUsage().rss;
  let peak = base;
  const timer = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 2);
  const started = performance.now();
  let value: T | Error;
  try {
    value = await fn();
  } catch (err) {
    value = err as Error;
  }
  clearInterval(timer);
  peak = Math.max(peak, process.memoryUsage().rss);
  return { value, peakMiB: Math.round((peak - base) / MiB), ms: Math.round(performance.now() - started) };
}

test('a volume layer whose index inflates to 256 MiB of JSON whitespace', async () => {
  const id = '0123456789abcdef0123456789abcdef';
  const index = { id, chunkSize: 262144, size: 0, chunks: [], root: { n: '', m: DIR, t: 0, c: [{ n: 'f', m: REG, t: 0, s: 0, o: 0 }] }, lower: [], lowerSha256: [] };
  const { bytes, sha256, indexStored } = buildImage(JSON.stringify(index), new Uint8Array(0), 256 * MiB);
  const dir = mkdtempSync(join(SCRATCH, 'store-'));
  try {
    writeFileSync(join(dir, `layer-${id}`), bytes);
    writeFileSync(join(dir, 'manifest'), JSON.stringify({ version: 2, gen: 1, writer: 'w', layers: [{ name: `layer-${id}`, id, sha256, stored: bytes.length, size: 0 }] }));
    console.log(`layer file: ${bytes.length} bytes (stored index ${indexStored} bytes)`);
    const { box } = bootH5Box();
    try {
      const r = await measure(() => box.mount('/vol', { type: 'volume', store: hostDirVolumeStore(dir), key: 'bomb' }));
      console.log(`volume mount: ${r.value instanceof Error ? r.value.message : JSON.stringify(r.value)}; peak RSS +${r.peakMiB} MiB in ${r.ms} ms`);
    } finally {
      await box.shutdown();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an image of one 256 MiB chunk (chunkSize 256 MiB): reading a 1-byte file inflates all of it, every time', async () => {
  const raw = new Uint8Array(256 * MiB);
  raw[0] = 0x61;
  const c = chunk(raw);
  const index = {
    id: 'fedcba9876543210fedcba9876543210',
    chunkSize: 256 * MiB,
    size: raw.length,
    chunks: [c.entry],
    root: { n: '', m: DIR, t: 0, c: [{ n: 'bomb', m: DIR, t: 0, c: [{ n: 'a', m: REG, t: 0, s: 1, o: 0 }, { n: 'b', m: REG, t: 0, s: 1, o: 1 }, { n: 'z', m: REG, t: 0, s: raw.length - 2, o: 2 }] }] },
  };
  const { bytes, sha256 } = buildImage(JSON.stringify(index), c.stored);
  console.log(`image file: ${bytes.length} bytes, sha256 ${sha256}`);
  const { box, kernel } = bootH5Box({ limits: { fsBytes: 8 * MiB, memoryBytes: 256 * MiB } });
  installFile(kernel, ROOT + '/userland/bin/toolbox.wasm', '/bin/toolbox');
  for (const n of JSON.parse(readFileSync(ROOT + '/userland/applets.json', 'utf8')) as string[]) kernel.symlink('toolbox', `/bin/${n}`);
  try {
    // Pinned by its digest: the embedder chose this file (e.g. a snapshot a user handed in) and hashed it.
    console.log(`mount: ${JSON.stringify(await mountImage(kernel, bytes, { sha256 }))}`);
    for (const f of ['a', 'b', 'a']) {
      const r = await measure(() => box.exec(`cat /bomb/${f} | wc -c`, { timeoutMs: 60000 }));
      const out = r.value instanceof Error ? r.value.message : `${r.value.stdout.trim()} ${r.value.stderr.trim()}`;
      console.log(`cat /bomb/${f} (1 byte): ${out}; peak RSS +${r.peakMiB} MiB in ${r.ms} ms`);
    }
    const u = (await box.usage()).box;
    console.log(`usage: fsBytes ${u.fsBytes} of ${u.limits.fsBytes}, memoryBytes ${u.memoryBytes} of ${u.limits.memoryBytes}`);
  } finally {
    await box.shutdown();
  }
});
