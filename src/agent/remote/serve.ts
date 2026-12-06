// The page's side of the remote tools: serveToolkit() connects out to the
// agent's server (a page cannot listen) and runs the calls the server sends
// on the toolkits it serves, sending back results, output as it comes and
// file bytes. The page decides what the server may do with each box
// (allow: groups of operations, paths), and reconnects when the connection
// drops; the server learns from `instance` whether it is still the same box.

import type { CommandLimits } from '../../api/h5box.ts';
import { H5BoxError, isH5BoxError } from '../../api/link.ts';
import { concat as concatBytes } from '../../api/output.ts';
import type { InputOptions } from '../../display/index.ts';
import type { DisplayOps, WindowMatch } from '../display-ops.ts';
import { absoluteGlob, resolvePath, type GrepOptions } from '../files.ts';
import type { ImageLimits } from '../image.ts';
import { ToolError } from '../text.ts';
import { readAgentNotes, type AgentToolkit, type ShellOps } from '../toolkit.ts';
import { Channel, InStream, OutStream } from './channel.ts';
import {
  AUDIT_WAIT_MAX_MS,
  CLOSE,
  DEFAULT_LIMITS,
  DEFAULT_TOOL_GROUPS,
  HANDSHAKE_LIMITS,
  PROTOCOL,
  RemoteError,
  TOOL_GROUPS,
  VERSIONS,
  bytesArg,
  checkLimits,
  toBase64,
  toWire,
  type BoxInfo,
  type Limits,
  type Message,
  type ToolGroup,
} from './protocol.ts';
import type { Transport } from './transport.ts';

/** What the server may do with a box. */
export interface AllowOptions {
  /**
   * Groups of operations (default: all but `audit`, reading the box's audit
   * record, which the page must name). Commands (exec, shell, jobs) reach the
   * whole box whatever the paths say.
   */
  tools?: ToolGroup[];
  /** Directories the file tools may read and search (default: all of the box). */
  read?: string[];
  /** Directories the file tools may change (default: all of the box). */
  write?: string[];
}

export interface ServeOptions {
  /** The box's name on the connection. Default "box". */
  name?: string;
  /**
   * Shown to the server in hello, for it to check (a one-time token, or
   * whatever the embedder's server gave the page). A function is called for
   * each connection (a fresh token each time). Never stored or logged here.
   */
  credential?: string | (() => string | Promise<string>);
  allow?: AllowOptions;
  /** What this side accepts (protocol.ts, Limits). */
  limits?: Partial<Limits>;
  /** With a function to connect: connect again when the connection drops (doubling delays, 1 to 30 s). Default true. */
  reconnect?: boolean;
  /** Calls under way at once; more are refused (busy). Default 256. */
  maxCalls?: number;
  /** Milliseconds between pings; the connection is closed after three times as long without a message. Default 15000. */
  pingMs?: number;
}

export type ServeState = 'connecting' | 'online' | 'offline' | 'closed';

interface Served {
  info: BoxInfo;
  kit: AgentToolkit;
  read: string[];
  write: string[];
  /** Shells the server opened (shell.open); 0 is the toolkit's own. */
  shells: Map<number, ShellOps>;
  nextShell: number;
  /** audit.note's allowance (a token bucket): notes left, and when it was last topped up. */
  notes: { left: number; at: number };
  /** Checkpoints the server took (snapshot.take), across connections: the only ones it may list, restore or drop. */
  checkpoints: Set<number>;
}

interface Running {
  id: number;
  op: Op;
  channel: Channel;
  served: Served;
  ac: AbortController;
  stream: boolean;
  done: boolean;
  upload?: InStream;
  download?: OutStream;
  /** Output held while the transport is congested, and bytes dropped of it per stream. */
  held: { stream: 'stdout' | 'stderr'; data: Uint8Array }[];
  heldBytes: number;
  skipped: { stdout: number; stderr: number };
  flushTimer: ReturnType<typeof setTimeout> | null;
}

/** What a lite box (docs/lite.md) has not: background jobs, checkpoints, an audit record to read, a display. */
const LITE_LACKS: readonly ToolGroup[] = ['jobs', 'snapshot', 'audit', 'display'];
/** Output bytes in one event; output held for a call while the connection is congested. */
const EVENT_BYTES = 32 * 1024;
const EVENT_HOLD = 256 * 1024;
const RETRY_FIRST_MS = 1000;
const RETRY_LAST_MS = 30000;
const WELCOME_MS = 15000;
/** Close codes after which connecting again would not help. */
const FINAL = new Set<number>([CLOSE.UNAUTHORIZED, CLOSE.VERSION, CLOSE.REPLACED]);

const GROUP_TEXT: Record<ToolGroup, string> = {
  exec: 'running commands (exec)',
  shell: 'the shell session',
  jobs: 'background jobs',
  read: 'reading files',
  write: 'changing files',
  search: 'searching files',
  snapshot: 'taking and restoring checkpoints',
  audit: 'reading the audit record',
  display: 'using the desktop',
};
/** audit.note: notes a second a box takes from the server, and at most at once. */
const NOTE_RATE = 50;
const NOTE_BURST = 100;

function randomId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(36).padStart(2, '0')).join('');
}

function roots(list: string[] | undefined): string[] {
  return (list ?? ['/']).map((r) => resolvePath('/', r));
}

const under = (path: string, list: string[]) => list.some((r) => r === '/' || path === r || path.startsWith(`${r}/`));

/**
 * Serves `toolkit`'s box to the agent's server over a connection the page
 * makes: a Transport, or a function that makes one (then the page connects
 * again after the connection drops). See docs/agent-remote.md.
 */
export function serveToolkit(toolkit: AgentToolkit, connect: Transport | (() => Transport | Promise<Transport>), options: ServeOptions = {}): ToolkitServer {
  return new ToolkitServer(toolkit, connect, options);
}

export class ToolkitServer {
  state: ServeState = 'connecting';
  /** Resolves when the server first welcomes the page; rejects if it never does (refused, or closed). */
  readonly ready: Promise<void>;
  private readonly boxes = new Map<string, Served>();
  private readonly calls = new Map<number, Running>();
  private readonly connect: () => Transport | Promise<Transport>;
  private readonly reconnect: boolean;
  private readonly options: ServeOptions;
  private readonly limits: Limits;
  private readonly listeners: ((state: ServeState, reason: string) => void)[] = [];
  private channel: Channel | null = null;
  /** Names the connection in the audit record (audit.note's `connection`): new each time the page connects. */
  private connectionId = '';
  private welcomeTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryMs = RETRY_FIRST_MS;
  private refused = '';
  private settle: { resolve(): void; reject(err: Error): void } | null = null;

  constructor(toolkit: AgentToolkit, connect: Transport | (() => Transport | Promise<Transport>), options: ServeOptions = {}) {
    this.options = options;
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
    checkLimits(this.limits);
    this.connect = typeof connect === 'function' ? connect : () => connect;
    this.reconnect = typeof connect === 'function' && options.reconnect !== false;
    this.ready = new Promise((resolve, reject) => (this.settle = { resolve, reject }));
    this.ready.catch(() => {});
    this.add(toolkit, { name: options.name, allow: options.allow });
    void this.open();
  }

  /** Called when `state` changes, with the reason. */
  onStatus(listener: (state: ServeState, reason: string) => void): void {
    this.listeners.push(listener);
  }

  /** The boxes served, by name. */
  names(): string[] {
    return [...this.boxes.keys()];
  }

  /** Serves another box on the same connection. */
  add(toolkit: AgentToolkit, options: { name?: string; allow?: AllowOptions } = {}): BoxInfo {
    const name = options.name ?? 'box';
    if (this.boxes.has(name)) throw new RemoteError('invalid', `a box named ${name} is served already`);
    const lite = toolkit.mode === 'lite';
    const asked = options.allow?.tools ?? [...DEFAULT_TOOL_GROUPS];
    for (const t of asked) if (!TOOL_GROUPS.includes(t)) throw new RemoteError('invalid', `no tool group ${t}`);
    // What a lite box cannot do is not offered at all.
    const tools = lite ? asked.filter((t) => !LITE_LACKS.includes(t)) : asked;
    const info: BoxInfo = {
      name,
      instance: randomId(),
      tools: [...tools],
      ...(toolkit.box.audit?.enabled ? { audit: true } : {}),
      ...(lite ? { mode: 'lite' as const } : {}),
      ...(toolkit.options.images !== false ? { images: true } : {}),
    };
    const notes = { left: NOTE_BURST, at: performance.now() };
    const read = roots(options.allow?.read);
    this.boxes.set(name, { info, kit: toolkit, read, write: roots(options.allow?.write), shells: new Map(), nextShell: 1, notes, checkpoints: new Set() });
    if (this.state === 'online') this.channel?.sendNow({ t: 'box', box: info });
    return { ...info };
  }

  /** Stops serving a box: the server is told it is gone, its calls are ended, the shells the server opened are closed. */
  async remove(name: string, reason = 'the page stopped serving it'): Promise<void> {
    const served = this.boxes.get(name);
    if (!served) return;
    this.boxes.delete(name);
    for (const r of this.calls.values()) if (r.served === served) this.end(r, new RemoteError('box_lost', reason));
    if (this.state === 'online') this.channel?.sendNow({ t: 'gone', box: name, reason });
    await Promise.all([...served.shells.values()].map((s) => s.close().catch(() => {})));
  }

  /** Stops serving every box and closes the connection; the server is told the boxes are gone. */
  async close(reason = 'the page closed the connection'): Promise<void> {
    if (this.state === 'closed') return;
    const names = [...this.boxes.keys()];
    await Promise.all(names.map((n) => this.remove(n, reason)));
    this.status('closed', reason);
    this.stopTimers();
    this.channel?.close(CLOSE.NORMAL, reason);
  }

  private status(state: ServeState, reason: string): void {
    if (state === this.state || this.state === 'closed') return;
    this.state = state;
    if (state === 'closed') this.settle?.reject(new RemoteError('closed', reason));
    if (state === 'online') this.settle?.resolve();
    if (state === 'online' || state === 'closed') this.settle = null;
    for (const l of this.listeners) l(state, reason);
  }

  private stopTimers(): void {
    if (this.welcomeTimer) clearTimeout(this.welcomeTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.welcomeTimer = this.retryTimer = null;
  }

  // --- the connection ----------------------------------------------------------------

  private async open(): Promise<void> {
    this.retryTimer = null;
    this.status('connecting', 'connecting');
    this.refused = '';
    let transport: Transport;
    try {
      transport = await this.connect();
    } catch (err) {
      return this.dropped(null, 1006, String((err as Error)?.message ?? err));
    }
    if (this.state === 'closed') return transport.close(CLOSE.NORMAL, 'closed');
    const ch: Channel = new Channel(transport, {
      message: (m) => this.message(ch, m),
      data: (id, chunk, end) => {
        const r = this.calls.get(id);
        if (r?.channel === ch && r.upload && !r.upload.push(chunk, end)) ch.close(CLOSE.PROTOCOL, `DATA beyond the credit on stream ${id}`);
      },
      closed: (code, reason) => this.dropped(ch, code, reason),
    });
    this.channel = ch;
    this.connectionId = randomId();
    let credential: string | undefined;
    try {
      const c = this.options.credential;
      credential = typeof c === 'function' ? await c() : c;
    } catch (err) {
      return ch.close(CLOSE.NORMAL, `no credential: ${(err as Error)?.message ?? err}`);
    }
    if (ch.closed) return;
    ch.sendNow({ t: 'hello', protocol: PROTOCOL, versions: [...VERSIONS], credential, boxes: [...this.boxes.values()].map((s) => s.info), limits: this.limits });
    this.welcomeTimer = setTimeout(() => ch.close(CLOSE.TIMEOUT, 'the server did not answer hello'), WELCOME_MS);
  }

  private dropped(ch: Channel | null, code: number, reason: string): void {
    if (ch && ch !== this.channel) return;
    this.channel = null;
    if (this.welcomeTimer) clearTimeout(this.welcomeTimer);
    this.welcomeTimer = null;
    // Calls belong to their connection: what runs is ended (the server has already given up on them).
    for (const r of [...this.calls.values()]) this.end(r, new RemoteError('disconnected', 'the connection dropped'), false);
    if (this.state === 'closed') return;
    const why = this.refused || reason || `the connection closed (${code})`;
    if (!this.reconnect || this.refused || FINAL.has(code)) return this.status('closed', why);
    this.status('offline', why);
    this.retryTimer = setTimeout(() => void this.open(), this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, RETRY_LAST_MS);
  }

  private message(ch: Channel, m: Message): void {
    if (ch !== this.channel) return;
    if (ch.local === HANDSHAKE_LIMITS) {
      if (m.t === 'refused') {
        this.refused = `the server refused the connection: ${String(m.reason)}`;
        return;
      }
      if (m.t !== 'welcome') return ch.close(CLOSE.PROTOCOL, `expected a welcome, got ${m.t}`);
      if (!VERSIONS.includes(m.version)) return ch.close(CLOSE.VERSION, `the server chose version ${m.version}; this page speaks ${VERSIONS.join(', ')}`);
      ch.peer = checkLimits(m.limits);
      ch.local = this.limits;
      if (this.welcomeTimer) clearTimeout(this.welcomeTimer);
      this.welcomeTimer = null;
      this.retryMs = RETRY_FIRST_MS;
      ch.heartbeat(this.options.pingMs ?? 15000);
      this.status('online', 'welcomed');
      return;
    }
    if (m.t === 'call') this.start(ch, m);
    else if (m.t === 'cancel') this.cancel(m.id);
    else if (m.t === 'credit') {
      const r = this.calls.get(m.id);
      if (r?.channel === ch) r.download?.grant(m.n);
    }
    // Other types are ignored (later versions may add some).
  }

  // --- calls -------------------------------------------------------------------------

  private start(ch: Channel, m: Extract<Message, { t: 'call' }>): void {
    if (!Number.isSafeInteger(m.id) || this.calls.has(m.id)) return ch.close(CLOSE.PROTOCOL, `a call with id ${m.id}`);
    const reply = (error: Error) => ch.sendNow({ t: 'error', id: m.id, error: toWire(error) });
    const served = this.boxes.get(m.box);
    if (!served) return void reply(new RemoteError('unknown_box', `no box named ${m.box} here`));
    const op = Object.hasOwn(OPS, m.op) ? OPS[m.op] : undefined;
    if (!op) return void reply(new RemoteError('unknown_op', `no operation ${m.op}`));
    if (op.group === 'audit' && !served.info.tools.includes('audit')) {
      return void reply(new RemoteError('not_allowed', "reading the box's audit record is not allowed: the page must list 'audit' in allow.tools (it is not there by default)"));
    }
    if (op.group === 'display' && !served.info.tools.includes('display')) {
      return void reply(new RemoteError('not_allowed', "the desktop is not allowed: the page must list 'display' in allow.tools (it is not there by default)"));
    }
    if (op.group && !served.info.tools.includes(op.group)) return void reply(new ToolError(`${GROUP_TEXT[op.group]} is not allowed in this box`));
    if (this.calls.size >= (this.options.maxCalls ?? 256)) return void reply(new RemoteError('busy', 'too many calls under way'));
    const r: Running = { id: m.id, op, channel: ch, served, ac: new AbortController(), stream: m.stream === true, done: false, held: [], heldBytes: 0, skipped: { stdout: 0, stderr: 0 }, flushTimer: null };
    const args = m.args && typeof m.args === 'object' ? m.args : {};
    // Set up now: DATA frames may follow the call at once. An image read goes as a download does.
    if (m.op === 'files.upload') r.upload = new InStream(ch, m.id);
    if (m.op === 'files.download' || m.op === 'display.capture' || (m.op === 'files.read' && args.image != null)) r.download = new OutStream(ch, m.id);
    this.calls.set(m.id, r);
    const ctx: Ctx = {
      kit: served.kit,
      served,
      channel: ch,
      connection: this.connectionId,
      signal: r.ac.signal,
      stream: r.stream,
      emit: (s, d) => this.emit(r, s, d),
      upload: r.upload,
      download: r.download,
    };
    Promise.resolve()
      .then(() => op.run(ctx, args))
      .then(
        (value) => this.finish(r, { t: 'result', id: r.id, value: value ?? null }),
        (err) => this.end(r, err),
      );
  }

  private cancel(id: number): void {
    const r = this.calls.get(id);
    if (!r) return;
    r.ac.abort();
    r.upload?.fail(new RemoteError('cancelled', 'cancelled'));
    r.download?.fail(new RemoteError('cancelled', 'cancelled'));
    // Calls that stop on the signal answer for themselves (exec and the shell with their own result).
    if (!r.op.abortable) this.end(r, new RemoteError('cancelled', 'the call was cancelled'));
  }

  /** Ends a call with an error (sent unless `tell` is false); its result, if one comes later, is dropped. */
  private end(r: Running, err: unknown, tell = true): void {
    if (r.done) return;
    r.ac.abort();
    r.upload?.fail(new RemoteError('cancelled', 'ended'));
    r.download?.fail(new RemoteError('cancelled', 'ended'));
    this.finish(r, tell ? { t: 'error', id: r.id, error: toWire(err) } : null);
  }

  private finish(r: Running, msg: Message | null): void {
    if (r.done) return;
    r.done = true;
    if (this.calls.get(r.id) === r) this.calls.delete(r.id);
    if (r.flushTimer) clearTimeout(r.flushTimer);
    if (!msg || r.channel.closed) return;
    this.flush(r, true);
    r.channel.send(msg).catch((err) => r.channel.sendNow({ t: 'error', id: r.id, error: toWire(err) }));
  }

  /** Output of a call, sent as events; held (start and end kept) while the connection is congested. */
  private emit(r: Running, stream: 'stdout' | 'stderr', data: Uint8Array): void {
    if (r.done || !r.stream) return;
    for (let at = 0; at < data.byteLength; at += EVENT_BYTES) {
      const piece = data.slice(at, at + EVENT_BYTES);
      if (r.held.length === 0 && !r.channel.congested()) {
        r.channel.sendNow({ t: 'event', id: r.id, stream, data: toBase64(piece) });
        continue;
      }
      r.held.push({ stream, data: piece });
      r.heldBytes += piece.byteLength;
      while (r.heldBytes > EVENT_HOLD && r.held.length > 1) {
        const old = r.held.shift()!;
        r.heldBytes -= old.data.byteLength;
        r.skipped[old.stream] += old.data.byteLength;
      }
    }
    if (r.held.length && !r.flushTimer) r.flushTimer = setTimeout(() => this.flush(r, false), 20);
  }

  private flush(r: Running, force: boolean): void {
    r.flushTimer = null;
    while (r.held.length && (force || !r.channel.congested())) {
      const { stream, data } = r.held.shift()!;
      r.heldBytes -= data.byteLength;
      const skipped = r.skipped[stream];
      r.skipped[stream] = 0;
      r.channel.sendNow({ t: 'event', id: r.id, stream, data: toBase64(data), ...(skipped ? { skipped } : {}) });
    }
    if (r.held.length && !r.done) r.flushTimer = setTimeout(() => this.flush(r, false), 20);
  }
}

// --- operations ----------------------------------------------------------------------

interface Ctx {
  kit: AgentToolkit;
  served: Served;
  channel: Channel;
  connection: string;
  signal: AbortSignal;
  stream: boolean;
  emit(stream: 'stdout' | 'stderr', data: Uint8Array): void;
  upload?: InStream;
  download?: OutStream;
}

type Args = Record<string, unknown>;

interface Op {
  /** The group the page must allow; null: always allowed. */
  group: ToolGroup | null;
  /** It stops when cancelled and answers for itself (else a cancel answers at once). */
  abortable?: boolean;
  run(c: Ctx, a: Args): Promise<unknown>;
}

const str = (a: Args, k: string): string => {
  if (typeof a[k] !== 'string') throw new RemoteError('invalid', `${k} must be a string`);
  return a[k] as string;
};
const opt = <T>(a: Args, k: string): T | undefined => (a[k] === null ? undefined : (a[k] as T | undefined));
/**
 * The id of a checkpoint the server took. Any other, the page's own
 * included, is answered as the box answers for one it does not have.
 */
const ownCheckpoint = (c: Ctx, a: Args): number => {
  if (!Number.isSafeInteger(a.id)) throw new RemoteError('invalid', 'id must be an integer');
  const id = a.id as number;
  if (!c.served.checkpoints.has(id)) throw new H5BoxError(`ENOENT: no snapshot ${id}`, 2);
  return id;
};

/** `path` resolved, if the box lets the server `mode` it: below an allowed directory, not through a symbolic link. */
async function allowed(c: Ctx, path: unknown, mode: 'read' | 'write'): Promise<string> {
  const abs = await c.kit.files.resolve(path as string);
  const list = mode === 'write' ? c.served.write : c.served.read;
  if (list.includes('/')) return abs;
  const root = list.find((r) => abs === r || abs.startsWith(`${r}/`));
  if (root === undefined) throw new ToolError(`${abs} is outside what this box lets you ${mode === 'write' ? 'change' : 'read'} (${list.join(', ')})`);
  let dir = root;
  for (const name of abs.slice(root.length).split('/').filter(Boolean)) {
    const entry = (await c.kit.box.readDirectory(dir).catch(() => [])).find((e) => e.name === name);
    if (!entry) break;
    const next = dir === '/' ? `/${name}` : `${dir}/${name}`;
    if (entry.type === 'symlink') throw new ToolError(`${next} is a symbolic link: in this box, paths may not go through links`);
    dir = next;
  }
  return abs;
}

async function shellOf(c: Ctx, id: unknown): Promise<ShellOps> {
  if (id === undefined || id === null || id === 0) return c.kit.shell();
  const sh = c.served.shells.get(id as number);
  if (!sh) throw new RemoteError('invalid', `no shell ${id}`);
  return sh;
}

/**
 * The limits a call asks for (`limits`, as box.exec takes them), no looser
 * than the page's own for its toolkit: each the smaller of the two.
 */
function limitsArg(c: Ctx, a: Args): CommandLimits | undefined {
  const own = c.kit.options.limits;
  const asked = a.limits;
  if (asked === undefined || asked === null) return own;
  if (typeof asked !== 'object' || Array.isArray(asked)) throw new RemoteError('invalid', 'limits must be an object');
  const out: CommandLimits = { ...own };
  for (const key of ['memoryBytes', 'tasks', 'cpuMs'] as const) {
    const v = (asked as Record<string, unknown>)[key];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'number' || !(v > 0) || !Number.isFinite(v)) throw new RemoteError('invalid', `limits.${key} must be a positive number`);
    out[key] = Math.min(out[key] ?? Infinity, v);
  }
  return out;
}

/** What files.read's `image` asks of an image (the server's limits), or null: no image asked for, or the page gives none. */
function imageArg(c: Ctx, v: unknown): ImageLimits | null {
  if (v === undefined || v === null || c.kit.options.images === false) return null;
  const { maxSide, maxBytes } = v as Partial<ImageLimits>;
  if (!Number.isSafeInteger(maxSide) || !Number.isSafeInteger(maxBytes) || maxSide! < 1 || maxBytes! < 1) throw new RemoteError('invalid', 'image must be { maxSide, maxBytes }, positive integers');
  return { maxSide: maxSide!, maxBytes: maxBytes! };
}

/** The box's display (a lite box has none, and is never offered the group). */
function displayOf(c: Ctx): DisplayOps {
  if (!c.kit.display) throw new ToolError('this box has no desktop');
  return c.kit.display;
}

/** The server's call is an agent's, whatever it says; with the output its coordinates were worked out for, if it gives one. */
function agentOptions(a: Args): InputOptions {
  const sync = a.sync === true ? { sync: true } : {};
  const output = a.output;
  if (output === undefined || output === null) return { source: 'agent', ...sync };
  if (typeof output !== 'object' || Array.isArray(output)) throw new RemoteError('invalid', 'output must be { width, height, scale }');
  const { width, height, scale } = output as Record<string, unknown>;
  return { source: 'agent', output: { width: width as number, height: height as number, scale: scale as number }, ...sync };
}

/** Longest a display.wait waits. */
const DISPLAY_WAIT_MAX_MS = 60000;

/** Connections with an audit.read waiting for events (one each at a time). */
const auditWaiting = new WeakSet<Channel>();

/** Takes one of a box's audit.note allowance; false if none is left. */
function takeNote(s: Served): boolean {
  const now = performance.now();
  s.notes.left = Math.min(NOTE_BURST, s.notes.left + ((now - s.notes.at) / 1000) * NOTE_RATE);
  s.notes.at = now;
  if (s.notes.left < 1) return false;
  s.notes.left--;
  return true;
}

const count = (a: Args, k: string, fallback: number): number => {
  const v = a[k] ?? fallback;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new RemoteError('invalid', `${k} must be a number, 0 or more`);
  return Math.floor(v);
};

/** Resolves when `signal` aborts. */
const aborted = (signal: AbortSignal) => new Promise<void>((resolve) => (signal.aborted ? resolve() : signal.addEventListener('abort', () => resolve(), { once: true })));

const OPS: Record<string, Op> = {
  exec: {
    group: 'exec',
    abortable: true,
    async run(c, a) {
      const command = a.command;
      if (typeof command !== 'string' && !(Array.isArray(command) && command.every((x) => typeof x === 'string'))) throw new RemoteError('invalid', 'command must be a string or an array of strings');
      const options = {
        cwd: opt<string>(a, 'cwd'),
        env: opt<Record<string, string>>(a, 'env'),
        stdin: bytesArg(a.stdin),
        timeoutMs: opt<number>(a, 'timeoutMs'),
        killGraceMs: opt<number>(a, 'killGraceMs'),
        maxOutputBytes: opt<number>(a, 'maxOutputBytes'),
        shell: opt<string>(a, 'shell'),
        limits: limitsArg(c, a),
        signal: c.signal,
        onStdout: c.stream ? (d: Uint8Array) => c.emit('stdout', d) : undefined,
        onStderr: c.stream ? (d: Uint8Array) => c.emit('stderr', d) : undefined,
      };
      if (a.binary !== true) return c.kit.exec(command, options);
      const r = await c.kit.exec(command, { ...options, encoding: 'buffer' });
      return { ...r, stdout: { b64: toBase64(r.stdout) }, stderr: { b64: toBase64(r.stderr) } };
    },
  },
  'shell.open': {
    group: 'shell',
    async run(c, a) {
      const sh = await c.kit.openShell({
        ...c.kit.options,
        cwd: opt(a, 'cwd') ?? c.kit.options.cwd,
        env: { ...c.kit.options.env, ...opt<Record<string, string>>(a, 'env') },
        limits: limitsArg(c, a),
      });
      const id = c.served.nextShell++;
      c.served.shells.set(id, sh);
      return { shell: id };
    },
  },
  'shell.run': {
    group: 'shell',
    abortable: true,
    async run(c, a) {
      const sh = await shellOf(c, a.shell);
      return sh.run(str(a, 'command'), {
        timeoutMs: opt(a, 'timeoutMs'),
        maxOutputBytes: opt(a, 'maxOutputBytes'),
        limits: limitsArg(c, a),
        signal: c.signal,
        onOutput: c.stream ? (d, s) => c.emit(s, d) : undefined,
      });
    },
  },
  'shell.restart': { group: 'shell', run: async (c, a) => (await shellOf(c, a.shell)).restart() },
  'shell.cwd': { group: 'shell', run: async (c, a) => (await shellOf(c, a.shell)).cwd() },
  'shell.close': {
    group: 'shell',
    async run(c, a) {
      // The toolkit's own shell starts again on its next use.
      await (await shellOf(c, a.shell)).close();
      c.served.shells.delete(a.shell as number);
    },
  },
  'jobs.start': {
    group: 'jobs',
    run: (c, a) => {
      // The desktop's run (source 'agent'): its windows are an agent's, said here as its process starts (not a round trip later).
      if (a.source !== undefined && a.source !== 'agent') throw new RemoteError('invalid', "source must be 'agent'");
      const source = a.source === 'agent' && c.served.info.tools.includes('display') ? ('agent' as const) : undefined;
      return c.kit.jobs.start(str(a, 'command'), { cwd: opt(a, 'cwd'), env: opt(a, 'env'), limits: limitsArg(c, a), source });
    },
  },
  'jobs.read': { group: 'jobs', run: async (c, a) => c.kit.jobs.read(a.id as number) },
  'jobs.wait': {
    group: 'jobs',
    abortable: true,
    async run(c, a) {
      const id = a.id as number;
      return Promise.race([c.kit.jobs.wait(id, opt(a, 'timeoutMs')), aborted(c.signal).then(() => c.kit.jobs.read(id))]);
    },
  },
  'jobs.kill': { group: 'jobs', run: (c, a) => c.kit.jobs.kill(a.id as number, opt(a, 'graceMs')) },
  'jobs.list': { group: 'jobs', run: async (c) => c.kit.jobs.list() },
  'jobs.forget': { group: 'jobs', run: async (c, a) => c.kit.jobs.forget(a.id as number) },
  'jobs.killAll': { group: 'jobs', run: (c, a) => c.kit.jobs.killAll(opt(a, 'graceMs')) },
  // The server's own checkpoints only: those the page took (H5Box.snapshot()) are the user's way back.
  'snapshot.take': {
    group: 'snapshot',
    async run(c) {
      const info = await c.kit.checkpoint();
      c.served.checkpoints.add(info.id);
      return info;
    },
  },
  'snapshot.restore': {
    group: 'snapshot',
    async run(c, a) {
      const processes = opt<string>(a, 'processes');
      if (processes !== undefined && processes !== 'kill' && processes !== 'keep') throw new RemoteError('invalid', 'processes must be "kill" or "keep"');
      return c.kit.rollback(ownCheckpoint(c, a), { processes });
    },
  },
  'snapshot.drop': {
    group: 'snapshot',
    async run(c, a) {
      const id = ownCheckpoint(c, a);
      await c.kit.dropCheckpoint(id);
      c.served.checkpoints.delete(id);
    },
  },
  'snapshot.list': {
    group: 'snapshot',
    async run(c) {
      const all = await c.kit.checkpoints();
      // Those the page dropped meanwhile are forgotten.
      const own = c.served.checkpoints;
      const present = new Set(all.map((s) => s.id));
      for (const id of own) if (!present.has(id)) own.delete(id);
      return all.filter((s) => own.has(s.id));
    },
  },
  'files.resolve': { group: 'read', run: (c, a) => c.kit.files.resolve(a.path as string) },
  'files.info': { group: 'read', run: async (c, a) => c.kit.files.info(await allowed(c, a.path, 'read')) },
  'files.read': {
    group: 'read',
    async run(c, a) {
      const path = await allowed(c, a.path, 'read');
      const image = imageArg(c, a.image);
      const r = await c.kit.files.read(path, { offset: opt(a, 'offset'), limit: opt(a, 'limit'), image: image ?? undefined });
      if (!('given' in r)) return r;
      // The image's bytes go as DATA frames before the result, as a download's do.
      await c.download!.write(r.given.data, true);
      const { data, ...given } = r.given;
      return { path: r.path, image: r.image, given: { ...given, bytes: data.byteLength } };
    },
  },
  'files.readText': { group: 'read', run: async (c, a) => c.kit.files.readText(await allowed(c, a.path, 'read')) },
  'files.list': { group: 'read', run: async (c, a) => c.kit.files.list(await allowed(c, a.path, 'read'), { depth: opt(a, 'depth'), hidden: opt(a, 'hidden') }) },
  'files.glob': {
    group: 'search',
    async run(c, a) {
      const pattern = str(a, 'pattern');
      const base = await c.kit.files.resolve(opt<string>(a, 'path') ?? '.');
      const limited = !c.served.read.includes('/');
      // The walk starts at the pattern's fixed part: it must be inside.
      if (limited) await allowed(c, absoluteGlob(pattern, base).root, 'read');
      const r = await c.kit.files.glob(pattern, { path: base, hidden: opt(a, 'hidden'), noIgnore: opt(a, 'noIgnore'), limit: opt(a, 'limit') });
      return limited ? { ...r, paths: r.paths.filter((p) => under(p, c.served.read)) } : r;
    },
  },
  'files.grep': {
    group: 'search',
    async run(c, a) {
      const { path, ...options } = a;
      return c.kit.files.grep(str(a, 'pattern'), { ...(options as GrepOptions), path: await allowed(c, path ?? '.', 'read') });
    },
  },
  'files.write': { group: 'write', run: async (c, a) => c.kit.files.write(await allowed(c, a.path, 'write'), str(a, 'content')) },
  'files.replace': {
    group: 'write',
    async run(c, a) {
      const path = await allowed(c, await allowed(c, a.path, 'read'), 'write');
      return c.kit.files.replace(path, str(a, 'oldStr'), str(a, 'newStr'), { replaceAll: opt(a, 'replaceAll') });
    },
  },
  'files.insert': {
    group: 'write',
    async run(c, a) {
      const path = await allowed(c, await allowed(c, a.path, 'read'), 'write');
      return c.kit.files.insert(path, a.after as number, str(a, 'text'));
    },
  },
  'files.remove': { group: 'write', run: async (c, a) => c.kit.files.remove(await allowed(c, a.path, 'write'), { recursive: opt(a, 'recursive') }) },
  'files.download': {
    group: 'read',
    abortable: true,
    async run(c, a) {
      const path = await allowed(c, a.path, 'read');
      const out = c.download!;
      const box = c.kit.box;
      const st = await c.kit.files.info(path);
      if (st.type === 'directory') throw new ToolError(`${path} is a directory`);
      const step = 1 << 20;
      let bytes = 0;
      const file = await box.openFile(path, 'binary').catch((err) => {
        // Read-only files (a page's Blob, a read-only mount) cannot be opened for writing, nor any in a lite box: read them whole.
        if (isH5BoxError(err, 'EROFS') || isH5BoxError(err, 'EACCES') || isH5BoxError(err, 'EOPNOTSUPP')) return null;
        throw err;
      });
      try {
        if (!file) {
          const all = await box.readFile(path);
          bytes = all.byteLength;
          await out.write(all, true);
          return { path, bytes };
        }
        for (;;) {
          if (c.signal.aborted) throw new RemoteError('cancelled', 'cancelled');
          const chunk = await file.read(step);
          bytes += chunk.byteLength;
          await out.write(chunk, chunk.byteLength === 0);
          if (chunk.byteLength === 0) return { path, bytes };
        }
      } finally {
        await file?.close().catch(() => {});
      }
    },
  },
  'files.upload': {
    group: 'write',
    abortable: true,
    async run(c, a) {
      const path = await allowed(c, a.path, 'write');
      const box = c.kit.box;
      const input = c.upload!;
      const slash = path.lastIndexOf('/');
      const dir = path.slice(0, slash) || '/';
      // Written beside it and renamed at the end: the file is whole or not there.
      const tmp = `${dir === '/' ? '' : dir}/.${path.slice(slash + 1)}.upload-${randomId()}`;
      await box.createDirectory(dir, { recursive: true }).catch(() => {});
      // A lite box has no open files: what comes is kept here and written whole.
      const file = box.mode === 'lite' ? null : await box.createFile(tmp, 'binary');
      const kept: Uint8Array[] = [];
      let bytes = 0;
      try {
        for (;;) {
          const chunk = await input.next();
          if (chunk === null) break;
          if (!chunk.byteLength) continue;
          if (file) bytes += await file.write(chunk);
          else {
            kept.push(chunk);
            bytes += chunk.byteLength;
          }
        }
        if (file) await file.close();
        else await box.writeFile(tmp, concatBytes(kept));
        if (typeof a.mode === 'number') await box.chmod(tmp, a.mode);
        await box.rename(tmp, path);
      } catch (err) {
        await file?.close().catch(() => {});
        await box.remove(tmp).catch(() => {});
        throw err;
      }
      return { path, bytes };
    },
  },
  notes: { group: null, run: (c) => readAgentNotes(c.kit.box, c.kit.options.notesPath) },
  // The desktop (docs/agent.md 桌面工具): the server's input is always an agent's, which the user's comes before.
  'display.info': { group: 'display', run: (c) => displayOf(c).info() },
  'display.windows': { group: 'display', run: (c) => displayOf(c).windows() },
  'display.operator': { group: 'display', run: (c) => displayOf(c).operator() },
  'display.capture': {
    group: 'display',
    async run(c, a) {
      const limits = imageArg(c, { maxSide: a.maxSide, maxBytes: a.maxBytes });
      if (!limits) throw new ToolError('this page gives no images');
      if (!Number.isSafeInteger(a.maxPixels) || (a.maxPixels as number) < 1) throw new RemoteError('invalid', 'maxPixels must be a positive integer');
      const { image, ...rest } = await displayOf(c).capture({ window: opt(a, 'window'), region: opt(a, 'region'), maxSide: limits.maxSide, maxPixels: a.maxPixels as number, maxBytes: limits.maxBytes });
      // The picture's bytes go as DATA frames before the result, as an image read's do.
      await c.download!.write(image.data, true);
      return { ...rest, image: { mimeType: image.mimeType, width: image.width, height: image.height, bytes: image.data.byteLength } };
    },
  },
  'display.input': {
    group: 'display',
    run: async (c, a) => {
      if (!Array.isArray(a.events)) throw new RemoteError('invalid', 'events must be a list');
      await displayOf(c).input(a.events, agentOptions(a));
    },
  },
  'display.update': { group: 'display', run: async (c, a) => displayOf(c).update(a.window as number, a.change as never, agentOptions(a)) },
  'display.close': { group: 'display', run: async (c, a) => displayOf(c).close(a.window as number, agentOptions(a)) },
  'display.readClipboard': { group: 'display', run: (c) => displayOf(c).readClipboard() },
  'display.writeClipboard': { group: 'display', run: (c, a) => displayOf(c).writeClipboard(str(a, 'text')) },
  // The box's programs (docs/desktop.md): starting one runs what its entry says, as the desktop's launcher would.
  'display.apps': { group: 'display', run: (c) => displayOf(c).apps() },
  'display.launch': {
    group: 'display',
    run: (c, a) => {
      const files = opt<unknown>(a, 'files');
      if (files !== undefined && (!Array.isArray(files) || files.some((p) => typeof p !== 'string'))) throw new RemoteError('invalid', 'files must be a list of strings');
      return displayOf(c).launch(str(a, 'app'), { source: 'agent', ...(files && { files: files as string[] }) });
    },
  },
  'display.wait': {
    group: 'display',
    abortable: true,
    async run(c, a) {
      const until = a.until;
      if (until !== 'appears' && until !== 'closes' && until !== 'changes') throw new RemoteError('invalid', 'until must be appears, closes or changes');
      const m = (a.match ?? {}) as WindowMatch;
      if (typeof m !== 'object' || Array.isArray(m)) throw new RemoteError('invalid', 'match must be an object');
      const match: WindowMatch = { id: opt(m as Args, 'id'), title: opt(m as Args, 'title'), appId: opt(m as Args, 'appId'), except: Array.isArray(m.except) ? m.except.filter(Number.isSafeInteger) : undefined };
      return displayOf(c).wait(until, match, Math.min(count(a, 'timeoutMs', 0), DISPLAY_WAIT_MAX_MS), c.signal);
    },
  },
  'audit.read': {
    group: 'audit',
    abortable: true,
    async run(c, a) {
      const audit = c.kit.box.audit;
      const since = count(a, 'since', 0);
      const limit = Math.min(count(a, 'limit', 1000), 5000);
      const waitMs = Math.min(count(a, 'waitMs', 0), AUDIT_WAIT_MAX_MS);
      // A box without a record: read() says so (EINVAL).
      if (waitMs === 0 || !audit.enabled) return audit.read({ since, limit });
      if (auditWaiting.has(c.channel)) throw new RemoteError('busy', 'another audit.read is already waiting on this connection');
      auditWaiting.add(c.channel);
      let wake = (): void => {};
      const woken = new Promise<void>((resolve) => (wake = resolve));
      // Listening first, then reading: events after the read wake the wait.
      const stop = audit.subscribe(() => wake());
      const timer = setTimeout(() => wake(), waitMs);
      c.signal.addEventListener('abort', () => wake(), { once: true });
      try {
        const first = await audit.read({ since, limit });
        if (first.events.length || c.signal.aborted) return first;
        await woken;
        return await audit.read({ since, limit });
      } finally {
        stop();
        clearTimeout(timer);
        auditWaiting.delete(c.channel);
      }
    },
  },
  'audit.note': {
    group: null,
    async run(c, a) {
      const event = a.event as { type: string; [field: string]: unknown } | null;
      if (!event || typeof event !== 'object' || Array.isArray(event) || typeof event.type !== 'string') throw new RemoteError('invalid', 'event must be an object with a string type');
      if (!c.kit.box.audit?.enabled) return { seq: 0 };
      if (!takeNote(c.served)) throw new RemoteError('rate_limited', `audit.note: at most ${NOTE_RATE} notes a second (${NOTE_BURST} at once) for a box`);
      return { seq: await c.kit.box.audit.noteFrom(event, { source: 'remote', connection: c.connection }) };
    },
  },
  close: {
    group: null,
    async run(c) {
      const shells = [...c.served.shells.values()];
      c.served.shells.clear();
      await Promise.all([c.kit.close(), ...shells.map((s) => s.close().catch(() => {}))]);
    },
  },
};
