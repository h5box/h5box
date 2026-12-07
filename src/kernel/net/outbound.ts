// The box's end of a TCP connection to a host outside the box, made through
// the network backend (backend.ts). The socket owns the receive buffer and
// the semantics; this object moves bytes between that buffer and the
// backend's connection and keeps the flow control honest.

import { E } from '../../shared/errno.ts';
import type { Pipe } from '../pipe.ts';
import { netErrorCode, type NetBackend, type NetConnection, type NetSink } from './backend.ts';

/** The errno for an error code a backend reported. */
export function errnoOf(code: string, fallback: number): number {
  const n = (E as Record<string, number>)[code.slice(1)];
  return typeof n === 'number' ? n : fallback;
}

export class Outbound implements NetSink {
  /** 'connecting' until the backend answers, 'open' while the connection lasts, then 'closed'. */
  phase: 'connecting' | 'open' | 'closed' = 'connecting';
  /** The remote host closed the open connection in order (no error): TCP's CLOSE_WAIT, as far as the box can tell. */
  orderly = false;
  /** An errno to report: the attempt failed or the connection broke. The socket takes it. */
  error = 0;
  private conn: NetConnection | null = null;
  /** The socket was closed: nothing more is delivered. */
  private abandoned = false;
  private readonly rx: Pipe;
  private readonly changed: () => void;

  /** `rx` receives the bytes; `changed` runs after every change of phase, error or send window. */
  constructor(rx: Pipe, changed: () => void) {
    this.rx = rx;
    this.changed = changed;
  }

  start(backend: NetBackend, host: string, port: number): void {
    this.rx.writers = 1;
    let attempt: Promise<NetConnection>;
    try {
      attempt = backend.connect(host, port, this, this.rx.capacity);
    } catch (err) {
      attempt = Promise.reject(err);
    }
    attempt.then(
      (conn) => {
        if (this.abandoned) {
          conn.close();
          return;
        }
        if (this.phase !== 'connecting') return; // already reset (onClose came first)
        this.conn = conn;
        this.phase = 'open';
        this.changed();
      },
      (err) => {
        if (this.abandoned) return;
        this.phase = 'closed';
        this.rx.writers = 0;
        this.error = errnoOf(netErrorCode(err, 'ECONNREFUSED'), E.CONNREFUSED);
        this.rx.readWait.wake();
        this.changed();
      },
    );
  }

  // --- events from the backend -------------------------------------------------------

  onData(data: Uint8Array): void {
    if (this.abandoned || this.phase === 'closed') return;
    // After shutdown(SHUT_RD) incoming bytes are dropped, still acknowledged.
    if (this.rx.readers === 0) {
      this.conn?.consumed(data.byteLength);
      return;
    }
    if (this.rx.put(data) < data.byteLength) {
      // The backend sent more than the window allows: treat it as a reset.
      this.conn?.close();
      this.onClose('ECONNRESET');
      return;
    }
    this.rx.readWait.wake();
  }

  onEnd(): void {
    this.rx.writers = 0;
    this.rx.readWait.wake();
    this.changed();
  }

  onWritable(): void {
    this.changed();
  }

  onClose(error: string | null): void {
    if (this.phase === 'closed') return;
    this.orderly = this.phase === 'open' && !error;
    this.phase = 'closed';
    this.conn = null;
    this.rx.writers = 0;
    if (error && !this.abandoned) this.error = errnoOf(error, E.CONNRESET);
    this.rx.readWait.wake();
    if (!this.abandoned) this.changed();
  }

  // --- the socket's side -------------------------------------------------------------------

  /** Bytes write() would take now. */
  get writeRoom(): number {
    return this.conn ? this.conn.writeRoom : 0;
  }

  write(data: Uint8Array): number {
    return this.conn ? this.conn.write(data) : 0;
  }

  /** The box read `n` bytes from the receive buffer. */
  consumed(n: number): void {
    if (n > 0) this.conn?.consumed(n);
  }

  /** shutdown(SHUT_WR). */
  endWrite(): void {
    this.conn?.end();
  }

  /** The socket is closed: the backend still sends what it holds, then closes. */
  close(): void {
    this.abandoned = true;
    const conn = this.conn;
    this.conn = null;
    conn?.close();
  }

  /** The socket is closed with SO_LINGER at zero: reset the connection where the backend can. */
  reset(): void {
    this.abandoned = true;
    const conn = this.conn;
    this.conn = null;
    if (conn?.reset) conn.reset();
    else conn?.close();
  }
}
