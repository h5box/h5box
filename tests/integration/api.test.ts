// The public API, driven from Node through an in-process kernel.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { bootLinuxKit, installFile, MemoryPersistStore, type Kernel, type LinuxKit } from '../../src/node/index.ts';
import { PROGRAMS_DIR, USERLAND_DIR } from './helpers.ts';

function install(kernel: Kernel): void {
  installFile(kernel, join(USERLAND_DIR, 'bin', 'box.wasm'), '/bin/box');
  for (const name of JSON.parse(readFileSync(join(USERLAND_DIR, 'applets.json'), 'utf8')) as string[]) {
    kernel.symlink('box', `/bin/${name}`);
  }
  installFile(kernel, join(PROGRAMS_DIR, 'hello.wasm'), '/bin/hello');
}

describe('public API', () => {
  let kit: LinuxKit;
  let kernel: Kernel;
  before(() => {
    ({ kit, kernel } = bootLinuxKit());
    install(kernel);
  });
  after(() => kit.shutdown());

  it('runs a program and resolves with its exit code', async () => {
    let out = '';
    const p = kit.run('/bin/hello', ['a', 'b'], { onStdout: (d) => (out += new TextDecoder().decode(d)) });
    const pid = await p.started;
    assert.ok(pid > 1);
    assert.equal(await p, 0);
    assert.match(out, /argc=3/);
    assert.deepEqual(await p.exited, { code: 0, signal: null });
  });

  it('rejects when the executable does not exist', async () => {
    await assert.rejects(async () => await kit.run('/bin/nope'), { code: 'ENOENT' });
  });

  it('feeds stdin and maps signals to 128+n', async () => {
    let out = '';
    const code = await kit.run('/bin/cat', [], { stdin: 'from stdin\n', onStdout: (d) => (out += new TextDecoder().decode(d)) });
    assert.equal(code, 0);
    assert.equal(out, 'from stdin\n');
    const p = kit.run('/bin/sleep', ['60']);
    await p.started;
    await p.kill(9);
    assert.equal(await p, 137);
  });

  it('drives a program through a terminal', async () => {
    let screen = '';
    const term = await kit.createCustomTerminal({ cols: 100, rows: 30, onOutput: (d) => (screen += new TextDecoder().decode(d)) });
    const p = kit.run('/bin/sh', [], { terminal: term });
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
    await kit.createDirectory('/data/a/b', { recursive: true });
    const f = await kit.createFile('/data/a/b/t.txt', 'utf-8');
    assert.equal(await f.write('héllo'), 6);
    assert.equal(await f.getSize(), 6);
    await f.seek(0);
    assert.equal(await f.read(), 'héllo');
    await f.close();
    const b = await kit.openFile('/data/a/b/t.txt', 'binary');
    assert.deepEqual([...(await b.read(2))], [0x68, 0xc3]);
    await b.close();
    await kit.rename('/data/a/b/t.txt', '/data/t2.txt');
    assert.equal(await kit.exists('/data/a/b/t.txt'), false);
    assert.equal((await kit.stat('/data/t2.txt')).size, 6);
    assert.deepEqual(await kit.readDirectory('/data'), [
      { name: 'a', type: 'directory' },
      { name: 't2.txt', type: 'file' },
    ]);
    await kit.remove('/data', { recursive: true });
    assert.equal(await kit.exists('/data'), false);
    await assert.rejects(() => kit.openFile('/data/t2.txt', 'utf-8'), { code: 'ENOENT' });
  });

  it('talks HTTP to a server inside the pod', async () => {
    await kit.writeFile('/srv/index.html', '<p>ok</p>');
    const portals: number[] = [];
    kit.portalUrl = (port) => `http://pod.test/${port}/`;
    kit.onPortal((p) => portals.push(p.port));
    const server = kit.run('/bin/httpd', ['-p', '8088', '/srv']);
    for (let i = 0; i < 200 && portals.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(portals, [8088]);
    const res = await kit.fetch(8088, { path: '/index.html' });
    assert.equal(res.status, 200);
    assert.equal(new TextDecoder().decode(res.body), '<p>ok</p>');
    assert.equal((await kit.fetch(8088, { path: '/missing' })).status, 404);
    await server.kill();
    await server;
    await assert.rejects(() => kit.fetch(8088, { path: '/' }), { code: 'ECONNREFUSED' });
  });
});

describe('persistence', () => {
  it('restores saved trees in a new pod and records deletions', async () => {
    const store = new MemoryPersistStore();
    const first = bootLinuxKit({ persistStore: store });
    install(first.kernel);
    assert.equal(await first.kit.enablePersistence('test'), 0);
    assert.equal(await first.kit.run('/bin/sh', ['-c', 'cd /root; echo saved > a.txt; mkdir -p d/e; echo deep > d/e/f; ln -s a.txt l; chmod 600 a.txt']), 0);
    await first.kit.writeFile('/tmp/scratch', 'x');
    const s1 = await first.kit.sync();
    assert.ok(s1.written >= 5, JSON.stringify(s1));
    assert.deepEqual(await first.kit.sync(), { written: 0, removed: 0 });
    first.kit.shutdown();

    const second = bootLinuxKit({ persistStore: store });
    install(second.kernel);
    assert.ok((await second.kit.enablePersistence('test')) >= 5);
    assert.equal(await second.kit.readFile('/root/a.txt', 'utf-8'), 'saved\n');
    assert.equal(await second.kit.readFile('/root/d/e/f', 'utf-8'), 'deep\n');
    assert.equal(await second.kit.readFile('/root/l', 'utf-8'), 'saved\n');
    assert.equal((await second.kit.stat('/root/a.txt')).mode, 0o600);
    assert.equal(await second.kit.exists('/tmp/scratch'), false);
    await second.kit.remove('/root/d', { recursive: true });
    const s2 = await second.kit.sync();
    assert.equal(s2.removed, 3);
    second.kit.shutdown();

    const third = bootLinuxKit({ persistStore: store });
    await third.kit.enablePersistence('test');
    assert.equal(await third.kit.exists('/root/d'), false);
    assert.equal(await third.kit.exists('/root/a.txt'), true);
    third.kit.shutdown();
  });
});
