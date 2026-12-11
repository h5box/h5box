// The audit record: what happened in the box, as one ordered stream of events
// for the embedder (docs/audit.md) — programs started and ended, files
// changed, connections out, ports listened on, limits met, and what the
// embedder itself did (an agent's tool calls, note()). Every event names the
// process (pid 0: the embedder or the kernel) and the command (the resource
// group of limits.ts) it belongs to.
//
// Off unless KernelOptions.audit: then each hook point is one null check.
// Hook points: kernel.ts setImage() (exec) and exitHooks (exit); limits.ts
// groups (command, command-end), refusals (limit) and fitWrite() (bytes
// written); fs/vfs.ts changes and opens for writing, fs/file.ts the last close
// of such a file; net/socket.ts connections out, whose fate the network
// backend reports (NetStack.onRecord, with the connection it was on);
// sys/net.ts listen(); service.ts snapshot() and restoreSnapshot() (mark():
// checkpoint, rollback — a rollback puts files back round the VFS, so what it
// changed is its one event, not one per file). The kernel's helpers (SpawnOptions.helper: tlsproxy)
// are left out; what they do for a program (HTTPS of the fetch network) is
// the program's.
//
// The kernel's own event types cannot be written from outside (note());
// embedders' events carry where they came from (`source`).
//
// It is not tamper-proof: the box runs in the user's browser, and this is for
// the user and the embedder to see what happened, not a security boundary.

import { hostNow } from '../shared/channel.ts';
import { E, KError } from '../shared/errno.ts';
import { ExtFs } from './fs/extfs.ts';
import type { File, Path } from './fs/file.ts';
import { pathToString } from './fs/file.ts';
import type { Kernel } from './kernel.ts';
import type { GroupLimits, LimitEvent, LimitHit, ResourceGroup } from './limits.ts';
import type { Process, Task } from './task.ts';
import type { NetRecord } from './net/backend.ts';

export interface AuditOptions {
  /** Events kept for read() and exportLines(); the oldest go first. Default 20000. */
  capacity?: number;
  /** And at most this many bytes of them, as JSON. Default 8 MiB. */
  capacityBytes?: number;
  /**
   * Directories whose changes are counted, not listed: one `files` event per
   * command and directory (POSIX glob patterns of absolute paths). Default
   * DEFAULT_SUMMARIZE; [] lists every change.
   */
  summarize?: string[];
  /** Directories whose changes are not recorded at all. Default DEFAULT_IGNORE. */
  ignore?: string[];
  /**
   * Changes a command makes in one directory that are listed; the rest are
   * counted (`files`). Default 16. Not on external storage (a local
   * directory, OPFS, a Node host directory): there every change is listed.
   */
  perDir?: number;
}

export const DEFAULT_SUMMARIZE: readonly string[] = [
  '**/node_modules',
  '**/.git',
  '**/__pycache__',
  '**/site-packages',
  '**/.venv',
  '**/.npm',
  '**/.cache',
];
export const DEFAULT_IGNORE: readonly string[] = ['/proc', '/dev', '/sys', '/run'];
const DEFAULT_CAPACITY = 20000;
const DEFAULT_CAPACITY_BYTES = 8 * 1024 * 1024;
const DEFAULT_PER_DIR = 16;
/** Directories whose classification (ignored, summarized, listed) is kept. */
const DIRS_KNOWN = 4096;
/** How long a `files` count gathers before it is reported (also at the command's end and on read). */
const FOLD_MS = 1000;
/** How long live events gather before a batch goes to the reader. */
const BATCH_MS = 100;
/** Characters of a command line kept. */
const ARGV_CHARS = 4096;
/** Bytes of an embedder's event (note()), as JSON. */
const NOTE_BYTES = 8192;

/** The kernel's own event types: an embedder's event (note()) may not use them. */
export const KERNEL_TYPES: ReadonlySet<string> = new Set(['command', 'command-end', 'exec', 'exit', 'file', 'files', 'net', 'listen', 'limit', 'checkpoint', 'rollback']);

/** Where an embedder's event came from: the page's own code, or the far end of the agent channel (and which connection). */
export interface NoteSource {
  source: 'page' | 'remote';
  connection?: string;
}

export type FileOp = 'write' | 'create' | 'mkdir' | 'mknod' | 'symlink' | 'link' | 'unlink' | 'rmdir' | 'rename' | 'chmod' | 'chown';

interface Common {
  /** 1, 2, 3, ...: a gap is events dropped from the buffer before they were read. */
  seq: number;
  /** ms since the epoch. */
  time: number;
  /** The process; 0: the embedder, or the kernel itself. */
  pid: number;
  /** The command (resource group, limits.ts): a process the embedder started (its pid), or a command of a shell (negative). */
  cmd?: number;
}

/** What the kernel records, besides the common fields. */
type Body =
  | { type: 'exec'; ppid: number; path: string; argv: string[]; cwd: string }
  | { type: 'exit'; code?: number; signal?: number; cpuMs: number; peakBytes: number; ms: number }
  /** `writable`: the mounts whose changes need a grant that it got (docs/local-dir.md). */
  | { type: 'command'; kind: 'process' | 'shell'; limits?: GroupLimits; writable?: string[] }
  | { type: 'command-end'; ms: number; cpuMs: number; limits?: LimitHit[] }
  | {
      type: 'file';
      op: FileOp;
      path: string;
      /** Where the mount it is on is mounted, and the filesystem type. */
      mount: string;
      fs: string;
      /** create, write: bytes written through the open file, and its size at the last close. */
      bytes?: number;
      size?: number;
      /** write: the open emptied the file first (O_TRUNC). */
      truncated?: boolean;
      /** rename: the new path; symlink: the link's target; link: the existing path. */
      to?: string;
      target?: string;
      mode?: number;
    }
  | { type: 'files'; path: string; mount: string; fs: string; ops: Partial<Record<FileOp, number>>; bytes: number; since: number }
  | { type: 'net'; record: NetRecord }
  | { type: 'listen'; port: number }
  | { type: 'limit'; kind: LimitEvent['kind']; scope: LimitEvent['scope']; limit: number; count: number };

/** An event of the embedder's (note()): a `type` and fields of its choosing, and where it came from. */
export interface NoteEvent extends NoteSource {
  type: string;
  [field: string]: unknown;
}

/**
 * The kernel's marks of what happened to the box as a whole (mark()): a
 * checkpoint taken; a rollback to one, with the processes it ended and the
 * entries it put back (snapshot.ts RestoreInfo).
 */
export type MarkEvent = { type: 'checkpoint'; id: number } | { type: 'rollback'; id: number; killed: number; changed: number };

export type AuditEvent = Common & (Body | NoteEvent | MarkEvent);
type FilesEvent = Extract<Body, { type: 'files' }> & Owner;

/** Events from seq `since` on (KernelService.auditRead). */
export interface AuditBatch {
  events: AuditEvent[];
  /** The seq of the last event there is: pass it as `since` next time. */
  last: number;
  /** Events after `since` no longer held (the buffer wrapped). */
  dropped: number;
}

interface Owner {
  pid: number;
  cmd?: number;
}

/** A file opened for writing: reported at its last close (File.unref). */
export class OpenWrite {
  /** Bytes written through it (limits.ts fitWrite). */
  bytes = 0;
  readonly audit: Audit;
  readonly owner: Owner;
  readonly name: string;
  readonly where: Where;
  readonly created: boolean;
  readonly truncated: boolean;

  constructor(audit: Audit, owner: Owner, name: string, where: Where, created: boolean, truncated: boolean) {
    this.audit = audit;
    this.owner = owner;
    this.name = name;
    this.where = where;
    this.created = created;
    this.truncated = truncated;
  }
}

/**
 * Where a change is: in directory `dir`, inside summarized directory `fold`
 * (or none), on the mount at `mount` of type `fs`; `all`: external storage,
 * where every change is listed.
 */
interface Where {
  dir: string;
  fold: string | null;
  mount: string;
  fs: string;
  all: boolean;
}

export class Audit {
  readonly capacity: number;
  readonly capacityBytes: number;
  /** Live events for a reader, in batches (KernelService). */
  onEvents: ((events: AuditEvent[]) => void) | null = null;
  private readonly k: Kernel;
  /** Events held: [head, length), their sizes as JSON, and the sum. */
  private held: (AuditEvent | undefined)[] = [];
  private sizes: number[] = [];
  private head = 0;
  private bytes = 0;
  private seq = 0;
  private batch: AuditEvent[] = [];
  private batchTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly ignored: (path: string) => boolean;
  private readonly summarized: (path: string) => boolean;
  /** Directory → the summarized directory it is in ('' for none), or null: ignored. */
  private readonly dirs = new Map<string, string | null>();
  private readonly folds = new Map<string, FilesEvent>();
  /** Changes listed so far, by command and directory (foldFor()). */
  private readonly listed = new Map<string, number>();
  private readonly perDir: number;
  private foldTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly execed = new WeakSet<Process>();
  private readonly groupStarts = new Map<number, number>();
  /** Connections out (NetSink) and connections into the box made for one (a socket of connectFromHost()), by whose they are. */
  private readonly connections = new WeakMap<object, Owner>();

  constructor(k: Kernel, opts: AuditOptions = {}) {
    this.k = k;
    this.capacity = Math.max(1, Math.floor(opts.capacity ?? DEFAULT_CAPACITY));
    this.capacityBytes = Math.max(1, Math.floor(opts.capacityBytes ?? DEFAULT_CAPACITY_BYTES));
    this.ignored = compileAuditPatterns(opts.ignore ?? DEFAULT_IGNORE);
    this.summarized = compileAuditPatterns(opts.summarize ?? DEFAULT_SUMMARIZE);
    this.perDir = Math.max(0, Math.floor(opts.perDir ?? DEFAULT_PER_DIR));
    k.exitHooks.push((proc) => this.exit(proc));
    k.net.onRecord((record, sink) => this.record(record, sink ?? null));
  }

  // --- the buffer ------------------------------------------------------------------

  private push(e: (Body | NoteEvent | MarkEvent) & Owner): void {
    const event = { seq: ++this.seq, time: Date.now(), ...e } as AuditEvent; // wall clock: an event's time
    const size = JSON.stringify(event).length + 1;
    this.held.push(event);
    this.sizes.push(size);
    this.bytes += size;
    // The oldest go, by count and by bytes (the newest always stays).
    while (this.held.length - this.head > this.capacity || (this.bytes > this.capacityBytes && this.held.length - this.head > 1)) {
      this.bytes -= this.sizes[this.head];
      this.held[this.head++] = undefined;
    }
    if (this.head >= 1024 && this.head * 2 >= this.held.length) {
      this.held = this.held.slice(this.head);
      this.sizes = this.sizes.slice(this.head);
      this.head = 0;
    }
    if (!this.onEvents) return;
    this.batch.push(event);
    this.batchTimer ??= setTimeout(() => this.deliver(), BATCH_MS);
  }

  private deliver(): void {
    this.batchTimer = null;
    const events = this.batch;
    this.batch = [];
    if (events.length) this.onEvents?.(events);
  }

  /** Events after seq `since` (0: from the oldest held), at most `limit`. */
  read(since = 0, limit = 1000): AuditBatch {
    this.flushFolds();
    const oldest = this.seq - (this.held.length - this.head) + 1;
    const from = Math.max(since + 1, oldest);
    const to = Math.min(this.seq, from + Math.max(0, limit) - 1);
    const events: AuditEvent[] = [];
    for (let s = from; s <= to; s++) events.push(this.held[this.head + s - oldest]!);
    return { events, last: this.seq, dropped: Math.max(0, from - since - 1) };
  }

  /** Every event held, one JSON object a line (JSON Lines). */
  exportLines(): string {
    const { events } = this.read(0, this.capacity);
    return events.map((e) => JSON.stringify(e)).join('\n') + (events.length ? '\n' : '');
  }

  /**
   * An event from the embedder (an agent's tool call, say): `type` and fields
   * of its choosing, not one of the kernel's types; `from` says where it came
   * from (fields of the event by those names are dropped, as are the common ones).
   */
  note(event: Record<string, unknown>, from: NoteSource): number {
    const type = event.type;
    if (typeof type !== 'string' || type === '') throw new KError(E.INVAL, 'an audit note needs a type');
    if (KERNEL_TYPES.has(type)) throw new KError(E.INVAL, `"${type}" is an event type of the kernel's own`);
    const { seq: _s, time: _t, pid: _p, cmd: _c, source: _o, connection: _n, ...fields } = event;
    if (JSON.stringify(fields).length > NOTE_BYTES) throw new KError(E.INVAL, `an audit note is at most ${NOTE_BYTES} bytes as JSON`);
    const connection = from.connection !== undefined ? { connection: String(from.connection) } : {};
    this.push({ ...fields, type, pid: 0, source: from.source, ...connection });
    return this.seq;
  }

  /** The kernel's own mark (service.ts: a checkpoint taken, a rollback to one). */
  mark(event: MarkEvent): number {
    this.push({ ...event, pid: 0 });
    return this.seq;
  }

  // --- whose ---------------------------------------------------------------------------

  /**
   * The process and command of `proc` (none: the embedder or the kernel); null
   * for the kernel's helpers, which are left out. A shell's own work goes to
   * its current command.
   */
  private owner(proc: Process | null): Owner | null {
    if (!proc) return { pid: 0 };
    const g = proc.childGroup ?? proc.group;
    if (!g) return { pid: proc.pid };
    return g.helper ? null : { pid: proc.pid, cmd: g.id };
  }

  // --- processes and commands --------------------------------------------------------------

  /** A process starts a program: a new one from the host, an execve(), a JavaScript program's child. */
  exec(proc: Process): void {
    const owner = this.owner(proc);
    if (!owner) return;
    this.execed.add(proc);
    let room = ARGV_CHARS;
    const argv: string[] = [];
    for (const a of proc.argv) {
      if (room <= 0) {
        argv.push(`… ${proc.argv.length - argv.length} more`);
        break;
      }
      argv.push(a.length > room ? a.slice(0, room) + '…' : a);
      room -= a.length;
    }
    this.push({ type: 'exec', ...owner, ppid: proc.parent?.pid ?? 0, path: proc.exe, argv, cwd: pathToString(proc.fs.cwd) });
  }

  /**
   * A process ended (forks that never ran a program of their own are left
   * out): reported once exitProcess() is done, after the closes of its files.
   */
  private exit(proc: Process): void {
    if (this.execed.has(proc)) queueMicrotask(() => this.exited(proc));
  }

  private exited(proc: Process): void {
    this.flushFolds((f) => f.pid === proc.pid);
    const status = proc.exitStatus;
    const signal = status & 0x7f;
    this.push({
      type: 'exit',
      ...this.owner(proc)!,
      ...(signal ? { signal } : { code: (status >> 8) & 0xff }),
      cpuMs: Math.round(this.k.acct.cpuMs(proc)),
      peakBytes: Math.max(proc.peakBytes, this.k.limits.memoryOf(proc)),
      ms: Math.round(hostNow() - proc.startTime),
    });
  }

  /** A resource group starts: a process the embedder started (`pid` its id), or a command of a shell (`pid` the shell). */
  commandStart(g: ResourceGroup, pid: number, kind: 'process' | 'shell'): void {
    if (g.helper) return;
    this.groupStarts.set(g.id, hostNow());
    const limits = Object.keys(g.limits).length ? { limits: g.limits } : {};
    const writable = g.grants.length ? { writable: g.grants.map((grant) => grant.path) } : {};
    this.push({ type: 'command', pid, cmd: g.id, kind, ...limits, ...writable });
  }

  /** A group has ended: reported after what its last process did as it exited (see exit()). */
  commandEnd(g: ResourceGroup): void {
    if (!g.helper) queueMicrotask(() => this.commandEnded(g));
  }

  private commandEnded(g: ResourceGroup): void {
    this.flushFolds((f) => f.cmd === g.id);
    for (const key of this.listed.keys()) if (key.startsWith(`${g.id}\0`)) this.listed.delete(key);
    const start = this.groupStarts.get(g.id) ?? hostNow();
    this.groupStarts.delete(g.id);
    const hits = this.k.limits.groupHits(g);
    this.push({ type: 'command-end', pid: 0, cmd: g.id, ms: Math.round(hostNow() - start), cpuMs: Math.round(g.exitedCpuMs), ...(hits.length ? { limits: hits } : {}) });
  }

  limit(e: LimitEvent): void {
    this.push({ type: 'limit', pid: e.pid ?? 0, ...(e.group !== null ? { cmd: e.group } : {}), kind: e.kind, scope: e.scope, limit: e.limit, count: e.count });
  }

  // --- files ---------------------------------------------------------------------------------

  /**
   * Whether changes under `dir` are ignored (null), counted (the summarized
   * directory) or listed (''): as the first of its prefixes (up to each "/"
   * after the first character, then `dir` itself) that the ignore, else the
   * summarize patterns match says. That is its parent's answer unless the
   * parent's is '', so only prefixes not known yet are tested, each once:
   * testing all of them again for each new directory was cubic in the depth
   * (mkdir -p of 2047 levels: 35 s of the kernel's thread). An answer depends
   * on nothing but the path and the patterns, fixed for the record's life, so
   * renames and removals leave it right; at most DIRS_KNOWN, oldest out first.
   */
  private classify(dir: string): string | null {
    const known = this.dirs.get(dir);
    if (known !== undefined) return known;
    const todo = [dir];
    let result: string | null = '';
    for (let cut = dir.lastIndexOf('/'); cut > 0; cut = dir.lastIndexOf('/', cut - 1)) {
      const above = this.dirs.get(dir.slice(0, cut));
      if (above !== undefined) {
        result = above;
        break;
      }
      todo.push(dir.slice(0, cut));
    }
    for (let i = todo.length - 1; i >= 0; i--) {
      if (result === '') result = this.ignored(todo[i]) ? null : this.summarized(todo[i]) ? todo[i] : '';
      if (this.dirs.size >= DIRS_KNOWN) this.dirs.delete(this.dirs.keys().next().value!);
      this.dirs.set(todo[i], result);
    }
    return result;
  }

  private where(dir: Path): Where | null {
    const path = pathToString(dir);
    const fold = this.classify(path);
    if (fold === null) return null;
    const m = this.k.vfs.mountOf(dir);
    return { dir: path, fold: fold || null, mount: m.path, fs: m.fstype, all: m.sb instanceof ExtFs };
  }

  /**
   * Where `owner`'s change in `w` is reported: in a summarized directory, or
   * past the first `perDir` changes a command makes in one directory, it is
   * counted under that directory; otherwise listed (null).
   */
  private foldFor(owner: Owner, w: Where): string | null {
    if (w.fold) return w.fold;
    if (w.all) return null;
    const key = `${owner.cmd ?? ''}\0${w.dir}`;
    const n = this.listed.get(key) ?? 0;
    if (n >= this.perDir) return w.dir;
    if (this.listed.size >= 4096) this.listed.clear();
    this.listed.set(key, n + 1);
    return null;
  }

  /** `name` in `dir` was changed by `op` (fs/vfs.ts); `task` null: by the embedder or the kernel. */
  changed(task: Task | null, op: FileOp, dir: Path, name: string, extra?: { to?: Path; toName?: string; target?: string; mode?: number }): void {
    const owner = this.owner(task?.proc ?? null);
    const w = owner && this.where(dir);
    if (!owner || !w) return;
    const fold = this.foldFor(owner, w);
    if (fold) return this.fold(owner, fold, w, op, 0);
    const to = extra?.to ? { to: join(pathToString(extra.to), extra.toName ?? '') } : {};
    const target = extra?.target !== undefined ? { target: extra.target } : {};
    const mode = extra?.mode !== undefined ? { mode: extra.mode } : {};
    this.push({ type: 'file', ...owner, op, path: join(w.dir, name), mount: w.mount, fs: w.fs, ...to, ...target, ...mode });
  }

  /** The file at `path` was changed by `op` (chmod, chown: by inode, sys/fs.ts). */
  changedAt(task: Task | null, op: FileOp, path: Path | null, extra?: { mode?: number }): void {
    if (path) this.changed(task, op, path.slice(0, -1), path[path.length - 1].name, extra);
  }

  /** A regular file was opened for writing (fs/vfs.ts): reported when it is closed for the last time. */
  opened(file: File, path: Path, task: Task | null, created: boolean, truncated: boolean): void {
    const owner = this.owner(task?.proc ?? null);
    const w = owner && this.where(path.slice(0, -1));
    if (owner && w) file.audit = new OpenWrite(this, owner, path[path.length - 1].name, w, created, truncated);
  }

  /** The last close of a file opened for writing (fs/file.ts): one `create` or `write` if it was created, truncated or written. */
  closed(file: File, rec: OpenWrite): void {
    if (rec.bytes === 0 && !rec.created && !rec.truncated) return;
    const w = rec.where;
    const op: FileOp = rec.created ? 'create' : 'write';
    const fold = this.foldFor(rec.owner, w);
    if (fold) return this.fold(rec.owner, fold, w, op, rec.bytes);
    const size = file.inode?.size ?? 0;
    this.push({ type: 'file', ...rec.owner, op, path: join(w.dir, rec.name), mount: w.mount, fs: w.fs, bytes: rec.bytes, size, ...(rec.truncated ? { truncated: true } : {}) });
  }

  /** The embedder wrote a whole file (Kernel.writeFile). */
  wroteFile(dir: Path, name: string, bytes: number, created: boolean): void {
    const w = this.where(dir);
    if (!w) return;
    const owner = { pid: 0 };
    const op: FileOp = created ? 'create' : 'write';
    const fold = this.foldFor(owner, w);
    if (fold) return this.fold(owner, fold, w, op, bytes);
    this.push({ type: 'file', ...owner, op, path: join(w.dir, name), mount: w.mount, fs: w.fs, bytes, size: bytes, ...(created ? {} : { truncated: true }) });
  }

  /** Counts a change under `dir`, in one `files` event per process and directory. */
  private fold(owner: Owner, dir: string, w: Where, op: FileOp, bytes: number): void {
    const key = `${owner.pid}\0${owner.cmd ?? ''}\0${dir}`;
    let f = this.folds.get(key);
    if (!f) {
      f = { type: 'files', ...owner, path: dir, mount: w.mount, fs: w.fs, ops: {}, bytes: 0, since: Date.now() }; // wall clock: when its first change was
      this.folds.set(key, f);
      this.foldTimer ??= setTimeout(() => {
        this.foldTimer = null;
        this.flushFolds();
      }, FOLD_MS);
    }
    f.ops[op] = (f.ops[op] ?? 0) + 1;
    f.bytes += bytes;
  }

  /** Reports the counts gathered (only those that `which` picks). */
  private flushFolds(which?: (f: FilesEvent) => boolean): void {
    for (const [key, f] of this.folds) {
      if (which && !which(f)) continue;
      this.folds.delete(key);
      this.push(f);
    }
  }

  // --- network -------------------------------------------------------------------------------

  /**
   * A program connects out of the box (net/socket.ts): `sink` names the
   * connection to the backend. A helper's connection is for the program whose
   * connection it took (onBehalf()): tlsproxy forks once per connection, and
   * the child holds the accepted end of it.
   */
  connecting(task: Task, sink: object): void {
    const owner = this.owner(task.proc) ?? this.servedBy(task.proc);
    if (owner) this.connections.set(sink, owner);
  }

  /** The backend opened `inside` (connectFromHost()) to carry the program's connection `sink` (HTTPS through tlsproxy). */
  onBehalf(inside: object, sink: object): void {
    const owner = this.connections.get(sink);
    if (owner) this.connections.set(inside, owner);
  }

  /** Whose connection a helper process serves: the one of a socket it holds whose peer onBehalf() knows. */
  private servedBy(proc: Process): Owner | null {
    for (const [, e] of proc.fds.entries()) {
      const peer = (e.file as { peer?: object | null }).peer;
      const owner = peer && this.connections.get(peer);
      if (owner) return owner;
    }
    return null;
  }

  /** What became of a request or connection, as the network backend reports it; `sink`: the connection it was on, if any. */
  record(record: NetRecord, sink: object | null): void {
    const owner = (sink && this.connections.get(sink)) || { pid: 0 };
    this.push({ type: 'net', ...owner, record });
  }

  /** A program listens on a TCP port. */
  listen(task: Task, port: number): void {
    const owner = this.owner(task.proc);
    if (owner) this.push({ type: 'listen', ...owner, port });
  }
}

function join(dir: string, name: string): string {
  return dir === '/' ? `/${name}` : `${dir}/${name}`;
}

// --- Linear-time POSIX glob matcher (replaces picomatch in kernel.worker.js) -------------------
// Compiles globs to a Thompson NFA (with reverse-NFA pass for !(...) negation), guaranteeing
// O(|pattern| * |path|) matching with zero regex backtracking on the kernel thread.

const DOT_SEG_RE = /(?:^|\/)\.{1,2}(?:\/|$)/;
const GLOB_META = /[*?[\]{}()!@+\\]/;
const RANGE_RE = /^(?:([a-z])\.\.([a-z])|([A-Z])\.\.([A-Z])|(-?\d+)\.\.(-?\d+))$/;
const ZERO_PADDED = /^-?0\d/;
const FAST_EXT_TRAILING_SLASH = /^(?:\*\*\/)?(?:\*|\.\*|\*\.\*)\.\w+$/;
const MAX_PATTERN_LENGTH = 4096;
const MAX_GLOB_DEPTH = 16;
const MAX_NFA_STATES = 8192;
const MAX_BRACE_RANGE = 256;

const POSIX_CLASSES: Record<string, string> = {
  alnum: 'a-zA-Z0-9',
  alpha: 'a-zA-Z',
  ascii: '\\x00-\\x7F',
  blank: ' \\t',
  cntrl: '\\x00-\\x1F\\x7F',
  digit: '0-9',
  graph: '\\x21-\\x7E',
  lower: 'a-z',
  print: '\\x20-\\x7E',
  punct: '\\-!"#$%&\'()\\*+,./:;<=>?@[\\]^_`{|}~',
  space: ' \\t\\r\\n\\v\\f',
  upper: 'A-Z',
  word: 'A-Za-z0-9_',
  xdigit: 'A-Fa-f0-9',
};

const OP_LIT = 0;
const OP_NOT_SLASH = 1;
const OP_CLASS = 2;
const OP_GS_STEP = 3;
const OP_SPLIT = 4;
const OP_JMP = 5;
const OP_NO_DOT_SEG = 6;
const OP_NO_DOT_TAIL = 7;
const OP_NON_EMPTY = 8;
const OP_BOS = 9;
const OP_NEG_SEG = 10;
const OP_NEG_CROSS = 11;
const OP_MATCH = 12;

const SEG_START = 0;
const SEG_AFTER_DOT = 1;
const SEG_MID = 2;

interface CharClass {
  ascii: Uint8Array;
  re: RegExp | null;
}

interface RevNfa {
  insts: Inst[];
  start: number;
  accept: number;
  revEps: number[][];
  revConsume: number[][];
  seen: Int32Array;
  gen: number;
}

interface NegSegSpec {
  excl: RevNfa;
  req: RevNfa | null;
}

interface NegCrossSpec {
  inner: RevNfa;
  nonEmpty: boolean;
}

interface Inst {
  op: number;
  out: number;
  out2: number;
  ch: number;
  cls?: CharClass;
  negSeg?: NegSegSpec;
  negCross?: NegCrossSpec;
}

interface Frag {
  start: number;
  exits: number[];
}

interface CompiledNfa {
  insts: Inst[];
  start: number;
  accept: number;
  hasNeg: boolean;
}

interface CompileCtx {
  atStart: boolean;
  afterSlash: boolean;
  atEnd: boolean;
  followedBySlash: boolean;
  inNegate: boolean;
  inRepeat: boolean;
  depth: number;
}

/** True when `s` has a `.` or `..` path segment starting at `pos`. */
function isDotSeg(s: string, pos: number): boolean {
  if (s.charCodeAt(pos) !== 46) return false;
  const c1 = s.charCodeAt(pos + 1);
  if (c1 !== c1 || c1 === 47) return true;
  if (c1 !== 46) return false;
  const c2 = s.charCodeAt(pos + 2);
  return c2 !== c2 || c2 === 47;
}

/** True when `s[pos..]` after a segment-leading `.` is neither `.` nor `..` (and stays in the segment). */
function isValidDotTail(s: string, pos: number): boolean {
  if (pos >= s.length) return false;
  const c0 = s.charCodeAt(pos);
  if (c0 === 47) return false;
  if (c0 !== 46) return true;
  const c1 = s.charCodeAt(pos + 1);
  return c1 === c1 && c1 !== 47;
}

/** True when globstar may consume `s[pos]` without stepping into a `.` or `..` segment. */
function matchGsStep(s: string, pos: number, ch: number): boolean {
  if ((pos === 0 || s.charCodeAt(pos - 1) === 47) && isDotSeg(s, pos)) return false;
  if (ch === 47 && isDotSeg(s, pos + 1)) return false;
  return true;
}

function matchClass(cls: CharClass, ch: number): boolean {
  return ch < 128 ? cls.ascii[ch] === 1 : cls.re !== null && cls.re.test(String.fromCharCode(ch));
}

function buildCharClass(expr: string): CharClass | null {
  let re: RegExp;
  try {
    re = new RegExp(`^${expr}$`);
  } catch {
    return null;
  }
  const ascii = new Uint8Array(128);
  for (let c = 0; c < 128; c++) if (re.test(String.fromCharCode(c))) ascii[c] = 1;
  return { ascii, re };
}

function buildRangeClass(lo: number, hi: number): CharClass {
  const ascii = new Uint8Array(128);
  for (let c = lo; c <= hi; c++) ascii[c] = 1;
  return { ascii, re: null };
}

/** Finds the closing bracket `]` matching `[` at `open`, or -1 if unclosed. */
function findBracketClose(s: string, open: number): number {
  let j = open + 1;
  if (j < s.length && s[j] === '^') j++;
  if (j < s.length && s[j] === ']') j++;
  while (j < s.length && s[j] !== ']') {
    if (s[j] === '\\' && j + 1 < s.length) j += 2;
    else if (s[j] === '[' && s[j + 1] === ':') {
      const end = s.indexOf(':]', j + 2);
      j = end !== -1 ? end + 2 : j + 1;
    } else j++;
  }
  return j < s.length ? j : -1;
}

/** Finds the matching `closeCh` for `openCh` at `open`, skipping escapes and `[...]`, or -1. */
function findBalancedClose(s: string, open: number, openCh: string, closeCh: string): number {
  let depth = 1;
  for (let i = open + 1; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '[') {
      const end = findBracketClose(s, i);
      if (end !== -1) i = end;
      continue;
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh && --depth === 0) return i;
  }
  return -1;
}

/** Splits `s` on top-level `sep`, skipping escapes, `[...]`, `(...)` and `{...}`. */
function splitTopLevel(s: string, sep: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let parens = 0;
  let braces = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '[') {
      const end = findBracketClose(s, i);
      if (end !== -1) i = end;
      continue;
    }
    if (ch === '(') parens++;
    else if (ch === ')' && parens > 0) parens--;
    else if (ch === '{') braces++;
    else if (ch === '}' && braces > 0) braces--;
    else if (ch === sep && parens === 0 && braces === 0) {
      parts.push(s.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(s.slice(start));
  return parts;
}

/** Finds the next top-level `/` from `from`, skipping escapes, `[...]`, `(...)` and `{...}`, or `s.length`. */
function findTopLevelSlash(s: string, from: number): number {
  let parens = 0;
  let braces = 0;
  for (let i = from; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '[') {
      const end = findBracketClose(s, i);
      if (end !== -1) i = end;
      continue;
    }
    if (ch === '(') parens++;
    else if (ch === ')' && parens > 0) parens--;
    else if (ch === '{') braces++;
    else if (ch === '}' && braces > 0) braces--;
    else if (ch === '/' && parens === 0 && braces === 0) return i;
  }
  return s.length;
}

/** True when `s` contains an unescaped `/` outside `[...]`, or a `**` that is a whole alternative (of `|`, `{...}` or `@(...)`). */
function isCrossSegmentBody(s: string): boolean {
  let braces = 0;
  let altStart = true;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\') {
      i++;
      altStart = false;
      continue;
    }
    if (ch === '[') {
      const end = findBracketClose(s, i);
      if (end !== -1) i = end;
      altStart = false;
      continue;
    }
    if (ch === '/') return true;
    if (altStart && ch === '*' && s[i + 1] === '*') {
      const next = s[i + 2];
      if (next === undefined || next === '|' || next === ')' || (braces > 0 && (next === ',' || next === '}'))) return true;
    }
    if (ch === '{') braces++;
    else if (ch === '}' && braces > 0) braces--;
    altStart = ch === '|' || ch === '(' || ch === '{' || (ch === ',' && braces > 0);
  }
  return false;
}

function compileBracketClass(rawBody: string, negated: boolean): CharClass | null {
  let out = '';
  for (let i = 0; i < rawBody.length; i++) {
    if (rawBody[i] === '[' && rawBody[i + 1] === ':') {
      const end = rawBody.indexOf(':]', i + 2);
      if (end !== -1) {
        const name = rawBody.slice(i + 2, end);
        const cls = Object.hasOwn(POSIX_CLASSES, name) ? POSIX_CLASSES[name] : undefined;
        if (!cls) throw new KError(E.INVAL, `unknown POSIX character class [:${name}:] in audit pattern`);
        out += cls;
        i = end + 1;
        continue;
      }
    }
    if (rawBody[i] === '\\' && i + 1 < rawBody.length) {
      out += `\\${rawBody[++i]}`;
    } else if (rawBody[i] === ']') {
      out += '\\]';
    } else {
      out += rawBody[i];
    }
  }
  const cls = buildCharClass(negated ? `[^${out}]` : `[${out}]`);
  // `[^...]` stays within one segment; '/' is ASCII, so the table alone decides it.
  if (cls && negated) cls.ascii[47] = 0;
  return cls;
}

class NfaBuilder {
  readonly insts: Inst[] = [];
  hasNeg = false;
  /** States left to the whole pattern, shared with the builders of its `!(...)` sub-NFAs. */
  readonly budget: { left: number };

  constructor(budget = { left: MAX_NFA_STATES }) {
    this.budget = budget;
  }

  emit(op: number, out = -1, out2 = -1, ch = 0, cls?: CharClass, negSeg?: NegSegSpec, negCross?: NegCrossSpec): number {
    if (this.budget.left-- <= 0) throw new KError(E.INVAL, 'audit glob pattern is too complex');
    const id = this.insts.length;
    this.insts.push({ op, out, out2, ch, cls, negSeg, negCross });
    return id;
  }

  patch(exits: number[], target: number): void {
    for (let i = 0; i < exits.length; i++) {
      const e = exits[i];
      const inst = this.insts[e >> 1];
      if (e & 1) inst.out2 = target;
      else inst.out = target;
    }
  }

  empty(): Frag {
    const s = this.emit(OP_JMP);
    return { start: s, exits: [s << 1] };
  }

  atom(op: number, ch = 0, cls?: CharClass, negSeg?: NegSegSpec, negCross?: NegCrossSpec): Frag {
    const s = this.emit(op, -1, -1, ch, cls, negSeg, negCross);
    return { start: s, exits: [s << 1] };
  }

  literal(str: string): Frag {
    if (!str.length) return this.empty();
    let f = this.atom(OP_LIT, str.charCodeAt(0));
    for (let i = 1; i < str.length; i++) f = this.concat(f, this.atom(OP_LIT, str.charCodeAt(i)));
    return f;
  }

  concat(a: Frag, b: Frag): Frag {
    this.patch(a.exits, b.start);
    return { start: a.start, exits: b.exits };
  }

  opt(f: Frag): Frag {
    const s = this.emit(OP_SPLIT, f.start, -1);
    return { start: s, exits: [...f.exits, (s << 1) | 1] };
  }

  star(f: Frag): Frag {
    const s = this.emit(OP_SPLIT, f.start, -1);
    this.patch(f.exits, s);
    return { start: s, exits: [(s << 1) | 1] };
  }

  plus(f: Frag): Frag {
    const s = this.emit(OP_SPLIT, f.start, -1);
    this.patch(f.exits, s);
    return { start: f.start, exits: [(s << 1) | 1] };
  }

  alt(frags: Frag[]): Frag {
    if (frags.length === 0) return this.empty();
    if (frags.length === 1) return frags[0];
    const mid = frags.length >> 1;
    const left = this.alt(frags.slice(0, mid));
    const right = this.alt(frags.slice(mid));
    const s = this.emit(OP_SPLIT, left.start, right.start);
    return { start: s, exits: [...left.exits, ...right.exits] };
  }

  globstar(): Frag {
    return this.star(this.atom(OP_GS_STEP));
  }

  finish(f: Frag): CompiledNfa {
    const accept = this.emit(OP_MATCH);
    this.patch(f.exits, accept);
    return { insts: this.insts, start: f.start, accept, hasNeg: this.hasNeg };
  }
}

function buildReverse(nfa: CompiledNfa): RevNfa {
  const n = nfa.insts.length;
  const revEps: number[][] = Array.from({ length: n }, () => []);
  const revConsume: number[][] = Array.from({ length: n }, () => []);
  for (let u = 0; u < n; u++) {
    const inst = nfa.insts[u];
    const op = inst.op;
    if (op === OP_LIT || op === OP_NOT_SLASH || op === OP_CLASS || op === OP_GS_STEP) {
      if (inst.out >= 0) revConsume[inst.out].push(u);
    } else if (op === OP_SPLIT) {
      if (inst.out >= 0) revEps[inst.out].push(u);
      if (inst.out2 >= 0) revEps[inst.out2].push(u);
    } else if (op !== OP_MATCH) {
      if (inst.out >= 0) revEps[inst.out].push(u);
    }
  }
  return { insts: nfa.insts, start: nfa.start, accept: nfa.accept, revEps, revConsume, seen: new Int32Array(n), gen: 0 };
}

function runReverse(rev: RevNfa, s: string, lo: number, hi: number): { matched: Uint8Array; maxMatch: number } {
  const { insts, start, revEps, revConsume, seen } = rev;
  const matched = new Uint8Array(hi - lo + 1);
  let maxMatch = -1;
  let curr: number[] = [];
  let next: number[] = [];
  const stack: number[] = [];

  const nextGen = (): number => {
    if (++rev.gen >= 0x7fffffff) {
      seen.fill(0);
      rev.gen = 1;
    }
    return rev.gen;
  };

  const addClosure = (init: number, pos: number, out: number[], gen: number): void => {
    if (seen[init] === gen) return;
    seen[init] = gen;
    stack.push(init);
    while (stack.length > 0) {
      const st = stack.pop()!;
      if (st === start) {
        matched[pos - lo] = 1;
        if (pos > maxMatch) maxMatch = pos;
      }
      out.push(st);
      const eps = revEps[st];
      for (let i = 0; i < eps.length; i++) {
        const u = eps[i];
        if (seen[u] === gen) continue;
        const op = insts[u].op;
        if (op === OP_NO_DOT_SEG && isDotSeg(s, pos)) continue;
        if (op === OP_NO_DOT_TAIL && !isValidDotTail(s, pos)) continue;
        if (op === OP_NON_EMPTY && pos >= s.length) continue;
        if (op === OP_BOS && pos !== 0) continue;
        seen[u] = gen;
        stack.push(u);
      }
    }
  };

  addClosure(rev.accept, hi, curr, nextGen());
  for (let pos = hi; pos > lo && curr.length > 0; pos--) {
    const c = pos - 1;
    const ch = s.charCodeAt(c);
    const gen = nextGen();
    next.length = 0;
    for (let i = 0; i < curr.length; i++) {
      const cons = revConsume[curr[i]];
      for (let j = 0; j < cons.length; j++) {
        const u = cons[j];
        const inst = insts[u];
        const op = inst.op;
        let ok = false;
        if (op === OP_LIT) ok = ch === inst.ch;
        else if (op === OP_NOT_SLASH) ok = ch !== 47;
        else if (op === OP_CLASS) ok = matchClass(inst.cls!, ch);
        else if (op === OP_GS_STEP) ok = matchGsStep(s, c, ch);
        if (ok) addClosure(u, c, next, gen);
      }
    }
    const tmp = curr;
    curr = next;
    next = tmp;
  }
  return { matched, maxMatch };
}

function compileGlobBody(
  b: NfaBuilder,
  src: string,
  ctx: CompileCtx,
): { frag: Frag; endsWild: boolean; hasSlash: boolean } {
  let frag: Frag | null = null;
  let segState = ctx.atStart || ctx.afterSlash ? SEG_START : SEG_MID;
  let afterSlashNow = ctx.afterSlash;
  let afterStar = false;
  let endsWild = false;
  let hasSlash = false;

  const append = (f: Frag): void => {
    frag = frag ? b.concat(frag, f) : f;
  };

  for (let i = 0; i < src.length; ) {
    const ch = src[i];
    if (ch === '\\') {
      const code = i + 1 < src.length ? src.charCodeAt(++i) : 92;
      append(b.atom(OP_LIT, code));
      i++;
      segState = SEG_MID;
      afterSlashNow = false;
      afterStar = false;
      endsWild = false;
      continue;
    }

    // Leading `**` at start of pattern or immediately after `/` inside `{...}` / extglob.
    if (i === 0 && (ctx.atStart || ctx.afterSlash) && src.startsWith('**') && (src.length === 2 || src[2] === '/')) {
      let j = 2;
      while (src.startsWith('/**', j) && (j + 3 === src.length || src[j + 3] === '/')) j += 3;
      if (j === src.length) {
        append(b.concat(b.atom(OP_NO_DOT_SEG), b.globstar()));
        endsWild = ctx.atStart && ctx.atEnd;
        segState = SEG_MID;
        afterSlashNow = false;
        afterStar = false;
        i = j;
        continue;
      }
      hasSlash = true;
      if (ctx.atStart) {
        append(b.alt([b.atom(OP_BOS), b.atom(OP_LIT, 47), b.concat(b.globstar(), b.atom(OP_LIT, 47))]));
      } else {
        append(b.opt(b.concat(b.atom(OP_NO_DOT_SEG), b.concat(b.globstar(), b.atom(OP_LIT, 47)))));
      }
      segState = SEG_START;
      afterSlashNow = true;
      afterStar = false;
      endsWild = false;
      i = j + 1;
      continue;
    }

    if (ch === '/') {
      hasSlash = true;
      if (src.startsWith('/**', i) && (i + 3 === src.length || src[i + 3] === '/')) {
        let j = i + 3;
        while (src.startsWith('/**', j) && (j + 3 === src.length || src[j + 3] === '/')) j += 3;
        const slashGs = b.concat(b.atom(OP_LIT, 47), b.concat(b.atom(OP_NO_DOT_SEG), b.globstar()));
        if (i === 0 && ctx.atStart) {
          if (j === src.length) {
            append(slashGs);
            segState = SEG_MID;
            afterSlashNow = false;
            i = j;
          } else {
            append(b.concat(slashGs, b.atom(OP_LIT, 47)));
            segState = SEG_START;
            afterSlashNow = true;
            i = j + 1;
          }
        } else if (j === src.length) {
          const allowEmpty = !ctx.inNegate && (ctx.followedBySlash || (ctx.atEnd && !afterStar));
          append(allowEmpty ? b.opt(slashGs) : slashGs);
          segState = SEG_MID;
          afterSlashNow = false;
          i = j;
        } else {
          append(b.concat(b.opt(slashGs), b.atom(OP_LIT, 47)));
          segState = SEG_START;
          afterSlashNow = true;
          i = j + 1;
        }
        afterStar = false;
        endsWild = false;
        continue;
      }
      append(b.atom(OP_LIT, 47));
      segState = SEG_START;
      afterSlashNow = true;
      afterStar = false;
      endsWild = false;
      i++;
      continue;
    }

    // Extglobs: ?(a|b), *(a|b), +(a|b), @(a|b), !(a|b).
    if ('?*+@!'.includes(ch) && src[i + 1] === '(') {
      const close = findBalancedClose(src, i + 1, '(', ')');
      if (close !== -1) {
        if (ctx.depth + 1 > MAX_GLOB_DEPTH) throw new KError(E.INVAL, 'audit glob nesting depth exceeds limit');
        const innerSrc = src.slice(i + 2, close);
        const isLocalEnd = close + 1 === src.length;
        const branchAtEnd = isLocalEnd && ctx.atEnd;
        const branchFollowedBySlash = (close + 1 < src.length && src[close + 1] === '/') || (isLocalEnd && ctx.followedBySlash);

        if (ch === '!') {
          if (ctx.inNegate) throw new KError(E.INVAL, 'nested negated extglob !(...) is not supported in audit patterns');
          if (ctx.inRepeat) throw new KError(E.INVAL, 'negated extglob !(...) inside +(...) or *(...) is not supported in audit patterns');
          const branches = splitTopLevel(innerSrc, '|');
          if (isCrossSegmentBody(innerSrc)) {
            if (!branchAtEnd) throw new KError(E.INVAL, 'cross-segment negated extglob !(...) must appear at the end of an audit pattern');
            const subB = new NfaBuilder(b.budget);
            const subCtx: CompileCtx = {
              atStart: ctx.atStart && i === 0,
              afterSlash: afterSlashNow,
              atEnd: true,
              followedBySlash: false,
              inNegate: true,
              inRepeat: false,
              depth: ctx.depth + 1,
            };
            const innerFrag = subB.alt(branches.map((br) => compileGlobBody(subB, br, subCtx).frag));
            const revInner = buildReverse(subB.finish(innerFrag));
            b.hasNeg = true;
            hasSlash = true;
            append(b.concat(b.atom(OP_NEG_CROSS, 0, undefined, undefined, { inner: revInner, nonEmpty: ctx.atStart && i === 0 }), b.globstar()));
            segState = SEG_MID;
            afterSlashNow = false;
            afterStar = false;
            endsWild = false;
            i = close + 1;
            continue;
          }

          // Segment-local !(inner)<restOfSeg>.
          const segRestEnd = findTopLevelSlash(src, close + 1);
          if (segRestEnd === src.length && !ctx.atEnd && !ctx.followedBySlash) {
            throw new KError(E.INVAL, 'negated extglob !(...) inside a group cannot be followed by a same-segment suffix');
          }
          const restSrc = src.slice(close + 1, segRestEnd);
          const subCtx: CompileCtx = {
            atStart: false,
            afterSlash: false,
            atEnd: false,
            followedBySlash: false,
            inNegate: true,
            inRepeat: false,
            depth: ctx.depth + 1,
          };
          const exclB = new NfaBuilder(b.budget);
          let exclFrag = exclB.alt(branches.map((br) => compileGlobBody(exclB, br, subCtx).frag));
          let reqRev: RevNfa | null = null;
          let restEndsWild = false;
          if (restSrc.length > 0) {
            const restExcl = compileGlobBody(exclB, restSrc, subCtx);
            if (restExcl.hasSlash) throw new KError(E.INVAL, 'negated extglob !(...) suffix cannot contain /');
            exclFrag = exclB.concat(exclFrag, restExcl.frag);
            restEndsWild = restExcl.endsWild;
            const reqB = new NfaBuilder(b.budget);
            const restReq = compileGlobBody(reqB, restSrc, subCtx);
            reqRev = buildReverse(reqB.finish(restReq.frag));
          }
          const exclRev = buildReverse(exclB.finish(exclFrag));
          b.hasNeg = true;
          append(b.atom(OP_NEG_SEG, 0, undefined, { excl: exclRev, req: reqRev }));
          segState = SEG_MID;
          afterSlashNow = false;
          afterStar = false;
          endsWild = restEndsWild;
          i = segRestEnd;
          continue;
        }

        // Every repetition of +(...) / *(...) is compiled with the group's own context, like ?(...) and @(...):
        // a leading `**/` or trailing `/**` stays cross-segment (later passes only widen what `**` already matches).
        const subCtx: CompileCtx = {
          atStart: ctx.atStart && i === 0,
          afterSlash: afterSlashNow,
          atEnd: branchAtEnd,
          followedBySlash: branchFollowedBySlash,
          inNegate: ctx.inNegate,
          inRepeat: ctx.inRepeat || ch === '+' || ch === '*',
          depth: ctx.depth + 1,
        };
        const compiled = splitTopLevel(innerSrc, '|').map((br) => compileGlobBody(b, br, subCtx));
        if (compiled.some((c) => c.hasSlash)) hasSlash = true;
        const groupFrag = b.alt(compiled.map((c) => c.frag));
        if (ch === '@') append(groupFrag);
        else if (ch === '?') append(b.opt(groupFrag));
        else if (ch === '*') append(b.star(groupFrag));
        else append(b.plus(groupFrag));
        segState = SEG_MID;
        afterSlashNow = false;
        afterStar = false;
        endsWild = false;
        i = close + 1;
        continue;
      }
    }

    if (ch === '*') {
      let n = 0;
      while (src[i] === '*') {
        i++;
        n++;
      }
      let starFrag = b.star(b.atom(OP_NOT_SLASH));
      if (segState === SEG_START) {
        starFrag = b.concat(b.atom(OP_NO_DOT_SEG), b.concat(b.atom(OP_NON_EMPTY), starFrag));
      } else if (segState === SEG_AFTER_DOT) {
        starFrag = b.concat(b.atom(OP_NO_DOT_TAIL), starFrag);
      }
      append(starFrag);
      segState = SEG_MID;
      afterSlashNow = false;
      afterStar = true;
      endsWild = n === 1;
      continue;
    }

    if (ch === '?') {
      append(b.atom(OP_NOT_SLASH));
      segState = SEG_MID;
      afterSlashNow = false;
      afterStar = false;
      endsWild = false;
      i++;
      continue;
    }

    if (ch === '[') {
      const close = findBracketClose(src, i);
      if (close !== -1) {
        const negated = src[i + 1] === '^';
        const cls = compileBracketClass(src.slice(i + 1 + (negated ? 1 : 0), close), negated);
        if (cls) {
          append(b.atom(OP_CLASS, 0, cls));
          segState = SEG_MID;
          afterSlashNow = false;
          afterStar = false;
          endsWild = true;
          i = close + 1;
          continue;
        }
      }
      append(b.atom(OP_LIT, 91));
      segState = SEG_MID;
      afterSlashNow = false;
      afterStar = false;
      endsWild = false;
      i++;
      continue;
    }

    if (ch === '{') {
      const close = findBalancedClose(src, i, '{', '}');
      if (close !== -1) {
        const inner = src.slice(i + 1, close);
        const parts = splitTopLevel(inner, ',');
        if (parts.length > 1) {
          if (ctx.depth + 1 > MAX_GLOB_DEPTH) throw new KError(E.INVAL, 'audit glob nesting depth exceeds limit');
          const isLocalEnd = close + 1 === src.length;
          const subCtx: CompileCtx = {
            atStart: ctx.atStart && i === 0,
            afterSlash: afterSlashNow,
            atEnd: isLocalEnd && ctx.atEnd,
            followedBySlash: (close + 1 < src.length && src[close + 1] === '/') || (isLocalEnd && ctx.followedBySlash),
            inNegate: ctx.inNegate,
            inRepeat: ctx.inRepeat,
            depth: ctx.depth + 1,
          };
          const compiled = parts.map((p) => compileGlobBody(b, p, subCtx));
          if (compiled.some((c) => c.hasSlash)) hasSlash = true;
          append(b.alt(compiled.map((c) => c.frag)));
          segState = SEG_MID;
          afterSlashNow = false;
          afterStar = false;
          endsWild = false;
          i = close + 1;
          continue;
        }
        const rm = RANGE_RE.exec(inner);
        if (rm) {
          if (rm[1] || rm[3]) {
            const a = (rm[1] ?? rm[3]).charCodeAt(0);
            const c = (rm[2] ?? rm[4]).charCodeAt(0);
            append(b.atom(OP_CLASS, 0, buildRangeClass(Math.min(a, c), Math.max(a, c))));
          } else {
            const a = Number(rm[5]);
            const c = Number(rm[6]);
            if (!Number.isSafeInteger(a) || !Number.isSafeInteger(c) || Math.abs(c - a) > MAX_BRACE_RANGE) {
              throw new KError(E.INVAL, `brace range {${inner}} exceeds limit of ${MAX_BRACE_RANGE} or of safe integers`);
            }
            const lo = Math.min(a, c);
            const hi = Math.max(a, c);
            // Zero-padding counts digits only: {-02..02} is -02, -01, 00, 01, 02.
            const pad =
              ZERO_PADDED.test(rm[5]) || ZERO_PADDED.test(rm[6]) ? Math.max(rm[5].replace('-', '').length, rm[6].replace('-', '').length) : 0;
            if (pad === 0 && lo >= 0 && hi <= 9) {
              append(b.atom(OP_CLASS, 0, buildRangeClass(48 + lo, 48 + hi)));
            } else {
              const vals: Frag[] = [];
              for (let v = lo; v <= hi; v++) {
                const digits = String(Math.abs(v)).padStart(pad, '0');
                vals.push(b.literal(v < 0 ? `-${digits}` : digits));
              }
              append(b.alt(vals));
            }
          }
          segState = SEG_MID;
          afterSlashNow = false;
          afterStar = false;
          endsWild = false;
          i = close + 1;
          continue;
        }
      }
      append(b.atom(OP_LIT, 123));
      segState = SEG_MID;
      afterSlashNow = false;
      afterStar = false;
      endsWild = false;
      i++;
      continue;
    }

    append(b.atom(OP_LIT, src.charCodeAt(i)));
    segState = ch === '.' && segState === SEG_START ? SEG_AFTER_DOT : SEG_MID;
    afterSlashNow = false;
    afterStar = false;
    endsWild = false;
    i++;
  }
  return { frag: frag ?? b.empty(), endsWild, hasSlash };
}

function makeNfaMatcher(nfa: CompiledNfa): (s: string) => boolean {
  const { insts, start, hasNeg } = nfa;
  const seen = new Int32Array(insts.length);
  const stack: number[] = [];
  let gen = 0;

  return (s: string): boolean => {
    const len = s.length;
    if (len === 0) return false;
    let curr: number[] = [];
    let next: number[] = [];
    let matched = false;
    const deferred = hasNeg ? new Map<number, number[]>() : null;
    const segCache = hasNeg ? new Map<number, { segStart: number; segEnd: number; excl: Uint8Array; maxReq: number }>() : null;
    const crossCache = hasNeg ? new Map<number, Uint8Array>() : null;

    const nextGen = (): number => {
      if (++gen >= 0x7fffffff) {
        seen.fill(0);
        gen = 1;
      }
      return gen;
    };

    const addClosure = (init: number, pos: number, out: number[], g: number): void => {
      if (seen[init] === g) return;
      seen[init] = g;
      stack.push(init);
      while (stack.length > 0) {
        const st = stack.pop()!;
        const inst = insts[st];
        const op = inst.op;
        if (op === OP_MATCH) {
          if (pos === len) matched = true;
          continue;
        }
        if (op === OP_JMP) {
          if (seen[inst.out] !== g) {
            seen[inst.out] = g;
            stack.push(inst.out);
          }
          continue;
        }
        if (op === OP_SPLIT) {
          if (seen[inst.out2] !== g) {
            seen[inst.out2] = g;
            stack.push(inst.out2);
          }
          if (seen[inst.out] !== g) {
            seen[inst.out] = g;
            stack.push(inst.out);
          }
          continue;
        }
        if (op === OP_NO_DOT_SEG) {
          if (!isDotSeg(s, pos) && seen[inst.out] !== g) {
            seen[inst.out] = g;
            stack.push(inst.out);
          }
          continue;
        }
        if (op === OP_NO_DOT_TAIL) {
          if (isValidDotTail(s, pos) && seen[inst.out] !== g) {
            seen[inst.out] = g;
            stack.push(inst.out);
          }
          continue;
        }
        if (op === OP_NON_EMPTY) {
          if (pos < len && seen[inst.out] !== g) {
            seen[inst.out] = g;
            stack.push(inst.out);
          }
          continue;
        }
        if (op === OP_BOS) {
          if (pos === 0 && seen[inst.out] !== g) {
            seen[inst.out] = g;
            stack.push(inst.out);
          }
          continue;
        }
        if (op === OP_NEG_CROSS) {
          const spec = inst.negCross!;
          if (spec.nonEmpty && pos >= len) continue;
          let excl = crossCache!.get(st);
          if (!excl) {
            excl = runReverse(spec.inner, s, 0, len).matched;
            crossCache!.set(st, excl);
          }
          if (excl[pos] === 0 && seen[inst.out] !== g) {
            seen[inst.out] = g;
            stack.push(inst.out);
          }
          continue;
        }
        if (op === OP_NEG_SEG) {
          const spec = inst.negSeg!;
          const sl = s.indexOf('/', pos);
          const segEnd = sl === -1 ? len : sl;
          let entry = segCache!.get(st);
          if (!entry || entry.segEnd !== segEnd) {
            const segStart = pos > 0 ? s.lastIndexOf('/', pos - 1) + 1 : 0;
            const excl = runReverse(spec.excl, s, segStart, segEnd).matched;
            const maxReq = spec.req ? runReverse(spec.req, s, segStart, segEnd).maxMatch : segEnd;
            entry = { segStart, segEnd, excl, maxReq };
            segCache!.set(st, entry);
          }
          if (pos <= entry.maxReq && entry.excl[pos - entry.segStart] === 0) {
            if (segEnd === pos) {
              if (seen[inst.out] !== g) {
                seen[inst.out] = g;
                stack.push(inst.out);
              }
            } else {
              let bucket = deferred!.get(segEnd);
              if (!bucket) {
                bucket = [];
                deferred!.set(segEnd, bucket);
              }
              bucket.push(inst.out);
            }
          }
          continue;
        }
        out.push(st);
      }
    };

    let curGen = nextGen();
    addClosure(start, 0, curr, curGen);

    for (let pos = 0; pos <= len; pos++) {
      if (deferred && deferred.size > 0) {
        const due = deferred.get(pos);
        if (due) {
          deferred.delete(pos);
          for (let i = 0; i < due.length; i++) addClosure(due[i], pos, curr, curGen);
        }
      }
      if (pos === len) return matched;
      if (curr.length === 0) {
        if (!deferred || deferred.size === 0) return false;
        curGen = nextGen();
        continue;
      }
      const ch = s.charCodeAt(pos);
      curGen = nextGen();
      next.length = 0;
      for (let i = 0; i < curr.length; i++) {
        const inst = insts[curr[i]];
        const op = inst.op;
        let ok = false;
        if (op === OP_LIT) ok = ch === inst.ch;
        else if (op === OP_NOT_SLASH) ok = ch !== 47;
        else if (op === OP_CLASS) ok = matchClass(inst.cls!, ch);
        else if (op === OP_GS_STEP) ok = matchGsStep(s, pos, ch);
        if (ok) addClosure(inst.out, pos + 1, next, curGen);
      }
      const tmp = curr;
      curr = next;
      next = tmp;
    }
    return matched;
  };
}

function compileOnePattern(pattern: string): (path: string) => boolean {
  if (!pattern) return () => false;
  if (pattern.length > MAX_PATTERN_LENGTH) {
    throw new KError(E.INVAL, `audit glob pattern exceeds maximum length of ${MAX_PATTERN_LENGTH}`);
  }
  let bangs = 0;
  while (bangs < pattern.length && pattern[bangs] === '!' && pattern[bangs + 1] !== '(') bangs++;
  const negated = (bangs & 1) === 1;
  const raw = bangs ? pattern.slice(bangs) : pattern;
  if (!raw) return negated ? (s) => s.length > 0 : () => false;

  // Fast path: pure literal path (e.g. DEFAULT_IGNORE: /proc, /dev, /sys, /run).
  if (!GLOB_META.test(raw)) {
    return negated ? (s) => s.length > 0 && s !== raw : (s) => s === raw;
  }
  // Fast path: `**/<literal-segment>` (e.g. all of DEFAULT_SUMMARIZE).
  if (raw.startsWith('**/')) {
    const tail = raw.slice(3);
    if (tail && tail !== '.' && tail !== '..' && !tail.includes('/') && !GLOB_META.test(tail)) {
      const slashTail = `/${tail}`;
      const match = (s: string): boolean => {
        if (s === tail) return true;
        if (!s.endsWith(slashTail)) return false;
        const prefix = s.slice(0, s.length - tail.length);
        return !prefix.includes('.') || !DOT_SEG_RE.test(prefix);
      };
      return negated ? (s) => s.length > 0 && !match(s) : match;
    }
  }

  const b = new NfaBuilder();
  const { frag, endsWild } = compileGlobBody(b, raw, {
    atStart: true,
    afterSlash: false,
    atEnd: true,
    followedBySlash: false,
    inNegate: false,
    inRepeat: false,
    depth: 0,
  });
  const body = endsWild || FAST_EXT_TRAILING_SLASH.test(raw) ? b.concat(frag, b.opt(b.atom(OP_LIT, 47))) : frag;
  const match = makeNfaMatcher(b.finish(body));
  return negated ? (s) => s.length > 0 && !match(s) : match;
}

/** Compiles a list of POSIX glob patterns (matching dotfiles; linear-time Thompson NFA). */
export function compileAuditPatterns(patterns: readonly string[]): (path: string) => boolean {
  if (!patterns.length) return () => false;
  const matchers = patterns.map(compileOnePattern);
  return matchers.length === 1 ? matchers[0] : (path: string) => matchers.some((m) => m(path));
}
