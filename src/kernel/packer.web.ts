// Deflates the chunks of images being written (snapshot exports, image.ts's
// encodeImage) on helper threads, so that the kernel's thread stays free for
// the box and the chunks are compressed in parallel: CompressionStream does
// its work on the thread that reads from it. A helper is a worker made from
// the few lines below (a Blob URL); helpers end after a while without work.
// Where no worker can be made (a page whose policy forbids blob: workers),
// chunks are deflated on the kernel's thread, as before.

import { packChunk, type ChunkPacker } from './fs/image.ts';

const HELPER = `onmessage = async ({ data: { id, raw } }) => {
  try {
    const stream = new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    const packed = new Uint8Array(await new Response(stream).arrayBuffer());
    if (packed.length < raw.length) postMessage({ id, packed }, [packed.buffer]);
    else postMessage({ id, packed: null });
  } catch (err) {
    postMessage({ id, error: String(err) });
  }
};`;

/** Helpers end this long after their last chunk. */
const IDLE_MS = 10_000;

interface Job {
  raw: Uint8Array;
  resolve: (stored: Uint8Array) => void;
  reject: (err: unknown) => void;
}

interface Helper {
  worker: Worker;
  busy: number;
}

/** A ChunkPacker on up to `threads` helper workers. */
export function createPacker(threads: number): ChunkPacker {
  let url: string | null = null;
  let broken = false;
  const helpers: Helper[] = [];
  const jobs = new Map<number, Job>();
  let nextId = 1;
  let idle: ReturnType<typeof setTimeout> | null = null;

  const end = (): void => {
    for (const h of helpers.splice(0)) h.worker.terminate();
  };
  /** A helper failed (it could not start): the chunks in hand, and all after, are deflated here instead. */
  const fail = (): void => {
    broken = true;
    end();
    for (const job of jobs.values()) packChunk(job.raw).then(job.resolve, job.reject);
    jobs.clear();
  };
  const helper = (): Helper | null => {
    let best = helpers.reduce<Helper | null>((a, h) => (a && a.busy <= h.busy ? a : h), null);
    if (best && (best.busy === 0 || helpers.length >= threads)) return best;
    try {
      url ??= URL.createObjectURL(new Blob([HELPER], { type: 'text/javascript' }));
      const h: Helper = { worker: new Worker(url, { name: 'h5box-deflate' }), busy: 0 };
      h.worker.onmessage = (ev: MessageEvent) => {
        const { id, packed, error } = ev.data as { id: number; packed: Uint8Array | null; error?: string };
        const job = jobs.get(id);
        if (!job) return;
        jobs.delete(id);
        h.busy--;
        if (error !== undefined) packChunk(job.raw).then(job.resolve, job.reject);
        else job.resolve(packed ?? job.raw);
        if (jobs.size === 0) idle = setTimeout(end, IDLE_MS);
      };
      h.worker.onerror = (ev: ErrorEvent) => {
        ev.preventDefault();
        fail();
      };
      helpers.push(h);
      best = h;
    } catch {
      if (!best) broken = true;
    }
    return best;
  };

  return (raw) => {
    if (broken || threads < 1) return packChunk(raw);
    const h = helper();
    if (!h) return packChunk(raw);
    if (idle) clearTimeout(idle);
    idle = null;
    const id = nextId++;
    return new Promise<Uint8Array>((resolve, reject) => {
      jobs.set(id, { raw, resolve, reject });
      h.busy++;
      // A copy (raw stays the caller's, and here if the helper fails): a fraction of what deflating it costs.
      h.worker.postMessage({ id, raw });
    });
  };
}
