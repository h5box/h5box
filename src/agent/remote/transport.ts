// What the remote tools run over: a two-way connection of whole messages,
// text or binary. A WebSocket (the browser's, Node's, Deno's or Bun's, or
// the `ws` package's on a server) is one through webSocketTransport();
// memoryTransports() gives the two ends of one inside a process.

import { RemoteError } from './protocol.ts';

export interface TransportHandlers {
  message(data: string | Uint8Array): void;
  /** Once, when the connection is gone (either side closed it, or it broke). */
  close(code: number, reason: string): void;
}

export interface Transport {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  /** Bytes given to send() and not yet sent (0 if the transport cannot tell). */
  bufferedAmount(): number;
  /** Starts delivering messages (those that came before are kept until then). */
  listen(handlers: TransportHandlers): void;
}

/** The part of the WebSocket interface used here; the `ws` package's WebSocket has it too. */
export interface WebSocketLike {
  readonly readyState: number;
  readonly bufferedAmount: number;
  binaryType: string;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: any) => void): void;
}

const OPEN = 1;

/**
 * A WebSocket as a Transport, once it is open. Given a URL, opens one with
 * the runtime's WebSocket. Rejects if it closes before it opens.
 */
export function webSocketTransport(socket: WebSocketLike | string | URL): Promise<Transport> {
  const ws: WebSocketLike = typeof socket === 'string' || socket instanceof URL ? (new WebSocket(socket) as unknown as WebSocketLike) : socket;
  ws.binaryType = 'arraybuffer';
  let handlers: TransportHandlers | null = null;
  const early: (string | Uint8Array)[] = [];
  let ended: [number, string] | null = null;
  ws.addEventListener('message', (ev: { data: unknown }) => {
    const d = ev.data;
    const data = typeof d === 'string' ? d : d instanceof ArrayBuffer ? new Uint8Array(d) : ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : null;
    if (data === null) return;
    if (handlers) handlers.message(data);
    else early.push(data);
  });
  const end = (code: number, reason: string) => {
    if (ended) return;
    ended = [code, reason];
    handlers?.close(code, reason);
  };
  ws.addEventListener('close', (ev: { code?: number; reason?: string }) => end(ev.code ?? 1006, ev.reason ?? ''));
  // Some runtimes report a failed WebSocket with "error" and no "close".
  ws.addEventListener('error', () => end(1006, 'the connection failed'));

  const transport: Transport = {
    send: (data) => {
      if (ws.readyState === OPEN) ws.send(data);
    },
    close: (code = 1000, reason = '') => {
      try {
        ws.close(code, reason);
      } catch {
        ws.close();
      }
      end(code, reason);
    },
    bufferedAmount: () => ws.bufferedAmount,
    listen: (h) => {
      handlers = h;
      for (const d of early.splice(0)) h.message(d);
      if (ended) h.close(...ended);
    },
  };
  if (ws.readyState === OPEN) return Promise.resolve(transport);
  return new Promise((resolve, reject) => {
    if (ws.readyState > OPEN) return reject(new RemoteError('disconnected', 'the WebSocket is closed'));
    ws.addEventListener('open', () => resolve(transport));
    ws.addEventListener('close', (ev: { code?: number }) => reject(new RemoteError('disconnected', `the WebSocket did not open (code ${ev.code ?? 1006})`)));
    ws.addEventListener('error', () => reject(new RemoteError('disconnected', 'the WebSocket did not open')));
  });
}

/** One end of a connection inside a process. */
class MemoryEnd implements Transport {
  peer: MemoryEnd | null = null;
  private handlers: TransportHandlers | null = null;
  private readonly early: ((h: TransportHandlers) => void)[] = [];
  private closed = false;

  /** Runs `fn` with the handlers later (asynchronously, in order), as a network would. */
  private later(fn: (h: TransportHandlers) => void): void {
    setTimeout(() => (this.handlers ? fn(this.handlers) : this.early.push(fn)), 0);
  }

  send(data: string | Uint8Array): void {
    if (this.closed) return;
    const copy = typeof data === 'string' ? data : data.slice();
    this.peer!.later((h) => h.message(copy));
  }

  close(code = 1000, reason = ''): void {
    this.ended(code, reason);
    this.peer!.ended(code, reason);
  }

  private ended(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.later((h) => h.close(code, reason));
  }

  bufferedAmount(): number {
    return 0;
  }

  listen(handlers: TransportHandlers): void {
    this.handlers = handlers;
    for (const fn of this.early.splice(0)) fn(handlers);
  }
}

/** Two connected ends of a connection inside one process; messages arrive asynchronously, copied. */
export function memoryTransports(): [Transport, Transport] {
  const a = new MemoryEnd();
  const b = new MemoryEnd();
  a.peer = b;
  b.peer = a;
  return [a, b];
}
