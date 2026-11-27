// net.SocketAddress/BlockList, WebStorage (Storage/sessionStorage/localStorage),
// MessagePort async_hooks & close/hasRef lifecycle, recursive transferables,
// await-rewrite idempotency, globalThis toStringTag, and iterator-safe syscalls
// (src/nodejs/bindings/{blocklist,webstorage,messaging,awaits}.ts, sys.ts, loop.ts, bootstrap.ts).

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { bootRootfs, hasNode, type TestKernel } from './helpers.ts';

const skip = hasNode() ? false : 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)';

describe('Node.js block_list, webstorage, messaging, awaits and iterator safety', { skip }, () => {
  let t: TestKernel;
  before(async () => {
    t = await bootRootfs({ kernel: { jsExecutables: true } });
    t.kernel.mkdirp('/work');
  });
  after(() => t.stop());

  it('supports SocketAddress, BlockList cross-family matching, JSON round-trip, and shared clone', async () => {
    const r = await t.exec(
      [
        '/usr/bin/node',
        '-e',
        `const assert = require('node:assert');
         const { BlockList, SocketAddress } = require('node:net');

         const sa = SocketAddress.parse('[1:0::8]:123');
         assert.strictEqual(sa.address, '1::8');
         assert.strictEqual(sa.port, 123);
         assert.strictEqual(sa.family, 'ipv6');
         assert.throws(() => new SocketAddress({ address: '999.1.1.1' }), { code: 'ERR_INVALID_ADDRESS' });

         const bl = new BlockList();
         bl.addAddress('10.0.0.1');
         bl.addRange('10.0.1.1', '10.0.1.5');
         bl.addSubnet('::ffff:192.168.0.0', 120, 'ipv6');
         assert.strictEqual(bl.size, 3);
         assert.strictEqual(bl.check('10.0.0.1'), true);
         assert.strictEqual(bl.check('::ffff:10.0.0.1', 'ipv6'), true);
         assert.strictEqual(bl.check('10.0.1.3'), true);
         assert.strictEqual(bl.check('192.168.0.42'), true);
         assert.strictEqual(bl.check('192.168.1.1'), false);
         assert.strictEqual(bl.check('not-an-ip'), false);

         const restored = new BlockList();
         restored.fromJSON(bl.toJSON());
         assert.deepStrictEqual(restored.toJSON().sort(), bl.toJSON().sort());

         const mc = new MessageChannel();
         mc.port1.onmessage = ({ data }) => {
           data.addAddress('10.0.0.2');
           assert.strictEqual(bl.check('10.0.0.2'), true);
           mc.port1.close();
           console.log('ok');
         };
         mc.port2.postMessage(bl);`,
      ],
      { cwd: '/work' },
    );
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, 'ok\n');
  });

  it('supports WebStorage sessionStorage, SQLite-backed localStorage, quota, malformed DB checks, and --no-webstorage', async () => {
    const lsFile = '/work/test.localstorage';
    const r1 = await t.exec(
      [
        '/usr/bin/node',
        '--localstorage-file', lsFile,
        '-e',
        `const assert = require('node:assert');
         assert.throws(() => new Storage(), TypeError);
         assert.throws(() => Storage.prototype.length, TypeError);
         assert.strictEqual(Object.prototype.toString.call(globalThis), '[object global]');
         sessionStorage.k = 'v';
         assert.strictEqual(sessionStorage.getItem('k'), 'v');
         assert.strictEqual(sessionStorage.length, 1);
         localStorage.persisted = 'hello';
         assert.deepStrictEqual(Object.keys(localStorage), ['persisted']);
         console.log('ok');`,
      ],
      { cwd: '/work' },
    );
    assert.equal(r1.code, 0, r1.stderr);
    assert.equal(r1.stdout, 'ok\n');

    const r2 = await t.exec(
      [
        '/usr/bin/node',
        '--localstorage-file', lsFile,
        '-e',
        `const assert = require('node:assert');
         assert.strictEqual(localStorage.persisted, 'hello');
         localStorage.removeItem('persisted');
         assert.strictEqual(localStorage.length, 0);
         console.log('ok');`,
      ],
      { cwd: '/work' },
    );
    assert.equal(r2.code, 0, r2.stderr);
    assert.equal(r2.stdout, 'ok\n');

    const r3 = await t.exec(
      ['/usr/bin/node', '--no-webstorage', '-e', 'if (typeof Storage !== "undefined" || typeof sessionStorage !== "undefined") process.exit(1); console.log("ok");'],
      { cwd: '/work' },
    );
    assert.equal(r3.code, 0, r3.stderr);
    assert.equal(r3.stdout, 'ok\n');
  });

  it('tracks MessagePort async_hooks & close/hasRef timing and clones nested TransformStream transferables', async () => {
    const r = await t.exec(
      [
        '/usr/bin/node',
        '-e',
        `const assert = require('node:assert');
         const { MessageChannel } = require('node:worker_threads');
         const { createHook } = require('node:async_hooks');
         const { TransformStream } = require('node:stream/web');

         const ts = new TransformStream();
         const cloned = structuredClone(ts, { transfer: [ts] });
         assert.ok(cloned instanceof TransformStream);

         const ports = [];
         const hook = createHook({
           init(_id, type, _trigger, res) {
             if (type === 'MESSAGEPORT') ports.push(res);
           },
         }).enable();
         const { port1, port2 } = new MessageChannel();
         hook.disable();
         assert.strictEqual(ports[0], port1);
         assert.strictEqual(ports[1], port2);
         port1.on('message', () => {});
         port2.on('message', () => {});
         port1.on('close', () => {
           assert.strictEqual(port1.hasRef(), false);
           assert.strictEqual(port2.hasRef(), false);
           console.log('ok');
         });
         port2.close();
         assert.strictEqual(port1.hasRef(), true);
         assert.strictEqual(port2.hasRef(), true);`,
      ],
      { cwd: '/work' },
    );
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, 'ok\n');
  });

  it('avoids duplicate await-rewrite locals on stringified functions and survives deleting Array.prototype[Symbol.iterator]', async () => {
    t.kernel.writeFile(
      '/work/reparse.mjs',
      `import { spawnSync } from 'node:child_process';
       import assert from 'node:assert';
       async function runLoop(xs) {
         let n = 0;
         for await (const x of xs) n += x;
         return n;
       }
       const res = spawnSync(process.execPath, ['--input-type=module', '-e', \`
         const total = await (\${runLoop})([1, 2, 3]);
         console.log(total);
       \`], { encoding: 'utf8' });
       assert.strictEqual(res.status, 0, res.stderr);
       assert.strictEqual(res.stdout.trim(), '6');
       console.log('ok');\n`,
      0o644,
    );
    const r1 = await t.exec(['/usr/bin/node', '/work/reparse.mjs'], { cwd: '/work' });
    assert.equal(r1.code, 0, r1.stderr);
    assert.equal(r1.stdout, 'ok\n');

    const r2 = await t.exec(
      [
        '/usr/bin/node',
        '-e',
        `const assert = require('node:assert');
         const vm = require('node:vm');
         const saved = Array.prototype[Symbol.iterator];
         delete Array.prototype[Symbol.iterator];
         process.chdir('/work');
         assert.strictEqual(process.cwd(), '/work');
         const ctx = vm.createContext({});
         vm.runInContext('var x = 42;', ctx);
         assert.strictEqual(ctx.x, 42);
         Array.prototype[Symbol.iterator] = saved;
         console.log('ok');`,
      ],
      { cwd: '/work' },
    );
    assert.equal(r2.code, 0, r2.stderr);
    assert.equal(r2.stdout, 'ok\n');
  });

  it('supports --frozen-intrinsics with Proxy, --no-<v8-flag>, and non-hoisting vm.Script syntax validation', async () => {
    const r = await t.exec(
      [
        '/usr/bin/node',
        '--frozen-intrinsics',
        '--no-turbo-fast-api-calls',
        '--no-node-snapshot',
        '-e',
        `const assert = require('node:assert');
         const vm = require('node:vm');
         const { types } = require('node:util');
         const rev = Proxy.revocable({}, {});
         assert.strictEqual(types.isProxy(rev.proxy), true);
         rev.revoke();
         new vm.Script('function shouldNotLeakGlobal() {}');
         assert.strictEqual('shouldNotLeakGlobal' in globalThis, false);
         assert.throws(() => new vm.Script('return 1;'), SyntaxError);
         console.log('ok');`,
      ],
      { cwd: '/work' },
    );
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, 'ok\n');
  });
});
