// Debugging a box's Node.js program with the browser's own debugger, as its
// developer tools do, through the DevTools protocol (Chromium only: Playwright
// offers it there). A box has no Node inspector of its own (node:inspector
// says so): the program runs on the page's engine, its files compiled with
// //# sourceURL. So a breakpoint set by the file's path hits, with its local
// variables, in the program's process worker (which Chromium starts inside
// the kernel worker: sessions are attached level by level), and
// `node --inspect-brk` stops on the first line of the main module, CommonJS
// or ES module. Skipped without /usr/bin/node.

// A worker may end while it is being talked to (a short-lived process): calls to it then fail with "No session
// with given id", in handlers nobody awaits. There is nothing to do there; anything else still fails the run.
const GONE = 'No session with given id';
const unlessGone = (err) => {
  if (!err?.message?.includes(GONE)) throw err;
};
const settled = (result) => void (typeof result?.then === 'function' && result.then(undefined, unlessGone));

/** Sessions of the DevTools protocol, the page's and, level by level, those of its workers (not flattened). */
function protocol(cdp) {
  let nextId = 1;
  const session = (send, on) => {
    const pending = new Map();
    const listeners = new Map();
    let gone = false;
    const s = {
      call: (method, params = {}) =>
        new Promise((resolve, reject) => {
          if (gone) return reject(new Error(`${GONE} (the target went)`));
          const id = nextId++;
          pending.set(id, { resolve, reject });
          send({ id, method, params }).catch(reject);
        }),
      on: (method, fn) => listeners.set(method, [...(listeners.get(method) ?? []), fn]),
      dispatch(msg) {
        if (msg.id !== undefined) {
          const p = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) p?.reject(new Error(`${msg.error.message} (${msg.error.code})`));
          else p?.resolve(msg.result);
        } else for (const fn of listeners.get(msg.method) ?? []) settled(fn(msg.params));
      },
      /** The target went: what it was asked and has not answered, it never will (the protocol says nothing of those). */
      end() {
        gone = true;
        for (const p of pending.values()) p.reject(new Error(`${GONE} (the target went)`));
        pending.clear();
      },
      /** Calls `attached(child, targetInfo)` for each worker this session attaches to. */
      onAttach(attached) {
        const children = new Map();
        on('Target.detachedFromTarget', ({ sessionId }) => {
          children.get(sessionId)?.end();
          children.delete(sessionId);
        });
        on('Target.receivedMessageFromTarget', ({ sessionId, message }) => children.get(sessionId)?.dispatch(JSON.parse(message)));
        on('Target.attachedToTarget', ({ sessionId, targetInfo }) => {
          const child = session(
            (msg) => s.call('Target.sendMessageToTarget', { sessionId, message: JSON.stringify(msg) }),
            (method, fn) => child.on(method, fn),
          );
          children.set(sessionId, child);
          settled(attached(child, targetInfo));
        });
      },
    };
    return s;
  };
  const root = session(
    async ({ id, method, params }) => {
      try {
        root.dispatch({ id, result: await cdp.send(method, params) });
      } catch (e) {
        root.dispatch({ id, error: { message: e.message } });
      }
    },
    (method, fn) => cdp.on(method, fn),
  );
  return root;
}

const FILES = {
  // Line 3 (from 0) calls into lib.js; lib.js's line 1 is where the test breaks.
  'main.js': "const { double } = require('./lib.js');\nlet total = 0;\nfor (let i = 1; i <= 3; i++) {\n  total += double(i);\n}\nconsole.log('total', total);\n",
  'lib.js': 'exports.double = function double(n) {\n  const twice = n * 2;\n  return twice;\n};\n',
  'mod.mjs': "import { createRequire } from 'node:module';\nconst { double } = createRequire(import.meta.url)('./lib.js');\nconst value = double(21);\nconsole.log('value', value);\n",
};

export default async function ({ page, step, assert, has, browserName, requested }) {
  if (browserName !== 'chromium' || !(await has('/usr/bin/node'))) return;
  const seen = requested.length;
  const cdp = await page.context().newCDPSession(page);
  const root = protocol(cdp);
  /**
   * The breakpoints, by URL and line, in every process worker, as the developer tools keep them: the kernel starts
   * process workers ahead of time (its pool), and a program runs in one attached before the breakpoint was set.
   */
  let breakpoints = [];
  const procs = new Map();
  const apply = async (proc) => {
    for (const breakpointId of procs.get(proc) ?? []) await proc.call('Debugger.removeBreakpoint', { breakpointId });
    const ids = [];
    for (const b of breakpoints) ids.push((await proc.call('Debugger.setBreakpointByUrl', b)).breakpointId);
    procs.set(proc, ids);
  };
  const pauses = [];
  /**
   * `promise`, or after `ms` an error saying how far the debugger and the box got: a call that never settles shows
   * otherwise only as the step's time limit.
   */
  const LATE = Symbol('late');
  const within = async (ms, what, promise) => {
    let timer;
    const first = await Promise.race([promise, new Promise((resolve) => (timer = setTimeout(resolve, ms, LATE)))]).finally(() => clearTimeout(timer));
    if (first !== LATE) return first;
    const state = () => window.dbgbox.processes().then((ps) => ps.map((p) => `${p.pid} ${p.comm} ${p.state} ${p.threads.map((x) => `${x.tid}:${x.call ?? '-'}`).join(' ')}`).join('; '));
    const box = await Promise.race([page.evaluate(state).catch(String), new Promise((resolve) => setTimeout(resolve, 5000, 'no answer in 5 s'))]);
    throw new Error(`${what} did not finish in ${ms / 1000} s: ${procs.size} process workers attached, ${pauses.length} pauses; the box's processes: ${box}`);
  };
  const setBreakpoints = (list) => {
    breakpoints = list;
    // A worker gone since (its process ended) does not answer any more: it is forgotten.
    return within(60000, 'setting the breakpoints', Promise.all([...procs.keys()].map((proc) => apply(proc).catch(() => procs.delete(proc)))));
  };
  const scripts = new Set();
  root.onAttach((worker, info) => {
    if (info.title.includes('h5box-kernel')) {
      // The kernel worker starts the process workers: attach to those, each waiting until it is set up.
      worker.onAttach(async (proc) => {
        const urls = new Map();
        proc.on('Debugger.scriptParsed', ({ scriptId, url }) => {
          urls.set(scriptId, url);
          if (url.startsWith('/root/app/') || url.startsWith('file:///root/app/')) scripts.add(url);
        });
        proc.on('Debugger.paused', async ({ reason, callFrames }) => {
          const [top] = callFrames;
          const local = top.scopeChain.find((s) => s.type === 'local');
          const props = local ? (await proc.call('Runtime.getProperties', { objectId: local.object.objectId, ownProperties: true })).result : [];
          pauses.push({ reason, url: urls.get(top.location.scriptId), line: top.location.lineNumber, locals: Object.fromEntries(props.map((p) => [p.name, p.value?.value])) });
          await proc.call('Debugger.resume');
        });
        try {
          await proc.call('Debugger.enable');
          await apply(proc);
        } finally {
          await proc.call('Runtime.runIfWaitingForDebugger');
        }
      });
      settled(worker.call('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: false }));
    } else {
      worker.call('Runtime.runIfWaitingForDebugger').catch(() => {});
    }
  });
  await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: false });

  const node = (args) =>
    within(
      120000,
      `node ${args.join(' ')}`,
      page.evaluate(async (args) => {
        let out = '';
        const add = (d) => (out += new TextDecoder().decode(d));
        const { code } = await window.dbgbox.run('/usr/bin/node', args, { cwd: '/root/app', onStdout: add, onStderr: add }).exited;
        return { code, out };
      }, args),
    );

  try {
    await page.evaluate(async (files) => {
      window.dbgbox = await window.boot({ rootfs: new URL('rootfs.h5img', location.href).href, jsExecutables: true });
      for (const [name, text] of Object.entries(files)) await window.dbgbox.writeFile(`/root/app/${name}`, text);
    }, FILES);

    await step('Node.js in the browser\'s debugger: a breakpoint by file path hits, with the locals; files listed by path', async () => {
      await setBreakpoints([{ url: '/root/app/lib.js', lineNumber: 1 }]);
      pauses.length = 0;
      const r = await node(['main.js']);
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /^total 12$/m);
      assert.deepEqual(pauses.map((p) => `${p.reason} ${p.url}:${p.line} n=${p.locals.n}`), [1, 2, 3].map((n) => `other /root/app/lib.js:1 n=${n}`));
      assert.ok(scripts.has('/root/app/main.js') && scripts.has('/root/app/lib.js'), [...scripts].join(', '));
    });

    await step('Node.js in the browser\'s debugger: node --inspect-brk stops on the first line (CommonJS and ES module)', async () => {
      await setBreakpoints([]);
      pauses.length = 0;
      const cjs = await node(['--inspect-brk', 'main.js']);
      assert.equal(cjs.code, 0, cjs.out);
      assert.match(cjs.out, /--inspect-brk stops on the first line[^]*^total 12$/m);
      const esm = await node(['--inspect-brk', 'mod.mjs']);
      assert.equal(esm.code, 0, esm.out);
      assert.match(esm.out, /^value 42$/m);
      assert.deepEqual(pauses.map((p) => `${p.reason} ${p.url}:${p.line}`), ['other /root/app/main.js:0', 'other file:///root/app/mod.mjs:0']);
    });
  } finally {
    await cdp.detach().catch(() => {});
    await page.evaluate(async () => {
      await window.dbgbox?.shutdown();
      delete window.dbgbox;
    });
    // The runner checks one worker-script download per page load: the second box's is not one of those.
    for (let i = requested.length - 1; i >= seen; i--) {
      if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
    }
  }
}
