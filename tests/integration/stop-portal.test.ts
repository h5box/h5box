// box.stopPortal() (src/api/h5box.ts, KernelService.portService): which
// processes stopping a port ends (docs/architecture.md, 按端口停服务), what
// onPortal says listened, and how the stop ends: in a box booted from the
// demo's image, with servers of BusyBox (httpd -f, nc -l), Python's (a socket
// shared after a fork, SO_REUSEPORT, one handed on as it is stopped) and an
// `npm run dev` when demo/apps has Node.js and npm.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { ShellSession } from '../../src/agent/shell.ts';
import type { PortalInfo } from '../../src/api/h5box.ts';
import { Socket } from '../../src/kernel/net/socket.ts';
import { bootH5Box, mountImage, type H5Box, type Kernel } from '../../src/node/index.ts';
import * as A from '../../src/shared/abi.ts';
import { APPS_DIR, hasApp, hasNode, rootfsImage } from './helpers.ts';

const BUSYBOX = hasApp('busybox');
const PYTHON = BUSYBOX && hasApp('python3');
const NPM = BUSYBOX && hasNode() && existsSync(join(APPS_DIR, 'npm.tar.gz'));
const SERVERS = { skip: !BUSYBOX && 'needs BusyBox (a POSIX shell, httpd -f, nc -l)' };

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function until(what: string, test: () => boolean | Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!(await test())) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

/** Like `npm run dev`: a program that runs the server through `sh -c` and waits for it (sh /tmp/dev.sh <port>). */
const DEV_SH = 'sh -c "httpd -f -p $1 -h /srv/www; echo the server stopped"\necho dev ended\n';
/** Two servers of one parent: `srv1 & srv2; wait`. */
const TWO_SH = 'httpd -f -p $1 -h /srv/www & httpd -f -p $2 -h /srv/www; wait\n';
/**
 * A server on a SO_REUSEPORT socket (python3 /tmp/listen.py <port> [fork]); with `fork`, a child left to init holds
 * it too. Each process that holds it says so with a file /tmp/listening-<its pid>.
 */
const LISTEN_PY = `import os, socket, sys, time
s = socket.socket()
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
s.bind(('0.0.0.0', int(sys.argv[1])))
s.listen(4)
if sys.argv[2:] == ['fork'] and os.fork() == 0:
    if os.fork() != 0:
        os._exit(0)
    os.setsid()
open('/tmp/listening-%d' % os.getpid(), 'w').close()
time.sleep(1000)
`;
/**
 * A server that, told to stop, hands its socket to a child of its own session and exits (python3 /tmp/handoff.py
 * <port>). It listens with the handler in place, and the child is born without it: a stop as soon as the port
 * listens is handed on, one as soon as the child is there ends it.
 */
const HANDOFF_PY = `import os, signal, socket, sys, time
def handoff(sig, frame):
    signal.signal(signal.SIGTERM, signal.SIG_DFL)
    if os.fork() == 0:
        os.setsid()
        time.sleep(1000)
    os._exit(0)
signal.signal(signal.SIGTERM, handoff)
s = socket.socket()
s.bind(('0.0.0.0', int(sys.argv[1])))
s.listen(4)
time.sleep(1000)
`;

describe('box.stopPortal', SERVERS, () => {
  let box: H5Box;
  let kernel: Kernel;
  const opened: PortalInfo[] = [];
  const closed: number[] = [];

  before(async () => {
    ({ box, kernel } = bootH5Box({ audit: true, jsExecutables: NPM }));
    await mountImage(kernel, await rootfsImage());
    box.portalUrl = (port) => `http://box.test/${port}/`;
    box.onPortal((p) => opened.push(p));
    box.onPortalClosed((port) => closed.push(port));
    await box.writeFile('/srv/www/index.html', 'www\n');
    await box.writeFile('/srv/www/a/index.html', 'a\n');
    await box.writeFile('/srv/www/b/index.html', 'b\n');
    await box.writeFile('/tmp/dev.sh', DEV_SH);
    await box.writeFile('/tmp/two.sh', TWO_SH);
    await box.writeFile('/tmp/listen.py', LISTEN_PY);
    await box.writeFile('/tmp/handoff.py', HANDOFF_PY);
  });
  after(() => box.shutdown());

  /** Waits until a server listens on `port`; what onPortal said of it. */
  const portal = async (port: number): Promise<PortalInfo> => {
    await until(`a portal on port ${port}`, () => opened.some((p) => p.port === port));
    return opened.find((p) => p.port === port)!;
  };
  /** The processes alive (not zombies), by pid: their command lines. */
  const alive = async (): Promise<Map<number, string>> =>
    new Map((await box.processes()).filter((p) => p.state !== 'zombie').map((p) => [p.pid, p.argv.join(' ')]));
  /** The pids of the processes alive whose command line has `text`, in order. */
  const pidsOf = async (text: string): Promise<number[]> => [...(await alive())].filter(([, argv]) => argv.includes(text)).map(([pid]) => pid);
  /** What httpd on `port` serves at /, once the child it forked for the request is gone (stopping it would end that too). */
  const served = async (port: number): Promise<string> => {
    const before = (await pidsOf(`-p ${port} `)).length;
    const body = new TextDecoder().decode((await box.fetch(port, { path: '/' })).body);
    await until(`the request to ${port} served`, async () => (await pidsOf(`-p ${port} `)).length === before);
    return body;
  };
  /** How often onPortalClosed told of `port`, a moment after the stop (a second report would be there by then). */
  const closedTimes = async (port: number): Promise<number> => {
    await sleep(200);
    return closed.filter((p) => p === port).length;
  };

  it('names the process that called listen() in onPortal, and nothing is ended for a port no one listens on', async () => {
    const shell = box.run('/bin/sh', ['-c', 'httpd -f -p 3100 -h /srv/www; true']);
    const sh = await shell.started;
    const p = await portal(3100);
    const httpd = (await box.processes()).find((x) => x.pid === p.pid);
    assert.deepEqual(
      { argv: httpd?.argv, ppid: httpd?.ppid, url: p.url },
      { argv: ['httpd', '-f', '-p', '3100', '-h', '/srv/www'], ppid: sh, url: 'http://box.test/3100/' },
    );
    assert.deepEqual(await box.stopPortal(3100), [sh, p.pid].sort((a, b) => a - b));
    assert.equal(await shell, 128 + A.SIG.TERM);
    assert.equal(await closedTimes(3100), 1);
    // Stopping is idempotent: nothing listens there now, nor on a port never used.
    assert.deepEqual(await box.stopPortal(3100), []);
    assert.deepEqual(await box.stopPortal(3199), []);
    for (const port of [0, 65536, 80.5]) await assert.rejects(box.stopPortal(port), { code: 'EINVAL' });
    assert.equal(await closedTimes(3100), 1);
  });

  it('in a shell session, ends a background job with what it runs; the shell and its other jobs stay', async () => {
    const s = await ShellSession.start(box);
    try {
      await s.run('sh /tmp/dev.sh 3101 &');
      await s.run('httpd -f -p 3102 -h /srv/www &');
      await portal(3101);
      await portal(3102);
      // The job's three processes: the script, its `sh -c`, the server; in the shell's process group, as the other command's server.
      const [job, other] = [await pidsOf('3101'), await pidsOf('3102')];
      assert.equal(job.length, 3, JSON.stringify([...(await alive())]));
      const group = (await box.processes()).filter((p) => p.pgid === s.pid).map((p) => p.pid);
      assert.ok([s.pid, ...job, ...other].every((pid) => group.includes(pid)), `one process group: ${group}`);
      assert.deepEqual(await box.stopPortal(3101), job);
      const now = await alive();
      assert.deepEqual(job.filter((pid) => now.has(pid)), []);
      assert.ok(now.has(s.pid));
      assert.equal(await served(3102), 'www\n');
      assert.equal(await closedTimes(3101), 1);
      assert.equal(closed.includes(3102), false);
      const next = await s.run('echo the shell is there');
      assert.deepEqual([next.stdout, next.exitCode, next.restarted], ['the shell is there\n', 0, null]);
      assert.deepEqual(await box.stopPortal(3102), other);
    } finally {
      await s.close();
    }
  });

  it('ends what box.exec() runs, whole; the exec settles', async () => {
    const run = box.exec('sh /tmp/dev.sh 3103');
    const p = await portal(3103);
    const chain = await pidsOf('3103');
    assert.equal(chain.length, 3);
    assert.deepEqual(await box.stopPortal(3103), chain);
    const r = await run;
    assert.deepEqual([r.exitCode, r.signal, chain.includes(r.pid), chain.includes(p.pid)], [null, 'SIGTERM', true, true]);
    assert.equal(await closedTimes(3103), 1);
  });

  it('ends only its own of two subshells that one command put in the background', async () => {
    const s = await ShellSession.start(box);
    try {
      await s.run('(cd /srv/www/a && httpd -f -p 3104 -h .) & (cd /srv/www/b && httpd -f -p 3105 -h .) &');
      await portal(3104);
      await portal(3105);
      const [a, b] = [await pidsOf('3104'), await pidsOf('3105')];
      assert.deepEqual(await box.stopPortal(3104), a);
      assert.equal(await served(3105), 'b\n');
      assert.equal(closed.includes(3105), false);
      assert.deepEqual(await box.stopPortal(3105), b);
    } finally {
      await s.close();
    }
  });

  it('ends two servers that one parent started, together: the same root', async () => {
    const s = await ShellSession.start(box);
    try {
      await s.run('sh /tmp/two.sh 3106 3107 &');
      await portal(3106);
      await portal(3107);
      const all = [...new Set([...(await pidsOf('3106')), ...(await pidsOf('3107'))])].sort((a, b) => a - b);
      assert.equal(all.length, 3);
      assert.deepEqual(await box.stopPortal(3106), all);
      assert.equal(await closedTimes(3106), 1);
      assert.equal(await closedTimes(3107), 1);
    } finally {
      await s.close();
    }
  });

  it('ends a daemon that a double fork left to init with what it started, not the rest of its command', async () => {
    const s = await ShellSession.start(box);
    try {
      await s.run('(sh -c "httpd -f -p 3108 -h /srv/www; true" &); httpd -f -p 3109 -h /srv/www &');
      await portal(3108);
      await portal(3109);
      const [daemon, other] = [await pidsOf('3108'), await pidsOf('3109')];
      assert.equal((await box.processes()).find((p) => p.pid === daemon[0])?.ppid, 1);
      assert.deepEqual(await box.stopPortal(3108), daemon);
      assert.equal(await served(3109), 'www\n');
      assert.deepEqual(await box.stopPortal(3109), other);
    } finally {
      await s.close();
    }
  });

  it("ends a job of a terminal's shell, not the shell: its jobs are in its group", async () => {
    let screen = '';
    const term = await box.createCustomTerminal({ onOutput: (d) => (screen += new TextDecoder().decode(d)) });
    const shell = box.run('/bin/sh', ['-l'], { terminal: term, cwd: '/root' });
    const sh = await shell.started;
    await until('the prompt', () => screen.includes('# '));
    term.input('sh /tmp/dev.sh 3117 &\n');
    await portal(3117);
    const job = await pidsOf('3117');
    const usage = await box.usage();
    assert.deepEqual(job.map((pid) => usage.processes.find((p) => p.pid === pid)?.group), job.map(() => sh));
    assert.deepEqual(await box.stopPortal(3117), job);
    assert.ok((await alive()).has(sh));
    term.input('exit\n');
    assert.equal(await shell, 0);
  });

  it('sends SIGKILL after graceMs to a server that ignores SIGTERM', async () => {
    const run = box.exec('trap "" TERM; exec httpd -f -p 3110 -h /srv/www');
    const p = await portal(3110);
    const t0 = performance.now();
    assert.deepEqual(await box.stopPortal(3110, { graceMs: 300 }), [p.pid]);
    assert.ok(performance.now() - t0 >= 300);
    assert.equal((await run).signal, 'SIGKILL');
    assert.equal(await closedTimes(3110), 1);
  });

  it('leaves the stop in the audit record as box.kill() does: each process ended, with its signal', async () => {
    const run = box.exec('nc -l -p 3111');
    const p = await portal(3111);
    const since = (await box.audit.read({ limit: 0 })).last;
    const ended = await box.stopPortal(3111);
    await run;
    const exits = (await box.audit.read({ since, limit: 100_000 })).events.filter((e) => e.type === 'exit').map((e) => [e.pid, (e as { signal?: number }).signal]);
    assert.deepEqual(ended, [p.pid]);
    assert.deepEqual(exits, [[p.pid, A.SIG.TERM]]);
  });

  it('ends every process that holds the socket: one forked off, one of a SO_REUSEPORT group', { skip: !PYTHON && 'needs python3' }, async () => {
    const forked = box.exec('python3 /tmp/listen.py 3112 fork');
    const p = await portal(3112);
    const other = box.exec('python3 /tmp/listen.py 3112');
    const listening = async (): Promise<number[]> =>
      (await box.readDirectory('/tmp')).flatMap((e) => /^listening-(\d+)$/.exec(e.name)?.slice(1).map(Number) ?? []).sort((a, b) => a - b);
    await until('three processes holding the socket', async () => (await listening()).length === 3);
    const holders = await listening();
    const procs = await box.processes();
    // The one that listened, its grandchild in a session of its own, and the second listener.
    const sessions = holders.map((pid) => procs.find((x) => x.pid === pid)?.sid === pid);
    assert.ok(holders.includes(p.pid) && sessions.every(Boolean), JSON.stringify(procs));
    assert.deepEqual(await box.stopPortal(3112), holders);
    assert.deepEqual((await Promise.all([forked, other])).map((r) => r.signal), ['SIGTERM', 'SIGTERM']);
    assert.equal(await closedTimes(3112), 1);
  });

  it('fails with EBUSY, naming it, when a process outside what it ended holds the socket', { skip: !PYTHON && 'needs python3' }, async () => {
    const run = box.exec('python3 /tmp/handoff.py 3113');
    const p = await portal(3113);
    let message = '';
    await assert.rejects(box.stopPortal(3113), (err: Error & { code?: string }) => ((message = err.message), err.code === 'EBUSY'));
    // The server forked a child as it was told to stop: that child holds the socket now, in a session of its own.
    const [heir] = (await pidsOf('handoff.py 3113')).filter((pid) => pid !== p.pid);
    assert.ok(heir, message);
    assert.equal(message, `EBUSY: stopPortal(3113): port 3113 still listens after 1 process ended: held by ${heir} (python3)`);
    assert.equal((await run).exitCode, 0);
    assert.equal(closed.includes(3113), false);
    assert.deepEqual(await box.stopPortal(3113), [heir]);
    assert.equal(await closedTimes(3113), 1);
  });

  it("fails for a socket of the host's own (no process holds it) and for a port of the kernel's own", async () => {
    const listen = (port: number): Socket => {
      const s = new Socket(kernel.net, A.AF_INET, A.SOCK_STREAM, 0, 0).ref();
      s.bind(null as never, { family: A.AF_INET, addr: '0.0.0.0', port });
      s.listen(4);
      return s;
    };
    const host = listen(3114);
    await assert.rejects(box.stopPortal(3114), { code: 'EBUSY', message: 'EBUSY: stopPortal(3114): port 3114 still listens after 0 processes ended: no process of the box holds it' });
    host.closeFromHost();
    kernel.net.internalPorts.set(3115, null);
    const helper = listen(3115);
    try {
      await assert.rejects(box.stopPortal(3115), { code: 'EPERM' });
    } finally {
      helper.closeFromHost();
      kernel.net.internalPorts.delete(3115);
    }
  });

  it('ends `npm run dev` with what it runs, in a session and from box.exec()', { skip: !NPM && 'needs node.jsexe and npm.tar.gz in demo/apps' }, async () => {
    await box.writeFile('/root/app/package.json', JSON.stringify({ name: 'app', private: true, scripts: { dev: 'node server.js' } }));
    await box.writeFile('/root/app/server.js', "require('http').createServer((q, s) => s.end('dev\\n')).listen(Number(process.argv[2] ?? 5173));\n");
    const s = await ShellSession.start(box, { cwd: '/root/app' });
    try {
      await s.run('npm run dev > /tmp/dev.log 2>&1 & httpd -f -p 3116 -h /srv/www &');
      const p = await portal(5173);
      const chain = [...new Set([...(await pidsOf('npm run dev')), ...(await pidsOf('server.js'))])].sort((a, b) => a - b);
      assert.ok(chain.length >= 2 && chain.includes(p.pid), JSON.stringify([...(await alive())]));
      assert.deepEqual(await box.stopPortal(5173), chain);
      assert.ok((await alive()).has(s.pid));
      assert.equal((await box.fetch(3116, { path: '/' })).status, 200);
      assert.equal(await closedTimes(5173), 1);
      await box.stopPortal(3116);
    } finally {
      await s.close();
    }
    const run = box.exec('npm run dev -- 5174', { cwd: '/root/app' });
    await portal(5174);
    const chain = [...new Set([...(await pidsOf('npm run dev')), ...(await pidsOf('server.js'))])].sort((a, b) => a - b);
    assert.deepEqual(await box.stopPortal(5174), chain);
    const r = await run;
    assert.ok(chain.includes(r.pid) && r.exitCode !== 0, JSON.stringify(r));
    assert.equal(await closedTimes(5174), 1);
  });
});
