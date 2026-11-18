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

/** The text of lite.worker.js at `url`, on another origin. */
async function download(url: URL): Promise<string> {
  let res: Response;
  try {
    res = await fetch(url, { credentials: 'omit' });
  } catch (err) {
    throw new H5BoxError(
      `ECONNREFUSED: cannot download ${url.href} (${(err as Error)?.message ?? err}). The lite box's worker script is on another ` +
        "origin than this page, so it is downloaded and started from a blob: URL: its server must allow this page's origin by " +
        `CORS ("Access-Control-Allow-Origin"), and this page's Content-Security-Policy must allow connecting to it (connect-src) ${SEE}`,
      E.CONNREFUSED,
    );
  }
  if (!res.ok) throw new H5BoxError(`${res.status === 404 ? 'ENOENT' : 'EIO'}: cannot download ${url.href}: HTTP ${res.status}`, res.status === 404 ? E.NOENT : E.IO);
  try {
    return await res.text();
  } catch (err) {
    throw new H5BoxError(`EIO: cannot download ${url.href}: ${(err as Error)?.message ?? err}`, E.IO);
  }
}

/** A blob: worker the page's policy does not allow (constructing it throws, or it fails without a word). */
function refused(): H5BoxError {
  return new H5BoxError(
    "EACCES: this page may not start a worker from a blob: URL, as it must the lite box's worker, whose script is on another " +
      'origin: its Content-Security-Policy must allow blob: in worker-src (or in script-src, or default-src, where worker-src ' +
      `is not given) ${SEE}`,
    E.ACCES,
  );
}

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
    else link.fail(own ? new H5BoxError(`the lite box's worker did not start from ${url.href}: it could not be loaded, or this page's Content-Security-Policy refused it (worker-src) ${SEE}`, E.IO) : refused());
  };
  link.ready.then(free, free);
  return link;
}
