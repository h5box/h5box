// Pseudo-terminals. Opening /dev/ptmx creates a master/slave pair; the slave
// appears as /dev/pts/<n> and is an ordinary terminal (tty.ts) whose far end
// is the master file instead of the embedder: what the master writes is the
// slave's typed input (it goes through the line discipline: echo, editing,
// signal keys), and what the master reads is the slave's output after output
// processing, echo included.

import * as A from '../shared/abi.ts';
import type { KValue } from '../shared/codec.ts';
import { E, KError } from '../shared/errno.ts';
import { PTS_MAJOR, makedev } from './devices.ts';
import { File, type Path } from './fs/file.ts';
import type { Inode } from './fs/inode.ts';
import type { Kernel } from './kernel.ts';
import type { Task } from './task.ts';
import { Tty, TtyFile, type TtyPeer } from './tty.ts';
import { WaitQueue, sleepOn } from './wait.ts';

/** Unread slave output a master holds before writers on the slave wait. */
const OUTPUT_LIMIT = 65536;
/** Terminal numbers are device minors, which are 8 bits wide (devices.ts). */
const MAX_TTYS = 256;
/** Flags TIOCGPTPEER accepts. */
const PEER_FLAGS = A.O_ACCMODE | A.O_NOCTTY | A.O_NONBLOCK | A.O_CLOEXEC;

const EMPTY = new Uint8Array(0);

const ptsDir = (k: Kernel): Inode => k.devfs.root.lookup('pts') as Inode;

/** open("/dev/ptmx"): allocates the lowest free terminal number and returns the master. */
export function openPtmx(k: Kernel, flags: number, task: Task | null): File {
  let index = 0;
  while (k.ttys[index]) index++;
  if (index >= MAX_TTYS) throw new KError(E.NOSPC);
  ptsDir(k).mknod(String(index), A.S_IFCHR | 0o620, makedev(PTS_MAJOR, index), task ? task.proc.cred : k.hostCred);
  const tty = new Tty(index, k);
  // A new pty has no size until someone sets one, as on Linux.
  tty.winsize = { rows: 0, cols: 0, xpixel: 0, ypixel: 0 };
  k.ttys[index] = tty;
  return new PtyMaster(k, tty, flags);
}

export class PtyMaster extends File implements TtyPeer {
  readonly tty: Tty;
  private readonly k: Kernel;
  private readonly slavePath: Path;
  private readonly readWait = new WaitQueue();
  /** Slave output not read yet. */
  private readonly out: Uint8Array[] = [];
  private outBytes = 0;
  private outputStopped = false;
  /** TIOCSPTLCK: the slave cannot be opened while locked, which is how a pair starts. */
  private locked = true;
  /** Every slave file has been closed since one was last opened: reads fail with EIO. */
  private slaveClosed = false;
  private masterOpen = true;

  constructor(k: Kernel, tty: Tty, flags: number) {
    super(flags);
    this.k = k;
    this.tty = tty;
    this.slavePath = k.vfs.walk(k.hostCtx, k.vfs.root, tty.name, false, null).path;
    tty.peer = this;
    tty.onOutput = (data) => {
      this.out.push(data);
      this.outBytes += data.byteLength;
      this.readWait.wake();
    };
  }

  // --- TtyPeer -------------------------------------------------------------------

  opening(): void {
    if (!this.masterOpen || this.locked) throw new KError(E.IO);
    this.slaveClosed = false;
  }

  outputFull(): boolean {
    return this.outBytes >= OUTPUT_LIMIT;
  }

  lastClose(): void {
    this.slaveClosed = true;
    this.readWait.wake();
    if (!this.masterOpen) this.free();
  }

  // --- the master file -------------------------------------------------------------

  async read(task: Task | null, len: number): Promise<Uint8Array> {
    if (len === 0) return EMPTY;
    for (;;) {
      if (this.outBytes > 0) return this.take(len);
      if (this.slaveClosed) throw new KError(E.IO);
      if (this.nonblock) throw new KError(E.AGAIN);
      await sleepOn(task, this.readWait);
    }
  }

  private take(len: number): Uint8Array {
    const n = Math.min(len, this.outBytes);
    let result: Uint8Array;
    if (this.out[0].byteLength === n) {
      result = this.out.shift() as Uint8Array;
    } else {
      result = new Uint8Array(n);
      let off = 0;
      while (off < n) {
        const chunk = this.out[0];
        const want = n - off;
        if (chunk.byteLength <= want) {
          result.set(chunk, off);
          off += chunk.byteLength;
          this.out.shift();
        } else {
          result.set(chunk.subarray(0, want), off);
          this.out[0] = chunk.subarray(want);
          off = n;
        }
      }
    }
    this.outBytes -= n;
    this.tty.writeWait.wake();
    return result;
  }

  write(task: Task | null, data: Uint8Array): number | Promise<number> {
    if (task && data.byteLength > 0 && this.outputStopped) {
      if (this.nonblock) throw new KError(E.AGAIN);
      return this.writeWhenResumed(task, data.slice());
    }
    this.tty.input(data);
    return data.byteLength;
  }

  private async writeWhenResumed(task: Task, data: Uint8Array): Promise<number> {
    while (this.outputStopped) {
      await sleepOn(task, this.readWait);
      if (!this.masterOpen) throw new KError(E.IO);
    }
    this.tty.input(data);
    return data.byteLength;
  }

  ioctl(task: Task | null, request: number, arg: KValue): KValue {
    switch (request >>> 0) {
      case A.TIOCGPTN:
        return this.tty.index;
      case A.TIOCSPTLCK:
        this.locked = Number(arg) !== 0;
        return 0;
      case A.TIOCGPTLCK:
        return this.locked ? 1 : 0;
      case A.TIOCGPTPEER:
        return this.openPeer(task, Number(arg));
      case A.FIONREAD:
        return this.outBytes;
      case A.TIOCOUTQ:
        return 0;
      case A.TIOCNOTTY:
        throw new KError(E.NOTTY);
      case A.TIOCGPGRP:
      case A.TIOCGSID:
        // Asked through the master, these work without being the controlling terminal.
        return this.tty.ioctl(null, request, arg);
      case A.TCFLSH: {
        // On Linux a pty master's input queue holds unread slave output.
        const q = Number(arg);
        if (q !== 0 && q !== 1 && q !== 2) throw new KError(E.INVAL);
        if (q !== 1 && this.outBytes > 0) {
          this.out.length = 0;
          this.outBytes = 0;
          this.tty.writeWait.wake();
        }
        return 0;
      }
      case A.TCXONC: {
        const action = Number(arg);
        if (action === 0) {
          this.outputStopped = true;
        } else if (action === 1) {
          this.outputStopped = false;
          this.readWait.wake();
        } else if (action === 2 || action === 3) {
          const ch = this.tty.termios.cc[action === 2 ? A.VSTOP : A.VSTART];
          if (ch !== 0) this.tty.input(Uint8Array.of(ch));
        } else {
          throw new KError(E.INVAL);
        }
        return 0;
      }
      default:
        // Settings, window size (and SIGWINCH), foreground group: as Linux
        // does, the master's terminal ioctls act on the slave.
        return this.tty.ioctl(task, request, arg);
    }
  }

  /** TIOCGPTPEER: opens the slave without going through its path. */
  private openPeer(task: Task | null, flags: number): number {
    if (!task) throw new KError(E.INVAL);
    if (flags & ~PEER_FLAGS) throw new KError(E.INVAL);
    const file = new TtyFile(this.tty, flags & ~(A.O_NOCTTY | A.O_CLOEXEC));
    file.path = this.slavePath;
    file.inode = this.slavePath[this.slavePath.length - 1].inode;
    try {
      return task.proc.fds.alloc(file, (flags & A.O_CLOEXEC) !== 0);
    } catch (err) {
      file.ref();
      file.unref();
      throw err;
    }
  }

  poll(): number {
    let mask = this.outputStopped ? 0 : A.POLLOUT;
    if (this.outBytes > 0) mask |= A.POLLIN;
    if (this.slaveClosed) mask |= A.POLLHUP;
    return mask;
  }

  pollQueues(): WaitQueue[] {
    return [this.readWait];
  }

  /** Closing the master removes /dev/pts/<n> and hangs up the slave. */
  protected release(): void {
    const k = this.k;
    const tty = this.tty;
    this.masterOpen = false;
    this.outputStopped = false;
    this.out.length = 0;
    this.outBytes = 0;
    this.readWait.wake();
    const pts = ptsDir(k);
    const node = pts.lookup(String(tty.index), null);
    if (node && node.rdev === makedev(PTS_MAJOR, tty.index)) pts.unlink(String(tty.index));

    // vhangup(): the session loses its terminal and its leader gets SIGHUP. A terminal posix_spawn took for a child
    // not made yet has the caller's pid as its session, and is not the caller's.
    const leader = tty.session ? k.procs.get(tty.session) : undefined;
    const signalled = leader?.ctty === tty ? leader : undefined;
    tty.hangup();
    for (const p of k.procs.values()) if (p.ctty === tty) p.ctty = null;
    if (signalled) {
      k.sendSignal(signalled, A.SIG.HUP);
      k.sendSignal(signalled, A.SIG.CONT);
    }
    if (tty.openFiles === 0) this.free();
  }

  /** Both sides are closed: the terminal number can be used again. */
  private free(): void {
    const k = this.k;
    if (k.ttys[this.tty.index] === this.tty) delete k.ttys[this.tty.index];
  }
}
