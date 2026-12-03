// Page Host (dist/browser.host.js): manages in-box browser contexts, tabs,
// Playwright CDP sessions over the kernel bridge (/run/h5box/browser), URL
// gating (box loopback HTTP via Portal only; about:blank locally; external
// URLs blocked with an explanation page), heartbeat hang/crash detection with
// origin-wide renderer recovery, and the live tab state displayed by the
// Desktop Browser App (src/display/browser.ts).

import { registerBrowserTab, type BrowserTabRegistration } from '../portal/client.ts';
import { PORTAL_PREFIX, type PortalNetEvent } from '../portal/protocol.ts';
import {
  classifyBrowserUrl,
  parseChromeArgs,
  type BrowserToKernel,
  type KernelToBrowser,
} from '../shared/browser.ts';
import {
  AGENT_ATTACH,
  AGENT_HELLO,
  type AgentAttachMessage,
  type AgentHelloMessage,
  type AgentToHost,
  type HostToAgent,
  type InitScriptSpec,
} from './agent-protocol.ts';

const HEARTBEAT_INTERVAL_MS = 1500;
const HEARTBEAT_TIMEOUT_MS = 4500;
const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 720;

const MIME_BY_EXT: Record<string, string> = {
  '.txt': 'text/plain',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.csv': 'text/csv',
  '.xml': 'application/xml',
  '.md': 'text/markdown',
  '.zip': 'application/zip',
  '.wasm': 'application/wasm',
};

function guessMime(path: string): string {
  const dot = path.lastIndexOf('.');
  if (dot < 0) return 'application/octet-stream';
  return MIME_BY_EXT[path.slice(dot).toLowerCase()] ?? 'application/octet-stream';
}

function randomHex(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s.toUpperCase();
}

function nowSec(): number {
  return performance.now() / 1000;
}

function headersObj(entries: readonly [string, string][]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of entries) out[k] = out[k] ? `${out[k]}\n${v}` : v;
  return out;
}

function originOfLogical(url: string): string {
  if (!url || url === 'about:blank') return '://';
  try {
    return new URL(url).origin;
  } catch {
    return '://';
  }
}

export interface BrowserHostEnv {
  /** Box portal id once box.enablePortals() was called; null before. */
  boxId(): string | null;
  /** True when running inside the dedicated frame page rather than directly in the embedder page. */
  readonly inFrame: boolean;
  /** Quick check whether box URLs can ever be opened in this context (page mode requires web.links). */
  canOpenLinks(): { ok: boolean; reason?: string };
  /** Embedder web.links check for a specific box URL and port. */
  allowLink(url: string, port: number): Promise<{ allowed: boolean; reason?: string }>;
  /** Opens or raises the Desktop Browser App window in the display; rejects if desktop is not attached. */
  openBrowserWindow(title?: string): Promise<number>;
  /** Called when origin-wide crash recovery tears down all browser iframes so same-origin web windows can also be torn down to release the wedged renderer process. */
  onOriginCrash?(): void;
}

export interface BrowserUiTab {
  tabId: string;
  url: string;
  title: string;
  auto: boolean;
  loading: boolean;
  crashed: boolean;
  canBack: boolean;
  canForward: boolean;
}

export interface BrowserUiState {
  tabs: BrowserUiTab[];
  activeTabId: string | null;
}

export interface BrowserUiSink {
  /** Container element where headed tab iframes are mounted (stacked via visibility/z-index, never re-parented). */
  readonly stage: HTMLElement;
  /** Called whenever headed tabs, active tab, titles, URLs, or history state change. */
  sync(state: BrowserUiState): void;
  /** Updates the browser window's title bar text. */
  setWindowTitle(title: string): void;
}

export interface BrowserHostApi {
  attachKernelPort(port: MessagePort): void;
  attachUi(ui: BrowserUiSink): { detach(): void; pendingAutomation: boolean };
  openUserTab(url?: string): Promise<string>;
  selectTab(tabId: string): void;
  navigateTab(tabId: string, url: string): Promise<void>;
  goBack(tabId: string): void;
  goForward(tabId: string): void;
  reloadTab(tabId: string): void;
  closeTab(tabId: string): void;
  captureActiveTabRgba(width: number, height: number): Promise<{ rgba: Uint8Array; width: number; height: number } | null>;
  tabsSnapshot(): BrowserUiState;
  close(): void;
}

interface CdpSession {
  id: number;
  pid: number;
  headless: boolean;
  autoAttach: boolean;
  waitForDebuggerOnStart: boolean;
  contexts: Set<string>;
  tabs: Set<Tab>;
  closed: boolean;
}

interface ChildFrameInfo {
  frameId: string;
  parentFrameId: string;
  url: string;
  name: string;
  loaderId: string;
}

interface PendingNav {
  loaderId: string;
  url: string;
  portalUrl: string;
  pushHistory: boolean;
  initialBlank?: boolean;
}

interface Tab {
  tabId: string;
  targetId: string;
  frameId: string;
  windowId: number;
  auto: boolean;
  headed: boolean;
  session: CdpSession | null;
  browserContextId: string;
  cdpSessionId: string | null;
  waitingForDebugger: boolean;
  initialUrl: string;
  initialStarted: boolean;
  blankTimer: ReturnType<typeof setTimeout> | null;
  iframe: HTMLIFrameElement;
  reg: BrowserTabRegistration | null;
  port: MessagePort | null;
  url: string;
  title: string;
  loaderId: string;
  loading: boolean;
  unloading: boolean;
  crashed: boolean;
  closed: boolean;
  viewport: { width: number; height: number };
  lastPortalUrl: string;
  navSeq: number;
  pendingNav: PendingNav | null;
  history: { id: number; url: string; title: string }[];
  historyIndex: number;
  nextHistoryId: number;
  initScripts: InitScriptSpec[];
  bindings: { name: string; executionContextName?: string }[];
  interceptFileChooser: boolean;
  nextBaseContextId: number;
  childFrames: Map<string, ChildFrameInfo>;
  contextToFrame: Map<number, string>;
  netRequests: Map<string, { url: string; resourceType: string; isNav: boolean }>;
  pendingCdp: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>;
  pendingRgba: Map<number, { resolve: (v: { rgba: Uint8Array; width: number; height: number } | null) => void }>;
  readyQueue: (() => void)[];
  lastPongAt: number;
  pingInFlight: number | null;
  pingSentAt: number;
}

export function createBrowserHost(env: BrowserHostEnv): BrowserHostApi {
  let kernelPort: MessagePort | null = null;
  let ui: BrowserUiSink | null = null;
  let uiWaiters: (() => void)[] = [];
  let hiddenHost: HTMLDivElement | null = null;

  let nextTabNum = 1;
  let nextWindowId = 1;
  let nextCdpSessionNum = 1;
  let nextAgentReqId = 1;
  let nextFileReqId = 1;
  let nextPingSeq = 1;
  let nextContextNum = 1;

  const sessions = new Map<number, CdpSession>();
  const tabsById = new Map<string, Tab>();
  const tabsByTarget = new Map<string, Tab>();
  const tabsByCdpSession = new Map<string, Tab>();
  const tabsByWindow = new Map<number, Tab>();
  const headedOrder: Tab[] = [];
  let activeHeadedTabId: string | null = null;

  const fileWaiters = new Map<number, { resolve: (bytes: Uint8Array) => void; reject: (err: Error) => void }>();
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  // --- kernel bridge messaging -----------------------------------------------

  function sendKernel(msg: BrowserToKernel): void {
    kernelPort?.postMessage(msg);
  }

  function sendCdp(session: CdpSession, payload: Record<string, unknown>): void {
    if (session.closed) return;
    sendKernel({ type: 'send', session: session.id, data: JSON.stringify(payload) });
  }

  function emitCdpEvent(session: CdpSession | null, cdpSessionId: string | null, method: string, params: Record<string, unknown>): void {
    if (!session || session.closed) return;
    const msg: Record<string, unknown> = { method, params };
    if (cdpSessionId) msg.sessionId = cdpSessionId;
    sendCdp(session, msg);
  }

  function readBoxFile(path: string): Promise<Uint8Array> {
    if (!kernelPort) return Promise.reject(new Error('browser bridge is not connected'));
    const id = nextFileReqId++;
    return new Promise<Uint8Array>((resolve, reject) => {
      fileWaiters.set(id, { resolve, reject });
      sendKernel({ type: 'readFile', id, path });
    });
  }

  // --- hidden container for headless tabs (opacity: 0, viewport size) --------
  // Chromium suppresses requestAnimationFrame inside visibility:hidden containers,
  // which stalls Playwright's element stability check (_checkElementIsStable).
  // A fixed inset:0 opacity:0 container behind the page keeps rAF ticking without
  // showing anything, intercepting input, or adding scrollbars.

  function ensureHiddenHost(): HTMLDivElement {
    if (hiddenHost && hiddenHost.isConnected) return hiddenHost;
    const div = document.createElement('div');
    div.dataset.h5boxBrowserHeadless = '1';
    div.setAttribute('aria-hidden', 'true');
    Object.assign(div.style, {
      position: 'fixed',
      inset: '0',
      overflow: 'hidden',
      opacity: '0',
      pointerEvents: 'none',
      zIndex: '-1',
    });
    document.body.append(div);
    hiddenHost = div;
    return div;
  }

  // --- UI sync & headed tab layout -------------------------------------------

  function syncUi(): void {
    if (!ui) return;
    if (activeHeadedTabId && !headedOrder.some((t) => t.tabId === activeHeadedTabId)) {
      activeHeadedTabId = headedOrder[headedOrder.length - 1]?.tabId ?? null;
    } else if (!activeHeadedTabId && headedOrder.length > 0) {
      activeHeadedTabId = headedOrder[0].tabId;
    }
    for (const tab of headedOrder) {
      const isActive = tab.tabId === activeHeadedTabId;
      tab.iframe.style.opacity = isActive && !tab.crashed ? '1' : '0';
      tab.iframe.style.pointerEvents = isActive && !tab.crashed ? '' : 'none';
      tab.iframe.style.zIndex = isActive ? '1' : '0';
    }
    const state = tabsSnapshot();
    ui.sync(state);
    const active = headedOrder.find((t) => t.tabId === activeHeadedTabId);
    const title = active ? (active.title || active.url || 'Browser') : 'Browser';
    ui.setWindowTitle(title);
  }

  function tabsSnapshot(): BrowserUiState {
    return {
      tabs: headedOrder.map((t) => ({
        tabId: t.tabId,
        url: t.url,
        title: t.title || t.url || 'New Tab',
        auto: t.auto,
        loading: t.loading,
        crashed: t.crashed,
        canBack: t.historyIndex > 0,
        canForward: t.historyIndex >= 0 && t.historyIndex < t.history.length - 1,
      })),
      activeTabId: activeHeadedTabId,
    };
  }

  function waitForUi(ms = 5000): Promise<void> {
    if (ui) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const done = (): void => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        uiWaiters = uiWaiters.filter((w) => w !== done);
        reject(new Error('ETIMEDOUT: desktop browser window did not open in time'));
      }, ms);
      uiWaiters.push(done);
    });
  }

  // --- heartbeat & origin-wide crash recovery --------------------------------

  function ensureHeartbeat(): void {
    const anyLive = [...tabsById.values()].some((t) => t.port !== null && !t.crashed && !t.closed);
    if (anyLive && !heartbeatTimer) {
      heartbeatTimer = setInterval(heartbeatTick, HEARTBEAT_INTERVAL_MS);
    } else if (!anyLive && heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function heartbeatTick(): void {
    const now = performance.now();
    for (const tab of [...tabsById.values()]) {
      if (tab.closed || tab.crashed || !tab.port) continue;
      if (tab.pingInFlight !== null) {
        if (now - tab.pingSentAt >= HEARTBEAT_TIMEOUT_MS) {
          crashOrigin();
          return;
        }
        continue;
      }
      const seq = nextPingSeq++;
      tab.pingInFlight = seq;
      tab.pingSentAt = now;
      try {
        tab.port.postMessage({ type: 'ping', seq } satisfies HostToAgent);
      } catch {
        crashOrigin();
        return;
      }
    }
  }

  /**
   * Same-origin tabs share one DIP renderer process in Chromium (measured in prototypes/browser/probe-tabs.mjs):
   * detaching a single looping tab does not stop the wedged renderer, whereas detaching all browser iframes of that
   * origin kills the renderer immediately so the next session starts cleanly in ~150 ms.
   */
  function crashOrigin(): void {
    const affected = [...tabsById.values()].filter((t) => !t.closed);
    for (const tab of affected) {
      tab.crashed = true;
      tab.loading = false;
      tab.pingInFlight = null;
      tab.port?.close();
      tab.port = null;
      for (const [, p] of tab.pendingCdp) p.reject(new Error('Target crashed (page unresponsive)'));
      tab.pendingCdp.clear();
      for (const [, p] of tab.pendingRgba) p.resolve(null);
      tab.pendingRgba.clear();
      tab.readyQueue.splice(0);
      // Remove every browser iframe from the DOM so Chromium terminates the wedged renderer process.
      tab.iframe.remove();
      if (tab.session && tab.cdpSessionId) {
        emitCdpEvent(tab.session, tab.cdpSessionId, 'Inspector.targetCrashed', {});
      }
    }
    // Same-origin Web Windows share the wedged DIP renderer process too; tear them down in the same tick so Chromium exits it.
    env.onOriginCrash?.();
    ensureHeartbeat();
    syncUi();
  }

  // --- frame tree helpers ----------------------------------------------------

  function mainFrameObj(tab: Tab): Record<string, unknown> {
    const origin = originOfLogical(tab.url);
    return {
      id: tab.frameId,
      loaderId: tab.loaderId,
      url: tab.url,
      domainAndRegistry: '',
      securityOrigin: origin,
      securityOriginDetails: { isLocalhost: origin.startsWith('http://localhost:') || origin.startsWith('http://127.0.0.1:') },
      mimeType: 'text/html',
      adFrameStatus: { adFrameType: 'none' },
      secureContextType: 'SecureLocalhost',
      crossOriginIsolatedContextType: 'Isolated',
      gatedAPIFeatures: [],
    };
  }

  function buildFrameTree(tab: Tab): Record<string, unknown> {
    const byParent = new Map<string, ChildFrameInfo[]>();
    for (const ch of tab.childFrames.values()) {
      let arr = byParent.get(ch.parentFrameId);
      if (!arr) byParent.set(ch.parentFrameId, (arr = []));
      arr.push(ch);
    }
    const buildChildren = (parentId: string): Record<string, unknown>[] | undefined => {
      const kids = byParent.get(parentId);
      if (!kids?.length) return undefined;
      return kids.map((c) => {
        const sub = buildChildren(c.frameId);
        return {
          frame: {
            id: c.frameId,
            parentId: c.parentFrameId,
            loaderId: c.loaderId,
            name: c.name,
            url: c.url,
            domainAndRegistry: '',
            securityOrigin: originOfLogical(c.url),
            mimeType: 'text/html',
          },
          ...(sub ? { childFrames: sub } : {}),
        };
      });
    };
    const kids = buildChildren(tab.frameId);
    return { frame: mainFrameObj(tab), ...(kids ? { childFrames: kids } : {}) };
  }

  // --- portal URL resolution (URL gate + web.links) --------------------------

  async function resolvePortalUrl(tab: Tab, rawUrl: string): Promise<{ portalUrl: string; logicalUrl: string; blocked: boolean }> {
    const box = env.boxId();
    if (!box) throw new Error('EOPNOTSUPP: box.enablePortals() must be called before opening pages in the in-box browser');
    const mode = tab.auto ? '.auto' : '.tab';
    const c = classifyBrowserUrl(rawUrl);
    if (c.kind === 'blank') {
      return { portalUrl: `${PORTAL_PREFIX}${mode}/${tab.tabId}/${box}/.blank/`, logicalUrl: 'about:blank', blocked: false };
    }
    if (c.kind === 'blocked') {
      const qs = new URLSearchParams({ u: c.url, r: c.reason }).toString();
      return { portalUrl: `${PORTAL_PREFIX}${mode}/${tab.tabId}/${box}/.blocked/?${qs}`, logicalUrl: c.url, blocked: true };
    }
    const check = await env.allowLink(c.url, c.port);
    if (!check.allowed) {
      const reason = check.reason || 'blocked by embedder web.links policy';
      const qs = new URLSearchParams({ u: c.url, r: reason }).toString();
      return { portalUrl: `${PORTAL_PREFIX}${mode}/${tab.tabId}/${box}/.blocked/?${qs}`, logicalUrl: c.url, blocked: true };
    }
    return { portalUrl: `${PORTAL_PREFIX}${mode}/${tab.tabId}/${box}/${c.port}${c.path}`, logicalUrl: c.url, blocked: false };
  }

  // --- SW Network.* event translation ----------------------------------------

  function onPortalNet(tab: Tab, ev: PortalNetEvent): void {
    if (tab.closed || !tab.session || !tab.cdpSessionId) return;
    if (ev.type === 'net-req') {
      tab.netRequests.set(ev.requestId, { url: ev.url, resourceType: ev.resourceType, isNav: ev.isNav });
      const headers = headersObj(ev.headers);
      emitCdpEvent(tab.session, tab.cdpSessionId, 'Network.requestWillBeSent', {
        requestId: ev.requestId,
        loaderId: tab.loaderId,
        documentURL: ev.isNav ? ev.url : tab.url,
        request: {
          url: ev.url,
          method: ev.method,
          headers,
          initialPriority: 'High',
          referrerPolicy: 'strict-origin-when-cross-origin',
        },
        timestamp: ev.timestamp,
        wallTime: ev.wallTime,
        initiator: { type: ev.isNav ? 'other' : 'script' },
        redirectHasExtraInfo: false,
        type: ev.resourceType,
        frameId: tab.frameId,
        hasUserGesture: false,
      });
      emitCdpEvent(tab.session, tab.cdpSessionId, 'Network.requestWillBeSentExtraInfo', {
        requestId: ev.requestId,
        associatedCookies: [],
        headers,
      });
      return;
    }
    if (ev.type === 'net-res') {
      const info = tab.netRequests.get(ev.requestId);
      const headers = headersObj(ev.headers);
      const headersText = `HTTP/1.1 ${ev.status} ${ev.statusText}\r\n${ev.headers.map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n`;
      emitCdpEvent(tab.session, tab.cdpSessionId, 'Network.responseReceivedExtraInfo', {
        requestId: ev.requestId,
        blockedCookies: [],
        headers,
        statusCode: ev.status,
        headersText,
      });
      emitCdpEvent(tab.session, tab.cdpSessionId, 'Network.responseReceived', {
        requestId: ev.requestId,
        loaderId: tab.loaderId,
        timestamp: ev.timestamp,
        type: info?.resourceType ?? 'Other',
        response: {
          url: ev.url,
          status: ev.status,
          statusText: ev.statusText,
          headers,
          mimeType: ev.mimeType,
          connectionReused: true,
          connectionId: 1,
          encodedDataLength: 0,
          protocol: 'http/1.1',
        },
        hasExtraInfo: true,
        frameId: tab.frameId,
      });
      if (ev.status >= 400) {
        emitCdpEvent(tab.session, tab.cdpSessionId, 'Log.entryAdded', {
          entry: {
            source: 'network',
            level: 'error',
            text: `Failed to load resource: the server responded with a status of ${ev.status} (${ev.statusText || 'Error'})`,
            timestamp: Date.now(), // wall clock: CDP Log.entryAdded timestamp
            url: ev.url,
            networkRequestId: ev.requestId,
          },
        });
      }
      return;
    }
    if (ev.type === 'net-done') {
      tab.netRequests.delete(ev.requestId);
      emitCdpEvent(tab.session, tab.cdpSessionId, 'Network.dataReceived', {
        requestId: ev.requestId,
        timestamp: ev.timestamp,
        dataLength: ev.encodedDataLength,
        encodedDataLength: ev.encodedDataLength,
      });
      emitCdpEvent(tab.session, tab.cdpSessionId, 'Network.loadingFinished', {
        requestId: ev.requestId,
        timestamp: ev.timestamp,
        encodedDataLength: ev.encodedDataLength,
      });
      return;
    }
    if (ev.type === 'net-fail') {
      const info = tab.netRequests.get(ev.requestId);
      tab.netRequests.delete(ev.requestId);
      emitCdpEvent(tab.session, tab.cdpSessionId, 'Network.loadingFailed', {
        requestId: ev.requestId,
        timestamp: ev.timestamp,
        type: info?.resourceType ?? 'Other',
        errorText: ev.errorText,
        canceled: false,
      });
    }
  }

  // --- Tab creation, navigation, destruction ---------------------------------

  function createIframe(headed: boolean, viewport: { width: number; height: number }): HTMLIFrameElement {
    const iframe = document.createElement('iframe');
    iframe.referrerPolicy = 'no-referrer';
    iframe.tabIndex = -1;
    if (headed && ui) {
      Object.assign(iframe.style, {
        position: 'absolute',
        inset: '0',
        width: '100%',
        height: '100%',
        border: '0',
        display: 'block',
        background: '#fff',
      });
      ui.stage.append(iframe);
    } else {
      Object.assign(iframe.style, {
        position: 'absolute',
        left: '0',
        top: '0',
        width: `${viewport.width}px`,
        height: `${viewport.height}px`,
        border: '0',
        pointerEvents: 'none',
      });
      ensureHiddenHost().append(iframe);
    }
    return iframe;
  }

  async function createTab(opts: {
    auto: boolean;
    headed: boolean;
    session: CdpSession | null;
    browserContextId: string;
    url: string;
    deferStart?: boolean;
  }): Promise<Tab> {
    const box = env.boxId();
    if (!box) throw new Error('EOPNOTSUPP: box.enablePortals() must be called before opening browser tabs');
    const tabId = `t${nextTabNum++}-${randomHex().slice(0, 6)}`;
    const targetId = randomHex();
    const windowId = nextWindowId++;
    const viewport = { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT };
    const iframe = createIframe(opts.headed, viewport);

    const tab: Tab = {
      tabId,
      targetId,
      frameId: targetId,
      windowId,
      auto: opts.auto,
      headed: opts.headed,
      session: opts.session,
      browserContextId: opts.browserContextId,
      cdpSessionId: null,
      waitingForDebugger: Boolean(opts.deferStart),
      initialUrl: opts.url || 'about:blank',
      initialStarted: false,
      blankTimer: null,
      iframe,
      reg: null,
      port: null,
      url: 'about:blank',
      title: '',
      loaderId: randomHex(),
      loading: false,
      unloading: false,
      crashed: false,
      closed: false,
      viewport,
      lastPortalUrl: '',
      navSeq: 0,
      pendingNav: null,
      history: [],
      historyIndex: -1,
      nextHistoryId: 1,
      initScripts: [],
      bindings: [],
      interceptFileChooser: false,
      nextBaseContextId: 1,
      childFrames: new Map(),
      contextToFrame: new Map(),
      netRequests: new Map(),
      pendingCdp: new Map(),
      pendingRgba: new Map(),
      readyQueue: [],
      lastPongAt: performance.now(),
      pingInFlight: null,
      pingSentAt: 0,
    };

    tabsById.set(tabId, tab);
    tabsByTarget.set(targetId, tab);
    tabsByWindow.set(windowId, tab);
    if (opts.session) opts.session.tabs.add(tab);
    if (opts.headed) {
      headedOrder.push(tab);
      activeHeadedTabId = tabId;
    }

    tab.reg = registerBrowserTab(tabId, box, opts.auto, opts.auto ? (ev) => onPortalNet(tab, ev) : undefined);
    await tab.reg.ready;
    if (tab.closed) return tab;

    if (opts.headed) syncUi();
    if (!opts.deferStart) {
      tab.initialStarted = true;
      void navigateTabInternal(tab, tab.initialUrl, true, { initialBlank: tab.initialUrl === 'about:blank' });
    }
    return tab;
  }

  function recordHistory(tab: Tab, url: string, title: string, push: boolean): void {
    if (!push && tab.historyIndex >= 0 && tab.historyIndex < tab.history.length) {
      tab.history[tab.historyIndex].url = url;
      tab.history[tab.historyIndex].title = title;
      return;
    }
    if (tab.historyIndex >= 0 && tab.history[tab.historyIndex]?.url === url) {
      tab.history[tab.historyIndex].title = title;
      return;
    }
    tab.history.splice(tab.historyIndex + 1);
    tab.history.push({ id: tab.nextHistoryId++, url, title });
    tab.historyIndex = tab.history.length - 1;
  }

  async function navigateTabInternal(
    tab: Tab,
    rawUrl: string,
    pushHistory: boolean,
    opts?: { reload?: boolean; initialBlank?: boolean },
  ): Promise<{ frameId: string; loaderId: string }> {
    if (tab.closed) throw new Error('Target closed');
    if (tab.blankTimer) {
      clearTimeout(tab.blankTimer);
      tab.blankTimer = null;
    }
    const seq = ++tab.navSeq;
    // If the tab previously crashed (iframe removed to kill wedged renderer), recreate a fresh iframe.
    if (tab.crashed || !tab.iframe.isConnected) {
      tab.crashed = false;
      tab.unloading = false;
      tab.iframe = createIframe(tab.headed, tab.viewport);
    }
    const { portalUrl, logicalUrl } = await resolvePortalUrl(tab, rawUrl);
    if (tab.closed || tab.navSeq !== seq) {
      return { frameId: tab.frameId, loaderId: tab.loaderId };
    }
    const loaderId = randomHex();
    tab.loading = true;
    tab.pendingNav = { loaderId, url: logicalUrl, portalUrl, pushHistory, initialBlank: opts?.initialBlank };

    if (!opts?.initialBlank && tab.session && tab.cdpSessionId) {
      emitCdpEvent(tab.session, tab.cdpSessionId, 'Page.frameStartedNavigating', {
        frameId: tab.frameId,
        url: logicalUrl,
        loaderId,
        navigationType: 'differentDocument',
      });
      emitCdpEvent(tab.session, tab.cdpSessionId, 'Page.frameStartedLoading', { frameId: tab.frameId });
    }

    if (tab.headed) syncUi();

    if (opts?.reload && tab.port && !tab.unloading) {
      tab.port.postMessage({ type: 'reload' } satisfies HostToAgent);
    } else if (tab.port && !tab.unloading && tab.iframe.getAttribute('src') === portalUrl) {
      // Returning to the exact same iframe src attribute (e.g. Back after an in-frame link click):
      // delegate to location.assign inside the live agent so it always navigates cleanly.
      tab.lastPortalUrl = portalUrl;
      tab.port.postMessage({ type: 'navigate', url: portalUrl } satisfies HostToAgent);
    } else {
      tab.lastPortalUrl = portalUrl;
      tab.iframe.src = portalUrl;
    }
    return { frameId: tab.frameId, loaderId };
  }

  function closeTabInternal(tab: Tab): void {
    if (tab.closed) return;
    tab.closed = true;
    if (tab.blankTimer) {
      clearTimeout(tab.blankTimer);
      tab.blankTimer = null;
    }
    tab.loading = false;
    tab.pingInFlight = null;
    tab.port?.close();
    tab.port = null;
    tab.reg?.unregister();
    tab.reg = null;
    for (const [, p] of tab.pendingCdp) p.reject(new Error('Target closed'));
    tab.pendingCdp.clear();
    for (const [, p] of tab.pendingRgba) p.resolve(null);
    tab.pendingRgba.clear();
    tab.readyQueue.splice(0);
    tab.iframe.remove();

    tabsById.delete(tab.tabId);
    tabsByTarget.delete(tab.targetId);
    tabsByWindow.delete(tab.windowId);
    if (tab.cdpSessionId) {
      tabsByCdpSession.delete(tab.cdpSessionId);
      if (tab.session && !tab.session.closed) {
        emitCdpEvent(tab.session, null, 'Target.detachedFromTarget', { sessionId: tab.cdpSessionId, targetId: tab.targetId });
      }
    }
    tab.session?.tabs.delete(tab);
    const idx = headedOrder.indexOf(tab);
    if (idx >= 0) {
      headedOrder.splice(idx, 1);
      syncUi();
    }
    ensureHeartbeat();
  }

  // --- Page Agent handshake & message handling -------------------------------

  function onAgentMessage(tab: Tab, port: MessagePort, msg: AgentToHost): void {
    if (tab.closed || tab.port !== port) return;
    if (msg.type === 'pong') {
      if (tab.pingInFlight === msg.seq) tab.pingInFlight = null;
      tab.lastPongAt = performance.now();
      return;
    }
    if (msg.type === 'cdp-res') {
      const pending = tab.pendingCdp.get(msg.id);
      if (!pending) return;
      tab.pendingCdp.delete(msg.id);
      if (msg.error) pending.reject(new Error(msg.error.message));
      else pending.resolve(msg.result);
      return;
    }
    if (msg.type === 'captureRgba-res') {
      const pending = tab.pendingRgba.get(msg.id);
      if (!pending) return;
      tab.pendingRgba.delete(msg.id);
      if (msg.rgba && msg.width && msg.height) pending.resolve({ rgba: msg.rgba, width: msg.width, height: msg.height });
      else pending.resolve(null);
      return;
    }
    if (msg.type === 'cdp-evt') {
      if (msg.method === 'Runtime.executionContextCreated') {
        const ctx = msg.params.context as { id?: number; auxData?: { frameId?: string } } | undefined;
        if (typeof ctx?.id === 'number' && typeof ctx?.auxData?.frameId === 'string') {
          tab.contextToFrame.set(ctx.id, ctx.auxData.frameId);
        }
      } else if (msg.method === 'Page.frameStoppedLoading' && msg.params.frameId === tab.frameId) {
        tab.loading = false;
        if (tab.headed) syncUi();
      }
      emitCdpEvent(tab.session, tab.cdpSessionId, msg.method, msg.params);
      return;
    }
    if (msg.type === 'meta') {
      if (msg.frameId === tab.frameId) {
        const urlChanged = msg.url !== tab.url;
        tab.url = msg.url;
        tab.title = msg.title;
        if (msg.sameDoc && urlChanged) {
          recordHistory(tab, tab.url, tab.title, true);
          emitCdpEvent(tab.session, tab.cdpSessionId, 'Page.navigatedWithinDocument', { frameId: tab.frameId, url: tab.url });
        } else if (tab.historyIndex >= 0 && tab.history[tab.historyIndex]) {
          tab.history[tab.historyIndex].title = tab.title;
        }
        if (tab.headed) syncUi();
      } else {
        const ch = tab.childFrames.get(msg.frameId);
        if (ch) ch.url = msg.url;
      }
      return;
    }
    if (msg.type === 'child-attached') {
      tab.childFrames.set(msg.frameId, {
        frameId: msg.frameId,
        parentFrameId: msg.parentFrameId,
        url: msg.url,
        name: msg.name,
        loaderId: msg.loaderId,
      });
      emitCdpEvent(tab.session, tab.cdpSessionId, 'Page.frameAttached', {
        frameId: msg.frameId,
        parentFrameId: msg.parentFrameId,
      });
      emitCdpEvent(tab.session, tab.cdpSessionId, 'Page.frameNavigated', {
        frame: {
          id: msg.frameId,
          parentId: msg.parentFrameId,
          loaderId: msg.loaderId,
          name: msg.name,
          url: msg.url,
          domainAndRegistry: '',
          securityOrigin: originOfLogical(msg.url),
          mimeType: 'text/html',
        },
        type: 'Navigation',
      });
      return;
    }
    if (msg.type === 'child-detached') {
      if (tab.childFrames.delete(msg.frameId)) {
        emitCdpEvent(tab.session, tab.cdpSessionId, 'Page.frameDetached', { frameId: msg.frameId, reason: 'remove' });
      }
      return;
    }
    if (msg.type === 'unloading') {
      if (msg.frameId === tab.frameId) {
        tab.loading = true;
        tab.unloading = true;
        emitCdpEvent(tab.session, tab.cdpSessionId, 'Page.frameStartedLoading', { frameId: tab.frameId });
        if (tab.headed) syncUi();
      }
      return;
    }
    if (msg.type === 'open-url') {
      void navigateTabInternal(tab, msg.url, true).catch(() => {});
    }
  }

  function handleWindowMessage(ev: MessageEvent): void {
    const data = ev.data as AgentHelloMessage | null;
    if (!data || data.type !== AGENT_HELLO || ev.origin !== location.origin || !ev.ports[0]) return;
    const tab = tabsById.get(data.tabId);
    if (!tab || tab.closed || tab.crashed || ev.source !== tab.iframe.contentWindow) return;

    const newPort = ev.ports[0];
    // If a stale about:blank commits while a non-blank navigation is pending, Chromium may have dropped
    // the mid-commit iframe.src assignment under DIP — actively steer the committed blank document to
    // pendingNav.portalUrl via location.assign so the navigation never stalls.
    if (data.url === 'about:blank' && (tab.pendingNav ? tab.pendingNav.url !== 'about:blank' : tab.url !== 'about:blank')) {
      if (tab.pendingNav && tab.pendingNav.url !== 'about:blank') {
        newPort.postMessage({ type: 'navigate', url: tab.pendingNav.portalUrl } satisfies HostToAgent);
      }
      newPort.close();
      return;
    }

    // Tear down previous document's port & contexts.
    if (tab.port) {
      tab.port.close();
      for (const [, p] of tab.pendingCdp) p.reject(new Error('Execution context was destroyed'));
      tab.pendingCdp.clear();
      for (const [, p] of tab.pendingRgba) p.resolve(null);
      tab.pendingRgba.clear();
    }
    tab.childFrames.clear();
    tab.contextToFrame.clear();
    tab.unloading = false;
    tab.pingInFlight = null;
    tab.lastPongAt = performance.now();

    const nav = tab.pendingNav;
    tab.pendingNav = null;
    tab.url = data.url;
    tab.title = data.title;
    tab.loaderId = nav?.loaderId || data.loaderId;
    recordHistory(tab, tab.url, tab.title, nav ? nav.pushHistory : true);

    tab.port = newPort;
    newPort.onmessage = (me: MessageEvent) => onAgentMessage(tab, newPort, me.data as AgentToHost);

    if (!nav?.initialBlank) {
      emitCdpEvent(tab.session, tab.cdpSessionId, 'Runtime.executionContextsCleared', {});
      emitCdpEvent(tab.session, tab.cdpSessionId, 'Page.frameNavigated', { frame: mainFrameObj(tab), type: 'Navigation' });
    }
    emitCdpEvent(tab.session, tab.cdpSessionId, 'Page.lifecycleEvent', {
      frameId: tab.frameId,
      loaderId: tab.loaderId,
      name: 'commit',
      timestamp: nowSec(),
    });

    const baseContextId = tab.nextBaseContextId;
    tab.nextBaseContextId += 1000;
    const attach: AgentAttachMessage = {
      type: AGENT_ATTACH,
      tabId: tab.tabId,
      frameId: tab.frameId,
      loaderId: tab.loaderId,
      baseContextId,
      initScripts: tab.initScripts.slice(),
      bindings: tab.bindings.slice(),
    };
    newPort.postMessage(attach);
    if (tab.interceptFileChooser) {
      newPort.postMessage({ type: 'cdp', id: 0, frameId: tab.frameId, method: 'Page.setInterceptFileChooserDialog', params: { enabled: true } } satisfies HostToAgent);
    }

    for (const run of tab.readyQueue.splice(0)) run();
    if (tab.headed) syncUi();
    ensureHeartbeat();
  }

  window.addEventListener('message', handleWindowMessage);

  // --- Forward CDP call to a tab's Page Agent --------------------------------

  function targetFrameForParams(tab: Tab, params: Record<string, unknown>): string {
    if (typeof params.frameId === 'string' && params.frameId) return params.frameId;
    if (typeof params.objectId === 'string') {
      const dot = params.objectId.indexOf('.');
      if (dot > 0) return params.objectId.slice(0, dot);
    }
    if (typeof params.contextId === 'number') {
      const f = tab.contextToFrame.get(params.contextId);
      if (f) return f;
    }
    if (typeof params.executionContextId === 'number') {
      const f = tab.contextToFrame.get(params.executionContextId);
      if (f) return f;
    }
    return tab.frameId;
  }

  function callAgentCdp(tab: Tab, method: string, params: Record<string, unknown>): Promise<unknown> {
    if (tab.closed) return Promise.reject(new Error('Target closed'));
    if (tab.crashed) return Promise.reject(new Error('Target crashed'));
    return new Promise<unknown>((resolve, reject) => {
      const sendNow = (): void => {
        if (tab.closed) return reject(new Error('Target closed'));
        if (tab.crashed) return reject(new Error('Target crashed'));
        if (!tab.port) return reject(new Error('Page is not attached'));
        const id = nextAgentReqId++;
        tab.pendingCdp.set(id, { resolve, reject });
        const frameId = targetFrameForParams(tab, params);
        tab.port.postMessage({ type: 'cdp', id, frameId, method, params } satisfies HostToAgent);
      };
      if (tab.port) sendNow();
      else {
        tab.readyQueue.push(sendNow);
        if (!tab.pendingNav && tab.url === 'about:blank') {
          tab.initialStarted = true;
          void navigateTabInternal(tab, 'about:blank', true, { initialBlank: true });
        }
      }
    });
  }

  // --- CDP dispatcher --------------------------------------------------------

  async function dispatchCdp(session: CdpSession, cdpSessionId: string | undefined, method: string, params: Record<string, unknown>): Promise<unknown> {
    // Browser / Target domain commands work both at browser level and on a target session.
    switch (method) {
      case 'Browser.getVersion':
        return {
          protocolVersion: '1.3',
          product: session.headless ? 'HeadlessChrome/159.0.0.0' : 'Chrome/159.0.0.0',
          revision: '@h5box',
          userAgent: navigator.userAgent,
          jsVersion: '13.0',
        };

      case 'Browser.close': {
        const toClose = [...session.tabs];
        for (const t of toClose) closeTabInternal(t);
        session.closed = true;
        sessions.delete(session.id);
        setTimeout(() => sendKernel({ type: 'close', session: session.id }), 0);
        return {};
      }

      case 'Browser.setDownloadBehavior':
        return {};

      case 'Browser.getWindowForTarget': {
        const targetId = typeof params.targetId === 'string' ? params.targetId : undefined;
        const tab = (targetId ? tabsByTarget.get(targetId) : undefined) ?? (cdpSessionId ? tabsByCdpSession.get(cdpSessionId) : undefined);
        const w = tab?.viewport.width ?? DEFAULT_WIDTH;
        const h = tab?.viewport.height ?? DEFAULT_HEIGHT;
        return {
          windowId: tab?.windowId ?? 1,
          bounds: { left: 0, top: 0, width: w, height: h, windowState: 'normal' },
        };
      }

      case 'Browser.setWindowBounds': {
        const winId = Number(params.windowId ?? 0);
        const tab = tabsByWindow.get(winId) ?? (cdpSessionId ? tabsByCdpSession.get(cdpSessionId) : undefined);
        const bounds = params.bounds as { width?: number; height?: number } | undefined;
        if (tab && bounds) {
          if (typeof bounds.width === 'number' && bounds.width > 0) tab.viewport.width = bounds.width;
          if (typeof bounds.height === 'number' && bounds.height > 0) tab.viewport.height = bounds.height;
          if (!tab.headed) {
            tab.iframe.style.width = `${tab.viewport.width}px`;
            tab.iframe.style.height = `${tab.viewport.height}px`;
          }
          emitCdpEvent(tab.session, tab.cdpSessionId, 'Page.frameResized', {});
        }
        return {};
      }

      case 'Target.setAutoAttach': {
        if (!cdpSessionId) {
          session.autoAttach = Boolean(params.autoAttach);
          session.waitForDebuggerOnStart = Boolean(params.waitForDebuggerOnStart);
        }
        return {};
      }

      case 'Target.setDiscoverTargets':
        return {};

      case 'Target.createBrowserContext': {
        const browserContextId = `CTX-${nextContextNum++}`;
        session.contexts.add(browserContextId);
        return { browserContextId };
      }

      case 'Target.disposeBrowserContext': {
        const ctxId = String(params.browserContextId ?? '');
        session.contexts.delete(ctxId);
        for (const tab of [...session.tabs]) {
          if (tab.browserContextId === ctxId) closeTabInternal(tab);
        }
        return {};
      }

      case 'Target.createTarget': {
        const url = typeof params.url === 'string' && params.url ? params.url : 'about:blank';
        const browserContextId = typeof params.browserContextId === 'string' ? params.browserContextId : '';
        const deferStart = session.autoAttach && session.waitForDebuggerOnStart;
        const tab = await createTab({
          auto: true,
          headed: !session.headless,
          session,
          browserContextId,
          url,
          deferStart,
        });
        if (session.autoAttach) {
          const sid = `S-${nextCdpSessionNum++}`;
          tab.cdpSessionId = sid;
          tabsByCdpSession.set(sid, tab);
          emitCdpEvent(session, null, 'Target.attachedToTarget', {
            sessionId: sid,
            targetInfo: {
              targetId: tab.targetId,
              type: 'page',
              title: '',
              url: tab.initialUrl,
              attached: true,
              canAccessOpener: false,
              browserContextId,
            },
            waitingForDebugger: deferStart,
          });
        }
        return { targetId: tab.targetId };
      }

      case 'Target.closeTarget': {
        const tab = tabsByTarget.get(String(params.targetId ?? ''));
        if (tab) closeTabInternal(tab);
        return { success: true };
      }

      case 'Target.detachFromTarget': {
        const sid = typeof params.sessionId === 'string' ? params.sessionId : cdpSessionId;
        if (sid) {
          const tab = tabsByCdpSession.get(sid);
          if (tab) {
            tabsByCdpSession.delete(sid);
            tab.cdpSessionId = null;
            emitCdpEvent(session, null, 'Target.detachedFromTarget', { sessionId: sid, targetId: tab.targetId });
          }
        }
        return {};
      }
    }

    // Target-session methods
    const tab = cdpSessionId ? tabsByCdpSession.get(cdpSessionId) : undefined;
    if (!tab) throw new Error(`Unknown CDP session for ${method}`);
    if (tab.crashed) throw new Error('Target crashed');

    switch (method) {
      case 'Page.enable':
      case 'Runtime.enable':
      case 'Log.enable':
      case 'Network.enable':
      case 'Page.setLifecycleEventsEnabled':
      case 'Page.setFontFamilies':
      case 'Emulation.setFocusEmulationEnabled':
      case 'Emulation.setEmulatedMedia':
      case 'Emulation.setLocaleOverride':
      case 'Emulation.setUserAgentOverride':
      case 'Page.setBypassCSP':
      case 'Security.setIgnoreCertificateErrors':
      case 'Network.setExtraHTTPHeaders':
      case 'Network.setCacheDisabled':
        return {};

      case 'Page.setInterceptFileChooserDialog': {
        tab.interceptFileChooser = Boolean(params.enabled);
        if (tab.port) tab.port.postMessage({ type: 'cdp', id: 0, frameId: tab.frameId, method, params } satisfies HostToAgent);
        return {};
      }

      case 'Page.getFrameTree':
        return { frameTree: buildFrameTree(tab) };

      case 'Page.addScriptToEvaluateOnNewDocument': {
        const id = `init-${tab.initScripts.length + 1}`;
        const spec: InitScriptSpec = {
          id,
          source: String(params.source ?? ''),
          ...(typeof params.worldName === 'string' ? { worldName: params.worldName } : {}),
        };
        tab.initScripts.push(spec);
        if (tab.port) tab.port.postMessage({ type: 'setInitScripts', initScripts: tab.initScripts } satisfies HostToAgent);
        return { identifier: id };
      }

      case 'Page.removeScriptToEvaluateOnNewDocument': {
        const id = String(params.identifier ?? '');
        tab.initScripts = tab.initScripts.filter((s) => s.id !== id);
        if (tab.port) tab.port.postMessage({ type: 'setInitScripts', initScripts: tab.initScripts } satisfies HostToAgent);
        return {};
      }

      case 'Runtime.runIfWaitingForDebugger': {
        tab.waitingForDebugger = false;
        if (!tab.initialStarted) {
          tab.initialStarted = true;
          if (tab.initialUrl !== 'about:blank') {
            void navigateTabInternal(tab, tab.initialUrl, true);
          } else {
            // Defer loading /.blank/ briefly: Playwright almost always sends Page.navigate within a few ms,
            // and letting that be the iframe's first navigation avoids Chromium's DIP mid-commit src drop.
            tab.blankTimer = setTimeout(() => {
              tab.blankTimer = null;
              if (!tab.closed && !tab.pendingNav && !tab.port && tab.url === 'about:blank') {
                void navigateTabInternal(tab, 'about:blank', true, { initialBlank: true });
              }
            }, 150);
          }
        }
        return {};
      }

      case 'Page.navigate': {
        const url = String(params.url ?? 'about:blank');
        tab.initialStarted = true;
        return await navigateTabInternal(tab, url, true);
      }

      case 'Page.reload': {
        await navigateTabInternal(tab, tab.url, false, { reload: true });
        return {};
      }

      case 'Page.getNavigationHistory':
        return {
          currentIndex: Math.max(0, tab.historyIndex),
          entries: tab.history.map((e) => ({
            id: e.id,
            url: e.url,
            userTypedURL: e.url,
            title: e.title,
            transitionType: 'typed',
          })),
        };

      case 'Page.navigateToHistoryEntry': {
        const entryId = Number(params.entryId ?? -1);
        const idx = tab.history.findIndex((e) => e.id === entryId);
        if (idx < 0) throw new Error(`No history entry with id ${entryId}`);
        tab.historyIndex = idx;
        await navigateTabInternal(tab, tab.history[idx].url, false);
        return {};
      }

      case 'Emulation.setDeviceMetricsOverride': {
        const w = Number(params.width ?? 0);
        const h = Number(params.height ?? 0);
        if (w > 0 && h > 0) {
          tab.viewport.width = w;
          tab.viewport.height = h;
          if (!tab.headed) {
            tab.iframe.style.width = `${w}px`;
            tab.iframe.style.height = `${h}px`;
          }
          emitCdpEvent(tab.session, tab.cdpSessionId, 'Page.frameResized', {});
        }
        return {};
      }

      case 'Runtime.addBinding': {
        const name = String(params.name ?? '');
        const executionContextName = typeof params.executionContextName === 'string' ? params.executionContextName : undefined;
        if (name) tab.bindings.push({ name, executionContextName });
        return await callAgentCdp(tab, method, params);
      }

      case 'DOM.setFileInputFiles': {
        const rawFiles = Array.isArray(params.files) ? (params.files as string[]) : [];
        const filesData = await Promise.all(
          rawFiles.map(async (filePath) => {
            const bytes = await readBoxFile(filePath);
            const slash = filePath.lastIndexOf('/');
            const name = slash >= 0 ? filePath.slice(slash + 1) : filePath;
            return { name, bytes, type: guessMime(name) };
          }),
        );
        return await callAgentCdp(tab, method, { ...params, _filesData: filesData });
      }

      default:
        return await callAgentCdp(tab, method, params);
    }
  }

  // --- Kernel port handler ---------------------------------------------------

  async function onKernelMessage(msg: KernelToBrowser): Promise<void> {
    if (msg.type === 'file') {
      const waiter = fileWaiters.get(msg.id);
      if (!waiter) return;
      fileWaiters.delete(msg.id);
      if (msg.error || !msg.bytes) waiter.reject(new Error(msg.error || 'failed to read file'));
      else waiter.resolve(msg.bytes);
      return;
    }
    if (msg.type === 'open') {
      const parsed = parseChromeArgs(msg.argv);
      if (parsed.unknown.length > 0) {
        console.debug(`[h5box-browser] ignoring unknown chrome flags: ${parsed.unknown.join(' ')}`);
      }
      if (!env.boxId()) {
        sendKernel({
          type: 'error',
          session: msg.session,
          message: 'EOPNOTSUPP: portals are not enabled (call box.enablePortals() before launching the browser)',
        });
        return;
      }
      const linkCheck = env.canOpenLinks();
      if (!linkCheck.ok) {
        sendKernel({
          type: 'error',
          session: msg.session,
          message: `EACCES: ${linkCheck.reason ?? 'opening box pages is not allowed by the embedder'}`,
        });
        return;
      }
      if (!parsed.headless) {
        try {
          await env.openBrowserWindow();
          await waitForUi();
        } catch (err) {
          sendKernel({
            type: 'error',
            session: msg.session,
            message: String((err as Error)?.message ?? err),
          });
          return;
        }
      }
      const session: CdpSession = {
        id: msg.session,
        pid: msg.pid,
        headless: parsed.headless,
        autoAttach: false,
        waitForDebuggerOnStart: false,
        contexts: new Set(),
        tabs: new Set(),
        closed: false,
      };
      sessions.set(msg.session, session);
      sendKernel({ type: 'ready', session: msg.session });
      return;
    }
    if (msg.type === 'close') {
      const session = sessions.get(msg.session);
      if (!session) return;
      session.closed = true;
      sessions.delete(msg.session);
      for (const tab of [...session.tabs]) closeTabInternal(tab);
      return;
    }
    if (msg.type === 'msg') {
      const session = sessions.get(msg.session);
      if (!session || session.closed) return;
      let req: { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string };
      try {
        req = JSON.parse(msg.data) as typeof req;
      } catch {
        return;
      }
      const id = req.id;
      const method = req.method;
      if (typeof id !== 'number' || typeof method !== 'string') return;
      try {
        const result = await dispatchCdp(session, req.sessionId, method, req.params ?? {});
        const reply: Record<string, unknown> = { id, result: result ?? {} };
        if (req.sessionId) reply.sessionId = req.sessionId;
        sendCdp(session, reply);
      } catch (err) {
        const reply: Record<string, unknown> = {
          id,
          error: { code: -32000, message: String((err as Error)?.message ?? err) },
        };
        if (req.sessionId) reply.sessionId = req.sessionId;
        sendCdp(session, reply);
      }
    }
  }

  // --- Public BrowserHostApi -------------------------------------------------

  return {
    attachKernelPort(port: MessagePort): void {
      kernelPort?.close();
      kernelPort = port;
      port.onmessage = (ev: MessageEvent) => void onKernelMessage(ev.data as KernelToBrowser);
    },

    attachUi(sink: BrowserUiSink): { detach(): void; pendingAutomation: boolean } {
      const pendingAutomation = uiWaiters.length > 0;
      ui = sink;
      for (const resolve of uiWaiters.splice(0)) resolve();
      // Mount any existing headed tabs cleanly (only happens if none yet, or re-open).
      for (const tab of headedOrder) {
        if (tab.iframe.parentElement !== sink.stage) sink.stage.append(tab.iframe);
      }
      syncUi();
      return {
        pendingAutomation,
        detach: () => {
          if (ui !== sink) return;
          ui = null;
          // Closing the desktop browser window closes all headed tabs cleanly (user & headed automation).
          for (const tab of [...headedOrder]) closeTabInternal(tab);
        },
      };
    },

    async openUserTab(url = 'about:blank'): Promise<string> {
      const tab = await createTab({
        auto: false,
        headed: true,
        session: null,
        browserContextId: '',
        url,
      });
      return tab.tabId;
    },

    selectTab(tabId: string): void {
      if (!headedOrder.some((t) => t.tabId === tabId)) return;
      activeHeadedTabId = tabId;
      syncUi();
    },

    async navigateTab(tabId: string, url: string): Promise<void> {
      const tab = tabsById.get(tabId);
      if (!tab || tab.closed) return;
      await navigateTabInternal(tab, url, true);
    },

    goBack(tabId: string): void {
      const tab = tabsById.get(tabId);
      if (!tab || tab.closed || tab.historyIndex <= 0) return;
      tab.historyIndex--;
      void navigateTabInternal(tab, tab.history[tab.historyIndex].url, false);
    },

    goForward(tabId: string): void {
      const tab = tabsById.get(tabId);
      if (!tab || tab.closed || tab.historyIndex < 0 || tab.historyIndex >= tab.history.length - 1) return;
      tab.historyIndex++;
      void navigateTabInternal(tab, tab.history[tab.historyIndex].url, false);
    },

    reloadTab(tabId: string): void {
      const tab = tabsById.get(tabId);
      if (!tab || tab.closed) return;
      void navigateTabInternal(tab, tab.url, false, { reload: true });
    },

    closeTab(tabId: string): void {
      const tab = tabsById.get(tabId);
      if (tab) closeTabInternal(tab);
    },

    async captureActiveTabRgba(width: number, height: number): Promise<{ rgba: Uint8Array; width: number; height: number } | null> {
      const tab = headedOrder.find((t) => t.tabId === activeHeadedTabId);
      if (!tab || tab.closed || tab.crashed || !tab.port) return null;
      return new Promise((resolve) => {
        const id = nextAgentReqId++;
        const timer = setTimeout(() => {
          if (tab.pendingRgba.delete(id)) resolve(null);
        }, 4000);
        tab.pendingRgba.set(id, {
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v);
          },
        });
        tab.port!.postMessage({ type: 'captureRgba', id, width, height } satisfies HostToAgent);
      });
    },

    tabsSnapshot,

    close(): void {
      window.removeEventListener('message', handleWindowMessage);
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      for (const tab of [...tabsById.values()]) closeTabInternal(tab);
      for (const s of sessions.values()) s.closed = true;
      sessions.clear();
      for (const [, w] of fileWaiters) w.reject(new Error('browser host closed'));
      fileWaiters.clear();
      hiddenHost?.remove();
      hiddenHost = null;
      kernelPort?.close();
      kernelPort = null;
      ui = null;
    },
  };
}
