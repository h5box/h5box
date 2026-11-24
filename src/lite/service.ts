// The worker of a lite box (docs/lite.md): a bash emulator in JavaScript
// (just-bash) over a file system in memory, behind the same transport as a
// kernel worker (api/link.ts). It runs nothing but just-bash's own commands
// and the embedder's host commands; anything else a page asks of it fails
// with EOPNOTSUPP. The interpreter does not yield between commands, which is
// why it lives in a worker of its own: a busy loop stops at the shell's limits
// (commands, loop iterations) or at the command's deadline, never blocking
// the page.

import { Bash, defineCommand, getCommandNames, InMemoryFs, type CommandName, type CustomCommand, type FsStat, type ResolvedCommandContext } from 'just-bash/browser';
import { H5BoxError, serializeError, type CallMessage, type FromKernelWorker, type PingMessage } from '../api/link.ts';
import { OutputBuffer } from '../api/output.ts';
import type { HostCommandEvent } from '../kernel/hostcmd.ts';
import { E } from '../shared/errno.ts';
import { DEFAULT_MAX_COMMAND_CALLS, HOST_COMMAND_NAME } from '../shared/hostcmd.ts';
import { DirMounts, latin1Bytes, latin1String, within, type DirSpec } from './dirfs.ts';
import { LinkFs } from './linkfs.ts';
import { liteNotes } from './notes.ts';
import './shell-hooks.ts';
import type { FileEntry, FileStat, LiteBootMessage, LiteExecReply, LiteExecRequest, LiteInfo, MountInfo } from './protocol.ts';

/** Bytes of output one command line may produce (stdout and stderr together), and one host command call. */
export const LITE_MAX_OUTPUT = 16 << 20;
/** Bytes of files a lite box keeps unless BootOptions.limits.fsBytes says otherwise. */
export const LITE_FS_BYTES = 256 << 20;
/** Where the notes for a model are (as in every box's image: src/agent/toolkit.ts AGENT_NOTES). */
const NOTES = '/etc/h5box/agent.md';

/**
 * just-bash's commands that cannot work here: compression needs node:zlib
 * (bundled as a stub, src/lite/zlib.ts), html-to-markdown a DOM.
 */
const UNAVAILABLE = new Set(['gzip', 'gunzip', 'zcat', 'html-to-markdown']);

/** Variables the shell sets itself, which a session does not carry to its next command. */
const SHELL_OWN = new Set(['?', 'IFS', 'OPTIND', 'SHELLOPTS', 'BASHOPTS', 'OSTYPE', 'MACHTYPE', 'HOSTTYPE', 'PWD', 'PPID', 'UID', 'EUID']);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

/** just-bash's file system errors say their errno first ("ENOENT: no such file ..."): as an H5BoxError. */
function fsError(err: unknown): H5BoxError {
  const message = String((err as Error)?.message ?? err);
  const name = /^E([A-Z]+)\b/.exec(message)?.[1];
  const errno = name ? (E as Record<string, number>)[name] : undefined;
  return new H5BoxError(message, errno ?? E.IO);
}

async function fsCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw fsError(err);
  }
}

function entryType(st: Pick<FsStat, 'isFile' | 'isDirectory' | 'isSymbolicLink'>): FileEntry['type'] {
  return st.isSymbolicLink ? 'symlink' : st.isDirectory ? 'directory' : st.isFile ? 'file' : 'other';
}

/** The parent directory of an absolute path. */
function parentOf(path: string): string {
  return path.slice(0, path.replace(/\/+$/, '').lastIndexOf('/')) || '/';
}

/** A command line that runs `name` itself (an argv command's first word, quoted for the shell). */
function quoted(name: string): string {
  return `'${name.replace(/'/g, `'\\''`)}'`;
}

/** A command line that is running: what ends it, and where it started (a mount there is in use). */
interface Run {
  readonly abort: AbortController;
  readonly cwd: string;
  timedOut: boolean;
  aborted: boolean;
}

/** What a host command gives just-bash: its stdout as bytes (one char a byte). */
type HostResult = { stdout: string; stderr: string; exitCode: number; stdoutKind?: 'bytes' };

/** A host command call: its stdin, given whole, and the output its handler wrote. */
interface HostCall {
  name: string;
  stdin: Uint8Array;
  at: number;
  out: Uint8Array[];
  err: Uint8Array[];
  size: number;
  exit(code: number): void;
}

export class LiteService {
  readonly info: LiteInfo;
  /** Memory, with the page's directories mounted into it (dirfs.ts), its links followed into either (linkfs.ts). */
  private readonly fs: LinkFs;
  private readonly mounts: DirMounts;
  private readonly commands: CommandName[];
  private readonly hostname: string;
  private readonly emit: (event: HostCommandEvent) => void;
  private readonly runs = new Map<number, Run>();
  /** Host commands: names and descriptions (the page holds the handlers: api/hostcmd.ts). */
  private readonly registered = new Map<string, string | undefined>();
  private readonly calls = new Map<number, HostCall>();
  private nextCall = 1;
  private maxCalls = DEFAULT_MAX_COMMAND_CALLS;
  private closed = false;

  constructor(boot: LiteBootMessage, emit: (event: HostCommandEvent) => void) {
    this.emit = emit;
    this.hostname = boot.hostname ?? 'h5box';
    this.commands = (getCommandNames() as CommandName[]).filter((c) => !UNAVAILABLE.has(c)).sort();
    const memory = new InMemoryFs(undefined, { maxTotalBytes: boot.fsBytes ?? LITE_FS_BYTES });
    for (const dir of ['/root', '/home', '/tmp', '/etc/h5box']) memory.mkdirSync(dir, { recursive: true });
    // hostname and whoami are just-bash's names too: this box answers them itself (ownCommands).
    const commands = [...new Set([...this.commands, 'hostname', 'whoami'])].sort();
    memory.writeFileSync(NOTES, liteNotes(commands));
    this.fs = new LinkFs({ base: memory });
    this.mounts = new DirMounts(this.fs);
    this.info = { reason: boot.reason, commands };
  }

  // --- command lines ----------------------------------------------------------------

  /** Runs a command line to its end (or its deadline, or an abort). */
  async exec(req: LiteExecRequest): Promise<LiteExecReply> {
    if (this.closed) throw new H5BoxError('the box was shut down', E.CANCELED);
    const st = await this.fs.stat(req.cwd).catch(() => null);
    if (!st?.isDirectory) throw new H5BoxError(`${req.cwd}: no such directory`, E.NOENT);
    const started = performance.now();
    // What is left of its time: it may have waited here behind a command line that ran on. Never more than it
    // was given, though the wall clock be set back meanwhile.
    const timeoutMs = Math.min(req.deadline - Date.now(), req.timeoutMs); // wall clock: the page's deadline (LiteExecRequest.deadline)
    if (timeoutMs <= 0) {
      const none = req.binary ? new Uint8Array(0) : '';
      const reply: LiteExecReply = { stdout: none, stderr: none, exitCode: null, timedOut: true, aborted: false, truncated: false, durationMs: 0 };
      return req.state ? { ...reply, cwd: req.cwd, vars: req.env } : reply;
    }
    // Its end on a clock the wall clock's jumps do not move.
    const end = started + timeoutMs;
    const run: Run = { abort: new AbortController(), cwd: req.cwd, timedOut: false, aborted: false };
    this.runs.set(req.id, run);
    // The shell's own deadline stops it even in a loop that never yields; this ends it while it waits (sleep, a host command).
    const timer = setTimeout(() => {
      run.timedOut = true;
      run.abort.abort();
    }, timeoutMs);
    try {
      // The mounts whose changes need a grant this command line has not got: read-only to it alone.
      const front = await this.mounts.withoutGrants(req.writable);
      const bash = new Bash({
        // In front of the links too: a link into such a mount ends in what this command line sees of it.
        fs: front.length ? new LinkFs({ base: this.fs, mounts: front }, (path) => this.fs.isMountPoint(path)) : this.fs,
        cwd: req.cwd,
        env: req.env,
        commands: this.commands,
        customCommands: this.ownCommands(req.id, run),
        executionLimits: { maxExecutionTimeMs: timeoutMs, maxOutputSize: LITE_MAX_OUTPUT },
        processInfo: { pid: req.id, ppid: 1, uid: 0, gid: 0 },
      });
      // Text: just-bash keeps text in strings, and bytes that are not UTF-8 would not come out as they went in anyway.
      const stdin = req.stdin instanceof Uint8Array ? decoder.decode(req.stdin) : req.stdin;
      const command = req.args ? quoted(req.command) : req.command;
      // A failure the shell does not turn into a status (the file system filling up as a redirection writes) ends the
      // command line. Where the shell was then is lost: a session goes on from where it was before this command line.
      const r = await bash.exec(command, { signal: run.abort.signal, args: req.args, stdin, rawScript: true }).catch((err: unknown) => ({
        stdout: '',
        stdoutKind: undefined,
        stdoutEncoding: undefined,
        stderr: `bash: ${fsError(err).message}\n`,
        exitCode: 1,
        env: { ...req.env, PWD: req.cwd },
      }));
      // just-bash's own deadline may stop it a moment before this worker's timer (exit 124 and its words on it).
      if (!run.aborted && !run.timedOut && (performance.now() >= end || (r.exitCode === 124 && /execution deadline/.test(r.stderr)))) run.timedOut = true;
      const ended = run.timedOut || run.aborted;
      const out = new OutputBuffer(req.maxOutputBytes);
      const err = new OutputBuffer(req.maxOutputBytes);
      out.push(r.stdoutKind === 'bytes' || r.stdoutEncoding === 'binary' ? latin1Bytes(r.stdout) : encoder.encode(r.stdout));
      // The shell's own words on the deadline or the abort: the result says it.
      err.push(encoder.encode(ended ? r.stderr.replace(/^bash: .*(?:deadline|aborted).*\n?$/m, '') : r.stderr));
      const reply: LiteExecReply = {
        stdout: req.binary ? out.bytes() : out.text(),
        stderr: req.binary ? err.bytes() : err.text(),
        exitCode: ended ? null : r.exitCode,
        timedOut: run.timedOut,
        aborted: run.aborted && !run.timedOut,
        truncated: out.truncated || err.truncated,
        durationMs: Math.round(performance.now() - started),
      };
      if (req.state) {
        reply.cwd = r.env.PWD || req.cwd;
        reply.vars = Object.fromEntries(Object.entries(r.env).filter(([name]) => !SHELL_OWN.has(name) && !name.startsWith('BASH')));
      }
      return reply;
    } finally {
      clearTimeout(timer);
      this.runs.delete(req.id);
    }
  }

  /** Ends command line `id` (box.exec's signal): at the shell's next pause, or at its limits. */
  abort(id: number): void {
    const run = this.runs.get(id);
    if (!run || run.abort.signal.aborted) return;
    run.aborted = true;
    run.abort.abort();
  }

  /** The commands this box adds to just-bash's: hostname and whoami as a box has them, and the host commands. */
  private ownCommands(pid: number, run: Run): CustomCommand[] {
    const own: CustomCommand[] = [
      defineCommand('hostname', async () => ({ stdout: `${this.hostname}\n`, stderr: '', exitCode: 0 })),
      defineCommand('whoami', async () => ({ stdout: 'root\n', stderr: '', exitCode: 0 })),
    ];
    for (const name of this.registered.keys()) own.push(defineCommand(name, (args, ctx) => this.hostCall(name, args, ctx, pid, run)));
    return own;
  }

  // --- host commands (served as the kernel serves them: api/hostcmd.ts calls these) ---------------

  private hostCall(name: string, args: string[], ctx: ResolvedCommandContext, pid: number, run: Run): Promise<HostResult> {
    if (!this.registered.has(name)) return Promise.resolve<HostResult>({ stdout: '', stderr: `${name}: not a command of this box's host application (any more)\n`, exitCode: 127 });
    if (this.calls.size >= this.maxCalls) {
      return Promise.resolve<HostResult>({ stdout: '', stderr: `${name}: too many calls to the host application are in progress; try again later\n`, exitCode: 126 });
    }
    return new Promise<HostResult>((resolve) => {
      const id = this.nextCall++;
      const signals = [run.abort.signal, ctx.signal].filter((s): s is AbortSignal => !!s);
      const ended = (): void => {
        if (!this.calls.delete(id)) return;
        // Nothing but the page, a shutdown or the deadline (this worker's timer or just-bash's own, a moment apart) ends one early.
        const how = this.closed ? 'the box was shut down' : run.aborted ? 'its command was aborted' : 'its command timed out';
        this.emit({ type: 'hostcmd-end', id, reason: `${name} ended before its handler did: ${how}` });
        resolve({ stdout: '', stderr: '', exitCode: 130 });
      };
      const call: HostCall = {
        name,
        stdin: latin1Bytes(ctx.stdin as unknown as string), // a ByteString: one char a byte
        at: 0,
        out: [],
        err: [],
        size: 0,
        exit: (code) => {
          for (const s of signals) s.removeEventListener('abort', ended);
          resolve({ stdout: latin1String(concat(call.out)), stdoutKind: 'bytes', stderr: decoder.decode(concat(call.err)), exitCode: code });
        },
      };
      this.calls.set(id, call);
      for (const s of signals) s.addEventListener('abort', ended, { once: true });
      const env = ctx.exportedEnv ?? Object.fromEntries(ctx.env);
      this.emit({
        type: 'hostcmd',
        id,
        name,
        argv: [name, ...args],
        env: Object.entries(env).map(([k, v]) => `${k}=${v}`),
        cwd: ctx.cwd,
        pid,
        cmd: pid,
        tty: { stdin: false, stdout: false, stderr: false },
      });
      if (signals.some((s) => s.aborted)) ended();
    });
  }

  private call(id: number): HostCall {
    const call = this.calls.get(id);
    if (!call) throw new H5BoxError('the call has ended', E.CANCELED);
    return call;
  }

  hostCommandRegister(name: string, description: string | undefined): boolean {
    if (!HOST_COMMAND_NAME.test(name)) throw new H5BoxError(`not a valid command name: ${JSON.stringify(name)}`, E.INVAL);
    this.registered.set(name, description);
    return true;
  }

  hostCommandUnregister(name: string): boolean {
    return this.registered.delete(name);
  }

  hostCommandList(): { name: string; description?: string }[] {
    return [...this.registered].map(([name, description]) => (description ? { name, description } : { name }));
  }

  hostCommandMaxCalls(n: number): void {
    if (!Number.isInteger(n) || n < 1) throw new H5BoxError(`not a number of calls: ${n}`, E.INVAL);
    this.maxCalls = n;
  }

  /** The next piece of the call's stdin, at most `max` bytes; none at its end. */
  hostCommandRead(id: number, max: number): Uint8Array {
    const call = this.call(id);
    const piece = call.stdin.slice(call.at, call.at + max);
    call.at += piece.byteLength;
    return piece;
  }

  hostCommandWrite(id: number, fd: 1 | 2, data: Uint8Array): void {
    const call = this.call(id);
    call.size += data.byteLength;
    if (call.size > LITE_MAX_OUTPUT) {
      throw new H5BoxError(`${call.name}: a host command of a lite box writes at most ${LITE_MAX_OUTPUT >> 20} MiB`, E.FBIG);
    }
    (fd === 2 ? call.err : call.out).push(data);
  }

  hostCommandExit(id: number, code: number): void {
    const call = this.call(id);
    this.calls.delete(id);
    call.exit(code);
  }

  // --- files ------------------------------------------------------------------------

  readFile(path: string): Promise<Uint8Array> {
    return fsCall(() => this.fs.readFileBuffer(path));
  }

  /** Writes a whole file, creating parent directories as needed. */
  writeFile(path: string, data: Uint8Array, mode = 0o644): Promise<void> {
    return fsCall(async () => {
      await this.fs.mkdir(parentOf(path), { recursive: true });
      await this.fs.writeFile(path, data);
      await this.fs.chmod(path, mode);
    });
  }

  readdir(path: string): Promise<FileEntry[]> {
    return fsCall(async () => {
      const names = await this.fs.readdir(path);
      return Promise.all(names.map(async (name) => ({ name, type: entryType(await this.fs.lstat(`${path.replace(/\/$/, '')}/${name}`)) })));
    });
  }

  stat(path: string): Promise<FileStat> {
    return fsCall(async () => {
      const st = await this.fs.stat(path);
      return { type: entryType(st), size: st.size, mode: st.mode & 0o7777, mtimeMs: st.mtime.getTime() };
    });
  }

  exists(path: string): Promise<boolean> {
    return this.fs.exists(path);
  }

  mkdir(path: string, recursive: boolean, mode = 0o755): Promise<void> {
    return fsCall(async () => {
      await this.fs.mkdir(path, { recursive });
      await this.fs.chmod(path, mode);
    });
  }

  remove(path: string, recursive: boolean): Promise<void> {
    return fsCall(() => this.fs.rm(path, { recursive }));
  }

  rename(from: string, to: string): Promise<void> {
    return fsCall(() => this.fs.mv(from, to));
  }

  symlink(target: string, path: string): Promise<void> {
    return fsCall(() => this.fs.symlink(target, path));
  }

  chmod(path: string, mode: number): Promise<void> {
    return fsCall(() => this.fs.chmod(path, mode));
  }

  // --- mounts (dirfs.ts) --------------------------------------------------------------

  /** box.mount() of a directory, which the page serves on `spec.port`: read-only, or `writable: 'granted'` (an object). */
  mount(path: string, spec: DirSpec, options: boolean | { readOnly?: boolean; writable?: 'always' | 'granted' } = false): Promise<MountInfo> {
    const { readOnly = false, writable = 'always' } = typeof options === 'object' && options !== null ? options : { readOnly: options === true };
    return fsCall(() => this.mounts.mount(path, spec, readOnly, writable));
  }

  /** EBUSY while a file operation on it is under way, or a command line started in it runs. */
  unmount(path: string): Promise<void> {
    return fsCall(() => this.mounts.unmount(path, (at) => [...this.runs.values()].some((r) => within(r.cwd, at))));
  }

  /** box.invalidate(): what the box knows of `path` on a mount is asked again at the next look. */
  invalidate(path: string, recursive = false): void {
    this.mounts.invalidate(String(path), recursive === true);
  }

  /** Ends every command line; the page ends the worker a moment later. */
  shutdown(): void {
    this.mounts.close();
    this.closed = true;
    for (const run of this.runs.values()) {
      run.aborted = true;
      run.abort.abort();
    }
  }
}

/** Where results and events go: the worker's own scope, or the embedder's port (a box in a frame). */
interface Peer {
  postMessage(message: FromKernelWorker): void;
}

interface Endpoint extends Peer {
  onmessage: ((ev: MessageEvent) => void) | null;
}

/**
 * Serves a lite box on `scope` (a worker's global, or a port in tests), as
 * the kernel's worker serves a kernel (kernel/worker.web.ts): it waits for
 * a LiteBootMessage, then answers calls; a method it does not have fails
 * with EOPNOTSUPP.
 */
export function serveLite(scope: Endpoint, prepare?: () => void): void {
  let service: LiteService | null = null;
  const serve = (peer: Peer, { id, method, args }: CallMessage): void => {
    const target = service as unknown as Record<string, (...a: unknown[]) => unknown> | null;
    Promise.resolve()
      .then(() => {
        if (!target) throw new H5BoxError('the lite box has not started', E.IO);
        if (typeof target[method] !== 'function' || method === 'constructor') {
          throw new H5BoxError(`EOPNOTSUPP: ${method} is not available in a lite box`, E.OPNOTSUPP);
        }
        return target[method](...args);
      })
      .then(
        (result) => peer.postMessage({ type: 'result', id, result }),
        (err) => peer.postMessage({ type: 'result', id, error: serializeError(err) }),
      );
  };
  /** Calls, and pings: a sign of life answered at once, whatever the shell's command lines wait for (api/frame.ts watchFrame). */
  const take = (peer: Peer, msg: CallMessage | PingMessage | null): void => {
    if (msg?.type === 'call') serve(peer, msg);
    else if (msg?.type === 'ping') peer.postMessage({ type: 'pong' });
  };
  const boot = (msg: LiteBootMessage): void => {
    const port = msg.port;
    if (port) port.onmessage = (ev: MessageEvent) => take(port, ev.data);
    const events: Peer = port ?? scope;
    const tell = (m: FromKernelWorker): void => {
      scope.postMessage(m);
      port?.postMessage(m);
    };
    try {
      prepare?.();
      service = new LiteService(msg, (event) => events.postMessage({ type: 'event', event }));
      tell({ type: 'ready', lite: service.info });
    } catch (err) {
      tell({ type: 'boot-error', error: serializeError(err) });
    }
  };
  scope.onmessage = (ev: MessageEvent) => {
    const msg = ev.data as LiteBootMessage | CallMessage | PingMessage | null;
    if (msg?.type === 'lite-boot') boot(msg);
    else take(scope, msg);
  };
}
