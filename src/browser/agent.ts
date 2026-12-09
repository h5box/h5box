// Page Agent (dist/portal.agent.js): injected by the portal service worker ONLY
// into registered browser/automation tab documents (and their same-origin child
// iframes). Talks to the Page Host (src/browser/host.ts) over a MessageChannel
// transferred via window.parent.postMessage, so it works across DIP / site
// isolation without requiring direct DOM access from the host page.

import { AGENT_ATTRIBUTE, CAPTURE_GLOBAL, CAPTURE_VERSION, PORTAL_PREFIX } from '../portal/const.ts';
import type { CaptureReply, CaptureScript, CaptureSettings } from '../portal/protocol.ts';
import type { AppDragRegion } from '../shared/browser.ts';
import {
  AGENT_ATTACH,
  AGENT_GLOBAL,
  AGENT_HELLO,
  collectDroppedFiles,
  type AgentAttachMessage,
  type AgentHelloMessage,
  type AgentScriptMeta,
  type AgentToHost,
  type HostToAgent,
  type InitScriptSpec,
} from './agent-protocol.ts';

interface RemoteObj {
  type: 'undefined' | 'object' | 'boolean' | 'number' | 'string' | 'symbol' | 'function' | 'bigint';
  subtype?: string;
  className?: string;
  value?: unknown;
  unserializableValue?: string;
  description?: string;
  objectId?: string;
}

interface ExecContext {
  id: number;
  name: string;
  isDefault: boolean;
  objects: Map<string, unknown>;
  groups: Map<string, Set<string>>;
  bindings: Map<string, (payload: unknown) => void>;
}

interface ParentAgentApi {
  attachChild(
    childWin: Window,
    info: { url: string; name: string; loaderId: string },
    onMsg: (msg: HostToAgent) => void,
  ): {
    frameId: string;
    post(msg: AgentToHost): void;
    detach(): void;
  };
  frameIdOf(win: Window): string | null;
}

const PORTAL_PATH_RE = new RegExp(`^${PORTAL_PREFIX}(?:\\.(?:auto|tab)\\/[^/]+\\/[^/]+\\/(?:\\.blank|\\.blocked|\\d+)|[^/]+\\/\\d+)`);
const TEXT_INPUT_TYPES = new Set(['', 'text', 'search', 'url', 'tel', 'password', 'email', 'number']);

function randomId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out.toUpperCase();
}

function nowSec(): number {
  return performance.now() / 1000;
}

function wallMs(): number {
  return Date.now(); // wall clock: CDP Runtime.consoleAPICalled / exceptionThrown timestamp
}

function startAgent(): void {
  const scriptEl = document.currentScript as HTMLScriptElement | null;
  const rawMeta = scriptEl?.getAttribute(AGENT_ATTRIBUTE);
  if (!rawMeta) return;
  let meta: AgentScriptMeta;
  try {
    meta = JSON.parse(rawMeta) as AgentScriptMeta;
  } catch {
    return;
  }
  const scriptNonce = scriptEl?.nonce || '';
  let loaderId = randomId();

  // Programs running on h5box's Node.js runtime (src/nodejs/bindings/awaits.ts, esm.ts) rewrite `await` and
  // direct/indirect `eval` into calls to `__h5box_ac`, `__h5box_eval`, and `__h5box_ie`. When Playwright serializes
  // async or eval-calling callbacks via Function.prototype.toString() and runs them in an automation tab, expose
  // non-enumerable pass-through shims so those serialized functions run transparently in the browser page.
  if (meta.auto) {
    const g = globalThis as Record<string, unknown>;
    if (!('__h5box_ac' in g)) {
      Object.defineProperty(g, '__h5box_ac', {
        value: Object.freeze({
          c: (): unknown => undefined,
          r: (value: unknown): unknown => value,
          s: (): void => {},
        }),
        configurable: true,
      });
    }
    if (!('__h5box_eval' in g)) {
      Object.defineProperty(g, '__h5box_eval', { value: (code: unknown): unknown => code, configurable: true });
    }
    if (!('__h5box_ie' in g)) {
      Object.defineProperty(g, '__h5box_ie', { value: (fn: unknown): unknown => fn, configurable: true });
    }
  }

  // Track the last element focused inside this tab: in cross-site frame mode, the embedder's
  // keyboard guard (watchKeyboard) blurs the frame iframe whenever a headless page calls
  // element.focus() while the keyboard belongs to the embedder, which resets document.activeElement
  // to <body>. Keeping lastFocused ensures Input.insertText and Input.dispatchKeyEvent still
  // reach the element Playwright just focused via injected.fill() / injected.focusNode().
  let lastFocused: Element | null = null;
  document.addEventListener(
    'focusin',
    (ev) => {
      if (ev.target instanceof Element) lastFocused = ev.target;
    },
    true,
  );
  if (meta.auto) {
    const origFocus = HTMLElement.prototype.focus;
    HTMLElement.prototype.focus = function (this: HTMLElement, options?: FocusOptions): void {
      lastFocused = this;
      origFocus.call(this, options);
    };
    const origBlur = HTMLElement.prototype.blur;
    HTMLElement.prototype.blur = function (this: HTMLElement): void {
      if (lastFocused === this) lastFocused = null;
      origBlur.call(this);
    };
  }

  function activeTarget(): Element | null {
    const a = document.activeElement;
    if (a && a !== document.body && a !== document.documentElement) return a;
    if (lastFocused?.isConnected) return lastFocused;
    return a ?? document.body ?? document.documentElement;
  }

  function logicalUrl(): string {
    if (meta.local === 'blank') return 'about:blank';
    if (meta.local === 'blocked') {
      return new URLSearchParams(location.search).get('u') || 'about:blank';
    }
    const stripped = location.pathname.replace(PORTAL_PATH_RE, '') || '/';
    return `http://localhost:${meta.port}${stripped}${location.search}${location.hash}`;
  }

  function originOfLogical(): string {
    if (meta.local) return '://';
    return `http://localhost:${meta.port}`;
  }

  // --- state -----------------------------------------------------------------

  let frameId = '';
  let baseContextId = 1;
  let nextContextOffset = 1;
  let nextObjectSeq = 1;
  let nextExceptionId = 1;
  let nextChildSeq = 1;
  let attached = false;
  let port: MessagePort | null = null;
  let parentLink: { frameId: string; post(msg: AgentToHost): void; detach(): void } | null = null;
  let initScripts: InitScriptSpec[] = [];
  let savedBindings: { name: string; executionContextName?: string }[] = [];

  const contexts = new Map<number, ExecContext>();
  const worldByName = new Map<string, ExecContext>();
  const objectToContext = new Map<string, ExecContext>();
  const nodeToBackendId = new WeakMap<Node, number>();
  const backendIdToNode = new Map<number, Node>();
  let nextBackendNodeId = 1;

  const children = new Map<string, { win: Window; onMsg: (msg: HostToAgent) => void }>();
  const childWinToId = new WeakMap<Window, string>();
  const pendingChildren: (() => void)[] = [];
  let interceptFileChooser = false;

  const pendingEvents: { method: string; params: Record<string, unknown>; needsDefaultCtx?: boolean }[] = [];
  let domContentFired = false;
  let loadFired = false;
  let lastUrl = logicalUrl();
  let lastTitle = document.title;

  function sendToHost(msg: AgentToHost, transfer?: Transferable[]): void {
    if (parentLink) {
      parentLink.post(msg);
    } else if (port) {
      if (transfer?.length) port.postMessage(msg, transfer);
      else port.postMessage(msg);
    }
  }

  function emitCdp(method: string, params: Record<string, unknown>, needsDefaultCtx = false): void {
    if (!attached) {
      pendingEvents.push({ method, params, needsDefaultCtx });
      return;
    }
    sendToHost({ type: 'cdp-evt', method, params });
  }

  // --- backendNodeId registry ------------------------------------------------

  function getBackendNodeId(node: Node): number {
    let id = nodeToBackendId.get(node);
    if (!id) {
      id = nextBackendNodeId++;
      nodeToBackendId.set(node, id);
      backendIdToNode.set(id, node);
    }
    return id;
  }

  // --- RemoteObject serialization --------------------------------------------

  function registerObject(ctx: ExecContext, value: unknown, group?: string): string {
    const id = `${frameId}.${ctx.id}.${nextObjectSeq++}`;
    ctx.objects.set(id, value);
    objectToContext.set(id, ctx);
    if (group) {
      let set = ctx.groups.get(group);
      if (!set) {
        set = new Set();
        ctx.groups.set(group, set);
      }
      set.add(id);
    }
    return id;
  }

  function resolveObject(objectId: string): { ctx: ExecContext; value: unknown } | null {
    const ctx = objectToContext.get(objectId);
    if (!ctx || !ctx.objects.has(objectId)) return null;
    return { ctx, value: ctx.objects.get(objectId) };
  }

  function describeNodeBrief(node: Node): string {
    if (node.nodeType === 1) {
      const el = node as Element;
      let s = el.localName || el.nodeName.toLowerCase();
      if (el.id) s += `#${el.id}`;
      else if (typeof el.className === 'string' && el.className.trim()) {
        s += '.' + el.className.trim().split(/\s+/).join('.');
      }
      return s;
    }
    return node.nodeName;
  }

  function toRemoteObject(ctx: ExecContext, value: unknown, returnByValue = false, group?: string): RemoteObj {
    if (value === undefined) return { type: 'undefined' };
    if (value === null) return { type: 'object', subtype: 'null', value: null };
    const t = typeof value;
    if (t === 'boolean') return { type: 'boolean', value };
    if (t === 'string') return { type: 'string', value };
    if (t === 'number') {
      if (Number.isNaN(value)) return { type: 'number', unserializableValue: 'NaN', description: 'NaN' };
      if (Object.is(value, -0)) return { type: 'number', unserializableValue: '-0', description: '-0' };
      if (value === Infinity) return { type: 'number', unserializableValue: 'Infinity', description: 'Infinity' };
      if (value === -Infinity) return { type: 'number', unserializableValue: '-Infinity', description: '-Infinity' };
      return { type: 'number', value, description: String(value) };
    }
    if (t === 'bigint') {
      const s = `${value}n`;
      return { type: 'bigint', unserializableValue: s, description: s };
    }
    if (t === 'symbol') {
      return { type: 'symbol', description: String(value), objectId: registerObject(ctx, value, group) };
    }
    if (t === 'function') {
      if (returnByValue) return { type: 'undefined' };
      const fn = value as (...a: unknown[]) => unknown;
      return {
        type: 'function',
        className: 'Function',
        description: Function.prototype.toString.call(fn).slice(0, 200),
        objectId: registerObject(ctx, value, group),
      };
    }

    // Object
    if (returnByValue) {
      try {
        const cloned = JSON.parse(JSON.stringify(value));
        return { type: 'object', value: cloned };
      } catch {
        throw new Error('Object reference chain is too long or circular');
      }
    }

    let subtype: string | undefined;
    let className = 'Object';
    let description = 'Object';
    try {
      const ctor = (value as { constructor?: { name?: string } }).constructor;
      if (ctor && typeof ctor.name === 'string' && ctor.name) className = ctor.name;
    } catch {
      // Cross-origin or exotic object.
    }
    if (Array.isArray(value)) {
      subtype = 'array';
      description = `Array(${value.length})`;
    } else if (value instanceof RegExp) {
      subtype = 'regexp';
      description = String(value);
    } else if (value instanceof Date) {
      subtype = 'date';
      description = String(value);
    } else if (value instanceof Map) {
      subtype = 'map';
      description = `Map(${value.size})`;
    } else if (value instanceof Set) {
      subtype = 'set';
      description = `Set(${value.size})`;
    } else if (value instanceof Error) {
      subtype = 'error';
      description = value.stack || `${value.name}: ${value.message}`;
    } else if (value instanceof Promise) {
      subtype = 'promise';
      description = 'Promise';
    } else if (value instanceof Node) {
      subtype = 'node';
      description = describeNodeBrief(value);
    } else if (value === window) {
      className = 'Window';
      description = 'Window';
    } else if (ArrayBuffer.isView(value)) {
      subtype = 'typedarray';
      description = `${className}(${(value as Uint8Array).length ?? value.byteLength})`;
    } else if (value instanceof ArrayBuffer) {
      subtype = 'arraybuffer';
      description = `ArrayBuffer(${value.byteLength})`;
    } else {
      description = className;
    }

    return {
      type: 'object',
      ...(subtype ? { subtype } : {}),
      className,
      description,
      objectId: registerObject(ctx, value, group),
    };
  }

  function decodeCallArg(arg: { value?: unknown; unserializableValue?: string; objectId?: string }): unknown {
    if (arg.objectId !== undefined) {
      const resolved = resolveObject(arg.objectId);
      if (!resolved) throw new Error(`Could not find object with given id`);
      return resolved.value;
    }
    if (arg.unserializableValue !== undefined) {
      switch (arg.unserializableValue) {
        case 'NaN':
          return NaN;
        case '-0':
          return -0;
        case 'Infinity':
          return Infinity;
        case '-Infinity':
          return -Infinity;
        case 'undefined':
          return undefined;
        default:
          if (/^-?\d+n$/.test(arg.unserializableValue)) return BigInt(arg.unserializableValue.slice(0, -1));
          return undefined;
      }
    }
    return arg.value;
  }

  function makeExceptionDetails(ctx: ExecContext, err: unknown): Record<string, unknown> {
    const text = err instanceof Error ? err.message || 'Uncaught' : String(err);
    return {
      exceptionId: nextExceptionId++,
      text: `Uncaught${text ? ` ${text}` : ''}`,
      lineNumber: 0,
      columnNumber: 0,
      executionContextId: ctx.id,
      exception: toRemoteObject(ctx, err),
    };
  }

  // --- Execution contexts & isolated world closure approximation -------------

  function createContext(id: number, name: string, isDefault: boolean): ExecContext {
    const ctx: ExecContext = {
      id,
      name,
      isDefault,
      objects: new Map(),
      groups: new Map(),
      bindings: new Map(),
    };
    contexts.set(id, ctx);
    if (!isDefault && name) worldByName.set(name, ctx);
    for (const b of savedBindings) {
      if ((!b.executionContextName && isDefault) || b.executionContextName === name) {
        installBindingInContext(ctx, b.name);
      }
    }
    emitCdp('Runtime.executionContextCreated', {
      context: {
        id: ctx.id,
        origin: originOfLogical(),
        name: ctx.name,
        uniqueId: `${frameId}.${ctx.id}`,
        auxData: {
          isDefault: ctx.isDefault,
          type: ctx.isDefault ? 'default' : 'isolated',
          frameId,
        },
      },
    });
    return ctx;
  }

  function getOrCreateWorld(worldName: string): ExecContext {
    const existing = worldByName.get(worldName);
    if (existing) return existing;
    const id = baseContextId + nextContextOffset++;
    return createContext(id, worldName, false);
  }

  function defaultContext(): ExecContext {
    return contexts.get(baseContextId)!;
  }

  function installBindingInContext(ctx: ExecContext, name: string): void {
    const fn = (payload: unknown): void => {
      emitCdp('Runtime.bindingCalled', {
        name,
        payload: typeof payload === 'string' ? payload : String(payload),
        executionContextId: ctx.id,
      });
    };
    ctx.bindings.set(name, fn);
    if (ctx.isDefault) {
      (window as unknown as Record<string, unknown>)[name] = fn;
    }
  }

  function evalInContext(ctx: ExecContext, expression: string): unknown {
    if (ctx.isDefault) {
      // Indirect eval runs in global scope so `var` declarations land on window.
      return (0, eval)(expression);
    }
    // Isolated world closure approximation: bind world-scoped bindings as closure
    // parameters while keeping real window/DOM objects intact.
    if (ctx.bindings.size > 0) {
      const names = [...ctx.bindings.keys()];
      const vals = [...ctx.bindings.values()];
      const runner = new Function('__e', ...names, 'return eval(__e)');
      return runner(expression, ...vals);
    }
    return new Function('__e', 'return eval(__e)')(expression);
  }

  function compileFnInContext(ctx: ExecContext, declaration: string): (...args: unknown[]) => unknown {
    const wrapped = `(${declaration})`;
    if (!ctx.isDefault && ctx.bindings.size > 0) {
      const names = [...ctx.bindings.keys()];
      const vals = [...ctx.bindings.values()];
      const runner = new Function('__d', ...names, 'return eval(__d)');
      return runner(wrapped, ...vals) as (...args: unknown[]) => unknown;
    }
    return (0, eval)(wrapped) as (...args: unknown[]) => unknown;
  }

  // --- Console & unhandled error hooks (installed immediately!) --------------

  const origConsole: Record<string, (...args: unknown[]) => void> = {};
  const CONSOLE_METHODS = ['log', 'debug', 'info', 'error', 'warn', 'dir', 'dirxml', 'table', 'trace', 'clear', 'assert', 'count', 'timeEnd'] as const;
  const CONSOLE_TYPE_MAP: Record<string, string> = { warn: 'warning' };

  for (const method of CONSOLE_METHODS) {
    const orig = (console as unknown as Record<string, unknown>)[method];
    if (typeof orig !== 'function') continue;
    origConsole[method] = (orig as (...a: unknown[]) => void).bind(console);
    (console as unknown as Record<string, unknown>)[method] = (...args: unknown[]): void => {
      try {
        origConsole[method](...args);
      } catch {
        // Ignore console errors.
      }
      if (method === 'assert' && args[0]) return;
      const outArgs = method === 'assert' ? args.slice(1) : args;
      const ctx = contexts.get(baseContextId);
      const serialized = outArgs.map((a) =>
        ctx
          ? toRemoteObject(ctx, a)
          : typeof a === 'string' || typeof a === 'number' || typeof a === 'boolean'
            ? { type: typeof a, value: a, description: String(a) }
            : a === null
              ? { type: 'object', subtype: 'null', value: null }
              : a === undefined
                ? { type: 'undefined' }
                : { type: 'string', value: String(a) },
      );
      emitCdp(
        'Runtime.consoleAPICalled',
        {
          type: CONSOLE_TYPE_MAP[method] ?? method,
          args: serialized,
          executionContextId: ctx ? ctx.id : 0,
          timestamp: wallMs(),
          stackTrace: { callFrames: [{ functionName: '', scriptId: '0', url: logicalUrl(), lineNumber: 0, columnNumber: 0 }] },
        },
        !ctx,
      );
    };
  }

  window.addEventListener('error', (ev: ErrorEvent) => {
    const ctx = contexts.get(baseContextId);
    const err = ev.error ?? new Error(ev.message || 'Script error');
    emitCdp(
      'Runtime.exceptionThrown',
      {
        timestamp: wallMs(),
        exceptionDetails: {
          exceptionId: nextExceptionId++,
          text: ev.message || 'Uncaught',
          lineNumber: Math.max(0, (ev.lineno || 1) - 1),
          columnNumber: Math.max(0, (ev.colno || 1) - 1),
          url: ev.filename || logicalUrl(),
          executionContextId: ctx ? ctx.id : 0,
          exception: ctx ? toRemoteObject(ctx, err) : { type: 'string', value: String(err) },
        },
      },
      !ctx,
    );
  });

  window.addEventListener('unhandledrejection', (ev: PromiseRejectionEvent) => {
    const ctx = contexts.get(baseContextId);
    const reason = ev.reason;
    emitCdp(
      'Runtime.exceptionThrown',
      {
        timestamp: wallMs(),
        exceptionDetails: {
          exceptionId: nextExceptionId++,
          text: 'Uncaught (in promise)',
          lineNumber: 0,
          columnNumber: 0,
          url: logicalUrl(),
          executionContextId: ctx ? ctx.id : 0,
          exception: ctx ? toRemoteObject(ctx, reason) : { type: 'string', value: String(reason) },
        },
      },
      !ctx,
    );
  });

  // --- Lifecycle, title, same-doc navigation ---------------------------------

  function emitLifecycle(name: string): void {
    emitCdp('Page.lifecycleEvent', { frameId, loaderId, name, timestamp: nowSec() });
  }

  function onDomContentLoaded(): void {
    if (domContentFired) return;
    domContentFired = true;
    emitCdp('Page.domContentEventFired', { timestamp: nowSec() });
    emitLifecycle('DOMContentLoaded');
    checkMeta(false);
  }

  function onWindowLoad(): void {
    if (!domContentFired) onDomContentLoaded();
    if (loadFired) return;
    loadFired = true;
    emitCdp('Page.loadEventFired', { timestamp: nowSec() });
    emitLifecycle('load');
    emitCdp('Page.frameStoppedLoading', { frameId });
    emitLifecycle('networkAlmostIdle');
    emitLifecycle('networkIdle');
    checkMeta(false);
  }

  if (document.readyState === 'interactive' || document.readyState === 'complete') {
    onDomContentLoaded();
  } else {
    document.addEventListener('DOMContentLoaded', onDomContentLoaded, { once: true });
  }
  if (document.readyState === 'complete') {
    onWindowLoad();
  } else {
    window.addEventListener('load', onWindowLoad, { once: true });
  }

  function checkMeta(sameDoc: boolean): void {
    const url = logicalUrl();
    const title = document.title;
    const urlChanged = url !== lastUrl;
    const titleChanged = title !== lastTitle;
    if (!urlChanged && !titleChanged) return;
    lastUrl = url;
    lastTitle = title;
    if (attached) {
      sendToHost({ type: 'meta', frameId, url, title, ...(sameDoc && urlChanged ? { sameDoc: true } : {}) });
    }
  }

  const origPushState = history.pushState.bind(history);
  const origReplaceState = history.replaceState.bind(history);
  history.pushState = function (data: unknown, unused: string, url?: string | URL | null): void {
    origPushState(data, unused, url);
    checkMeta(true);
  };
  history.replaceState = function (data: unknown, unused: string, url?: string | URL | null): void {
    origReplaceState(data, unused, url);
    checkMeta(true);
  };
  window.addEventListener('popstate', () => checkMeta(true));
  window.addEventListener('hashchange', () => checkMeta(true));
  window.addEventListener('beforeunload', () => {
    if (attached) sendToHost({ type: 'unloading', frameId });
  });
  window.addEventListener('pagehide', () => {
    parentLink?.detach();
  });
  if ('navigation' in window && !parentLink) {
    (window as unknown as { navigation: EventTarget }).navigation.addEventListener('navigate', (ev: Event) => {
      const nav = ev as unknown as { destination?: { url?: string; sameDocument?: boolean }; cancelable?: boolean; downloadRequest?: unknown; preventDefault(): void };
      if (!nav.cancelable || nav.destination?.sameDocument || nav.downloadRequest != null || !nav.destination?.url) return;
      try {
        const to = new URL(nav.destination.url);
        if (to.origin !== location.origin && to.protocol !== 'blob:') {
          nav.preventDefault();
          sendToHost({ type: 'open-url', frameId, url: to.href });
        }
      } catch {
        // Ignore unparseable URLs.
      }
    });
  }
  window.addEventListener('submit', (ev: SubmitEvent) => {
    if (ev.defaultPrevented) return;
    const form = ev.target;
    if (!(form instanceof HTMLFormElement)) return;
    const submitter = ev.submitter as HTMLButtonElement | HTMLInputElement | null;
    const rawAction = submitter?.hasAttribute('formaction') ? submitter.formAction : form.action;
    if (!rawAction) return;
    try {
      const to = new URL(rawAction, location.href);
      if (to.origin !== location.origin) {
        ev.preventDefault();
        sendToHost({ type: 'open-url', frameId, url: to.href });
      }
    } catch {
      ev.preventDefault();
    }
  });

  if (typeof MutationObserver === 'function') {
    const titleObserver = new MutationObserver(() => checkMeta(false));
    const observeTitle = (): void => {
      if (document.head) titleObserver.observe(document.head, { subtree: true, childList: true, characterData: true });
    };
    if (document.head) observeTitle();
    else document.addEventListener('DOMContentLoaded', observeTitle, { once: true });
  }

  // --- Synthetic input (mouse, keyboard, text) -------------------------------

  let hoveredChain: Element[] = [];
  let mouseDownTarget: Element | null = null;
  let lastMouseX = 0;
  let lastMouseY = 0;

  function deepElementFromPoint(x: number, y: number): Element | null {
    let el = document.elementFromPoint(x, y);
    while (el?.shadowRoot) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }

  function ancestorChain(el: Element | null): Element[] {
    const out: Element[] = [];
    let cur: Node | null = el;
    while (cur) {
      if (cur instanceof Element) out.push(cur);
      cur = cur.parentNode ?? (cur instanceof ShadowRoot ? cur.host : null);
    }
    return out;
  }

  function commonAncestor(a: Element | null, b: Element | null): Element | null {
    if (!a) return b;
    if (!b) return a;
    if (a === b) return a;
    const set = new Set(ancestorChain(a));
    for (const el of ancestorChain(b)) if (set.has(el)) return el;
    return b;
  }

  function closestFocusable(el: Element | null): HTMLElement | null {
    let cur: Element | null = el;
    while (cur) {
      if (cur instanceof HTMLElement) {
        const tag = cur.tagName;
        if (
          ((tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON') && !(cur as HTMLButtonElement).disabled) ||
          (tag === 'A' && cur.hasAttribute('href')) ||
          cur.isContentEditable ||
          (cur.hasAttribute('tabindex') && cur.getAttribute('tabindex') !== '')
        ) {
          return cur;
        }
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function cdpModifiers(m: number): { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean } {
    return {
      altKey: Boolean(m & 1),
      ctrlKey: Boolean(m & 2),
      metaKey: Boolean(m & 4),
      shiftKey: Boolean(m & 8),
    };
  }

  function cdpButton(name: unknown): number {
    switch (name) {
      case 'left':
        return 0;
      case 'middle':
        return 1;
      case 'right':
        return 2;
      case 'back':
        return 3;
      case 'forward':
        return 4;
      default:
        return 0;
    }
  }

  function dispatchPointerAndMouse(
    target: Element,
    pointerType: string,
    mouseType: string,
    init: MouseEventInit,
    bubbles = true,
    cancelable = true,
  ): boolean {
    const pInit: PointerEventInit = { ...init, bubbles, cancelable, composed: true, pointerId: 1, pointerType: 'mouse', isPrimary: true };
    if (typeof PointerEvent === 'function') target.dispatchEvent(new PointerEvent(pointerType, pInit));
    return target.dispatchEvent(new MouseEvent(mouseType, { ...init, bubbles, cancelable, composed: true }));
  }

  function handleMouseEvent(params: Record<string, unknown>): void {
    const type = String(params.type ?? '');
    const x = Number(params.x ?? lastMouseX);
    const y = Number(params.y ?? lastMouseY);
    lastMouseX = x;
    lastMouseY = y;
    const mods = cdpModifiers(Number(params.modifiers ?? 0));
    const button = cdpButton(params.button);
    const buttons = Number(params.buttons ?? (type === 'mousePressed' ? 1 : 0));
    const detail = Number(params.clickCount ?? 0);
    const baseInit: MouseEventInit = {
      ...mods,
      button,
      buttons,
      detail,
      clientX: x,
      clientY: y,
      screenX: x,
      screenY: y,
      view: window,
    };

    const target = deepElementFromPoint(x, y) ?? document.body ?? document.documentElement;
    if (!target) return;

    if (type === 'mouseMoved') {
      const nextChain = ancestorChain(target);
      const nextSet = new Set(nextChain);
      const prevSet = new Set(hoveredChain);
      const prevTarget = hoveredChain[0] ?? null;
      if (prevTarget && prevTarget !== target) {
        dispatchPointerAndMouse(prevTarget, 'pointerout', 'mouseout', { ...baseInit, relatedTarget: target }, true, true);
        for (const el of hoveredChain) {
          if (!nextSet.has(el)) dispatchPointerAndMouse(el, 'pointerleave', 'mouseleave', { ...baseInit, relatedTarget: target }, false, false);
        }
        dispatchPointerAndMouse(target, 'pointerover', 'mouseover', { ...baseInit, relatedTarget: prevTarget }, true, true);
        for (let i = nextChain.length - 1; i >= 0; i--) {
          if (!prevSet.has(nextChain[i])) dispatchPointerAndMouse(nextChain[i], 'pointerenter', 'mouseenter', { ...baseInit, relatedTarget: prevTarget }, false, false);
        }
      } else if (!prevTarget) {
        dispatchPointerAndMouse(target, 'pointerover', 'mouseover', baseInit, true, true);
        for (let i = nextChain.length - 1; i >= 0; i--) {
          dispatchPointerAndMouse(nextChain[i], 'pointerenter', 'mouseenter', baseInit, false, false);
        }
      }
      hoveredChain = nextChain;
      dispatchPointerAndMouse(target, 'pointermove', 'mousemove', baseInit, true, true);
      return;
    }

    if (type === 'mousePressed') {
      mouseDownTarget = target;
      const notPrevented = dispatchPointerAndMouse(target, 'pointerdown', 'mousedown', baseInit, true, true);
      if (notPrevented) {
        const focusable = closestFocusable(target);
        if (focusable) focusable.focus({ preventScroll: true });
        else {
          lastFocused = null;
          if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        }
      }
      return;
    }

    if (type === 'mouseReleased') {
      dispatchPointerAndMouse(target, 'pointerup', 'mouseup', baseInit, true, true);
      const clickTarget = commonAncestor(mouseDownTarget, target);
      mouseDownTarget = null;
      if (button === 0 && clickTarget) {
        if (interceptFileChooser && clickTarget instanceof HTMLInputElement && clickTarget.type === 'file') {
          emitCdp('Page.fileChooserOpened', {
            frameId,
            mode: clickTarget.multiple ? 'selectMultiple' : 'selectSingle',
            backendNodeId: getBackendNodeId(clickTarget),
          });
        } else {
          clickTarget.dispatchEvent(new MouseEvent('click', { ...baseInit, bubbles: true, cancelable: true, composed: true, detail: detail || 1 }));
          if (detail === 2) {
            clickTarget.dispatchEvent(new MouseEvent('dblclick', { ...baseInit, bubbles: true, cancelable: true, composed: true, detail: 2 }));
          }
        }
      } else if (button === 2) {
        target.dispatchEvent(new MouseEvent('contextmenu', { ...baseInit, bubbles: true, cancelable: true, composed: true }));
      }
      return;
    }

    if (type === 'mouseWheel') {
      const deltaX = Number(params.deltaX ?? 0);
      const deltaY = Number(params.deltaY ?? 0);
      const ok = target.dispatchEvent(new WheelEvent('wheel', { ...baseInit, deltaX, deltaY, bubbles: true, cancelable: true, composed: true }));
      if (ok) {
        let cur: Element | null = target;
        let scrolled = false;
        while (cur && cur !== document.documentElement) {
          const st = getComputedStyle(cur);
          const canY = deltaY !== 0 && /(auto|scroll)/.test(st.overflowY) && cur.scrollHeight > cur.clientHeight;
          const canX = deltaX !== 0 && /(auto|scroll)/.test(st.overflowX) && cur.scrollWidth > cur.clientWidth;
          if (canY || canX) {
            cur.scrollBy(deltaX, deltaY);
            scrolled = true;
            break;
          }
          cur = cur.parentElement;
        }
        if (!scrolled) window.scrollBy(deltaX, deltaY);
      }
    }
  }

  function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, value);
    else el.value = value;
  }

  function isTextControl(el: Element | null): el is HTMLInputElement | HTMLTextAreaElement {
    if (el instanceof HTMLTextAreaElement) return !el.readOnly && !el.disabled;
    if (el instanceof HTMLInputElement) return !el.readOnly && !el.disabled && TEXT_INPUT_TYPES.has((el.type || '').toLowerCase());
    return false;
  }

  function insertTextAtFocus(text: string): void {
    const active = activeTarget();
    if (isTextControl(active)) {
      const prev = active.value;
      const start = active.selectionStart;
      const end = active.selectionEnd;
      let usedExec = false;
      try {
        if (document.activeElement === active && document.hasFocus()) {
          usedExec = document.execCommand('insertText', false, text) && (text === '' || active.value !== prev);
        }
      } catch {
        // Fallback below.
      }
      if (!usedExec) {
        const beforeOk = active.dispatchEvent(
          new InputEvent('beforeinput', { data: text, inputType: 'insertText', bubbles: true, cancelable: true, composed: true }),
        );
        if (!beforeOk) return;
        const s = start ?? prev.length;
        const e = end ?? prev.length;
        const next = prev.slice(0, s) + text + prev.slice(e);
        setNativeValue(active, next);
        try {
          active.setSelectionRange(s + text.length, s + text.length);
        } catch {
          // email/number inputs do not support setSelectionRange.
        }
        active.dispatchEvent(new InputEvent('input', { data: text, inputType: 'insertText', bubbles: true, composed: true }));
      }
      return;
    }
    if (active instanceof HTMLElement && active.isContentEditable) {
      let ok = false;
      try {
        if (document.activeElement === active && document.hasFocus()) ok = document.execCommand('insertText', false, text);
      } catch {
        // Fallback below.
      }
      if (!ok) {
        const sel = window.getSelection();
        if (sel && sel.rangeCount > 0) {
          const range = sel.getRangeAt(0);
          range.deleteContents();
          const node = document.createTextNode(text);
          range.insertNode(node);
          range.setStartAfter(node);
          range.collapse(true);
        } else {
          active.append(document.createTextNode(text));
        }
        active.dispatchEvent(new InputEvent('input', { data: text, inputType: 'insertText', bubbles: true, composed: true }));
      }
    }
  }

  function deleteTextAtFocus(backward: boolean): void {
    const active = activeTarget();
    if (!isTextControl(active)) return;
    const prev = active.value;
    const s = active.selectionStart ?? prev.length;
    const e = active.selectionEnd ?? prev.length;
    let delStart = s;
    let delEnd = e;
    if (s === e) {
      if (backward) delStart = Math.max(0, s - 1);
      else delEnd = Math.min(prev.length, e + 1);
    }
    if (delStart === delEnd) return;
    const inputType = backward ? 'deleteContentBackward' : 'deleteContentForward';
    const beforeOk = active.dispatchEvent(new InputEvent('beforeinput', { inputType, bubbles: true, cancelable: true, composed: true }));
    if (!beforeOk) return;
    setNativeValue(active, prev.slice(0, delStart) + prev.slice(delEnd));
    try {
      active.setSelectionRange(delStart, delStart);
    } catch {
      // Ignore for unsupported input types.
    }
    active.dispatchEvent(new InputEvent('input', { inputType, bubbles: true, composed: true }));
  }

  function moveFocusTab(reverse: boolean): void {
    const selector = 'a[href], button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';
    const list = [...document.querySelectorAll<HTMLElement>(selector)].filter((el) => {
      const st = getComputedStyle(el);
      return st.display !== 'none' && st.visibility !== 'hidden' && (el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects().length > 0);
    });
    if (list.length === 0) return;
    const active = activeTarget();
    const cur = active instanceof HTMLElement ? list.indexOf(active) : -1;
    const next = cur < 0 ? (reverse ? list.length - 1 : 0) : (cur + (reverse ? -1 : 1) + list.length) % list.length;
    list[next].focus();
  }

  function handleKeyEvent(params: Record<string, unknown>): void {
    const type = String(params.type ?? '');
    const key = String(params.key ?? '');
    const code = String(params.code ?? '');
    const text = typeof params.text === 'string' ? params.text : '';
    const keyCode = Number(params.windowsVirtualKeyCode ?? 0);
    const location = Number(params.location ?? 0);
    const repeat = Boolean(params.autoRepeat);
    const mods = cdpModifiers(Number(params.modifiers ?? 0));
    const commands = Array.isArray(params.commands) ? (params.commands as string[]) : [];
    const target = activeTarget();
    if (!target) return;

    const evInit: KeyboardEventInit = {
      key,
      code,
      keyCode,
      which: keyCode,
      location,
      repeat,
      ...mods,
      bubbles: true,
      cancelable: true,
      composed: true,
    };

    if (type === 'keyDown' || type === 'rawKeyDown') {
      const downOk = target.dispatchEvent(new KeyboardEvent('keydown', evInit));
      if (!downOk) return;

      let pressOk = true;
      if (type === 'keyDown' && (text.length > 0 || key === 'Enter')) {
        const ch = key === 'Enter' ? 13 : text.charCodeAt(0);
        pressOk = target.dispatchEvent(new KeyboardEvent('keypress', { ...evInit, charCode: ch, keyCode: ch, which: ch }));
      }
      if (!pressOk) return;

      if (commands.includes('selectAll') || ((mods.ctrlKey || mods.metaKey) && key.toLowerCase() === 'a')) {
        if (isTextControl(target)) target.select();
        return;
      }

      if (key === 'Enter') {
        if (target instanceof HTMLTextAreaElement && !target.readOnly && !target.disabled) {
          insertTextAtFocus('\n');
        } else if (target instanceof HTMLInputElement && target.form) {
          if (typeof target.form.requestSubmit === 'function') target.form.requestSubmit();
          else if (target.form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))) target.form.submit();
        } else if (target instanceof HTMLButtonElement || target instanceof HTMLAnchorElement || (target instanceof HTMLInputElement && ['submit', 'button', 'reset'].includes(target.type))) {
          target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
        }
        return;
      }

      if (key === 'Tab') {
        moveFocusTab(mods.shiftKey);
        return;
      }

      if (key === 'Backspace') {
        deleteTextAtFocus(true);
        return;
      }

      if (key === 'Delete') {
        deleteTextAtFocus(false);
        return;
      }

      if (isTextControl(target) && (key === 'ArrowLeft' || key === 'ArrowRight' || key === 'Home' || key === 'End')) {
        const len = target.value.length;
        const s = target.selectionStart ?? len;
        const e = target.selectionEnd ?? len;
        let pos = e;
        if (key === 'ArrowLeft') pos = s === e ? Math.max(0, s - 1) : s;
        else if (key === 'ArrowRight') pos = s === e ? Math.min(len, e + 1) : e;
        else if (key === 'Home') pos = 0;
        else if (key === 'End') pos = len;
        try {
          if (mods.shiftKey) target.setSelectionRange(Math.min(s, pos), Math.max(s, pos));
          else target.setSelectionRange(pos, pos);
        } catch {
          // Ignore.
        }
        return;
      }

      if (type === 'keyDown' && text && !mods.ctrlKey && !mods.metaKey && !mods.altKey) {
        insertTextAtFocus(text);
      }
      return;
    }

    if (type === 'char') {
      const ch = text ? text.charCodeAt(0) : keyCode;
      const ok = target.dispatchEvent(new KeyboardEvent('keypress', { ...evInit, charCode: ch, keyCode: ch, which: ch }));
      if (ok && text) insertTextAtFocus(text);
      return;
    }

    if (type === 'keyUp') {
      const upOk = target.dispatchEvent(new KeyboardEvent('keyup', evInit));
      if (upOk && key === ' ' && (target instanceof HTMLButtonElement || (target instanceof HTMLInputElement && (target.type === 'checkbox' || target.type === 'radio' || target.type === 'button' || target.type === 'submit')))) {
        target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
      }
    }
  }

  // --- Capture helper (lazily loads portal.capture.js) -----------------------

  let captureLoader: Promise<CaptureScript> | null = null;
  const activeCaptures = new Map<number, AbortController>();

  function loadCaptureScript(): Promise<CaptureScript> {
    const existing = (globalThis as Record<symbol, CaptureScript | undefined>)[Symbol.for(CAPTURE_GLOBAL)];
    if (existing?.version === CAPTURE_VERSION) return Promise.resolve(existing);
    if (captureLoader) return captureLoader;
    captureLoader = new Promise<CaptureScript>((resolve, reject) => {
      const el = document.createElement('script');
      el.src = meta.captureSrc;
      if (scriptNonce) el.nonce = scriptNonce;
      el.onload = () => {
        el.remove();
        const loaded = (globalThis as Record<symbol, CaptureScript | undefined>)[Symbol.for(CAPTURE_GLOBAL)];
        if (loaded?.version === CAPTURE_VERSION) resolve(loaded);
        else {
          captureLoader = null;
          reject(new Error('portal.capture.js did not initialize'));
        }
      };
      el.onerror = () => {
        el.remove();
        captureLoader = null;
        reject(new Error(`failed to load ${meta.captureSrc}`));
      };
      (document.head ?? document.documentElement).append(el);
    });
    return captureLoader;
  }

  async function runCapture(settings: CaptureSettings, signal?: AbortSignal): Promise<Blob> {
    const script = await loadCaptureScript();
    signal?.throwIfAborted();
    return new Promise<Blob>((resolve, reject) => {
      const ch = new MessageChannel();
      let done = false;
      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort);
        ch.port1.close();
      };
      const onAbort = (): void => {
        if (done) return;
        done = true;
        try {
          ch.port1.postMessage({ type: 'cancel' });
        } catch {
          // Ignore closed port.
        }
        cleanup();
        reject(signal?.reason ?? new Error('aborted'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      ch.port1.onmessage = (ev: MessageEvent) => {
        if (done) return;
        done = true;
        const reply = ev.data as CaptureReply;
        cleanup();
        if (reply.type === 'captured') resolve(reply.blob);
        else reject(new Error(`${reply.code}: ${reply.message}`));
      };
      script.capture(settings, ch.port2);
    });
  }

  async function blobToBase64(blob: Blob): Promise<string> {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  async function captureToRgba(width: number, height: number, signal?: AbortSignal): Promise<{ rgba: Uint8Array; width: number; height: number }> {
    const script = await loadCaptureScript();
    signal?.throwIfAborted();
    if (script.captureRgba) return script.captureRgba(width, height, signal);
    const blob = await runCapture({ fullPage: false, scale: 1, type: 'image/png', delayMs: 0 }, signal);
    signal?.throwIfAborted();
    const bmp = await createImageBitmap(blob);
    try {
      signal?.throwIfAborted();
      const w = Math.max(1, Math.round(width || bmp.width));
      const h = Math.max(1, Math.round(height || bmp.height));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx2d = canvas.getContext('2d');
      if (!ctx2d) throw new Error('no 2d canvas context');
      ctx2d.drawImage(bmp, 0, 0, w, h);
      const data = ctx2d.getImageData(0, 0, w, h).data;
      return { rgba: new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice(), width: w, height: h };
    } finally {
      bmp.close();
    }
  }

  // --- CDP method dispatcher -------------------------------------------------

  function resolveNodeParam(params: Record<string, unknown>): Node {
    if (typeof params.objectId === 'string') {
      const r = resolveObject(params.objectId);
      if (r && r.value instanceof Node) return r.value;
    }
    if (typeof params.backendNodeId === 'number') {
      const n = backendIdToNode.get(params.backendNodeId);
      if (n) return n;
    }
    if (typeof params.nodeId === 'number') {
      const n = backendIdToNode.get(params.nodeId);
      if (n) return n;
    }
    throw new Error('Could not find node with given id');
  }

  function childFrameIdOfIframe(node: Node): string | undefined {
    if (node instanceof HTMLIFrameElement && node.contentWindow) {
      return childWinToId.get(node.contentWindow);
    }
    return undefined;
  }

  async function handleCdp(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'Runtime.evaluate': {
        const ctxId = typeof params.contextId === 'number' ? params.contextId : baseContextId;
        const ctx = contexts.get(ctxId);
        if (!ctx) throw new Error(`Cannot find context with specified id (${ctxId})`);
        const expression = String(params.expression ?? '');
        const returnByValue = Boolean(params.returnByValue);
        const awaitPromise = Boolean(params.awaitPromise);
        const group = typeof params.objectGroup === 'string' ? params.objectGroup : undefined;
        try {
          let val = evalInContext(ctx, expression);
          if (awaitPromise && val && (typeof val === 'object' || typeof val === 'function') && typeof (val as PromiseLike<unknown>).then === 'function') {
            val = await val;
          }
          return { result: toRemoteObject(ctx, val, returnByValue, group) };
        } catch (err) {
          return { result: toRemoteObject(ctx, err), exceptionDetails: makeExceptionDetails(ctx, err) };
        }
      }

      case 'Runtime.callFunctionOn': {
        let ctx: ExecContext | undefined;
        let thisArg: unknown = globalThis;
        if (typeof params.objectId === 'string') {
          const resolved = resolveObject(params.objectId);
          if (!resolved) throw new Error('Could not find object with given id');
          ctx = resolved.ctx;
          thisArg = resolved.value;
        } else {
          const ctxId = typeof params.executionContextId === 'number' ? params.executionContextId : baseContextId;
          ctx = contexts.get(ctxId);
        }
        if (!ctx) throw new Error('Cannot find execution context');
        const declaration = String(params.functionDeclaration ?? '');
        const rawArgs = Array.isArray(params.arguments) ? (params.arguments as { value?: unknown; unserializableValue?: string; objectId?: string }[]) : [];
        const returnByValue = Boolean(params.returnByValue);
        const awaitPromise = Boolean(params.awaitPromise);
        const group = typeof params.objectGroup === 'string' ? params.objectGroup : undefined;
        try {
          const args = rawArgs.map(decodeCallArg);
          const fn = compileFnInContext(ctx, declaration);
          let val = fn.apply(thisArg, args);
          if (awaitPromise && val && (typeof val === 'object' || typeof val === 'function') && typeof (val as PromiseLike<unknown>).then === 'function') {
            val = await val;
          }
          return { result: toRemoteObject(ctx, val, returnByValue, group) };
        } catch (err) {
          return { result: toRemoteObject(ctx, err), exceptionDetails: makeExceptionDetails(ctx, err) };
        }
      }

      case 'Runtime.getProperties': {
        const objectId = String(params.objectId ?? '');
        const resolved = resolveObject(objectId);
        if (!resolved) throw new Error('Could not find object with given id');
        const { ctx, value } = resolved;
        const ownOnly = Boolean(params.ownProperties);
        const result: Record<string, unknown>[] = [];
        if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
          const seen = new Set<string>();
          let cur: unknown = value;
          while (cur !== null && cur !== undefined) {
            for (const key of Object.getOwnPropertyNames(cur)) {
              if (seen.has(key)) continue;
              seen.add(key);
              const desc = Object.getOwnPropertyDescriptor(cur, key);
              if (!desc) continue;
              const entry: Record<string, unknown> = {
                name: key,
                configurable: Boolean(desc.configurable),
                enumerable: Boolean(desc.enumerable),
                isOwn: cur === value,
              };
              if ('value' in desc) {
                entry.value = toRemoteObject(ctx, desc.value);
                entry.writable = Boolean(desc.writable);
              } else {
                if (desc.get) entry.get = toRemoteObject(ctx, desc.get);
                if (desc.set) entry.set = toRemoteObject(ctx, desc.set);
              }
              result.push(entry);
            }
            if (ownOnly) break;
            cur = Object.getPrototypeOf(cur);
            if (cur === Object.prototype) break;
          }
        }
        return { result };
      }

      case 'Runtime.releaseObject': {
        const objectId = String(params.objectId ?? '');
        const ctx = objectToContext.get(objectId);
        if (ctx) {
          ctx.objects.delete(objectId);
          objectToContext.delete(objectId);
        }
        return {};
      }

      case 'Runtime.releaseObjectGroup': {
        const group = String(params.objectGroup ?? '');
        for (const ctx of contexts.values()) {
          const set = ctx.groups.get(group);
          if (!set) continue;
          for (const id of set) {
            ctx.objects.delete(id);
            objectToContext.delete(id);
          }
          ctx.groups.delete(group);
        }
        return {};
      }

      case 'Runtime.addBinding': {
        const name = String(params.name ?? '');
        const executionContextName = typeof params.executionContextName === 'string' ? params.executionContextName : undefined;
        if (name) {
          savedBindings.push({ name, executionContextName });
          for (const ctx of contexts.values()) {
            if ((!executionContextName && ctx.isDefault) || ctx.name === executionContextName) {
              installBindingInContext(ctx, name);
            }
          }
          for (const ch of children.values()) ch.onMsg({ type: 'cdp', id: 0, frameId: '', method, params });
        }
        return {};
      }

      case 'Page.createIsolatedWorld': {
        const worldName = String(params.worldName ?? '');
        const ctx = getOrCreateWorld(worldName);
        return { executionContextId: ctx.id };
      }

      case 'Page.getLayoutMetrics': {
        const sc = document.scrollingElement;
        const cw = sc?.clientWidth || innerWidth || 1280;
        const ch = sc?.clientHeight || innerHeight || 720;
        const sw = Math.max(document.documentElement?.scrollWidth ?? 0, document.body?.scrollWidth ?? 0, cw);
        const sh = Math.max(document.documentElement?.scrollHeight ?? 0, document.body?.scrollHeight ?? 0, ch);
        const layoutViewport = { pageX: scrollX, pageY: scrollY, clientWidth: cw, clientHeight: ch };
        const visualViewport = { offsetX: 0, offsetY: 0, pageX: scrollX, pageY: scrollY, clientWidth: cw, clientHeight: ch, scale: 1, zoom: 1 };
        const contentSize = { x: 0, y: 0, width: sw, height: sh };
        return {
          layoutViewport,
          visualViewport,
          contentSize,
          cssLayoutViewport: layoutViewport,
          cssVisualViewport: visualViewport,
          cssContentSize: contentSize,
        };
      }

      case 'Page.captureScreenshot': {
        const fmt = String(params.format ?? 'png').toLowerCase();
        const type = fmt === 'jpeg' ? 'image/jpeg' : fmt === 'webp' ? 'image/webp' : 'image/png';
        const quality = typeof params.quality === 'number' ? Math.max(0, Math.min(1, params.quality / 100)) : undefined;
        const rawClip = params.clip as { x?: number; y?: number; width?: number; height?: number; scale?: number } | undefined;
        const scale = rawClip?.scale && rawClip.scale > 0 ? rawClip.scale : 1;
        const clip =
          rawClip && typeof rawClip.width === 'number' && typeof rawClip.height === 'number'
            ? { x: Number(rawClip.x ?? 0), y: Number(rawClip.y ?? 0), width: rawClip.width, height: rawClip.height }
            : undefined;
        const fullPage = Boolean(params.captureBeyondViewport) && !clip;
        const blob = await runCapture({ fullPage, scale, type, ...(quality !== undefined ? { quality } : {}), delayMs: 0, ...(clip ? { clip } : {}) });
        return { data: await blobToBase64(blob) };
      }

      case 'Page.reload': {
        location.reload();
        return {};
      }

      case 'DOM.describeNode': {
        const node = resolveNodeParam(params);
        const backendNodeId = getBackendNodeId(node);
        const attributes: string[] = [];
        if (node.nodeType === 1) {
          for (const attr of Array.from((node as Element).attributes)) {
            attributes.push(attr.name, attr.value);
          }
        }
        const childFrame = childFrameIdOfIframe(node);
        return {
          node: {
            nodeId: 0,
            backendNodeId,
            nodeType: node.nodeType,
            nodeName: node.nodeName,
            localName: node.nodeType === 1 ? (node as Element).localName : '',
            nodeValue: node.nodeValue ?? '',
            childNodeCount: node.childNodes.length,
            ...(node.nodeType === 1 ? { attributes } : {}),
            ...(childFrame ? { frameId: childFrame } : {}),
          },
        };
      }

      case 'DOM.resolveNode': {
        const backendNodeId = Number(params.backendNodeId ?? params.nodeId ?? 0);
        const node = backendIdToNode.get(backendNodeId);
        if (!node) throw new Error(`No node with given id found (${backendNodeId})`);
        const ctxId = typeof params.executionContextId === 'number' ? params.executionContextId : baseContextId;
        const ctx = contexts.get(ctxId) ?? defaultContext();
        const group = typeof params.objectGroup === 'string' ? params.objectGroup : undefined;
        return { object: toRemoteObject(ctx, node, false, group) };
      }

      case 'DOM.getContentQuads': {
        const node = resolveNodeParam(params);
        const rects =
          node instanceof Element
            ? Array.from(node.getClientRects())
            : (() => {
                const r = document.createRange();
                r.selectNodeContents(node);
                return Array.from(r.getClientRects());
              })();
        const quads = rects
          .filter((r) => r.width > 0 && r.height > 0)
          .map((r) => [r.left, r.top, r.right, r.top, r.right, r.bottom, r.left, r.bottom]);
        return { quads };
      }

      case 'DOM.getBoxModel': {
        const node = resolveNodeParam(params);
        if (!(node instanceof Element)) throw new Error('Node is not an Element');
        const r = node.getBoundingClientRect();
        const quad = [r.left, r.top, r.right, r.top, r.right, r.bottom, r.left, r.bottom];
        return { model: { content: quad, padding: quad, border: quad, margin: quad, width: Math.round(r.width), height: Math.round(r.height) } };
      }

      case 'DOM.scrollIntoViewIfNeeded': {
        const node = resolveNodeParam(params);
        if (node instanceof Element) node.scrollIntoView({ block: 'center', inline: 'center' });
        return {};
      }

      case 'DOM.setFileInputFiles': {
        const node = resolveNodeParam(params);
        if (!(node instanceof HTMLInputElement)) throw new Error('Node is not a file input element');
        const filesData = Array.isArray(params._filesData) ? (params._filesData as { name: string; bytes: Uint8Array; type: string }[]) : [];
        const dt = new DataTransfer();
        for (const f of filesData) {
          const copy = new Uint8Array(f.bytes.byteLength);
          copy.set(f.bytes);
          dt.items.add(new File([copy], f.name, { type: f.type || 'application/octet-stream' }));
        }
        node.files = dt.files;
        node.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        node.dispatchEvent(new Event('change', { bubbles: true }));
        return {};
      }

      case 'DOM.focus': {
        const node = resolveNodeParam(params);
        if (node instanceof HTMLElement) node.focus();
        return {};
      }

      case 'Input.dispatchMouseEvent': {
        handleMouseEvent(params);
        return {};
      }

      case 'Input.dispatchKeyEvent': {
        handleKeyEvent(params);
        return {};
      }

      case 'Input.insertText': {
        insertTextAtFocus(String(params.text ?? ''));
        return {};
      }

      case 'Page.setInterceptFileChooserDialog': {
        interceptFileChooser = Boolean(params.enabled);
        for (const ch of children.values()) ch.onMsg({ type: 'cdp', id: 0, frameId: '', method, params });
        return {};
      }

      case 'Emulation.setFocusEmulationEnabled':
      case 'Emulation.setEmulatedMedia':
      case 'Emulation.setLocaleOverride':
      case 'Emulation.setUserAgentOverride':
      case 'Page.setFontFamilies':
        return {};

      default:
        throw new Error(`Unsupported page agent CDP method: ${method}`);
    }
  }

  // --- App-window drag regions and file drop capture -------------------------

  let dragRegion: AppDragRegion | null = null;
  let suppressDropCapture = false;
  const NO_DRAG_SEL = 'a,button,input,select,textarea,option,summary,label,[contenteditable]:not([contenteditable="false"]),[role="button"],[role="textbox"],.pywebview-no-drag,[data-no-drag]';

  function isDragTarget(rawTarget: EventTarget | null): boolean {
    if (!dragRegion) return false;
    const el = rawTarget instanceof Element ? rawTarget : rawTarget instanceof Node ? rawTarget.parentElement : null;
    if (!el) return false;
    if (el.closest('.pywebview-no-drag,[data-no-drag]')) return false;
    const sel = dragRegion.selector;
    if (sel) {
      let matched = false;
      try {
        matched = dragRegion.directOnly ? el.matches(sel) : Boolean(el.closest(sel));
      } catch {
        matched = false;
      }
      if (matched) {
        if (dragRegion.directOnly) return true;
        // Allow interactive controls (e.g. close/minimize buttons) nested inside a custom title bar.
        const inter = el.closest(NO_DRAG_SEL);
        if (!inter) return true;
        try {
          if (inter.matches(sel)) return true;
        } catch {
          // ignore
        }
        return false;
      }
    }
    if (dragRegion.easyDrag) {
      return !el.closest(NO_DRAG_SEL);
    }
    return false;
  }

  let dragState: {
    pointerId: number;
    target: Element | null;
    startScreenX: number;
    startScreenY: number;
    startClientX: number;
    startClientY: number;
    active: boolean;
    prevSelect: string;
  } | null = null;

  function endAppDrag(): void {
    if (!dragState) return;
    const st = dragState;
    dragState = null;
    if (st.active) {
      document.documentElement.style.userSelect = st.prevSelect;
      try {
        st.target?.releasePointerCapture?.(st.pointerId);
      } catch {
        // ignore
      }
      sendToHost({ type: 'appDragEnd' });
    }
  }

  function installAppInteractions(): void {
    if (!meta.auto) return;
    window.addEventListener(
      'pointerdown',
      (ev: PointerEvent) => {
        if (ev.button !== 0 || !ev.isPrimary || !dragRegion) return;
        if (!isDragTarget(ev.target)) return;
        const target = ev.target instanceof Element ? ev.target : null;
        dragState = {
          pointerId: ev.pointerId,
          target,
          startScreenX: ev.screenX,
          startScreenY: ev.screenY,
          startClientX: ev.clientX,
          startClientY: ev.clientY,
          active: false,
          prevSelect: document.documentElement.style.userSelect,
        };
      },
      true,
    );
    window.addEventListener(
      'pointermove',
      (ev: PointerEvent) => {
        if (!dragState || ev.pointerId !== dragState.pointerId) return;
        if ((ev.buttons & 1) === 0) {
          endAppDrag();
          return;
        }
        const fallback =
          dragState.startScreenX === 0 &&
          dragState.startScreenY === 0 &&
          ev.screenX === 0 &&
          ev.screenY === 0 &&
          (ev.clientX !== dragState.startClientX || ev.clientY !== dragState.startClientY);
        const dx = fallback ? ev.clientX - dragState.startClientX : ev.screenX - dragState.startScreenX;
        const dy = fallback ? ev.clientY - dragState.startClientY : ev.screenY - dragState.startScreenY;
        if (!dragState.active) {
          if (Math.hypot(dx, dy) < 3) return;
          dragState.active = true;
          document.documentElement.style.userSelect = 'none';
          try {
            window.getSelection()?.removeAllRanges();
          } catch {
            // ignore
          }
          try {
            dragState.target?.setPointerCapture?.(dragState.pointerId);
          } catch {
            // ignore
          }
          sendToHost({ type: 'appDragStart', screenX: dragState.startScreenX, screenY: dragState.startScreenY });
        }
        sendToHost({ type: 'appDragMove', dx, dy });
      },
      true,
    );
    window.addEventListener('pointerup', (ev: PointerEvent) => {
      if (dragState && ev.pointerId === dragState.pointerId) endAppDrag();
    }, true);
    window.addEventListener('pointercancel', (ev: PointerEvent) => {
      if (dragState && ev.pointerId === dragState.pointerId) endAppDrag();
    }, true);
    window.addEventListener('blur', () => endAppDrag());

    const hasFiles = (dt: DataTransfer | null): boolean => {
      if (!dt) return false;
      if (dt.files && dt.files.length > 0) return true;
      return Array.from(dt.types ?? []).includes('Files');
    };
    window.addEventListener('dragenter', (ev: DragEvent) => {
      if (!ev.defaultPrevented && hasFiles(ev.dataTransfer)) ev.preventDefault();
    });
    window.addEventListener('dragover', (ev: DragEvent) => {
      if (!ev.defaultPrevented && hasFiles(ev.dataTransfer)) {
        ev.preventDefault();
        if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
      }
    });
    // Capture-phase drop forwards files to Page Host BEFORE page bubble listeners (e.g. pywebview's
    // FilesDropped bridge call) run, eliminating any race between path mounting and JS drop handlers.
    window.addEventListener(
      'drop',
      (ev: DragEvent) => {
        if (suppressDropCapture) return;
        const collected = collectDroppedFiles(ev.dataTransfer);
        if (!collected) return;
        const x = Math.round(ev.clientX);
        const y = Math.round(ev.clientY);
        if (Array.isArray(collected)) {
          sendToHost({ type: 'appDrop', files: collected, x, y });
        } else {
          void collected.then((files) => {
            if (files.length) sendToHost({ type: 'appDrop', files, x, y });
          });
        }
      },
      true,
    );
    window.addEventListener('drop', (ev: DragEvent) => {
      if (!ev.defaultPrevented && hasFiles(ev.dataTransfer)) ev.preventDefault();
    });
  }

  function dispatchSyntheticDrop(names: { name: string; type: string; size: number }[], x: number, y: number): void {
    const dt = new DataTransfer();
    for (const f of names) {
      try {
        dt.items.add(new File([new Uint8Array(0)], f.name, { type: f.type || 'application/octet-stream' }));
      } catch {
        // ignore
      }
    }
    const target = document.elementFromPoint(x, y) ?? document.body ?? document.documentElement;
    if (!target) return;
    let ev: DragEvent;
    try {
      ev = new DragEvent('drop', { bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: dt });
    } catch {
      ev = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent;
      try {
        Object.defineProperty(ev, 'dataTransfer', { value: dt });
      } catch {
        // ignore
      }
    }
    suppressDropCapture = true;
    try {
      target.dispatchEvent(ev);
    } finally {
      suppressDropCapture = false;
    }
  }

  // --- Host message handling -------------------------------------------------

  function applyInitScripts(scripts: InitScriptSpec[]): void {
    for (const s of scripts) {
      const ctx = s.worldName ? getOrCreateWorld(s.worldName) : defaultContext();
      if (s.source) {
        try {
          evalInContext(ctx, s.source);
        } catch {
          // Init script errors are reported via window error handler.
        }
      }
    }
  }

  function completeAttach(msg: AgentAttachMessage): void {
    frameId = msg.frameId;
    if (msg.loaderId) loaderId = msg.loaderId;
    baseContextId = msg.baseContextId;
    nextContextOffset = 1;
    initScripts = msg.initScripts;
    savedBindings = msg.bindings.slice();
    if (msg.dragRegion !== undefined) dragRegion = msg.dragRegion;
    attached = true;

    const defCtx = createContext(baseContextId, '', true);
    applyInitScripts(initScripts);

    // Flush any console/error/lifecycle events buffered before attach.
    for (const ev of pendingEvents.splice(0)) {
      const p = ev.params;
      if (ev.needsDefaultCtx) {
        if ('executionContextId' in p) p.executionContextId = defCtx.id;
        if (p.exceptionDetails && typeof p.exceptionDetails === 'object') {
          (p.exceptionDetails as Record<string, unknown>).executionContextId = defCtx.id;
        }
      }
      if ('frameId' in p && !p.frameId) p.frameId = frameId;
      if ('loaderId' in p) p.loaderId = loaderId;
      sendToHost({ type: 'cdp-evt', method: ev.method, params: p });
    }
    // Always tell host our current title/URL on attach.
    lastUrl = logicalUrl();
    lastTitle = document.title;
    sendToHost({ type: 'meta', frameId, url: lastUrl, title: lastTitle });
    for (const attachChildNow of pendingChildren.splice(0)) attachChildNow();
  }

  function handleHostMessage(msg: HostToAgent | AgentAttachMessage): void {
    if (msg.type === AGENT_ATTACH) {
      completeAttach(msg);
      return;
    }
    if (msg.type === 'ping') {
      sendToHost({ type: 'pong', seq: msg.seq });
      return;
    }
    if (msg.type === 'history') {
      history.go(msg.delta);
      return;
    }
    if (msg.type === 'navigate') {
      location.assign(msg.url);
      return;
    }
    if (msg.type === 'reload') {
      location.reload();
      return;
    }
    if (msg.type === 'setInitScripts') {
      initScripts = msg.initScripts;
      for (const ch of children.values()) ch.onMsg(msg);
      return;
    }
    if (msg.type === 'setDragRegion') {
      dragRegion = msg.config;
      if (!dragRegion) endAppDrag();
      return;
    }
    if (msg.type === 'syntheticDrop') {
      dispatchSyntheticDrop(msg.names, msg.x, msg.y);
      return;
    }
    if (msg.type === 'captureRgba-cancel') {
      const ac = activeCaptures.get(msg.id);
      if (ac) {
        activeCaptures.delete(msg.id);
        ac.abort();
      }
      return;
    }
    if (msg.type === 'captureRgba') {
      const ac = new AbortController();
      activeCaptures.set(msg.id, ac);
      void captureToRgba(msg.width, msg.height, ac.signal).then(
        ({ rgba, width, height }) => {
          activeCaptures.delete(msg.id);
          if (!ac.signal.aborted) sendToHost({ type: 'captureRgba-res', id: msg.id, rgba, width, height }, [rgba.buffer]);
        },
        (err) => {
          activeCaptures.delete(msg.id);
          if (!ac.signal.aborted) sendToHost({ type: 'captureRgba-res', id: msg.id, error: String((err as Error)?.message ?? err) });
        },
      );
      return;
    }
    if (msg.type === 'cdp') {
      if (msg.frameId && msg.frameId !== frameId) {
        const child = children.get(msg.frameId);
        if (child) {
          child.onMsg(msg);
          return;
        }
        sendToHost({ type: 'cdp-res', id: msg.id, error: { code: -32000, message: `Unknown frameId ${msg.frameId}` } });
        return;
      }
      void handleCdp(msg.method, msg.params).then(
        (result) => {
          if (msg.id > 0) sendToHost({ type: 'cdp-res', id: msg.id, result });
        },
        (err) => {
          if (msg.id > 0) sendToHost({ type: 'cdp-res', id: msg.id, error: { code: -32000, message: String((err as Error)?.message ?? err) } });
        },
      );
    }
  }

  // --- Expose parent API for same-origin child iframes -----------------------

  const parentApi: ParentAgentApi = {
    attachChild(childWin, info, onMsg) {
      const seq = nextChildSeq++;
      const childFrameId = `${frameId || meta.tabId}-c${seq}`;
      let detached = false;
      const doAttach = (): void => {
        if (detached) return;
        const childBase = baseContextId + 50 + seq * 20;
        children.set(childFrameId, { win: childWin, onMsg });
        childWinToId.set(childWin, childFrameId);
        sendToHost({
          type: 'child-attached',
          frameId: childFrameId,
          parentFrameId: frameId,
          url: info.url,
          name: info.name,
          loaderId: info.loaderId,
        });
        onMsg({
          type: AGENT_ATTACH,
          tabId: meta.tabId,
          frameId: childFrameId,
          baseContextId: childBase,
          initScripts,
          bindings: savedBindings,
        } as unknown as HostToAgent);
      };
      if (attached) doAttach();
      else pendingChildren.push(doAttach);
      return {
        frameId: childFrameId,
        post(m: AgentToHost) {
          sendToHost(m);
        },
        detach() {
          detached = true;
          if (children.delete(childFrameId)) {
            sendToHost({ type: 'child-detached', frameId: childFrameId });
          }
        },
      };
    },
    frameIdOf(win: Window): string | null {
      return childWinToId.get(win) ?? null;
    },
  };
  (window as unknown as Record<symbol, ParentAgentApi>)[Symbol.for(AGENT_GLOBAL)] = parentApi;

  // --- Connect to parent agent (if child iframe) or Page Host (if top tab) ---

  let parentAgent: ParentAgentApi | null = null;
  if (window.parent && window.parent !== window) {
    try {
      parentAgent = (window.parent as unknown as Record<symbol, ParentAgentApi | undefined>)[Symbol.for(AGENT_GLOBAL)] ?? null;
    } catch {
      // Top-level tab iframe isolated from embedder/frame by DIP or cross-origin.
      parentAgent = null;
    }
  }

  if (parentAgent) {
    parentLink = parentAgent.attachChild(window, { url: logicalUrl(), name: window.name || '', loaderId }, handleHostMessage);
    return;
  }

  if (window.parent && window.parent !== window) {
    installAppInteractions();
    const ch = new MessageChannel();
    port = ch.port1;
    port.onmessage = (ev: MessageEvent) => handleHostMessage(ev.data as HostToAgent | AgentAttachMessage);
    const hello: AgentHelloMessage = {
      type: AGENT_HELLO,
      tabId: meta.tabId,
      url: logicalUrl(),
      title: document.title,
      loaderId,
    };
    window.parent.postMessage(hello, '*', [ch.port2]);
  }
}

startAgent();
