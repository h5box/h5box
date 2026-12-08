// The page's side of a lite box (dist/lite.js; docs/lite.md): what boot({
// fallback: 'lite' }) gives where there is no shared memory. Its shell is a
// bash emulator in JavaScript (just-bash) in a worker (service.ts), over a
// file system in memory: command lines, files, the embedder's host commands
// and directories the page mounts (this page serves their handles: dirfs.ts)
// work as in a full box; everything that needs the kernel (processes,
// terminals, other storage, snapshots, portals, the network, limits, the audit
// record) is refused with EOPNOTSUPP, under the same names as H5Box's.
//
// boot() loads this module only when it falls back, so a full box downloads
// none of it, nor the worker's script.

import { DEFAULT_MAX_OUTPUT, type ExecOptions, type ExecResult } from '../api/exec.ts';
import type { CommandLimits, FileEntry, FileStat, H5Box, MountInfo, StorageSource } from '../api/h5box.ts';
import { BoxAudit } from '../api/audit.ts';
import { boxAudio } from '../api/audio.ts'; // sound
import type { BoxSerial } from '../api/serial.ts';
import { HostCommandHost, type HostCommand, type HostCommandHandler, type HostCommandInfo } from '../api/hostcmd.ts';
import { H5BoxError, persistHere, type KernelLink, type WorkerLink } from '../api/link.ts';
import type { LimitHit } from '../kernel/limits.ts';
import type { ServiceEvent } from '../kernel/service.ts';
import { handleAccess, serveAccess, type DirHandleLike } from '../shared/dir-access.ts';
import { ServedDirs } from '../shared/dir-overlap.ts';
import { E } from '../shared/errno.ts';
import type { BootOptions } from '../index.ts';
import { liteDisplay } from './display.ts';
import type { LiteExecReply, LiteExecRequest, LiteInfo } from './protocol.ts';

const encoder = new TextEncoder();

/** How long a command line may run unless it says (a full box's has no limit; here the shell needs one). */
export const LITE_TIMEOUT_MS = 10 * 60_000;
/**
 * How long past the latest deadline of the command lines in flight the worker may go unanswered before the
 * hang check looks twice (a command line queued behind another that legitimately runs on is not hung), and
 * how long it then waits for any answer before it takes the worker for hung.
 */
const HUNG_MS = 5000;
/** The longest deadline a timer can wait for (longer ones fire at once), less HUNG_MS. */
const MAX_TIMEOUT_MS = 0x7fffffff - HUNG_MS;

/** What a lite box talks to its worker over (a WorkerLink). */
type LiteLink = KernelLink & Pick<WorkerLink, 'stop' | 'onFailure'>;

const LITE_ENV: Record<string, string> = {
  PATH: '/usr/local/bin:/usr/bin:/bin',
  HOME: '/root',
  USER: 'root',
  LANG: 'C.UTF-8',
};

/** H5Box's methods that return a promise and that a lite box has not: they reject with EOPNOTSUPP. */
const UNSUPPORTED_ASYNC = [
  'createCustomTerminal',
  'createTerminal',
  'processes',
  'kill',
  'terminate',
  'signalTree',
  'usage',
  'startCommand',
  'endCommand',
  'createFile',
  'openFile',
  'getFile',
  'installFiles',
  'mountImage',
  'snapshot',
  'listSnapshots',
  'restoreSnapshot',
  'dropSnapshot',
  'exportSnapshot',
  'clone',
  'readGitIndex',
  'sync',
  'volumeStatus',
  'fetch',
  'connect',
  'enablePortals',
  'stopPortal',
  'capturePortal',
  'share',
] as const;

/** Those that return no promise: they throw EOPNOTSUPP. */
const UNSUPPORTED_SYNC = ['run', 'webSocket', 'onLimit', 'onPortal', 'onPortalClosed', 'onLog'] as const;

/** The names of H5Box's methods a lite box refuses (EOPNOTSUPP). */
export const LITE_UNSUPPORTED: readonly string[] = [...UNSUPPORTED_ASYNC, ...UNSUPPORTED_SYNC];

/** What LiteBox.mount() takes: H5Box.mount()'s sources (of which a lite box mounts directories only). */
export type LiteMountSource = StorageSource;

/** The error of a method a lite box has not. */
function unsupported(name: string): H5BoxError {
  return new H5BoxError(`EOPNOTSUPP: box.${name}() is not available in a lite box, which has no kernel (docs/lite.md)`, E.OPNOTSUPP);
}

/** Boot options a lite box does not honor, among those given (BootOptions; docs/lite.md). */
export function ignoredOptions(options: BootOptions): string[] {
  const given = (['rootfs', 'rootfsSha256', 'snapshot', 'snapshotSha256', 'network', 'jsExecutables', 'arm64', 'memory', 'audit', 'trace', 'stats', 'webcodecs'] as const).filter(
    (name) => options[name] !== undefined && options[name] !== false,
  );
  const limits = (['memoryBytes', 'processes', 'tasks', 'fsFiles'] as const).filter((name) => options.limits?.[name] !== undefined).map((name) => `limits.${name}`);
  return [...given, ...limits];
}

/** Variables by name, as the full box's (api/hostcmd.ts): any name is the variable itself (no prototype). */
function envRecord(env: ExecOptions['env']): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  if (!Array.isArray(env)) return Object.assign(out, env);
  for (const entry of env) {
    const eq = entry.indexOf('=');
    if (eq > 0) out[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return out;
}

/** Where a session is between commands: its working directory and variables. */
interface ShellState {
  cwd: string;
  vars: Record<string, string>;
}

export interface LiteShellOptions {
  /** Default: the box's HOME. */
  cwd?: string;
  /** More environment variables, over the box's. */
  env?: Record<string, string>;
  /** Milliseconds a command may run unless run() says otherwise. Default 120000. */
  timeoutMs?: number;
  /** Bytes of stdout and of stderr kept per command (start and end). Default 1 MiB. */
  maxOutputBytes?: number;
}

export interface LiteShellRunOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** The output, once the command has ended (it is not streamed). */
  onOutput?: (data: Uint8Array, stream: 'stdout' | 'stderr') => void;
  signal?: AbortSignal;
  /** Not applied: a lite box has no limits but its shell's own (docs/lite.md). */
  limits?: CommandLimits;
  /** Mount points of mounts whose changes need a grant that this command gets (ShellRunOptions.writable). */
  writable?: string[];
}

/** A command's result, as the agent module's ShellSession gives it (src/agent/shell.ts ShellResult). */
export interface LiteShellResult {
  /** stdout, then stderr (the order between them is not kept). */
  output: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  truncated: boolean;
  restarted: null;
  durationMs: number;
  limitsHit: LimitHit[];
}

/**
 * A shell that lives across commands (as the agent module's ShellSession):
 * each command starts in the working directory, and with the variables, the
 * last one ended with. Functions and aliases do not carry over.
 */
export class LiteShell {
  private readonly box: LiteBox;
  private readonly options: LiteShellOptions;
  private state: ShellState;
  /** One command at a time, in order. */
  private queue: Promise<unknown> = Promise.resolve();
  closed = false;

  constructor(box: LiteBox, options: LiteShellOptions = {}) {
    this.box = box;
    this.options = options;
    this.state = this.fresh();
  }

  private fresh(): ShellState {
    const vars = { ...this.box.env, ...this.options.env };
    return { cwd: this.options.cwd ?? vars.HOME ?? '/', vars };
  }

  async cwd(): Promise<string> {
    return this.state.cwd;
  }

  run(command: string, options: LiteShellRunOptions = {}): Promise<LiteShellResult> {
    const next = this.queue.then(() => this.runNow(command, options));
    this.queue = next.catch(() => {});
    return next;
  }

  private async runNow(command: string, options: LiteShellRunOptions): Promise<LiteShellResult> {
    if (this.closed) throw new H5BoxError('the shell session is closed');
    const r = await this.box.execShell(command, this.state, {
      timeoutMs: options.timeoutMs ?? this.options.timeoutMs ?? 120_000,
      maxOutputBytes: options.maxOutputBytes ?? this.options.maxOutputBytes,
      signal: options.signal,
      writable: options.writable,
    });
    if (r.state) this.state = r.state;
    const { stdout, stderr } = r.result;
    if (stdout) options.onOutput?.(encoder.encode(stdout), 'stdout');
    if (stderr) options.onOutput?.(encoder.encode(stderr), 'stderr');
    const sep = stdout && stderr && !stdout.endsWith('\n') ? '\n' : '';
    return {
      output: stdout + sep + stderr,
      stdout,
      stderr,
      exitCode: r.result.exitCode,
      timedOut: r.result.timedOut,
      aborted: r.result.aborted,
      truncated: r.result.truncated,
      restarted: null,
      durationMs: r.result.durationMs,
      limitsHit: [],
    };
  }

  /** Starts over: the session's first directory and variables. */
  async restart(): Promise<void> {
    await this.queue;
    this.state = this.fresh();
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

/** H5Box's methods a lite box has under the same names, though only to refuse them (EOPNOTSUPP). */
type Refused = Pick<H5Box, (typeof UNSUPPORTED_ASYNC)[number] | (typeof UNSUPPORTED_SYNC)[number]>;

export interface LiteBox extends Refused {}

/**
 * A box without the kernel: a shell emulated in JavaScript over files in
 * memory (docs/lite.md). `mode` tells it from a full box (H5Box).
 */
const noSerial = (): Promise<never> => Promise.reject(new H5BoxError('ENODEV: box.serial: a lite box has no devices', E.NODEV));

export class LiteBox {
  readonly mode = 'lite' as const;
  /** Identifies this box, as H5Box.id. */
  readonly id: string = Math.random().toString(36).slice(2, 10);
  /** Why the box is a lite one: the message of the error a full box's boot() rejected with. */
  readonly reason: string;
  /** Options given to boot() that this box does not honor (docs/lite.md). */
  readonly ignoredOptions: string[];
  /** The shell's commands (its builtins aside), the embedder's own not among them. */
  readonly shellCommands: string[];
  /** As a box booted without `audit`: notes give 0, reading the record fails. */
  readonly audit: BoxAudit;
  /** A lite box has no display: every call fails with EOPNOTSUPP (display.ts). */
  readonly display = liteDisplay();
  // --- sound (begin) ---
  /** A lite box has no sound: its state is 'unavailable', resume() changes nothing. */
  readonly audio = boxAudio(null).audio;
  // --- sound (end) ---
  /** A lite box has no devices: `supported` is false, request() and ports() fail with ENODEV, nothing ever changes. */
  readonly serial: BoxSerial = { supported: false, request: noSerial, ports: noSerial, onChange: () => () => {} };
  /** A lite box has no portals. */
  readonly portalUrl: null = null;
  /** A lite box mounts no volume: none has changes not committed. */
  readonly volumesPending = false;
  /** Default environment of command lines; merged under the caller's variables. */
  env: Record<string, string> = { ...LITE_ENV };
  /** @internal */
  readonly hostCommands: HostCommandHost;
  private readonly link: LiteLink;
  private nextId = 1;
  /** Set when the box stopped on its own (its worker stopped answering, or its frame went away): every call fails with it. */
  private failure: H5BoxError | null = null;
  /**
   * The deadlines of the command lines in flight, by id, in performance.now() time: what the hang check waits
   * for, on a clock that does not jump when the wall clock is set.
   */
  private readonly deadlines = new Map<number, number>();
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  /** The hang check found every command line in flight overdue once: one more look, hungMs later, decides. */
  private suspect = false;
  private readonly hungMs: number;
  /** What ends each directory this page serves to the worker (mount()), until it is unmounted. */
  private readonly served = new Set<() => void>();
  /** Those directories' handles, which tell the worker which of them reach the same directory (shared/dir-overlap.ts). */
  private readonly servedDirs = new ServedDirs();

  /** `options.hungMs`: HUNG_MS, for tests only. */
  constructor(link: LiteLink, info: LiteInfo, ignored: string[] = [], options: { hungMs?: number } = {}) {
    this.link = link;
    this.hungMs = options.hungMs ?? HUNG_MS;
    this.reason = info.reason;
    this.shellCommands = info.commands;
    this.ignoredOptions = ignored;
    this.audit = new BoxAudit(link, false);
    this.hostCommands = new HostCommandHost(link, this);
    link.onEvent((event: ServiceEvent) => {
      if (event.type === 'hostcmd' || event.type === 'hostcmd-end') this.hostCommands.event(event);
    });
    link.onFailure((err) => {
      this.failure = err;
      this.deadlines.clear();
      this.watch();
      this.hostCommands.close();
      for (const end of this.served) end();
    });
  }

  private call<T>(method: string, ...args: unknown[]): Promise<T> {
    if (this.failure) return Promise.reject(this.failure);
    return this.link.call<T>(method, ...args);
  }

  // --- command lines ----------------------------------------------------------------------

  /**
   * Runs a command line to its end in the box's shell (box.exec of a full
   * box): a string through the shell, an argv without it. Output comes once
   * the command has ended (onStdout and onStderr are called then, with what
   * was kept); a command runs at most `timeoutMs` (default 10 minutes). Not
   * applied: `limits`, `killGraceMs`, `shell`.
   */
  exec(command: string | string[], options: ExecOptions & { encoding: 'buffer' }): Promise<ExecResult<Uint8Array>>;
  exec(command: string | string[], options?: ExecOptions): Promise<ExecResult<string>>;
  async exec(command: string | string[], options: ExecOptions = {}): Promise<ExecResult<string | Uint8Array>> {
    const { result } = await this.execute(command, { cwd: options.cwd ?? '/', vars: { ...this.env, ...envRecord(options.env) } }, options, false);
    const bytes = (data: string | Uint8Array): Uint8Array => (typeof data === 'string' ? encoder.encode(data) : data);
    if (result.stdout.length) options.onStdout?.(bytes(result.stdout));
    if (result.stderr.length) options.onStderr?.(bytes(result.stderr));
    return result;
  }

  /** @internal A shell session's command (LiteShell): from `state`, with the state it ends in. */
  execShell(command: string, state: ShellState, options: Pick<ExecOptions, 'timeoutMs' | 'maxOutputBytes' | 'signal' | 'writable'>): Promise<{ result: ExecResult<string>; state?: ShellState }> {
    return this.execute(command, state, options, true) as Promise<{ result: ExecResult<string>; state?: ShellState }>;
  }

  private async execute(command: string | string[], from: ShellState, options: ExecOptions, keepState: boolean): Promise<{ result: ExecResult<string | Uint8Array>; state?: ShellState }> {
    if (this.failure) throw this.failure;
    const id = this.nextId++;
    const binary = options.encoding === 'buffer';
    const empty = binary ? new Uint8Array(0) : '';
    if (options.signal?.aborted) {
      const result = { stdout: empty, stderr: empty, exitCode: null, signal: null, timedOut: false, aborted: true, truncated: false, pid: 0, durationMs: 0, limitsHit: [] };
      return { result };
    }
    let argv: { command: string; args?: string[] };
    if (typeof command === 'string') argv = { command };
    else if (command.length === 0) throw new H5BoxError('exec: empty command', E.INVAL);
    else argv = { command: command[0], args: command.slice(1) };
    const timeoutMs = Math.min(options.timeoutMs ?? LITE_TIMEOUT_MS, MAX_TIMEOUT_MS);
    const req: LiteExecRequest = {
      id,
      ...argv,
      cwd: from.cwd,
      env: from.vars,
      stdin: options.stdin,
      // From now: a command line that waits in the worker behind another still ends at its own deadline.
      deadline: Date.now() + timeoutMs, // wall clock: across threads (and processes, a frame's worker), as LiteExecRequest.deadline says
      timeoutMs,
      maxOutputBytes: options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT,
      binary,
      state: keepState,
      ...(options.writable ? { writable: options.writable } : {}),
    };
    const onAbort = (): void => void this.call('abort', id).catch(() => {});
    options.signal?.addEventListener('abort', onAbort, { once: true });
    this.deadlines.set(id, performance.now() + timeoutMs);
    this.watch();
    let answered = false;
    try {
      const r = await this.call<LiteExecReply>('exec', req);
      answered = true;
      const ended = r.timedOut || r.aborted;
      const result: ExecResult<string | Uint8Array> = {
        stdout: r.stdout,
        stderr: r.stderr,
        exitCode: r.exitCode,
        signal: ended ? 'SIGTERM' : null,
        timedOut: r.timedOut,
        aborted: r.aborted,
        truncated: r.truncated,
        pid: id,
        durationMs: r.durationMs,
        limitsHit: [],
      };
      return { result, state: r.cwd !== undefined ? { cwd: r.cwd, vars: r.vars ?? {} } : undefined };
    } catch (err) {
      // An error from the worker is an answer too (a refusal, a bad directory); a failed link is not.
      answered = !this.failure;
      throw err;
    } finally {
      this.deadlines.delete(id);
      // The worker answers: whatever the check suspected, it is not hung.
      if (answered) this.suspect = false;
      this.watch();
      options.signal?.removeEventListener('abort', onAbort);
    }
  }

  /**
   * (Re)arms the hang check. The shell stops itself at a command line's deadline, even in a loop, so a worker
   * that has answered none of those in flight by hungMs past the latest of their deadlines may be hung; one that
   * runs a command line legitimately (before its deadline) keeps the others waiting behind it, not failing.
   * Overdue once, it looks again hungMs later and takes the worker for hung only if nothing was answered in
   * between: after a sleep, this page's timers and the worker's come due together, in either order.
   */
  private watch(): void {
    if (this.watchdog) clearTimeout(this.watchdog);
    this.watchdog = null;
    if (this.deadlines.size === 0 || this.failure) {
      this.suspect = false;
      return;
    }
    const due = Math.max(...this.deadlines.values()) + this.hungMs - performance.now();
    if (due > 0) {
      this.suspect = false;
      this.watchdog = setTimeout(() => this.watch(), due);
    } else if (!this.suspect) {
      this.suspect = true;
      this.watchdog = setTimeout(() => this.watch(), this.hungMs);
    } else {
      this.fail(`no command line in flight was answered within ${(2 * this.hungMs) / 1000} s of its deadline`);
    }
  }

  /** The worker stopped answering: it is ended, and this box with it (every call fails with EIO; onFailure). */
  private fail(why: string): void {
    this.link.stop(new H5BoxError(`the lite box stopped responding and was shut down (${why}); boot a new one`, E.IO));
  }

  // --- files ------------------------------------------------------------------------------

  /** Writes a whole file, creating parent directories as needed. */
  writeFile(path: string, data: string | Uint8Array, options: { mode?: number } = {}): Promise<void> {
    return this.call('writeFile', path, typeof data === 'string' ? encoder.encode(data) : data, options.mode ?? 0o644);
  }

  readFile(path: string): Promise<Uint8Array>;
  readFile(path: string, encoding: 'utf-8'): Promise<string>;
  async readFile(path: string, encoding?: 'utf-8'): Promise<Uint8Array | string> {
    const bytes = await this.call<Uint8Array>('readFile', path);
    return encoding ? new TextDecoder().decode(bytes) : bytes;
  }

  readDirectory(path: string): Promise<FileEntry[]> {
    return this.call('readdir', path);
  }

  stat(path: string): Promise<FileStat> {
    return this.call('stat', path);
  }

  exists(path: string): Promise<boolean> {
    return this.call('exists', path);
  }

  createDirectory(path: string, options: { recursive?: boolean; mode?: number } = {}): Promise<void> {
    return this.call('mkdir', path, options.recursive ?? false, options.mode ?? 0o755);
  }

  remove(path: string, options: { recursive?: boolean } = {}): Promise<void> {
    return this.call('remove', path, options.recursive ?? false);
  }

  rename(from: string, to: string): Promise<void> {
    return this.call('rename', from, to);
  }

  symlink(target: string, path: string): Promise<void> {
    return this.call('symlink', target, path);
  }

  chmod(path: string, mode: number): Promise<void> {
    return this.call('chmod', path, mode);
  }

  // --- mounts (dirfs.ts, docs/lite.md) -----------------------------------------------------

  /**
   * As H5Box.mount(), for a directory only: its handle stays in this page, which does the box's file
   * operations on it over a port (a FileSystemDirectoryHandle, or the embedder's own DirHandleLike, in
   * the page and in a frame alike). Mounted at `path` (made if missing; not "/", nor inside another
   * mount or over one), it hides what the box's memory has there until it is unmounted. Resolves with
   * what its top holds; the rest is read as the box uses it.
   */
  async mount(path: string, source: LiteMountSource, options: { readOnly?: boolean; git?: boolean; writable?: 'always' | 'granted' } = {}): Promise<MountInfo> {
    const why =
      source?.type === 'volume'
        ? 'a lite box cannot read a volume: only the kernel lays its layers; keep what both kinds of box use in a mounted directory'
        : source?.type !== 'directory'
          ? `a lite box mounts directories only ({ type: 'directory', handle }), not ${JSON.stringify(source?.type)}`
          : source.local?.length || source.localVolume !== undefined
            ? 'a lite box keeps no subdirectories of a mount in its memory (local), nor in a volume (localVolume)'
            : options.git === true
              ? 'a lite box has no git to read an index with (git)'
              : null;
    if (why) throw new H5BoxError(`EOPNOTSUPP: ${why} (docs/lite.md)`, E.OPNOTSUPP);
    const handle = (source as { handle: DirHandleLike }).handle;
    const readOnly = options.readOnly ?? false;
    // writable: 'granted' goes as an object, which a worker older than this script (a frame's) takes for readOnly.
    const how = options.writable === undefined || options.writable === 'always' ? readOnly : { readOnly, writable: options.writable };
    // With which of the directories it serves this one reaches too (shared/dir-overlap.ts).
    const info = await this.servedDirs.add(handle, async (key, overlaps) => {
      const access = await handleAccess(handle, readOnly).catch((err) => Promise.reject(new H5BoxError(err.message, err.errno)));
      const channel = new MessageChannel();
      const end = (): void => {
        this.served.delete(end);
        this.servedDirs.forget(key);
        access.close();
        channel.port1.close();
      };
      this.served.add(end);
      // The worker ends it as it unmounts.
      serveAccess({ ...access, close: end }, channel.port1);
      return this.call<MountInfo>('mount', path, { type: 'directory', port: channel.port2, name: access.name, key, overlaps }, how).catch((err) => {
        end();
        throw err;
      });
    });
    if (typeof how === 'boolean' || info.writable !== undefined) return info;
    // Such a worker mounted it read-only and says nothing of grants: undone and refused, never left looking granted.
    await this.call('unmount', path).catch(() => {});
    throw new H5BoxError(`EOPNOTSUPP: the lite box's worker is older than lite.js and has no writable: 'granted' mounts (unmounted ${path})`, E.OPNOTSUPP);
  }

  /** Unmounts what mount() mounted at `path`; EBUSY while a command line started in it runs, or a file operation on it is under way. */
  unmount(path: string): Promise<void> {
    return this.call('unmount', path);
  }

  /**
   * As H5Box.invalidate: the box forgets what it knows of `path` on a mount (and, `recursive`, below it);
   * every look that starts once this resolves asks the page's handle again. Off the mounts, nothing to forget.
   */
  invalidate(path: string, options: { recursive?: boolean } = {}): Promise<void> {
    return this.call('invalidate', path, options.recursive === true);
  }

  // --- host commands (api/hostcmd.ts, docs/host-commands.md) --------------------------------

  /** As H5Box.registerCommand: the shell runs `name` by calling `command` here. */
  async registerCommand(name: string, command: HostCommandHandler | HostCommand): Promise<void> {
    await this.hostCommands.register(name, command);
  }

  unregisterCommand(name: string): Promise<boolean> {
    return this.hostCommands.unregister(name);
  }

  commands(): HostCommandInfo[] {
    return this.hostCommands.list();
  }

  // --- the rest ---------------------------------------------------------------------------

  /** A shell that lives across commands (what an agent's bash tool runs in: src/agent). */
  openShell(options: LiteShellOptions = {}): LiteShell {
    return new LiteShell(this, options);
  }

  /** As H5Box.persistStorage(): this page's storage, or its frame's (the box's files are in memory, its mounts the page's). */
  persistStorage(): Promise<boolean> {
    return this.link.persist ? this.link.persist() : persistHere();
  }

  /** As H5Box.onFailure: called once if the box stops on its own (its worker stopped answering, its frame went away). */
  onFailure(listener: (err: H5BoxError) => void): () => void {
    return this.link.onFailure(listener);
  }

  /** Ends every command line and the worker. */
  shutdown(): Promise<void> {
    this.hostCommands.close();
    for (const end of this.served) end();
    return this.link.close();
  }
}

for (const name of UNSUPPORTED_ASYNC) {
  Object.defineProperty(LiteBox.prototype, name, {
    value() {
      return Promise.reject(unsupported(name));
    },
  });
}
for (const name of UNSUPPORTED_SYNC) {
  Object.defineProperty(LiteBox.prototype, name, {
    value() {
      throw unsupported(name);
    },
  });
}

/**
 * A lite box over `link` once its worker is ready: with the host commands
 * of `options` registered, and a word in the console on the options it does
 * not honor. boot() calls this.
 */
export async function startLite(link: WorkerLink, options: BootOptions): Promise<LiteBox> {
  if (!link.lite) throw new H5BoxError('not a lite box');
  const ignored = ignoredOptions(options);
  if (ignored.length) console.warn(`[h5box] a lite box does not honor these boot options: ${ignored.join(', ')} (docs/lite.md)`);
  const box = new LiteBox(link, link.lite, ignored);
  box.env.HOSTNAME = options.hostname ?? 'h5box';
  try {
    if (options.maxCommandCalls !== undefined) await link.call('hostCommandMaxCalls', options.maxCommandCalls);
    await box.hostCommands.boot(options.commands);
  } catch (err) {
    void box.shutdown();
    throw err;
  }
  return box;
}
