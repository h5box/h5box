// Requests of the fetch network (fetch.ts) that the embedding page makes:
// with its own handler (BootOptions.network.fetch.handler), or with headers
// that only the page knows (`inject`: API keys never enter the kernel's
// worker, the frame or the box). The kernel sends the request as an event;
// the page answers with fetchReply() calls: the head, then the body in
// chunks, each call returning once the bridge has taken the chunk (so a box
// that reads slowly slows the page down, not the other way round).

import type { FetchFunction, FetchResponse } from './fetch.ts';

/** What the kernel asks of the page. */
export type FetchEvent =
  | {
      type: 'fetch';
      id: number;
      url: string;
      method: string;
      headers: [string, string][];
      body: Uint8Array | null;
      redirect: RequestRedirect;
    }
  | { type: 'fetch-abort'; id: number };

/** What the page answers, one part per call. */
export type FetchReply =
  | {
      head: { status: number; statusText: string; headers: [string, string][]; url: string; redirected: boolean; type: string };
    }
  | { chunk: Uint8Array }
  | { end: true }
  | { error: string };

interface Pending {
  resolve(res: FetchResponse): void;
  reject(err: Error): void;
  controller: ReadableStreamDefaultController<Uint8Array> | null;
  /** The bridge asked for more: the page's pending chunk is taken. */
  pulled: (() => void) | null;
}

export class PageFetch {
  private readonly emit: (event: FetchEvent) => void;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;

  constructor(emit: (event: FetchEvent) => void) {
    this.emit = emit;
  }

  readonly fetch: FetchFunction = (url, init) =>
    new Promise<FetchResponse>((resolve, reject) => {
      const id = this.nextId++;
      const signal = init.signal;
      if (signal?.aborted) return reject(new DOMException('aborted', 'AbortError'));
      this.pending.set(id, { resolve, reject, controller: null, pulled: null });
      signal?.addEventListener('abort', () => this.abort(id, 'the request was aborted'));
      this.emit({
        type: 'fetch',
        id,
        url,
        method: init.method ?? 'GET',
        headers: (init.headers ?? []) as [string, string][],
        // A copy of just these bytes: a view would carry its whole buffer along to the page.
        body: init.body ? (init.body as Uint8Array).slice() : null,
        redirect: init.redirect ?? 'follow',
      });
    });

  private abort(id: number, why: string): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    this.emit({ type: 'fetch-abort', id });
    p.reject(new DOMException(why, 'AbortError'));
    try {
      p.controller?.error(new DOMException(why, 'AbortError'));
    } catch {
      // Already closed.
    }
    p.pulled?.();
  }

  /** One part of the page's answer to request `id`; resolves once it is taken. */
  async reply(id: number, part: FetchReply): Promise<void> {
    const p = this.pending.get(id);
    if (!p) return; // aborted, or answered already
    if ('head' in part) {
      const h = part.head;
      const body = new ReadableStream<Uint8Array>(
        {
          start: (controller) => void (p.controller = controller),
          pull: () => {
            const pulled = p.pulled;
            p.pulled = null;
            pulled?.();
          },
          cancel: () => this.abort(id, 'the response was not wanted'),
        },
        { highWaterMark: 0 },
      );
      p.resolve({ status: h.status, statusText: h.statusText, headers: h.headers, body, url: h.url, redirected: h.redirected, type: h.type });
      return;
    }
    if ('error' in part) {
      this.pending.delete(id);
      const err = new TypeError(part.error);
      p.reject(err);
      try {
        p.controller?.error(err);
      } catch {
        // Closed.
      }
      return;
    }
    if (!p.controller) return;
    if ('end' in part) {
      this.pending.delete(id);
      p.controller.close();
      return;
    }
    p.controller.enqueue(part.chunk);
    if ((p.controller.desiredSize ?? 0) <= 0) await new Promise<void>((resolve) => (p.pulled = resolve));
  }
}
