// window.h5box in a package's page (docs/app-packages.md 第 5 步): this part is in the shim (portal.sw.js, in every
// document of a package's portal, none of a Link's), and defines window.h5box; its calls are in portal.app.js, which the
// page loads the first time it calls one (portal/app.ts).

import { APP_CALL, APP_GLOBAL, APP_VERSION, PAGE_FILE_METHODS, type AppReply } from '../shared/app-api.ts';
import type { AppScript, PageFiles } from './app.ts';
import { loadScript } from './load-script.ts';

/**
 * Answers a call that comes to this page: from a frame of it, which has window.h5box too and calls its parent, this page
 * rather than the screen (only a web window's own page is answered there): EOPNOTSUPP, as a page in no web window.
 */
export function refuseFrameCall(ev: MessageEvent): void {
  const port = ev.ports[0];
  if (!port || (ev.data as { type?: unknown } | null)?.type !== APP_CALL) return;
  const reply: AppReply = { ok: false, code: 'EOPNOTSUPP', errno: 95, message: "EOPNOTSUPP: window.h5box works in a package's web window's page, not in a frame of it" };
  port.postMessage(reply);
}

/** window.h5box of package `id`, whose calls load `script` (with `nonce`) once. */
export function installAppApi(script: string, nonce: string, id: string): void {
  let loading: Promise<AppScript> | null = null;
  const load = (): Promise<AppScript> => {
    loading ??= loadScript<AppScript>(script, nonce, APP_GLOBAL, APP_VERSION);
    // Loaded again next time, once it failed.
    loading.catch(() => (loading = null));
    return loading;
  };
  const files = {} as Record<string, (...args: unknown[]) => Promise<unknown>>;
  for (const m of PAGE_FILE_METHODS) files[m] = (...args) => load().then((s) => (s.files[m] as (...a: unknown[]) => Promise<unknown>)(...args));
  const api = Object.freeze({ app: Object.freeze({ id }), files: Object.freeze(files) as unknown as PageFiles });
  Object.defineProperty(globalThis, 'h5box', { value: api, enumerable: false, configurable: false, writable: false });
  addEventListener('message', refuseFrameCall);
}
