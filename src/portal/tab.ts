// Service Worker registration helper for browser/automation tabs, kept separate
// from src/portal/client.ts so dist/browser.host.js does not bundle the full
// portal client and its source map.

import { BROWSER_TAB_REGISTER } from './const.ts';
import type { BrowserTabRegister, PortalNetEvent } from './protocol.ts';

export interface BrowserTabRegistration {
  readonly ready: Promise<void>;
  unregister(): void;
}

/**
 * Registers a browser or automation tab with this origin's portal service worker so its responses inject the page
 * agent (and relax CSP when `auto` is true) and stream Network.* events to `onNet`.
 */
export function registerBrowserTab(
  tabId: string,
  box: string,
  auto: boolean,
  onNet?: (ev: PortalNetEvent) => void,
  agentHash?: string,
  activeWorker?: ServiceWorker | null,
): BrowserTabRegistration {
  const swContainer = (globalThis as { navigator?: Navigator }).navigator?.serviceWorker;
  let resolvedWorker: ServiceWorker | null = activeWorker ?? swContainer?.controller ?? null;
  let port: MessagePort | null = null;
  let unregistered = false;
  const ready = (async (): Promise<void> => {
    if (!resolvedWorker && typeof swContainer?.getRegistration === 'function') {
      resolvedWorker = (await swContainer.getRegistration('/'))?.active ?? null;
    }
    if (unregistered || !resolvedWorker) return;
    await new Promise<void>((resolveReady) => {
      const ch = new MessageChannel();
      port = ch.port1;
      const timer = setTimeout(resolveReady, 500);
      port.onmessage = (ev: MessageEvent) => {
        const data = ev.data as PortalNetEvent | { type: 'registered' } | null;
        if (data?.type === 'registered') {
          clearTimeout(timer);
          resolveReady();
          return;
        }
        if (data && onNet) onNet(data);
      };
      const msg: BrowserTabRegister = { type: BROWSER_TAB_REGISTER, op: 'add', tabId, box, auto, ...(agentHash ? { agentHash } : {}) };
      resolvedWorker!.postMessage(msg, [ch.port2]);
    });
  })();
  return {
    ready,
    unregister() {
      unregistered = true;
      port?.close();
      port = null;
      (resolvedWorker ?? activeWorker ?? swContainer?.controller)?.postMessage({
        type: BROWSER_TAB_REGISTER,
        op: 'remove',
        tabId,
      } satisfies BrowserTabRegister);
    },
  };
}
