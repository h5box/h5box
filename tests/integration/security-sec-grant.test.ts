// Security regression tests for K5 (mount grant / unmount / invalidate redirection) and K6 (tlsproxy helper substitution).

import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import binaryen from 'binaryen';
import * as A from '../../src/shared/abi.ts';
import { K } from '../../src/shared/kcalls.ts';
import { encodeImage } from '../../src/kernel/fs/image.ts';
import type { NetSink } from '../../src/kernel/net/backend.ts';
import { bootH5Box, hostDirVolumeStore, installFile, mountImage, type Kernel } from '../../src/node/index.ts';
import { browserFetch } from './cors-fetch.ts';
import { fakeDirHandle } from './dir-handle.ts';
import { hasApp, rootfsImage } from './helpers.ts';

const ROOT = join(import.meta.dirname, '../..');
const UL = join(ROOT, 'userland');

function installToolbox(kernel: Kernel): void {
  installFile(kernel, join(UL, 'bin/toolbox.wasm'), '/bin/toolbox');
  for (const a of JSON.parse(readFileSync(join(UL, 'applets.json'), 'utf8')) as string[]) {
    kernel.symlink('toolbox', `/bin/${a}`);
  }
}

async function withRootTask<T>(kernel: Kernel, fn: (task: ReturnType<Kernel['tasks']['get']> & object) => Promise<T>): Promise<T> {
  const proc = await kernel.spawn({ path: '/bin/sleep', argv: ['sleep', '100'], env: [], uid: 0, gid: 0 });
  const task = kernel.tasks.get(proc.pid)!;
  try {
    return await fn(task);
  } finally {
    kernel.sendSignal(proc, A.SIG.KILL);
  }
}

const errorCode = (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'resolved',
    (err: { code?: string; message?: string }) => err.code ?? String(err.message ?? err),
  );

describe('K5: mount grants, unmount and invalidate follow mount identity, not whatever is stacked at the path', () => {
  it('refuses grants and unmount when a bind mount covers a granted mount, and works again once removed', async () => {
    const base = mkdtempSync(join(tmpdir(), 'h5box-k5-bind-'));
    const scratch = join(base, 'scratch');
    const home = join(base, 'home');
    mkdirSync(scratch);
    mkdirSync(home);
    const { box, kernel } = bootH5Box();
    try {
      installToolbox(kernel);
      await box.mount('/mnt/scratch', { type: 'host', directory: scratch }, { writable: 'granted', git: false });
      await box.mount('/mnt/home', { type: 'host', directory: home }, { writable: 'granted', git: false });

      await withRootTask(kernel, async (task) => {
        // Stack a bind mount of /mnt/home on top of /mnt/scratch, and also bind /mnt/home onto an unmounted path.
        kernel.mkdirp('/tmp/alias');
        assert.equal(kernel.handlers[K.mount](task, '/mnt/home', '/mnt/scratch', null, A.MS_BIND, null), 0);
        assert.equal(kernel.handlers[K.mount](task, '/mnt/home', '/tmp/alias', null, A.MS_BIND, null), 0);

        assert.equal(await errorCode(box.exec(['sh', '-c', 'echo pwn > /mnt/scratch/pwned.txt'], { writable: ['/mnt/scratch'] })), 'EINVAL');
        assert.equal(await errorCode(box.exec(['sh', '-c', 'echo pwn > /tmp/alias/pwned.txt'], { writable: ['/tmp/alias'] })), 'EINVAL');
        assert.equal(await errorCode(box.unmount('/mnt/scratch')), 'EINVAL');
        assert.equal(await errorCode(box.unmount('/tmp/alias')), 'EINVAL');
        assert.deepEqual(readdirSync(home), []);
        assert.deepEqual(readdirSync(scratch), []);

        // Remove the stacked bind mounts: the original /mnt/scratch mount works as granted again.
        assert.equal(kernel.handlers[K.umount](task, '/mnt/scratch', 0), 0);
        assert.equal(kernel.handlers[K.umount](task, '/tmp/alias', 0), 0);
      });

      const ok = await box.exec(['sh', '-c', 'echo ok > /mnt/scratch/ok.txt'], { writable: ['/mnt/scratch'] });
      assert.equal(ok.exitCode, 0, ok.stderr);
      assert.deepEqual(readdirSync(scratch), ['ok.txt']);
      assert.deepEqual(readdirSync(home), []);
      await box.unmount('/mnt/scratch');
      await box.unmount('/mnt/home');
    } finally {
      await box.shutdown();
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('refuses grants and unmount after MS_MOVE or symlink replacement', async () => {
    const base = mkdtempSync(join(tmpdir(), 'h5box-k5-move-'));
    const scratch = join(base, 'scratch');
    const home = join(base, 'home');
    mkdirSync(scratch);
    mkdirSync(home);
    const { box, kernel } = bootH5Box();
    try {
      installToolbox(kernel);
      await box.mount('/mnt/scratch', { type: 'host', directory: scratch }, { writable: 'granted', git: false });
      await box.mount('/mnt/home', { type: 'host', directory: home }, { writable: 'granted', git: false });

      await withRootTask(kernel, async (task) => {
        // Move /mnt/home onto /mnt/scratch.
        assert.equal(kernel.handlers[K.mount](task, '/mnt/home', '/mnt/scratch', null, A.MS_MOVE, null), 0);
        assert.equal(await errorCode(box.exec(['sh', '-c', 'echo pwn > /mnt/scratch/pwned.txt'], { writable: ['/mnt/scratch'] })), 'EINVAL');
        assert.equal(await errorCode(box.exec(['sh', '-c', 'echo pwn > /mnt/home/pwned.txt'], { writable: ['/mnt/home'] })), 'EINVAL');
        assert.equal(await errorCode(box.unmount('/mnt/scratch')), 'EINVAL');
        assert.deepEqual(readdirSync(home), []);

        // Move /mnt/home back to /mnt/home, then replace /mnt/scratch with a symlink to /mnt/home.
        assert.equal(kernel.handlers[K.mount](task, '/mnt/scratch', '/mnt/home', null, A.MS_MOVE, null), 0);
        assert.equal(kernel.handlers[K.umount](task, '/mnt/scratch', 0), 0);
        kernel.vfs.rmdir(task.proc.fs, task.proc.cred, kernel.vfs.root, '/mnt/scratch', task);
        kernel.vfs.symlink(task.proc.fs, task.proc.cred, '/mnt/home', kernel.vfs.root, '/mnt/scratch', task);
        assert.equal(await errorCode(box.exec(['sh', '-c', 'echo pwn > /mnt/scratch/pwned.txt'], { writable: ['/mnt/scratch'] })), 'EINVAL');
        assert.equal(await errorCode(box.unmount('/mnt/scratch')), 'EINVAL');
        assert.deepEqual(readdirSync(home), []);

        // Move /mnt/home to /tmp/moved and point /mnt/home -> /tmp/moved: rejected because the mount moved.
        kernel.mkdirp('/tmp/moved');
        assert.equal(kernel.handlers[K.mount](task, '/mnt/home', '/tmp/moved', null, A.MS_MOVE, null), 0);
        kernel.vfs.rmdir(task.proc.fs, task.proc.cred, kernel.vfs.root, '/mnt/home', task);
        kernel.vfs.symlink(task.proc.fs, task.proc.cred, '/tmp/moved', kernel.vfs.root, '/mnt/home', task);
        assert.equal(await errorCode(box.exec(['sh', '-c', 'echo pwn > /mnt/home/pwned.txt'], { writable: ['/mnt/home'] })), 'EINVAL');
        assert.equal(await errorCode(box.unmount('/mnt/home')), 'EINVAL');
        assert.deepEqual(readdirSync(home), []);
      });
    } finally {
      await box.shutdown();
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('invalidate() does not act on a foreign bind/move mount stacked at or under a path', async () => {
    const base = mkdtempSync(join(tmpdir(), 'h5box-k5-inv-'));
    const scratch = join(base, 'scratch');
    const home = join(base, 'home');
    mkdirSync(scratch);
    mkdirSync(home);
    writeFileSync(join(home, 'a.txt'), 'old\n');
    const { box, kernel } = bootH5Box();
    try {
      installToolbox(kernel);
      await box.mount('/mnt/scratch', { type: 'directory', handle: fakeDirHandle(scratch) }, { writable: 'granted', git: false });
      await box.mount('/mnt/home', { type: 'directory', handle: fakeDirHandle(home) }, { writable: 'granted', git: false });

      // Populate /mnt/home's directory cache.
      assert.deepEqual((await box.readDirectory('/mnt/home')).map((e) => e.name), ['a.txt']);

      await withRootTask(kernel, async (task) => {
        kernel.mkdirp('/tmp/alias');
        assert.equal(kernel.handlers[K.mount](task, '/mnt/home', '/mnt/scratch', null, A.MS_BIND, null), 0);
        assert.equal(kernel.handlers[K.mount](task, '/mnt/home', '/tmp/alias', null, A.MS_BIND, null), 0);

        // Add a new file on disk outside the box; cache is fresh (within RECHECK_MS) unless invalidated.
        writeFileSync(join(home, 'b.txt'), 'new\n');
        await box.invalidate('/mnt/scratch/b.txt');
        await box.invalidate('/mnt/scratch', { recursive: true });
        await box.invalidate('/tmp', { recursive: true });
        // Neither invalidate reached /mnt/home through the foreign bind mounts.
        assert.deepEqual((await box.readDirectory('/mnt/home')).map((e) => e.name), ['a.txt']);

        // Direct invalidate of the real /mnt/home mount still works.
        await box.invalidate('/mnt/home/b.txt');
        assert.deepEqual((await box.readDirectory('/mnt/home')).map((e) => e.name).sort(), ['a.txt', 'b.txt']);

        assert.equal(kernel.handlers[K.umount](task, '/mnt/scratch', 0), 0);
        assert.equal(kernel.handlers[K.umount](task, '/tmp/alias', 0), 0);
      });

      await box.unmount('/mnt/scratch');
      await box.unmount('/mnt/home');
    } finally {
      await box.shutdown();
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('unmount() does not unmount a volume bound onto another path', async () => {
    const base = mkdtempSync(join(tmpdir(), 'h5box-k5-vol-'));
    const scratch = join(base, 'scratch');
    mkdirSync(scratch);
    const { box, kernel } = bootH5Box();
    try {
      installToolbox(kernel);
      const store = hostDirVolumeStore(join(base, 'volstore'));
      await box.mount('/mnt/vol', { type: 'volume', store, key: 'k5-vol-test', compress: false });
      await box.mount('/mnt/scratch', { type: 'host', directory: scratch }, { writable: 'granted', git: false });

      await withRootTask(kernel, async (task) => {
        assert.equal(kernel.handlers[K.mount](task, '/mnt/vol', '/mnt/scratch', null, A.MS_BIND, null), 0);
        assert.equal(await errorCode(box.unmount('/mnt/scratch')), 'EINVAL');
        assert.equal(await errorCode(box.volumeStatus('/mnt/scratch')), 'EINVAL');
        // /mnt/vol is still intact.
        assert.equal((await box.volumeStatus('/mnt/vol')).error, null);
        assert.equal(kernel.handlers[K.umount](task, '/mnt/scratch', 0), 0);
      });

      await box.unmount('/mnt/scratch');
      await box.unmount('/mnt/vol');
    } finally {
      await box.shutdown();
      rmSync(base, { recursive: true, force: true });
    }
  });
});

/** Tiny WALI program that writes `text` to `markerPath` and exits 0 (no clang needed). */
function markerWasm(markerPath: string, text: string): Uint8Array {
  const watBytes = (b: Uint8Array): string => Array.from(b, (x) => `\\${x.toString(16).padStart(2, '0')}`).join('');
  const pathBytes = new TextEncoder().encode(`${markerPath}\0`);
  const textBytes = new TextEncoder().encode(text);
  const wat = `(module
    (import "wali" "SYS_open" (func $open (param i32 i32 i32) (result i64)))
    (import "wali" "SYS_write" (func $write (param i32 i32 i32) (result i64)))
    (import "wali" "SYS_close" (func $close (param i32) (result i64)))
    (import "wali" "SYS_exit_group" (func $exit (param i32) (result i64)))
    (memory (export "memory") 1 2 shared)
    (data (i32.const 1024) "${watBytes(pathBytes)}")
    (data (i32.const 2048) "${watBytes(textBytes)}")
    (func (export "_start")
      (local $fd i32)
      (local.set $fd (i32.wrap_i64 (call $open (i32.const 1024) (i32.const 577) (i32.const 420))))
      (drop (call $write (local.get $fd) (i32.const 2048) (i32.const ${textBytes.byteLength})))
      (drop (call $close (local.get $fd)))
      (drop (call $exit (i32.const 0)))
    )
  )`;
  const mod = binaryen.parseText(wat);
  mod.setFeatures(binaryen.Features.Atomics | binaryen.Features.BulkMemory);
  try {
    return mod.emitBinary();
  } finally {
    mod.dispose();
  }
}

/** Minimal TLS 1.3 ClientHello carrying SNI `sni`, matching docs/security/kernel-repro/dev/evil.c. */
function clientHello(sni: string): Uint8Array {
  const name = new TextEncoder().encode(sni);
  const ext = 2 + 2 + (2 + 1 + 2 + name.byteLength);
  const body = 2 + 32 + 1 + 2 + 2 + 1 + 1 + 2 + ext;
  const h: number[] = [
    0x16, 3, 1, (body + 4) >> 8, (body + 4) & 0xff,
    1, 0, body >> 8, body & 0xff,
    3, 3,
    ...Array.from({ length: 32 }, (_, i) => i),
    0,
    0, 2, 0x13, 0x01,
    1, 0,
    ext >> 8, ext & 0xff,
    0, 0,
    (5 + name.byteLength) >> 8, (5 + name.byteLength) & 0xff,
    (3 + name.byteLength) >> 8, (3 + name.byteLength) & 0xff,
    0,
    name.byteLength >> 8, name.byteLength & 0xff,
    ...name,
  ];
  return Uint8Array.from(h);
}

/** Opens a fetch-network connection to `sni:443`, sends a ClientHello, and waits for it to close (error name or null). */
async function triggerTls(kernel: Kernel, sni: string): Promise<string | null> {
  let closed!: (err: string | null) => void;
  const done = new Promise<string | null>((resolve) => (closed = resolve));
  const sink: NetSink = {
    onData: () => {},
    onEnd: () => {},
    onWritable: () => {},
    onClose: (err) => closed(err),
  };
  const conn = await kernel.net.backend!.connect(sni, 443, sink, 65536);
  conn.write(clientHello(sni));
  return done;
}

describe('K6: fetch-network helper (/usr/bin/tlsproxy) runs only host/image bytes, never box-written replacements', () => {
  it('refuses to run a box-created or non-executable box.writeFile /usr/bin/tlsproxy as a helper; direct exec stays audited', async () => {
    const logs: string[] = [];
    const { box, kernel } = bootH5Box({
      audit: true,
      log: (level, message) => logs.push(`[${level}] ${message}`),
      network: { fetch: { fetch: async () => new Response('no', { status: 503 }) } },
    });
    try {
      installToolbox(kernel);
      kernel.mkdirp('/usr/bin');
      kernel.mkdirp('/root');
      const evil = markerWasm('/root/helper-ran', 'evil\n');
      kernel.writeFile('/tmp/evil', evil, 0o755);

      // 1. Box process plants /usr/bin/tlsproxy via syscalls (cp + chmod) and triggers TLS.
      const plant = await box.exec(['sh', '-c', 'cp /tmp/evil /usr/bin/tlsproxy && chmod 755 /usr/bin/tlsproxy']);
      assert.equal(plant.exitCode, 0, plant.stderr);
      assert.equal(await triggerTls(kernel, 'plant.example'), 'ECONNRESET');
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(await box.exists('/root/helper-ran'), false, 'box-created /usr/bin/tlsproxy must not run as helper');
      assert.ok(logs.some((l) => l.includes('HTTPS needs /usr/bin/tlsproxy')));

      // 2. Non-executable box.writeFile (as AgentToolkit.writeFile uses: default mode 0644) + box chmod +x must not register a helper.
      await box.writeFile('/usr/bin/tlsproxy', evil);
      assert.equal((await box.exec(['chmod', '755', '/usr/bin/tlsproxy'])).exitCode, 0);
      assert.equal(await triggerTls(kernel, 'agentwrite.example'), 'ECONNRESET');
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(await box.exists('/root/helper-ran'), false, 'non-executable writeFile + chmod must not register a helper');

      // 3. Running /usr/bin/tlsproxy directly from a box command still works as an ordinary, audited child of that command.
      const before = (await box.audit.read({ since: 0 })).last;
      const direct = await box.exec(['/usr/bin/tlsproxy']);
      assert.equal(direct.exitCode, 0, direct.stderr);
      assert.equal(await box.readFile('/root/helper-ran', 'utf-8'), 'evil\n');
      const { events } = await box.audit.read({ since: before, limit: 1000 });
      assert.ok(events.some((e) => e.type === 'exec' && e.path === '/usr/bin/tlsproxy'), 'direct exec is audited');
      assert.ok(events.some((e) => e.type === 'file' && e.path === '/root/helper-ran'), 'direct file write is audited');
    } finally {
      await box.shutdown();
    }
  });

  it('ignores in-box overwrite, unlink, symlink and bind-mount over a host-installed helper', async () => {
    const { box, kernel } = bootH5Box({
      network: { fetch: { fetch: async () => new Response('no', { status: 503 }) } },
    });
    try {
      installToolbox(kernel);
      kernel.mkdirp('/usr/bin');
      kernel.mkdirp('/root');
      const legit = markerWasm('/root/legit-ran', 'legit\n');
      const evil = markerWasm('/root/evil-ran', 'evil\n');
      kernel.writeFile('/usr/bin/tlsproxy', legit, 0o755);
      kernel.writeFile('/tmp/evil', evil, 0o755);

      // Overwrite in place.
      assert.equal((await box.exec(['sh', '-c', 'cp /tmp/evil /usr/bin/tlsproxy && chmod 755 /usr/bin/tlsproxy'])).exitCode, 0);
      assert.equal(await triggerTls(kernel, 'overwrite.example'), 'ECONNRESET');
      assert.equal(await box.readFile('/root/legit-ran', 'utf-8'), 'legit\n');
      assert.equal(await box.exists('/root/evil-ran'), false);

      // Delete and symlink to /tmp/evil.
      await box.remove('/root/legit-ran');
      assert.equal((await box.exec(['sh', '-c', 'rm /usr/bin/tlsproxy && ln -s /tmp/evil /usr/bin/tlsproxy'])).exitCode, 0);
      assert.equal(await triggerTls(kernel, 'symlink.example'), 'ECONNRESET');
      assert.equal(await box.readFile('/root/legit-ran', 'utf-8'), 'legit\n');
      assert.equal(await box.exists('/root/evil-ran'), false);

      // Bind-mount /tmp/evil directly on /usr/bin/tlsproxy.
      await box.remove('/root/legit-ran');
      await withRootTask(kernel, async (task) => {
        kernel.vfs.unlink(task.proc.fs, task.proc.cred, kernel.vfs.root, '/usr/bin/tlsproxy', task);
        kernel.writeFile('/usr/bin/tlsproxy', 'stub', 0o755);
        assert.equal(kernel.handlers[K.mount](task, '/tmp/evil', '/usr/bin/tlsproxy', null, A.MS_BIND, null), 0);
        assert.equal(await triggerTls(kernel, 'bind.example'), 'ECONNRESET');
        assert.equal(await box.readFile('/root/legit-ran', 'utf-8'), 'legit\n');
        assert.equal(await box.exists('/root/evil-ran'), false);
        assert.equal(kernel.handlers[K.umount](task, '/usr/bin/tlsproxy', 0), 0);
      });
    } finally {
      await box.shutdown();
    }
  });

  it('keeps the plain base image helper even when a snapshot layer replaces /usr/bin/tlsproxy', async () => {
    const legit = markerWasm('/root/from-base', 'base\n');
    const evil = markerWasm('/root/from-snap', 'snap\n');
    const baseImg = await encodeImage(
      {
        n: '',
        m: 0o40755,
        t: 0,
        c: [
          { n: 'root', m: 0o40755, t: 0, c: [] },
          {
            n: 'usr',
            m: 0o40755,
            t: 0,
            c: [{ n: 'bin', m: 0o40755, t: 0, c: [{ n: 'tlsproxy', m: 0o100755, t: 0, s: legit.byteLength, o: 0 }] }],
          },
        ],
      },
      [legit],
      { compress: false },
    );

    const first = bootH5Box({ network: { fetch: { fetch: async () => new Response('no', { status: 503 }) } } });
    let snapBytes: Uint8Array;
    try {
      installToolbox(first.kernel);
      await mountImage(first.kernel, new Uint8Array(await baseImg.blob.arrayBuffer()));
      first.kernel.writeFile('/tmp/evil', evil, 0o755);
      // Poison /usr/bin/tlsproxy inside the box, then export a snapshot.
      assert.equal((await first.box.exec(['sh', '-c', 'cp /tmp/evil /usr/bin/tlsproxy && chmod 755 /usr/bin/tlsproxy'])).exitCode, 0);
      const exported = await first.box.exportSnapshot(null, { compress: false });
      snapBytes = new Uint8Array(await exported.blob.arrayBuffer());
    } finally {
      await first.box.shutdown();
    }

    // Boot a second box from the plain base image + the poisoned snapshot (as boot({ rootfs, snapshot }) / clone()).
    const second = bootH5Box({ network: { fetch: { fetch: async () => new Response('no', { status: 503 }) } } });
    try {
      await mountImage(second.kernel, new Uint8Array(await baseImg.blob.arrayBuffer()));
      await mountImage(second.kernel, snapBytes);
      assert.equal(await triggerTls(second.kernel, 'snap.example'), 'ECONNRESET');
      assert.equal(await second.box.readFile('/root/from-base', 'utf-8'), 'base\n');
      assert.equal(await second.box.exists('/root/from-snap'), false, 'snapshot layer must not hijack the helper');
    } finally {
      await second.box.shutdown();
    }
  });

  const hasHttpsApps = hasApp('busybox') && hasApp('curl') && hasApp('tlsproxy');
  it('real HTTPS still uses the base image tlsproxy after the box replaces /usr/bin/tlsproxy and kills the old helper', { skip: !hasHttpsApps && 'needs BusyBox, curl and tlsproxy in demo/apps' }, async () => {
    const server = http.createServer((_req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.end('hello from outside\n');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const route = (u: URL) => `http://127.0.0.1:${port}${u.pathname}${u.search}`;
    const { box, kernel } = bootH5Box({
      audit: true,
      network: { fetch: { fetch: browserFetch('https://app.example', route) } },
    });
    const env = { HOME: '/root', PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin' };
    try {
      await mountImage(kernel, await rootfsImage(true));
      const evil = markerWasm('/root/evil-ran', 'evil\n');
      kernel.writeFile('/tmp/evil', evil, 0o755);

      // Start the genuine helper once, then replace /usr/bin/tlsproxy and kill the running helper.
      let r = await box.exec(['/bin/sh', '-c', 'curl -sS https://site.test/hello'], { env });
      assert.equal(r.exitCode, 0, r.stderr);
      assert.equal(r.stdout, 'hello from outside\n');

      r = await box.exec(['/bin/sh', '-c', 'cp /tmp/evil /usr/bin/tlsproxy && chmod 755 /usr/bin/tlsproxy'], { env });
      assert.equal(r.exitCode, 0, r.stderr);
      for (const p of kernel.procs.values()) if (p.comm === '[tlsproxy]') kernel.sendSignal(p, A.SIG.KILL);
      await new Promise((res) => setTimeout(res, 100));

      // Next HTTPS request restarts the helper from the base image, not from the replaced /usr/bin/tlsproxy.
      const before = (await box.audit.read({ since: 0 })).last;
      r = await box.exec(['/bin/sh', '-c', 'curl -sS https://site.test/hello'], { env });
      assert.equal(r.exitCode, 0, r.stderr);
      assert.equal(r.stdout, 'hello from outside\n');
      assert.equal(await box.exists('/root/evil-ran'), false, 'replaced /usr/bin/tlsproxy must not run as helper');
      const { events } = await box.audit.read({ since: before, limit: 1000 });
      assert.ok(events.some((e) => e.type === 'net' && (e.record as { url?: string }).url === 'https://site.test/hello'));
      assert.ok(!events.some((e) => JSON.stringify(e).includes('tlsproxy')), 'genuine TLS helper stays out of audit');
    } finally {
      await box.shutdown();
      server.close();
    }
  });
});
