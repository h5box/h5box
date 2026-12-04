// Kernel side of the in-box browser bridge (docs/browser.md).
//
// Listens on /run/h5box/browser (HostUnixListener, no new syscalls). Each
// fake Chromium process (`toolbox chrome`) connects here, sends a NUL-delimited
// hello JSON frame { type: 'hello', pid, argv }, waits for { type: 'ready' } or
// { type: 'error', message }, and then streams NUL-delimited CDP JSON messages
// both ways.
//
// The kernel holds one MessagePort to the Page Host (browser.host.js, lazily
// loaded in the browser page or frame on first connection via
// platform.requestBrowser). In hosts without a browser page (headless Node),
// connections immediately receive a clear error frame and close.

import { BROWSER_MAX_MSG, BROWSER_SOCKET, type BrowserToKernel, type KernelToBrowser } from '../shared/browser.ts';
import { mountDisplayDrop, readDisplayClipboard, writeDisplayClipboard } from './display.ts';
import type { Kernel } from './kernel.ts';
import { HostUnixListener, type HostUnixConnection } from './net/unix-host.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface Session {
  readonly id: number;
  readonly conn: HostUnixConnection;
  writeChain: Promise<void>;
  closed: boolean;
}

export interface BrowserBridge {
  stop(): void;
}

/** Concatenates chunks into one Uint8Array. */
function joinChunks(chunks: Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** Installs /run/h5box/browser on kernel `k` and returns a handle to stop it on shutdown. */
export function installBrowserBridge(k: Kernel): BrowserBridge {
  k.mkdirp('/run/h5box', 0o755);
  const listener = new HostUnixListener(k, BROWSER_SOCKET, 0o666);
  const sessions = new Map<number, Session>();
  let nextSession = 1;
  let port: MessagePort | null = null;
  let stopped = false;

  const sendFrame = (s: Session, payload: string): Promise<void> => {
    const encoded = encoder.encode(`${payload}\0`);
    s.writeChain = s.writeChain
      .then(() => (s.closed ? undefined : s.conn.send(encoded, [])))
      .catch(() => {
        s.closed = true;
        s.conn.close();
      });
    return s.writeChain;
  };

  const ensurePort = (): MessagePort | null => {
    if (port) return port;
    if (!k.platform.requestBrowser) return null;
    const ch = new MessageChannel();
    port = ch.port1;
    port.onmessage = (ev: MessageEvent) => {
      const msg = ev.data as BrowserToKernel | null;
      if (!msg) return;
      if (msg.type === 'readFile') {
        void k.readFile(msg.path).then(
          (bytes) => {
            if (bytes.byteLength > BROWSER_MAX_MSG) {
              port?.postMessage({ type: 'file', id: msg.id, error: `file ${msg.path} exceeds ${BROWSER_MAX_MSG} bytes` } satisfies KernelToBrowser);
              return;
            }
            // Copy into a standalone ArrayBuffer before transferring so kernel memfs buffers are untouched.
            const copy = bytes.slice();
            port?.postMessage({ type: 'file', id: msg.id, bytes: copy } satisfies KernelToBrowser, [copy.buffer]);
          },
          (err) => {
            port?.postMessage({ type: 'file', id: msg.id, error: String((err as Error)?.message ?? err) } satisfies KernelToBrowser);
          },
        );
        return;
      }
      if (msg.type === 'mountDrop') {
        void mountDisplayDrop(k, msg.files).then(
          ({ dir, paths }) => port?.postMessage({ type: 'mountedDrop', id: msg.id, dir, paths } satisfies KernelToBrowser),
          (err) => port?.postMessage({ type: 'mountedDrop', id: msg.id, error: String((err as Error)?.message ?? err) } satisfies KernelToBrowser),
        );
        return;
      }
      if (msg.type === 'readClipboard') {
        void readDisplayClipboard(k).then(
          (text) => port?.postMessage({ type: 'clipboard', id: msg.id, text } satisfies KernelToBrowser),
          (err) => port?.postMessage({ type: 'clipboard', id: msg.id, error: String((err as Error)?.message ?? err) } satisfies KernelToBrowser),
        );
        return;
      }
      if (msg.type === 'writeClipboard') {
        try {
          writeDisplayClipboard(k, String(msg.text ?? ''));
          port?.postMessage({ type: 'clipboard', id: msg.id } satisfies KernelToBrowser);
        } catch (err) {
          port?.postMessage({ type: 'clipboard', id: msg.id, error: String((err as Error)?.message ?? err) } satisfies KernelToBrowser);
        }
        return;
      }
      const s = sessions.get(msg.session);
      if (!s) return;
      if (msg.type === 'ready') {
        void sendFrame(s, msg.data ?? '{"type":"ready"}');
      } else if (msg.type === 'send') {
        void sendFrame(s, msg.data);
      } else if (msg.type === 'error') {
        const body: Record<string, unknown> = { type: 'error', message: msg.message };
        if (msg.code) body.code = msg.code;
        if (msg.supportedVersions) body.supportedVersions = msg.supportedVersions;
        void sendFrame(s, JSON.stringify(body))
          .then(() => s.conn.idle(200).catch(() => {}))
          .finally(() => {
            s.closed = true;
            s.conn.close();
            sessions.delete(s.id);
          });
      } else if (msg.type === 'close') {
        void s.writeChain
          .then(() => s.conn.idle(200).catch(() => {}))
          .finally(() => {
            s.closed = true;
            s.conn.close();
            sessions.delete(s.id);
          });
      }
    };
    k.platform.requestBrowser(ch.port2);
    return port;
  };

  const serve = async (conn: HostUnixConnection): Promise<void> => {
    const p = ensurePort();
    if (!p) {
      // Wait for the client's hello frame before replying so its write does not hit EPIPE before reading our error.
      await conn.receive().catch(() => {});
      const err = JSON.stringify({
        type: 'error',
        code: 'NO_DISPLAY',
        message: 'h5box browser: no browser page is attached (headless host cannot render pages)',
      });
      await conn.send(encoder.encode(`${err}\0`), []).catch(() => {});
      await conn.idle(200).catch(() => {});
      conn.close();
      return;
    }

    const id = nextSession++;
    const session: Session = { id, conn, writeChain: Promise.resolve(), closed: false };
    sessions.set(id, session);

    let opened = false;
    let chunks: Uint8Array[] = [];
    let buffered = 0;

    const handleFrame = (bytes: Uint8Array): boolean => {
      const text = decoder.decode(bytes);
      if (!opened) {
        let hello: { type?: string; mode?: string; protocolVersion?: unknown; pid?: number; appId?: unknown; argv?: unknown };
        try {
          hello = JSON.parse(text) as { type?: string; mode?: string; protocolVersion?: unknown; pid?: number; appId?: unknown; argv?: unknown };
        } catch {
          void sendFrame(session, JSON.stringify({ type: 'error', code: 'INVALID_HELLO', message: 'h5box browser: invalid JSON in hello frame' }));
          return false;
        }
        const mode: 'cdp' | 'app' = hello?.mode === 'app' ? 'app' : 'cdp';
        if (hello?.type !== 'hello' || (mode === 'cdp' && !Array.isArray(hello.argv))) {
          void sendFrame(session, JSON.stringify({ type: 'error', code: 'INVALID_HELLO', message: 'h5box browser: invalid hello frame' }));
          return false;
        }
        opened = true;
        const pid = conn.pid || (typeof hello.pid === 'number' ? hello.pid : 0);
        const pids: number[] = [];
        for (let proc = k.procs.get(pid); proc && proc !== k.init && pids.length < 16; proc = proc.parent ?? undefined) pids.push(proc.pid);
        if (pids.length === 0 && pid > 0) pids.push(pid);
        const argv = Array.isArray(hello.argv) ? hello.argv.map((a) => String(a)) : [];
        const appId = typeof hello.appId === 'string' && hello.appId ? hello.appId.slice(0, 256) : undefined;
        const hasVersion = Object.prototype.hasOwnProperty.call(hello, 'protocolVersion');
        p.postMessage({
          type: 'open',
          session: id,
          pid,
          pids,
          mode,
          ...(hasVersion ? { protocolVersion: hello.protocolVersion } : {}),
          ...(appId && { appId }),
          argv,
        } satisfies KernelToBrowser);
        return true;
      }
      p.postMessage({ type: 'msg', session: id, data: text } satisfies KernelToBrowser);
      return true;
    };

    try {
      for (;;) {
        const { data, files } = await conn.receive();
        for (const f of files) f.unref();
        if (data.byteLength === 0) break;

        let start = 0;
        for (let i = 0; i < data.byteLength; i++) {
          if (data[i] !== 0) continue;
          const piece = data.subarray(start, i);
          if (buffered + piece.byteLength > BROWSER_MAX_MSG) {
            await sendFrame(session, JSON.stringify({ type: 'error', message: `h5box browser: message exceeds ${BROWSER_MAX_MSG} bytes` }));
            return;
          }
          let frame: Uint8Array;
          if (chunks.length === 0) {
            frame = piece;
          } else {
            if (piece.byteLength > 0) chunks.push(piece);
            frame = joinChunks(chunks, buffered + piece.byteLength);
            chunks = [];
            buffered = 0;
          }
          if (!handleFrame(frame)) {
            await session.writeChain.catch(() => {});
            await conn.idle(200).catch(() => {});
            return;
          }
          start = i + 1;
        }
        if (start < data.byteLength) {
          const tail = data.subarray(start);
          if (buffered + tail.byteLength > BROWSER_MAX_MSG) {
            await sendFrame(session, JSON.stringify({ type: 'error', message: `h5box browser: message exceeds ${BROWSER_MAX_MSG} bytes` }));
            return;
          }
          chunks.push(tail.slice());
          buffered += tail.byteLength;
        }
      }
    } finally {
      session.closed = true;
      conn.close();
      sessions.delete(id);
      if (opened && !stopped) p.postMessage({ type: 'close', session: id } satisfies KernelToBrowser);
    }
  };

  void (async () => {
    for (;;) {
      let conn: HostUnixConnection;
      try {
        conn = await listener.accept();
      } catch {
        break;
      }
      if (stopped) {
        conn.close();
        break;
      }
      void serve(conn);
    }
  })();

  return {
    stop() {
      stopped = true;
      for (const s of sessions.values()) {
        s.closed = true;
        s.conn.close();
      }
      sessions.clear();
      port?.close();
      port = null;
    },
  };
}
