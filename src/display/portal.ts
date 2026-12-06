// The file chooser portal on the box's session bus (docs/display.md 会话总线与 portal): org.freedesktop.portal.Desktop
// with org.freedesktop.portal.FileChooser (OpenFile, SaveFile, SaveFiles, the version property, Introspect) and its
// Request objects (the Response signal, Close). A program's request becomes a question (FileAsk) to the embedder's
// handler (the display's ServiceEvent 'fileAsk') where there is one, else to the desktop's file chooser (Chooser,
// display.ts pick()); its answer, paths in the box, goes back as file:// URIs.
//
// The portal is on the bus only while a page shows the display (attach()): without one, its name has no owner and a
// program learns at once that there is none (ServiceUnknown), and falls back to its own dialog. With a page and no one
// to take the question (no handler, no desktop), or past the choosers' bounds, it is answered 2 at once; when the page goes, every request waiting is answered 2 before the
// name goes (rfd waits for Response without a time limit, and does not watch the name). No time limit cancels for the
// user: they may be choosing.

import { Bus, DRIVER, ERR, LIMITS, type Service } from './bus.ts';
import { FILE_ASK_LIMITS } from './file-ask-limits.ts';
import type { ClientConnection, DisplayHost } from './host.ts';
import { checkAnswer, type PickAnswer, type PickFilter, type PickOptions } from './pick.ts';

export { FILE_ASK_LIMITS };
import { CALL, encodeBody, ERROR, NO_REPLY_EXPECTED, RETURN, SIGNAL, type Message, type Value, type Variant } from './dbus-wire.ts';

export const PORTAL = 'org.freedesktop.portal.Desktop';
export const PORTAL_PATH = '/org/freedesktop/portal/desktop';
const CHOOSER = 'org.freedesktop.portal.FileChooser';
const REQUEST = 'org.freedesktop.portal.Request';
/** FileChooser's version: 3 has `directory` (GTK asks for 3 to choose folders), 4 `current_folder` for OpenFile. */
const VERSION = 4;
/** Response codes (org.freedesktop.portal.Request). */
const SUCCESS = 0;
const CANCELLED = 1;
const ENDED = 2;
/** The display's errors (DisplayError.errno) the desktop's chooser is let go on: no window, no desktop. */
const ENOENT = 2;
const EOPNOTSUPP = 95;
/**
 * When a Response goes (docs/display.md 会话总线与 portal): once (a) the caller, having read all the bus sent it, has
 * looked for more (a read that found nothing or waits, a poll without input: ClientConnection.idle), and (b) it has a
 * match rule the Response matches (its path the handle); (a) for the handle and this long without (b), it goes anyway
 * (a client that adds no rule), still after (a). (a): libdbus (rfd 0.17) reads until the socket is empty in its blocking
 * call, and then waits on the socket without first taking what that read queued: a Response that came before the
 * socket was empty stays in its queue unseen, and it waits for ever. (b): Qt 5 adds its rule once it has the handle,
 * and drops a Response that came before. An answer that comes late (someone chooses) finds both long true.
 */
export const RULE_WAIT_MS = 500;
/** (a) for a client that read all it was sent and does not look for more (none that we know): this long after the read. */
export const LOOK_WAIT_MS = 100;

export const PORTAL_LIMITS = {
  /** Requests at once, waiting or with their Responses held back: of one connection, of all. */
  requests: 8,
  allRequests: 64,
  /**
   * The desktop's file choosers open for requests, of all (and one a window, or a connection with no window); each one
   * opened takes one from a bucket this deep, which gets one back each `chooserMs` (a program that opens and closes
   * them in a loop cannot hold the page).
   */
  choosers: 8,
  chooserMs: 500,
};

/** A filter of a FileAsk: shell globs (`*.txt`) and MIME types (`text/plain`) a file may match. */
export type FileFilter = PickFilter;

/**
 * What the embedder is asked when a program in the box asks for a file chooser (ServiceEvent 'fileAsk', docs/display.md
 * 会话总线与 portal): ask `ask` of process `pid` (`app`: its application, else its program's name; `window`: its window,
 * WindowInfo.id, or null), the desktop's file chooser's options (PickOptions). It is answered with fileAnswer().
 */
export interface FileAsk extends PickOptions {
  ask: number;
  pid: number;
  app: string;
}

/** fileAnswer()'s answer: the chosen paths in the box (and the filter chosen, an index of FileAsk.filters), or a cancel. */
export type FileAnswer = PickAnswer;

/** What the embedder hears: a question, or that question `ask` is void (the program closed it or left, or the page went). */
export type FileAskEvent = ({ type: 'fileAsk' } & FileAsk) | { type: 'fileAskGone'; ask: number };

/** Who is told of a question and that it is void: the embedder's handler (the display's ServiceEvent). */
export type Tell = (event: FileAskEvent) => void;

/**
 * The desktop's file chooser (display.ts pick(), close()): it answers when the embedder does not; it rejects where there
 * is none (EOPNOTSUPP), ENOENT for no window `o.window`, EBUSY for one with a modal window over it. `shown` hears the id
 * of its window, which close() closes (nothing chosen; ENOENT where it is gone).
 */
export interface Chooser {
  pick(o: PickOptions, shown: (id: number) => void): Promise<PickAnswer>;
  close(id: number): void;
}

/** What the portal knows of a process from the display: its application and window, if any. */
export type Caller = (pid: number) => { app: string; window: number | null };

/** The session bus with the portal on it (off the bus until a page attaches): display.bus.js, loaded by bus-gate.ts. */
export interface SessionBus {
  /** Serves a process's connection until it ends. */
  serve(conn: ClientConnection): void;
  portal: FilePortal;
}

/** The display's windows: of each, its process, its id, when it last got the keyboard (a count), its application (or app_id). */
export type Windows = () => (readonly [pid: number, id: number, focused: number, app: string])[];

export function sessionBus(host: Pick<DisplayHost, 'process'>, windows: Windows, log: (message: string) => void, chooser: Chooser | null = null): SessionBus {
  const bus = new Bus(log);
  return { serve: (conn) => void bus.serve(conn), portal: new FilePortal(bus, (pid) => callerOf(pid, windows(), host), log, chooser) };
}

/**
 * The application and window of process `pid`, for its file chooser: of the windows of the process (else of its
 * parent's, and so on up) the one that had the keyboard last, with its application; the program's name where there is
 * no application, and no window where there is none.
 */
export function callerOf(pid: number, windows: ReturnType<Windows>, host: Pick<DisplayHost, 'process'>): { app: string; window: number | null } {
  const name = host.process?.(pid)?.name ?? '';
  for (let p = pid, hops = 0; p > 0 && hops < 64; hops++) {
    let best: ReturnType<Windows>[number] | null = null;
    for (const w of windows) if (w[0] === p && (!best || w[2] >= best[2])) best = w;
    if (best) return { app: best[3] || name, window: best[1] };
    p = host.process?.(p)?.parent ?? 0;
  }
  return { app: name, window: null };
}

interface Request {
  ask: number;
  path: string;
  caller: string;
  kind: FileAsk['kind'];
  multiple: boolean;
  /** The caller's filters as it gave them ((sa(us)) each), and the one it made current. */
  filters: Value[];
  current: Value | null;
  /** SaveFiles: the names of the files to save in the folder chosen. */
  files: string[] | null;
  /** Who was told (the embedder: it hears when it is void), or null. */
  told: Tell | null;
  /** Its window (FileAsk.window); with the desktop's chooser, what closes it (once open). */
  window: number | null;
  close?: () => void;
  /** When the caller had read the reply with its handle and looked for more (performance.now()), or null while not. */
  read: number | null;
}

/** A Response held back: what sends it (`now`: without waiting for (a) again), whether its caller has a rule for it, the time up (RULE_WAIT_MS). */
interface Held {
  send(now?: boolean): void;
  ready(): boolean;
  timer?: ReturnType<typeof setTimeout>;
  going?: boolean;
}

class Invalid extends Error {}

export class FilePortal {
  private readonly bus: Bus;
  private readonly caller: Caller;
  private readonly log: (message: string) => void;
  private service: Service | null = null;
  private tell: Tell | null = null;
  private readonly chooser: Chooser | null;
  /** Requests waiting, by their object path; by their ask. */
  private readonly requests = new Map<string, Request>();
  private readonly asks = new Map<number, Request>();
  private nextAsk = 1;
  private nextToken = 1;
  /** Responses held back (RULE_WAIT_MS), of requests that ended: what sends each now, and whether it may go. */
  private readonly held = new Map<Request, Held>();
  /** Each caller's requests, waiting or held (PORTAL_LIMITS). */
  private readonly mine = new Map<string, Set<Request>>();
  /** The portal of the page that went, which leaves once its Responses are out (or at once when a page comes). */
  private leaving: (() => void) | null = null;
  /** The choosers' bucket (PORTAL_LIMITS.chooserMs): what is in it, as of when. */
  private tokens: number = PORTAL_LIMITS.choosers;
  private filled = performance.now();
  /** Requests refused a chooser, logged at most once a second: how many since the last line, the last one's words, when that line went, what writes the next. */
  private refused = 0;
  private refusal = '';
  private refusedAt = -Infinity;
  private refuseTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(bus: Bus, caller: Caller, log: (message: string) => void, chooser: Chooser | null = null) {
    this.bus = bus;
    this.caller = caller;
    this.log = log;
    this.chooser = chooser;
    bus.onGone = (name) => {
      for (const r of [...(this.mine.get(name) ?? [])]) {
        const h = this.held.get(r);
        if (h) this.drop(r, h);
        else this.end(r, null);
      }
    };
    bus.onRule = (name) => {
      for (const r of [...(this.mine.get(name) ?? [])]) this.release(r);
    };
  }

  /** A page shows the display: the portal takes its name. */
  attach(): void {
    if (this.service) return;
    this.leaving?.();
    const service = this.bus.service((msg) => this.receive(msg, service), FILE_ASK_LIMITS.text);
    this.service = service;
    service.requestName(PORTAL);
  }

  /** The page went: each request waiting is answered 2, then the portal leaves the bus. */
  detach(): void {
    const service = this.service;
    if (!service) return;
    for (const r of [...this.requests.values()]) this.end(r, ENDED);
    this.service = null;
    const leave = (): void => {
      this.leaving = null;
      clearTimeout(timer);
      for (const h of [...this.held.values()]) h.send(true);
      service.close();
    };
    // Its Responses go as they may, the last within RULE_WAIT_MS.
    const timer = this.held.size ? setTimeout(leave, RULE_WAIT_MS) : undefined;
    if (timer === undefined) leave();
    else this.leaving = leave;
  }

  /**
   * Who is asked from now on: the embedder's handler, else (null) the desktop's chooser. The questions the handler had
   * and has no more are answered 2; the choosers open stay.
   */
  watch(tell: Tell | null): void {
    const was = this.tell;
    this.tell = tell;
    if (was && was !== tell) for (const r of [...this.requests.values()]) if (r.told === was) this.end(r, ENDED);
  }

  /** The answer to ask `ask` (checkAnswer: anything else is a cancel, logged). Nothing for an ask that is no more. */
  answer(ask: number, reply: unknown): void {
    const r = this.asks.get(ask);
    if (!r) return;
    r.told = null;
    const a = checkAnswer(reply, r);
    if (!a) this.log(`portal: the answer to file ask ${ask} is taken as a cancel`);
    if (!a || 'cancel' in a) return this.end(r, CANCELLED);
    const { paths, filter } = a;
    const results = new Map<string, Variant>();
    const chosen = r.files ? r.files.map((name) => `${paths[0].replace(/\/+$/, '')}/${name}`) : paths;
    results.set('uris', { sig: 'as', value: chosen.map(fileUri) });
    const current = filter !== undefined ? r.filters[filter] : r.current;
    if (current) results.set('current_filter', { sig: '(sa(us))', value: current });
    // The Response and its header (a path, names: well within 1 KiB) in one message.
    if (encodeBody('ua{sv}', [SUCCESS, results]).length > LIMITS.message - 1024) {
      this.log(`portal: file ask ${ask}: its Response is more than a message holds: the request ends (2)`);
      return this.end(r, ENDED);
    }
    this.end(r, SUCCESS, results);
  }

  /** Request `r` ends: Response `code` (null: none, its caller left), and the embedder hears it is void if it was asked. */
  private end(r: Request, code: number | null, results = new Map<string, Variant>()): void {
    this.requests.delete(r.path);
    this.asks.delete(r.ask);
    r.told?.({ type: 'fileAskGone', ask: r.ask });
    r.close?.();
    const service = this.service;
    if (code === null || !service) return this.forget(r);
    const response = { type: SIGNAL, path: r.path, iface: REQUEST, member: 'Response', dest: r.caller, sig: 'ua{sv}', body: [code, results] };
    const go = (): void => {
      if (this.held.get(r) !== h) return;
      this.drop(r, h);
      service.send(response);
      if (!this.held.size) this.leaving?.();
    };
    const h: Held = {
      // (a) again: what the bus sent it since (a rule's reply, a signal) is read, and the Response comes in a read of its own.
      send: (now): void => {
        if (now) return go();
        if (h.going) return;
        h.going = true;
        clearTimeout(h.timer);
        void service.idle(r.caller, LOOK_WAIT_MS).then(go);
      },
      ready: (): boolean => service.watches(r.caller, response),
    };
    this.held.set(r, h);
    this.release(r);
  }

  /** The Response of `r` goes if it may (RULE_WAIT_MS): (a) for its handle, and a rule for it or the time up. */
  private release(r: Request): void {
    const h = this.held.get(r);
    if (!h || r.read === null) return;
    const left = r.read + RULE_WAIT_MS - performance.now();
    if (left <= 0 || h.ready()) return h.send();
    // Timers may fire a little early: one is set again then.
    h.timer ??= setTimeout(() => {
      h.timer = undefined;
      this.release(r);
    }, left + 1);
  }

  private drop(r: Request, h: Held): void {
    clearTimeout(h.timer);
    this.held.delete(r);
    this.forget(r);
  }

  private forget(r: Request): void {
    const own = this.mine.get(r.caller);
    if (own?.delete(r) && !own.size) this.mine.delete(r.caller);
  }

  private reply(call: Message, sig: string, body: Value[]): void {
    if (!(call.flags & NO_REPLY_EXPECTED)) this.service?.send({ type: RETURN, replySerial: call.serial, dest: call.sender, sig, body });
  }

  private fail(call: Message, name: string, text: string, service = this.service): void {
    if (!(call.flags & NO_REPLY_EXPECTED)) service?.send({ type: ERROR, replySerial: call.serial, dest: call.sender, error: ERR(name), sig: 's', body: [text] });
  }

  private receive(msg: Message, service: Service): void {
    if (msg.type !== CALL || msg.sender === DRIVER) return;
    // The portal of the page that went, on the bus until its Responses are out: a call is answered as once it has left.
    if (service !== this.service) return this.fail(msg, 'ServiceUnknown', `The name ${msg.dest} was not provided by any .service files`, service);
    const call = `${msg.iface ?? ''}.${msg.member}`;
    const request = this.requests.get(msg.path!);
    if (msg.path === PORTAL_PATH) {
      switch (call) {
        case 'org.freedesktop.DBus.Introspectable.Introspect':
        case '.Introspect':
          return this.reply(msg, 's', [PORTAL_XML]);
        case 'org.freedesktop.DBus.Peer.Ping':
          return this.reply(msg, '', []);
        case 'org.freedesktop.DBus.Properties.Get':
        case 'org.freedesktop.DBus.Properties.GetAll':
        case 'org.freedesktop.DBus.Properties.Set':
          return this.property(msg);
        case `${CHOOSER}.OpenFile`:
        case `${CHOOSER}.SaveFile`:
        case `${CHOOSER}.SaveFiles`:
        case '.OpenFile':
        case '.SaveFile':
        case '.SaveFiles':
          return this.choose(msg);
      }
      return this.fail(msg, 'UnknownMethod', `No such method ${call} on ${PORTAL_PATH}`);
    }
    if (request) {
      if (call === `${REQUEST}.Close` || call === '.Close') {
        if (msg.sender !== request.caller) return this.fail(msg, 'AccessDenied', 'only the caller closes its request');
        this.end(request, null);
        return this.reply(msg, '', []);
      }
      if (call === 'org.freedesktop.DBus.Introspectable.Introspect' || call === '.Introspect') return this.reply(msg, 's', [REQUEST_XML]);
      if (call === 'org.freedesktop.DBus.Peer.Ping') return this.reply(msg, '', []);
      return this.fail(msg, 'UnknownMethod', `No such method ${call} on a request`);
    }
    // The paths above the portal's: each has the next element as a child (introspecting tools walk down from /).
    if (msg.member === 'Introspect' && (msg.iface === undefined || msg.iface === 'org.freedesktop.DBus.Introspectable') && `${PORTAL_PATH}/`.startsWith(msg.path === '/' ? '/' : `${msg.path}/`)) {
      const child = PORTAL_PATH.slice(msg.path === '/' ? 1 : msg.path!.length + 1).split('/')[0];
      return this.reply(msg, 's', [`${DOCTYPE}<node><node name="${child}"/></node>\n`]);
    }
    if (msg.member === 'Ping' && msg.iface === 'org.freedesktop.DBus.Peer') return this.reply(msg, '', []);
    return this.fail(msg, 'UnknownObject', `No such object ${msg.path}`);
  }

  private property(msg: Message): void {
    const [iface, name] = msg.body as string[];
    const want = msg.member === 'Get' ? 'ss' : msg.member === 'GetAll' ? 's' : 'ssv';
    if (msg.sig !== want) return this.fail(msg, 'InvalidArgs', `${msg.member} takes (${want}), not (${msg.sig})`);
    if (msg.member === 'Set') return this.fail(msg, 'PropertyReadOnly', `${iface}.${name} cannot be set`);
    if (msg.member === 'GetAll') {
      if (iface === CHOOSER) return this.reply(msg, 'a{sv}', [new Map([['version', { sig: 'u', value: VERSION }]])]);
      if (/^org\.freedesktop\.DBus\.(Properties|Introspectable|Peer)$/.test(iface)) return this.reply(msg, 'a{sv}', [new Map()]);
      return this.fail(msg, 'InvalidArgs', `No such interface "${iface}"`);
    }
    if (iface === CHOOSER && name === 'version') return this.reply(msg, 'v', [{ sig: 'u', value: VERSION }]);
    return this.fail(msg, 'InvalidArgs', `No such property "${name}" of "${iface}"`);
  }

  private choose(msg: Message): void {
    if (msg.sig !== 'ssa{sv}') return this.fail(msg, 'InvalidArgs', `${msg.member} takes (ssa{sv}), not (${msg.sig})`);
    const [, title, options] = msg.body as [string, string, Map<string, Variant>];
    let o: Options;
    try {
      o = parseOptions(msg.member!, options);
    } catch (err) {
      if (err instanceof Invalid) return this.fail(msg, 'InvalidArgs', err.message);
      throw err;
    }
    const caller = msg.sender!;
    const mine = this.mine.get(caller)?.size ?? 0;
    if (mine >= PORTAL_LIMITS.requests || this.requests.size + this.held.size >= PORTAL_LIMITS.allRequests) return this.fail(msg, 'LimitsExceeded', `more than ${mine >= PORTAL_LIMITS.requests ? PORTAL_LIMITS.requests : PORTAL_LIMITS.allRequests} file chooser requests wait`);
    const token = o.token ?? `h5box${this.nextToken++}`;
    const path = `${PORTAL_PATH}/request/${caller.slice(1).replace(/\./g, '_')}/${token}`;
    if (this.requests.has(path)) return this.fail(msg, 'InvalidArgs', `a request with handle_token ${token} waits already`);
    const pid = this.bus.pidOf(caller);
    const { app, window } = this.caller(pid);
    const r: Request = { ask: this.nextAsk++, path, caller, kind: o.kind, multiple: o.multiple, filters: o.rawFilters, current: o.rawCurrent, files: o.files, told: null, window, read: null };
    this.requests.set(path, r);
    this.asks.set(r.ask, r);
    if (!this.mine.has(caller)) this.mine.set(caller, new Set());
    this.mine.get(caller)!.add(r);
    this.reply(msg, 'o', [path]);
    void this.service!.idle(caller, LOOK_WAIT_MS).then(() => {
      r.read = performance.now();
      this.release(r);
    });
    const ask: FileAsk = { ask: r.ask, pid, app: cut(app, FILE_ASK_LIMITS.text), window, kind: o.kind, multiple: o.multiple, title, acceptLabel: o.acceptLabel, filters: o.filters, currentFilter: o.currentFilter, currentName: o.currentName, currentFolder: o.currentFolder };
    // Who answers: the embedder's handler; else the desktop's chooser; else no one, 2 at once (a program falls back to its own dialog).
    if (this.tell) {
      r.told = this.tell;
      return this.tell({ type: 'fileAsk', ...ask });
    }
    if (this.chooser) this.toChooser(r, ask, this.chooser);
    else this.end(r, ENDED);
  }

  /** The line for the requests refused a chooser since the last one: the last one's words, and how many. */
  private logRefused(): void {
    this.log(`portal: ${this.refusal}: the request ends (2)${this.refused > 1 ? ` (${this.refused} requests in the last second)` : ''}`);
    this.refused = 0;
    this.refusedAt = performance.now();
    this.refuseTimer = undefined;
  }

  /**
   * The desktop's chooser answers `r` (`ask` its options): over its window, or alone where that is gone. 2 at once where
   * it cannot open (no desktop, the window has a modal one) and past PORTAL_LIMITS.choosers or one a window (a connection
   * with none), logged.
   */
  private toChooser(r: Request, ask: FileAsk, chooser: Chooser): void {
    const { ask: id, pid, ...o } = ask;
    let open = 0;
    let mine = false;
    for (const x of this.requests.values()) {
      if (!x.close) continue;
      open++;
      mine ||= x.window === r.window && (r.window !== null || x.caller === r.caller);
    }
    const now = performance.now();
    this.tokens = Math.min(PORTAL_LIMITS.choosers, this.tokens + (now - this.filled) / PORTAL_LIMITS.chooserMs);
    this.filled = now;
    const why = mine ? 'a file chooser is open for its window already' : open >= PORTAL_LIMITS.choosers ? `${open} file choosers are open` : this.tokens < 1 ? 'file choosers were opened too often' : '';
    if (why) {
      this.refused++;
      this.refusal = `process ${pid} (${r.caller}): file ask ${id}: ${why}`;
      const wait = this.refusedAt + 1000 - now;
      if (wait <= 0) this.logRefused();
      else this.refuseTimer ??= setTimeout(() => this.logRefused(), wait);
      return this.end(r, ENDED);
    }
    this.tokens--;
    const shown = (window: number): void => {
      r.close = () => {
        // Gone already (answered, its owner gone, the page gone): ENOENT.
        try {
          chooser.close(window);
        } catch {}
      };
    };
    r.close = () => {};
    const pick = (window: number | null): Promise<PickAnswer> => chooser.pick({ ...o, window }, shown);
    pick(o.window)
      .catch((err: { errno?: number }) => (err.errno === ENOENT && o.window !== null && this.asks.get(id) === r ? pick(null) : Promise.reject(err)))
      .then(
        (a) => this.answer(id, a),
        (err: Error & { errno?: number }) => {
          if (this.asks.get(id) !== r) return;
          if (err.errno !== EOPNOTSUPP) this.log(`portal: file ask ${id}: the desktop's file chooser: ${err.message}: the request ends (2)`);
          this.end(r, ENDED);
        },
      );
  }
}

interface Options {
  kind: FileAsk['kind'];
  multiple: boolean;
  token: string | null;
  acceptLabel: string;
  filters: FileFilter[];
  currentFilter: number | null;
  currentName: string;
  currentFolder: string;
  rawFilters: Value[];
  rawCurrent: Value | null;
  files: string[] | null;
}

const encoder = new TextEncoder();
const bytesOf = (s: string): number => encoder.encode(s).length;

/** `s` cut to `max` UTF-8 bytes, at a character's start. */
function cut(s: string, max: number): string {
  const b = encoder.encode(s);
  if (b.length <= max) return s;
  let end = max;
  while (end > 0 && (b[end] & 0xc0) === 0x80) end--;
  return new TextDecoder().decode(b.subarray(0, end));
}

const utf8 = new TextDecoder('utf-8', { fatal: true });
/** A path given as bytes (ay, ended by NUL); null past FILE_ASK_LIMITS.path bytes (not decoded). */
function bytePath(b: Uint8Array, what: string): string | null {
  const end = b.at(-1) === 0 ? b.length - 1 : b.length;
  if (end > FILE_ASK_LIMITS.path) return null;
  const raw = b.subarray(0, end);
  if (raw.includes(0)) throw new Invalid(`${what}: NUL inside`);
  try {
    return utf8.decode(raw);
  } catch {
    throw new Invalid(`${what}: not UTF-8`);
  }
}

/**
 * A filter ((sa(us))), its patterns and types past their number or bytes dropped (its name cut on the wire); null when
 * that drops all it had.
 */
function filter(v: Value, what: string): FileFilter | null {
  const [name, rules] = v as [string, [number, string][]];
  const f: FileFilter = { name, patterns: [], mimes: [] };
  for (const [kind, pattern] of rules) {
    if (kind !== 0 && kind !== 1) throw new Invalid(`${what}: a pattern of kind ${kind}`);
    const list = kind === 0 ? f.patterns : f.mimes;
    if (list.length < FILE_ASK_LIMITS.patterns && bytesOf(pattern) <= FILE_ASK_LIMITS.pattern) list.push(pattern);
  }
  return rules.length && !f.patterns.length && !f.mimes.length ? null : f;
}

/** The options of OpenFile, SaveFile or SaveFiles (a{sv}), checked; options not known are let be. */
function parseOptions(method: string, options: Map<string, Variant>): Options {
  const get = (key: string, sig: string): Value | undefined => {
    const v = options.get(key);
    if (v === undefined) return undefined;
    if (v.sig !== sig) throw new Invalid(`option ${key} is of type ${v.sig}, not ${sig}`);
    return v.value;
  };
  const directory = get('directory', 'b') === true;
  const kind = method === 'SaveFile' ? 'save' : method === 'SaveFiles' || directory ? 'folder' : 'open';
  const token = get('handle_token', 's') as string | undefined;
  if (token !== undefined && !/^[A-Za-z0-9_]{1,64}$/.test(token)) throw new Invalid('handle_token: not 1 to 64 of A-Z, a-z, 0-9 and _');
  get('modal', 'b');
  get('choices', 'a(ssa(ss)s)');
  const rawFilters: Value[] = [];
  const filters: FileFilter[] = [];
  for (const [i, raw] of ((get('filters', 'a(sa(us))') as Value[] | undefined) ?? []).slice(0, FILE_ASK_LIMITS.filters).entries()) {
    const f = filter(raw, `filter ${i}`);
    if (!f) continue;
    rawFilters.push(raw);
    filters.push(f);
  }
  let rawCurrent = (get('current_filter', '(sa(us))') as Value | undefined) ?? null;
  let currentFilter: number | null = null;
  if (rawCurrent) {
    const want = JSON.stringify(rawCurrent);
    const i = rawFilters.findIndex((f) => JSON.stringify(f) === want);
    if (i >= 0) currentFilter = i;
    else {
      // A filter of its own, with no list: the only one there is.
      const own = filters.length ? null : filter(rawCurrent, 'current_filter');
      if (own) {
        filters.push(own);
        rawFilters.push(rawCurrent);
        currentFilter = 0;
      } else rawCurrent = null;
    }
  }
  const label = (get('accept_label', 's') as string | undefined) ?? '';
  const name = (get('current_name', 's') as string | undefined) ?? '';
  let currentName = bytesOf(name) <= FILE_ASK_LIMITS.name ? name : '';
  const folder = get('current_folder', 'ay') as Uint8Array | undefined;
  let currentFolder = (folder && bytePath(folder, 'current_folder')) ?? '';
  const file = get('current_file', 'ay') as Uint8Array | undefined;
  const p = file && kind === 'save' ? bytePath(file, 'current_file') : null;
  if (p) {
    // The file being saved again: where it is, and its name, unless given (and within their bounds).
    const at = p.lastIndexOf('/');
    if (!currentFolder && at >= 0) currentFolder = p.slice(0, at) || '/';
    if (!currentName && bytesOf(p.slice(at + 1)) <= FILE_ASK_LIMITS.name) currentName = p.slice(at + 1);
  }
  let files: string[] | null = null;
  if (method === 'SaveFiles') {
    // Files the program saves: none can be let go, so past the bounds the request is refused.
    const list = (get('files', 'aay') as Uint8Array[] | undefined) ?? [];
    if (list.length > FILE_ASK_LIMITS.paths) throw new Invalid(`files: more than ${FILE_ASK_LIMITS.paths}`);
    files = list.map((b, i) => {
      const name = bytePath(b, `file ${i}`);
      if (name === null) throw new Invalid(`file ${i}: more than ${FILE_ASK_LIMITS.path} bytes`);
      const base = name.slice(name.lastIndexOf('/') + 1);
      if (!base || base === '.' || base === '..') throw new Invalid(`file ${i}: no name`);
      return base;
    });
  }
  return {
    kind,
    multiple: kind === 'open' || kind === 'folder' ? get('multiple', 'b') === true && method === 'OpenFile' : false,
    token: token ?? null,
    // A mnemonic's underscore is the toolkit's: '_Open' is 'Open', '__' is '_'.
    acceptLabel: label.replace(/_(_?)/g, '$1'),
    filters,
    currentFilter,
    currentName,
    currentFolder,
    rawFilters,
    rawCurrent,
    files,
  };
}

/** `file://` URI of absolute path `p`, each segment percent-encoded. */
export const fileUri = (p: string): string => `file://${p.split('/').map(encodeURIComponent).join('/')}`;

const DOCTYPE = `<!DOCTYPE node PUBLIC "-//freedesktop//DTD D-BUS Object Introspection 1.0//EN"
"http://www.freedesktop.org/standards/dbus/1.0/introspect.dtd">
`;
const CHOOSER_METHOD = (name: string): string =>
  `    <method name="${name}"><arg type="s" name="parent_window" direction="in"/><arg type="s" name="title" direction="in"/><arg type="a{sv}" name="options" direction="in"/><arg type="o" name="handle" direction="out"/></method>\n`;
const PORTAL_XML = `${DOCTYPE}<node>
  <interface name="${CHOOSER}">
${CHOOSER_METHOD('OpenFile')}${CHOOSER_METHOD('SaveFile')}${CHOOSER_METHOD('SaveFiles')}    <property name="version" type="u" access="read"/>
  </interface>
  <interface name="org.freedesktop.DBus.Properties">
    <method name="Get"><arg type="s" direction="in"/><arg type="s" direction="in"/><arg type="v" direction="out"/></method>
    <method name="GetAll"><arg type="s" direction="in"/><arg type="a{sv}" direction="out"/></method>
    <method name="Set"><arg type="s" direction="in"/><arg type="s" direction="in"/><arg type="v" direction="in"/></method>
  </interface>
  <interface name="org.freedesktop.DBus.Introspectable"><method name="Introspect"><arg type="s" direction="out"/></method></interface>
  <interface name="org.freedesktop.DBus.Peer"><method name="Ping"/></interface>
</node>
`;
const REQUEST_XML = `${DOCTYPE}<node><interface name="${REQUEST}"><method name="Close"/><signal name="Response"><arg type="u"/><arg type="a{sv}"/></signal></interface></node>\n`;
