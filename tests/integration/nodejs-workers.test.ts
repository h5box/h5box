// worker_threads in the experimental Node.js runtime: threads of a box
// process in workers of their own, messages through shared rings and the
// host, the kernel's thread_create and thread_kill, heap limits. Skips itself
// without demo/apps/node.jsexe.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { LimitingPlatform } from '../../src/kernel/platform.ts';
import { Kernel, createNodePlatform, installFile, run as runKernel } from '../../src/node/index.ts';
import { kcallName } from '../../src/shared/kcalls.ts';
import { NODE_RUNTIME, boot, hasNode, type TestKernel } from './helpers.ts';

const skip = hasNode() ? false : 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)';
/** How long a script may run (TestKernel.exec), and when one that has not ended is looked at, before it is killed. */
const RUN_MS = 20000;
const LOOK_MS = 18000;
const CHANNEL = ['idle', 'request', 'response', 'waiting', 'dead', 'released'];

describe('Node.js runtime: worker_threads', { skip }, () => {
  let t: TestKernel;
  before(() => {
    t = boot({ kernel: { jsExecutables: true } });
  });
  after(() => t.stop());

  /** What each thread of the box's processes is doing: the call it is in, and its channel to the kernel. */
  const threads = (): string =>
    [...t.kernel.procs.values()]
      .filter((p) => p.pid !== 1)
      .flatMap((p) => [...p.threads.values()].map((th) => `${p.pid} ${p.comm} tid ${th.tid}: ${th.inSyscall ? kcallName(th.call) : '-'}, channel ${th.server ? (CHANNEL[th.server.state()] ?? th.server.state()) : 'none'}`))
      .join('\n');

  /**
   * Runs `script` (a CommonJS module at /tmp/<name>) with node; resolves with its output. One that fails says how far
   * it got: its output, what it noted in /tmp/<name>.state if it keeps one, and for one that did not end, what its
   * threads were doing before it was killed.
   */
  const run = async (name: string, script: string, args: string[] = []) => {
    t.kernel.writeFile(`/tmp/${name}`, script, 0o644);
    let stuck = '';
    const look = setTimeout(() => (stuck = threads()), LOOK_MS);
    const r = await t.exec(['/usr/bin/node', ...args, `/tmp/${name}`], { cwd: '/tmp', timeoutMs: RUN_MS });
    clearTimeout(look);
    const state = await t.kernel.readFile(`/tmp/${name}.state`).then((b) => new TextDecoder().decode(b), () => '');
    const what = `exit ${r.code}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}${state && `\n--- /tmp/${name}.state\n${state}`}${stuck && `\n--- threads ${LOOK_MS} ms in\n${stuck}\n--- kernel log\n${t.logs.slice(-20).join('\n')}`}`;
    assert.equal(r.stderr, '', what);
    assert.equal(r.code, 0, what);
    return r.stdout;
  };

  it('starts the process and a thread without the runtime\'s lazy modules (src/nodejs/lazy.ts), and loads them when used', async () => {
    // The bindings whose modules are lazy (src/nodejs/bindings/index.ts): Node asks for none of them as it starts.
    const lazy = ['cares_wrap', 'crypto', 'http2', 'http_parser', 'sqlite', 'tls_wrap', 'udp_wrap', 'wasi', 'zlib'];
    const loaded = `const lazy = ${JSON.stringify(lazy)}; const loaded = () => lazy.filter((b) => process.moduleLoadList.includes(\`Internal Binding \${b}\`));`;
    const out = await run(
      'lazy.js',
      `${loaded}\nconst { Worker } = require('worker_threads');\nconsole.log(JSON.stringify(loaded()));\n` +
        `new Worker(${JSON.stringify(`${loaded} require('worker_threads').parentPort.postMessage(loaded());`)}, { eval: true }).on('message', (m) => {\n` +
        `  console.log(JSON.stringify(m));\n  console.log(require('zlib').gunzipSync(require('zlib').gzipSync('ok')).toString(), JSON.stringify(loaded()));\n});`,
    );
    assert.equal(out, '[]\n[]\nok ["zlib"]\n');
  });

  it('starts workers from a file and from code, with their data, argv, env and execArgv', async () => {
    const out = await run(
      'start.js',
      `const { Worker, isMainThread, parentPort, workerData, threadId } = require('worker_threads');
      const { once } = require('events');
      if (!isMainThread) {
        parentPort.postMessage({ data: workerData, threadId, argv: process.argv.slice(2), env: process.env.ONLY, file: process.argv[1] });
      } else (async () => {
        const w = new Worker(__filename, { workerData: { n: [1, 2n, new Map([[1, new Set(['s'])]])] }, argv: ['a', 2], env: { ONLY: 'yes' } });
        const [m] = await once(w, 'message');
        console.log(m.data.n[1] === 2n, m.data.n[2].get(1).has('s'), m.threadId === w.threadId, m.argv.join(), m.env, m.file);
        console.log('exit', (await once(w, 'exit'))[0], process.env.ONLY);
        const e = new Worker('require("worker_threads").parentPort.postMessage([process.execArgv, require("worker_threads").isMainThread, process.pid])', { eval: true, execArgv: ['--no-warnings'] });
        const [[execArgv, main, pid]] = await once(e, 'message');
        console.log(execArgv.join(), main, pid === process.pid);
      })();`,
    );
    assert.equal(out, 'true true true a,2 yes /tmp/start.js\nexit 0 undefined\n--no-warnings false true\n');
  });

  it('shares descriptors, the working directory and memory with the process', async () => {
    const out = await run(
      'share.js',
      `const { Worker } = require('worker_threads');
      const fs = require('fs');
      const fd = fs.openSync('/tmp/shared.txt', 'w');
      fs.writeSync(fd, 'main;');
      const sab = new SharedArrayBuffer(4);
      const w = new Worker('const { workerData: { fd, sab } } = require("worker_threads"); require("fs").writeSync(fd, "worker " + process.cwd() + ";"); Atomics.add(new Int32Array(sab), 0, 41);', { eval: true, workerData: { fd, sab } });
      w.on('exit', () => {
        fs.closeSync(fd);
        console.log(fs.readFileSync('/tmp/shared.txt', 'utf8'), new Int32Array(sab)[0] + 1);
      });`,
    );
    assert.equal(out, 'main;worker /tmp; 42\n');
  });

  it('passes ports and shared memory, and answers synchronously (Atomics.wait, receiveMessageOnPort)', async () => {
    const out = await run(
      'sync.js',
      `const { Worker, MessageChannel, receiveMessageOnPort } = require('worker_threads');
      const sab = new SharedArrayBuffer(4);
      const flag = new Int32Array(sab);
      const { port1, port2 } = new MessageChannel();
      const w = new Worker(\`
        const { workerData: { port, sab } } = require('worker_threads');
        const flag = new Int32Array(sab);
        port.on('message', ({ id, x }) => {
          port.postMessage({ id, square: x * x, big: 'z'.repeat(x * 1000) });
          Atomics.store(flag, 0, 1);
          Atomics.notify(flag, 0);
        });\`, { eval: true, workerData: { port: port2, sab }, transferList: [port2] });
      // Calls the worker synchronously, as synckit and piscina do: this thread blocks, the reply is taken from the port.
      const call = (id, x) => {
        Atomics.store(flag, 0, 0);
        port1.postMessage({ id, x });
        while (Atomics.load(flag, 0) === 0) if (Atomics.wait(flag, 0, 0, 10000) === 'timed-out') throw new Error('no answer');
        const { message } = receiveMessageOnPort(port1);
        return [message.id, message.square, message.big.length];
      };
      const answers = [1, 2, 300].map((x, i) => call(i, x).join(':'));
      console.log(answers.join(' '), receiveMessageOnPort(port1));
      port1.close();
      w.unref();`,
    );
    assert.equal(out, '0:1:1000 1:4:2000 2:90000:300000 undefined\n');
  });

  it('has the answer once the flag is set, not as soon as a wait returns: a late notify wakes the caller early', async () => {
    // A thread can be held up between its Atomics.store and its Atomics.notify. A caller that saw the flag set
    // without waiting on it (Atomics.wait would return 'not-equal') gets that notify in its next call's wait, before
    // the answer to that call: a caller that waits once and takes the reply gets none, here as in Node. Words of
    // `s`: the flag; the answer to call 1 is there; the caller is about to wait in call 2; it woke with the flag 0.
    const script = `const { Worker, MessageChannel, receiveMessageOnPort } = require('worker_threads');
      const [FLAG, ANSWERED, WAITING, EARLY] = [0, 1, 2, 3];
      const s = new Int32Array(new SharedArrayBuffer(16));
      const { port1, port2 } = new MessageChannel();
      const w = new Worker(\`const { workerData: { port, s } } = require('worker_threads');
        const [FLAG, ANSWERED, WAITING, EARLY] = [0, 1, 2, 3];
        port.on('message', (x) => {
          port.postMessage(x * x);
          Atomics.store(s, FLAG, 1);
          if (x !== 1) return Atomics.notify(s, FLAG);
          Atomics.store(s, ANSWERED, 1);
          Atomics.notify(s, ANSWERED);
          // The notify of call 1 comes late: once the caller waits in call 2, until it has woken (call 2 waits meanwhile).
          while (Atomics.load(s, WAITING) === 0) Atomics.wait(s, WAITING, 0, 10000);
          while (Atomics.load(s, EARLY) === 0) {
            Atomics.notify(s, FLAG);
            Atomics.wait(s, EARLY, 0, 1);
          }
        });\`, { eval: true, workerData: { port: port2, s }, transferList: [port2] });
      const call = (x) => {
        Atomics.store(s, FLAG, 0);
        port1.postMessage(x);
        if (x === 1) Atomics.wait(s, ANSWERED, 0, 10000);
        if (x === 2) {
          Atomics.store(s, WAITING, 1);
          Atomics.notify(s, WAITING);
        }
        while (Atomics.load(s, FLAG) === 0) {
          if (Atomics.wait(s, FLAG, 0, 10000) === 'timed-out') throw new Error('no answer');
          if (Atomics.load(s, FLAG) === 0) {
            Atomics.add(s, EARLY, 1);
            Atomics.notify(s, EARLY);
          }
        }
        return receiveMessageOnPort(port1).message;
      };
      console.log(call(1), call(2), call(3), Atomics.load(s, EARLY) > 0);
      port1.close();
      w.unref();`;
    assert.equal(await run('late-notify.js', script), '1 4 9 true\n');
  });

  it('takes all a thread posted while this one was blocked, at once; past 4 MiB unread, the rest comes in order after', async () => {
    // Node's receiveMessageOnPort gives every message posted by then. Here the ring holds up to 4 MiB unread (it
    // starts at 16 KiB); what is posted beyond that goes through the host and comes once this thread runs its loop.
    const script = `const { Worker, MessageChannel, receiveMessageOnPort } = require('worker_threads');
      const flag = new Int32Array(new SharedArrayBuffer(8));
      const { port1, port2 } = new MessageChannel();
      const w = new Worker(\`const { workerData: { port, flag } } = require('worker_threads');
        const big = (i) => String(i).padEnd(100000, 'z');
        for (let i = 0; i < 3000; i++) port.postMessage(i);
        for (let i = 0; i < 20; i++) port.postMessage(big(i));
        Atomics.store(flag, 0, 1);
        Atomics.notify(flag, 0);
        Atomics.wait(flag, 1, 0);
        for (let i = 0; i < 50; i++) port.postMessage(big(i));
        Atomics.store(flag, 0, 2);
        Atomics.notify(flag, 0);\`, { eval: true, workerData: { port: port2, flag }, transferList: [port2] });
      const take = () => { const got = []; for (let m; (m = receiveMessageOnPort(port1)); ) got.push(m.message); return got; };
      while (Atomics.load(flag, 0) === 0) Atomics.wait(flag, 0, 0, 10000);
      const first = take();
      console.log(first.length, first.every((m, i) => (i < 3000 ? m === i : m.length === 100000 && parseInt(m) === i - 3000)));
      Atomics.store(flag, 1, 1);
      Atomics.notify(flag, 1);
      while (Atomics.load(flag, 0) === 1) Atomics.wait(flag, 0, 1, 10000);
      const all = take();
      const sync = all.length;
      port1.on('message', (m) => {
        all.push(m);
        if (all.length < 50) return;
        console.log(sync >= 40 && sync < 50, all.every((m, i) => parseInt(m) === i));
        port1.close();
        w.unref();
      });`;
    assert.equal(await run('backlog.js', script), '3020 true\ntrue true\n');
  });

  it('takes each 100 KB message at once while it stays one behind (the ring grows to hold two)', async () => {
    // The spill is written from its start again only once all of it is taken: such a reader never empties it.
    const script = `const { Worker, MessageChannel, receiveMessageOnPort } = require('worker_threads');
      const sync = new Int32Array(new SharedArrayBuffer(8));
      const { port1, port2 } = new MessageChannel();
      const w = new Worker(\`const { workerData: { port, sync } } = require('worker_threads');
        for (let i = 0; i < 100; i++) {
          port.postMessage(String(i).padEnd(100000, 'z'));
          Atomics.store(sync, 0, i + 1);
          Atomics.notify(sync, 0);
          if (i > 0) for (let t; (t = Atomics.load(sync, 1)) < i; ) Atomics.wait(sync, 1, t, 10000);
        }\`, { eval: true, workerData: { port: port2, sync }, transferList: [port2] });
      let took = 0;
      for (let i = 0; i < 99; i++) {
        for (let p; (p = Atomics.load(sync, 0)) < i + 2; ) Atomics.wait(sync, 0, p, 10000);
        const m = receiveMessageOnPort(port1);
        if (!m || parseInt(m.message) !== i) break;
        took++;
        Atomics.store(sync, 1, i + 1);
        Atomics.notify(sync, 1);
      }
      console.log(took);
      port1.close();
      w.unref();`;
    assert.equal(await run('one-behind.js', script), '99\n');
  });

  it('takes shared memory posted between two ports of this thread at once, also after one goes (sync-message-port)', async () => {
    // As sync-message-port (sass-embedded) sets up a channel: buffers queued on both ports, one port then sent to a worker.
    const script = `const { Worker, MessageChannel, receiveMessageOnPort } = require('worker_threads');
      const { port1, port2 } = new MessageChannel();
      const [a, b] = [new SharedArrayBuffer(16), new SharedArrayBuffer(16)];
      port1.postMessage(a); port1.postMessage('text'); port1.postMessage(b);
      port2.postMessage(b);
      const got = receiveMessageOnPort(port1).message;
      new Int32Array(got)[0] = 7;
      const w = new Worker(\`const { workerData: { port }, receiveMessageOnPort } = require('worker_threads');
        const [x, t, y] = [receiveMessageOnPort(port), receiveMessageOnPort(port), receiveMessageOnPort(port)].map((m) => m?.message);
        console.log('worker', x instanceof SharedArrayBuffer, t, new Int32Array(y)[0], receiveMessageOnPort(port));\`,
        { eval: true, workerData: { port: port2 }, transferList: [port2] });
      w.on('exit', () => console.log('main', got === b, structuredClone(b) === b, new Int32Array(structuredClone(b))[0], receiveMessageOnPort(port1)));`;
    assert.equal(await run('local-sab.js', script), 'worker true text 7 undefined\nmain false false 7 undefined\n');
  });

  it('sees its children exit in a worker thread, also while the main thread waits for it (sync-child-process)', async () => {
    const script = `const { Worker } = require('worker_threads');
      const flag = new Int32Array(new SharedArrayBuffer(4));
      new Worker(\`const { spawn } = require('child_process');
        const { workerData: flag } = require('worker_threads');
        const child = spawn('/bin/sh', ['-c', 'echo out; exit 3']);
        let out = '';
        child.stdout.on('data', (d) => (out += d));
        // The main thread waits for 'exit'; the output is all there at 'close' (Node gives 'exit' no order with stdout's data).
        child.on('exit', () => { Atomics.store(flag, 0, 1); Atomics.notify(flag, 0); });
        child.on('close', (code) => console.log('child', JSON.stringify(out), code));\`,
        { eval: true, workerData: flag });
      // Blocked until the worker has seen the exit, as sass-embedded blocks for its compiler.
      console.log('main', Atomics.wait(flag, 0, 0, 20000));`;
    assert.equal(await run('worker-child.js', script), 'main ok\nchild "out\\n" 3\n');
  });

  it('clones and transfers what Node does', async () => {
    const out = await run(
      'clone.js',
      `const { MessageChannel, receiveMessageOnPort } = require('worker_threads');
      const v8 = require('v8');
      const { port1, port2 } = new MessageChannel();
      const cyclic = { list: [1, , 3], date: new Date(7), re: /x/g, err: new TypeError('bad'), u8: new Uint8Array([9]) };
      cyclic.self = cyclic;
      port1.postMessage(cyclic);
      const got = receiveMessageOnPort(port2).message;
      console.log(got.self === got, 1 in got.list, got.date.getTime(), got.re.flags, got.err instanceof TypeError, got.err.message, got.u8[0]);
      const ab = new ArrayBuffer(8);
      port1.postMessage(ab, [ab]);
      console.log(ab.byteLength, receiveMessageOnPort(port2).message.byteLength);
      try { port1.postMessage(() => {}); } catch (e) { console.log(e.name, e.message); }
      try { port1.postMessage(port2, [port2, port2]); } catch (e) { console.log(e.name, e.message); }
      const { port1: inner } = new MessageChannel();
      const moved = structuredClone({ inner }, { transfer: [inner] });
      console.log(moved.inner !== inner, moved.inner.constructor.name);
      const round = v8.deserialize(v8.serialize({ buf: Buffer.from('hi'), n: 1n }));
      console.log(round.buf.toString(), round.n, v8.serialize('x').toString('hex'));
      moved.inner.close();
      port1.close();`,
    );
    assert.equal(
      out,
      'true false 7 g true bad 9\n0 8\nDataCloneError () => {} could not be cloned.\nDataCloneError Transfer list contains duplicate MessagePort\n' +
        'true MessagePort\nhi 1n ff0f220178\n',
    );
  });

  it('reports errors, exit codes, stdio and termination', async () => {
    const out = await run(
      'exits.js',
      `const { Worker } = require('worker_threads');
      const { once } = require('events');
      (async () => {
        const thrower = new Worker('setTimeout(() => { throw new RangeError("deep " + 6 * 7); }, 1)', { eval: true });
        const [err] = await once(thrower, 'error');
        console.log(err.constructor.name, err.message, (await once(thrower, 'exit'))[0]);
        console.log((await once(new Worker('process.exitCode = 9', { eval: true }), 'exit'))[0]);
        console.log((await once(new Worker('process.exit(7); console.log("never")', { eval: true }), 'exit'))[0]);
        const loud = new Worker('console.log("out of the worker"); console.error("err of the worker")', { eval: true, stdout: true, stderr: true });
        let text = '';
        loud.stdout.on('data', (d) => (text += d));
        loud.stderr.on('data', (d) => (text += d));
        await once(loud, 'exit');
        console.log(JSON.stringify(text));
        new Worker('console.log("inherited stdout")', { eval: true });
        const spin = new Worker('require("worker_threads").parentPort.postMessage("go"); for (;;);', { eval: true });
        await once(spin, 'message');
        const t0 = performance.now();
        console.log('terminated', await spin.terminate(), performance.now() - t0 < 5000);
      })();`,
    );
    assert.equal(
      out.split('\n').sort().join('\n'),
      ['RangeError deep 42 1', '9', '7', '"out of the worker\\nerr of the worker\\n"', 'inherited stdout', 'terminated 1 true', '']
        .sort()
        .join('\n'),
    );
  });

  it('runs a pool of workers on CPU work, reporting through ports', async () => {
    const out = await run(
      'pool.js',
      `const { Worker, MessageChannel } = require('worker_threads');
      const code = \`
        const { parentPort } = require('worker_threads');
        parentPort.on('message', ({ port, from, to }) => {
          let count = 0;
          for (let n = Math.max(from, 2); n < to; n++) {
            let prime = true;
            for (let d = 2; d * d <= n; d++) if (n % d === 0) { prime = false; break; }
            if (prime) count++;
          }
          port.postMessage(count);
          port.close();
        });\`;
      const workers = Array.from({ length: 4 }, () => new Worker(code, { eval: true }));
      const chunks = Array.from({ length: 8 }, (_, i) => [i * 25000, (i + 1) * 25000]);
      Promise.all(chunks.map(([from, to], i) => new Promise((resolve) => {
        const { port1, port2 } = new MessageChannel();
        port1.once('message', resolve);
        workers[i % 4].postMessage({ port: port2, from, to }, [port2]);
      }))).then((counts) => {
        console.log(counts.reduce((a, b) => a + b), counts.length);
        return Promise.all(workers.map((w) => w.terminate()));
      });`,
    );
    assert.equal(out, '17984 8\n');
  });

  it('wakes threads with Atomics.notify and carries BroadcastChannel messages', async () => {
    const out = await run(
      'atomics.js',
      `const { Worker, BroadcastChannel } = require('worker_threads');
      const sab = new SharedArrayBuffer(8);
      const cell = new Int32Array(sab);
      const w = new Worker(\`
        const { workerData: cell, BroadcastChannel } = require('worker_threads');
        Atomics.wait(cell, 0, 0);
        Atomics.store(cell, 1, Atomics.load(cell, 0) * 2);
        Atomics.notify(cell, 1);
        const bc = new BroadcastChannel('news');
        bc.onmessage = (e) => { bc.postMessage('ack ' + e.data); bc.close(); };
        require('worker_threads').parentPort.postMessage('listening');\`, { eval: true, workerData: cell });
      setTimeout(() => {
        Atomics.store(cell, 0, 21);
        Atomics.notify(cell, 0);
        Atomics.wait(cell, 1, 0, 10000);
        console.log(Atomics.load(cell, 1));
      }, 20);
      const bc = new BroadcastChannel('news');
      bc.onmessage = (e) => { console.log(e.data); bc.close(); };
      w.once('message', () => bc.postMessage('hello'));`,
    );
    assert.equal(out, '42\nack hello\n');
  });

  it('delivers what threads post just before they end (BroadcastChannel)', async () => {
    // Each thread posts and ends at once: the kernel may hear of its end before its message, which still arrives.
    // The script notes how many messages it has and how its threads ended, for the report if it does not end.
    const out = await run(
      'last-words.js',
      `const { Worker, BroadcastChannel } = require('worker_threads');
      const fs = require('fs');
      const bc = new BroadcastChannel('bye');
      let got = 0;
      const ended = [];
      const note = () => fs.writeFileSync('/tmp/last-words.js.state', got + ' messages; ' + ended.length + ' threads ended: ' + ended.join(' ') + '\\n');
      bc.onmessage = () => { got++; note(); if (got === 50) { console.log('all', got); bc.close(); } };
      for (let i = 0; i < 50; i++) new Worker("const bc = new (require('worker_threads').BroadcastChannel)('bye'); bc.postMessage(1); bc.close();", { eval: true }).on('exit', (code) => { ended.push(code); note(); });`,
    );
    assert.equal(out, 'all 50\n');
  });

  it('ends a worker over its heap limit, and kills a process over the box memory limit', async () => {
    const out = await run(
      'oom.js',
      `const { Worker } = require('worker_threads');
      const w = new Worker('const keep = []; for (;;) keep.push(new Array(1e5).fill({}));', { eval: true, resourceLimits: { maxOldGenerationSizeMb: 64 } });
      console.log(JSON.stringify(w.resourceLimits));
      w.on('error', (e) => console.log(e.code, e.message));
      w.on('exit', (code) => console.log('exit', code));`,
    );
    assert.equal(
      out,
      '{"maxYoungGenerationSizeMb":48,"maxOldGenerationSizeMb":64,"codeRangeSizeMb":0,"stackSizeMb":4}\n' +
        'ERR_WORKER_OUT_OF_MEMORY Worker terminated due to reaching memory limit: JS heap out of memory\nexit 1\n',
    );
    const small = boot({ kernel: { jsExecutables: true, memoryLimitMb: 96 } });
    try {
      small.kernel.writeFile('/tmp/grow.js', 'const keep = []; for (;;) keep.push(new Array(1e5).fill({}));', 0o644);
      const r = await small.exec(['/usr/bin/node', '/tmp/grow.js']);
      assert.equal(r.signal, 9);
      assert.match(r.stderr + small.logs.join('\n'), /out of memory/);
    } finally {
      small.stop();
    }
  });

  it('leaves nothing of a worker the kernel refused: no descriptor, no worker made for its heap limit', async () => {
    const few = boot({ kernel: { jsExecutables: true, limits: { tasks: 4 } } });
    try {
      // Workers made with a heap limit of their own are not pooled ones: counted here as they are made.
      let made = 0;
      const platform = few.kernel.platform as LimitingPlatform;
      const create = platform.createProcessWorker.bind(platform);
      platform.createProcessWorker = (limits) => {
        if (limits) made++;
        return create(limits);
      };
      few.kernel.writeFile(
        '/tmp/refused.js',
        `const { Worker } = require('worker_threads');
        const fds = () => require('fs').readdirSync('/proc/self/fd').length;
        const start = (options) => new Promise((resolve) => {
          const w = new Worker('setInterval(() => {}, 1000)', { eval: true, ...options });
          w.once('online', () => resolve(w));
          w.once('error', (e) => resolve(e.code));
        });
        (async () => {
          const live = [];
          for (let w; typeof (w = await start({})) !== 'string'; ) live.push(w);
          const before = fds();
          const codes = [];
          for (let i = 0; i < 6; i++) codes.push(await start(i % 2 ? { resourceLimits: { maxOldGenerationSizeMb: 64 } } : {}));
          console.log(live.length, [...new Set(codes)].join(), fds() - before);
          for (const w of live) await w.terminate();
        })();`,
        0o644,
      );
      const r = await few.exec(['/usr/bin/node', '/tmp/refused.js'], { cwd: '/tmp', timeoutMs: RUN_MS });
      assert.equal(r.stdout, '3 ERR_WORKER_INIT_FAILED 0\n', `exit ${r.code}\n${r.stderr}`);
      assert.equal(made, 0);
    } finally {
      few.stop();
    }
  });

  it('implements MessagePort init hook, prototype shape, close/receive ordering, private transfer flags, and moveMessagePortToContext', async () => {
    const code = `
      const assert = require('node:assert');
      const async_hooks = require('node:async_hooks');
      const fs = require('node:fs');
      const util = require('node:util');
      const vm = require('node:vm');
      const { once } = require('node:events');
      const {
        MessageChannel,
        MessagePort,
        Worker,
        markAsUncloneable,
        markAsUntransferable,
        isMarkedAsUntransferable,
        moveMessagePortToContext,
      } = require('node:worker_threads');

      // 1. MessagePort.prototype own property names match Node (no getAsyncId/getProviderType).
      assert.deepStrictEqual(Object.getOwnPropertyNames(MessagePort.prototype).sort(), [
        'close', 'constructor', 'hasRef', 'onmessage', 'onmessageerror', 'postMessage', 'ref', 'start', 'unref',
      ]);

      // 2. Inspecting MessagePort during async_hooks init sees active: true, refed: false without extra symbols.
      const inspected = [];
      const hook = async_hooks.createHook({
        init(_id, type, _trigger, resource) {
          if (type === 'MESSAGEPORT') inspected.push(util.inspect(resource));
        },
      }).enable();
      const chInit = new MessageChannel();
      hook.disable();
      assert.deepStrictEqual(inspected, [
        'MessagePort { active: true, refed: false }',
        'MessagePort { active: true, refed: false }',
      ]);
      chInit.port1.close();
      chInit.port2.close();

      // 3. markAsUncloneable / markAsUntransferable / DOMException: no Object.prototype, DOMException, or globalThis private symbols.
      assert.deepStrictEqual(Object.getOwnPropertySymbols(Object.prototype), []);
      assert.strictEqual(
        Object.getOwnPropertySymbols(globalThis).some((s) => /entry_point_(promise|module)/.test(String(s))),
        false,
      );
      const de = new DOMException('x', 'AbortError');
      assert.deepStrictEqual(Object.getOwnPropertySymbols(de), []);
      assert.deepStrictEqual(Object.getOwnPropertySymbols({ ...de }), []);
      assert.deepStrictEqual(Object.getOwnPropertySymbols(AbortSignal.abort().reason), []);
      assert.strictEqual(util.types.isProxy(DOMException), false);
      assert.strictEqual(String(DOMException).startsWith('class DOMException'), true, String(DOMException).slice(0, 60));
      assert.doesNotMatch(de.stack, /Object\\.construct/);
      {
        const prevLimit = Error.stackTraceLimit;
        Error.stackTraceLimit = 2;
        try {
          const limited = (function callerForDomExStack() { return new DOMException('lim'); })();
          assert.match(limited.stack, /callerForDomExStack/, limited.stack);
          assert.doesNotMatch(limited.stack, /Object\\.construct|h5box:node/);
        } finally {
          Error.stackTraceLimit = prevLimit;
        }
      }
      class SubDomEx extends DOMException {}
      const subDe = (function callerForSubDomEx() { return new SubDomEx('sub'); })();
      assert.ok(subDe instanceof SubDomEx && subDe instanceof DOMException);
      assert.deepStrictEqual(Object.getOwnPropertySymbols(subDe), []);
      assert.doesNotMatch(subDe.stack.split('\\n').slice(0, 4).join('\\n'), /Object\\.construct|h5box:node/);
      const clonedDe = structuredClone(de);
      assert.ok(clonedDe instanceof DOMException);
      assert.strictEqual(clonedDe.message, 'x');
      assert.strictEqual(clonedDe.name, 'AbortError');
      assert.deepStrictEqual(Object.getOwnPropertySymbols(clonedDe), []);
      const uncloneDe = new DOMException('no-clone');
      markAsUncloneable(uncloneDe);
      assert.throws(() => structuredClone(uncloneDe), { name: 'DataCloneError', code: 25 });
      if (typeof globalThis.QuotaExceededError === 'function') {
        assert.strictEqual(
          String(QuotaExceededError).startsWith('class QuotaExceededError'),
          true,
          String(QuotaExceededError).slice(0, 60),
        );
        const qe = (function callerForQuotaErr() { return new QuotaExceededError('q', { quota: 1, requested: 2 }); })();
        assert.match(qe.stack.split('\\n').slice(0, 4).join('\\n'), /callerForQuotaErr/, qe.stack);
        assert.doesNotMatch(qe.stack.split('\\n').slice(0, 4).join('\\n'), /Object\\.construct|h5box:node/);
        assert.deepStrictEqual(Object.getOwnPropertySymbols(qe), []);
        const clonedQe = structuredClone(qe);
        assert.strictEqual(clonedQe.quota, 1);
        assert.strictEqual(clonedQe.requested, 2);
        assert.deepStrictEqual(Object.getOwnPropertySymbols(clonedQe), []);
      }
      class ProtoCheck {}
      markAsUntransferable(ProtoCheck.prototype);
      assert.strictEqual(isMarkedAsUntransferable(ProtoCheck.prototype), true);
      assert.strictEqual(isMarkedAsUntransferable(new ProtoCheck()), false);
      assert.strictEqual(Object.getOwnPropertySymbols(ProtoCheck.prototype).length, 0);

      const ab = new ArrayBuffer(8);
      markAsUncloneable(ab);
      assert.deepStrictEqual(structuredClone(ab), ab);
      assert.strictEqual(Object.getOwnPropertySymbols(ab).length, 0);

      const uncloneBlob = new Blob(['hi']);
      markAsUncloneable(uncloneBlob);
      assert.throws(() => structuredClone(uncloneBlob), { name: 'DataCloneError', code: 25 });

      // 4. Closing a port while receiving still delivers already-queued messages.
      (async () => {
        const { port1, port2 } = new MessageChannel();
        const got = [];
        const closed = new Promise((resolve) => port1.once('close', resolve));
        port1.on('message', (m) => { got.push(m); port1.close(); });
        port2.postMessage('one');
        port2.postMessage('two');
        await closed;
        assert.deepStrictEqual(got, ['one', 'two']);

        // 5. Waiting sequentially with once() after peer close still receives all queued messages.
        const w = new Worker(\`
          require('worker_threads').parentPort.on('message', ({ port }) => {
            port.postMessage('first');
            port.postMessage('second');
            port.close();
          });
        \`, { eval: true });
        for (let i = 0; i < 20; i++) {
          const c = new MessageChannel();
          w.postMessage({ port: c.port2 }, [c.port2]);
          assert.deepStrictEqual(await once(c.port1, 'message'), ['first']);
          assert.deepStrictEqual(await once(c.port1, 'message'), ['second']);
        }
        await w.terminate();

        // 6. moveMessagePortToContext rejects closing ports, uses separate prototype, and discards FileHandle with fd close.
        const chClosed = new MessageChannel();
        chClosed.port2.close();
        assert.throws(() => moveMessagePortToContext(chClosed.port2, {}), { code: 'ERR_CLOSED_MESSAGE_PORT' });

        fs.writeFileSync('/tmp/fh-move.txt', 'data');
        const fh = await fs.promises.open('/tmp/fh-move.txt', 'r');
        const origFd = fh.fd;
        const chMove = new MessageChannel();
        const moved = moveMessagePortToContext(chMove.port2, vm.createContext());
        assert.strictEqual(moved instanceof MessagePort, false);
        assert.strictEqual(moved.onmessage, undefined);
        let sawErrCode = '';
        let sawSecond = '';
        const done = new Promise((resolve) => {
          moved.onmessageerror = (ev) => { sawErrCode = ev.data.code; };
          moved.onmessage = (ev) => { sawSecond = ev.data; chMove.port1.close(); resolve(); };
        });
        moved.start();
        chMove.port1.postMessage(fh, [fh]);
        chMove.port1.postMessage('second');
        await done;
        assert.strictEqual(sawErrCode, 'ERR_MESSAGE_TARGET_CONTEXT_UNAVAILABLE');
        assert.strictEqual(sawSecond, 'second');
        assert.throws(() => fs.fstatSync(origFd), { code: 'EBADF' });

        console.log('ok');
      })().catch((e) => { console.error(e); process.exit(1); });
    `;
    const r = await t.exec(['/usr/bin/node', '-e', code], { cwd: '/tmp', timeoutMs: RUN_MS });
    assert.equal(r.code, 0, r.stderr || r.stdout);
    assert.equal(r.stdout, 'ok\n');

    const esmCheck = await t.exec(
      [
        '/usr/bin/node',
        '--input-type=module',
        '-e',
        `import assert from 'node:assert';
         const syms = Object.getOwnPropertySymbols(globalThis).map(String);
         assert.strictEqual(syms.some((s) => /entry_point_(promise|module)/.test(s)), false, syms.join(','));
         assert.deepStrictEqual(Object.getOwnPropertySymbols(new DOMException('x')), []);
         console.log('esm-ok');`,
      ],
      { cwd: '/tmp', timeoutMs: RUN_MS },
    );
    assert.equal(esmCheck.code, 0, esmCheck.stderr || esmCheck.stdout);
    assert.equal(esmCheck.stdout, 'esm-ok\n');
  });

  it('SHARE_ENV, execArgv/NODE_OPTIONS validation, trackUnmanagedFds, hasRef/async_hooks, TLA, rss, and prototype safety', async () => {
    const code = `
      const assert = require('node:assert');
      const async_hooks = require('node:async_hooks');
      const fs = require('node:fs');
      const { execFileSync, spawnSync } = require('node:child_process');
      const { Worker, SHARE_ENV, MessageChannel } = require('node:worker_threads');

      (async () => {
        // 1. SHARE_ENV live two-way sync (set & delete).
        process.env.H5_SHARED_KEY = 'from-main';
        const wEnv = new Worker(\`
          const assert = require('node:assert');
          const { parentPort } = require('node:worker_threads');
          assert.strictEqual(process.env.H5_SHARED_KEY, 'from-main');
          process.env.H5_SHARED_CHILD = 'from-worker';
          delete process.env.H5_SHARED_KEY;
          parentPort.postMessage('synced');
        \`, { eval: true, env: SHARE_ENV });
        await new Promise((resolve, reject) => {
          wEnv.once('message', (m) => { assert.strictEqual(m, 'synced'); });
          wEnv.once('error', reject);
          wEnv.once('exit', (c) => { assert.strictEqual(c, 0); resolve(); });
        });
        assert.strictEqual(process.env.H5_SHARED_CHILD, 'from-worker');
        assert.strictEqual(process.env.H5_SHARED_KEY, undefined);
        delete process.env.H5_SHARED_CHILD;

        // 2. Worker execArgv & NODE_OPTIONS validation (exact Node message wording) + --trace-exit.
        for (const [bad, expected] of [
          [['--unknown-h5-flag'], 'Initiated Worker with invalid execArgv flags: --unknown-h5-flag'],
          [['--title=nope'], 'Initiated Worker with invalid execArgv flags: --title=nope'],
          [['--expose-gc'], 'Initiated Worker with invalid execArgv flags: --expose-gc'],
          [['--redirect-warnings'], 'Initiated Worker with invalid execArgv flags: --redirect-warnings requires an argument'],
        ]) {
          assert.throws(() => new Worker('', { eval: true, execArgv: bad }), {
            code: 'ERR_WORKER_INVALID_EXEC_ARGV',
            message: expected,
          });
        }
        assert.throws(
          () => new Worker('', { eval: true, env: { ...process.env, NODE_OPTIONS: '--unknown-h5-flag' } }),
          {
            code: 'ERR_WORKER_INVALID_EXEC_ARGV',
            message: 'Initiated Worker with invalid NODE_OPTIONS env variable: --unknown-h5-flag is not allowed in NODE_OPTIONS',
          },
        );
        // Per-process flag in NODE_OPTIONS is allowed, and --trace-exit logs stack trace on process stderr.
        const traceRes = spawnSync(process.execPath, [
          '-e',
          \`const { Worker } = require('node:worker_threads');
           new Worker('process.exit(0);', { eval: true, env: { ...process.env, NODE_OPTIONS: '--title=ok --trace-exit' } });\`,
        ], { encoding: 'utf8' });
        assert.strictEqual(traceRes.status, 0, traceRes.stderr);
        assert.match(traceRes.stderr, /Exited the environment with code 0/);

        // 3. trackUnmanagedFds closes leaked fds by default and leaves them open when false.
        fs.writeFileSync('/tmp/unmanaged-fd.txt', 'hello');
        const wTracked = new Worker(\`
          const fs = require('node:fs');
          const { parentPort } = require('node:worker_threads');
          const fd = fs.openSync('/tmp/unmanaged-fd.txt', 'r');
          parentPort.postMessage(fd);
        \`, { eval: true });
        let leakedFd = -1;
        await new Promise((resolve, reject) => {
          wTracked.once('message', (fd) => { leakedFd = fd; });
          wTracked.once('error', reject);
          wTracked.once('exit', (c) => { assert.strictEqual(c, 0); resolve(); });
        });
        assert.ok(leakedFd >= 3);
        assert.throws(() => fs.fstatSync(leakedFd), { code: 'EBADF' });

        const wUntracked = new Worker(\`
          const fs = require('node:fs');
          const { parentPort } = require('node:worker_threads');
          const fd = fs.openSync('/tmp/unmanaged-fd.txt', 'r');
          parentPort.postMessage(fd);
        \`, { eval: true, trackUnmanagedFds: false });
        let keptFd = -1;
        await new Promise((resolve, reject) => {
          wUntracked.once('message', (fd) => { keptFd = fd; });
          wUntracked.once('error', reject);
          wUntracked.once('exit', (c) => { assert.strictEqual(c, 0); resolve(); });
        });
        assert.ok(keptFd >= 3);
        assert.ok(fs.fstatSync(keptFd).size === 5);
        fs.closeSync(keptFd);

        // 4. WORKER async_hooks init/destroy + handle.hasRef() across exit + MessagePort.hasRef().
        const events = [];
        const hook = async_hooks.createHook({
          init(id, type) { if (type === 'WORKER') events.push(['init', id]); },
          destroy(id) { events.push(['destroy', id]); },
        }).enable();
        const wRef = new Worker('setTimeout(() => {}, 20);', { eval: true });
        const sym = Object.getOwnPropertySymbols(wRef).find((s) => s.description === 'kHandle');
        const handle = wRef[sym];
        assert.strictEqual(handle.hasRef(), true);
        let hasRefInExit;
        await new Promise((resolve, reject) => {
          wRef.once('error', reject);
          wRef.once('exit', (c) => {
            assert.strictEqual(c, 0);
            hasRefInExit = handle.hasRef();
            resolve();
          });
        });
        await new Promise((r) => setTimeout(r, 10));
        hook.disable();
        assert.strictEqual(hasRefInExit, true);
        assert.strictEqual(handle.hasRef(), undefined);
        const workerInit = events.find((e) => e[0] === 'init');
        assert.ok(workerInit, 'expected WORKER async_hooks init');
        assert.ok(events.some((e) => e[0] === 'destroy' && e[1] === workerInit[1]), 'expected WORKER destroy');

        const { port1, port2 } = new MessageChannel();
        assert.strictEqual(port1.hasRef(), false);
        port1.ref();
        assert.strictEqual(port1.hasRef(), true);
        port1.unref();
        assert.strictEqual(port1.hasRef(), false);
        port1.close();
        port2.close();

        // 5. Unsettled top-level await exits with code 13 and prints Node's warning with file:line, source, and caret;
        //    --abort-on-uncaught-exception in main does not abort when a worker throws.
        const tlaWorkerRes = spawnSync(process.execPath, [
          '-e',
          \`const assert = require('node:assert');
           const { Worker } = require('node:worker_threads');
           const w = new Worker(new URL('data:text/javascript,await new Promise(() => {});'));
           w.once('exit', (c) => assert.strictEqual(c, 13));\`,
        ], { encoding: 'utf8' });
        assert.strictEqual(tlaWorkerRes.status, 0, tlaWorkerRes.stderr);
        assert.ok(
          tlaWorkerRes.stderr.includes(
            'Warning: Detected unsettled top-level await at data:text/javascript,await new Promise(() => {});:1\\nawait new Promise(() => {});\\n^',
          ),
          tlaWorkerRes.stderr,
        );

        fs.writeFileSync('/tmp/tla-dep.mjs', 'await Promise.resolve();\\n  await new Promise(() => {});\\n');
        fs.writeFileSync('/tmp/tla-entry.mjs', 'import "./tla-dep.mjs";\\n');
        const tlaFileRes = spawnSync(process.execPath, ['/tmp/tla-entry.mjs'], { encoding: 'utf8' });
        assert.strictEqual(tlaFileRes.status, 13);
        assert.ok(
          tlaFileRes.stderr.includes(
            'Warning: Detected unsettled top-level await at file:///tmp/tla-dep.mjs:2\\n  await new Promise(() => {});\\n  ^',
          ),
          tlaFileRes.stderr,
        );

        const outAbort = execFileSync(process.execPath, [
          '--abort-on-uncaught-exception',
          '-e',
          \`const { Worker } = require('node:worker_threads');
           const w = new Worker('throw new Error("worker-boom");', { eval: true });
           w.on('error', (e) => console.log('caught:' + e.message));\`,
        ], { encoding: 'utf8' });
        assert.strictEqual(outAbort.trim(), 'caught:worker-boom');

        // 6. process.memoryUsage().rss reports this worker's heapTotal (never the host process's rss).
        const mem = process.memoryUsage();
        assert.ok(mem.rss > 0);
        assert.strictEqual(mem.rss, mem.heapTotal);
        assert.ok(process.memoryUsage.rss() > 0);
        assert.ok(mem.rss < ${process.memoryUsage().rss}, 'box rss must not leak host process rss');

        // 7. Tampering with Object.keys and collection iterators in a worker does not break postMessage/terminate.
        const wProto = new Worker(\`
          const { parentPort } = require('node:worker_threads');
          let calls = 0;
          Object.keys = () => { calls++; return []; };
          Array.prototype[Symbol.iterator] = () => { calls++; throw new Error('array iter'); };
          Map.prototype[Symbol.iterator] = () => { calls++; throw new Error('map iter'); };
          Set.prototype[Symbol.iterator] = () => { calls++; throw new Error('set iter'); };
          parentPort.postMessage({ a: 1, b: [2, 3], calls });
          setInterval(() => {}, 1000);
        \`, { eval: true });
        const msg = await new Promise((resolve, reject) => {
          wProto.once('message', resolve);
          wProto.once('error', reject);
        });
        assert.deepStrictEqual(msg, { a: 1, b: [2, 3], calls: 0 });
        const termCode = await wProto.terminate();
        assert.strictEqual(termCode, 1);

        console.log('ok');
      })().catch((e) => { console.error(e); process.exit(1); });
    `;
    const r = await t.exec(['/usr/bin/node', '-e', code], { cwd: '/tmp', timeoutMs: RUN_MS });
    assert.equal(r.code, 0, r.stderr || r.stdout);
    assert.equal(r.stdout, 'ok\n');
  });

  it('SHARE_ENV does not deadlock when a writing worker is terminated and stays consistent under multi-thread writes', async () => {
    const code = `
      const assert = require('node:assert');
      const { Worker, SHARE_ENV } = require('node:worker_threads');

      (async () => {
        // 0. Enabling SHARE_ENV must preserve process.env identity and keep prior references synced on write/delete/read.
        const { env } = process;
        env.H5_REF_KEEP = 'before';
        env.H5_REF_DEL = 'gone';
        const wRef = new Worker(\`
          const { parentPort } = require('node:worker_threads');
          parentPort.on('message', (step) => {
            if (step === 'check1') {
              process.env.H5_FROM_WORKER = 'w1';
              parentPort.postMessage({
                keep: process.env.H5_REF_KEEP,
                added: process.env.H5_REF_ADDED,
                del: process.env.H5_REF_DEL,
                hasDel: 'H5_REF_DEL' in process.env,
              });
            }
          });
        \`, { eval: true, env: SHARE_ENV });
        assert.strictEqual(env, process.env);
        env.H5_REF_ADDED = 'after';
        delete env.H5_REF_DEL;
        const seen = await new Promise((resolve, reject) => {
          wRef.once('message', resolve);
          wRef.once('error', reject);
          wRef.postMessage('check1');
        });
        assert.deepStrictEqual(seen, { keep: 'before', added: 'after', del: undefined, hasDel: false });
        assert.strictEqual(env.H5_FROM_WORKER, 'w1');
        assert.strictEqual(env, process.env);
        await wRef.terminate();
        delete env.H5_REF_KEEP;
        delete env.H5_REF_ADDED;
        delete env.H5_FROM_WORKER;

        // 1. Terminate a worker spinning tightly on process.env writes (multiple rounds).
        for (let round = 0; round < 5; round++) {
          process.env.H5_SPIN = '0';
          const w = new Worker(\`
            const { parentPort } = require('node:worker_threads');
            parentPort.postMessage('go');
            for (let i = 1; ; i++) process.env.H5_SPIN = String(i);
          \`, { eval: true, env: SHARE_ENV });
          await new Promise((resolve, reject) => {
            w.once('message', resolve);
            w.once('error', reject);
          });
          await new Promise((r) => setTimeout(r, 50));
          await w.terminate();
          // Both read and write on main thread must complete immediately with intact value.
          const last = process.env.H5_SPIN;
          assert.match(last, /^\\d+$/);
          process.env.H5_AFTER_KILL = 'round-' + round;
          assert.strictEqual(process.env.H5_AFTER_KILL, 'round-' + round);
        }
        delete process.env.H5_SPIN;
        delete process.env.H5_AFTER_KILL;

        // 1b. Un-awaited w.terminate() followed immediately by process.env write (main thread parent).
        for (let round = 0; round < 5; round++) {
          process.env.H5_SYNC_SPIN = '0';
          const w = new Worker(\`
            const { parentPort } = require('node:worker_threads');
            parentPort.postMessage('go');
            for (let i = 1; ; i++) process.env.H5_SYNC_SPIN = String(i);
          \`, { eval: true, env: SHARE_ENV });
          await new Promise((resolve, reject) => {
            w.once('message', resolve);
            w.once('error', reject);
          });
          await new Promise((r) => setTimeout(r, 50));
          const done = w.terminate();
          // Must not deadlock even before awaiting terminate() or yielding to the event loop.
          process.env.H5_SYNC_AFTER = 'main-' + round;
          assert.strictEqual(process.env.H5_SYNC_AFTER, 'main-' + round);
          assert.match(process.env.H5_SYNC_SPIN, /^\\d+$/);
          await done;
        }
        delete process.env.H5_SYNC_SPIN;
        delete process.env.H5_SYNC_AFTER;

        // 1c. Un-awaited w.terminate() followed immediately by process.env write (Worker parent -> child Worker).
        const parentWorker = new Worker(\`
          const assert = require('node:assert');
          const { Worker, SHARE_ENV, parentPort } = require('node:worker_threads');
          (async () => {
            for (let round = 0; round < 3; round++) {
              process.env.H5_NESTED_SPIN = '0';
              const child = new Worker(\\\`
                const { parentPort } = require('node:worker_threads');
                parentPort.postMessage('go');
                for (let i = 1; ; i++) process.env.H5_NESTED_SPIN = String(i);
              \\\`, { eval: true, env: SHARE_ENV });
              await new Promise((resolve, reject) => {
                child.once('message', resolve);
                child.once('error', reject);
              });
              await new Promise((r) => setTimeout(r, 50));
              const done = child.terminate();
              process.env.H5_NESTED_AFTER = 'worker-' + round;
              assert.strictEqual(process.env.H5_NESTED_AFTER, 'worker-' + round);
              assert.match(process.env.H5_NESTED_SPIN, /^\\\\d+$/);
              await done;
            }
            parentPort.postMessage('nested-ok');
          })().catch((e) => { console.error(e); process.exit(1); });
        \`, { eval: true, env: SHARE_ENV });
        const nestedRes = await new Promise((resolve, reject) => {
          parentWorker.once('message', resolve);
          parentWorker.once('error', reject);
          parentWorker.once('exit', (c) => { if (c !== 0) reject(new Error('parentWorker exit ' + c)); });
        });
        assert.strictEqual(nestedRes, 'nested-ok');
        await new Promise((resolve) => parentWorker.once('exit', resolve));
        delete process.env.H5_NESTED_SPIN;
        delete process.env.H5_NESTED_AFTER;

        // 2. Concurrent multi-thread writes (including growth past the 32 KiB initial slot).
        const workers = [];
        for (let id = 0; id < 4; id++) {
          workers.push(new Promise((resolve, reject) => {
            const w = new Worker(\`
              const { workerData } = require('node:worker_threads');
              const key = 'H5_CONC_' + workerData.id;
              const bigKey = 'H5_BIG_' + workerData.id;
              for (let i = 0; i < 60; i++) {
                process.env[key] = workerData.id + ':' + i;
                if (i === 30) process.env[bigKey] = 'x'.repeat(12000) + ':' + workerData.id;
              }
            \`, { eval: true, env: SHARE_ENV, workerData: { id } });
            w.once('error', reject);
            w.once('exit', (c) => {
              if (c !== 0) reject(new Error('exit ' + c));
              else resolve();
            });
          }));
        }
        // Interleave reads and writes from main while workers write concurrently.
        for (let i = 0; i < 60; i++) {
          process.env.H5_MAIN_CONC = String(i);
          void process.env.H5_CONC_0;
        }
        await Promise.all(workers);
        assert.strictEqual(process.env.H5_MAIN_CONC, '59');
        for (let id = 0; id < 4; id++) {
          assert.strictEqual(process.env['H5_CONC_' + id], id + ':59');
          assert.strictEqual(process.env['H5_BIG_' + id], 'x'.repeat(12000) + ':' + id);
          delete process.env['H5_CONC_' + id];
          delete process.env['H5_BIG_' + id];
        }
        delete process.env.H5_MAIN_CONC;

        console.log('ok');
      })().catch((e) => { console.error(e); process.exit(1); });
    `;
    const r = await t.exec(['/usr/bin/node', '-e', code], { cwd: '/tmp', timeoutMs: RUN_MS });
    assert.equal(r.code, 0, r.stderr || r.stdout);
    assert.equal(r.stdout, 'ok\n');
  });

  it('SHARE_ENV stays intact when host worker termination is delayed (browser TERMINATE_DELAY_MS window)', async () => {
    const base = createNodePlatform();
    const create = base.createProcessWorker.bind(base);
    const delayed: LimitingPlatform = {
      ...base,
      createProcessWorker(limits) {
        const w = create(limits);
        const origTerminate = w.terminate.bind(w);
        w.terminate = () =>
          new Promise<void>((resolve) => {
            setTimeout(() => {
              Promise.resolve(origTerminate()).then(
                () => resolve(),
                () => resolve(),
              );
            }, 100);
          });
        return w;
      },
    };
    const kernel = new Kernel({ platform: delayed, jsExecutables: true, workerPool: 0 });
    kernel.start();
    try {
      kernel.mkdirp('/tmp');
      kernel.mkdirp('/usr/bin');
      installFile(kernel, NODE_RUNTIME, '/usr/bin/node');
      const code = `
        const assert = require('node:assert');
        const { Worker, SHARE_ENV } = require('node:worker_threads');
        (async () => {
          for (let round = 0; round < 6; round++) {
            const w = new Worker(\`
              const { parentPort } = require('node:worker_threads');
              const pad = 'v'.repeat(3072);
              parentPort.postMessage('go');
              for (let i = 0; ; i++) {
                process.env['H5_BIG_' + (i % 40)] = i + ':' + pad;
              }
            \`, { eval: true, env: SHARE_ENV });
            await new Promise((resolve, reject) => {
              w.once('message', resolve);
              w.once('error', reject);
            });
            await new Promise((r) => setTimeout(r, 30));
            const done = w.terminate();
            // After terminate() initiates kill, the killed worker must no longer race on SharedEnv.
            process.env.H5_MARK = 'r-' + round;
            await new Promise((r) => setTimeout(r, 40));
            assert.strictEqual(process.env.H5_MARK, 'r-' + round, 'round ' + round + ' mark overwritten');
            await done;
            assert.strictEqual(process.env.H5_MARK, 'r-' + round, 'round ' + round + ' mark after await');
          }
          console.log('delayed-ok');
        })().catch((e) => { console.error(e); process.exit(1); });
      `;
      const r = await runKernel(kernel, {
        path: '/usr/bin/node',
        argv: ['/usr/bin/node', '-e', code],
        cwd: '/tmp',
        timeoutMs: RUN_MS,
      });
      assert.equal(r.code, 0, `exit ${r.code}\n${r.stderr || r.stdout}`);
      assert.equal(r.stdout, 'delayed-ok\n');
    } finally {
      kernel.stop();
    }
  });
});



