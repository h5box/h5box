// Child processes and signals (process_wrap.cc, spawn_sync.cc,
// signal_wrap.cc). A JavaScript process cannot fork: children start with the
// kernel's spawn call, which takes the child's descriptor table directly.
// Exits are noticed through SIGCHLD (in a worker thread, which gets no signals,
// by looking every round of its loop) and reaped with wait4(WNOHANG).

import * as A from '../../shared/abi.ts';
import { utf8Decode } from '../../shared/codec.ts';
import { SCRIPT_PREFIX } from '../../shared/jsexe.ts';
import { K } from '../../shared/kcalls.ts';
import type { AnyObject, Binding, Runtime } from '../runtime.ts';
import { bytes } from './buffer.ts';
import { concat } from './core.ts';
import { HandleWrap, type StreamContext, type StreamWrap } from './stream.ts';
import { PROVIDER } from './core.ts';

interface StdioOption {
  type: 'pipe' | 'overlapped' | 'ignore' | 'inherit' | 'fd' | 'wrap';
  fd?: number;
  handle?: StreamWrap;
  readable?: boolean;
  writable?: boolean;
  input?: Uint8Array;
}

const kProcessFlagDetached = 1;
const WNOHANG = 1;

/** Decodes a wait status into Node's (exitCode, signalCode). */
function exitOf(status: number): [number, string | null] {
  const sig = status & 0x7f;
  if (sig === 0) return [(status >> 8) & 0xff, null];
  return [null as unknown as number, signalName(sig)];
}

function signalName(sig: number): string {
  for (const [name, n] of Object.entries(A.SIG)) if (n === sig) return `SIG${name}`;
  return `SIG${sig}`;
}

/** Child processes being watched for exit: pid -> callback. */
class Children {
  private readonly rt: Runtime;
  private readonly waiting = new Map<number, (status: number) => void>();
  private readonly onChld = (): void => this.reap();

  constructor(rt: Runtime) {
    this.rt = rt;
  }

  watch(pid: number, cb: (status: number) => void): void {
    if (this.waiting.size === 0) {
      if (this.rt.thread) this.rt.loop.childPoll = this.onChld;
      else this.rt.loop.watchSignal(A.SIG.CHLD, this.onChld);
    }
    this.waiting.set(pid, cb);
    // The child may be gone already.
    this.rt.loop.defer(() => this.reap());
  }

  private reap(): void {
    for (const [pid, cb] of [...this.waiting]) {
      const r = this.rt.sys.call(K.wait4, pid, WNOHANG);
      if (typeof r === 'number' && r !== -10 /* ECHILD */) continue;
      const res = r as { pid: number; status: number } | number;
      if (typeof res === 'object' && res.pid === 0) continue;
      this.waiting.delete(pid);
      cb(typeof res === 'object' ? res.status : 0);
    }
    if (this.waiting.size > 0) return;
    if (this.rt.thread) this.rt.loop.childPoll = null;
    else this.rt.loop.unwatchSignal(A.SIG.CHLD, this.onChld);
  }
}

/**
 * The child's descriptor table for `stdio`, opening what it needs (pipes are
 * socket pairs, as libuv makes them). Returns the parent's ends to keep.
 */
function stdioFds(rt: Runtime, stdio: StdioOption[], sync: boolean): { fds: number[]; parent: (number | null)[]; close: number[] } | number {
  const { sys } = rt;
  const fds: number[] = [];
  const parent: (number | null)[] = [];
  const close: number[] = [];
  for (let i = 0; i < stdio.length; i++) {
    const s = stdio[i];
    parent.push(null);
    switch (s.type) {
      case 'pipe':
      case 'overlapped': {
        const pair = sys.call(K.socketpair, A.AF_UNIX, A.SOCK_STREAM | A.SOCK_CLOEXEC, 0);
        if (typeof pair === 'number') return pair;
        const [mine, theirs] = pair as number[];
        if (!sync) sys.call(K.ioctl, mine, A.FIONBIO, 1);
        fds.push(theirs);
        close.push(theirs);
        parent[i] = mine;
        break;
      }
      case 'ignore': {
        const fd = sys.n(K.openat, A.AT_FDCWD, '/dev/null', (i === 0 ? A.O_RDONLY : A.O_WRONLY) | A.O_CLOEXEC, 0);
        if (fd < 0) return fd;
        fds.push(fd);
        close.push(fd);
        break;
      }
      case 'inherit':
      case 'fd': {
        const fd = s.fd ?? i;
        if (s.type === 'fd' && fd > 2) sys.call(K.ioctl, fd, A.FIONBIO, 0);
        fds.push(fd);
        break;
      }
      case 'wrap': {
        const fd = s.handle ? s.handle.fd : -1;
        if (fd >= 0) sys.call(K.ioctl, fd, A.FIONBIO, 0);
        fds.push(fd);
        break;
      }
      default:
        fds.push(-1);
    }
  }
  return { fds, parent, close };
}

interface SpawnArgs {
  file: string;
  args: string[];
  cwd: string | undefined;
  /** undefined: this process's environment. */
  envPairs: string[] | undefined;
  fds: number[];
  detached: boolean;
  uid: number | undefined;
  gid: number | undefined;
}

/** A command name without a slash, looked up in PATH (from the child's environment) as execvp does. */
function findInPath(rt: Runtime, file: string, envPairs: string[]): string {
  if (file.includes('/')) return file;
  const path = envPairs.find((e) => e.startsWith('PATH='))?.slice(5) ?? '/usr/local/bin:/usr/bin:/bin';
  for (const dir of path.split(':')) {
    const candidate = `${dir || '.'}/${file}`;
    if (rt.sys.n(K.faccessat, A.AT_FDCWD, candidate, A.X_OK, 0) === 0) return candidate;
  }
  return file;
}

function environment(rt: Runtime): string[] {
  return Object.entries(rt.process.env as Record<string, string>).map(([k, v]) => `${k}=${v}`);
}

const ENOEXEC = -8;

/** Whether `path` (resolved against `cwd` when relative) looks like a text script rather than a native binary. */
function isTextScript(rt: Runtime, path: string, cwd: string | undefined): boolean {
  const file = !path.startsWith('/') && cwd ? `${cwd}/${path}` : path;
  const fd = rt.sys.n(K.openat, A.AT_FDCWD, file, A.O_RDONLY | A.O_CLOEXEC, 0);
  if (fd < 0) return false;
  const head = rt.sys.call(K.read, fd, 256);
  rt.sys.call(K.close, fd);
  if (!(head instanceof Uint8Array)) return false;
  // A JavaScript executable the kernel would not run (another version): no shell script either.
  if (utf8Decode(head.subarray(0, SCRIPT_PREFIX.length)) === SCRIPT_PREFIX) return false;
  for (let i = 0; i < head.length; i++) {
    const b = head[i];
    if (b === 0x7f || (b < 32 && b !== 9 && b !== 10 && b !== 12 && b !== 13)) return false;
  }
  return true;
}

function spawn(rt: Runtime, a: SpawnArgs): number {
  const envPairs = (a.envPairs ?? environment(rt)).map(String);
  const path = findInPath(rt, String(a.file), envPairs);
  const argv = a.args.map(String);
  const req = {
    path,
    argv,
    env: envPairs,
    // Empty: the caller's, as in node's process_wrap.cc.
    cwd: a.cwd || null,
    fds: a.fds,
    pgid: -1,
    setsid: a.detached,
    uid: a.uid ?? -1,
    gid: a.gid ?? -1,
  };
  const r = rt.sys.n(K.spawn, req);
  // As glibc execvp(3) (which libuv uses on Linux): retry a shebang-less text script with /bin/sh,
  // while leaving native machine-code binaries as ENOEXEC.
  if (r === ENOEXEC && isTextScript(rt, path, a.cwd)) {
    return rt.sys.n(K.spawn, { ...req, path: '/bin/sh', argv: ['/bin/sh', path, ...argv.slice(1)] });
  }
  return r;
}

export function createProcessWrapBinding(ctx: StreamContext): Binding {
  const rt = ctx.rt;
  const children = new Children(rt);
  class Process extends HandleWrap {
    /** Set once a spawn succeeds (lib reads `child.pid` from here). */
    pid: number | undefined = undefined;
    onexit: ((exitCode: number, signalCode: string | null) => void) | null = null;
    constructor() {
      super(rt, PROVIDER.PROCESSWRAP);
    }
    spawn(file: string, args: string[], cwd: string | undefined, envPairs: string[] | undefined, stdio: StdioOption[], flags: number, uid?: number, gid?: number): number {
      const io = stdioFds(rt, stdio, false);
      if (typeof io === 'number') return io;
      const pid = spawn(rt, { file, args, cwd, envPairs, fds: io.fds, detached: (flags & kProcessFlagDetached) !== 0, uid, gid });
      for (const fd of io.close) rt.sys.call(K.close, fd);
      // As libuv, the pipes are open even when the program could not start (lib reads EOF from them).
      io.parent.forEach((fd, i) => {
        if (fd !== null) stdio[i].handle!.open(fd);
      });
      if (pid < 0) return pid;
      this.pid = pid;
      this.setActive(true);
      children.watch(pid, (status) => {
        this.setActive(false);
        const [code, signal] = exitOf(status);
        rt.call(() => this.onexit?.(code, signal));
      });
      return 0;
    }
    kill(sig: number): number {
      if (this.pid === undefined) return -3;
      const r = rt.sys.n(K.kill, this.pid, sig);
      return r < 0 ? r : 0;
    }
  }
  return {
    Process,
    constants: { kProcessFlagDetached, kProcessFlagWindowsHide: 2, kProcessFlagWindowsVerbatimArguments: 4 },
    getEnvPairs: () => environment(rt),
  };
}

export function createSpawnSyncBinding(rt: Runtime): Binding {
  const { sys } = rt;
  return {
    spawn(options: AnyObject): AnyObject {
      const stdio = options.stdio as StdioOption[];
      const io = stdioFds(rt, stdio, true);
      if (typeof io === 'number') return { error: io, status: null, signal: null, output: null, pid: 0 };
      const pid = spawn(rt, {
        file: options.file,
        args: options.args,
        cwd: options.cwd,
        envPairs: options.envPairs,
        fds: io.fds,
        detached: !!options.detached,
        uid: options.uid,
        gid: options.gid,
      });
      for (const fd of io.close) sys.call(K.close, fd);
      if (pid < 0) {
        for (const fd of io.parent) if (fd !== null) sys.call(K.close, fd);
        return { error: pid, status: null, signal: null, output: null, pid: 0 };
      }
      // Feed inputs and drain outputs until every pipe is done, then wait.
      const output: (Uint8Array[] | null)[] = stdio.map((s, i) => (io.parent[i] !== null && s.writable !== false && i !== 0 ? [] : null));
      const pending = new Map<number, { index: number; input?: Uint8Array }>();
      io.parent.forEach((fd, i) => {
        if (fd === null) return;
        const input = stdio[i].input;
        if (i === 0 || input) pending.set(fd, { index: i, input: input ? bytes(input) : new Uint8Array(0) });
        else pending.set(fd, { index: i });
      });
      const deadline = options.timeout > 0 ? rt.host.now() + options.timeout : Infinity;
      const maxBuffer = Number(options.maxBuffer ?? Infinity);
      let error = 0;
      let total = 0;
      const killChild = (): void => {
        sys.call(K.kill, pid, options.killSignal ?? A.SIG.TERM);
      };
      while (pending.size > 0) {
        const list = [...pending.keys()];
        const events = list.map((fd) => (pending.get(fd)!.input ? A.POLLOUT : A.POLLIN));
        const left = deadline === Infinity ? -1 : Math.max(0, Math.ceil(deadline - rt.host.now()));
        const revents = sys.call(K.poll, list, events, left, null) as number[];
        if (left === 0 || (Array.isArray(revents) && revents.every((r) => r === 0) && left >= 0)) {
          error = -110; // ETIMEDOUT
          killChild();
          break;
        }
        list.forEach((fd, k) => {
          const r = revents[k];
          if (!r) return;
          const p = pending.get(fd)!;
          if (p.input) {
            const n = p.input.length ? sys.n(K.write, fd, p.input.subarray(0, 65536)) : 0;
            if (n > 0) p.input = p.input.subarray(n);
            if (n < 0 || p.input.length === 0) {
              sys.call(K.close, fd);
              pending.delete(fd);
            }
            return;
          }
          const d = sys.call(K.read, fd, 65536);
          if (!(d instanceof Uint8Array) || d.length === 0) {
            sys.call(K.close, fd);
            pending.delete(fd);
            return;
          }
          output[p.index]?.push(d);
          total += d.length;
          if (total > maxBuffer) {
            error = -105; // ENOBUFS
            killChild();
          }
        });
        if (error) break;
      }
      for (const fd of pending.keys()) sys.call(K.close, fd);
      const r = sys.call(K.wait4, pid, 0) as { status: number } | number;
      const status = typeof r === 'object' ? r.status : 0;
      const [code, signal] = exitOf(status);
      const result: AnyObject = {
        pid,
        status: code,
        signal,
        output: output.map((chunks) => (chunks ? rt.require('buffer').Buffer.from(concat(chunks)) : null)),
      };
      if (error) result.error = error;
      return result;
    },
  };
}

export function createSignalWrapBinding(rt: Runtime): Binding {
  class Signal extends HandleWrap {
    onsignal: ((signum: number) => void) | null = null;
    private signum = 0;
    private readonly deliver = (signum: number): void => this.onsignal?.(signum);
    constructor() {
      super(rt, PROVIDER.SIGNALWRAP);
    }
    start(signum: number): number {
      this.stop();
      const r = rt.loop.watchSignal(signum, this.deliver);
      if (r < 0) return r;
      this.signum = signum;
      this.setActive(true);
      return 0;
    }
    stop(): number {
      if (this.signum) rt.loop.unwatchSignal(this.signum, this.deliver);
      this.signum = 0;
      this.setActive(false);
      return 0;
    }
    protected release(): void {
      this.stop();
    }
  }
  return { Signal };
}
