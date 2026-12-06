// The agent's server's side of the remote tools: a ToolkitHub accepts the
// connections pages make (serve.ts), checks each one's credential with the
// embedder's function, and gives a RemoteToolkit for each box served on
// them. A RemoteToolkit is a Toolkit like AgentToolkit, so the Claude,
// OpenAI, generic and MCP adapters run on it as they are; its calls cross
// the connection. No browser or Node API is used here: it runs in Node,
// Deno, Bun or a worker, over any Transport.
//
// A box is named by the identity its connection authenticated as and its
// name there. When the connection drops, the box's toolkit waits (graceMs)
// for the page to connect again: the same instance continues where it was;
// another instance under the same name (the page was reloaded) means the old
// box is gone, and its toolkit says so on every call (box_lost).

import type { ExecOptions, ExecResult } from '../../api/exec.ts';
import type { AppInfo } from '../../display/apps.ts';
import type { DisplayInfo, InputEvent, InputOptions, Operator, WindowChange, WindowInfo } from '../../display/index.ts';
import type { DesktopCapture, DisplayOps, Rect, WaitUntil, WindowMatch } from '../display-ops.ts';
import type { Entry, GlobResult, GrepOptions, GrepResult, ImageRead, ReadResult, SearchOptions } from '../files.ts';
import { givenAsIs, imageInfo, type ImageInfo, type ImageLimits, type ToolImage } from '../image.ts';
import type { JobInfo, JobOutput } from '../jobs.ts';
import type { ShellResult, ShellRunOptions } from '../shell.ts';
import type { RestoreInfo, RestoreOptions, SnapshotInfo } from '../../kernel/snapshot.ts';
import { ToolError } from '../text.ts';
import type { CommandLimits, FileStat } from '../../api/h5box.ts';
import type { AuditBatch } from '../../kernel/audit.ts';
import { Toolkit, type FileOps, type JobOps, type ShellOps, type ToolkitOptions } from '../toolkit.ts';
import { Channel, InStream, OutStream } from './channel.ts';
import {
  AUDIT_WAIT_MAX_MS,
  CLOSE,
  DEFAULT_LIMITS,
  PROTOCOL,
  RemoteError,
  TOOL_GROUPS,
  VERSIONS,
  checkLimits,
  fromBase64,
  fromWire,
  toBase64,
  type BoxInfo,
  type Limits,
  type Message,
  type ToolGroup,
} from './protocol.ts';
import type { Transport } from './transport.ts';

export interface HubOptions {
  /**
   * Checks a connection's credential (what the page sent in hello; it is not
   * kept). Returns the identity the connection's boxes belong to (an agent
   * run, a user: any string), or false/null to refuse it. Required: a hub
   * accepts nobody by default.
   */
  authenticate(credential: string | undefined, hello: { boxes: readonly BoxInfo[] }): string | false | null | undefined | Promise<string | false | null | undefined>;
  /** What this side accepts (Limits). */
  limits?: Partial<Limits>;
  /** Milliseconds a box whose connection dropped has to come back before it counts as lost. Default 60000. */
  graceMs?: number;
  /** Milliseconds a call without a timeout of its own may take. Default 120000. */
  callTimeoutMs?: number;
  /** Milliseconds a new connection has to send hello. Default 10000. */
  helloTimeoutMs?: number;
  /** Milliseconds between pings (silence for three times as long closes a connection). Default 15000. */
  pingMs?: number;
  /** Options of the RemoteToolkits (what results for a model look like: maxOutputChars, timeoutMs, ...). */
  toolkit?: ToolkitOptions;
  /** A line for each refused connection (never the credential). */
  log?: (line: string) => void;
}

export type RemoteState = 'online' | 'offline' | 'lost';

interface CallOptions {
  signal?: AbortSignal;
  /** Milliseconds until the call fails with "timeout" (and is cancelled); null: no limit. Default: HubOptions.callTimeoutMs. */
  timeoutMs?: number | null;
  /** Output as it comes (the call is sent with stream: true). */
  onEvent?: (stream: 'stdout' | 'stderr', data: Uint8Array, skipped: number) => void;
  /** On abort, send cancel and wait for the call's own answer (exec and shell runs give a result that says aborted). */
  waitOnAbort?: boolean;
  /** Bytes to send as the call's stream. */
  upload?: AsyncIterable<Uint8Array>;
  /** Takes the call's incoming stream. */
  download?: (stream: InStream) => void;
}

interface Pending {
  resolve(value: unknown): void;
  reject(err: Error): void;
  onEvent?: CallOptions['onEvent'];
  in?: InStream;
  out?: OutStream;
}

/** Milliseconds a cancelled exec or shell run has to answer for itself. */
const ABORT_GRACE_MS = 15000;

/** One accepted connection: its calls. */
class Connection {
  readonly hub: ToolkitHub;
  readonly channel: Channel;
  readonly identity: string;
  readonly kits = new Map<string, RemoteToolkit>();
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;

  constructor(hub: ToolkitHub, channel: Channel, identity: string) {
    this.hub = hub;
    this.channel = channel;
    this.identity = identity;
  }

  call(box: string, op: string, args: Record<string, unknown>, o: CallOptions): Promise<unknown> {
    const id = this.nextId++;
    const ch = this.channel;
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        o.signal?.removeEventListener('abort', onAbort);
        this.pending.delete(id);
      };
      const p: Pending = {
        resolve: (v) => (cleanup(), resolve(v)),
        reject: (err) => {
          cleanup();
          p.in?.fail(err);
          p.out?.fail(err);
          reject(err);
        },
        onEvent: o.onEvent,
      };
      this.pending.set(id, p);
      if (o.download) o.download((p.in = new InStream(ch, id)));
      if (o.upload) p.out = new OutStream(ch, id);
      const sent = ch.send({ t: 'call', id, box, op, args, ...(o.onEvent ? { stream: true } : {}) });
      const cancel = () => void sent.then(() => ch.sendNow({ t: 'cancel', id }), () => {});
      sent.catch((err) => p.reject(err));
      if (o.upload) {
        const out = p.out!;
        sent.then(() => pump(o.upload!, out)).catch((err) => {
          if (!this.pending.has(id)) return;
          cancel();
          p.reject(err);
        });
      }
      const limit = o.timeoutMs === undefined ? this.hub.callTimeoutMs : o.timeoutMs;
      if (limit !== null) {
        timer = setTimeout(() => {
          cancel();
          p.reject(
            new RemoteError(
              'timeout',
              `The sandbox did not answer ${op} within ${limit} ms, so the call was cancelled; it may not have run, or may have run in part. ` +
                'Check the state (the files it would change, what a command left behind) before trying it again, ' +
                'above all before redoing a step that must not run twice (appending to a file, a migration, anything sent elsewhere).',
            ),
          );
        }, limit);
      }
      function onAbort() {
        cancel();
        if (!o.waitOnAbort) return p.reject(new RemoteError('cancelled', `${op} was cancelled`));
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => p.reject(new RemoteError('cancelled', `${op} was cancelled and did not answer`)), ABORT_GRACE_MS);
      }
      if (o.signal?.aborted) onAbort();
      else o.signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  message(m: Message): void {
    switch (m.t) {
      case 'result':
        return this.pending.get(m.id)?.resolve(m.value);
      case 'error':
        return this.pending.get(m.id)?.reject(fromWire(m.error));
      case 'event': {
        const p = this.pending.get(m.id);
        if (p?.onEvent && typeof m.data === 'string') p.onEvent(m.stream === 'stderr' ? 'stderr' : 'stdout', fromBase64(m.data), m.skipped ?? 0);
        return;
      }
      case 'credit':
        return this.pending.get(m.id)?.out?.grant(m.n);
      case 'box':
        return this.hub.attach(this, m.box);
      case 'gone':
        return this.kits.get(m.box)?.lose(`the page closed the box: ${m.reason}`);
    }
  }

  data(id: number, chunk: Uint8Array, end: boolean): void {
    const p = this.pending.get(id);
    if (p?.in && !p.in.push(chunk, end)) this.channel.close(CLOSE.PROTOCOL, `DATA beyond the credit on stream ${id}`);
  }

  closed(code: number, reason: string): void {
    const err = new RemoteError(
      'disconnected',
      `The connection to the sandbox dropped while this call was under way (${code}${reason ? `: ${reason}` : ''}), so it may not have run, ` +
        'may have run in part (a command that was running was interrupted), or may have finished. Do not just repeat it: first check what it ' +
        'did (whether the files it would write are there, what the command left behind), above all before redoing a step that must not run ' +
        'twice (appending to a file, a migration, anything sent elsewhere). The sandbox is reconnecting; if it is back within ' +
        `${Math.round(this.hub.graceMs / 1000)} s, its shell session (directory, variables), background jobs and files are as they were.`,
    );
    for (const p of [...this.pending.values()]) p.reject(err);
    for (const kit of this.kits.values()) kit.unbind(this, reason || `code ${code}`);
    this.hub.forget(this);
  }
}

/** Sends `source` as DATA frames, the last one marked as the end. */
async function pump(source: AsyncIterable<Uint8Array>, out: OutStream): Promise<void> {
  let held: Uint8Array | null = null;
  for await (const chunk of source) {
    if (held) await out.write(held);
    held = chunk;
  }
  await out.write(held ?? new Uint8Array(0), true);
}

/** Bytes to upload as chunks. */
async function* chunks(data: Uint8Array | string | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | Iterable<Uint8Array>): AsyncIterable<Uint8Array> {
  if (typeof data === 'string') return yield new TextEncoder().encode(data);
  if (data instanceof Uint8Array) return yield data;
  if (typeof (data as ReadableStream).getReader === 'function') {
    const reader = (data as ReadableStream<Uint8Array>).getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        yield value;
      }
    } finally {
      reader.releaseLock();
    }
  }
  yield* data as AsyncIterable<Uint8Array>;
}

/** Accepts pages' connections and keeps a RemoteToolkit for each box served on them. */
export class ToolkitHub {
  readonly callTimeoutMs: number;
  private readonly options: HubOptions;
  private readonly limits: Limits;
  private readonly kits = new Map<string, RemoteToolkit>();
  private readonly connections = new Set<Connection>();
  private readonly listeners = new Set<(kit: RemoteToolkit) => void>();
  private closed = false;

  constructor(options: HubOptions) {
    if (typeof options?.authenticate !== 'function') throw new RemoteError('invalid', 'a ToolkitHub needs authenticate()');
    this.options = options;
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
    checkLimits(this.limits);
    this.callTimeoutMs = options.callTimeoutMs ?? 120000;
  }

  /**
   * Runs the handshake on a page's connection. Resolves with the identity it
   * authenticated as, once welcomed; rejects (and closes it) if it is refused.
   */
  accept(transport: Transport): Promise<string> {
    return new Promise((resolve, reject) => {
      let conn: Connection | null = null;
      let started = false;
      const refuse = (code: number, reason: string, versions?: number[]) => {
        this.options.log?.(`refused a connection: ${reason}`);
        ch.sendNow({ t: 'refused', reason, ...(versions ? { versions } : {}) });
        ch.close(code, reason);
      };
      const ch: Channel = new Channel(transport, {
        message: (m) => {
          if (conn) return conn.message(m);
          if (started) return ch.close(CLOSE.PROTOCOL, 'a message before the welcome');
          started = true;
          void this.handshake(ch, m, refuse).then((c) => {
            if (!c) return;
            conn = c;
            clearTimeout(timer);
            resolve(c.identity);
          });
        },
        data: (id, chunk, end) => conn?.data(id, chunk, end),
        closed: (code, reason) => {
          clearTimeout(timer);
          if (conn) conn.closed(code, reason);
          else reject(new RemoteError(code === CLOSE.UNAUTHORIZED ? 'unauthorized' : code === CLOSE.VERSION ? 'version' : 'disconnected', `the connection closed before the handshake ended (${code}${reason ? `: ${reason}` : ''})`));
        },
      });
      const timer = setTimeout(() => ch.close(CLOSE.TIMEOUT, 'no hello'), this.options.helloTimeoutMs ?? 10000);
      if (this.closed) ch.close(1001, 'the hub is closed');
    });
  }

  private async handshake(ch: Channel, m: Message, refuse: (code: number, reason: string, versions?: number[]) => void): Promise<Connection | null> {
    if (m.t !== 'hello' || m.protocol !== PROTOCOL || !Array.isArray(m.versions)) {
      ch.close(CLOSE.PROTOCOL, 'expected hello');
      return null;
    }
    const credential = typeof m.credential === 'string' ? m.credential : undefined;
    delete m.credential;
    const version = Math.max(...m.versions.filter((v) => VERSIONS.includes(v)));
    if (!Number.isFinite(version)) {
      refuse(CLOSE.VERSION, `no protocol version in common (this side speaks ${VERSIONS.join(', ')})`, [...VERSIONS]);
      return null;
    }
    let boxes: BoxInfo[];
    let peer: Limits;
    try {
      boxes = checkBoxes(m.boxes);
      peer = checkLimits(m.limits);
    } catch (err) {
      ch.close(CLOSE.PROTOCOL, (err as Error).message);
      return null;
    }
    let identity: unknown;
    try {
      identity = await this.options.authenticate(credential, { boxes });
    } catch {
      identity = null;
    }
    if (ch.closed) return null;
    if (typeof identity !== 'string' || identity === '') {
      refuse(CLOSE.UNAUTHORIZED, 'unauthorized');
      return null;
    }
    ch.peer = peer;
    ch.local = this.limits;
    ch.sendNow({ t: 'welcome', version, limits: this.limits });
    ch.heartbeat(this.options.pingMs ?? 15000);
    const conn = new Connection(this, ch, identity);
    this.connections.add(conn);
    for (const b of boxes) this.attach(conn, b);
    return conn;
  }

  /** A box on a connection: the toolkit it was before (same instance), or a new one. */
  attach(conn: Connection, info: BoxInfo): void {
    try {
      info = checkBoxes([info])[0];
    } catch (err) {
      return conn.channel.close(CLOSE.PROTOCOL, (err as Error).message);
    }
    const key = `${conn.identity}\n${info.name}`;
    const old = this.kits.get(key);
    if (old && old.instance === info.instance && old.state !== 'lost') {
      const before = old.connection;
      old.bind(conn);
      // The old connection is a dead one the page has left: let it go.
      if (before && before !== conn && [...before.kits.values()].every((k) => k.connection !== before)) before.channel.close(CLOSE.REPLACED, 'the page connected again');
      return;
    }
    old?.lose('another box took its place under the same name: the page was reloaded or served a new one');
    const kit = new RemoteToolkit(this, conn.identity, info, this.options.toolkit);
    this.kits.set(key, kit);
    kit.bind(conn);
    for (const l of this.listeners) l(kit);
  }

  /** @internal A connection ended. */
  forget(conn: Connection): void {
    this.connections.delete(conn);
  }

  /** @internal A toolkit is lost: off the list. */
  drop(kit: RemoteToolkit): void {
    const key = `${kit.identity}\n${kit.name}`;
    if (this.kits.get(key) === kit) this.kits.delete(key);
  }

  get graceMs(): number {
    return this.options.graceMs ?? 60000;
  }

  /** The toolkits of the boxes there are (of one identity, if given). */
  toolkits(identity?: string): RemoteToolkit[] {
    return [...this.kits.values()].filter((k) => identity === undefined || k.identity === identity);
  }

  /** Called with each new toolkit (a box that connected, or came back as another instance). */
  onToolkit(listener: (kit: RemoteToolkit) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The toolkit of `identity`'s box `name`, waiting for the page to connect if need be. */
  toolkit(identity: string, name = 'box', options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<RemoteToolkit> {
    const now = this.kits.get(`${identity}\n${name}`);
    if (now) return Promise.resolve(now);
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const stop = this.onToolkit((kit) => {
        if (kit.identity !== identity || kit.name !== name) return;
        done();
        resolve(kit);
      });
      const done = () => {
        stop();
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => (done(), reject(new RemoteError('cancelled', 'cancelled while waiting for the box')));
      if (options.timeoutMs !== undefined) timer = setTimeout(() => (done(), reject(new RemoteError('timeout', `box ${name} did not connect within ${options.timeoutMs} ms`))), options.timeoutMs);
      if (options.signal?.aborted) onAbort();
      else options.signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** Closes every connection; every toolkit is lost. */
  close(reason = 'the server closed'): void {
    this.closed = true;
    for (const c of [...this.connections]) c.channel.close(1001, reason);
    for (const k of [...this.kits.values()]) k.lose(reason);
  }
}

function checkBoxes(list: unknown): BoxInfo[] {
  if (!Array.isArray(list)) throw new RemoteError('protocol', 'boxes must be a list');
  const names = new Set<string>();
  return list.map((b: Partial<BoxInfo>) => {
    const ok = b && typeof b.name === 'string' && b.name !== '' && typeof b.instance === 'string' && b.instance !== '' && Array.isArray(b.tools);
    if (!ok || names.has(b.name!)) throw new RemoteError('protocol', `a bad box ${JSON.stringify(b)}`);
    names.add(b.name!);
    const tools = b.tools!.filter((t): t is ToolGroup => TOOL_GROUPS.includes(t));
    return { name: b.name!, instance: b.instance!, tools, audit: b.audit === true, ...(b.mode === 'lite' ? { mode: 'lite' as const } : {}), ...(b.images === true ? { images: true } : {}) };
  });
}

/** A box served by a page, through its connection: the Toolkit interface, plus file transfer. */
export class RemoteToolkit extends Toolkit {
  readonly identity: string;
  readonly name: string;
  /** Changes when the page serves a new box under the same name (another RemoteToolkit then). */
  readonly instance: string;
  /** What the page allows (ToolGroup). */
  readonly tools: readonly ToolGroup[];
  /** The box keeps an audit record (BoxInfo.audit): the tool calls run here are written to it. */
  readonly audit: boolean;
  /** The page reads images for a model (BoxInfo.images); else reading one is a binary file, and the model is told why. */
  readonly images: boolean;
  /** A lite box (BoxInfo.mode, docs/lite.md): no jobs, no checkpoints. */
  private readonly lite: boolean;
  readonly files: RemoteFiles;
  readonly jobs: RemoteJobs;
  /** The page's desktop, if it allows it (the `display` group). */
  override readonly display: RemoteDisplay | null;
  state: RemoteState = 'offline';
  /** Why the box was lost, once it is. */
  lostReason = '';
  private readonly hub: ToolkitHub;
  private conn: Connection | null = null;
  private readonly own: RemoteShell;
  private waiters: { resolve(c: Connection): void; reject(err: Error): void }[] = [];
  private graceTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly listeners: ((state: RemoteState, reason: string) => void)[] = [];

  constructor(hub: ToolkitHub, identity: string, info: BoxInfo, options: ToolkitOptions = {}) {
    super(options);
    this.hub = hub;
    this.identity = identity;
    this.name = info.name;
    this.instance = info.instance;
    this.tools = Object.freeze([...info.tools]);
    this.audit = info.audit === true;
    this.images = info.images === true;
    this.lite = info.mode === 'lite';
    this.files = new RemoteFiles(this);
    this.jobs = new RemoteJobs(this);
    this.display = this.tools.includes('display') ? new RemoteDisplay(this) : null;
    this.own = new RemoteShell(this, 0);
  }

  override get mode(): 'full' | 'lite' {
    return this.lite ? 'lite' : 'full';
  }

  protected override get readsImages(): boolean {
    return this.images;
  }

  /** Checkpoints are offered when the options ask for them and the page allows them (a lite box's never does). */
  override get offersCheckpoints(): boolean {
    return super.offersCheckpoints && this.tools.includes('snapshot');
  }

  /** @internal The connection the box is on now, if any. */
  get connection(): Connection | null {
    return this.conn;
  }

  /** Called when `state` changes, with the reason. */
  onStatus(listener: (state: RemoteState, reason: string) => void): void {
    this.listeners.push(listener);
  }

  private status(state: RemoteState, reason: string): void {
    if (this.state === state || this.state === 'lost') return;
    this.state = state;
    for (const l of this.listeners) l(state, reason);
  }

  /** @internal */
  bind(conn: Connection): void {
    if (this.state === 'lost') return;
    this.conn?.kits.delete(this.name);
    this.conn = conn;
    conn.kits.set(this.name, this);
    if (this.graceTimer) clearTimeout(this.graceTimer);
    this.graceTimer = null;
    this.status('online', 'connected');
    for (const w of this.waiters.splice(0)) w.resolve(conn);
  }

  /** @internal Its connection dropped: wait for the page to come back. */
  unbind(conn: Connection, reason: string): void {
    if (this.conn !== conn || this.state === 'lost') return;
    this.conn = null;
    this.status('offline', reason);
    const grace = this.hub.graceMs;
    this.graceTimer = setTimeout(() => this.lose(`the page did not connect again within ${grace} ms (${reason})`), grace);
  }

  /** @internal The box is gone for good. */
  lose(reason: string): void {
    if (this.state === 'lost') return;
    if (this.graceTimer) clearTimeout(this.graceTimer);
    this.conn?.kits.delete(this.name);
    this.conn = null;
    this.lostReason = reason;
    this.status('lost', reason);
    const err = this.lostError();
    for (const w of this.waiters.splice(0)) w.reject(err);
    this.hub.drop(this);
  }

  private lostError(): RemoteError {
    return new RemoteError(
      'box_lost',
      `The box this work ran in is gone (${this.lostReason}), and with it every file, background process and shell state ` +
        '(directory, variables) made in it. Do not assume anything from earlier steps is still there: set up again what the task needs.',
    );
  }

  private online(signal?: AbortSignal): Promise<Connection> {
    if (this.state === 'lost') return Promise.reject(this.lostError());
    if (this.conn) return Promise.resolve(this.conn);
    return new Promise((resolve, reject) => {
      const w = { resolve, reject };
      this.waiters.push(w);
      signal?.addEventListener('abort', () => {
        this.waiters = this.waiters.filter((x) => x !== w);
        reject(new RemoteError('cancelled', 'cancelled while the box was offline'));
      }, { once: true });
    });
  }

  /**
   * Sends one operation (protocol.ts, docs/agent-remote.md) and waits for its
   * answer. While the box is offline, waits for it to come back.
   */
  async call<T = unknown>(op: string, args: Record<string, unknown> = {}, options: CallOptions = {}): Promise<T> {
    const conn = await this.online(options.signal);
    return (await conn.call(this.name, op, args, options)) as T;
  }

  shell(): Promise<RemoteShell> {
    return Promise.resolve(this.own);
  }

  /** Another shell session in the box, of its own (closed with close(), or with the toolkit). */
  async openShell(options: { cwd?: string; env?: Record<string, string>; limits?: CommandLimits } = {}): Promise<RemoteShell> {
    const limits = options.limits ?? this.options.limits;
    const { shell } = await this.call<{ shell: number }>('shell.open', { ...options, ...(limits ? { limits } : {}) });
    return new RemoteShell(this, shell);
  }

  exec(command: string | string[], options: ExecOptions & { encoding: 'buffer' }): Promise<ExecResult<Uint8Array>>;
  exec(command: string | string[], options?: ExecOptions): Promise<ExecResult<string>>;
  async exec(command: string | string[], options: ExecOptions = {}): Promise<ExecResult<string | Uint8Array>> {
    if (options.writable) throw noGrants();
    const { onStdout, onStderr, signal, stdin, encoding, ...rest } = options;
    const binary = encoding === 'buffer';
    const streamed = onStdout || onStderr;
    const r = await this.call<Omit<ExecResult, 'stdout' | 'stderr'> & { stdout: string | { b64: string }; stderr: string | { b64: string } }>(
      'exec',
      { ...rest, command, ...(stdin === undefined ? {} : { stdin: typeof stdin === 'string' ? stdin : { b64: toBase64(stdin) } }), ...(binary ? { binary } : {}) },
      {
        signal,
        waitOnAbort: true,
        timeoutMs: options.timeoutMs === undefined ? null : options.timeoutMs + (options.killGraceMs ?? 2000) + 30000,
        onEvent: streamed ? (s, d) => (s === 'stdout' ? onStdout : onStderr)?.(d) : undefined,
      },
    );
    if (!binary) return r as ExecResult<string>;
    return { ...r, stdout: fromBase64((r.stdout as { b64: string }).b64), stderr: fromBase64((r.stderr as { b64: string }).b64) };
  }

  /** The box's notes for a model (the page's notes path), or ''. */
  notes(): Promise<string> {
    return this.call<string>('notes');
  }

  /** An operation of the snapshot group, which a page may not allow (or, older, not have). */
  private snapshotCall<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
    if (!this.tools.includes('snapshot')) return Promise.reject(new ToolError('checkpoints are not allowed in this box'));
    return this.call<T>(op, args);
  }

  checkpoint(): Promise<SnapshotInfo> {
    return this.snapshotCall('snapshot.take');
  }

  rollback(id: number, options: RestoreOptions = {}): Promise<RestoreInfo> {
    return this.snapshotCall('snapshot.restore', { id, ...options });
  }

  dropCheckpoint(id: number): Promise<void> {
    return this.snapshotCall('snapshot.drop', { id });
  }

  checkpoints(): Promise<SnapshotInfo[]> {
    return this.snapshotCall('snapshot.list');
  }

  /**
   * The box's audit record from seq `since` on (docs/audit.md), if the page
   * allows it (`audit` in allow.tools; not by default): at most `limit`
   * events; with none yet, waits up to `waitMs` (at most 30 s) for some.
   * One read may wait at a time on a connection.
   */
  auditRead(options: { since?: number; limit?: number; waitMs?: number; signal?: AbortSignal } = {}): Promise<AuditBatch> {
    const { signal, ...args } = options;
    return this.call<AuditBatch>('audit.read', args, { signal, timeoutMs: Math.min(options.waitMs ?? 0, AUDIT_WAIT_MAX_MS) + 30000 });
  }

  protected get audited(): boolean {
    return this.audit;
  }

  /** The page records it as the far end's own account (`source: 'remote'`). */
  auditNote(event: { type: string; [field: string]: unknown }): Promise<number> {
    return this.call<{ seq: number }>('audit.note', { event }).then((r) => r.seq);
  }

  /** Ends the box's shell session (it starts again on next use), the shells opened here, and the background jobs. */
  async close(): Promise<void> {
    if (this.state === 'lost') return;
    await this.call('close');
  }

  /** A file's bytes as a stream, as they come (DATA frames with credit). Cancelling the stream cancels the call. */
  download(path: string, options: { signal?: AbortSignal } = {}): ReadableStream<Uint8Array> {
    const stop = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, stop.signal]) : stop.signal;
    let input: InStream | null = null;
    const started = new Promise<InStream>((resolve, reject) => {
      // An error after the stream started reaches it through the stream (Connection.call fails it).
      this.call('files.download', { path }, { signal, timeoutMs: null, download: (s) => resolve((input = s)) }).catch((err) => input || reject(err));
    });
    started.catch(() => {});
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        const s = await started;
        for (;;) {
          const chunk = await s.next();
          if (chunk === null) return controller.close();
          if (chunk.byteLength) return controller.enqueue(chunk);
        }
      },
      cancel: () => stop.abort(),
    });
  }

  /** A file's bytes, whole. */
  async readBytes(path: string, options: { signal?: AbortSignal } = {}): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    let total = 0;
    const reader = this.download(path, options).getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      parts.push(value);
      total += value.byteLength;
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.byteLength;
    }
    return out;
  }

  /** Writes a file from bytes, text or a stream of chunks; it appears whole when done (written beside it, then renamed). */
  upload(
    path: string,
    data: Uint8Array | string | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
    options: { mode?: number; signal?: AbortSignal } = {},
  ): Promise<{ path: string; bytes: number }> {
    return this.call('files.upload', { path, ...(options.mode !== undefined ? { mode: options.mode } : {}) }, { signal: options.signal, timeoutMs: null, upload: chunks(data) });
  }
}

/** A shell session in the remote box (ShellSession's interface). */
export class RemoteShell implements ShellOps {
  readonly id: number;
  private readonly kit: RemoteToolkit;

  constructor(kit: RemoteToolkit, id: number) {
    this.kit = kit;
    this.id = id;
  }

  run(command: string, options: ShellRunOptions = {}): Promise<ShellResult> {
    if (options.writable) return Promise.reject(noGrants());
    const o = this.kit.options;
    const timeoutMs = options.timeoutMs ?? o.timeoutMs ?? 120000;
    const maxOutputBytes = options.maxOutputBytes ?? o.maxOutputBytes ?? Math.ceil((o.maxOutputChars ?? 30000) / 2);
    const onOutput = options.onOutput;
    // The page holds each command to these, or to its own if they are tighter (serve.ts).
    const limits = options.limits ?? o.limits;
    return this.kit.call<ShellResult>('shell.run', { shell: this.id, command, timeoutMs, maxOutputBytes, ...(limits ? { limits } : {}) }, {
      signal: options.signal,
      waitOnAbort: true,
      // Interrupting takes up to a few grace periods, and a new shell.
      timeoutMs: timeoutMs + 60000,
      onEvent: onOutput ? (s, d) => onOutput(d, s) : undefined,
    });
  }

  restart(): Promise<void> {
    return this.kit.call('shell.restart', { shell: this.id }, { timeoutMs: 60000 });
  }

  cwd(): Promise<string> {
    return this.kit.call('shell.cwd', { shell: this.id });
  }

  close(): Promise<void> {
    return this.kit.call('shell.close', { shell: this.id });
  }
}

/** A grant to change a mount (writable) is the page's to give: a server cannot ask for one (docs/agent-remote.md). */
function noGrants(): RemoteError {
  return new RemoteError('not_allowed', "writable is the page's to give (box.exec's and sh.run()'s there): a server cannot grant itself the right to change a mount");
}

/** File operations in the remote box (Files' interface). */
export class RemoteFiles implements FileOps {
  private readonly kit: RemoteToolkit;

  constructor(kit: RemoteToolkit) {
    this.kit = kit;
  }

  resolve(path: string): Promise<string> {
    return this.kit.call('files.resolve', { path });
  }
  readText(path: string): Promise<{ path: string; text: string }> {
    return this.kit.call('files.readText', { path });
  }
  /** With `image` (the page must read images: RemoteToolkit.images), an image's bytes come as a stream, checked here against `image`. */
  read(path: string, options?: { offset?: number; limit?: number }): Promise<ReadResult>;
  read(path: string, options: { offset?: number; limit?: number; image?: ImageLimits }): Promise<ReadResult | ImageRead>;
  async read(path: string, options: { offset?: number; limit?: number; image?: ImageLimits } = {}): Promise<ReadResult | ImageRead> {
    const { image, ...rest } = options;
    if (!image) return this.kit.call('files.read', { path, ...rest });
    let stream: InStream | null = null;
    let bytes: Promise<{ data: Uint8Array; total: number }> | null = null;
    const r = await this.kit.call<ReadResult | (Omit<ImageRead, 'given'> & { given: object })>(
      'files.read',
      { path, ...rest, image: { maxSide: image.maxSide, maxBytes: image.maxBytes } },
      // Taken as they come: the page sends no more than its credit ahead, and the result after the last.
      { download: (s) => void (bytes = gather((stream = s), image.maxBytes)).catch(() => {}) },
    );
    if (!('given' in r)) {
      (stream as InStream | null)?.fail(new RemoteError('cancelled', 'no image'));
      return r;
    }
    return { path: r.path, image: r.image, given: received(r.path, await bytes!, image) };
  }
  write(path: string, content: string): Promise<{ path: string; created: boolean; bytes: number }> {
    return this.kit.call('files.write', { path, content });
  }
  replace(path: string, oldStr: string, newStr: string, options: { replaceAll?: boolean } = {}): Promise<{ path: string; count: number; line: number; text: string }> {
    return this.kit.call('files.replace', { path, oldStr, newStr, ...options });
  }
  insert(path: string, after: number, text: string): Promise<{ path: string; text: string }> {
    return this.kit.call('files.insert', { path, after, text });
  }
  list(path: string, options: { depth?: number; hidden?: boolean } = {}): Promise<Entry[]> {
    return this.kit.call('files.list', { path, ...options });
  }
  info(path: string): Promise<FileStat & { path: string }> {
    return this.kit.call('files.info', { path });
  }
  glob(pattern: string, options: SearchOptions & { path?: string; limit?: number } = {}): Promise<GlobResult> {
    return this.kit.call('files.glob', { pattern, ...options });
  }
  grep(pattern: string, options: GrepOptions = {}): Promise<GrepResult> {
    return this.kit.call('files.grep', { pattern, ...options });
  }
  remove(path: string, options: { recursive?: boolean } = {}): Promise<{ path: string }> {
    return this.kit.call('files.remove', { path, ...options });
  }
}

/** A stream's bytes, whole, keeping no more than `max` of them (`total` counts them all). */
async function gather(s: InStream, max: number): Promise<{ data: Uint8Array; total: number }> {
  const parts: Uint8Array[] = [];
  let total = 0;
  for (let chunk = await s.next(); chunk !== null; chunk = await s.next()) {
    total += chunk.byteLength;
    if (total <= max) parts.push(chunk);
  }
  const data = new Uint8Array(total <= max ? total : 0);
  let at = 0;
  for (const p of total <= max ? parts : []) {
    data.set(p, at);
    at += p.byteLength;
  }
  return { data, total };
}

/** An image the page sent for `name`, checked: what the page says of it is not taken, its type and size are read from its bytes. */
function received(name: string, { data, total }: { data: Uint8Array; total: number }, image: ImageLimits): ToolImage {
  let got: ImageInfo | null = null;
  try {
    got = total <= image.maxBytes ? imageInfo(data) : null;
  } catch {
    // Damaged: as not an image.
  }
  const asked = `(at most ${image.maxSide} pixels a side and ${image.maxBytes} bytes)`;
  const from = `${name}: the page serving this sandbox gave`;
  if (total > image.maxBytes) throw new ToolError(`${from} ${total} bytes, beyond what was asked for ${asked}`);
  if (!got || !givenAsIs(got) || got.frames !== 1) throw new ToolError(`${from} ${total} bytes that are not a still PNG, JPEG, WebP or GIF image`);
  if (Math.max(got.width, got.height) > image.maxSide) throw new ToolError(`${from} an image of ${got.width}x${got.height} pixels, ${total} bytes, beyond what was asked for ${asked}`);
  return { mimeType: got.mimeType, data, width: got.width, height: got.height };
}

/** The desktop of the remote box (DisplayOps): the page's display, which takes the server's input as an agent's. */
export class RemoteDisplay implements DisplayOps {
  private readonly kit: RemoteToolkit;

  constructor(kit: RemoteToolkit) {
    this.kit = kit;
  }

  info(): Promise<DisplayInfo> {
    return this.kit.call('display.info');
  }
  windows(): Promise<WindowInfo[]> {
    return this.kit.call('display.windows');
  }
  operator(): Promise<Operator> {
    return this.kit.call('display.operator');
  }
  async capture(options: { window?: number; region?: Rect; maxSide: number; maxPixels: number; maxBytes: number }): Promise<DesktopCapture> {
    let bytes: Promise<{ data: Uint8Array; total: number }> | null = null;
    const r = await this.kit.call<Omit<DesktopCapture, 'image'>>('display.capture', { ...options }, { download: (s) => void (bytes = gather(s, options.maxBytes)).catch(() => {}) });
    return { area: r.area, output: r.output, windows: r.windows, image: received('the screenshot', await bytes!, options) };
  }
  input(events: InputEvent[], options: InputOptions): Promise<void> {
    return this.kit.call('display.input', { events, ...(options.output ? { output: options.output } : {}), ...(options.sync ? { sync: true } : {}) });
  }
  update(id: number, change: WindowChange, options: InputOptions): Promise<void> {
    return this.kit.call('display.update', { window: id, change, ...(options.output ? { output: options.output } : {}) });
  }
  close(id: number): Promise<void> {
    return this.kit.call('display.close', { window: id });
  }
  readClipboard(): Promise<string | null> {
    return this.kit.call('display.readClipboard');
  }
  writeClipboard(text: string): Promise<void> {
    return this.kit.call('display.writeClipboard', { text });
  }
  apps(): Promise<AppInfo[]> {
    return this.kit.call('display.apps');
  }
  launch(id: string, options: { files?: string[] }): Promise<number> {
    return this.kit.call('display.launch', { app: id, ...(options.files && { files: options.files }) });
  }
  wait(until: WaitUntil, match: WindowMatch, timeoutMs: number, signal?: AbortSignal): Promise<{ met: boolean; windows: WindowInfo[]; ms: number }> {
    return this.kit.call('display.wait', { until, match, timeoutMs }, { signal, waitOnAbort: true, timeoutMs: timeoutMs + 30000 });
  }
}

/** Background jobs in the remote box (Jobs' interface, every call asynchronous). */
export class RemoteJobs implements JobOps {
  private readonly kit: RemoteToolkit;

  constructor(kit: RemoteToolkit) {
    this.kit = kit;
  }

  start(command: string, options: { cwd?: string; env?: Record<string, string>; limits?: CommandLimits; source?: 'agent' } = {}): Promise<JobInfo> {
    const limits = options.limits ?? this.kit.options.limits;
    return this.kit.call('jobs.start', { command, ...options, ...(limits ? { limits } : {}) });
  }
  read(id: number): Promise<JobOutput> {
    return this.kit.call('jobs.read', { id });
  }
  wait(id: number, timeoutMs = 30000): Promise<JobOutput> {
    return this.kit.call('jobs.wait', { id, timeoutMs }, { timeoutMs: timeoutMs + 30000 });
  }
  kill(id: number, graceMs?: number): Promise<JobOutput> {
    return this.kit.call('jobs.kill', { id, graceMs });
  }
  list(): Promise<JobInfo[]> {
    return this.kit.call('jobs.list');
  }
  forget(id: number): Promise<void> {
    return this.kit.call('jobs.forget', { id });
  }
  killAll(graceMs?: number): Promise<void> {
    return this.kit.call('jobs.killAll', { graceMs });
  }
}
