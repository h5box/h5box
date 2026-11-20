// CPython built with the real C toolchain (tools/toolchain/build-python.sh),
// in a box booted from the demo's root filesystem (BusyBox as the system,
// the interpreter's library in /usr/lib). python3.wasm, python3-lib.tar.gz
// and BusyBox are optional third-party files in demo/apps; the suite skips
// itself without them, the HTTP parts without curl, tlsproxy and the CA
// bundle as well. The cases live in python-cases.ts, which the browser test
// runs too. The HTTP cases run against servers in the box, and against
// servers outside it through both network backends (as outnet-http.test.ts
// does for curl and git).

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { startGateway } from '../../gateway/server.ts';
import { HostConnection, HttpExchange } from '../../src/kernel/net/http.ts';
import {
  DirectBackend,
  WispBackend,
  installFile,
  run,
  type Kernel,
  type NetBackend,
  type NodeKernelOptions,
} from '../../src/node/index.ts';
import { APPS_DIR, bootRootfs, hasApp, type TestKernel } from './helpers.ts';
import { httpAppsReady, outsideServers, type OutsideServers } from './http-box.ts';
import { NET_DIR, NET_TEARDOWN, netSetup, netTarget, netVars, type NetTarget } from './http-cases.ts';
import {
  KERNEL_SEMAPHORES_IMPORT,
  PY_CASES,
  PY_HTTP_CASES,
  PY_MP_CASE,
  PY_PIP_CASE,
  PY_REPL_BUSY_LOOP,
  PY_REPL_STEPS,
  PY_VARS,
  REPL_KEYS,
  type ReplStep,
} from './python-cases.ts';

const ENV = { HOME: '/root', PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', TERM: 'xterm-256color' };
const ready = hasApp('python3') && hasApp('busybox') && existsSync(join(APPS_DIR, 'python3-lib.tar.gz'));
// --- kernel gaps (begin) ---
/** python3.wasm was built with the libc whose named semaphores are the kernel's (PY_MP_CASE needs it). */
const kernelSemaphores = ready && readFileSync(join(APPS_DIR, 'python3.wasm')).includes(KERNEL_SEMAPHORES_IMPORT);
// --- kernel gaps (end) ---
const decoder = new TextDecoder();

/** Runs a BusyBox shell script; fails on a non-zero exit or any stderr. */
async function sh(t: TestKernel, script: string, timeoutMs = 120000): Promise<string> {
  const r = await run(t.kernel, { path: '/bin/busybox', argv: ['sh', '-c', script], env: ENV, cwd: '/root', timeoutMs });
  assert.equal(r.code, 0, `exit ${r.code}, signal ${r.signal}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`);
  assert.equal(r.stderr, '', `unexpected output on stderr\n--- stdout\n${r.stdout}`);
  return r.stdout;
}

/** Kernel log lines that say a process faulted or called a system call the kernel does not have. */
const problems = (t: TestKernel): string[] => t.logs.filter((l) => /fatal:|unimplemented import /.test(l));

/**
 * Runs the REPL on a terminal through `steps`; resolves with its exit status.
 * A key goes once the screen has settled: the REPL redraws the line for every
 * character, and an Enter that arrives while input is still pending counts as
 * part of a paste (a new line, not the end of the input).
 */
async function repl(t: TestKernel, steps: ReplStep[]): Promise<number> {
  const s = await t.session(['/usr/bin/python3'], { env: ENV, cwd: '/root' });
  for (const step of steps) {
    if (step.type) s.send(step.type);
    if (step.key) {
      for (let seen = -1; s.output.length !== seen; ) {
        seen = s.output.length;
        await new Promise((r) => setTimeout(r, 250));
      }
      s.send(REPL_KEYS[step.key]);
    }
    if (step.expect) await s.waitFor(step.expect, 30000);
  }
  return s.exit;
}

/** GET through the kernel's portal path (what a browser's portal request becomes). */
async function portalGet(kernel: Kernel, port: number, path: string): Promise<{ status: number; body: string }> {
  const sock = kernel.net.connectFromHost(port);
  if (!sock) throw new Error(`nothing listens on port ${port}`);
  const exchange = new HttpExchange(new HostConnection(sock), port, { method: 'GET', path, headers: [] });
  const head = await exchange.head;
  let body = '';
  for (let d = await exchange.read(); d.byteLength > 0; d = await exchange.read()) body += decoder.decode(d, { stream: true });
  return { status: head.status, body };
}

describe('python (built with tools/toolchain/build-python.sh)', { skip: !ready }, () => {
  let t: TestKernel;
  before(async () => {
    t = await bootRootfs();
  });
  after(() => t?.stop());

  for (const c of PY_CASES) {
    it(c.name, async () => {
      assert.equal(await sh(t, PY_VARS + c.script), c.expected);
    });
  }

  // --- kernel gaps (begin) ---
  it(PY_MP_CASE.name, { skip: !kernelSemaphores && 'python3.wasm predates the kernel named semaphores: rebuild it' }, async () => {
    assert.equal(await sh(t, PY_VARS + PY_MP_CASE.script), PY_MP_CASE.expected);
  });
  // --- kernel gaps (end) ---

  it('the REPL on a terminal: prompt, multi-line input, history, line editing, ^C, ^D', async () => {
    assert.equal(await repl(t, PY_REPL_STEPS), 0);
  });

  it('^C interrupts a loop that makes no system calls', async () => {
    assert.equal(await repl(t, PY_REPL_BUSY_LOOP), 0);
  });

  it('python3 -m http.server is reachable through a portal', async () => {
    // The log is there before the server starts: the shell opens it for the job in the job's own process, which may
    // not have run yet when grep first looks (grep would say so on stderr).
    await sh(t, `${PY_VARS}mkdir -p www && echo 'served by Python' > www/page.txt && : > server.log
      python3 -u -m http.server 8000 -d www > server.log 2>&1 &
      echo $! > server.pid
      until grep -q 'Serving HTTP' server.log; do sleep 0.1; done`);
    try {
      const listing = await portalGet(t.kernel, 8000, '/');
      assert.equal(listing.status, 200);
      assert.match(listing.body, /<a href="page.txt">page.txt<\/a>/);
      assert.deepEqual(await portalGet(t.kernel, 8000, '/page.txt'), { status: 200, body: 'served by Python\n' });
      assert.equal((await portalGet(t.kernel, 8000, '/missing')).status, 404);
    } finally {
      await sh(t, 'kill "$(cat /tmp/py/server.pid)"; while kill -0 "$(cat /tmp/py/server.pid)" 2>/dev/null; do sleep 0.1; done');
    }
    assert.equal(t.kernel.net.connectFromHost(8000), null);
  });

  it('no process faulted or called an unimplemented system call', () => {
    assert.deepEqual(problems(t), []);
  });
});

/** Sets up a rootfs box for the HTTP cases of `target` (netSetup: the in-box servers, or the CAs only). */
async function httpPythonBox(target: NetTarget, network?: NodeKernelOptions['network']): Promise<TestKernel> {
  const t = await bootRootfs({ kernel: { network } });
  try {
    installFile(t.kernel, new URL('./http-fixture.sh', import.meta.url).pathname, `${NET_DIR}/http-fixture.sh`, 0o644);
    if (target.ca !== null) t.kernel.writeFile(`${NET_DIR}/ca.crt`, target.ca);
    await sh(t, `set -e\n${netVars(target)}${netSetup(target, { git: false })}`, 180000);
  } catch (err) {
    t.stop();
    throw err;
  }
  return t;
}

const exported = (target: NetTarget): string => `${PY_VARS}${netVars(target)}export HTTP HTTPS WRONG_NAME CA OTHER_CA\n`;

describe('python over HTTP and HTTPS, and pip', { skip: !(ready && httpAppsReady(false)) }, () => {
  const target = netTarget(process.env, (path) => readFileSync(path, 'utf8'));
  let t: TestKernel;
  before(async () => {
    t = await httpPythonBox(target, target.local ? undefined : { direct: true, allowPrivate: true });
  });
  after(async () => {
    if (!t) return;
    await sh(t, NET_TEARDOWN).catch(() => {});
    t.stop();
  });

  for (const c of PY_HTTP_CASES) {
    it(c.name, async () => {
      assert.equal(await sh(t, exported(target) + c.script), c.expected);
    });
  }

  // The package index is a directory of the in-box server.
  it(PY_PIP_CASE.name, { skip: !target.local && 'the index is served by the in-box server' }, async () => {
    assert.equal(await sh(t, exported(target) + PY_PIP_CASE.script, 300000), PY_PIP_CASE.expected);
  });

  it('no process faulted or called an unimplemented system call', () => {
    assert.deepEqual(problems(t), []);
  });
});

describe('python reaches servers outside the box', { skip: !(ready && httpAppsReady(false)) }, () => {
  let servers: OutsideServers;
  before(async () => {
    servers = await outsideServers({ git: false });
  });
  after(() => servers?.stop());

  const kinds: [string, () => Promise<{ backend: NetBackend; close(): Promise<void> }>][] = [
    [
      'with the direct backend',
      async () => ({
        backend: new DirectBackend({ allowPrivate: true, lookup: async (name) => [{ address: await servers.resolve(name), family: 4 }] }),
        close: async () => {},
      }),
    ],
    [
      'through the Wisp gateway',
      async () => {
        const gw = await startGateway({ port: 0, token: 'test-token', allowPrivate: true, lookup: servers.resolve });
        return { backend: new WispBackend({ url: gw.url }), close: () => gw.close() };
      },
    ],
  ];
  for (const [kind, network] of kinds) {
    describe(kind, () => {
      let net: { backend: NetBackend; close(): Promise<void> };
      let t: TestKernel;
      before(async () => {
        net = await network();
        t = await httpPythonBox(servers.target, net.backend);
      });
      after(async () => {
        t?.stop();
        await net?.close();
      });
      for (const c of PY_HTTP_CASES) {
        it(c.name, async () => {
          assert.equal(await sh(t, exported(servers.target) + c.script), c.expected);
        });
      }
      it('no process faulted or called an unimplemented system call', () => {
        assert.deepEqual(problems(t), []);
      });
    });
  }
});
