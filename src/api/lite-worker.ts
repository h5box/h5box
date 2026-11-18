// A lite box's worker started by the page itself (boot({ fallback: 'lite' })
// without a frame; docs/lite.md, 跑在哪里). Its script, lite.worker.js, is
// next to h5box's: possibly on another origin than the page (h5box served
// from the embedder's origin into a site's page), from which a page may not
// start a worker. Then the script is downloaded (CORS) and the worker started
// from a blob: URL, which is let go once the worker has answered. Every way
// of failing ends boot() with an error of its own code.

import type { LiteBootMessage } from '../lite/protocol.ts';
import { E } from '../shared/errno.ts';
import { workerScriptUrl } from '../shared/worker-script.ts';
import { H5BoxError, WorkerLink } from './link.ts';

const SEE = '(docs/lite.md)';
const why = (err: unknown): string => String((err as Error)?.message ?? err);

/** The text of lite.worker.js at `url`, on another origin. */
async function download(url: URL): Promise<string> {
  const res = await fetch(url, { credentials: 'omit' }).catch((err: unknown) => {
    throw new H5BoxError(
      `ECONNREFUSED: cannot download ${url.href} (${why(err)}): on another origin than this page, it needs CORS ` +
        `("Access-Control-Allow-Origin") and this page's Content-Security-Policy to allow it in connect-src ${SEE}`,
      E.CONNREFUSED,
    );
  });
  if (!res.ok) throw new H5BoxError(`${res.status === 404 ? 'ENOENT' : 'EIO'}: cannot download ${url.href}: HTTP ${res.status}`, res.status === 404 ? E.NOENT : E.IO);
  return res.text().catch((err: unknown) => {
    throw new H5BoxError(`EIO: cannot download ${url.href}: ${why(err)}`, E.IO);
  });
}

/** A blob: worker the page's policy does not allow (constructing it throws, or it fails without a word). */
const refused = (): H5BoxError =>
  new H5BoxError(
    `EACCES: this page may not start a worker from a blob: URL, as the lite box's worker from another origin needs: its ` +
      `Content-Security-Policy must allow blob: in worker-src (or script-src, default-src) ${SEE}`,
    E.ACCES,
  );

/** Starts lite.worker.js from `base` with `message`: the link to it, which is ready once the worker has started. */
export async function liteWorker(base: URL, message: LiteBootMessage): Promise<WorkerLink> {
  const url = new URL('lite.worker.js', base);
  const own = url.origin === location.origin;
  const script = own ? url.href : workerScriptUrl(url.href, await download(url));
  const free = (): void => {
    if (!own) URL.revokeObjectURL(script);
  };
  let worker: Worker;
  try {
    worker = new Worker(script, { name: 'h5box-lite' });
  } catch (err) {
    free();
    throw own ? err : refused();
  }
  const link = new WorkerLink(worker, message, () => worker.terminate());
  worker.onerror = (ev: Event) => {
    const said = (ev as ErrorEvent).message;
    if (said) link.fail(new H5BoxError(`the lite box's worker failed: ${said}`, E.IO));
    else link.fail(own ? new H5BoxError(`the lite box's worker did not start from ${url.href}: not there, or refused by this page's worker-src`, E.IO) : refused());
  };
  link.ready.then(free, free);
  return link;
}
