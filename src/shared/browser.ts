// Shared protocol and pure helpers for the in-box browser bridge (docs/browser.md).
//
// A fake Chromium executable in the box (`toolbox chrome`) connects to the
// kernel's Unix socket (/run/h5box/browser) and forwards NUL-delimited JSON
// frames over the MessagePort between the kernel worker and the Page Host
// (browser.host.js) running in the browser page or frame.

/** Unix socket path listened on by the kernel for fake Chromium and app-window clients. */
export const BROWSER_SOCKET = '/run/h5box/browser';
/** Maximum single message length accepted over the socket (32 MiB). */
export const BROWSER_MAX_MSG = 32 << 20;

/** Current public version of the `/run/h5box/browser` (`mode: 'app'`) protocol. */
export const APP_PROTOCOL_VERSION = 1;
/** Capabilities advertised by the Page Host in the `mode: 'app'` `ready` handshake frame. */
export const APP_CAPABILITIES = [
  'multiWindow',
  'frameless',
  'dragRegion',
  'menu',
  'fileDrop',
  'fileDialog',
  'messageDialog',
  'confirmDialog',
  'clipboard',
] as const;
export type AppCapability = (typeof APP_CAPABILITIES)[number];

/** Structured error codes returned in App Protocol v1 handshake and JSON-RPC error responses. */
export type AppErrorCode =
  | 'EINVAL'
  | 'ENOENT'
  | 'EACCES'
  | 'EOPNOTSUPP'
  | 'EBUSY'
  | 'EEXIST'
  | 'ECLOSED'
  | 'UNSUPPORTED_VERSION'
  | 'INVALID_HELLO'
  | 'NO_DISPLAY'
  | 'UNKNOWN_METHOD'
  | 'INTERNAL';

/** Menu bar item tree accepted by `app.createWindow({ menu })` and `app.setMenu`. */
export type AppMenuItem =
  | { type: 'action'; id: string; title: string; disabled?: boolean }
  | { type: 'submenu'; title: string; items: AppMenuItem[]; disabled?: boolean }
  | { type: 'separator' };

/** Drag region configuration for frameless or custom-titlebar app windows. */
export interface AppDragRegion {
  /** Allow dragging the window from any non-interactive point in the page. */
  easyDrag?: boolean;
  /** CSS selector marking draggable titlebar elements (default `.pywebview-drag-region`). */
  selector?: string;
  /** When true, only pointer presses directly on matching elements (not descendants) drag. */
  directOnly?: boolean;
}

/** Kernel -> Page Host messages over the browser bridge MessagePort. */
export type KernelToBrowser =
  | { type: 'open'; session: number; pid: number; pids?: number[]; mode?: 'cdp' | 'app'; protocolVersion?: unknown; appId?: string; argv: string[] }
  | { type: 'msg'; session: number; data: string }
  | { type: 'close'; session: number }
  | { type: 'file'; id: number; bytes?: Uint8Array; error?: string }
  | { type: 'mountedDrop'; id: number; dir?: string; paths?: string[]; error?: string }
  | { type: 'clipboard'; id: number; text?: string | null; error?: string };

/** Page Host -> Kernel messages over the browser bridge MessagePort. */
export type BrowserToKernel =
  | { type: 'ready'; session: number; data?: string }
  | { type: 'error'; session: number; code?: AppErrorCode; message: string; supportedVersions?: number[] }
  | { type: 'send'; session: number; data: string }
  | { type: 'close'; session: number }
  | { type: 'readFile'; id: number; path: string }
  | { type: 'mountDrop'; id: number; files: { path: string; blob: Blob | null }[] }
  | { type: 'readClipboard'; id: number }
  | { type: 'writeClipboard'; id: number; text: string };

/** Parsed Chromium command-line options relevant to h5box. */
export interface ParsedChromeArgs {
  headless: boolean;
  pipe: boolean;
  port: number | null;
  windowWidth: number | null;
  windowHeight: number | null;
  userDataDir: string | null;
  urls: string[];
  unknown: string[];
}

/** Known Chromium flags ignored cleanly (Playwright passes ~40 standard flags). */
const KNOWN_FLAGS = new Set([
  '--remote-debugging-pipe',
  '--headless',
  '--no-sandbox',
  '--no-first-run',
  '--no-default-browser-check',
  '--no-startup-window',
  '--no-service-autorun',
  '--no-pings',
  '--no-zygote',
  '--mute-audio',
  '--hide-scrollbars',
  '--allow-pre-commit-input',
  '--metrics-recording-only',
  '--use-mock-keychain',
  '--export-tagged-pdf',
  '--generate-pdf-document-outline',
  '--unsafely-disable-devtools-self-xss-warnings',
  '--edge-skip-compat-layer-relaunch',
  '--do-not-de-elevate',
  '--in-process-gpu',
  '--single-process',
  '--start-maximized',
  '--incognito',
  '--disable-gpu',
]);

const KNOWN_PREFIXES = [
  '--disable-',
  '--enable-',
  '--headless=',
  '--user-data-dir=',
  '--window-size=',
  '--window-position=',
  '--force-color-profile=',
  '--font-render-hinting=',
  '--password-store=',
  '--blink-settings=',
  '--remote-debugging-port=',
  '--remote-debugging-address=',
  '--lang=',
  '--user-agent=',
  '--proxy-server=',
  '--proxy-bypass-list=',
  '--use-gl=',
  '--use-angle=',
  '--ozone-platform=',
  '--js-flags=',
  '--v=',
];

/** Parses Chromium argv (excluding argv[0]) for the Page Host. */
export function parseChromeArgs(argv: readonly string[]): ParsedChromeArgs {
  let headless = false;
  let pipe = false;
  let port: number | null = null;
  let windowWidth: number | null = null;
  let windowHeight: number | null = null;
  let userDataDir: string | null = null;
  const urls: string[] = [];
  const unknown: string[] = [];

  for (const arg of argv) {
    if (!arg.startsWith('-')) {
      urls.push(arg);
      continue;
    }
    if (arg === '--remote-debugging-pipe') {
      pipe = true;
      continue;
    }
    if (arg === '--headless' || arg.startsWith('--headless=')) {
      headless = arg !== '--headless=false';
      continue;
    }
    if (arg.startsWith('--remote-debugging-port=')) {
      const n = Number(arg.slice('--remote-debugging-port='.length));
      port = Number.isInteger(n) && n >= 0 ? n : null;
      continue;
    }
    if (arg.startsWith('--user-data-dir=')) {
      userDataDir = arg.slice('--user-data-dir='.length);
      continue;
    }
    if (arg.startsWith('--window-size=')) {
      const m = /^(\d+),(\d+)$/.exec(arg.slice('--window-size='.length));
      if (m) {
        windowWidth = Number(m[1]);
        windowHeight = Number(m[2]);
      }
      continue;
    }
    if (KNOWN_FLAGS.has(arg) || KNOWN_PREFIXES.some((p) => arg.startsWith(p))) continue;
    unknown.push(arg);
  }

  return { headless, pipe, port, windowWidth, windowHeight, userDataDir, urls, unknown };
}

/** Classification of a URL requested in the in-box browser. */
export type BrowserUrl =
  | { kind: 'blank' }
  | { kind: 'box'; url: string; host: string; port: number; path: string }
  | { kind: 'blocked'; url: string; reason: string };

const BOX_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * Classifies `raw` for the in-box browser (same rule as web windows: only plain HTTP to the box's own loopback
 * servers is routed through the Portal; about:blank is handled locally; everything else is blocked without outbound
 * network requests).
 */
export function classifyBrowserUrl(raw: string): BrowserUrl {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'about:blank') return { kind: 'blank' };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { kind: 'blocked', url: trimmed, reason: 'invalid URL' };
  }
  if (url.protocol === 'about:' && url.pathname === 'blank') return { kind: 'blank' };
  if (url.protocol !== 'http:') {
    return { kind: 'blocked', url: url.href, reason: `only http://localhost:<port> services inside the box can be opened (got ${url.protocol})` };
  }
  const host = url.hostname.toLowerCase();
  if (!BOX_HOSTS.has(host)) {
    return { kind: 'blocked', url: url.href, reason: `external host "${host}" cannot be reached from the in-box browser` };
  }
  const port = url.port ? Number(url.port) : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { kind: 'blocked', url: url.href, reason: `invalid port in ${url.href}` };
  }
  const path = `${url.pathname || '/'}${url.search}${url.hash}`;
  return { kind: 'box', url: url.href, host, port, path };
}

/**
 * Relaxes a Content-Security-Policy header ONLY for automation-session tabs (docs/browser.md 第 0 段审过后定的 #3):
 * adds `'unsafe-eval'` and the page-agent script's SRI hash (`'sha256-...'`) to `script-src` (or `default-src` if
 * `script-src` is absent; plus the hash to `script-src-elem` if present). Every other directive is left untouched.
 * Multiple comma-separated policies are relaxed individually.
 */
export function relaxAutomationCsp(csp: string, agentHash: string): string {
  const hashToken = agentHash.startsWith("'") ? agentHash : `'${agentHash}'`;
  return csp
    .split(',')
    .map((policy) => relaxSinglePolicy(policy, hashToken))
    .join(', ');
}

function relaxSinglePolicy(policy: string, hashToken: string): string {
  const trimmed = policy.trim();
  if (!trimmed) return policy;
  const parts = trimmed.split(';').map((p) => p.trim()).filter(Boolean);
  const parsed = parts.map((part) => {
    const tokens = part.split(/\s+/);
    return { raw: part, name: tokens[0].toLowerCase(), origName: tokens[0], sources: tokens.slice(1) };
  });
  const firstIndex = (name: string): number => parsed.findIndex((d) => d.name === name);
  const patch = (idx: number, additions: readonly string[]): void => {
    if (idx < 0) return;
    const d = parsed[idx];
    const kept = d.sources.filter((s) => s.toLowerCase() !== "'none'");
    const lower = new Set(kept.map((s) => s.toLowerCase()));
    for (const add of additions) {
      if (!lower.has(add.toLowerCase())) {
        kept.push(add);
        lower.add(add.toLowerCase());
      }
    }
    d.sources = kept;
    d.raw = `${d.origName} ${kept.join(' ')}`;
  };
  const scriptIdx = firstIndex('script-src');
  const defaultIdx = firstIndex('default-src');
  const elemIdx = firstIndex('script-src-elem');
  const target = scriptIdx >= 0 ? scriptIdx : defaultIdx;
  if (target >= 0) patch(target, ["'unsafe-eval'", hashToken]);
  if (elemIdx >= 0) patch(elemIdx, [hashToken]);
  return parsed.map((d) => d.raw).join('; ');
}
