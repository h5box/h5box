// Deflates (snapshot/volume writes) and verifies + inflates (image reads)
// .h5img chunks on a small pool of inline Blob helper workers, keeping the
// kernel thread responsive and running SHA-256 + zlib across cores.
// Helpers are created lazily up to `threads` (capped by hardwareConcurrency),
// terminated shortly after work stops (IDLE_MS) or on close(), and fall back
// inline if the page's CSP forbids blob: workers.

import { E, KError } from '../shared/errno.ts';
import { packChunk, unpackChunkInline, type ChunkPacker, type ChunkUnpacker, type UnpackResult } from './fs/image.ts';

const HELPER = `const inflate=async(b,m)=>{let o=0,t=0;const i=new ReadableStream({pull(c){if(o>=b.length){c.close();return;}const e=Math.min(o+(o===0||t>o*32?1024:16384),b.length);c.enqueue(b.subarray(o,e));o=e;}},{highWaterMark:0});const r=i.pipeThrough(new DecompressionStream('deflate-raw')).getReader(),ps=[];try{for(;;){const{value,done}=await r.read();if(done)break;t+=value.byteLength;if(t>m){await r.cancel().catch(()=>{});return'size';}ps.push(value);}}catch{await r.cancel().catch(()=>{});return'decompress';}if(t!==m)return'size';if(ps.length===0)return new Uint8Array(0);if(ps.length===1)return ps[0];const out=new Uint8Array(t);let a=0;for(const p of ps){out.set(p,a);a+=p.byteLength;}return out;};
const sha=async b=>{const h=new Uint8Array(await crypto.subtle.digest('SHA-256',b));let s='';for(let i=0;i<h.length;i++)s+=(h[i]<16?'0':'')+h[i].toString(16);return s;};
onmessage=async({data:d})=>{const id=d.id;try{if(d.op==='u'){if(await sha(d.stored)!==d.sum){postMessage({id,reason:'corrupt'});return;}if(d.stored.length===d.raw){postMessage({id,out:d.stored},[d.stored.buffer]);return;}const r=await inflate(d.stored,d.raw);if(typeof r==='string'){postMessage({id,reason:r});return;}const out=r.byteOffset===0&&r.byteLength===r.buffer.byteLength?r:r.slice();postMessage({id,out},[out.buffer]);}else{const s=new Blob([d.raw]).stream().pipeThrough(new CompressionStream('deflate-raw'));const p=new Uint8Array(await new Response(s).arrayBuffer());if(p.length<d.raw.length)postMessage({id,packed:p},[p.buffer]);else postMessage({id,packed:null});}}catch(e){postMessage({id,error:String(e)});}};`;

/** Helpers terminate this long after the last chunk finishes so none stay resident. */
const IDLE_MS = 2_000;
/** Hard cap on concurrent helper workers regardless of core count. */
export const MAX_CODEC_WORKERS = 4;

type Job =
  | { op: 'p'; raw: Uint8Array; resolve: (stored: Uint8Array) => void; reject: (err: unknown) => void }
  | { op: 'u'; stored: Uint8Array; raw: number; sum: string; resolve: (res: UnpackResult) => void; reject: (err: unknown) => void };

interface Helper {
  worker: Worker;
  busy: number;
}

export interface ChunkCodec {
  packChunk: ChunkPacker;
  unpackChunk: ChunkUnpacker;
  close(): void;
}

/** Shared pack/unpack helper pool on up to `threads` inline Blob workers. */
export function createChunkCodec(threads: number): ChunkCodec {
  const limit = Math.min(MAX_CODEC_WORKERS, Math.max(0, Math.floor(threads)));
  let url: string | null = null;
  let broken = false;
  let closed = false;
  const helpers: Helper[] = [];
  const jobs = new Map<number, Job>();
  let nextId = 1;
  let idle: ReturnType<typeof setTimeout> | null = null;

  const closedError = (): KError => new KError(E.IO, 'chunk codec closed');

  const end = (): void => {
    if (idle) {
      clearTimeout(idle);
      idle = null;
    }
    for (const h of helpers.splice(0)) h.worker.terminate();
    if (url) {
      URL.revokeObjectURL(url);
      url = null;
    }
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    end();
    if (jobs.size > 0) {
      const err = closedError();
      for (const job of jobs.values()) job.reject(err);
      jobs.clear();
    }
  };

  const fallback = (job: Job): void => {
    if (job.op === 'p') packChunk(job.raw).then(job.resolve, job.reject);
    else unpackChunkInline(job.stored, job.raw, job.sum).then(job.resolve, job.reject);
  };

  /** A helper failed to start or crashed: finish in-flight and future chunks inline. */
  const fail = (): void => {
    if (closed) return;
    broken = true;
    end();
    for (const job of jobs.values()) fallback(job);
    jobs.clear();
  };

  const helper = (): Helper | null => {
    if (closed) return null;
    let best = helpers.reduce<Helper | null>((a, h) => (a && a.busy <= h.busy ? a : h), null);
    if (best && (best.busy === 0 || helpers.length >= limit)) return best;
    try {
      url ??= URL.createObjectURL(new Blob([HELPER], { type: 'text/javascript' }));
      const h: Helper = { worker: new Worker(url, { name: 'h5box-codec' }), busy: 0 };
      h.worker.onmessage = (ev: MessageEvent) => {
        if (closed) return;
        const msg = ev.data as { id: number; packed?: Uint8Array | null; out?: Uint8Array; reason?: 'corrupt' | 'size' | 'decompress'; error?: string };
        const job = jobs.get(msg.id);
        if (!job) return;
        jobs.delete(msg.id);
        h.busy--;
        if (msg.error !== undefined) fallback(job);
        else if (job.op === 'p') job.resolve(msg.packed ?? job.raw);
        else if (msg.reason !== undefined) job.resolve({ ok: false, reason: msg.reason });
        else job.resolve({ ok: true, data: msg.out! });
        if (jobs.size === 0 && !idle) idle = setTimeout(end, IDLE_MS);
      };
      h.worker.onerror = (ev: ErrorEvent) => {
        ev.preventDefault();
        fail();
      };
      helpers.push(h);
      best = h;
    } catch {
      if (helpers.length === 0 && url) {
        URL.revokeObjectURL(url);
        url = null;
      }
      if (!best) broken = true;
    }
    return best;
  };

  const clearIdle = (): void => {
    if (idle) {
      clearTimeout(idle);
      idle = null;
    }
  };

  return {
    packChunk: (raw) => {
      if (closed) return Promise.reject(closedError());
      if (broken || limit < 1) return packChunk(raw);
      const h = helper();
      if (!h) return packChunk(raw);
      clearIdle();
      const id = nextId++;
      return new Promise<Uint8Array>((resolve, reject) => {
        jobs.set(id, { op: 'p', raw, resolve, reject });
        h.busy++;
        const copy = raw.slice();
        h.worker.postMessage({ id, op: 'p', raw: copy }, [copy.buffer]);
      });
    },
    unpackChunk: (stored, raw, sum, single) => {
      if (closed) return Promise.reject(closedError());
      // Do not spawn a cold worker for a single small chunk (e.g. desktop boot's warm prefix tail).
      if (broken || limit < 1 || (single && helpers.length === 0 && jobs.size === 0 && stored.length < 65536)) {
        return unpackChunkInline(stored, raw, sum);
      }
      const h = helper();
      if (!h) return unpackChunkInline(stored, raw, sum);
      clearIdle();
      const id = nextId++;
      return new Promise<UnpackResult>((resolve, reject) => {
        jobs.set(id, { op: 'u', stored, raw, sum, resolve, reject });
        h.busy++;
        // Slice to a tight owned ArrayBuffer before transferring so a subarray never clones a multi-MiB parent buffer.
        const copy = stored.slice();
        h.worker.postMessage({ id, op: 'u', stored: copy, raw, sum }, [copy.buffer]);
      });
    },
    close,
  };
}
