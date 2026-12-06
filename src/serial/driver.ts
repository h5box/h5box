// The serial ports' driver (docs/serial.md): each port of the host's that the user granted and that is plugged in
// (port.ts: Web Serial in a browser) is a device of the box, /dev/ttyUSB<n> as a Linux USB serial port is (or
// /dev/rfcomm<n> for a Bluetooth one), with the kernel's own line discipline (kernel/tty.ts) in front of it: the
// "hardware" side of that terminal is the host's port. The host's port is open only while a process has the
// device open, so that other tabs and programs can use it in between.
//
// Loaded when a box's serial ports are first asked for (kernel/serial.ts), as a bundle of its own (serial.js):
// what it needs of the kernel's own classes it is given (SerialKit), it has no copy of them.

import * as A from '../shared/abi.ts';
import type { KValue } from '../shared/codec.ts';
import type { File } from '../kernel/fs/file.ts';
import type { MemDir } from '../kernel/fs/memfs.ts';
import type { SerialKit } from '../kernel/serial.ts';
import type { Task } from '../kernel/task.ts';
import type { Termios, TtyPeer } from '../kernel/tty.ts';
import { lineOf, sameLine, settle } from './line.ts';
import type { HostPort, InputSignals, LineOptions, PortIdentity, SerialHost, SerialPortInfo } from './port.ts';

/** Linux's majors: USB serial ports, and RFCOMM's terminals. */
const USB_MAJOR = 188;
const RFCOMM_MAJOR = 216;
/** Device numbers have 8 bits of minor (kernel/devices.ts). */
const MAX_LINES = 256;
/** dialout, as Debian numbers it: the group of a serial port's node. */
const DIALOUT = 20;
/** Output not taken by the port above which writers wait: what a Linux USB serial driver queues. */
const OUT_LIMIT = 4096;
/** Output not taken below which the line is writable to poll() and select(): Linux's WAKEUP_CHARS. */
const WAKEUP_CHARS = 256;
/** Unread input above which the port is left to wait. */
const IN_LIMIT = 65536;
/** The most handed to the port at once (as much as a Linux USB serial driver queues): TIOCOUTQ goes down as each is taken. */
const CHUNK = 4096;
/**
 * What the host buffers each way (SerialOptions.bufferSize; its default is 255 bytes). What it holds of the output
 * the box does not see: TIOCOUTQ and tcdrain() end where it begins, so it is no more than a Linux driver queues.
 */
const BUFFER = 4096;
/** How long a close waits for what was written to go out: usb-serial's closing_wait, 30 s. */
const CLOSING_WAIT_MS = 30000;
/** tcsendbreak()'s break, ms. */
const BREAK_MS = 250;
/** How often TIOCMIWAIT looks at the lines: Web Serial has no event for them. */
const LINES_MS = 50;
/** How long a write the port does not take (flow control holds it) keeps a change of the line or a close waiting. */
const STOP_MS = 1000;
/** How long, and how often, a scan looks again for the port the page said the user just chose. */
const CHOSEN_MS = 100;
const CHOSEN_TRIES = 20;

const LINE_BITS = A.CBAUD | A.CSIZE | A.CSTOPB | A.PARENB | A.PARODD | A.CRTSCTS;

/** The driver, as the kernel's service calls it. */
export interface SerialDriver {
  /**
   * `ports`: the box's serial ports; `scan`: looks at the host's ports again (the page's requestPort() granted
   * one), with what the page knows of the one chosen: that port, or null.
   */
  call(op: string, args: unknown[]): Promise<unknown>;
  /** Hears the ports each time one comes, goes, or is opened or closed by the box. */
  onChange: ((ports: SerialPortInfo[]) => void) | null;
}

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Whether `p` settles within `ms`. */
const settles = (p: Promise<unknown>, ms: number): Promise<boolean> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    const done = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    p.then(done, done);
  });
const reason = (err: unknown): string => (err instanceof Error ? `${err.name}: ${err.message}` : String(err));
const hex4 = (n: number): string => n.toString(16).padStart(4, '0');

export function install([k, E, KError, Tty, TtyFile, MemFs, sleepOn]: SerialKit, host: SerialHost): SerialDriver {
  const log = (text: string, level = 6): void => k.klog.log(level, text);

  /** The terminal of a line: named as its device, and telling the line when its input was taken. */
  class LineTty extends Tty {
    line!: Line;

    get name(): string {
      return `/dev/${this.line.name}`;
    }

    async read(task: Task | null, len: number, nonblock: boolean): Promise<Uint8Array> {
      const data = await super.read(task, len, nonblock);
      this.line.took();
      return data;
    }

    /**
     * IXON, as Linux's line discipline has it (after ISTRIP): the start character lets what the line sends go on, the
     * stop character stops it, and with IXANY any other lets it go on. The kernel's line discipline takes the two
     * characters out of the input and no more (kernel/tty.ts).
     */
    input(data: Uint8Array): void {
      const { iflag, cc } = this.termios;
      if (iflag & A.IXON) {
        for (let i = 0; i < data.length; i++) {
          const c = iflag & A.ISTRIP ? data[i] & 0x7f : data[i];
          if (c && c === cc[A.VSTART]) this.line.flow(true);
          else if (c && c === cc[A.VSTOP]) this.line.flow(false);
          else if (iflag & A.IXANY) this.line.flow(true);
        }
      }
      super.input(data);
    }
  }

  class LineFile extends TtyFile {
    declare readonly tty: LineTty;

    ioctl(task: Task | null, request: number, arg: KValue): KValue | Promise<KValue> {
      return this.tty.line.ioctl(task, request >>> 0, arg);
    }

    /**
     * As Linux's line discipline writes to a USB serial driver: what fits in what it queues (OUT_LIMIT) goes now, the
     * rest as the port takes it; O_NONBLOCK, a signal or a hangup ends the write with the count written, if any.
     * The kernel's own (no task) goes at once, as to any terminal.
     */
    write(task: Task | null, data: Uint8Array): number | Promise<number> {
      const n = task ? this.room(data, 0) : data.byteLength;
      return n === data.byteLength ? super.write(task, data) : this.writeOn(task!, data.slice(), n);
    }

    /** Each piece through the terminal's write, even an empty one: it fails once hung up, and stops a background writer (TOSTOP). */
    private async writeOn(task: Task, data: Uint8Array, n: number): Promise<number> {
      let done = 0;
      try {
        for (;;) {
          done += await super.write(task, data.subarray(done, done + n));
          if (done === data.byteLength) return done;
          if (this.nonblock) throw new KError(E.AGAIN);
          await sleepOn(task, this.tty.writeWait);
          n = this.room(data, done);
        }
      } catch (err) {
        if (done) return done;
        throw err;
      }
    }

    /** How much of `data` from `at` the line takes now: its output (with OPOST and ONLCR a newline is two) in the room left. */
    private room(data: Uint8Array, at: number): number {
      const line = this.tty.line;
      if (line.outputFull()) return 0;
      const { oflag } = this.tty.termios;
      const nl = oflag & A.OPOST && oflag & A.ONLCR ? 2 : 1;
      let i = at;
      for (let left = OUT_LIMIT - line.unsent(); i < data.length && (left -= data[i] === 10 ? nl : 1) >= 0; ) i++;
      return i - at;
    }

    /** Writable as Linux's line discipline says it of a terminal: with fewer than WAKEUP_CHARS characters still to send. */
    poll(): number {
      const mask = super.poll();
      return !this.tty.hungUp && this.tty.line.unsent() >= WAKEUP_CHARS ? mask & ~A.POLLOUT : mask;
    }
  }

  /** A port of the host's as a device of the box. */
  class Line implements TtyPeer {
    readonly sp: HostPort;
    readonly name: string;
    readonly rdev: number;
    readonly id: PortIdentity;
    readonly tty: LineTty;
    /** Unplugged: its node is gone and its files are hung up; its name is kept until the last of them is closed. */
    gone = false;
    /** The host's port is open. */
    private up = false;
    /** As it was opened, or will be. */
    private opts: LineOptions;
    /** The line's speed: c_ospeed, also while c_cflag says B0. */
    private speed = 9600;
    /** What is done to the host's port, one after the other: open, close, a change of the line, its signals. */
    private turn: Promise<unknown> = Promise.resolve();
    /** open() calls on their way: the port is not closed under them. */
    private starting = 0;
    /** What the port took does not go out (a close of its writer did not end in time): opens fail with EBUSY until it does. */
    private busy = false;
    /** Something was handed to the port since it was opened: hardware flow control may hold it yet. */
    private sent = false;
    private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
    private receiving: Promise<void> | null = null;
    private sending: Promise<void> | null = null;
    /** The port is being closed (to stay closed, or to be opened with another line): nothing more is read or sent. */
    private halt = true;
    /** Lets receive() go on, once input was taken. */
    private kick: (() => void) | null = null;
    /** What the line discipline wrote and the port has not taken yet. */
    private readonly out: Uint8Array[] = [];
    private outBytes = 0;
    /** Bytes of it the port is taking now. */
    private flying = 0;
    /** tcflush() gives up the write the port is taking: done once the port's stream has ended (it then has a new one). */
    private discarding: Promise<void> | null = null;
    /** While input goes through the line discipline: what it writes then is echo. */
    private echoing = false;
    private dtr = false;
    private rts = false;
    /** The input lines as last read, for the counts of their changes. */
    private seen: InputSignals | null = null;
    /** TIOCEXCL. */
    private exclusive = false;
    /** Linux's flow.stopped: the far end said stop (IXON), or a program did (TCOOFF). What is queued waits, and writers. */
    private stopped = false;
    /** Linux's flow.tco_stopped: a program said stop (TCOOFF), which only TCOON undoes. */
    private tcoStopped = false;
    /** Start and stop characters to send ahead of all else (IXOFF, TCIOFF and TCION). */
    private readonly urgent: number[] = [];
    /** IXOFF: the far end was told to stop, as the input was held back. */
    private throttled = false;
    /** struct serial_icounter_struct. */
    private readonly count = { cts: 0, dsr: 0, rng: 0, dcd: 0, rx: 0, tx: 0, frame: 0, overrun: 0, parity: 0, brk: 0, bufOverrun: 0 };

    constructor(sp: HostPort, name: string, rdev: number, id: PortIdentity) {
      this.sp = sp;
      this.name = name;
      this.rdev = rdev;
      this.id = id;
      const tty = (this.tty = new LineTty(rdev & 0xff, k));
      tty.line = this;
      tty.peer = this;
      // As Linux starts a USB serial port (usb-serial's init_termios): tty_std_termios at 9600 8N1, no modem control.
      tty.termios.iflag = A.ICRNL | A.IXON;
      tty.termios.cflag = A.B9600 | A.CS8 | A.CREAD | A.HUPCL | A.CLOCAL;
      tty.winsize = { rows: 0, cols: 0, xpixel: 0, ypixel: 0 };
      tty.onOutput = (data) => this.queue(data);
      this.opts = lineOf(tty.termios.cflag, this.speed);
    }

    info(): SerialPortInfo {
      const { usbVendorId, usbProductId, bluetoothServiceClassId } = this.id;
      return {
        path: this.tty.name,
        ...(usbVendorId === undefined ? {} : { usbVendorId }),
        ...(usbProductId === undefined ? {} : { usbProductId }),
        ...(bluetoothServiceClassId === undefined ? {} : { bluetoothServiceClassId: String(bluetoothServiceClassId) }),
        open: this.tty.openFiles > 0,
      };
    }

    private run<T>(op: () => Promise<T>): Promise<T> {
      const done = this.turn.then(op, op);
      this.turn = done.catch(() => {});
      return done;
    }

    // --- TtyPeer -------------------------------------------------------------------------

    opening(): void {}

    outputFull(): boolean {
      return this.stopped || this.unsent() >= OUT_LIMIT;
    }

    lastClose(): void {
      if (this.gone) return freed(this);
      if (!this.starting) void this.run(() => this.lower());
    }

    // --- the device ----------------------------------------------------------------------

    /** open(): the host's port is opened with the first. EBUSY if it is in use elsewhere (or TIOCEXCL), ENODEV once unplugged. */
    async open(flags: number, task: Task | null): Promise<File> {
      if (this.exclusive && task && task.proc.cred.euid !== 0) throw new KError(E.BUSY);
      this.starting++;
      // A last close waiting for what was written to go out stops waiting: the line stays as it is.
      this.tty.writeWait.wake();
      try {
        await this.waitFor(task, this.run(() => this.raise()));
        // Unplugged while it was opened.
        if (this.gone) throw new KError(E.NODEV);
        const file = new LineFile(this.tty, flags);
        if (task && !(flags & A.O_NOCTTY)) k.maybeAcquireCtty(task.proc, this.tty);
        if (this.tty.openFiles === 1) changed();
        return file;
      } finally {
        // Nobody has it after all (the open failed): what was opened of the port is closed.
        if (!--this.starting && !this.tty.openFiles && !this.gone) void this.run(() => this.lower());
      }
    }

    private async raise(): Promise<void> {
      if (this.gone) throw new KError(E.NODEV);
      if (this.busy) throw new KError(E.BUSY, `${this.name}: what the port took does not go out`);
      // Up already, or the open that asked for it was interrupted.
      if (this.up || !this.starting) return;
      // DTR and RTS go up as a line is opened, unless its speed is B0: then they are as they were left.
      if (this.tty.termios.cflag & A.CBAUD) this.dtr = this.rts = true;
      try {
        await this.reopen(this.opts);
      } catch (err) {
        // InvalidStateError: the page itself has it open; NetworkError: another tab or program has it, or it went.
        log(`${this.name}: cannot open the port: ${reason(err)} (in use by another tab or program?)`, 3);
        throw new KError(E.BUSY, `${this.name}: ${reason(err)}`);
      }
    }

    /** Opens the host's port with `opts` and starts on it, with DTR and RTS as they are to be (opening may raise them). */
    private async reopen(opts: LineOptions): Promise<void> {
      await this.sp.open({ ...opts, bufferSize: BUFFER });
      this.opts = opts;
      this.up = true;
      this.start();
      await this.sp.setSignals({ dataTerminalReady: this.dtr, requestToSend: this.rts }).catch(() => {});
    }

    /** Starts reading and sending on the port just opened. */
    private start(): void {
      this.halt = false;
      this.seen = null;
      this.sent = false;
      // A tcflush() of the stream before is over with it.
      this.discarding = null;
      this.writer = this.sp.writable ? this.sp.writable.getWriter() : null;
      this.receiving = this.receive();
      this.flush();
    }

    /**
     * Stops both: the reader is cancelled, a write the port is taking is waited for (not for long). What the port took
     * then goes out (a close of the writer waits for it), for `limit` ms at most: a close that does not end by then
     * leaves the port busy (it cannot be given up once begun). What hardware flow control holds (CTS down) is given up.
     */
    private async stop(limit: number): Promise<void> {
      this.halt = true;
      this.took();
      const writer = this.writer;
      this.writer = null;
      await this.reader?.cancel().catch(() => {});
      await this.receiving;
      this.receiving = null;
      if (this.sending) await settles(this.sending, STOP_MS);
      if (!writer) return;
      // Still at it, or CTS holds it: what the line discipline queued stays for the next port.
      if (this.sending || (await this.held())) {
        await writer.abort().catch(() => {});
        await this.sending;
        return;
      }
      const closed = writer.close().catch(() => {});
      if (!(await settles(closed, limit))) this.stuck(closed);
    }

    /** Hardware flow control holds what the port took: CTS is down. */
    private async held(): Promise<boolean> {
      return this.opts.flowControl === 'hardware' && !(await this.sp.getSignals().then((s) => s.clearToSend, () => true));
    }

    /** What the port took does not go out (a close of its writer did not end in time): busy until it does. */
    private stuck(closed: Promise<void>): void {
      log(`${this.name}: what the port took does not go out: busy until it does`, 4);
      this.busy = true;
      void closed.then(() =>
        this.run(async () => {
          this.busy = false;
          await this.sp.close().catch(() => {});
          this.up = false;
          // The files still open have it again, with the line it had.
          if (this.tty.openFiles && !this.gone) await this.reopen(this.opts).catch(() => detach(this));
        }),
      );
    }

    /**
     * The last file was closed: what was written goes out (for CLOSING_WAIT_MS at most, and as long as nobody opens
     * it again), DTR and RTS go down (HUPCL), and the host's port is closed.
     */
    private async lower(): Promise<void> {
      const idle = (): boolean => !this.tty.openFiles && !this.starting;
      if (!this.up || !idle()) return;
      const until = performance.now() + CLOSING_WAIT_MS;
      const waiting = (): boolean => idle() && !this.gone && !this.busy && performance.now() < until;
      while (this.unsent() && waiting()) await sleepOn(null, this.tty.writeWait, until - performance.now());
      // What the port took and hardware flow control holds (CTS down) goes out if CTS comes up meanwhile.
      while (this.sent && waiting() && (await this.held())) await sleepOn(null, this.tty.writeWait, LINES_MS);
      // Opened again meanwhile: it stays as it is.
      if (!this.up || !idle()) return;
      // As Linux has a new tty_struct for the next open: not stopped, not throttled.
      this.exclusive = this.stopped = this.tcoStopped = this.throttled = false;
      this.tty.flushInput();
      await this.down(Math.max(until - performance.now(), STOP_MS));
      changed();
    }

    /** Closes the host's port: what it took goes out (`limit` ms at most), then DTR and RTS go down if HUPCL says so. */
    private async down(limit = STOP_MS): Promise<void> {
      if (!this.up) return;
      await this.stop(limit);
      this.clearOut();
      if (this.busy) return;
      if (!this.gone && this.tty.termios.cflag & A.HUPCL) await this.setLines(false, false).catch(() => {});
      await this.sp.close().catch(() => {});
      this.up = false;
    }

    /**
     * The line changed in what a port is opened with: closed, and opened with the new one. False if the port does
     * not take it, or what it took does not go out: then it has the line it had, as a Linux driver keeps what its
     * hardware does.
     */
    private async retune(next: LineOptions): Promise<boolean> {
      const old = this.opts;
      if (!this.up) {
        this.opts = next;
        return true;
      }
      await this.stop(STOP_MS);
      if (this.busy) return false;
      await this.sp.close().catch(() => {});
      this.up = false;
      try {
        await this.reopen(next);
        return true;
      } catch (err) {
        log(`${this.name}: the port does not take ${next.baudRate} baud, ${next.dataBits} data bits, parity ${next.parity}: ${reason(err)}`, 4);
      }
      // Not with the old one either: it is gone, or another program took it in between.
      await this.reopen(old).catch(() => detach(this));
      return false;
    }

    private async setLines(dtr: boolean, rts: boolean): Promise<void> {
      this.dtr = dtr;
      this.rts = rts;
      if (this.up) await this.sp.setSignals({ dataTerminalReady: dtr, requestToSend: rts });
    }

    /** The input lines, counting those that changed since they were last read. */
    private async inputs(): Promise<InputSignals> {
      const now = await this.sp.getSignals();
      const was = this.seen;
      this.seen = now;
      if (was) {
        if (now.clearToSend !== was.clearToSend) this.count.cts++;
        if (now.dataSetReady !== was.dataSetReady) this.count.dsr++;
        if (now.dataCarrierDetect !== was.dataCarrierDetect) this.count.dcd++;
        // As Linux counts the ring indicator: its trailing edge.
        if (was.ringIndicator && !now.ringIndicator) this.count.rng++;
      }
      return now;
    }

    // --- input -----------------------------------------------------------------------------

    private async receive(): Promise<void> {
      const sp = this.sp;
      const tty = this.tty;
      // After a break or an error of the line the port has a new stream; none once it is lost.
      while (!this.halt && sp.readable) {
        const reader = (this.reader = sp.readable.getReader());
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!value?.byteLength) continue;
            this.count.rx += value.byteLength;
            if (tty.termios.cflag & A.CREAD) {
              this.echoing = true;
              try {
                tty.input(value);
              } finally {
                this.echoing = false;
              }
            }
            // The program reads slower than the port brings: the port waits (and what it cannot hold is its overrun).
            while (!this.halt && !tty.hungUp && (tty.ioctl(null, A.FIONREAD, 0) as number) >= IN_LIMIT) {
              this.throttle(true);
              await new Promise<void>((r) => (this.kick = r));
            }
            this.throttle(false);
          }
        } catch (err) {
          this.lineError((err as Error)?.name);
        } finally {
          this.reader = null;
          try {
            reader.releaseLock();
          } catch {
            // Released by its cancel.
          }
        }
      }
      if (!this.halt) detach(this);
    }

    /** Input was taken (a read, a flush): receive() may go on. */
    took(): void {
      const kick = this.kick;
      if (!kick) return;
      this.kick = null;
      kick();
    }

    /** What ended a stream of the port's: a break is delivered as the line discipline is set, the others are counted. */
    private lineError(name: string | undefined): void {
      const tty = this.tty;
      const { iflag, lflag } = tty.termios;
      if (name === 'BreakError') {
        this.count.brk++;
        if (iflag & A.IGNBRK) return;
        if (iflag & A.BRKINT) {
          if (!(lflag & A.NOFLSH)) tty.flushInput();
          if (tty.fgPgid) k.signalProcessGroup(tty.fgPgid, A.SIG.INT);
          return;
        }
        tty.input(iflag & A.PARMRK ? Uint8Array.of(0xff, 0, 0) : Uint8Array.of(0));
      } else if (name === 'FramingError') this.count.frame++;
      else if (name === 'ParityError') this.count.parity++;
      else if (name === 'BufferOverrunError') this.count.bufOverrun++;
    }

    // --- output ----------------------------------------------------------------------------

    /** What the line discipline writes: a program's, or the echo of what came in. */
    private queue(data: Uint8Array): void {
      // Echo with no room is dropped, as Linux drops it: a port that takes nothing must not grow the queue.
      if (this.gone || (this.echoing && this.unsent() >= OUT_LIMIT)) return;
      this.out.push(data);
      this.outBytes += data.byteLength;
      this.flush();
    }

    /** Whether there is something to hand the port now. */
    private due(): boolean {
      return !this.halt && (this.urgent.length > 0 || (this.out.length > 0 && !this.stopped));
    }

    private flush(): void {
      if (this.sending || !this.writer || !this.due()) return;
      this.sending = this.send(this.writer);
    }

    /** Hands the port what is queued, a chunk at a time, until nothing is due. One at a time (flush()). */
    private async send(writer: WritableStreamDefaultWriter<Uint8Array>): Promise<void> {
      try {
        while (this.due()) {
          let chunk: Uint8Array;
          if (this.urgent.length) chunk = Uint8Array.from(this.urgent.splice(0));
          else {
            // What was queued meanwhile (an echo a byte at a time, small writes) goes as one.
            chunk = new Uint8Array(Math.min(this.outBytes, CHUNK));
            for (let at = 0; at < chunk.byteLength; ) {
              const piece = this.out[0];
              const n = Math.min(piece.byteLength, chunk.byteLength - at);
              chunk.set(piece.subarray(0, n), at);
              at += n;
              if (n < piece.byteLength) this.out[0] = piece.subarray(n);
              else this.out.shift();
            }
            this.outBytes -= chunk.byteLength;
            this.flying = chunk.byteLength;
          }
          let failed = false;
          try {
            await writer.write(chunk);
            this.count.tx += chunk.byteLength;
            this.sent = true;
          } catch {
            failed = true;
          }
          this.flying = 0;
          if (this.halt) return;
          const discarding = this.discarding;
          if (discarding || failed) {
            // The stream ended: given up by tcflush(), or in an error of its own, which takes what was queued with it.
            // A port that is still there has a new one; else it is lost.
            this.discarding = null;
            if (discarding) await discarding;
            else this.clearOut();
            if (this.halt) return;
            const next = this.sp.writable ? this.sp.writable.getWriter() : null;
            this.writer = next;
            if (!next) {
              detach(this);
              return;
            }
            writer = next;
          }
          this.tty.writeWait.wake();
        }
      } finally {
        // In the same turn as the loop ends: the writer its last chunk woke queues its next right after, and that
        // must find no pump running to start one.
        this.sending = null;
      }
    }

    /** What was written and the port has not taken: TIOCOUTQ. */
    unsent(): number {
      return this.outBytes + this.flying;
    }

    /** Linux's stop_tty() (`go` false) and start_tty(), which leaves a program's TCOOFF as it is. */
    flow(go: boolean): void {
      if (this.stopped === !go || (go && this.tcoStopped)) return;
      this.stopped = !go;
      if (!go) return;
      this.tty.writeWait.wake();
      this.flush();
    }

    /** IXOFF: tells the far end to stop while the input is held back (`hold`), and to go on after. */
    private throttle(hold: boolean): void {
      const { iflag, cc } = this.tty.termios;
      if (hold === this.throttled) return;
      this.throttled = hold;
      const c = cc[hold ? A.VSTOP : A.VSTART];
      if (!(iflag & A.IXOFF) || !c) return;
      this.urgent.push(c);
      this.flush();
    }

    /** Drops what is queued; `flying`: also what the port is taking now (tcflush(): its stream is given up, the port makes a new one). */
    private clearOut(flying = false): void {
      this.out.length = 0;
      this.outBytes = 0;
      if (flying && this.flying && this.writer && !this.halt && !this.discarding) {
        this.discarding = this.writer.abort().catch(() => {});
        this.flying = 0;
      }
      this.tty.writeWait.wake();
    }

    /** tcdrain(): until the port took all that was written. */
    private async drain(task: Task | null): Promise<void> {
      while (this.unsent() && !this.tty.hungUp) await sleepOn(task, this.tty.writeWait);
      this.alive();
    }

    private alive(): void {
      if (this.tty.hungUp) throw new KError(E.IO);
    }

    /** Waits for `p` as `task` sleeps: a signal ends the wait (EINTR), and what `p` does goes on. */
    private async waitFor<T>(task: Task | null, p: Promise<T>): Promise<T> {
      let done = false;
      const end = (): void => {
        done = true;
        this.tty.writeWait.wake();
      };
      p.then(end, end);
      while (!done) await sleepOn(task, this.tty.writeWait);
      return p;
    }

    /** A step on the host's port for a program: after those before it; EIO if the port fails it or went meanwhile. */
    private async step<T>(task: Task | null, op: () => Promise<T>): Promise<T> {
      let result: T;
      try {
        result = await this.waitFor(task, this.run(op));
      } catch (err) {
        throw err instanceof KError ? err : new KError(E.IO, `${this.name}: ${reason(err)}`);
      }
      this.alive();
      return result;
    }

    // --- ioctl -----------------------------------------------------------------------------

    ioctl(task: Task | null, req: number, arg: KValue): KValue | Promise<KValue> {
      const tty = this.tty;
      // Hung up: EIO, as the terminal says it.
      if (tty.hungUp) return tty.ioctl(task, req, arg);
      const n = Number(arg ?? 0);
      switch (req) {
        case A.TCGETS2: {
          // c_ospeed is 0 at B0, as Linux has it.
          const speed = tty.termios.cflag & A.CBAUD ? this.speed : 0;
          return { ...(tty.ioctl(task, A.TCGETS, 0) as object), ospeed: speed } as unknown as KValue;
        }
        case A.TCSETS:
        case A.TCSETSW:
        case A.TCSETSF:
          return this.setTermios(task, arg, undefined, req !== A.TCSETS, req === A.TCSETSF);
        case A.TCSETS2:
        case A.TCSETSW2:
        case A.TCSETSF2:
          return this.setTermios(task, arg, Number((arg as { ospeed?: number } | null)?.ospeed), req !== A.TCSETS2, req === A.TCSETSF2);
        case A.TIOCMGET:
          return this.step(task, () => this.inputs()).then(
            (s) =>
              (this.dtr ? A.TIOCM_DTR : 0) |
              (this.rts ? A.TIOCM_RTS : 0) |
              (s.clearToSend ? A.TIOCM_CTS : 0) |
              (s.dataCarrierDetect ? A.TIOCM_CAR : 0) |
              (s.ringIndicator ? A.TIOCM_RNG : 0) |
              (s.dataSetReady ? A.TIOCM_DSR : 0),
          );
        case A.TIOCMSET:
        case A.TIOCMBIS:
        case A.TIOCMBIC: {
          // DTR and RTS in one step, as one call asked: a program's sleep between two calls is the time between them.
          const on = (bit: number, now: boolean): boolean => (req === A.TIOCMSET ? (n & bit) !== 0 : n & bit ? req === A.TIOCMBIS : now);
          return this.step(task, () => this.setLines(on(A.TIOCM_DTR, this.dtr), on(A.TIOCM_RTS, this.rts))).then(() => 0);
        }
        case A.TIOCSBRK:
        case A.TIOCCBRK:
          return this.step(task, () => this.sp.setSignals({ break: req === A.TIOCSBRK })).then(() => 0);
        case A.TCSBRK:
          // tcdrain() is TCSBRK with an argument; without one, a break once what was written is sent.
          return this.drain(task).then(() => (n ? 0 : this.sendBreak(task, BREAK_MS)));
        case A.TCSBRKP:
          return this.drain(task).then(() => this.sendBreak(task, n ? n * 100 : BREAK_MS));
        case A.TIOCOUTQ:
          return this.unsent();
        case A.TCFLSH: {
          const r = tty.ioctl(task, req, arg);
          if (n === 1 || n === 2) this.clearOut(true);
          this.took();
          return r;
        }
        case A.TCXONC:
          // TCOOFF and TCOON: a program's own stop (tco_stopped); TCIOFF and TCION send the character at once.
          if (n === 0) this.stopped = this.tcoStopped = true;
          else if (n === 1) {
            if (this.tcoStopped) {
              this.tcoStopped = false;
              this.flow(true);
            }
          } else if (n === 2 || n === 3) {
            const c = tty.termios.cc[n === 2 ? A.VSTOP : A.VSTART];
            if (c) this.urgent.push(c);
            this.flush();
          } else throw new KError(E.INVAL);
          return 0;
        case A.TIOCEXCL:
        case A.TIOCNXCL:
          this.exclusive = req === A.TIOCEXCL;
          return 0;
        case A.TIOCGICOUNT: {
          // The ints of struct serial_icounter_struct, in its order: 11 counts, 9 reserved.
          const c = this.count;
          return [c.cts, c.dsr, c.rng, c.dcd, c.rx, c.tx, c.frame, c.overrun, c.parity, c.brk, c.bufOverrun, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        }
        case A.TIOCMIWAIT:
          return this.linesChange(task, n);
        default:
          return tty.ioctl(task, req, arg);
      }
    }

    /**
     * tcsetattr(), in Linux 6.6's order: what was written is waited for (TCSETSW, TCSETSF), the input is dropped
     * (TCSETSF), and the line discipline has the new settings; then the port is opened anew if the speed, the framing
     * or the flow control changed, in turn with what else is done to it. A program reads back what the line then is.
     */
    private async setTermios(task: Task | null, arg: KValue, other: number | undefined, wait: boolean, flush: boolean): Promise<KValue> {
      const t = arg as unknown as Termios | null;
      if (!t || typeof t !== 'object') throw new KError(E.FAULT);
      if (wait) await this.drain(task);
      const tty = this.tty;
      const asked = settle(t.cflag >>> 0, other ?? this.speed, tty.termios.cflag, this.speed);
      tty.setTermios({ ...t, cflag: ((asked.cflag & ~LINE_BITS) | (tty.termios.cflag & LINE_BITS)) >>> 0 }, flush);
      // IXON turned off: what the far end stopped goes on (Linux's n_tty_set_termios()).
      if (!(t.iflag & A.IXON)) this.flow(true);
      this.took();
      await this.step(task, () => this.setLine(asked.cflag, asked.speed));
      return 0;
    }

    /** The line's part of a tcsetattr(): kept as it was if the port does not take it. */
    private async setLine(cflag: number, speed: number): Promise<void> {
      const before = this.tty.termios.cflag;
      if (!sameLine(lineOf(cflag, speed), this.opts) && !(await this.retune(lineOf(cflag, speed)))) {
        cflag = before;
        speed = this.speed;
      }
      this.speed = speed;
      // The line discipline's own may have changed meanwhile.
      this.tty.termios.cflag = ((this.tty.termios.cflag & ~LINE_BITS) | (cflag & LINE_BITS)) >>> 0;
      // B0 hangs up (DTR and RTS go down); leaving it raises them.
      const on = (cflag & A.CBAUD) !== 0;
      if (on !== ((before & A.CBAUD) !== 0)) await this.setLines(on, on);
    }

    private async sendBreak(task: Task | null, ms: number): Promise<number> {
      await this.step(task, () => this.sp.setSignals({ break: true }));
      try {
        const until = performance.now() + ms;
        for (let left = ms; left > 0 && !this.tty.hungUp; left = until - performance.now()) await sleepOn(task, this.tty.writeWait, left);
      } finally {
        await this.run(() => this.sp.setSignals({ break: false })).catch(() => {});
      }
      // Unplugged meanwhile.
      this.alive();
      return 0;
    }

    /** TIOCMIWAIT: until one of the input lines in `mask` changes. */
    private async linesChange(task: Task | null, mask: number): Promise<number> {
      let was = await this.step(task, () => this.inputs());
      for (;;) {
        await sleepOn(task, this.tty.writeWait, LINES_MS);
        const now = await this.step(task, () => this.inputs());
        if (
          (mask & A.TIOCM_CTS && now.clearToSend !== was.clearToSend) ||
          (mask & A.TIOCM_DSR && now.dataSetReady !== was.dataSetReady) ||
          (mask & A.TIOCM_CAR && now.dataCarrierDetect !== was.dataCarrierDetect) ||
          (mask & A.TIOCM_RNG && now.ringIndicator !== was.ringIndicator)
        )
          return 0;
        was = now;
      }
    }

    // --- unplugged ---------------------------------------------------------------------------

    /** As a terminal hangs up (pty.ts): its files read end of file and fail writes and ioctls with EIO, its session hears SIGHUP. */
    hangup(): void {
      const tty = this.tty;
      const leader = tty.session ? k.procs.get(tty.session) : undefined;
      const signalled = leader?.ctty === tty ? leader : undefined;
      tty.hangup();
      for (const p of k.procs.values()) if (p.ctty === tty) p.ctty = null;
      if (signalled) {
        k.sendSignal(signalled, A.SIG.HUP);
        k.sendSignal(signalled, A.SIG.CONT);
      }
      this.out.length = 0;
      this.outBytes = 0;
      void this.run(() => this.down());
    }
  }

  // --- the box's ports ---------------------------------------------------------------------------

  /** The ports that are plugged in, as they came. */
  const lines: Line[] = [];
  /** Device names in use: of these, and of unplugged ones a process still has open (as Linux keeps the number). */
  const held = new Set<string>();
  const driver: SerialDriver = { call, onChange: null };

  function changed(): void {
    driver.onChange?.(lines.map((l) => l.info()));
  }

  function freed(line: Line): void {
    held.delete(line.name);
  }

  // --- sysfs: what pyserial's list_ports (and so mpremote, esptool) reads of a USB serial port ---------------
  let sys: MemDir | null | undefined;
  /** /sys, mounted with the first port (nothing if the box has something there already). */
  function sysfs(): MemDir | null {
    if (sys !== undefined) return sys;
    sys = null;
    try {
      k.mkdirp('/sys');
      if (!k.vfs.listMounts().some((m) => m.path === '/sys')) {
        const sb = new MemFs(k, 'sysfs');
        k.vfs.mount('/sys', sb);
        sys = sb.root as MemDir;
      }
    } catch {
      // A box without it: list_ports then shows the device without its ids.
    }
    return sys;
  }
  /** The directory at `path` under `dir`, made as needed. */
  const into = (dir: MemDir, path: string): MemDir => path.split('/').reduce((d, name) => (d.lookup(name) ?? d.mkdir(name, 0o755, k.hostCred)) as MemDir, dir);
  const text = (dir: MemDir, name: string, value: string): void => {
    const f = dir.create(name, 0o444, k.hostCred) as unknown as { setContents(bytes: Uint8Array): void };
    f.setContents(new TextEncoder().encode(value + '\n'));
  };
  /** Removes `name` of `dir` with all below it. */
  function remove(dir: MemDir, name: string): void {
    const node = dir.lookup(name);
    if (!node) return;
    if (!node.isDir) return dir.unlink(name);
    for (const child of [...(node as MemDir).entries.keys()]) remove(node as MemDir, child);
    dir.rmdir(name);
  }
  /**
   * Where a USB device of the box is on its one bus, by the number of its port; null for a port that is not one (no
   * USB ids): an rfcomm<n> has the minor of a ttyUSB<n>.
   */
  const usbPath = ({ id, rdev }: Line): string | null =>
    id.usbVendorId === undefined || id.usbProductId === undefined ? null : `1-${(rdev & 0xff) + 1}`;
  function sysAdd(line: Line): void {
    const root = sysfs();
    const usb = usbPath(line);
    if (!root || !usb) return;
    const device = into(root, `devices/usb1/${usb}`);
    text(device, 'idVendor', hex4(line.id.usbVendorId!));
    text(device, 'idProduct', hex4(line.id.usbProductId!));
    text(device, 'bNumInterfaces', ' 1');
    into(root, 'bus/usb-serial');
    into(device, `${usb}:1.0/${line.name}`).symlink('subsystem', '../../../../../bus/usb-serial', k.hostCred);
    into(root, `class/tty/${line.name}`).symlink('device', `../../../devices/usb1/${usb}/${usb}:1.0/${line.name}`, k.hostCred);
  }
  function sysRemove(line: Line): void {
    const usb = usbPath(line);
    if (!sys || !usb) return;
    remove(into(sys, 'class/tty'), line.name);
    remove(into(sys, 'devices/usb1'), usb);
  }

  function attach(sp: HostPort): void {
    const id = sp.getInfo();
    const bluetooth = id.bluetoothServiceClassId !== undefined;
    const prefix = bluetooth ? 'rfcomm' : 'ttyUSB';
    const dev = k.devfs.root;
    let n = 0;
    while (held.has(prefix + n) || dev.lookup(prefix + n)) n++;
    if (n >= MAX_LINES) return log(`serial: no number left for another ${prefix}`, 4);
    const name = prefix + n;
    const rdev = (((bluetooth ? RFCOMM_MAJOR : USB_MAJOR) << 8) | n) >>> 0;
    const line = new Line(sp, name, rdev, id);
    held.add(name);
    lines.push(line);
    // crw-rw---- root dialout, as udev leaves a serial port.
    dev.mknod(name, A.S_IFCHR | 0o660, rdev, k.hostCred).gid = DIALOUT;
    k.devices.set(rdev, (_inode, flags, task) => line.open(flags, task));
    try {
      sysAdd(line);
    } catch {
      // Its ids are then not in /sys.
    }
    const usb = usbPath(line);
    if (bluetooth) log(`rfcomm: Bluetooth serial port (service ${id.bluetoothServiceClassId}) now attached to ${name}`);
    else if (usb) {
      log(`usb ${usb}: New USB device found, idVendor=${hex4(id.usbVendorId!)}, idProduct=${hex4(id.usbProductId!)}`);
      log(`usb ${usb}: webserial converter now attached to ${name}`);
    } else log(`webserial: serial port now attached to ${name}`);
    changed();
  }

  /**
   * Unplugged: as the host says (disconnect), or as the port's stream says it is lost, a moment before the host does.
   * A port the host still lists then is not looked for again at once: it comes back as new with the next scan.
   */
  function detach(line: Line): void {
    const i = lines.indexOf(line);
    if (i < 0) return;
    lines.splice(i, 1);
    line.gone = true;
    const dev = k.devfs.root;
    if (dev.lookup(line.name)?.rdev === line.rdev) dev.unlink(line.name);
    k.devices.delete(line.rdev);
    try {
      sysRemove(line);
    } catch {
      // Nothing of it was there.
    }
    const usb = usbPath(line);
    if (usb) log(`usb ${usb}: USB disconnect`);
    log(`webserial ${line.name}: converter now disconnected from ${line.name}`);
    line.hangup();
    if (!line.tty.openFiles) freed(line);
    changed();
  }

  let scanning: Promise<void> = Promise.resolve();
  /** Looks at the host's ports: those that went are unplugged, those that came get a device. One at a time. */
  function scan(): Promise<void> {
    const once = async (): Promise<void> => {
      let ports: HostPort[];
      try {
        ports = await host.getPorts();
      } catch (err) {
        // A frame without allow="serial" (SecurityError).
        throw new KError(E.ACCES, `serial: ${reason(err)}`);
      }
      for (const line of [...lines]) if (!ports.includes(line.sp)) detach(line);
      for (const sp of ports) if (!lines.some((l) => l.sp === sp)) attach(sp);
    };
    const done = scanning.then(once, once);
    scanning = done.catch(() => {});
    return done;
  }

  const onConnect = (): void => void scan().catch(() => {});
  const onDisconnect = (ev: { target?: unknown }): void => {
    const line = lines.find((l) => l.sp === ev.target);
    if (line) detach(line);
    void scan().catch(() => {});
  };
  host.addEventListener('connect', onConnect);
  host.addEventListener('disconnect', onDisconnect);
  k.stopped.addEventListener('abort', () => {
    host.removeEventListener('connect', onConnect);
    host.removeEventListener('disconnect', onDisconnect);
    // The kernel's processes are gone: the host's ports are closed for others to use.
    for (const line of [...lines]) detach(line);
  });
  const ready = scan();

  async function call(op: string, args: unknown[]): Promise<unknown> {
    await ready.catch(() => {});
    if (op === 'ports') {
      await scan();
      return lines.map((l) => l.info());
    }
    if (op !== 'scan') throw new KError(E.INVAL, `serial: no ${op}`);
    // The page's requestPort() resolved: the port it granted is among the host's now, or in a moment.
    const chosen = (args[0] ?? null) as PortIdentity | null;
    const is = (l: Line): boolean => !chosen || (l.id.usbVendorId === chosen.usbVendorId && l.id.usbProductId === chosen.usbProductId);
    const before = new Set(lines);
    for (let tries = 0; ; tries++) {
      await scan();
      const added = lines.filter((l) => !before.has(l));
      const last = !chosen || tries >= CHOSEN_TRIES;
      // The new one; once it had its time to come, one the box has already that is the same device (chosen again).
      const line = added.find(is) ?? added[0] ?? (last ? [...lines].reverse().find(is) : undefined);
      if (line || last) return line ? line.info() : null;
      await pause(CHOSEN_MS);
    }
  }

  return driver;
}
