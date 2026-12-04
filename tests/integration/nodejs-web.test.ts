// Web frameworks in a box booted from the demo's image, offline against the
// nextjs fixture (docs/compat/npm-web.md has the whole matrix): only what
// the box had to fix. Draining host microtasks (Promise reactions and
// queueMicrotask, plus follow-up nextTick callbacks) between due timers in
// Loop.runTimers(), but never from inside a callback, and Next.js 16's Cache
// Components build (`next build --webpack` with `cacheComponents: true` and
// `app/favicon.ico`, then `next start`). Skips when Node.js, BusyBox or the
// fixture is missing.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { bootH5Box, mountImage, type H5Box, type Kernel } from '../../src/node/index.ts';
import { fixtureDir } from '../../tools/nodejs/fetch-fixtures.mjs';
import { hasApp, hasNode, nodeHasNative, rootfsImage } from './helpers.ts';
import { APP, appTools, bootApp } from './node-apps.ts';

const baseMissing = !hasNode()
  ? 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)'
  : !hasApp('busybox') && 'needs BusyBox in demo/apps (npm scripts run in /bin/sh)';

describe('Node.js runtime primitives for web frameworks (timer microtask draining)', { skip: baseMissing }, () => {
  let box: H5Box;
  let kernel: Kernel;
  before(async () => {
    ({ box, kernel } = bootH5Box({ jsExecutables: true }));
    await mountImage(kernel, await rootfsImage());
    kernel.mkdirp(APP);
  });
  after(() => kernel?.stop());
  const { sh } = appTools(() => ({ box, kernel }));

  it('drains promises, queueMicrotask and follow-up nextTicks between due timers in the same tick', async () => {
    const r = await sh(`node - <<'EOF'
      const assert = require('node:assert/strict');
      const log = [];
      let state = null;
      const startTask = (tag) => {
        assert.equal(state, null, 'previous task must have finished before ' + tag);
        state = 'Waiting';
        log.push(tag + ':start');
        queueMicrotask(() => {
          log.push(tag + ':micro');
          process.nextTick(() => {
            log.push(tag + ':tick');
            Promise.resolve().then(() => {
              log.push(tag + ':promise');
              process.nextTick(() => {
                log.push(tag + ':done');
                state = null;
              });
            });
          });
        });
      };

      setTimeout(() => startTask('t1'), 0);
      setTimeout(() => startTask('t2'), 0);
      setTimeout(() => startTask('t3'), 0);
      setTimeout(() => {
        assert.equal(state, null);
        assert.deepEqual(log, [
          't1:start', 't1:micro', 't1:tick', 't1:promise', 't1:done',
          't2:start', 't2:micro', 't2:tick', 't2:promise', 't2:done',
          't3:start', 't3:micro', 't3:tick', 't3:promise', 't3:done',
        ]);
        console.log('timers-micro-ok');
      }, 0);
EOF`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /timers-micro-ok/);
  });

  it('drains microtasks across separate delay lists, honours clearTimeout from microtasks, and keeps process._tickCallback safe', async () => {
    const r = await sh(`node - <<'EOF'
      const assert = require('node:assert/strict');
      const { AsyncLocalStorage } = require('node:async_hooks');
      const als = new AsyncLocalStorage();
      const order = [];

      // Block briefly so both 1ms and 2ms timer lists expire in the same runTimers() turn.
      let t2Cancelled = false;
      const t1 = setTimeout(() => {
        order.push('d1');
        // Calling process._tickCallback() synchronously inside a timer must not unwind processTimers().
        process.nextTick(() => order.push('d1-sync-tick'));
        process._tickCallback();
        order.push('d1-after-tickcb');
        queueMicrotask(() => {
          order.push('d1-micro');
          clearTimeout(t2);
          t2Cancelled = true;
          // Scheduling a new timer inside the microtask must preserve its expiry.
          setTimeout(() => order.push('later'), 5);
        });
      }, 1);
      const t2 = setTimeout(() => {
        order.push('d2-should-not-run');
      }, 1);
      als.run('ctx-a', () => {
        setTimeout(() => {
          order.push('d2ms:' + als.getStore());
          assert.equal(t2Cancelled, true);
          Promise.resolve().then(() => order.push('d2ms-micro:' + als.getStore()));
        }, 2);
      });
      const busyEnd = performance.now() + 10;
      while (performance.now() < busyEnd) {}

      setTimeout(() => {
        assert.deepEqual(order, [
          'd1',
          'd1-sync-tick',
          'd1-after-tickcb',
          'd1-micro',
          'd2ms:ctx-a',
          'd2ms-micro:ctx-a',
          'later',
        ]);
        console.log('edge-cases-ok');
      }, 30);
EOF`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /edge-cases-ok/);
  });

  it('still runs subsequent due timers after an uncaughtException in an earlier timer', async () => {
    const r = await sh(`node - <<'EOF'
      const assert = require('node:assert/strict');
      const seen = [];
      process.on('uncaughtException', (err) => seen.push('err:' + err.message));
      setTimeout(() => {
        seen.push('t1');
        throw new Error('boom');
      }, 0);
      setTimeout(() => {
        seen.push('t2');
        Promise.resolve().then(() => {
          assert.deepEqual(seen, ['t1', 'err:boom', 't2']);
          console.log('uncaught-ok');
        });
      }, 0);
EOF`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /uncaught-ok/);
  });

  it(
    'a timer callback feeding HTTP/2 over a JS duplex completes: only runNextTicks() between due timers yields, none inside a callback',
    { skip: !nodeHasNative() && 'needs the native library (nghttp2)' },
    async () => {
      // The pushed preface and SETTINGS reach nghttp2 synchronously; its callback into lib/ (MakeCallback) then runs the
      // queued nextTick, whose runMicrotasks() is not the one between two due timers.
      const r = await sh(`node - <<'EOF'
        const http2 = require('node:http2');
        const { Duplex } = require('node:stream');
        const s = new Duplex({ read() {}, write(chunk, enc, cb) { cb(); } });
        const server = http2.createServer();
        server.on('session', (session) => session.on('remoteSettings', () => console.log('remoteSettings')));
        server.emit('connection', s);
        setTimeout(() => {
          process.nextTick(() => {});
          try {
            s.push(Buffer.concat([Buffer.from('PRI * HTTP/2.0\\r\\n\\r\\nSM\\r\\n\\r\\n'), Buffer.from([0, 0, 0, 4, 0, 0, 0, 0, 0])]));
            console.log('pushed');
          } finally {
            console.log('finally');
            s.destroy();
          }
        }, 10);
EOF`);
      assert.equal(r.code, 0, r.out);
      assert.deepEqual(r.out.trim().split('\n'), ['remoteSettings', 'pushed', 'finally']);
    },
  );
});

// Minimal 1x1 ICO header (valid enough for Next.js static metadata route /favicon.ico).
const FAVICON_ICO = Buffer.from(
  '00000100010001010000010018003000000016000000280000000100000002000000010018000000000004000000000000000000000000000000000000000000ff0000000000',
  'hex',
);

const NEXT_FILES: Record<string, string> = {
  'next.config.mjs': 'export default { cacheComponents: true };\n',
  'app/layout.jsx': 'export default function RootLayout({ children }) { return <html><body>{children}</body></html>; }\n',
  'app/page.jsx': 'export default function Page() { return <main><h1>Next Cache Components</h1></main>; }\n',
};

const nextFixture = fixtureDir('nextjs');
describe(
  'Next.js 16 Cache Components offline',
  { skip: baseMissing || (!nextFixture && 'needs the nextjs fixture (node tools/nodejs/fetch-fixtures.mjs nextjs)') },
  () => {
    let box: H5Box;
    let kernel: Kernel;
    const { sh, serve, get } = appTools(() => ({ box, kernel }));

    before(async () => {
      ({ box, kernel } = await bootApp(nextFixture!));
      for (const [rel, text] of Object.entries(NEXT_FILES)) {
        const idx = rel.lastIndexOf('/');
        if (idx > 0) kernel.mkdirp(`${APP}/${rel.slice(0, idx)}`);
        kernel.writeFile(`${APP}/${rel}`, text, 0o644);
      }
      kernel.writeFile(`${APP}/app/favicon.ico`, new Uint8Array(FAVICON_ICO), 0o644);
      // Next imports its WebAssembly SWC from next/wasm (docs/node-addons.md).
      const cp = await sh('mkdir -p node_modules/next/wasm/@next && cp -r node_modules/@next/swc-wasm-nodejs node_modules/next/wasm/@next/');
      assert.equal(cp.code, 0, cp.out);
    });
    after(async () => box?.shutdown());

    const NEXT = 'env NEXT_TELEMETRY_DISABLED=1 node node_modules/next/dist/bin/next';

    it('prerenders /favicon.ico and / with cacheComponents: true (next build --webpack) and serves them (next start)', async () => {
      const build = await sh(`${NEXT} build --webpack`);
      assert.equal(build.code, 0, build.out);
      assert.match(build.out, /Cache Components enabled/);
      assert.doesNotMatch(build.out, /Cannot start capturing immediates|InvariantError/);

      const srv = await serve(`${NEXT} start -p 3015 -H 127.0.0.1`, /Ready in/);
      try {
        const home = await get(3015, '/');
        assert.equal(home.status, 200, home.text);
        assert.match(home.text, /<h1>Next Cache Components<\/h1>/);
        const ico = await box.fetch(3015, { path: '/favicon.ico' });
        assert.equal(ico.status, 200);
        assert.equal(ico.body.length, FAVICON_ICO.length);
      } finally {
        await srv.stop();
      }
    });
  },
);
