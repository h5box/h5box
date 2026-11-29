// The kernel log (Linux's printk ring buffer): what dmesg reads through
// syslog(2), what /dev/kmsg streams record by record and what /proc/kmsg
// drains. The kernel's own diagnostics are fed into it (see logToKernel), and
// programs can add records by writing /dev/kmsg.

import {
  O_ACCMODE,
  O_RDONLY,
  POLLERR,
  POLLIN,
  POLLPRI,
  POLLRDNORM,
  S_IFCHR,
  SEEK_CUR,
  SEEK_DATA,
  SEEK_END,
  SEEK_SET,
} from '../shared/abi.ts';
import { hostNow } from '../shared/channel.ts';
import { utf8Decode } from '../shared/codec.ts';
import { E, KError } from '../shared/errno.ts';
import { File } from './fs/file.ts';
import type { Platform } from './platform.ts';
import type { Task } from './task.ts';
import { WaitQueue, sleepOn } from './wait.ts';

/** Size of the log buffer (CONFIG_LOG_BUF_SHIFT=17), as SYSLOG_ACTION_SIZE_BUFFER reports it. */
export const LOG_BUF_LEN = 128 * 1024;
/** Bytes a record costs in the buffer besides its text (Linux's struct printk_info, roughly). */
const RECORD_OVERHEAD = 32;
/** Longest record text; Linux truncates at about 1 KiB too. */
const MAX_TEXT = 1024;

export const KERN_ERR = 3;
export const KERN_WARNING = 4;
export const KERN_NOTICE = 5;
export const KERN_INFO = 6;
export const KERN_DEBUG = 7;
/** Records written to /dev/kmsg without a facility are user-level messages. */
const LOG_USER = 1;
/** default_message_loglevel: the level of a /dev/kmsg write without a <N> prefix. */
const DEFAULT_MESSAGE_LEVEL = KERN_WARNING;

interface LogRecord {
  seq: number;
  level: number;
  facility: number;
  /** Microseconds since boot. */
  usec: number;
  text: string;
}

const encoder = new TextEncoder();

export class KernelLog {
  private records: LogRecord[] = [];
  private used = 0;
  private nextSeq = 0;
  /** syslog(2) SYSLOG_ACTION_READ and /proc/kmsg: next record, and bytes of it already read. */
  private readSeq = 0;
  private readPartial = 0;
  /** Where SYSLOG_ACTION_CLEAR left the log: reads of "everything" start here. */
  private clearSeq = 0;
  /** console_loglevel: messages more urgent than this would go to the console. */
  consoleLevel = 7;
  /** Woken whenever a record is added. */
  readonly wait = new WaitQueue();
  private readonly bootTime: number;

  constructor(bootTime: number) {
    this.bootTime = bootTime;
  }

  /** Sequence number of the oldest record still held. */
  get firstSeq(): number {
    return this.records.length > 0 ? this.records[0].seq : this.nextSeq;
  }

  get endSeq(): number {
    return this.nextSeq;
  }

  get clearPosition(): number {
    return this.clearSeq;
  }

  /** Adds a message; several lines become several records. */
  log(level: number, message: string, facility = 0): void {
    const usec = Math.max(0, Math.round((hostNow() - this.bootTime) * 1000));
    for (const line of message.replace(/\n+$/, '').split('\n')) {
      const text = line.length > MAX_TEXT ? line.slice(0, MAX_TEXT) : line;
      this.records.push({ seq: this.nextSeq++, level: level & 7, facility: facility & 0xff, usec, text });
      this.used += text.length + RECORD_OVERHEAD;
    }
    while (this.used > LOG_BUF_LEN && this.records.length > 1) {
      const old = this.records.shift() as LogRecord;
      this.used -= old.text.length + RECORD_OVERHEAD;
    }
    this.wait.wake();
  }

  private at(seq: number): LogRecord | undefined {
    return this.records[seq - this.firstSeq];
  }

  /** A record as syslog(2) and /proc/kmsg show it: "<6>[    1.234567] text\n". */
  private syslogLine(r: LogRecord): string {
    const sec = Math.floor(r.usec / 1e6);
    const frac = String(r.usec % 1e6).padStart(6, '0');
    return `<${(r.facility << 3) | r.level}>[${String(sec).padStart(5)}.${frac}] ${r.text}\n`;
  }

  /** A record as /dev/kmsg shows it: "6,12,1234567,-;text\n". */
  kmsgLine(seq: number): string | null {
    const r = this.at(seq);
    if (!r) return null;
    const text = r.text.replace(/[\x00-\x08\x0b-\x1f\x7f\\]/g, (c) => '\\x' + c.charCodeAt(0).toString(16).padStart(2, '0'));
    return `${(r.facility << 3) | r.level},${r.seq},${r.usec},-;${text}\n`;
  }

  // --- syslog(2) ------------------------------------------------------------------

  /** SYSLOG_ACTION_READ_ALL: the most recent whole records that fit in `len` bytes. */
  readAll(len: number, clear: boolean): Uint8Array {
    const from = Math.max(this.clearSeq, this.firstSeq);
    const lines: Uint8Array[] = [];
    let total = 0;
    for (let seq = this.nextSeq - 1; seq >= from; seq--) {
      const line = encoder.encode(this.syslogLine(this.at(seq) as LogRecord));
      if (total + line.byteLength > len) break;
      lines.push(line);
      total += line.byteLength;
    }
    if (clear) this.clearSeq = this.nextSeq;
    const out = new Uint8Array(total);
    let off = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      out.set(lines[i], off);
      off += lines[i].byteLength;
    }
    return out;
  }

  clear(): void {
    this.clearSeq = this.nextSeq;
  }

  /** Bytes SYSLOG_ACTION_READ would return now. */
  unreadBytes(): number {
    this.skipLost();
    let n = -this.readPartial;
    for (let seq = this.readSeq; seq < this.nextSeq; seq++) n += encoder.encode(this.syslogLine(this.at(seq) as LogRecord)).byteLength;
    return Math.max(0, n);
  }

  private skipLost(): void {
    if (this.readSeq < this.firstSeq) {
      this.readSeq = this.firstSeq;
      this.readPartial = 0;
    }
  }

  /** SYSLOG_ACTION_READ: takes up to `len` unread bytes, waiting for some if there are none. */
  async read(task: Task | null, len: number, nonblock: boolean): Promise<Uint8Array> {
    if (len <= 0) return new Uint8Array(0);
    for (;;) {
      this.skipLost();
      if (this.readSeq < this.nextSeq) break;
      if (nonblock) throw new KError(E.AGAIN);
      await sleepOn(task, this.wait);
    }
    const parts: Uint8Array[] = [];
    let total = 0;
    while (this.readSeq < this.nextSeq && total < len) {
      const line = encoder.encode(this.syslogLine(this.at(this.readSeq) as LogRecord)).subarray(this.readPartial);
      const take = Math.min(line.byteLength, len - total);
      parts.push(line.subarray(0, take));
      total += take;
      if (take === line.byteLength) {
        this.readSeq++;
        this.readPartial = 0;
      } else {
        this.readPartial += take;
      }
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.byteLength;
    }
    return out;
  }

  hasUnread(): boolean {
    this.skipLost();
    return this.readSeq < this.nextSeq;
  }

  // --- files --------------------------------------------------------------------

  /** Opens /dev/kmsg. */
  openKmsg(flags: number): File {
    return new KmsgFile(this, flags);
  }

  /** Opens /proc/kmsg: a destructive reader of the syslog(2) position. */
  openProcKmsg(flags: number): File {
    if ((flags & O_ACCMODE) !== O_RDONLY) throw new KError(E.ACCES);
    return new ProcKmsgFile(this, flags);
  }

  /** Parses a /dev/kmsg write: an optional "<N>" prefix, then the text. */
  write(data: Uint8Array): void {
    let text = utf8Decode(data);
    let level = DEFAULT_MESSAGE_LEVEL;
    let facility = LOG_USER;
    const m = /^<(\d+)>/.exec(text);
    if (m) {
      const pri = Number(m[1]);
      level = pri & 7;
      if (pri >> 3) facility = pri >> 3;
      text = text.slice(m[0].length);
    }
    this.log(level, text, facility);
  }
}

/** /dev/kmsg: one record per read, each reader with its own position. */
class KmsgFile extends File {
  private readonly klog: KernelLog;
  private seq: number;

  constructor(klog: KernelLog, flags: number) {
    super(flags);
    this.klog = klog;
    this.seq = klog.firstSeq;
  }

  async read(task: Task | null, len: number): Promise<Uint8Array> {
    if (!this.readable) throw new KError(E.BADF);
    for (;;) {
      if (this.seq < this.klog.firstSeq) {
        // Records were overwritten before this reader got to them.
        this.seq = this.klog.firstSeq;
        throw new KError(E.PIPE);
      }
      const line = this.klog.kmsgLine(this.seq);
      if (line !== null) {
        const bytes = encoder.encode(line);
        if (bytes.byteLength > len) throw new KError(E.INVAL);
        this.seq++;
        return bytes;
      }
      if (this.nonblock) throw new KError(E.AGAIN);
      await sleepOn(task, this.klog.wait);
    }
  }

  write(_task: Task | null, data: Uint8Array): number {
    if (!this.writable) throw new KError(E.BADF);
    this.klog.write(data);
    return data.byteLength;
  }

  seek(offset: number, whence: number): number {
    if (offset !== 0) throw new KError(E.SPIPE);
    if (whence === SEEK_SET) this.seq = this.klog.firstSeq;
    else if (whence === SEEK_DATA) this.seq = Math.max(this.klog.firstSeq, this.klog.clearPosition);
    else if (whence === SEEK_END) this.seq = this.klog.endSeq;
    else if (whence !== SEEK_CUR) throw new KError(E.INVAL);
    return 0;
  }

  poll(): number {
    if (this.seq < this.klog.firstSeq) return POLLIN | POLLRDNORM | POLLERR | POLLPRI;
    return this.seq < this.klog.endSeq ? POLLIN | POLLRDNORM : 0;
  }

  pollQueues(): WaitQueue[] {
    return [this.klog.wait];
  }

  protected anonMode(): number {
    return S_IFCHR | 0o644;
  }
}

/** /proc/kmsg: reads drain the log, as SYSLOG_ACTION_READ does. */
class ProcKmsgFile extends File {
  private readonly klog: KernelLog;

  constructor(klog: KernelLog, flags: number) {
    super(flags);
    this.klog = klog;
  }

  read(task: Task | null, len: number): Promise<Uint8Array> {
    return this.klog.read(task, len, this.nonblock);
  }

  poll(): number {
    return this.klog.hasUnread() ? POLLIN | POLLRDNORM : 0;
  }

  pollQueues(): WaitQueue[] {
    return [this.klog.wait];
  }
}

const LEVELS = { error: KERN_ERR, warn: KERN_WARNING, info: KERN_INFO } as const;

/** Wraps a platform so that the kernel's diagnostics also go to the kernel log. */
export function logToKernel(platform: Platform, klog: KernelLog): Platform {
  // Everything but log() stays the platform's own, optional members included.
  return {
    ...platform,
    log: (level, message) => {
      if (level !== 'debug') klog.log(LEVELS[level], message);
      platform.log(level, message);
    },
  };
}
