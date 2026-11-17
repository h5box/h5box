// The embedding page's part of the fetch network (src/kernel/net/fetch-page.ts):
// it makes the requests the kernel hands over, with the embedder's handlers
// (BootOptions.network.fetch.handler) and with the headers only this page
// knows (BootOptions.network.fetch.inject).

import type { FetchEvent, FetchReply } from '../kernel/net/fetch-page.ts';
import { withHandlers, withInjection, type FetchHandlers, type InjectRules } from '../kernel/net/fetch-rules.ts';
import type { ServiceEvent } from '../kernel/service.ts';
import type { KernelLink } from './link.ts';

export type { FetchHandler, FetchHandlers } from '../kernel/net/fetch-rules.ts';

/** Answers the kernel's fetch events on `link` until it closes. */
export function servePageFetch(link: KernelLink, handlers: FetchHandlers | undefined, inject: InjectRules | undefined): void {
  const run = withInjection(
    withHandlers((url, init) => fetch(url, init), handlers),
    inject ?? {},
  );
  const running = new Map<number, AbortController>();
  const reply = (id: number, part: FetchReply): Promise<void> => link.call('fetchReply', id, part);
  link.onEvent((event: ServiceEvent) => {
    const ev = event as unknown as FetchEvent;
    if (ev.type === 'fetch-abort') return running.get(ev.id)?.abort();
    if (ev.type !== 'fetch') return;
    const abort = new AbortController();
    running.set(ev.id, abort);
    void (async () => {
      let res: Response;
      try {
        res = await run(ev.url, {
          method: ev.method,
          headers: ev.headers,
          body: ev.body as Uint8Array<ArrayBuffer> | null,
          redirect: ev.redirect,
          mode: 'cors',
          credentials: 'omit',
          cache: 'no-store',
          signal: abort.signal,
        });
      } catch (err) {
        return reply(ev.id, { error: String((err as Error)?.message ?? err) });
      }
      const headers = [...res.headers];
      await reply(ev.id, { head: { status: res.status, statusText: res.statusText, headers, url: res.url, redirected: res.redirected, type: res.type } });
      const reader = res.body?.getReader();
      try {
        for (;;) {
          if (!reader) break;
          const { done, value } = await reader.read();
          if (done) break;
          if (abort.signal.aborted) return void reader.cancel();
          await reply(ev.id, { chunk: value });
        }
        await reply(ev.id, { end: true });
      } catch (err) {
        await reply(ev.id, { error: String((err as Error)?.message ?? err) }).catch(() => {});
      }
    })()
      .catch(() => {})
      .finally(() => running.delete(ev.id));
  });
}
