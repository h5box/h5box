// Host commands: commands of the box that the embedder implements
// (docs/host-commands.md). Registering one puts a stub at
// /usr/local/bin/<name>, "#!/bin/toolbox hostcmd": running it is running a
// real, small process (the toolbox's hostcmd applet), so PATH lookup, pipes,
// redirections, job control, signals, limits, accounting and the audit record
// are what they are for any program. The stub hands the call over through
// /dev/hostcmd and then does what the device tells it: read stdin (only when
// the embedder asks), write stdout and stderr, exit. The embedder hears of the
// call as a service event and answers with service calls (KernelService.hostCommand*).
//
// The device speaks in records: an 8-byte header (u32 type, u32 length,
// little-endian) and `length` bytes. A read returns one whole record.
//
//   program -> device (write)
//     CALL   1  u32 argc, u32 envc, u32 tty (bits: 1 stdin, 2 stdout, 4 stderr is a terminal),
//               then argc + envc NUL-terminated strings (argv[0]: the command's name)
//     STDIN  2  bytes read from stdin, answering READ; none: end of file
//   device -> program (read)
//     READ   1  u32 max: read up to max bytes of stdin and send them as STDIN
//     OUT    2  bytes for stdout
//     ERR    3  bytes for stderr
//     EXIT   4  u32 status: exit with it
//
// Both directions are bounded: the embedder writes one piece at a time and
// waits while more than HIGH_WATER bytes wait for the program; stdin is read
// one piece at a time, when the embedder asks for it. A call ends for the
// embedder when the device is closed before EXIT was sent: the process exited
// or was killed (the embedder's AbortSignal fires). At most `maxCalls` calls
// are in progress in a box; one more fails (EAGAIN) rather than waiting.

import { O_RDWR, POLLIN, POLLOUT, S_IFCHR, signalName } from '../shared/abi.ts';
import { E, KError } from '../shared/errno.ts';
import { DEFAULT_MAX_COMMAND_CALLS, HOST_COMMAND_NAME, HOST_COMMAND_PIECE } from '../shared/hostcmd.ts';
import { makedev } from './devices.ts';
import { File } from './fs/file.ts';
import { MemFile } from './fs/memfs.ts';
import type { Kernel } from './kernel.ts';
import type { Process, Task } from './task.ts';
import { WaitQueue, sleepOn } from './wait.ts';

export const DEV_HOSTCMD = makedev(10, 241);
/** Where registered commands go: on every PATH, ahead of /usr/bin and /bin. */
export const HOST_COMMAND_DIR = '/usr/local/bin';

const HEADER = 8;
/** The most data one record carries; the stub's buffer holds a header and this. */
export const MAX_DATA = HOST_COMMAND_PIECE;
/** Bytes of output that may wait for the program before the embedder's writes wait. */
export const HIGH_WATER = 256 * 1024;
/** A CALL record at most (argv and environment). */
const MAX_CALL = 4 * 1024 * 1024;

const CALL = 1;
const STDIN = 2;
const READ = 1;
const OUT = 2;
const ERR = 3;
const EXIT = 4;

/** The stub a registered command is: the toolbox's hostcmd applet runs it. */
export function stubScript(name: string): string {
  return `#!/bin/toolbox hostcmd\n# ${name}: a command of the application that embeds this box (h5box host command).\n`;
}

/** What the embedder hears. */
export type HostCommandEvent =
  | {
      type: 'hostcmd';
      id: number;
      name: string;
      /** argv[0] is the command's name. */
      argv: string[];
      env: string[];
      cwd: string;
      pid: number;
      /** The command the process belongs to, as the audit record has it (audit.ts): a resource group's id. */
      cmd: number | null;
      /** Which of the standard streams are terminals. */
      tty: { stdin: boolean; stdout: boolean; stderr: boolean };
    }
  /** The call ended before the embedder answered it: the process exited or was killed. */
  | { type: 'hostcmd-end'; id: number; reason: string };

interface Out {
  type: number;
  data: Uint8Array;
}

const u32 = (value: number): Uint8Array => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, value >>> 0, true);
  return b;
};

/** One open of /dev/hostcmd: one call. */
class HostCommandFile extends File {
  private readonly cmds: HostCommands;
  private state: 'new' | 'running' | 'done' | 'closed' = 'new';
  id = 0;
  name = '';
  private proc: Process | null = null;
  /** Bytes of a record written in parts. */
  private partial: Uint8Array | null = null;
  private readonly queue: Out[] = [];
  /** Output bytes waiting for the program. */
  queuedBytes = 0;
  private readonly readWait = new WaitQueue();
  /** The embedder's writes waiting for room, and its stdin read waiting for data. */
  private readonly roomWaiters: { resolve: () => void; reject: (err: Error) => void }[] = [];
  private stdinWaiter: { resolve: (data: Uint8Array) => void; reject: (err: Error) => void } | null = null;
  private stdinEnded = false;
  /** EXIT is queued: the embedder is done. */
  private answered = false;

  constructor(cmds: HostCommands, flags: number) {
    super(flags);
    this.cmds = cmds;
  }

  // --- the program's side ---------------------------------------------------------------

  write(task: Task | null, data: Uint8Array): number {
    if (this.state === 'closed') throw new KError(E.BADF);
    let bytes = data;
    if (this.partial) {
      bytes = new Uint8Array(this.partial.byteLength + data.byteLength);
      bytes.set(this.partial);
      bytes.set(data, this.partial.byteLength);
    }
    if (bytes.byteLength < HEADER) {
      this.partial = bytes.slice();
      return data.byteLength;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const type = view.getUint32(0, true);
    const length = view.getUint32(4, true);
    if (length > (type === CALL ? MAX_CALL : MAX_DATA) || bytes.byteLength > HEADER + length) {
      this.partial = null;
      throw new KError(E.INVAL);
    }
    if (bytes.byteLength < HEADER + length) {
      this.partial = bytes.slice();
      return data.byteLength;
    }
    this.partial = null;
    const body = bytes.subarray(HEADER);
    // A copy: what a program writes is a view of shared memory, which browsers' TextDecoder refuses.
    if (type === CALL && this.state === 'new') this.call(task, body.slice());
    else if (type === STDIN && this.state === 'running' && this.stdinWaiter) {
      const waiter = this.stdinWaiter;
      this.stdinWaiter = null;
      if (body.byteLength === 0) this.stdinEnded = true;
      waiter.resolve(body.slice());
    } else throw new KError(E.INVAL);
    return data.byteLength;
  }

  private call(task: Task | null, body: Uint8Array): void {
    if (body.byteLength < 12) throw new KError(E.INVAL);
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
    const argc = view.getUint32(0, true);
    const envc = view.getUint32(4, true);
    const tty = view.getUint32(8, true);
    const strings: string[] = [];
    const decoder = new TextDecoder();
    let at = 12;
    for (let i = 0; i < argc + envc; i++) {
      const end = body.indexOf(0, at);
      if (end < 0) throw new KError(E.INVAL);
      strings.push(decoder.decode(body.subarray(at, end)));
      at = end + 1;
    }
    if (argc < 1) throw new KError(E.INVAL);
    const name = strings[0];
    if (!this.cmds.has(name)) throw new KError(E.NOENT, `${name}: not a host command`);
    const proc = task?.proc ?? null;
    this.id = this.cmds.started(this);
    this.state = 'running';
    this.name = name;
    this.proc = proc;
    const g = proc ? (proc.childGroup ?? proc.group) : null;
    this.cmds.emit({
      type: 'hostcmd',
      id: this.id,
      name,
      argv: strings.slice(0, argc),
      env: strings.slice(argc),
      cwd: proc ? this.cmds.kernel.cwdString(proc) : '/',
      pid: proc?.pid ?? 0,
      cmd: g && !g.helper ? g.id : null,
      tty: { stdin: (tty & 1) !== 0, stdout: (tty & 2) !== 0, stderr: (tty & 4) !== 0 },
    });
  }

  async read(task: Task | null, len: number): Promise<Uint8Array> {
    for (;;) {
      if (this.state === 'closed') throw new KError(E.BADF);
      if (this.state === 'new') throw new KError(E.INVAL);
      const head = this.queue[0];
      if (head) {
        if (len < HEADER + head.data.byteLength) throw new KError(E.INVAL);
        this.queue.shift();
        const out = new Uint8Array(HEADER + head.data.byteLength);
        const view = new DataView(out.buffer);
        view.setUint32(0, head.type, true);
        view.setUint32(4, head.data.byteLength, true);
        out.set(head.data, HEADER);
        if (head.type === OUT || head.type === ERR) {
          this.queuedBytes -= head.data.byteLength;
          if (this.queuedBytes <= HIGH_WATER) this.wakeWriters();
        }
        if (head.type === EXIT) this.state = 'done';
        return out;
      }
      if (this.state === 'done') return new Uint8Array(0);
      if (this.nonblock) throw new KError(E.AGAIN);
      await sleepOn(task, this.readWait);
    }
  }

  poll(): number {
    return (this.queue.length > 0 || this.state === 'done' ? POLLIN : 0) | POLLOUT;
  }

  pollQueues(): WaitQueue[] {
    return [this.readWait];
  }

  protected release(): void {
    const was = this.state;
    this.state = 'closed';
    this.partial = null;
    this.queue.length = 0;
    this.queuedBytes = 0;
    if (was !== 'running' && was !== 'done') return;
    this.cmds.ended(this);
    if (this.answered) return;
    const reason = `${this.name} ended before its handler did: ${this.ending()}`;
    this.fail(new KError(E.CANCELED, reason));
    this.cmds.emit({ type: 'hostcmd-end', id: this.id, reason });
  }

  /** How the process ended, as far as the device can tell. */
  private ending(): string {
    const p = this.proc;
    if (!p || p.state === 'running') return 'it closed /dev/hostcmd';
    const sig = p.exitStatus & 0x7f;
    return sig ? `killed by ${signalName(sig)}` : `it exited with status ${(p.exitStatus >> 8) & 0xff}`;
  }

  private fail(err: Error): void {
    this.stdinWaiter?.reject(err);
    this.stdinWaiter = null;
    for (const w of this.roomWaiters.splice(0)) w.reject(err);
  }

  private wakeWriters(): void {
    for (const w of this.roomWaiters.splice(0)) w.resolve();
  }

  private push(type: number, data: Uint8Array): void {
    this.queue.push({ type, data });
    this.readWait.wake();
  }

  // --- the embedder's side ------------------------------------------------------------------

  private live(): void {
    if (this.state !== 'running' || this.answered) throw new KError(E.CANCELED, `${this.name}: the call has ended`);
  }

  /** Output for stdout (1) or stderr (2); resolves once there is room for more. */
  pageWrite(fd: number, data: Uint8Array): Promise<void> {
    this.live();
    const type = fd === 2 ? ERR : OUT;
    for (let at = 0; at < data.byteLength; at += MAX_DATA) {
      const piece = data.subarray(at, at + MAX_DATA);
      const tail = this.queue[this.queue.length - 1];
      // Small writes in a row go out as one record.
      if (tail && tail.type === type && tail.data.byteLength + piece.byteLength <= MAX_DATA) {
        const joined = new Uint8Array(tail.data.byteLength + piece.byteLength);
        joined.set(tail.data);
        joined.set(piece, tail.data.byteLength);
        tail.data = joined;
      } else this.queue.push({ type, data: piece.slice() });
      this.queuedBytes += piece.byteLength;
    }
    this.readWait.wake();
    if (this.queuedBytes <= HIGH_WATER) return Promise.resolve();
    return new Promise((resolve, reject) => this.roomWaiters.push({ resolve, reject }));
  }

  /** Up to `max` bytes of the program's stdin, read now; empty at its end. */
  pageRead(max: number): Promise<Uint8Array> {
    this.live();
    if (this.stdinWaiter) throw new KError(E.BUSY, `${this.name}: stdin is being read already`);
    if (this.stdinEnded) return Promise.resolve(new Uint8Array(0));
    const n = Math.max(1, Math.min(MAX_DATA, Math.floor(max) || MAX_DATA));
    return new Promise((resolve, reject) => {
      this.stdinWaiter = { resolve, reject };
      this.push(READ, u32(n));
    });
  }

  /** The handler is done: the program exits with `status` after the output queued. */
  pageExit(status: number): void {
    this.live();
    this.answered = true;
    // The handler did not wait for the stdin it asked for: none is read.
    this.stdinWaiter?.reject(new KError(E.CANCELED, `${this.name}: the call has ended`));
    this.stdinWaiter = null;
    this.push(EXIT, u32(status & 0xff));
    this.cmds.ended(this);
  }

  protected anonName(): string {
    return 'hostcmd';
  }
}

export interface HostCommandInfo {
  name: string;
  description?: string;
}

/** The registered commands and the calls in progress; KernelService owns one. */
export class HostCommands {
  readonly kernel: Kernel;
  readonly emit: (event: HostCommandEvent) => void;
  /** Calls in progress at most; one more fails with EAGAIN. */
  maxCalls = DEFAULT_MAX_COMMAND_CALLS;
  private readonly registered = new Map<string, { description?: string; stub: MemFile }>();
  private readonly calls = new Map<number, HostCommandFile>();
  private nextId = 1;

  constructor(kernel: Kernel, emit: (event: HostCommandEvent) => void) {
    this.kernel = kernel;
    this.emit = emit;
    kernel.devfs.root.mknod('hostcmd', S_IFCHR | 0o666, DEV_HOSTCMD, kernel.hostCred);
    kernel.devices.set(DEV_HOSTCMD, (_inode, flags) => new HostCommandFile(this, flags | O_RDWR));
  }

  has(name: string): boolean {
    return this.registered.has(name);
  }

  list(): HostCommandInfo[] {
    return [...this.registered].map(([name, r]) => (r.description ? { name, description: r.description } : { name }));
  }

  /** Calls in progress (the embedder has not answered them). */
  get running(): number {
    return this.calls.size;
  }

  /** The stub of `name` that registering put there, unchanged. */
  private stubAt(name: string): MemFile | null {
    const k = this.kernel;
    const stub = this.registered.get(name)?.stub;
    if (!stub || !stub.volatileUntilChanged) return null;
    try {
      const dir = k.vfs.resolveInode(k.hostCtx, k.vfs.root, HOST_COMMAND_DIR, true, null);
      return dir.lookup(name, null) === stub ? stub : null;
    } catch {
      return null;
    }
  }

  /**
   * Puts the stub of `name` on PATH, or with it there gives it a new
   * description. Never replaces anything else at its place (EEXIST).
   */
  register(name: string, description?: string): void {
    if (!HOST_COMMAND_NAME.test(name)) throw new KError(E.INVAL, `not a valid command name: ${JSON.stringify(name)}`);
    const k = this.kernel;
    let stub = this.stubAt(name);
    if (!stub) {
      k.mkdirp(HOST_COMMAND_DIR);
      const dir = k.vfs.resolveInode(k.hostCtx, k.vfs.root, HOST_COMMAND_DIR, true, null);
      if (dir.lookup(name, null)) throw new KError(E.EXIST, `${HOST_COMMAND_DIR}/${name} exists`);
      const file = dir.create(name, 0o755, k.hostCred);
      if (!(file instanceof MemFile)) {
        k.vfs.unlink(k.hostCtx, k.hostCred, k.vfs.root, `${HOST_COMMAND_DIR}/${name}`, null);
        throw new KError(E.OPNOTSUPP, `${HOST_COMMAND_DIR} is not in the box's memory`);
      }
      file.setContents(new TextEncoder().encode(stubScript(name)));
      // This boot's only (not persisted, not in snapshots or exports), until a program writes over it.
      file.volatile = file.volatileUntilChanged = true;
      stub = file;
    }
    this.registered.set(name, description ? { description, stub } : { stub });
  }

  /** Takes the stub away, if it is still there unchanged; calls in progress go on. Returns whether `name` was registered. */
  unregister(name: string): boolean {
    const stub = this.stubAt(name);
    if (!this.registered.delete(name)) return false;
    const k = this.kernel;
    if (stub) k.vfs.unlink(k.hostCtx, k.hostCred, k.vfs.root, `${HOST_COMMAND_DIR}/${name}`, null);
    return true;
  }

  started(file: HostCommandFile): number {
    if (this.calls.size >= this.maxCalls) {
      throw new KError(E.AGAIN, `${this.maxCalls} host command calls are in progress already`);
    }
    const id = this.nextId++;
    this.calls.set(id, file);
    return id;
  }

  ended(file: HostCommandFile): void {
    if (this.calls.get(file.id) === file) this.calls.delete(file.id);
  }

  call(id: number): HostCommandFile {
    const f = this.calls.get(id);
    if (!f) throw new KError(E.CANCELED, `host command call ${id} has ended`);
    return f;
  }
}
