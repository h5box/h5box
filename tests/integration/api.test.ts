// The public API, driven from Node through an in-process kernel.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { bootH5Box, createKernel, installFile, type Kernel, type H5Box } from '../../src/node/index.ts';
import { KernelService, type ServiceEvent } from '../../src/kernel/service.ts';
import { APPS_DIR, PROGRAMS_DIR, USERLAND_DIR, hasApp } from './helpers.ts';

function install(kernel: Kernel): void {
  installFile(kernel, join(USERLAND_DIR, 'bin', 'toolbox.wasm'), '/bin/toolbox');
  for (const name of JSON.parse(readFileSync(join(USERLAND_DIR, 'applets.json'), 'utf8')) as string[]) {
    kernel.symlink('toolbox', `/bin/${name}`);
  }
  installFile(kernel, join(PROGRAMS_DIR, 'hello.wasm'), '/bin/hello');
}

describe('public API', () => {
  let box: H5Box;
  let kernel: Kernel;
  before(() => {
    ({ box, kernel } = bootH5Box());
    install(kernel);
  });
  after(() => box.shutdown());

  it('runs a program and resolves with its exit code', async () => {
    let out = '';
    const p = box.run('/bin/hello', ['a', 'b'], { onStdout: (d) => (out += new TextDecoder().decode(d)) });
    const pid = await p.started;
    assert.ok(pid > 1);
    assert.equal(await p, 0);
    assert.match(out, /argc=3/);
    assert.deepEqual(await p.exited, { code: 0, signal: null });
  });

  it('output written before the kernel hands the process over still reaches exec()', async () => {
    // Kernel.spawn() starts the program, then resolves; the pump runs on microtasks, so it may serve the
    // program's first write before the caller has the process. Here it is held until that write was served.
    const real = kernel.spawn;
    kernel.spawn = async (opts) => {
      let served!: () => void;
      const written = new Promise<void>((resolve) => (served = resolve));
      const proc = await real.call(kernel, { ...opts, stdout: (d, pid) => (opts.stdout?.(d, pid), served()) });
      await written;
      return proc;
    };
    try {
      const r = await box.exec(['/bin/echo', 'first words']);
      assert.deepEqual([r.stdout, r.exitCode], ['first words\n', 0]);
    } finally {
      kernel.spawn = real;
    }
  });

  it('persistStorage(): true under Node, whose storage nothing evicts', async () => {
    assert.equal(await box.persistStorage(), true);
  });

  it('rejects when the executable does not exist', async () => {
    await assert.rejects(async () => await box.run('/bin/nope'), { code: 'ENOENT' });
  });

  it('feeds stdin and maps signals to 128+n', async () => {
    let out = '';
    const code = await box.run('/bin/cat', [], { stdin: 'from stdin\n', onStdout: (d) => (out += new TextDecoder().decode(d)) });
    assert.equal(code, 0);
    assert.equal(out, 'from stdin\n');
    const p = box.run('/bin/sleep', ['60']);
    await p.started;
    await p.kill(9);
    assert.equal(await p, 137);
  });

  it('drives a program through a terminal', async () => {
    let screen = '';
    const term = await box.createCustomTerminal({ cols: 100, rows: 30, onOutput: (d) => (screen += new TextDecoder().decode(d)) });
    const p = box.run('/bin/sh', [], { terminal: term });
    const until = async (re: RegExp): Promise<void> => {
      for (let i = 0; i < 200 && !re.test(screen); i++) await new Promise((r) => setTimeout(r, 10));
      assert.match(screen, re);
    };
    await until(/# $/);
    term.input('echo typed $TERM\r');
    await until(/typed xterm-256color\r\n/);
    term.input('exit 5\r');
    assert.equal(await p, 5);
  });

  it('reads and writes files', async () => {
    await box.createDirectory('/data/a/b', { recursive: true });
    const f = await box.createFile('/data/a/b/t.txt', 'utf-8');
    assert.equal(await f.write('héllo'), 6);
    assert.equal(await f.getSize(), 6);
    await f.seek(0);
    assert.equal(await f.read(), 'héllo');
    await f.close();
    const b = await box.openFile('/data/a/b/t.txt', 'binary');
    assert.deepEqual([...(await b.read(2))], [0x68, 0xc3]);
    await b.close();
    await box.rename('/data/a/b/t.txt', '/data/t2.txt');
    assert.equal(await box.exists('/data/a/b/t.txt'), false);
    assert.equal((await box.stat('/data/t2.txt')).size, 6);
    assert.deepEqual(await box.readDirectory('/data'), [
      { name: 'a', type: 'directory' },
      { name: 't2.txt', type: 'file' },
    ]);
    await box.remove('/data', { recursive: true });
    assert.equal(await box.exists('/data'), false);
    await assert.rejects(() => box.openFile('/data/t2.txt', 'utf-8'), { code: 'ENOENT' });
  });

  it('talks HTTP to a server inside the box', async () => {
    await box.writeFile('/srv/index.html', '<p>ok</p>');
    const portals: number[] = [];
    box.portalUrl = (port) => `http://box.test/${port}/`;
    box.onPortal((p) => portals.push(p.port));
    const server = box.run('/bin/httpd', ['-p', '8088', '/srv']);
    for (let i = 0; i < 200 && portals.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(portals, [8088]);
    const res = await box.fetch(8088, { path: '/index.html' });
    assert.equal(res.status, 200);
    assert.equal(new TextDecoder().decode(res.body), '<p>ok</p>');
    assert.equal((await box.fetch(8088, { path: '/missing' })).status, 404);
    await server.kill();
    await server;
    await assert.rejects(() => box.fetch(8088, { path: '/' }), { code: 'ECONNREFUSED' });
  });
});

describe("the kernel service: a spawned process's output", { skip: !hasApp('busybox') && 'demo/apps/busybox.wasm is not there' }, () => {
  it('none goes out after its exit, though what it started writes on (nobody would claim it)', async () => {
    const kernel = createKernel();
    installFile(kernel, join(APPS_DIR, 'busybox.wasm'), '/bin/busybox');
    const events: ServiceEvent[] = [];
    const service = new KernelService(kernel, (event) => void events.push(event));
    try {
      const script = 'echo now; (sleep 0.1; echo late; echo > /tmp/late) &';
      const pid = await service.spawn({ path: '/bin/busybox', argv: ['sh', '-c', script], env: [] });
      for (let i = 0; i < 500 && !service.exists('/tmp/late'); i++) await new Promise((r) => setTimeout(r, 10));
      assert.ok(service.exists('/tmp/late'), 'the background job did not run');
      const text = new TextDecoder();
      const seen = events.flatMap((e) => (e.type === 'stdio' && e.pid === pid ? [text.decode(e.data)] : e.type === 'exit' && e.pid === pid ? ['exit'] : []));
      assert.deepEqual(seen, ['now\n', 'exit']);
    } finally {
      kernel.stop();
    }
  });
});
