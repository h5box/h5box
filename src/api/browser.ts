// Lazy bridge between the kernel's browser socket (/run/h5box/browser,
// kernel/browser.ts), the Page Host (browser.host.js), and the Desktop Browser
// App (desktop.browser.js). Loads zero bytes of browser.host.js until a box
// program starts fake Chromium or the user opens the browser window.

import type { BrowserHostApi, BrowserHostEnv } from '../browser/host.ts';
import type { WorkerLink } from './link.ts';

export interface BrowserBridge {
  /** Lazily loads browser.host.js and returns this box's Page Host instance. */
  getHost(): Promise<BrowserHostApi>;
  /** Stops the Page Host if it was loaded (no-op if never used). */
  close(): void;
}

/**
 * Wires `link.onBrowser` to lazily load `browser.host.js` from `base` on first
 * use, returning a handle that `PageScreen` / `desktop.browser.js` share so the
 * desktop browser window and Playwright sessions use the exact same Page Host.
 */
export function serveBrowser(link: Pick<WorkerLink, 'onBrowser'>, base: URL, env: BrowserHostEnv): BrowserBridge {
  let host: BrowserHostApi | null = null;
  let loading: Promise<BrowserHostApi> | null = null;
  const getHost = (): Promise<BrowserHostApi> => {
    loading ??= import(/* @vite-ignore */ new URL('browser.host.js', base).href).then((m: typeof import('../browser/host.ts')) => {
      host = m.createBrowserHost(env);
      return host;
    });
    return loading;
  };
  link.onBrowser = (port) => {
    void getHost().then(
      (h) => h.attachKernelPort(port),
      (err) => {
        port.onmessage = (ev: MessageEvent) => {
          const msg = ev.data as { type?: string; session?: number } | null;
          if (msg?.type === 'open' && typeof msg.session === 'number') {
            port.postMessage({ type: 'error', session: msg.session, message: `failed to load browser.host.js: ${String((err as Error)?.message ?? err)}` });
          }
        };
      },
    );
  };
  return {
    getHost,
    close() {
      host?.close();
      host = null;
      loading = null;
    },
  };
}
