// Messages between the portal service worker, the page that owns a box and
// documents loaded through a portal.
//
//   service worker → every window:  OwnerQuery, with a MessagePort
//   owner → service worker, on it:  { type: 'owner' }; the port is then theirs
//   service worker → owner:         FetchOp | ConnectOp | { type: 'cancel' }
//   owner → service worker:         FetchReply
//
// A document asks for a connection with a ConnectRequest to the service
// worker and a MessagePort; the owner answers on that port (ConnectReply).
//
// The embedder's policy (PortalOptions.csp) is in the URL the worker is
// registered with (portalWorkerUrl): one per origin. A PolicyQuery with a
// MessagePort asks the worker which policy it adds (a Policy on the port);
// once activated, it tells every window the same (a Policy).

/** URL path prefix of portals: /__portal__/<box id>/<port>/<path>. */
export const PORTAL_PREFIX = '/__portal__/';
export const OWNER_QUERY = 'h5box-portal';
export const CONNECT_REQUEST = 'h5box-portal-connect';
/** Attribute of the script element that installs the WebSocket shim: the portal's name (portalName()). */
export const SHIM_ATTRIBUTE = 'data-h5box-portal';
/** Optional routing prefix override on the shim tag for browser/automation tabs (".auto/<tab>/<box>/<port>"). */
export const ROUTE_ATTRIBUTE = 'data-h5box-route';
/** Script loaded only in browser/automation tabs (dist/portal.agent.js), next to portal.sw.js. */
export const AGENT_SCRIPT = 'portal.agent.js';
/** Attribute on the injected portal.agent.js tag carrying tab metadata JSON. */
export const AGENT_ATTRIBUTE = 'data-h5box-agent';
/** Message type to register/unregister a browser or automation tab with the portal service worker. */
export const BROWSER_TAB_REGISTER = 'h5box-portal-browser-tab';

/**
 * What a portal of a box serves: a server's port. Its name is "<box id>/<port>": its address below PORTAL_PREFIX, the
 * shim's attribute, the service worker's remembered clients.
 */
export type Portal = { box: string; port: number };

/** The portal named at the start of `rest` (a URL path below PORTAL_PREFIX, or a portal's name), and the path after it ("/" if none). */
export function portalAt(rest: string): { portal: Portal; path: string } | null {
  const m = /^([^/]+)\/(\d+)(\/.*)?$/.exec(rest);
  if (!m) return null;
  return { portal: { box: m[1], port: Number(m[2]) }, path: m[3] ?? '/' };
}

export const portalName = (p: Portal): string => `${p.box}/${p.port}`;
/** The longest Content-Security-Policy the embedder may add to a box's portal responses (PortalOptions.csp). */
export const PORTAL_CSP_MAX = 4096;

/**
 * What is wrong with `csp` as the policy added to a box's portal responses (PortalOptions.csp), or null. It
 * must be one policy of printable ASCII: nothing that ends a header (CR, LF, NUL) or would let it take more
 * than its own place in the header list, where browsers split at commas and keep double quotes together.
 */
export function portalPolicyError(csp: unknown): string | null {
  if (typeof csp !== 'string') return `must be a string, not ${csp === null ? 'null' : typeof csp}`;
  if (!csp.trim()) return 'is empty';
  if (csp.length > PORTAL_CSP_MAX) return `is longer than ${PORTAL_CSP_MAX} characters`;
  const bad = /[^\x20-\x7e]|[,"]/.exec(csp);
  if (bad) return `has ${JSON.stringify(bad[0])} at ${bad.index}: one policy, of printable ASCII without commas or double quotes`;
  return null;
}

/** The query parameter of the portal service worker's URL that holds the embedder's policy (PortalOptions.csp). */
const POLICY_PARAM = 'csp';
/** The query parameter ("1") that has the worker isolate the portals' documents (PORTAL_ISOLATION). */
const ISOLATE_PARAM = 'isolate';
/**
 * The Document-Isolation-Policy of the portals' responses where the worker isolates them: a document of a box then
 * runs in a process of its own in Chromium (a loop in it leaves the embedder's page alone), where it would share the
 * embedder's page's (no frame) or a frame's that is same-site with it (docs/browser.md, 第 0 段：页面死循环).
 * Browsers without DIP ignore it.
 */
export const PORTAL_ISOLATION = 'isolate-and-credentialless';

/**
 * `script` (portal.sw.js) as the URL to register the portal service worker with: with `csp` in it, or with none; and
 * whether the worker isolates the portals' documents (PORTAL_ISOLATION).
 */
export function portalWorkerUrl(script: URL, csp: string | undefined, isolate = false): string {
  const url = new URL(script);
  url.searchParams.delete(POLICY_PARAM);
  url.searchParams.delete(ISOLATE_PARAM);
  if (csp !== undefined) url.searchParams.append(POLICY_PARAM, csp);
  if (isolate) url.searchParams.append(ISOLATE_PARAM, '1');
  return url.href;
}

/**
 * What the URL of a portal service worker (portalWorkerUrl) says: the policy (null: none), whether it isolates the
 * portals' documents, and the script's URL without either.
 */
export function portalWorkerPolicy(href: string): { csp: string | null; isolate: boolean; script: URL } {
  const script = new URL(href);
  const csp = script.searchParams.get(POLICY_PARAM) || null;
  const isolate = script.searchParams.get(ISOLATE_PARAM) === '1';
  script.searchParams.delete(POLICY_PARAM);
  script.searchParams.delete(ISOLATE_PARAM);
  return { csp, isolate, script };
}

/** The directives that decide whether a document may start a worker of a URL, a service worker too, in the order they apply. */
const WORKER_DIRECTIVES = ['worker-src', 'child-src', 'script-src', 'default-src'];
/** Sources that let in no script at a URL of the document's origin: blob: workers take the policy of the document. */
const NO_SCRIPT_URL = /^('none'|'unsafe-inline'|'unsafe-eval'|'wasm-unsafe-eval'|'unsafe-hashes'|'report-sample'|'inline-speculation-rules'|'nonce-[^']*'|'sha(256|384|512)-[^']*'|blob:|data:)$/i;

/**
 * What in `csp` (a valid PortalOptions.csp) lets a document under it register a service worker from a script of its
 * own origin, or null if nothing does. A page of the box that may could register the portal service worker again,
 * with another policy or none (docs/architecture.md, Portal: 信任模型). Directives fall back from worker-src to
 * child-src, script-src and default-src; 'strict-dynamic' lets in any script that no parser inserted; a host
 * source is taken to name the document's origin.
 */
export function portalPolicyLeak(csp: string): string | null {
  const directives = policyDirectives(csp);
  const name = WORKER_DIRECTIVES.find((d) => directives.has(d));
  if (!name) return `it has none of ${WORKER_DIRECTIVES.join(', ')}`;
  const lets = (directives.get(name) as string[]).filter((source) => !NO_SCRIPT_URL.test(source));
  return lets.length ? `${name} allows ${lets.join(' ')}` : null;
}

/** The directives of a policy, by lower-case name: the first of a name counts. */
function policyDirectives(csp: string): Map<string, string[]> {
  const directives = new Map<string, string[]>();
  for (const part of csp.split(';')) {
    const [name, ...sources] = part.trim().split(/\s+/);
    if (name && !directives.has(name.toLowerCase())) directives.set(name.toLowerCase(), sources);
  }
  return directives;
}

/** Sources that let in no script of the document's origin that a script of it adds (with its nonce): portal.capture.js. */
const NO_ADDED_SCRIPT = /^('none'|'unsafe-inline'|'unsafe-eval'|'wasm-unsafe-eval'|'unsafe-hashes'|'report-sample'|'inline-speculation-rules'|'sha(256|384|512)-[^']*'|blob:|data:)$/i;

/**
 * What in `csp` (a valid PortalOptions.csp) keeps a capture out of the portals' documents (null: nothing): the script
 * that draws (portal.capture.js, of their origin: script-src-elem, else script-src, else default-src must let it in,
 * as the shim) and the data: image it is drawn through (img-src, else default-src). A host source is taken to name
 * the documents' origin.
 */
export function capturePolicyError(csp: string): string | null {
  const directives = policyDirectives(csp);
  const [script, scriptSources] = (['script-src-elem', 'script-src', 'default-src'] as const).map((d) => [d, directives.get(d)] as const).find(([, s]) => s) ?? [];
  if (script && scriptSources && !scriptSources.some((s) => !NO_ADDED_SCRIPT.test(s))) return `${script} must allow 'self'`;
  const [image, imageSources] = (['img-src', 'default-src'] as const).map((d) => [d, directives.get(d)] as const).find(([, s]) => s) ?? [];
  if (image && imageSources && !imageSources.some((s) => s.toLowerCase() === 'data:')) return `${image} must allow data:`;
  return null;
}

export const POLICY_QUERY = 'h5box-portal-policy-query';
export const POLICY = 'h5box-portal-policy';

/** Comes with a MessagePort, on which the worker answers with a Policy. */
export interface PolicyQuery {
  type: typeof POLICY_QUERY;
}

/** The policy the portal service worker adds to every response it gives for a box (null: none). */
export interface Policy {
  type: typeof POLICY;
  csp: string | null;
  /** Whether it isolates the portals' documents (PORTAL_ISOLATION); omitted by a portal.sw.js older than h5box.js. */
  isolate?: boolean;
  /** It forwards capture requests (CaptureRequest); a portal.sw.js older than h5box.js says nothing of it. */
  capture?: true;
}

// --- capture: box.capturePortal() (docs/architecture.md, Portal: 截图) ---
//
//   embedder → document (window.postMessage):  CaptureMark, a one-time random mark: no request
//   document → that window:                     CaptureMarked: it holds the mark
//   owner → service worker, with a MessagePort: CaptureRequest
//   service worker → each window of the box (of the port), with a MessagePort of its own: CaptureQuery
//   the document holding the mark → on it:      { type: 'mine' } (any other: { type: 'not-mine' })
//   service worker → that document, on it:      CaptureOp, with the requester's MessagePort
//   document → requester, on that port:         CaptureReply
//
// Only the service worker hands a document a request: only pages of its origin can message it.

export const CAPTURE_MARK = 'h5box-portal-capture-mark';
export const CAPTURE_MARKED = 'h5box-portal-capture-marked';
export const CAPTURE_REQUEST = 'h5box-portal-capture';
export const CAPTURE_QUERY = 'h5box-portal-capture-query';
/** The script that draws a document (dist/portal.capture.js), next to portal.sw.js. */
export const CAPTURE_SCRIPT = 'portal.capture.js';
/** Where portal.capture.js leaves what it gives (Symbol.for), and the version of it that the shim of this build takes. */
export const CAPTURE_GLOBAL = 'h5box-portal-capture';
export const CAPTURE_VERSION = 1;
/** The image types a capture is encoded as. */
export const CAPTURE_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type CaptureType = (typeof CAPTURE_TYPES)[number];
/** The most device pixels a captured image has per side (a full page is cut there) and in all. */
export const CAPTURE_MAX_SIDE = 16384;
export const CAPTURE_MAX_PIXELS = 64 * 1024 * 1024;
/** The largest image a capture hands back (bytes). */
export const CAPTURE_MAX_BYTES = 64 * 1024 * 1024;
/** A mark: 32 hexadecimal digits. */
export const CAPTURE_MARK_PATTERN = /^[0-9a-f]{32}$/;

export interface CaptureMark {
  type: typeof CAPTURE_MARK | typeof CAPTURE_MARKED;
  mark: string;
}

/** What the document draws. */
export interface CaptureSettings {
  /** The whole document (to CAPTURE_MAX_SIDE), not the viewport at its scroll position. */
  fullPage: boolean;
  scale: number;
  type: CaptureType;
  /** JPEG and WebP: 0 to 1. */
  quality?: number;
  /** How long it waits once loaded; null: two frames. */
  delayMs: number | null;
  /** Optional explicit clip region in CSS pixels (used by CDP Page.captureScreenshot). */
  clip?: { x: number; y: number; width: number; height: number };
}

/** Comes with the requester's MessagePort, on which the document holding `mark` answers (CaptureReply). */
export interface CaptureRequest {
  type: typeof CAPTURE_REQUEST;
  box: string;
  /** The port of the documents asked; 0: any of the box's. */
  port: number;
  mark: string;
  settings: CaptureSettings;
}

/** Comes with a MessagePort of the service worker: the document holding `mark` answers { type: 'mine' }. */
export interface CaptureQuery {
  type: typeof CAPTURE_QUERY;
  mark: string;
}

/** On the port of a CaptureQuery, with the requester's MessagePort. */
export interface CaptureOp {
  type: 'capture';
  settings: CaptureSettings;
}

export type CaptureReply =
  /** `missing`: what could not be drawn (docs/architecture.md, Portal: 截图). */
  | { type: 'captured'; blob: Blob; missing: number }
  /** `code`: an errno name (EACCES, EOPNOTSUPP, EFBIG, ...). */
  | { type: 'error'; code: string; message: string };

/** What portal.capture.js leaves at Symbol.for(CAPTURE_GLOBAL). */
export interface CaptureScript {
  version: number;
  /** Draws this document once it has loaded, and answers on `reply` (CaptureReply), unless a { type: 'cancel' } came first. */
  capture(settings: CaptureSettings, reply: MessagePort): void;
}

export interface OwnerQuery {
  type: typeof OWNER_QUERY;
  box: string;
}

export interface PlainRequest {
  method: string;
  path: string;
  headers: [string, string][];
  body: Uint8Array | null;
}

export interface FetchOp {
  type: 'fetch';
  port: number;
  request: PlainRequest;
}

/** Comes with the requesting document's MessagePort, which receives a ConnectReply. */
export interface ConnectOp {
  type: 'connect';
  port: number;
  /** A Web Lock the document holds while it uses the connection (see ConnectRequest). */
  lock: string;
}

export type FetchReply =
  | {
      type: 'response';
      status: number;
      statusText: string;
      /** The server's, as it sent them (the worker adds the embedder's policy, PortalOptions.csp). */
      headers: [string, string][];
      /** A transferred stream; the whole body where streams cannot be transferred. */
      body: ReadableStream<Uint8Array> | Uint8Array;
    }
  | { type: 'error'; message: string };

export interface ConnectRequest {
  type: typeof CONNECT_REQUEST;
  box: string;
  port: number;
  /**
   * The name of a Web Lock the document holds for as long as it uses the
   * connection. The browser releases it when the document goes away, closed
   * or not, which is how the owner learns to close the connection.
   */
  lock: string;
}

export type ConnectReply =
  | { type: 'connected'; readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> }
  | { type: 'error'; message: string };

// --- browser / automation tabs (docs/browser.md) ---

export type BrowserTabRegister =
  | { type: typeof BROWSER_TAB_REGISTER; op: 'add'; tabId: string; box: string; auto: boolean; agentHash?: string }
  | { type: typeof BROWSER_TAB_REGISTER; op: 'remove'; tabId: string };

export type PortalNetEvent =
  | {
      type: 'net-req';
      tabId: string;
      requestId: string;
      url: string;
      method: string;
      headers: [string, string][];
      resourceType: string;
      isNav: boolean;
      timestamp: number;
      wallTime: number;
    }
  | {
      type: 'net-res';
      tabId: string;
      requestId: string;
      url: string;
      status: number;
      statusText: string;
      headers: [string, string][];
      mimeType: string;
      timestamp: number;
    }
  | { type: 'net-done'; tabId: string; requestId: string; encodedDataLength: number; timestamp: number }
  | { type: 'net-fail'; tabId: string; requestId: string; errorText: string; timestamp: number };

