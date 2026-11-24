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

import picomatch from 'picomatch/posix.js';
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
   * command and directory (picomatch patterns of absolute paths). Default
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
    const matcher = (patterns: readonly string[]) => (patterns.length ? picomatch([...patterns], { dot: true }) : () => false);
    this.ignored = matcher(opts.ignore ?? DEFAULT_IGNORE);
    this.summarized = matcher(opts.summarize ?? DEFAULT_SUMMARIZE);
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
