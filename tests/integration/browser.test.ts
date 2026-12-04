// Integration tests for the in-box fake Chromium executable (`toolbox chrome`)
// and the kernel browser bridge (/run/h5box/browser, src/kernel/browser.ts).

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Kernel, createNodePlatform, installFile, run } from '../../src/node/index.ts';
import type { BrowserToKernel, KernelToBrowser } from '../../src/shared/browser.ts';
import { NODE_RUNTIME, USERLAND_DIR } from './helpers.ts';

const quiet = (level: string, msg: string): unknown => level === 'error' && process.stderr.write(`${msg}\n`);

function bootWithBrowser(requestBrowser?: (port: MessagePort) => void): Kernel {
  const platform = createNodePlatform({ log: quiet });
  if (requestBrowser) platform.requestBrowser = requestBrowser;
  const kernel = new Kernel({ platform, jsExecutables: true });
  kernel.start();
  installFile(kernel, join(USERLAND_DIR, 'bin/toolbox.wasm'), '/bin/toolbox');
  kernel.writeFile('/opt/google/chrome/chrome', '#!/bin/toolbox chrome\n');
  kernel.chmodPath('/opt/google/chrome/chrome', 0o755);
  return kernel;
}

describe('browser bridge & fake Chromium', () => {
  it('prints version and rejects --remote-debugging-port cleanly', async () => {
    const kernel = bootWithBrowser();
    try {
      const ver = await run(kernel, { path: '/opt/google/chrome/chrome', argv: ['chrome', '--version'], timeoutMs: 10000 });
      assert.equal(ver.code, 0, ver.stderr);
      assert.match(ver.stdout, /^Chromium \d+\.\d+\.\d+\.\d+ h5box\n$/);

      const portErr = await run(kernel, {
        path: '/opt/google/chrome/chrome',
        argv: ['chrome', '--remote-debugging-port=9222'],
        timeoutMs: 10000,
      });
      assert.equal(portErr.code, 1);
      assert.match(portErr.stderr, /--remote-debugging-port is not supported/);
    } finally {
      kernel.stop();
    }
  });

  it('reports a clear error in headless Node when no browser page is attached', async () => {
    const kernel = bootWithBrowser();
    try {
      const r = await run(kernel, {
        path: '/opt/google/chrome/chrome',
        argv: ['chrome', '--headless', '--remote-debugging-pipe'],
        timeoutMs: 10000,
      });
      assert.equal(r.code, 1);
      assert.match(r.stderr, /no browser page is attached/);
    } finally {
      kernel.stop();
    }
  });

  it('forwards fd 3/4 CDP frames including 400 KB messages, readFile, concurrent sessions, and clean close', async (t) => {
    if (!existsSync(NODE_RUNTIME)) return t.skip('node.jsexe not built');

    const opened: { session: number; pid: number; argv: string[] }[] = [];
    const closed: number[] = [];
    let bridgePort: MessagePort | null = null;
    const readFileReplies = new Map<number, (r: { bytes?: Uint8Array; error?: string }) => void>();
    let nextReadId = 1;

    const readBoxFile = (path: string): Promise<{ bytes?: Uint8Array; error?: string }> =>
      new Promise((resolve) => {
        const id = nextReadId++;
        readFileReplies.set(id, resolve);
        bridgePort!.postMessage({ type: 'readFile', id, path } satisfies BrowserToKernel);
      });

    const kernel = bootWithBrowser((port) => {
      bridgePort = port;
      port.onmessage = (ev: MessageEvent) => {
        const msg = ev.data as KernelToBrowser;
        if (msg.type === 'open') {
          opened.push({ session: msg.session, pid: msg.pid, argv: msg.argv });
          port.postMessage({ type: 'ready', session: msg.session } satisfies BrowserToKernel);
        } else if (msg.type === 'msg') {
          const cdp = JSON.parse(msg.data) as { id: number; method: string; params?: { big?: string } };
          if (cdp.method === 'Browser.getVersion') {
            port.postMessage({ type: 'send', session: msg.session, data: JSON.stringify({ id: cdp.id, result: { product: 'h5box-test' } }) } satisfies BrowserToKernel);
          } else if (cdp.method === 'Echo.big') {
            port.postMessage({
              type: 'send',
              session: msg.session,
              data: JSON.stringify({ id: cdp.id, result: { len: cdp.params?.big?.length ?? 0, tail: cdp.params?.big?.slice(-8) ?? '', reply: 'R'.repeat(200_000) } }),
            } satisfies BrowserToKernel);
          } else if (cdp.method === 'Browser.close') {
            port.postMessage({ type: 'send', session: msg.session, data: JSON.stringify({ id: cdp.id, result: {} }) } satisfies BrowserToKernel);
            port.postMessage({ type: 'close', session: msg.session } satisfies BrowserToKernel);
          }
        } else if (msg.type === 'close') {
          closed.push(msg.session);
        } else if (msg.type === 'file') {
          const fn = readFileReplies.get(msg.id);
          readFileReplies.delete(msg.id);
          fn?.({ bytes: msg.bytes, error: msg.error });
        }
      };
    });

    try {
      installFile(kernel, NODE_RUNTIME, '/usr/bin/node');
      kernel.writeFile('/tmp/upload.txt', 'hello from box fs\n');
      kernel.writeFile(
        '/tmp/driver.js',
        `
const { spawn } = require('child_process');
function startChrome(tag) {
  const cp = spawn('/opt/google/chrome/chrome', ['--headless', '--remote-debugging-pipe', '--unknown-test=' + tag], {
    stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  const pending = new Map();
  let nextId = 1;
  cp.stdio[4].on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let i;
    while ((i = buf.indexOf('\\0')) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      const cb = pending.get(msg.id);
      if (cb) { pending.delete(msg.id); cb(msg.result); }
    }
  });
  const call = (method, params) => new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    cp.stdio[3].write(JSON.stringify({ id, method, params }) + '\\0');
  });
  const exited = new Promise((resolve) => cp.on('exit', (code) => resolve(code)));
  return { call, exited };
}
(async () => {
  const a = startChrome('A');
  const b = startChrome('B');
  const va = await a.call('Browser.getVersion');
  const vb = await b.call('Browser.getVersion');
  const big = 'X'.repeat(400_000) + 'TAIL1234';
  const echoA = await a.call('Echo.big', { big });
  await a.call('Browser.close');
  const codeA = await a.exited;
  // Session B stays alive after A closes.
  const vb2 = await b.call('Browser.getVersion');
  await b.call('Browser.close');
  const codeB = await b.exited;
  console.log(JSON.stringify({ va, vb, vb2, echoLen: echoA.len, echoTail: echoA.tail, replyLen: echoA.reply.length, codeA, codeB }));
})().catch((e) => { console.error(e); process.exit(1); });
`,
      );

      const r = await run(kernel, { path: '/usr/bin/node', argv: ['node', '/tmp/driver.js'], timeoutMs: 30000 });
      assert.equal(r.code, 0, r.stderr);
      const out = JSON.parse(r.stdout.trim());
      assert.deepEqual(out, {
        va: { product: 'h5box-test' },
        vb: { product: 'h5box-test' },
        vb2: { product: 'h5box-test' },
        echoLen: 400_008,
        echoTail: 'TAIL1234',
        replyLen: 200_000,
        codeA: 0,
        codeB: 0,
      });
      assert.equal(opened.length, 2);
      assert.ok(opened.some((o) => o.argv.includes('--unknown-test=A')));
      assert.ok(opened.some((o) => o.argv.includes('--unknown-test=B')));
      // The kernel posts 'close' when it reads the end of a session's socket, which can come after the process has exited.
      for (const end = performance.now() + 5000; closed.length < 2 && performance.now() < end; ) await new Promise((r) => setTimeout(r, 10));
      assert.equal(closed.length, 2);

      // Verify readFile over the bridge port.
      const file = await readBoxFile('/tmp/upload.txt');
      assert.equal(new TextDecoder().decode(file.bytes), 'hello from box fs\n');
      const missing = await readBoxFile('/tmp/does-not-exist');
      assert.ok(missing.error);
    } finally {
      kernel.stop();
    }
  });
});
