import { workdir } from '../lib.ts';
import { test } from 'node:test';
import { boot } from '../../../../tests/integration/helpers.ts';
import { installFile, run } from '../../../../src/node/index.ts';
import { mountStorage } from '../../../../src/kernel/service.ts';

// A Blob whose reads take a while, as a File on disk or a directory handle's file does in a browser.
class SlowBlob extends Blob {
  slice(a?: number, b?: number): Blob {
    const part = super.slice(a, b);
    return { size: part.size, arrayBuffer: () => new Promise((r) => setTimeout(() => r(part.arrayBuffer()), 20)) } as unknown as Blob;
  }
}
const BIN = (await workdir(import.meta.dirname)) + '/mmrace.wasm';

test('a late mmap of a Blob-mount file writes into the next process memory', async () => {
  const t = boot();
  try {
    installFile(t.kernel, BIN, '/bin/mmrace');
    const pool = t.kernel.memoryPool as any;
    const rel = pool.release.bind(pool);
    pool.release = (m: WebAssembly.Memory, maxPages: number, safe: boolean, dirty?: number) => {
      console.log(`  pool.release size=${m.buffer.byteLength} safe=${safe} dirty=${dirty}`);
      return rel(m, maxPages, safe, dirty);
    };
    const mmapH = (t.kernel.handlers as any);
    const K = (await import('../../../../src/shared/kcalls.ts')).K;
    const orig = mmapH[K.mmap];
    const eg = mmapH[K.exit_group];
    mmapH[K.exit_group] = (task: any, ...args: any[]) => { console.log(`  exit_group by ${task.tid} at ${performance.now().toFixed(1)}`); return eg(task, ...args); };
    mmapH[K.mmap] = (task: any, ...args: any[]) => {
      const r = orig(task, ...args);
      if (r instanceof Promise) { const t0 = performance.now(); console.log(`  mmap by ${task.tid} is async at ${t0.toFixed(1)}`); return r.then((v: any) => { console.log(`  late mmap done after ${(performance.now()-t0).toFixed(1)} ms -> 0x${(v>>>0).toString(16)} task exited=${task.exited}`); return v; }, (e: any) => { console.log(`  late mmap failed after ${(performance.now()-t0).toFixed(1)} ms: ${e?.message ?? e} errno=${e?.errno}`); throw e; }); }
      return r;
    };
    const MiB = 64;
    const chunk = new TextEncoder().encode('ATTACKER-CONTROLLED-BYTES-FROM-A-DEAD-PROCESS-'.padEnd(64, '#'));
    const big = new Uint8Array(MiB << 20);
    for (let i = 0; i < big.length; i += 64) big.set(chunk.subarray(0, Math.min(64, big.length - i)), i);
    await mountStorage(t.kernel, '/mnt/blobs', { type: 'blobs', files: [{ path: 'data.bin', blob: new SlowBlob([big]) }] });
    const a = await run(t.kernel, { path: '/bin/mmrace', argv: ['mmrace', 'attack', '/mnt/blobs/data.bin', String(MiB), process.env.DELAY_US ?? '1000'], uid: 1000, gid: 1000, timeoutMs: 10000 });
    console.log('attacker:', JSON.stringify(a), 'pool:', JSON.stringify(t.kernel.memoryPool.stats));
    const v = await run(t.kernel, { path: '/bin/mmrace', argv: ['mmrace', 'victim'], timeoutMs: 10000 });
    console.log('victim:', JSON.stringify(v), 'pool:', JSON.stringify(t.kernel.memoryPool.stats));
  } finally { t.stop(); }
});
