// A JavaScript executable for tests/e2e/steps/40-portal-csp.mjs (bundled
// there with esbuild): an HTTP server in the box whose responses carry headers
// of its own, which toolbox's httpd does not send. It answers one request per
// connection, from blocking system calls, until it is killed:
//
//   /strict...     a page with this server's own Content-Security-Policy
//   /<other>...    a page without one
//   /probe.js      the pages' script (argv), as text/javascript
//
// argv: <port> <its own policy, for /strict> <the probe's script>

import type { ScriptContext } from '../../src/runtime/script.ts';
import * as A from '../../src/shared/abi.ts';
import { hostNow } from '../../src/shared/channel.ts';
import { K } from '../../src/shared/kcalls.ts';
import { Sys } from '../../src/nodejs/sys.ts';

declare const $h5box: ScriptContext;

const sys = new Sys($h5box.channel, $h5box.doorbell, $h5box.waitAsync, hostNow);
const [, port, policy, probe] = $h5box.argv;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function respond(conn: number, path: string): void {
  const page = '<!doctype html><title>portal csp</title><script src="/probe.js"></script>';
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

const fd = sys.n(K.socket, A.AF_INET, A.SOCK_STREAM, 0);
if (fd < 0 || sys.n(K.bind, fd, { family: A.AF_INET, port: Number(port), addr: '0.0.0.0' }) < 0 || sys.n(K.listen, fd, 16) < 0) {
  sys.call(K.write, 2, encoder.encode(`cannot listen on port ${port}\n`));
  sys.call(K.exit_group, 1);
}
for (;;) {
  const accepted = sys.call(K.accept, fd, 0) as { fd: number } | number;
  if (typeof accepted === 'number') continue;
  let request = '';
  while (!request.includes('\r\n\r\n')) {
    const chunk = sys.call(K.read, accepted.fd, 65536);
    if (!(chunk instanceof Uint8Array) || chunk.byteLength === 0) break;
    request += decoder.decode(chunk);
  }
  const path = /^[A-Z]+ ([^ ?]+)/.exec(request)?.[1] ?? '/';
  respond(accepted.fd, path);
  sys.call(K.close, accepted.fd);
}
