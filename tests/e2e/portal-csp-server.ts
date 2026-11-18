// A JavaScript executable for tests/e2e/steps/40-portal-csp.mjs (bundled
// there with esbuild): an HTTP server in the box whose responses carry headers
// of its own, which toolbox's httpd does not send. It answers one connection
// at a time, from blocking system calls, until it is killed:
//
//   /strict...     a page with this server's own Content-Security-Policy
//   /inline...     a page with the probe inline (for a policy whose script-src leaves out 'self')
//   /<other>...    a page without one
//   /probe.js      the pages' script (argv), as text/javascript
//   /echo          a WebSocket that answers each text message with "echo: " and it, until the client closes
//
// argv: <port> <its own policy, for /strict> <the probe's script>

import { sha1 } from '@noble/hashes/legacy';
import type { ScriptContext } from '../../src/runtime/script.ts';
import * as A from '../../src/shared/abi.ts';
import { hostNow } from '../../src/shared/channel.ts';
import { K } from '../../src/shared/kcalls.ts';
import { encodeFrame, OP_CLOSE, OP_PING, OP_PONG, OP_TEXT, parseClientFrame } from '../../src/shared/wsframe.ts';
import { Sys } from '../../src/nodejs/sys.ts';

declare const $h5box: ScriptContext;

const sys = new Sys($h5box.channel, $h5box.doorbell, $h5box.waitAsync, hostNow);
const [, port, policy, probe] = $h5box.argv;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a);
  out.set(b, a.byteLength);
  return out;
}

/** The next bytes of the connection; null once the client has closed it. */
function read(conn: number): Uint8Array | null {
  const chunk = sys.call(K.read, conn, 65536);
  return chunk instanceof Uint8Array && chunk.byteLength > 0 ? chunk : null;
}

function respond(conn: number, path: string): void {
  const page = path.startsWith('/inline')
    ? `<!doctype html><title>portal csp</title><script>${probe}</script>`
    : '<!doctype html><title>portal csp</title><script src="/probe.js"></script>';
  const [type, body, own] = path === '/probe.js' ? ['text/javascript', probe, false] : ['text/html', page, path.startsWith('/strict')];
  const bytes = encoder.encode(body);
  const head = [
    'HTTP/1.1 200 OK',
    `Content-Type: ${type}; charset=utf-8`,
    `Content-Length: ${bytes.byteLength}`,
    ...(own ? [`Content-Security-Policy: ${policy}`] : []),
    'Connection: close',
  ];
  sys.call(K.write, conn, encoder.encode(`${head.join('\r\n')}\r\n\r\n`));
  sys.call(K.write, conn, bytes);
}

/** The WebSocket at /echo: the opening handshake, then text messages echoed until a close frame (`rest`: bytes after the request). */
function echo(conn: number, key: string, rest: Uint8Array): void {
  const accept = btoa(String.fromCharCode(...sha1(encoder.encode(key + GUID))));
  sys.call(K.write, conn, encoder.encode(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`));
  let buf = rest;
  for (;;) {
    const parsed = parseClientFrame(buf, 1 << 20);
    if (parsed === 'bad') return;
    if (!parsed) {
      const more = read(conn);
      if (!more) return;
      buf = concat(buf, more);
      continue;
    }
    buf = buf.subarray(parsed.size);
    const { opcode, payload } = parsed.frame;
    if (opcode === OP_TEXT) sys.call(K.write, conn, encodeFrame(OP_TEXT, encoder.encode(`echo: ${decoder.decode(payload)}`), false));
    else if (opcode === OP_PING) sys.call(K.write, conn, encodeFrame(OP_PONG, payload, false));
    else if (opcode === OP_CLOSE) return void sys.call(K.write, conn, encodeFrame(OP_CLOSE, payload, false));
  }
}

const fd = sys.n(K.socket, A.AF_INET, A.SOCK_STREAM, 0);
if (fd < 0 || sys.n(K.bind, fd, { family: A.AF_INET, port: Number(port), addr: '0.0.0.0' }) < 0 || sys.n(K.listen, fd, 16) < 0) {
  sys.call(K.write, 2, encoder.encode(`cannot listen on port ${port}\n`));
  sys.call(K.exit_group, 1);
}
for (;;) {
  const accepted = sys.call(K.accept, fd, 0) as { fd: number } | number;
  if (typeof accepted === 'number') continue;
  let buf: Uint8Array = new Uint8Array(0);
  let end = -1;
  while (end < 0) {
    const more = read(accepted.fd);
    if (!more) break;
    buf = concat(buf, more);
    end = decoder.decode(buf).indexOf('\r\n\r\n');
  }
  const request = decoder.decode(buf.subarray(0, Math.max(0, end)));
  const path = /^[A-Z]+ ([^ ?]+)/.exec(request)?.[1] ?? '/';
  const key = /^sec-websocket-key: *(\S+)/im.exec(request)?.[1];
  if (path === '/echo' && key) echo(accepted.fd, key, buf.subarray(end + 4));
  else respond(accepted.fd, path);
  sys.call(K.close, accepted.fd);
}
