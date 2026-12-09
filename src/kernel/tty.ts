// Terminals: the line discipline (canonical editing, echo, signal keys,
// output post-processing) and the tty file that processes read and write.
//
// The "hardware" side is the embedder: keystrokes arrive through input() and
// rendered output leaves through onOutput (xterm.js in a browser, stdout in
// Node, a test buffer, ...). For a pseudo-terminal slave the far end is the
// master file instead (pty.ts), which also installs itself as `peer`; for a
// serial line it is the host's port (src/serial/driver.ts).

import * as A from '../shared/abi.ts';
import type { KValue } from '../shared/codec.ts';
import { E, KError } from '../shared/errno.ts';
import { File } from './fs/file.ts';
import type { Task } from './task.ts';
import { WaitQueue, sleepOn } from './wait.ts';

export interface Termios {
  iflag: number;
  oflag: number;
  cflag: number;
  lflag: number;
  line: number;
  cc: Uint8Array;
}

export interface Winsize {
  rows: number;
  cols: number;
  xpixel: number;
  ypixel: number;
}

/** What a tty needs from the kernel. */
export interface TtyHost {
  signalProcessGroup(pgid: number, sig: number): void;
  /** True if `sig` is blocked or ignored by the calling thread. */
  signalIgnoredOrBlocked(task: Task, sig: number): boolean;
}

/** A far end that is not the embedder: the master of a pseudo-terminal, a serial line's port. */
export interface TtyPeer {
  /** A file is being opened on the terminal; throws to refuse (a locked or orphaned slave). */
  opening(): void;
  /** True while the peer holds as much unread output as it takes: writers wait on writeWait. */
  outputFull(): boolean;
  /** Bytes the peer can still take before outputFull() (Infinity if unset). */
  outputRoom?(): number;
  /** The last open file of the terminal was closed. */
  lastClose(): void;
}

function defaultTermios(): Termios {
  const cc = new Uint8Array(A.NCCS_KERNEL);
  cc[A.VINTR] = 3; // ^C
  cc[A.VQUIT] = 28; // ^\
  cc[A.VERASE] = 127; // DEL
  cc[A.VKILL] = 21; // ^U
  cc[A.VEOF] = 4; // ^D
  cc[A.VTIME] = 0;
  cc[A.VMIN] = 1;
  cc[A.VSTART] = 17; // ^Q
  cc[A.VSTOP] = 19; // ^S
  cc[A.VSUSP] = 26; // ^Z
  cc[A.VREPRINT] = 18; // ^R
  cc[A.VDISCARD] = 15; // ^O
  cc[A.VWERASE] = 23; // ^W
  cc[A.VLNEXT] = 22; // ^V
  return {
    iflag: A.ICRNL | A.IXON | A.IUTF8,
    oflag: A.OPOST | A.ONLCR,
    cflag: A.CS8 | A.CREAD | A.HUPCL | A.B38400,
    lflag: A.ISIG | A.ICANON | A.ECHO | A.ECHOE | A.ECHOK | A.ECHOCTL | A.ECHOKE | A.IEXTEN,
    line: 0,
    cc,
  };
}

const EMPTY = new Uint8Array(0);
/** Linux N_TTY_BUF_SIZE: input queue cap for pseudo-terminals (pty.ts). */
export const INPUT_LIMIT = 4096;

export class Tty {
  readonly index: number;
  private readonly host: TtyHost;
  termios: Termios = defaultTermios();
  winsize: Winsize = { rows: 24, cols: 80, xpixel: 0, ypixel: 0 };
  /** Session that owns this terminal (0 = none). */
  session = 0;
  /** Foreground process group. */
  fgPgid = 0;
  hungUp = false;
  /** Set when the far end is a pty master rather than the embedder. */
  peer: TtyPeer | null = null;
  /** Open files referring to this terminal. */
  openFiles = 0;
  /** Cap on queued unread input bytes (INPUT_LIMIT for ptys; Infinity for host/serial terminals). */
  inputLimit = Infinity;
  /** Called whenever queued input bytes change (+delta or -delta). */
  onInputCharge: ((delta: number) => void) | null = null;

  /** Sink for rendered output (`echo` is true for line-discipline echo). */
  onOutput: (data: Uint8Array, echo?: boolean) => void = () => {};

  // Canonical mode: the line being edited and completed lines.
  private lineBuf: number[] = [];
  private lines: Uint8Array[] = [];
  private linesBytes = 0;
  // Non-canonical mode: raw bytes.
  private raw: number[] = [];
  private inputCharged = 0;
  private literalNext = false;
  private outputStopped = false;

  readonly readWait = new WaitQueue();
  readonly writeWait = new WaitQueue();
  /** Woken when input queue space opens up (for pty master flow control). */
  readonly inputWait = new WaitQueue();

  constructor(index: number, host: TtyHost) {
    this.index = index;
    this.host = host;
  }

  get name(): string {
    return `/dev/pts/${this.index}`;
  }

  private get canonical(): boolean {
    return (this.termios.lflag & A.ICANON) !== 0;
  }

  // --- output ----------------------------------------------------------------

  private emit(bytes: Uint8Array | number[], echo = false): void {
    if (bytes.length === 0) return;
    this.onOutput(bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes), echo);
  }

  /** How many bytes of `data` starting at `off` fit into `room` post-processed output bytes (at least 1 when room > 0). */
  private chunkForRoom(data: Uint8Array, off: number, room: number): number {
    const left = data.byteLength - off;
    const { oflag } = this.termios;
    if (!(oflag & A.OPOST) || !(oflag & A.ONLCR)) return Math.min(left, room);
    let out = 0;
    let n = 0;
    while (n < left) {
      const cost = data[off + n] === 10 ? 2 : 1;
      if (out + cost > room && n > 0) break;
      out += cost;
      n++;
    }
    return n;
  }

  /** Applies output post-processing (OPOST) to bytes written by a process. */
  private postProcess(data: Uint8Array): Uint8Array {
    const { oflag } = this.termios;
    if (!(oflag & A.OPOST)) return data.slice();
    const onlcr = (oflag & A.ONLCR) !== 0;
    const ocrnl = (oflag & A.OCRNL) !== 0;
    if (!onlcr && !ocrnl) return data.slice();
    let extra = 0;
    if (onlcr) for (let i = 0; i < data.length; i++) if (data[i] === 10) extra++;
    const out = new Uint8Array(data.length + extra);
    let p = 0;
    for (let i = 0; i < data.length; i++) {
      const c = data[i];
      if (c === 10 && onlcr) {
        out[p++] = 13;
        out[p++] = 10;
      } else if (c === 13 && ocrnl) {
        out[p++] = 10;
      } else {
        out[p++] = c;
      }
    }
    return out;
  }

  write(task: Task | null, data: Uint8Array, nonblock = false): number | Promise<number> {
    if (this.hungUp) throw new KError(E.IO);
    if (task && this.termios.lflag & A.TOSTOP) this.checkBackground(task, A.SIG.TTOU);
    if (data.byteLength === 0) return 0;
    // Kernel messages (no task) never wait for a pty master to drain.
    if (!task) {
      this.emit(this.postProcess(data), true);
      return data.byteLength;
    }
    const peer = this.peer;
    if (!peer?.outputRoom) {
      if (this.outputStopped || (peer && peer.outputFull())) {
        if (nonblock) throw new KError(E.AGAIN);
        return this.writeWhenDrained(task, data.slice(), 0);
      }
      this.emit(this.postProcess(data));
      return data.byteLength;
    }
    let off = 0;
    while (off < data.byteLength) {
      if (this.outputStopped || peer.outputFull()) {
        if (nonblock) {
          if (off > 0) return off;
          throw new KError(E.AGAIN);
        }
        return this.writeWhenDrained(task, data.slice(off), off);
      }
      const room = peer.outputRoom();
      const n = this.chunkForRoom(data, off, Math.max(1, room));
      try {
        this.emit(this.postProcess(data.subarray(off, off + n)));
      } catch (err) {
        if (off > 0) return off;
        throw err;
      }
      off += n;
    }
    return off;
  }

  private async writeWhenDrained(task: Task, rest: Uint8Array, written: number): Promise<number> {
    const peer = this.peer;
    let off = 0;
    while (off < rest.byteLength) {
      while (this.outputStopped || (peer && peer.outputFull())) {
        try {
          await sleepOn(task, this.writeWait);
        } catch (err) {
          if (written > 0) return written;
          throw err;
        }
        if (this.hungUp) {
          if (written > 0) return written;
          throw new KError(E.IO);
        }
      }
      const n = peer?.outputRoom ? this.chunkForRoom(rest, off, Math.max(1, peer.outputRoom())) : rest.byteLength - off;
      try {
        this.emit(this.postProcess(rest.subarray(off, off + n)));
      } catch (err) {
        if (written > 0) return written;
        throw err;
      }
      off += n;
      written += n;
    }
    return written;
  }

  private echoInto(out: number[], c: number): void {
    const { lflag, oflag } = this.termios;
    if (!(lflag & A.ECHO)) {
      if (c === 10 && lflag & A.ECHONL && lflag & A.ICANON) {
        if (oflag & A.OPOST && oflag & A.ONLCR) out.push(13, 10);
        else out.push(10);
      }
      return;
    }
    if (c === 10) {
      if (oflag & A.OPOST && oflag & A.ONLCR) out.push(13, 10);
      else out.push(10);
    } else if (c < 32 && c !== 9 && lflag & A.ECHOCTL) {
      out.push(94, c + 64);
    } else if (c === 127 && lflag & A.ECHOCTL) {
      out.push(94, 63);
    } else {
      out.push(c);
    }
  }

  /** Number of screen columns the echo of `c` occupied. */
  private echoWidth(c: number): number {
    if ((c < 32 && c !== 9) || c === 127) return this.termios.lflag & A.ECHOCTL ? 2 : 0;
    if (this.termios.iflag & A.IUTF8 && (c & 0xc0) === 0x80) return 0; // continuation byte
    return 1;
  }

  private eraseCharsInto(out: number[], count: number): void {
    const { lflag } = this.termios;
    if (!(lflag & A.ECHO)) return;
    if (!(lflag & A.ECHOE)) return;
    for (let i = 0; i < count; i++) out.push(8, 32, 8);
  }

  // --- input -------------------------------------------------------------------

  private get inputQueued(): number {
    return this.canonical ? this.linesBytes + this.lineBuf.length : this.raw.length;
  }

  private syncInputCharge(): void {
    const now = this.inputQueued;
    const delta = now - this.inputCharged;
    if (delta !== 0) {
      this.inputCharged = now;
      this.onInputCharge?.(delta);
    }
  }

  /** Room left in the input queue (bytes); Infinity when no inputLimit is set. */
  inputSpace(): number {
    if (this.hungUp) return 0;
    if (this.inputLimit === Infinity) return Infinity;
    if (this.canonical && this.lines.length >= this.inputLimit) return 0;
    return Math.max(0, this.inputLimit - this.inputQueued);
  }

  private canStore(lim: number, eol: boolean): boolean {
    if (lim === Infinity) return true;
    if (this.canonical) {
      if (eol && this.lines.length >= lim) return false;
      // Do not block on an overlong single line before newline: drop extra chars, as Linux n_tty does.
      if (!eol && this.linesBytes === 0 && this.lineBuf.length >= 4095) return true;
      return this.linesBytes + this.lineBuf.length < lim;
    }
    return this.raw.length < lim;
  }

  /** Feeds bytes typed at the terminal through the line discipline. */
  input(data: Uint8Array): void {
    this.feed(data);
  }

  /** Like input(), stopping at inputLimit and returning how many bytes of `data` were accepted. */
  feed(data: Uint8Array): number {
    const t = this.termios;
    const { iflag, lflag, cc } = t;
    const lim = this.inputLimit;
    const echoed: number[] = [];
    const flushEcho = (): void => {
      if (echoed.length === 0) return;
      this.emit(echoed, true);
      echoed.length = 0;
    };
    let wake = false;
    let i = 0;
    for (; i < data.length; i++) {
      if (lim !== Infinity && echoed.length >= INPUT_LIMIT) flushEcho();
      let c = data[i];
      if (iflag & A.ISTRIP) c &= 0x7f;

      if (this.literalNext) {
        if (!this.canStore(lim, false)) break;
        this.literalNext = false;
        this.storeChar(c, echoed);
        wake = wake || !this.canonical;
        continue;
      }

      if (c === 13) {
        if (iflag & A.IGNCR) continue;
        if (iflag & A.ICRNL) c = 10;
      } else if (c === 10 && iflag & A.INLCR) {
        c = 13;
      }

      if (lflag & A.ISIG) {
        let sig = 0;
        if (c === cc[A.VINTR] && c !== 0) sig = A.SIG.INT;
        else if (c === cc[A.VQUIT] && c !== 0) sig = A.SIG.QUIT;
        else if (c === cc[A.VSUSP] && c !== 0) sig = A.SIG.TSTP;
        if (sig) {
          if (!(lflag & A.NOFLSH)) this.flushInput();
          this.echoInto(echoed, c);
          if (lflag & A.ECHO && lflag & A.ICANON) this.echoInto(echoed, 10);
          flushEcho();
          if (this.fgPgid) this.host.signalProcessGroup(this.fgPgid, sig);
          wake = true;
          continue;
        }
      }
      if (iflag & A.IXON && (c === cc[A.VSTOP] || c === cc[A.VSTART]) && c !== 0) continue;

      if (lflag & A.ICANON) {
        if (c === cc[A.VERASE] && c !== 0) {
          this.eraseOne(echoed);
          continue;
        }
        if (c === cc[A.VWERASE] && c !== 0 && lflag & A.IEXTEN) {
          while (this.lineBuf.length && this.lineBuf[this.lineBuf.length - 1] === 32) this.eraseOne(echoed);
          while (this.lineBuf.length && this.lineBuf[this.lineBuf.length - 1] !== 32) this.eraseOne(echoed);
          continue;
        }
        if (c === cc[A.VKILL] && c !== 0) {
          while (this.lineBuf.length) this.eraseOne(echoed);
          continue;
        }
        if (c === cc[A.VLNEXT] && c !== 0 && lflag & A.IEXTEN) {
          this.literalNext = true;
          continue;
        }
        if (c === cc[A.VEOF] && c !== 0) {
          if (lim !== Infinity && this.lines.length >= lim) break;
          // End of file: deliver what has been typed so far (possibly nothing).
          this.lines.push(Uint8Array.from(this.lineBuf));
          this.linesBytes += this.lineBuf.length;
          this.lineBuf = [];
          wake = true;
          continue;
        }
        if (c === 10 || (c === cc[A.VEOL] && c !== 0) || (c === cc[A.VEOL2] && c !== 0)) {
          if (!this.canStore(lim, true)) break;
          this.lineBuf.push(c);
          this.echoInto(echoed, c);
          this.lines.push(Uint8Array.from(this.lineBuf));
          this.linesBytes += this.lineBuf.length;
          this.lineBuf = [];
          wake = true;
          continue;
        }
        if (!this.canStore(lim, false)) break;
        if (this.lineBuf.length < 4095) {
          this.lineBuf.push(c);
          this.echoInto(echoed, c);
        }
      } else {
        if (!this.canStore(lim, false)) break;
        this.raw.push(c);
        this.echoInto(echoed, c);
        wake = true;
      }
    }
    flushEcho();
    this.syncInputCharge();
    if (wake) this.readWait.wake();
    return i;
  }

  private storeChar(c: number, echoed: number[]): void {
    if (this.canonical) {
      if (this.lineBuf.length < 4095) {
        this.lineBuf.push(c);
        this.echoInto(echoed, c);
      }
    } else {
      this.raw.push(c);
      this.echoInto(echoed, c);
    }
  }

  private eraseOne(echoed: number[]): void {
    const buf = this.lineBuf;
    if (buf.length === 0) return;
    let width = 0;
    // Remove one character, which may span several UTF-8 bytes.
    for (;;) {
      const c = buf.pop() as number;
      width += this.echoWidth(c);
      if (!(this.termios.iflag & A.IUTF8) || (c & 0xc0) !== 0x80 || buf.length === 0) break;
    }
    this.eraseCharsInto(echoed, width);
  }

  flushInput(): void {
    this.lineBuf = [];
    this.lines = [];
    this.linesBytes = 0;
    this.raw = [];
    this.syncInputCharge();
    this.inputWait.wake();
  }

  private get inputAvailable(): number {
    return this.canonical ? this.linesBytes : this.raw.length;
  }

  private get readable(): boolean {
    return this.hungUp || (this.canonical ? this.lines.length > 0 : this.raw.length > 0);
  }

  /** Enforces job control: background readers/writers get SIGTTIN/SIGTTOU. */
  private checkBackground(task: Task, sig: number): void {
    const proc = task.proc;
    if (proc.ctty !== this || this.fgPgid === 0 || proc.pgid === this.fgPgid) return;
    if (this.host.signalIgnoredOrBlocked(task, sig)) {
      if (sig === A.SIG.TTIN) throw new KError(E.IO);
      return;
    }
    this.host.signalProcessGroup(proc.pgid, sig);
    throw new KError(E.INTR);
  }

  async read(task: Task | null, len: number, nonblock: boolean): Promise<Uint8Array> {
    if (len === 0) {
      if (task) this.checkBackground(task, A.SIG.TTIN);
      return EMPTY;
    }
    for (;;) {
      if (task) this.checkBackground(task, A.SIG.TTIN);
      if (this.hungUp) return EMPTY;
      if (this.canonical) {
        const line = this.lines[0];
        if (line) {
          if (line.byteLength <= len) {
            this.lines.shift();
            this.linesBytes -= line.byteLength;
            this.syncInputCharge();
            this.inputWait.wake();
            return line;
          }
          this.lines[0] = line.subarray(len);
          this.linesBytes -= len;
          this.syncInputCharge();
          this.inputWait.wake();
          return line.subarray(0, len);
        }
      } else {
        const cc = this.termios.cc;
        const vmin = cc[A.VMIN];
        const vtime = cc[A.VTIME];
        if (this.raw.length > 0) return this.takeRaw(len);
        if (vmin === 0) {
          if (vtime === 0 || nonblock) return EMPTY;
          const timedOut = await sleepOn(task, this.readWait, vtime * 100);
          if (timedOut) return EMPTY;
          continue;
        }
      }
      if (nonblock) throw new KError(E.AGAIN);
      await sleepOn(task, this.readWait);
    }
  }

  private takeRaw(len: number): Uint8Array {
    const n = Math.min(len, this.raw.length);
    const out = Uint8Array.from(this.raw.slice(0, n));
    this.raw = n === this.raw.length ? [] : this.raw.slice(n);
    this.syncInputCharge();
    this.inputWait.wake();
    return out;
  }

  // --- control -----------------------------------------------------------------

  setTermios(next: Termios, flush: boolean): void {
    const wasCanonical = this.canonical;
    this.termios = {
      iflag: next.iflag >>> 0,
      oflag: next.oflag >>> 0,
      cflag: next.cflag >>> 0,
      lflag: next.lflag >>> 0,
      line: next.line & 0xff,
      cc: Uint8Array.from(next.cc).slice(0, A.NCCS_KERNEL),
    };
    if (this.termios.cc.length < A.NCCS_KERNEL) {
      const cc = new Uint8Array(A.NCCS_KERNEL);
      cc.set(this.termios.cc);
      this.termios.cc = cc;
    }
    if (flush) this.flushInput();
    else if (wasCanonical !== this.canonical) {
      // Carry pending input across the mode switch.
      if (this.canonical) {
        this.lineBuf = this.raw;
        this.raw = [];
      } else {
        for (const l of this.lines) for (const b of l) this.raw.push(b);
        for (const b of this.lineBuf) this.raw.push(b);
        this.lines = [];
        this.linesBytes = 0;
        this.lineBuf = [];
      }
      this.syncInputCharge();
      this.inputWait.wake();
    }
    this.readWait.wake();
  }

  resize(cols: number, rows: number): void {
    if (cols === this.winsize.cols && rows === this.winsize.rows) return;
    this.winsize = { ...this.winsize, cols, rows };
    if (this.fgPgid) this.host.signalProcessGroup(this.fgPgid, A.SIG.WINCH);
  }

  /**
   * Hangs up the line, as vhangup() does: pending input is discarded, reads
   * return end of file, writes and ioctls fail with EIO, and the terminal
   * no longer belongs to a session. Signalling the session is the caller's
   * part (see pty.ts).
   */
  hangup(): void {
    this.hungUp = true;
    this.outputStopped = false;
    this.flushInput();
    this.session = 0;
    this.fgPgid = 0;
    this.readWait.wake();
    this.writeWait.wake();
  }

  ioctl(task: Task | null, request: number, arg: KValue): KValue {
    if (this.hungUp) throw new KError(request >>> 0 === A.TIOCSPGRP ? E.NOTTY : E.IO);
    switch (request >>> 0) {
      case A.TCGETS: {
        const t = this.termios;
        return { iflag: t.iflag, oflag: t.oflag, cflag: t.cflag, lflag: t.lflag, line: t.line, cc: t.cc.slice() };
      }
      case A.TCSETS:
      case A.TCSETSW:
      case A.TCSETSF: {
        const t = arg as unknown as Termios;
        if (!t || typeof t !== 'object') throw new KError(E.FAULT);
        this.setTermios(t, request === A.TCSETSF);
        return 0;
      }
      case A.TIOCGWINSZ:
        return { ...this.winsize };
      case A.TIOCSWINSZ: {
        const w = arg as unknown as Winsize;
        if (!w || typeof w !== 'object') throw new KError(E.FAULT);
        const changed = w.rows !== this.winsize.rows || w.cols !== this.winsize.cols;
        this.winsize = { rows: w.rows | 0, cols: w.cols | 0, xpixel: w.xpixel | 0, ypixel: w.ypixel | 0 };
        if (changed && this.fgPgid) this.host.signalProcessGroup(this.fgPgid, A.SIG.WINCH);
        return 0;
      }
      case A.TIOCGPGRP:
        if (task && task.proc.ctty !== this) throw new KError(E.NOTTY);
        return this.fgPgid;
      case A.TIOCSPGRP: {
        if (task && task.proc.ctty !== this) throw new KError(E.NOTTY);
        const pgid = Number(arg);
        if (!(pgid > 0)) throw new KError(E.INVAL);
        this.fgPgid = pgid;
        return 0;
      }
      case A.TIOCGSID:
        if (task && task.proc.ctty !== this) throw new KError(E.NOTTY);
        return this.session;
      case A.TIOCSCTTY: {
        if (!task) throw new KError(E.PERM);
        const proc = task.proc;
        if (proc.sid !== proc.pid) throw new KError(E.PERM);
        if (this.session !== 0 && this.session !== proc.sid) {
          if (!(Number(arg) === 1 && proc.cred.euid === 0)) throw new KError(E.PERM);
        }
        this.session = proc.sid;
        this.fgPgid = proc.pgid;
        proc.ctty = this;
        return 0;
      }
      case A.TIOCNOTTY:
        if (task && task.proc.ctty === this) {
          task.proc.ctty = null;
          if (task.proc.sid === task.proc.pid) {
            this.session = 0;
            this.fgPgid = 0;
          }
        }
        return 0;
      case A.FIONREAD:
        return this.inputAvailable;
      case A.TIOCOUTQ:
        return 0;
      case A.TCFLSH: {
        // TCIFLUSH=0, TCOFLUSH=1, TCIOFLUSH=2
        const q = Number(arg);
        if (q !== 0 && q !== 1 && q !== 2) throw new KError(E.INVAL);
        if (q !== 1) this.flushInput();
        return 0;
      }
      case A.TCSBRK:
        return 0;
      case A.TCXONC: {
        // TCOOFF=0, TCOON=1, TCIOFF=2, TCION=3
        const action = Number(arg);
        if (action === 0) {
          this.outputStopped = true;
        } else if (action === 1) {
          this.outputStopped = false;
          this.writeWait.wake();
        } else if (action === 2 || action === 3) {
          const ch = this.termios.cc[action === 2 ? A.VSTOP : A.VSTART];
          if (ch !== 0) this.emit([ch]);
        } else {
          throw new KError(E.INVAL);
        }
        return 0;
      }
      default:
        throw new KError(E.NOTTY);
    }
  }

  poll(): number {
    if (this.hungUp) return A.POLLIN | A.POLLOUT | A.POLLERR | A.POLLHUP;
    let mask = this.outputStopped || (this.peer && this.peer.outputFull()) ? 0 : A.POLLOUT;
    if (this.readable) mask |= A.POLLIN;
    return mask;
  }
}

/** An open file referring to a terminal. */
export class TtyFile extends File {
  readonly tty: Tty;

  constructor(tty: Tty, flags: number) {
    super(flags);
    if (tty.peer) tty.peer.opening();
    this.tty = tty;
    tty.openFiles++;
  }

  protected anonMode(): number {
    return A.S_IFCHR | 0o620;
  }

  read(task: Task | null, len: number): Promise<Uint8Array> {
    return this.tty.read(task, len, this.nonblock);
  }

  write(task: Task | null, data: Uint8Array): number | Promise<number> {
    return this.tty.write(task, data, this.nonblock);
  }

  ioctl(task: Task | null, request: number, arg: KValue): KValue | Promise<KValue> {
    return this.tty.ioctl(task, request, arg);
  }

  poll(): number {
    return this.tty.poll();
  }

  pollQueues(): WaitQueue[] {
    return [this.tty.readWait, this.tty.writeWait];
  }

  protected release(): void {
    if (--this.tty.openFiles === 0 && this.tty.peer) this.tty.peer.lastClose();
  }

  describe(): string {
    return this.path ? super.describe() : this.tty.name;
  }
}
