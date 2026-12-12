// Page Host (dist/browser.host.js): manages in-box browser contexts, tabs,
// Playwright CDP sessions over the kernel bridge (/run/h5box/browser), URL
// gating (box loopback HTTP via Portal only; about:blank locally; external
// URLs blocked with an explanation page), heartbeat hang/crash detection with
// origin-wide renderer recovery, and the live tab state displayed by the
// Desktop Browser App (src/display/browser.ts).

import type { PickAnswer } from '../display/pick.ts';
import { PORTAL_PREFIX } from '../portal/const.ts';
import type { PortalNetEvent } from '../portal/protocol.ts';
import { registerBrowserTab, type BrowserTabRegistration } from '../portal/tab.ts';
import {
  APP_CAPABILITIES,
  APP_PROTOCOL_VERSION,
  classifyBrowserUrl,
  parseChromeArgs,
  type AppDragRegion,
  type AppErrorCode,
  type AppMenuItem,
  type BrowserToKernel,
  type KernelToBrowser,
} from '../shared/browser.ts';
import { handedIfBlob } from '../shared/handoff.ts';
import {
  AGENT_ATTACH,
  AGENT_HELLO,
  type AgentAttachMessage,
  type AgentHelloMessage,
  type AgentToHost,
  type DroppedEntry,
  type HostToAgent,
  type InitScriptSpec,
} from './agent-protocol.ts';

const HEARTBEAT_INTERVAL_MS = 1500;
const HEARTBEAT_TIMEOUT_MS = 4500;
/** Timeout for a tab DOM capture (within DISPLAY_ANSWER_MS = 20 s and aligned with webwin.ts's 10 s budget). */
const CAPTURE_TIMEOUT_MS = 10_000;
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

export interface AppWindowSink {
  setTitle(title: string): void;
  close(): void;
}

export interface AppWindowLayout {
  x: number;
  y: number;
  width: number;
  height: number;
  state: string;
  hidden: boolean;
  focused: boolean;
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
  /** Opens a chromeless app window (pywebview / Electron) in the display; returns its window id. */
  openAppWindow?(opts: Record<string, unknown>): Promise<number>;
  /** Updates a display window's geometry, state, focus, or hidden flag. */
  updateWindow?(id: number, change: Record<string, unknown>): Promise<void>;
  /** Requests closing a display window. */
  closeWindow?(id: number): Promise<void>;
  /** Opens the desktop file chooser modal over a display window. */
  pickFile?(opts: Record<string, unknown>): Promise<PickAnswer>;
  /** Queries the current display output dimensions and scale. */
  displayInfo?(): Promise<{ width: number; height: number; scale: number }>;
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

const APP_ERROR_CODES = new Set<AppErrorCode>([
  'EINVAL',
  'ENOENT',
  'EACCES',
  'EOPNOTSUPP',
  'EBUSY',
  'EEXIST',
  'ECLOSED',
  'UNSUPPORTED_VERSION',
  'INVALID_HELLO',
  'NO_DISPLAY',
  'UNKNOWN_METHOD',
  'INTERNAL',
]);

class AppRpcError extends Error {
  readonly code: AppErrorCode;
  constructor(code: AppErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

function appErrorOf(err: unknown): { code: AppErrorCode; message: string } {
  const msg = String((err as Error)?.message ?? err ?? 'internal error');
  const rawCode = (err as { code?: unknown })?.code;
  if (typeof rawCode === 'string' && APP_ERROR_CODES.has(rawCode as AppErrorCode)) {
    return { code: rawCode as AppErrorCode, message: msg };
  }
  const m = msg.match(/^(EINVAL|ENOENT|EACCES|EOPNOTSUPP|EBUSY|EEXIST|ECLOSED|NO_DISPLAY):/);
  if (m && APP_ERROR_CODES.has(m[1] as AppErrorCode)) {
    return { code: m[1] as AppErrorCode, message: msg };
  }
  if (/Target closed|Window closed|disconnected/i.test(msg)) return { code: 'ECLOSED', message: msg };
  if (/has a modal window over it/i.test(msg)) return { code: 'EBUSY', message: msg };
  if (/no window \d+/i.test(msg)) return { code: 'ENOENT', message: msg };
  if (/display is not enabled|display on a page/i.test(msg)) return { code: 'NO_DISPLAY', message: msg };
  return { code: 'INTERNAL', message: msg };
}

const MENU_MAX_NODES = 256;
const MENU_MAX_DEPTH = 4;
const MENU_BAR_HEIGHT = 26;

function normalizeMenu(raw: unknown): AppMenuItem[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new AppRpcError('EINVAL', 'menu must be an array');
  let count = 0;
  const walk = (list: unknown[], depth: number): AppMenuItem[] => {
    if (depth > MENU_MAX_DEPTH) throw new AppRpcError('EINVAL', `menu nesting exceeds ${MENU_MAX_DEPTH}`);
    const out: AppMenuItem[] = [];
    for (const entry of list) {
      if (++count > MENU_MAX_NODES) throw new AppRpcError('EINVAL', `menu exceeds ${MENU_MAX_NODES} items`);
      if (!entry || typeof entry !== 'object') throw new AppRpcError('EINVAL', 'menu item must be an object');
      const o = entry as Record<string, unknown>;
      if (o.type === 'separator') {
        out.push({ type: 'separator' });
      } else if (o.type === 'action') {
        const id = typeof o.id === 'string' ? o.id : '';
        const title = typeof o.title === 'string' ? o.title : '';
        if (!id || !title) throw new AppRpcError('EINVAL', 'menu action requires non-empty id and title');
        out.push({ type: 'action', id, title, ...(o.disabled ? { disabled: true } : {}) });
      } else if (o.type === 'submenu') {
        const title = typeof o.title === 'string' ? o.title : '';
        if (!title || !Array.isArray(o.items)) throw new AppRpcError('EINVAL', 'menu submenu requires title and items array');
        out.push({ type: 'submenu', title, items: walk(o.items, depth + 1), ...(o.disabled ? { disabled: true } : {}) });
      } else {
        throw new AppRpcError('EINVAL', `unknown menu item type: ${String(o.type)}`);
      }
    }
    return out;
  };
  return walk(raw, 0);
}

function normalizeDragRegion(params: Record<string, unknown>, frameless: boolean): AppDragRegion | null {
  if (params.dragRegion === null || params.enabled === false) return null;
  if (params.dragRegion && typeof params.dragRegion === 'object') {
    const d = params.dragRegion as Record<string, unknown>;
    const easyDrag = Boolean(d.easyDrag);
    const selector = typeof d.selector === 'string' ? d.selector : frameless ? '.pywebview-drag-region' : '';
    const directOnly = Boolean(d.directOnly);
    if (!easyDrag && !selector) return null;
    return { easyDrag, ...(selector ? { selector } : {}), ...(directOnly ? { directOnly: true } : {}) };
  }
  const hasExplicit =
    'easyDrag' in params || 'dragSelector' in params || 'selector' in params || 'dragDirectOnly' in params || 'directOnly' in params;
  if (!frameless && !hasExplicit) return null;
  const easyDrag = Boolean(params.easyDrag);
  const rawSel = 'dragSelector' in params ? params.dragSelector : 'selector' in params ? params.selector : undefined;
  const selector = typeof rawSel === 'string' ? rawSel : frameless ? '.pywebview-drag-region' : '';
  const directOnly = Boolean(params.dragDirectOnly ?? params.directOnly);
  if (!easyDrag && !selector) return null;
  return { easyDrag, ...(selector ? { selector } : {}), ...(directOnly ? { directOnly: true } : {}) };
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
  captureActiveTabRgba(width: number, height: number, timeoutMs?: number, signal?: AbortSignal): Promise<{ rgba: Uint8Array; width: number; height: number } | null>;
  captureTabRgba(tabId: string, width: number, height: number, timeoutMs?: number, signal?: AbortSignal): Promise<{ rgba: Uint8Array; width: number; height: number } | null>;
  attachAppWindow(tabId: string, displayId: number, el: HTMLElement, sink: AppWindowSink): HTMLIFrameElement | null;
  syncAppWindow(tabId: string, layout: AppWindowLayout): void;
  detachAppWindow(tabId: string): void;
  dropOnAppWindow(tabId: string, files: DroppedEntry[], x: number, y: number): void;
  requestCloseAppWindow(displayId: number): void;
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

interface AppSession {
  id: number;
  pid: number;
  pids: number[];
  appId?: string;
  windows: Map<string, Tab>;
  closed: boolean;
}

interface AppDialogState {
  hostTab: string;
  session: AppSession;
  displayId: number | null;
  sink: AppWindowSink | null;
  kind: 'confirm' | 'info' | 'warning' | 'error';
  title: string;
  message: string;
  okLabel: string;
  cancelLabel: string;
  closed: boolean;
  finish: (ok: boolean) => void;
}

interface AppWindowState {
  uid: string;
  session: AppSession;
  displayId: number | null;
  sink: AppWindowSink | null;
  container: HTMLElement | null;
  pendingTitle: string | null;
  pendingClose: boolean;
  askClose: boolean;
  closingNotified: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  state: string;
  hidden: boolean;
  focused: boolean;
  initialUrl: string;
  initialNavStarted: boolean;
  mountWaiters: (() => void)[];
  dragRegion: AppDragRegion | null;
  drag: { startX: number; startY: number; scale: number; inFlight: boolean; pending: { x: number; y: number } | null; ended: boolean } | null;
  menu: AppMenuItem[];
  menuBarEl: HTMLElement | null;
  menuClose: (() => void) | null;
  pendingDrop: Promise<void> | null;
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
  app: AppWindowState | null;
  browserContextId: string;
  cdpSessionId: string | null;
  waitingForDebugger: boolean;
  initialUrl: string;
  initialStarted: boolean;
  blankTimer: ReturnType<typeof setTimeout> | null;
  /** The first document (/.blank/) is on its way: navigations wait for its hello, which steers it to the latest. */
  blankUnderWay: boolean;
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
  pendingRgba: Map<number, { resolve: (v: { rgba: Uint8Array; width: number; height: number } | null) => void; retry: () => void }>;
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
  let nextDialogNum = 1;
  let nextPingSeq = 1;
  let nextContextNum = 1;
  let lastDisplayScale = 1;

  const sessions = new Map<number, CdpSession>();
  const appSessions = new Map<number, AppSession>();
  const tabsById = new Map<string, Tab>();
  const tabsByTarget = new Map<string, Tab>();
  const tabsByCdpSession = new Map<string, Tab>();
  const tabsByWindow = new Map<number, Tab>();
  const appTabsByDisplayId = new Map<number, Tab>();
  const pendingDialogs = new Map<string, AppDialogState>();
  const headedOrder: Tab[] = [];
  let activeHeadedTabId: string | null = null;

  const fileWaiters = new Map<number, { resolve: (bytes: Uint8Array) => void; reject: (err: Error) => void }>();
  const dropWaiters = new Map<number, { resolve: (v: { dir: string; paths: string[] }) => void; reject: (err: Error) => void }>();
  const clipWaiters = new Map<number, { resolve: (text: string | null) => void; reject: (err: Error) => void }>();
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  // --- kernel bridge messaging -----------------------------------------------

  function sendKernel(msg: BrowserToKernel): void {
    kernelPort?.postMessage(msg);
  }

  function sendCdp(session: CdpSession, payload: Record<string, unknown>): void {
    if (session.closed) return;
    sendKernel({ type: 'send', session: session.id, data: JSON.stringify(payload) });
  }

  function sendApp(session: AppSession, payload: Record<string, unknown>): void {
    if (session.closed) return;
    sendKernel({ type: 'send', session: session.id, data: JSON.stringify(payload) });
  }

  function emitAppEvent(session: AppSession | null | undefined, event: string, params: Record<string, unknown>): void {
    if (!session || session.closed) return;
    sendApp(session, { event, params });
  }

  function emitCdpEvent(session: CdpSession | null, cdpSessionId: string | null, method: string, params: Record<string, unknown>): void {
    if (!session || session.closed) return;
    const msg: Record<string, unknown> = { method, params };
    if (cdpSessionId) msg.sessionId = cdpSessionId;
    sendCdp(session, msg);
  }

  function readBoxFile(path: string): Promise<Uint8Array> {
    if (!kernelPort) return Promise.reject(new AppRpcError('ECLOSED', 'browser bridge is not connected'));
    const id = nextFileReqId++;
    return new Promise<Uint8Array>((resolve, reject) => {
      fileWaiters.set(id, { resolve, reject });
      sendKernel({ type: 'readFile', id, path });
    });
  }

  function mountDropFiles(raw: DroppedEntry[]): Promise<{ dir: string; paths: string[] }> {
    if (!kernelPort) return Promise.reject(new AppRpcError('ECLOSED', 'browser bridge is not connected'));
    const id = nextFileReqId++;
    // Always re-wrap Blobs in this document via shared/handoff.ts before sending to the kernel worker.
    const files = raw.map((f) => ({ path: f.path, blob: f.blob ? handedIfBlob(f.blob) : null }));
    return new Promise<{ dir: string; paths: string[] }>((resolve, reject) => {
      dropWaiters.set(id, { resolve, reject });
      sendKernel({ type: 'mountDrop', id, files });
    });
  }

  function readBoxClipboard(): Promise<string | null> {
    if (!kernelPort) return Promise.reject(new AppRpcError('ECLOSED', 'browser bridge is not connected'));
    const id = nextFileReqId++;
    return new Promise<string | null>((resolve, reject) => {
      clipWaiters.set(id, { resolve, reject });
      sendKernel({ type: 'readClipboard', id });
    });
  }

  function writeBoxClipboard(text: string): Promise<void> {
    if (!kernelPort) return Promise.reject(new AppRpcError('ECLOSED', 'browser bridge is not connected'));
    const id = nextFileReqId++;
    return new Promise<void>((resolve, reject) => {
      clipWaiters.set(id, { resolve: () => resolve(), reject });
      sendKernel({ type: 'writeClipboard', id, text });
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
      for (const run of tab.readyQueue.splice(0)) run();
      // Remove every browser iframe from the DOM so Chromium terminates the wedged renderer process.
      tab.iframe.remove();
      if (tab.session && tab.cdpSessionId) {
        emitCdpEvent(tab.session, tab.cdpSessionId, 'Inspector.targetCrashed', {});
      }
      if (tab.app) {
        emitAppEvent(tab.app.session, 'app.crashed', { uid: tab.app.uid, reason: 'page unresponsive' });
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

  function createIframe(headed: boolean, viewport: { width: number; height: number }, detached = false): HTMLIFrameElement {
    const iframe = document.createElement('iframe');
    iframe.referrerPolicy = 'no-referrer';
    iframe.tabIndex = -1;
    if (detached) {
      Object.assign(iframe.style, {
        position: 'absolute',
        inset: '0',
        width: '100%',
        height: '100%',
        border: '0',
        display: 'block',
      });
      return iframe;
    }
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
    app?: AppWindowState | null;
    browserContextId: string;
    url: string;
    deferStart?: boolean;
  }): Promise<Tab> {
    const box = env.boxId();
    if (!box) throw new Error('EOPNOTSUPP: box.enablePortals() must be called before opening browser tabs');
    const tabId = `t${nextTabNum++}-${randomHex().slice(0, 6)}`;
    const targetId = randomHex();
    const windowId = nextWindowId++;
    const viewport = { width: opts.app?.width ?? DEFAULT_WIDTH, height: opts.app?.height ?? DEFAULT_HEIGHT };
    const iframe = createIframe(opts.headed, viewport, Boolean(opts.app));

    const tab: Tab = {
      tabId,
      targetId,
      frameId: targetId,
      windowId,
      auto: opts.auto,
      headed: opts.headed,
      session: opts.session,
      app: opts.app ?? null,
      browserContextId: opts.browserContextId,
      cdpSessionId: null,
      waitingForDebugger: Boolean(opts.deferStart),
      initialUrl: opts.url || 'about:blank',
      initialStarted: false,
      blankTimer: null,
      blankUnderWay: false,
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
      tab.blankUnderWay = false;
      tab.crashed = false;
      tab.unloading = false;
      if (tab.app?.container) {
        tab.iframe = createIframe(false, tab.viewport, true);
        tab.app.container.append(tab.iframe);
        applyMenuLayout(tab);
      } else {
        tab.iframe = createIframe(tab.headed, tab.viewport);
      }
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
    } else if (tab.blankUnderWay) {
      // The blank's hello steers it here (handleWindowMessage); setting the src as well could commit the page
      // twice, once from each. A blank that never says hello leaves it to the src after 2 s.
      tab.lastPortalUrl = portalUrl;
      const nav = tab.pendingNav;
      setTimeout(() => {
        if (tab.closed || !tab.blankUnderWay || tab.pendingNav !== nav) return;
        tab.blankUnderWay = false;
        tab.iframe.src = portalUrl;
      }, 2000);
    } else if (tab.port && !tab.unloading && tab.iframe.getAttribute('src') === portalUrl) {
      // Returning to the exact same iframe src attribute (e.g. Back after an in-frame link click):
      // delegate to location.assign inside the live agent so it always navigates cleanly.
      tab.lastPortalUrl = portalUrl;
      tab.port.postMessage({ type: 'navigate', url: portalUrl } satisfies HostToAgent);
    } else {
      tab.lastPortalUrl = portalUrl;
      tab.iframe.src = portalUrl;
      tab.blankUnderWay = opts?.initialBlank === true;
    }
    return { frameId: tab.frameId, loaderId };
  }

  function closeTabInternal(tab: Tab, fromDisplay = false): void {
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
    for (const run of tab.readyQueue.splice(0)) run();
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
    if (tab.app) {
      const app = tab.app;
      app.menuClose?.();
      app.menuClose = null;
      app.menuBarEl?.remove();
      app.menuBarEl = null;
      app.drag = null;
      for (const resolve of app.mountWaiters.splice(0)) resolve();
      if (app.displayId !== null) appTabsByDisplayId.delete(app.displayId);
      app.session.windows.delete(app.uid);
      if (!fromDisplay && app.displayId !== null) {
        if (app.sink) app.sink.close();
        else void env.closeWindow?.(app.displayId).catch(() => {});
      }
      emitAppEvent(app.session, 'app.closed', { uid: app.uid });
    }
    const idx = headedOrder.indexOf(tab);
    if (idx >= 0) {
      headedOrder.splice(idx, 1);
      syncUi();
    }
    ensureHeartbeat();
  }

  // --- Page Agent handshake & message handling -------------------------------

  function flushAppDrag(tab: Tab): void {
    const app = tab.app;
    const drag = app?.drag;
    if (!drag || drag.inFlight || !drag.pending || app.displayId === null || !env.updateWindow) return;
    const next = drag.pending;
    drag.pending = null;
    drag.inFlight = true;
    const scale = drag.scale || 1;
    void env
      .updateWindow(app.displayId, { x: Math.round(next.x) * scale, y: Math.round(next.y) * scale })
      .catch(() => {})
      .finally(() => {
        if (app.drag !== drag) return;
        drag.inFlight = false;
        if (drag.pending) flushAppDrag(tab);
        else if (drag.ended) app.drag = null;
      });
  }

  function handleAppDrop(tab: Tab, files: DroppedEntry[], x: number, y: number, notifySynthetic = false): void {
    const app = tab.app;
    if (!app || tab.closed || app.session.closed || !files.length) return;
    const prev = app.pendingDrop;
    const job = (async () => {
      if (prev) await prev.catch(() => {});
      if (tab.closed || app.session.closed) return;
      const mounted = await mountDropFiles(files);
      if (tab.closed || app.session.closed) return;
      emitAppEvent(app.session, 'app.filesDropped', { uid: app.uid, paths: mounted.paths, x, y });
      if (notifySynthetic && tab.port && !tab.closed) {
        const names = files
          .filter((f) => f.blob !== null)
          .map((f) => ({
            name: f.path.slice(f.path.lastIndexOf('/') + 1),
            type: f.blob?.type || 'application/octet-stream',
            size: f.blob?.size ?? 0,
          }));
        if (names.length) {
          tab.port.postMessage({ type: 'syntheticDrop', names, x, y } satisfies HostToAgent);
        }
      }
    })().catch(() => {});
    app.pendingDrop = job;
    void job.finally(() => {
      if (app.pendingDrop === job) app.pendingDrop = null;
    });
  }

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
      else if (tab.pendingNav || tab.unloading) pending.retry();
      else pending.resolve(null);
      return;
    }
    if (msg.type === 'appDragStart') {
      const app = tab.app;
      if (!app || app.displayId === null || app.state === 'maximized' || app.state === 'fullscreen') return;
      const drag = { startX: app.x, startY: app.y, scale: lastDisplayScale, inFlight: false, pending: null, ended: false };
      app.drag = drag;
      void env.displayInfo?.().then((info) => {
        if (info?.scale) {
          lastDisplayScale = info.scale;
          if (app.drag === drag) drag.scale = info.scale;
        }
      }, () => {});
      return;
    }
    if (msg.type === 'appDragMove') {
      const app = tab.app;
      if (!app?.drag || app.drag.ended || app.displayId === null) return;
      app.drag.pending = { x: app.drag.startX + msg.dx, y: app.drag.startY + msg.dy };
      flushAppDrag(tab);
      return;
    }
    if (msg.type === 'appDragEnd') {
      const app = tab.app;
      if (!app?.drag) return;
      app.drag.ended = true;
      flushAppDrag(tab);
      if (!app.drag.inFlight) app.drag = null;
      return;
    }
    if (msg.type === 'appDrop') {
      handleAppDrop(tab, msg.files, msg.x, msg.y, false);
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
        if (tab.app) emitAppEvent(tab.app.session, 'app.loaded', { uid: tab.app.uid, url: tab.url, title: tab.title });
      } else if (msg.method === 'Runtime.bindingCalled' && tab.app) {
        const app = tab.app;
        const payload = {
          uid: app.uid,
          name: String(msg.params.name ?? ''),
          payload: String(msg.params.payload ?? ''),
        };
        if (app.pendingDrop) {
          void app.pendingDrop.catch(() => {}).then(() => {
            if (!tab.closed && !app.session.closed) emitAppEvent(app.session, 'app.bindingCalled', payload);
          });
        } else {
          emitAppEvent(app.session, 'app.bindingCalled', payload);
        }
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
    tab.blankUnderWay = false;
    // A stale about:blank while a non-blank navigation is pending: the navigation came while the blank was
    // on its way and waited for it (navigateTabInternal), or Chromium dropped a mid-commit iframe.src
    // assignment under DIP. Steer the blank to pendingNav.portalUrl via location.assign.
    if (data.url === 'about:blank' && (tab.pendingNav ? tab.pendingNav.url !== 'about:blank' : tab.url !== 'about:blank')) {
      if (tab.pendingNav && tab.pendingNav.url !== 'about:blank') {
        newPort.postMessage({ type: 'navigate', url: tab.pendingNav.portalUrl } satisfies HostToAgent);
      }
      newPort.close();
      return;
    }

    // Tear down previous document's port & contexts; in-flight DOM captures retry on the new document.
    const retryRgba = [...tab.pendingRgba.values()];
    tab.pendingRgba.clear();
    if (tab.port) {
      tab.port.close();
      for (const [, p] of tab.pendingCdp) p.reject(new Error('Execution context was destroyed'));
      tab.pendingCdp.clear();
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
      dragRegion: tab.app?.dragRegion ?? null,
    };
    newPort.postMessage(attach);
    if (tab.interceptFileChooser) {
      newPort.postMessage({ type: 'cdp', id: 0, frameId: tab.frameId, method: 'Page.setInterceptFileChooserDialog', params: { enabled: true } } satisfies HostToAgent);
    }

    for (const p of retryRgba) p.retry();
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

  // --- App-mode (pywebview / Electron / webapp) RPC dispatch -----------------

  function appTabOf(session: AppSession, uid: unknown): Tab {
    const key = typeof uid === 'string' ? uid : '';
    const tab = session.windows.get(key);
    if (!tab || tab.closed || !tab.app) throw new AppRpcError('ENOENT', `No app window with uid "${key}"`);
    return tab;
  }

  function applyMenuLayout(tab: Tab): void {
    const app = tab.app;
    if (!app) return;
    const hasMenu = app.menu.length > 0;
    tab.iframe.style.top = hasMenu ? `${MENU_BAR_HEIGHT}px` : '0';
    tab.iframe.style.height = hasMenu ? `calc(100% - ${MENU_BAR_HEIGHT}px)` : '100%';
  }

  function renderMenuBar(tab: Tab): void {
    const app = tab.app;
    if (!app || !app.container) return;
    app.menuClose?.();
    app.menuClose = null;
    app.menuBarEl?.remove();
    app.menuBarEl = null;
    applyMenuLayout(tab);
    if (!app.menu.length) return;

    const container = app.container;
    const doc = container.ownerDocument;
    const bar = doc.createElement('div');
    bar.className = 'h5-app-ui h5-app-menubar';
    bar.setAttribute('role', 'menubar');
    Object.assign(bar.style, {
      position: 'absolute',
      top: '0',
      left: '0',
      right: '0',
      height: `${MENU_BAR_HEIGHT}px`,
      zIndex: '20',
      display: 'flex',
      alignItems: 'center',
      gap: '2px',
      padding: '0 4px',
      background: '#20242c',
      color: '#e6edf3',
      borderBottom: '1px solid #30363d',
      font: '12px/1 system-ui, sans-serif',
      boxSizing: 'border-box',
      userSelect: 'none',
    });

    let activeTopBtn: HTMLButtonElement | null = null;
    let activeBackdrop: HTMLElement | null = null;
    let activePanels: HTMLElement[] = [];

    const closePopup = (): void => {
      const rootNode = container.getRootNode() as Document | ShadowRoot;
      const hadFocus = activePanels.some((p) => p.contains(rootNode.activeElement));
      for (const p of activePanels) p.remove();
      activePanels = [];
      activeBackdrop?.remove();
      activeBackdrop = null;
      if (activeTopBtn) {
        activeTopBtn.style.background = 'transparent';
        activeTopBtn.setAttribute('aria-expanded', 'false');
        activeTopBtn = null;
      }
      doc.removeEventListener('keydown', onEsc, true);
      if (hadFocus && tab.app?.focused) tab.iframe.focus({ preventScroll: true });
    };

    const onEsc = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        closePopup();
      }
    };

    const buildPanel = (items: AppMenuItem[], left: number, top: number, depth: number): HTMLElement => {
      const panel = doc.createElement('div');
      panel.className = 'h5-app-ui h5-app-menu-popup';
      panel.setAttribute('role', 'menu');
      Object.assign(panel.style, {
        position: 'absolute',
        left: `${Math.max(2, left)}px`,
        top: `${top}px`,
        minWidth: '150px',
        maxWidth: '280px',
        padding: '4px 0',
        background: '#1e222a',
        color: '#e6edf3',
        border: '1px solid #363c46',
        borderRadius: '6px',
        boxShadow: '0 8px 24px rgba(0,0,0,0.45)',
        font: '12px/1.35 system-ui, sans-serif',
        zIndex: String(9992 + depth),
        userSelect: 'none',
      });

      const closeDeeper = (): void => {
        while (activePanels.length > depth + 1) activePanels.pop()?.remove();
      };

      for (const item of items) {
        if (item.type === 'separator') {
          const hr = doc.createElement('div');
          hr.setAttribute('role', 'separator');
          Object.assign(hr.style, { height: '1px', margin: '4px 8px', background: '#30363d' });
          panel.append(hr);
          continue;
        }
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'h5-app-ui';
        btn.setAttribute('role', 'menuitem');
        btn.disabled = Boolean(item.disabled);
        Object.assign(btn.style, {
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '12px',
          width: '100%',
          padding: '5px 12px',
          border: '0',
          background: 'transparent',
          color: item.disabled ? '#6e7681' : '#e6edf3',
          cursor: item.disabled ? 'default' : 'pointer',
          textAlign: 'left',
          font: 'inherit',
          whiteSpace: 'nowrap',
        });
        const label = doc.createElement('span');
        label.textContent = item.title;
        btn.append(label);

        if (item.type === 'submenu') {
          btn.setAttribute('aria-haspopup', 'menu');
          const arrow = doc.createElement('span');
          arrow.textContent = '▸';
          arrow.style.opacity = '0.7';
          btn.append(arrow);
          const openSub = (): void => {
            if (item.disabled) return;
            closeDeeper();
            const subLeft = panel.offsetLeft + panel.offsetWidth - 2;
            const subTop = panel.offsetTop + btn.offsetTop - 4;
            const subPanel = buildPanel(item.items, subLeft, subTop, depth + 1);
            activePanels.push(subPanel);
            container.append(subPanel);
            if (subPanel.offsetLeft + subPanel.offsetWidth > container.clientWidth - 2) {
              subPanel.style.left = `${Math.max(2, panel.offsetLeft - subPanel.offsetWidth + 2)}px`;
            }
          };
          btn.addEventListener('pointerenter', () => {
            if (!item.disabled) {
              btn.style.background = '#2f81f7';
              openSub();
            }
          });
          btn.addEventListener('pointerleave', () => {
            btn.style.background = 'transparent';
          });
          btn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            openSub();
          });
        } else {
          btn.dataset.menuId = item.id;
          btn.addEventListener('pointerenter', () => {
            closeDeeper();
            if (!item.disabled) btn.style.background = '#2f81f7';
          });
          btn.addEventListener('pointerleave', () => {
            btn.style.background = 'transparent';
          });
          btn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            if (item.disabled) return;
            closePopup();
            emitAppEvent(app.session, 'app.menuClicked', { uid: app.uid, id: item.id });
          });
        }
        panel.append(btn);
      }
      return panel;
    };

    const openTopMenu = (btn: HTMLButtonElement, items: AppMenuItem[]): void => {
      if (activeTopBtn === btn) {
        closePopup();
        return;
      }
      closePopup();
      const backdrop = doc.createElement('div');
      backdrop.className = 'h5-app-ui';
      Object.assign(backdrop.style, {
        position: 'absolute',
        inset: `${MENU_BAR_HEIGHT}px 0 0 0`,
        zIndex: '9990',
        background: 'transparent',
      });
      backdrop.addEventListener('pointerdown', (ev) => {
        ev.stopPropagation();
        closePopup();
      });
      activeBackdrop = backdrop;
      activeTopBtn = btn;
      btn.style.background = '#2f81f7';
      btn.setAttribute('aria-expanded', 'true');
      const panel = buildPanel(items, btn.offsetLeft, MENU_BAR_HEIGHT, 0);
      activePanels = [panel];
      container.append(backdrop, panel);
      doc.addEventListener('keydown', onEsc, true);
    };

    for (const item of app.menu) {
      if (item.type === 'separator') {
        const sep = doc.createElement('div');
        sep.setAttribute('role', 'separator');
        Object.assign(sep.style, { width: '1px', height: '14px', margin: '0 4px', background: '#363c46' });
        bar.append(sep);
        continue;
      }
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'h5-app-ui';
      btn.setAttribute('role', 'menuitem');
      btn.textContent = item.title;
      btn.disabled = Boolean(item.disabled);
      Object.assign(btn.style, {
        height: '20px',
        padding: '0 8px',
        border: '0',
        borderRadius: '4px',
        background: 'transparent',
        color: item.disabled ? '#6e7681' : '#e6edf3',
        cursor: item.disabled ? 'default' : 'pointer',
        font: 'inherit',
        whiteSpace: 'nowrap',
      });
      if (item.type === 'submenu') {
        btn.setAttribute('aria-haspopup', 'menu');
        btn.setAttribute('aria-expanded', 'false');
        btn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (!item.disabled) openTopMenu(btn, item.items);
        });
        btn.addEventListener('pointerenter', () => {
          if (activeTopBtn && activeTopBtn !== btn && !item.disabled) openTopMenu(btn, item.items);
          else if (!activeTopBtn && !item.disabled) btn.style.background = '#2b313c';
        });
        btn.addEventListener('pointerleave', () => {
          if (activeTopBtn !== btn) btn.style.background = 'transparent';
        });
      } else {
        btn.dataset.menuId = item.id;
        btn.addEventListener('pointerenter', () => {
          if (!item.disabled) btn.style.background = '#2b313c';
        });
        btn.addEventListener('pointerleave', () => {
          btn.style.background = 'transparent';
        });
        btn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (item.disabled) return;
          closePopup();
          emitAppEvent(app.session, 'app.menuClicked', { uid: app.uid, id: item.id });
        });
      }
      bar.append(btn);
    }

    app.menuBarEl = bar;
    app.menuClose = closePopup;
    container.append(bar);
  }

  function mountAppDialog(dlg: AppDialogState, el: HTMLElement, sink: AppWindowSink): void {
    dlg.sink = sink;
    const doc = el.ownerDocument;
    const root = doc.createElement('div');
    root.className = 'h5-app-ui h5-app-dialog';
    root.tabIndex = -1;
    root.setAttribute('role', 'alertdialog');
    root.setAttribute('aria-modal', 'true');
    root.setAttribute('aria-label', dlg.title);
    Object.assign(root.style, {
      position: 'absolute',
      inset: '0',
      display: 'flex',
      flexDirection: 'column',
      justifyContent: 'space-between',
      gap: '14px',
      padding: '16px',
      background: '#1e222a',
      color: '#e6edf3',
      font: '13px/1.45 system-ui, sans-serif',
      boxSizing: 'border-box',
      outline: 'none',
    });

    const body = doc.createElement('div');
    Object.assign(body.style, { display: 'flex', gap: '12px', alignItems: 'flex-start', flex: '1', minHeight: '0' });

    const badge = doc.createElement('div');
    const badgeMeta: Record<AppDialogState['kind'], { glyph: string; bg: string }> = {
      confirm: { glyph: '?', bg: '#2f81f7' },
      info: { glyph: 'i', bg: '#2f81f7' },
      warning: { glyph: '!', bg: '#d29922' },
      error: { glyph: '×', bg: '#f85149' },
    };
    const meta = badgeMeta[dlg.kind];
    badge.textContent = meta.glyph;
    badge.setAttribute('aria-hidden', 'true');
    Object.assign(badge.style, {
      flex: '0 0 28px',
      width: '28px',
      height: '28px',
      borderRadius: '50%',
      background: meta.bg,
      color: '#fff',
      display: 'grid',
      placeItems: 'center',
      fontWeight: '700',
      fontSize: '15px',
    });

    const msg = doc.createElement('div');
    msg.textContent = dlg.message;
    Object.assign(msg.style, { flex: '1', whiteSpace: 'pre-wrap', wordBreak: 'break-word', overflow: 'auto', maxHeight: '100%' });
    body.append(badge, msg);

    const row = doc.createElement('div');
    Object.assign(row.style, { display: 'flex', justifyContent: 'flex-end', gap: '8px', flexShrink: '0' });

    const mkBtn = (label: string, primary: boolean, action: 'ok' | 'cancel'): HTMLButtonElement => {
      const b = doc.createElement('button');
      b.type = 'button';
      b.className = 'h5-app-ui';
      b.textContent = label;
      b.dataset.dialogAction = action;
      if (primary) b.dataset.h5Default = '1';
      Object.assign(b.style, {
        minWidth: '72px',
        padding: '6px 14px',
        borderRadius: '6px',
        border: primary ? '0' : '1px solid #484f58',
        background: primary ? '#2f81f7' : '#262b35',
        color: '#fff',
        cursor: 'pointer',
        font: 'inherit',
      });
      b.addEventListener('click', (ev) => {
        ev.stopPropagation();
        dlg.finish(action === 'ok');
      });
      return b;
    };

    const cancelBtn = dlg.kind === 'confirm' ? mkBtn(dlg.cancelLabel, false, 'cancel') : null;
    const okBtn = mkBtn(dlg.okLabel, true, 'ok');
    if (cancelBtn) row.append(cancelBtn);
    row.append(okBtn);

    root.addEventListener('keydown', (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        dlg.finish(false);
      } else if (ev.key === 'Enter') {
        ev.preventDefault();
        ev.stopPropagation();
        dlg.finish(ev.target !== cancelBtn);
      }
    });

    root.append(body, row);
    el.append(root);
    okBtn.focus({ preventScroll: true });
  }

  async function openAppDialog(
    session: AppSession,
    ownerTab: Tab,
    opts: { kind: AppDialogState['kind']; title: string; message: string; okLabel?: string; cancelLabel?: string },
  ): Promise<boolean> {
    if (!env.openAppWindow) throw new AppRpcError('NO_DISPLAY', 'display does not support app windows');
    const hostTab = `dlg:${nextDialogNum++}`;
    const title = opts.title || (opts.kind === 'confirm' ? 'Confirm' : opts.kind === 'warning' ? 'Warning' : opts.kind === 'error' ? 'Error' : 'Message');
    const message = opts.message;
    const lines = Math.max(1, message.split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(l.length / 44)), 0));
    const width = 380;
    const height = Math.min(340, Math.max(148, 108 + lines * 20));
    const ownerDisplayId = ownerTab.app?.displayId ?? null;

    return await new Promise<boolean>((resolve, reject) => {
      const dlg: AppDialogState = {
        hostTab,
        session,
        displayId: null,
        sink: null,
        kind: opts.kind,
        title,
        message,
        okLabel: opts.okLabel || 'OK',
        cancelLabel: opts.cancelLabel || 'Cancel',
        closed: false,
        finish: (ok: boolean) => {
          if (dlg.closed) return;
          dlg.closed = true;
          pendingDialogs.delete(hostTab);
          if (dlg.sink) dlg.sink.close();
          else if (dlg.displayId !== null) void env.closeWindow?.(dlg.displayId).catch(() => {});
          resolve(ok);
        },
      };
      pendingDialogs.set(hostTab, dlg);
      void env
        .openAppWindow!({
          hostTab,
          pid: session.pid,
          pids: session.pids,
          appId: session.appId,
          title,
          width,
          height,
          resizable: false,
          ...(ownerDisplayId !== null ? { owner: ownerDisplayId } : {}),
          bg: '#1e222a',
        })
        .then(
          (displayId) => {
            if (dlg.closed) {
              void env.closeWindow?.(displayId).catch(() => {});
              return;
            }
            dlg.displayId = displayId;
          },
          (err) => {
            pendingDialogs.delete(hostTab);
            dlg.closed = true;
            reject(err);
          },
        );
    });
  }

  async function dispatchApp(session: AppSession, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    switch (method) {
      case 'app.getScreens': {
        const info = await env.displayInfo?.().catch(() => null);
        const scale = info?.scale ?? (window.devicePixelRatio || 1);
        lastDisplayScale = scale;
        const width = info ? Math.round(info.width / scale) : 1280;
        const height = info ? Math.round(info.height / scale) : 800;
        return { screens: [{ x: 0, y: 0, width, height, scale }] };
      }

      case 'app.listWindows': {
        const list: Record<string, unknown>[] = [];
        for (const tab of session.windows.values()) {
          if (tab.closed || !tab.app) continue;
          const a = tab.app;
          list.push({
            uid: a.uid,
            displayId: a.displayId,
            title: tab.title,
            url: tab.url,
            x: a.x,
            y: a.y,
            width: a.width,
            height: a.height,
            state: a.state,
            hidden: a.hidden,
            focused: a.focused,
          });
        }
        return { windows: list };
      }

      case 'app.createWindow': {
        if (!env.openAppWindow) throw new AppRpcError('NO_DISPLAY', 'display does not support app windows');
        const uid = typeof params.uid === 'string' && params.uid ? params.uid : `w${nextWindowId++}`;
        if (session.windows.has(uid)) throw new AppRpcError('EEXIST', `Window uid "${uid}" already exists`);
        const rawUrl = typeof params.url === 'string' && params.url ? params.url : 'about:blank';
        const width = typeof params.width === 'number' && params.width > 0 ? Math.round(params.width) : 800;
        const height = typeof params.height === 'number' && params.height > 0 ? Math.round(params.height) : 600;
        const x = typeof params.x === 'number' && Number.isFinite(params.x) ? Math.round(params.x) : 0;
        const y = typeof params.y === 'number' && Number.isFinite(params.y) ? Math.round(params.y) : 0;
        const title = typeof params.title === 'string' ? params.title : '';
        const frameless = Boolean(params.frameless);
        const hidden = Boolean(params.hidden);
        const minimized = Boolean(params.minimized);
        const maximized = Boolean(params.maximized);
        const fullscreen = Boolean(params.fullscreen);
        const askClose = Boolean(params.askClose);
        const menu = normalizeMenu(params.menu);
        const dragRegion = normalizeDragRegion(params, frameless);

        // Enforce embedder web.links gate upfront for box URLs before creating a desktop window.
        const classified = classifyBrowserUrl(rawUrl);
        if (classified.kind === 'box') {
          const check = await env.allowLink(classified.url, classified.port);
          if (!check.allowed) {
            throw new AppRpcError('EACCES', check.reason || 'blocked by embedder web.links policy');
          }
        }

        const appState: AppWindowState = {
          uid,
          session,
          displayId: null,
          sink: null,
          container: null,
          pendingTitle: null,
          pendingClose: false,
          askClose,
          closingNotified: false,
          x,
          y,
          width,
          height,
          state: minimized ? 'minimized' : fullscreen ? 'fullscreen' : maximized ? 'maximized' : 'normal',
          hidden,
          focused: params.focus !== false && !hidden && !minimized,
          initialUrl: rawUrl,
          initialNavStarted: false,
          mountWaiters: [],
          dragRegion,
          drag: null,
          menu,
          menuBarEl: null,
          menuClose: null,
          pendingDrop: null,
        };

        const tab = await createTab({
          auto: true,
          headed: false,
          session: null,
          app: appState,
          browserContextId: `app-${session.id}`,
          url: rawUrl,
          deferStart: true,
        });

        // Register any initial bindings / init scripts before the first navigation commits.
        if (Array.isArray(params.bindings)) {
          for (const b of params.bindings) {
            if (typeof b === 'string' && b) tab.bindings.push({ name: b });
          }
        }
        if (Array.isArray(params.initScripts)) {
          for (const src of params.initScripts) {
            if (typeof src === 'string' && src) {
              tab.initScripts.push({ id: String(nextAgentReqId++), source: src });
            }
          }
        }

        session.windows.set(uid, tab);
        const resolved = await resolvePortalUrl(tab, rawUrl);
        let displayId: number;
        try {
          displayId = await env.openAppWindow({
            hostTab: tab.tabId,
            pid: session.pid,
            pids: session.pids,
            appId: typeof params.appId === 'string' && params.appId ? params.appId : session.appId,
            title,
            url: resolved.logicalUrl,
            portalUrl: resolved.portalUrl,
            width,
            height,
            ...(typeof params.x === 'number' && Number.isFinite(params.x) ? { x } : {}),
            ...(typeof params.y === 'number' && Number.isFinite(params.y) ? { y } : {}),
            resizable: params.resizable !== false,
            decorated: !frameless,
            askClose,
            hidden,
            minimized,
            state: fullscreen ? 'fullscreen' : maximized ? 'maximized' : 'normal',
            focus: params.focus !== false,
            ...(typeof params.backgroundColor === 'string' ? { bg: params.backgroundColor } : {}),
          });
        } catch (err) {
          closeTabInternal(tab, true);
          throw err;
        }
        appState.displayId = displayId;
        appTabsByDisplayId.set(displayId, tab);

        // Wait for webwin.js to mount the iframe into its permanent container before navigating.
        if (!appState.sink && !tab.closed) {
          await new Promise<void>((resolve) => {
            const done = (): void => {
              clearTimeout(t);
              resolve();
            };
            const t = setTimeout(done, 5000);
            appState.mountWaiters.push(done);
          });
        }
        if (tab.closed) throw new AppRpcError('ECLOSED', 'Window closed during creation');

        emitAppEvent(session, 'app.shown', {
          uid,
          displayId,
          x: appState.x,
          y: appState.y,
          width: appState.width,
          height: appState.height,
        });
        return { uid, winId: tab.tabId, displayId, x: appState.x, y: appState.y, width: appState.width, height: appState.height };
      }

      case 'app.setMenu': {
        const tab = appTabOf(session, params.uid);
        const items = normalizeMenu('items' in params ? params.items : params.menu);
        tab.app!.menu = items;
        renderMenuBar(tab);
        return { ok: true };
      }

      case 'app.setDragRegion': {
        const tab = appTabOf(session, params.uid);
        const cfg = normalizeDragRegion(params, false);
        tab.app!.dragRegion = cfg;
        if (!cfg) tab.app!.drag = null;
        if (tab.port) tab.port.postMessage({ type: 'setDragRegion', config: cfg } satisfies HostToAgent);
        return { ok: true };
      }

      case 'app.loadUrl': {
        const tab = appTabOf(session, params.uid);
        const rawUrl = typeof params.url === 'string' ? params.url : 'about:blank';
        const classified = classifyBrowserUrl(rawUrl);
        if (classified.kind === 'box') {
          const check = await env.allowLink(classified.url, classified.port);
          if (!check.allowed) throw new AppRpcError('EACCES', check.reason || 'blocked by embedder web.links policy');
        }
        await navigateTabInternal(tab, rawUrl, true);
        return { ok: true };
      }

      case 'app.evaluateJs': {
        const tab = appTabOf(session, params.uid);
        const expression = String(params.script ?? '');
        const res = (await callAgentCdp(tab, 'Runtime.evaluate', {
          expression,
          returnByValue: true,
          awaitPromise: Boolean(params.awaitPromise),
        })) as { result?: { value?: unknown; type?: string; unserializableValue?: string }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
        if (res?.exceptionDetails) {
          return { exception: res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? 'Uncaught exception' };
        }
        return { value: res?.result?.value ?? null };
      }

      case 'app.addInitScript': {
        const tab = appTabOf(session, params.uid);
        const source = String(params.source ?? '');
        const identifier = String(nextAgentReqId++);
        tab.initScripts.push({ id: identifier, source });
        return { identifier };
      }

      case 'app.addBinding': {
        const tab = appTabOf(session, params.uid);
        const name = String(params.name ?? '');
        if (!name) throw new AppRpcError('EINVAL', 'binding name must be non-empty');
        tab.bindings.push({ name });
        if (tab.port) await callAgentCdp(tab, 'Runtime.addBinding', { name });
        return { ok: true };
      }

      case 'app.setTitle': {
        const tab = appTabOf(session, params.uid);
        const title = String(params.title ?? '');
        tab.title = title;
        if (tab.app!.sink) tab.app!.sink.setTitle(title);
        else tab.app!.pendingTitle = title;
        return { ok: true };
      }

      case 'app.resize': {
        const tab = appTabOf(session, params.uid);
        const id = tab.app!.displayId;
        const width = Number(params.width);
        const height = Number(params.height);
        if (!(width > 0) || !(height > 0)) throw new AppRpcError('EINVAL', 'width and height must be positive numbers');
        if (id !== null) {
          const info = await env.displayInfo?.().catch(() => null);
          const k = info?.scale ?? 1;
          lastDisplayScale = k;
          await env.updateWindow?.(id, { width: width * k, height: height * k });
        }
        return { ok: true };
      }

      case 'app.move': {
        const tab = appTabOf(session, params.uid);
        const id = tab.app!.displayId;
        const x = Number(params.x);
        const y = Number(params.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) throw new AppRpcError('EINVAL', 'x and y must be finite numbers');
        if (id !== null) {
          const info = await env.displayInfo?.().catch(() => null);
          const k = info?.scale ?? 1;
          lastDisplayScale = k;
          await env.updateWindow?.(id, { x: x * k, y: y * k });
        }
        return { ok: true };
      }

      case 'app.setState': {
        const tab = appTabOf(session, params.uid);
        const id = tab.app!.displayId;
        const state = String(params.state ?? 'normal');
        if (!['normal', 'minimized', 'maximized', 'fullscreen'].includes(state)) {
          throw new AppRpcError('EINVAL', `invalid window state "${state}"`);
        }
        if (id !== null) {
          await env.updateWindow?.(id, state === 'minimized' ? { state } : { state, focused: true });
        }
        return { ok: true };
      }

      case 'app.show': {
        const tab = appTabOf(session, params.uid);
        const id = tab.app!.displayId;
        if (id !== null) await env.updateWindow?.(id, { hidden: false, state: 'normal', focused: true });
        return { ok: true };
      }

      case 'app.hide': {
        const tab = appTabOf(session, params.uid);
        const id = tab.app!.displayId;
        if (id !== null) await env.updateWindow?.(id, { hidden: true });
        return { ok: true };
      }

      case 'app.focus': {
        const tab = appTabOf(session, params.uid);
        const id = tab.app!.displayId;
        if (id !== null) await env.updateWindow?.(id, { focused: true });
        return { ok: true };
      }

      case 'app.closeWindow': {
        const tab = appTabOf(session, params.uid);
        closeTabInternal(tab, false);
        return { ok: true };
      }

      case 'app.allowClose': {
        const tab = appTabOf(session, params.uid);
        tab.app!.closingNotified = false;
        if (params.allow) closeTabInternal(tab, false);
        return { ok: true };
      }

      case 'app.getBounds': {
        const tab = appTabOf(session, params.uid);
        const a = tab.app!;
        return { x: a.x, y: a.y, width: a.width, height: a.height, state: a.state, hidden: a.hidden, focused: a.focused, url: tab.url };
      }

      case 'app.getActiveWindow': {
        for (const [uid, tab] of session.windows) {
          if (!tab.closed && tab.app?.focused) return { uid };
        }
        return { uid: null };
      }

      case 'app.pickFile': {
        const tab = appTabOf(session, params.uid);
        if (!env.pickFile) throw new AppRpcError('EOPNOTSUPP', 'desktop file chooser is not available');
        const kind = params.kind === undefined ? 'open' : params.kind;
        if (kind !== 'open' && kind !== 'save' && kind !== 'folder') {
          throw new AppRpcError('EINVAL', `invalid pickFile kind "${String(kind)}"`);
        }
        const opts: Record<string, unknown> = {
          kind,
          ...(typeof params.multiple === 'boolean' ? { multiple: params.multiple } : {}),
          ...(typeof params.title === 'string' && params.title ? { title: params.title } : {}),
          ...(typeof params.acceptLabel === 'string' && params.acceptLabel ? { acceptLabel: params.acceptLabel } : {}),
          ...(typeof params.currentFolder === 'string' && params.currentFolder ? { currentFolder: params.currentFolder } : {}),
          ...(typeof params.currentName === 'string' && params.currentName ? { currentName: params.currentName } : {}),
          ...(Array.isArray(params.filters) ? { filters: params.filters } : {}),
          ...(tab.app!.displayId !== null ? { window: tab.app!.displayId } : {}),
          ...(session.appId ? { app: session.appId } : {}),
        };
        const ans = await env.pickFile(opts);
        return ans as unknown as Record<string, unknown>;
      }

      case 'app.confirmDialog': {
        const tab = appTabOf(session, params.uid);
        const ok = await openAppDialog(session, tab, {
          kind: 'confirm',
          title: String(params.title ?? ''),
          message: String(params.message ?? ''),
          okLabel: typeof params.okLabel === 'string' && params.okLabel ? params.okLabel : 'OK',
          cancelLabel: typeof params.cancelLabel === 'string' && params.cancelLabel ? params.cancelLabel : 'Cancel',
        });
        return { ok };
      }

      case 'app.messageDialog': {
        const tab = appTabOf(session, params.uid);
        const rawKind = params.kind === undefined ? 'info' : params.kind;
        if (rawKind !== 'info' && rawKind !== 'warning' && rawKind !== 'error') {
          throw new AppRpcError('EINVAL', `invalid messageDialog kind "${String(rawKind)}"`);
        }
        await openAppDialog(session, tab, {
          kind: rawKind,
          title: String(params.title ?? ''),
          message: String(params.message ?? ''),
          okLabel: typeof params.okLabel === 'string' && params.okLabel ? params.okLabel : 'OK',
        });
        return { ok: true };
      }

      case 'app.readClipboard': {
        const text = await readBoxClipboard();
        return { text };
      }

      case 'app.writeClipboard': {
        if (typeof params.text !== 'string') throw new AppRpcError('EINVAL', 'text must be a string');
        await writeBoxClipboard(params.text);
        return { ok: true };
      }

      case 'app.capturePage': {
        const tab = appTabOf(session, params.uid);
        const res = (await callAgentCdp(tab, 'Page.captureScreenshot', { format: 'png' })) as { data?: string };
        return { data: res?.data ?? '' };
      }

      default:
        throw new AppRpcError('UNKNOWN_METHOD', `Unknown app method "${method}"`);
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
    if (msg.type === 'mountedDrop') {
      const waiter = dropWaiters.get(msg.id);
      if (!waiter) return;
      dropWaiters.delete(msg.id);
      if (msg.error || !msg.dir || !msg.paths) waiter.reject(new Error(msg.error || 'failed to mount dropped files'));
      else waiter.resolve({ dir: msg.dir, paths: msg.paths });
      return;
    }
    if (msg.type === 'clipboard') {
      const waiter = clipWaiters.get(msg.id);
      if (!waiter) return;
      clipWaiters.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error));
      else waiter.resolve(typeof msg.text === 'string' ? msg.text : null);
      return;
    }
    if (msg.type === 'open') {
      if (!env.boxId()) {
        sendKernel({
          type: 'error',
          session: msg.session,
          code: 'EOPNOTSUPP',
          message: 'EOPNOTSUPP: portals are not enabled (call box.enablePortals() before launching the browser)',
        });
        return;
      }
      const linkCheck = env.canOpenLinks();
      if (!linkCheck.ok) {
        sendKernel({
          type: 'error',
          session: msg.session,
          code: 'EACCES',
          message: `EACCES: ${linkCheck.reason ?? 'opening box pages is not allowed by the embedder'}`,
        });
        return;
      }
      if (msg.mode === 'app') {
        const ver = msg.protocolVersion === undefined ? APP_PROTOCOL_VERSION : msg.protocolVersion;
        if (ver !== APP_PROTOCOL_VERSION) {
          sendKernel({
            type: 'error',
            session: msg.session,
            code: 'UNSUPPORTED_VERSION',
            message: `Unsupported app protocol version: ${String(ver)} (supported: [${APP_PROTOCOL_VERSION}])`,
            supportedVersions: [APP_PROTOCOL_VERSION],
          });
          return;
        }
        const appSession: AppSession = {
          id: msg.session,
          pid: msg.pid,
          pids: msg.pids?.length ? msg.pids : msg.pid ? [msg.pid] : [],
          appId: msg.appId,
          windows: new Map(),
          closed: false,
        };
        appSessions.set(msg.session, appSession);
        sendKernel({
          type: 'ready',
          session: msg.session,
          data: JSON.stringify({
            type: 'ready',
            protocolVersion: APP_PROTOCOL_VERSION,
            capabilities: APP_CAPABILITIES,
          }),
        });
        return;
      }
      const parsed = parseChromeArgs(msg.argv);
      if (parsed.unknown.length > 0) {
        console.debug(`[h5box-browser] ignoring unknown chrome flags: ${parsed.unknown.join(' ')}`);
      }
      if (!parsed.headless) {
        try {
          // Waiting before asking: the window may attach ahead of the answer, and then must see this session coming
          // (attachUi's pendingAutomation), or it opens a blank tab of its own before the session's.
          await Promise.all([waitForUi(), env.openBrowserWindow()]);
        } catch (err) {
          sendKernel({
            type: 'error',
            session: msg.session,
            message: String((err as Error)?.message ?? err),
          });
          return;
        }
        // `chrome <url>…` from a shell, as a running Chrome takes it: the pages open in the window's tabs, which stay when the
        // command ends. A page already open there is shown and reloaded, not opened twice.
        if (!parsed.pipe && parsed.urls.length > 0) {
          const href = (url: string): string => (URL.canParse(url) ? new URL(url).href : url);
          try {
            for (const url of parsed.urls) {
              // Its page, or the one on its way there.
              const open = headedOrder.find((t) => !t.auto && !t.closed && [t.url, t.pendingNav?.url].some((u) => u && href(u) === href(url)));
              if (!open) {
                await createTab({ auto: false, headed: true, session: null, browserContextId: '', url });
                continue;
              }
              activeHeadedTabId = open.tabId;
              syncUi();
              void navigateTabInternal(open, url, false, { reload: true });
            }
          } catch (err) {
            sendKernel({ type: 'error', session: msg.session, message: String((err as Error)?.message ?? err) });
            return;
          }
          sendKernel({ type: 'ready', session: msg.session });
          sendKernel({ type: 'close', session: msg.session });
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
      const appSession = appSessions.get(msg.session);
      if (appSession) {
        appSession.closed = true;
        appSessions.delete(msg.session);
        for (const dlg of [...pendingDialogs.values()]) {
          if (dlg.session === appSession) dlg.finish(false);
        }
        for (const tab of [...appSession.windows.values()]) closeTabInternal(tab, false);
        return;
      }
      const session = sessions.get(msg.session);
      if (!session) return;
      session.closed = true;
      sessions.delete(msg.session);
      for (const tab of [...session.tabs]) closeTabInternal(tab);
      return;
    }
    if (msg.type === 'msg') {
      const appSession = appSessions.get(msg.session);
      if (appSession) {
        if (appSession.closed) return;
        let req: { id?: number; method?: string; params?: Record<string, unknown> };
        try {
          req = JSON.parse(msg.data) as typeof req;
        } catch {
          return;
        }
        if (!req || typeof req !== 'object') return;
        const id = req.id;
        const method = req.method;
        if (typeof method !== 'string' || !method) {
          if (typeof id === 'number') {
            sendApp(appSession, { id, error: { code: 'EINVAL', message: 'missing method' } });
          }
          return;
        }
        const params = req.params && typeof req.params === 'object' ? req.params : {};
        try {
          const result = await dispatchApp(appSession, method, params);
          if (typeof id === 'number') sendApp(appSession, { id, result });
        } catch (err) {
          if (typeof id === 'number') {
            sendApp(appSession, { id, error: appErrorOf(err) });
          }
        }
        return;
      }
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

  function captureTabRgbaInternal(
    tab: Tab | undefined,
    width: number,
    height: number,
    timeoutMs = CAPTURE_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<{ rgba: Uint8Array; width: number; height: number } | null> {
    const budget = Math.min(CAPTURE_TIMEOUT_MS, timeoutMs);
    if (!tab || tab.closed || tab.crashed || !(budget > 0) || signal?.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      let settled = false;
      let activeId: number | null = null;
      let activePort: MessagePort | null = null;
      const finish = (v: { rgba: Uint8Array; width: number; height: number } | null, cancel = false): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (activeId !== null) {
          const id = activeId;
          const port = activePort;
          tab.pendingRgba.delete(id);
          activeId = null;
          activePort = null;
          if (cancel && port && tab.port === port && !tab.closed && !tab.crashed) {
            try {
              port.postMessage({ type: 'captureRgba-cancel', id } satisfies HostToAgent);
            } catch {
              // Ignore closed port.
            }
          }
        }
        const qIdx = tab.readyQueue.indexOf(sendNow);
        if (qIdx >= 0) tab.readyQueue.splice(qIdx, 1);
        resolve(v);
      };
      const onAbort = (): void => finish(null, true);
      const sendNow = (): void => {
        if (settled) return;
        if (tab.closed || tab.crashed || signal?.aborted) return finish(null);
        // Wait for the page agent to connect or finish an in-flight navigation instead of failing early.
        if (!tab.port || tab.pendingNav || tab.unloading) {
          activeId = null;
          activePort = null;
          if (!tab.readyQueue.includes(sendNow)) tab.readyQueue.push(sendNow);
          return;
        }
        const id = nextAgentReqId++;
        activeId = id;
        activePort = tab.port;
        tab.pendingRgba.set(id, { resolve: finish, retry: sendNow });
        tab.port.postMessage({ type: 'captureRgba', id, width, height } satisfies HostToAgent);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => finish(null, true), budget);
      sendNow();
    });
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

    captureActiveTabRgba(width: number, height: number, timeoutMs?: number, signal?: AbortSignal): Promise<{ rgba: Uint8Array; width: number; height: number } | null> {
      return captureTabRgbaInternal(headedOrder.find((t) => t.tabId === activeHeadedTabId), width, height, timeoutMs, signal);
    },

    captureTabRgba(tabId: string, width: number, height: number, timeoutMs?: number, signal?: AbortSignal): Promise<{ rgba: Uint8Array; width: number; height: number } | null> {
      return captureTabRgbaInternal(tabsById.get(tabId), width, height, timeoutMs, signal);
    },

    attachAppWindow(tabId: string, displayId: number, el: HTMLElement, sink: AppWindowSink): HTMLIFrameElement | null {
      const dlg = pendingDialogs.get(tabId);
      if (dlg) {
        dlg.displayId = displayId;
        mountAppDialog(dlg, el, sink);
        return null;
      }
      const tab = tabsById.get(tabId);
      if (!tab || tab.closed || !tab.app) return null;
      const app = tab.app;
      app.displayId = displayId;
      app.sink = sink;
      app.container = el;
      appTabsByDisplayId.set(displayId, tab);
      if (tab.iframe.parentElement !== el) el.append(tab.iframe);
      if (app.menu.length) renderMenuBar(tab);
      if (app.pendingTitle !== null) {
        sink.setTitle(app.pendingTitle);
        app.pendingTitle = null;
      }
      if (app.pendingClose) {
        app.pendingClose = false;
        sink.close();
        return tab.iframe;
      }
      if (!app.initialNavStarted) {
        app.initialNavStarted = true;
        void navigateTabInternal(tab, app.initialUrl, true, { initialBlank: app.initialUrl === 'about:blank' }).catch(() => {});
      }
      for (const resolve of app.mountWaiters.splice(0)) resolve();
      return tab.iframe;
    },

    syncAppWindow(tabId: string, layout: AppWindowLayout): void {
      const tab = tabsById.get(tabId);
      if (!tab || tab.closed || !tab.app) return;
      const a = tab.app;
      const resized = layout.width !== a.width || layout.height !== a.height;
      const moved = layout.x !== a.x || layout.y !== a.y;
      const stateChanged = layout.state !== a.state;
      const focusChanged = layout.focused !== a.focused;
      a.x = layout.x;
      a.y = layout.y;
      a.width = layout.width;
      a.height = layout.height;
      a.state = layout.state;
      a.hidden = layout.hidden;
      a.focused = layout.focused;
      tab.viewport.width = layout.width;
      tab.viewport.height = layout.height;
      if (resized) emitAppEvent(a.session, 'app.resized', { uid: a.uid, width: layout.width, height: layout.height });
      if (moved) emitAppEvent(a.session, 'app.moved', { uid: a.uid, x: layout.x, y: layout.y });
      if (stateChanged) emitAppEvent(a.session, 'app.stateChanged', { uid: a.uid, state: layout.state });
      if (focusChanged) emitAppEvent(a.session, layout.focused ? 'app.focused' : 'app.blurred', { uid: a.uid });
    },

    detachAppWindow(tabId: string): void {
      const dlg = pendingDialogs.get(tabId);
      if (dlg) {
        dlg.sink = null;
        dlg.finish(false);
        return;
      }
      const tab = tabsById.get(tabId);
      if (tab && !tab.closed) closeTabInternal(tab, true);
    },

    dropOnAppWindow(tabId: string, files: DroppedEntry[], x: number, y: number): void {
      const tab = tabsById.get(tabId);
      if (tab && !tab.closed && tab.app) handleAppDrop(tab, files, x, y, true);
    },

    requestCloseAppWindow(displayId: number): void {
      const tab = appTabsByDisplayId.get(displayId);
      if (!tab || tab.closed || !tab.app) return;
      const a = tab.app;
      if (a.session.closed) {
        closeTabInternal(tab, false);
        return;
      }
      if (a.closingNotified) return;
      a.closingNotified = true;
      emitAppEvent(a.session, 'app.closing', { uid: a.uid });
    },

    tabsSnapshot,

    close(): void {
      window.removeEventListener('message', handleWindowMessage);
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      for (const dlg of [...pendingDialogs.values()]) {
        dlg.sink = null;
        dlg.finish(false);
      }
      pendingDialogs.clear();
      for (const tab of [...tabsById.values()]) closeTabInternal(tab);
      for (const s of sessions.values()) s.closed = true;
      sessions.clear();
      for (const s of appSessions.values()) s.closed = true;
      appSessions.clear();
      appTabsByDisplayId.clear();
      for (const [, w] of fileWaiters) w.reject(new Error('browser host closed'));
      fileWaiters.clear();
      for (const [, w] of dropWaiters) w.reject(new Error('browser host closed'));
      dropWaiters.clear();
      for (const [, w] of clipWaiters) w.reject(new Error('browser host closed'));
      clipWaiters.clear();
      hiddenHost?.remove();
      hiddenHost = null;
      kernelPort?.close();
      kernelPort = null;
      ui = null;
    },
  };
}
