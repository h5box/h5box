// The demo's root filesystem (tools/mkrootfs.mjs) and persistence on top of
// an image: removals, renames and type changes of image entries survive a
// reboot, and the whole root can be persisted as its differences from the
// image. The layout of the default system is checked by running commands in
// it; the BusyBox, bash and git parts skip themselves without those programs.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, chownSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { Inode } from '../../src/kernel/fs/inode.ts';
import { MemDir, MemFile, MemFs, MemSymlink } from '../../src/kernel/fs/memfs.ts';
import { VOLATILE_PATHS } from '../../src/kernel/persist.ts';
import { bootH5Box, MemoryPersistStore, run, type Kernel } from '../../src/node/index.ts';
import { buildImage, entriesFromDirectory, writeImage } from '../../tools/mkimage.mjs';
import { buildRootfs, busyboxApplets, fontCacheEntries, rootfsEntries } from '../../tools/mkrootfs.mjs';
import { EXT_SUFFIX } from '../../tools/wheels.mjs';
import { V010_LAYER, V010_PLAIN, digestOf } from '../unit/image-forge.ts';
import { forgeWheel, PREPARED, UNPREPARED } from '../unit/wheel-forge.ts';
import { ON_DEMAND, onDemandCommands } from '../../tools/userland.mjs';
import { APPS_DIR, bootRootfs, hasApp, USERLAND_DIR, type Session, type TestKernel } from './helpers.ts';

const ENV = ['PATH=/bin:/usr/bin', 'HOME=/root'];
const sh = async (kernel: Kernel, script: string): Promise<string> => {
  const r = await run(kernel, { path: '/bin/sh', argv: ['sh', '-c', script], env: ENV, timeoutMs: 20000 });
  assert.equal(r.code, 0, `${script}\n${r.stdout}${r.stderr}`);
  return r.stdout;
};

/** Every entry under `root` with its type, mode and contents: not across mounts, nor into /tmp and /run. */
async function listing(kernel: Kernel, root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (path: string, inode: Inode): Promise<void> => {
    let line = `${path} ${inode.mode.toString(8)}`;
    if (inode instanceof MemFile) {
      await inode.load();
      line += ` ${createHash('sha1').update(inode.contents()).digest('hex')}`;
    } else if (inode instanceof MemSymlink) {
      line += ` -> ${inode.target}`;
    }
    out.push(line);
    if (!(inode instanceof MemDir)) return;
    for (const [name, child] of [...inode.entries].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const at = path === '/' ? `/${name}` : `${path}/${name}`;
      if (!kernel.vfs.isMountPoint(child) && !VOLATILE_PATHS.includes(at)) await walk(at, child);
    }
  };
  await walk(root, kernel.vfs.resolveInode(kernel.hostCtx, kernel.vfs.root, root, false, null));
  return out;
}

describe('persistence on top of an image', () => {
  let image: Uint8Array;
  before(async () => {
    // The demo's system without third-party programs, plus a few trees to change.
    const entries = [
      ...(await rootfsEntries()),
      { path: '/root/dir/a.txt', data: 'a\n' },
      { path: '/root/dir/b.txt', data: 'b\n' },
      { path: '/root/dir/sub/c.txt', data: 'c\n' },
      { path: '/root/old/one', data: '1\n' },
      { path: '/root/old/two', data: '2\n' },
      { path: '/root/link', type: 'symlink' as const, target: 'dir/a.txt' },
      { path: '/home/user/notes/x.txt', data: 'x\n' },
      { path: '/etc/app.conf', data: 'setting=1\n' },
    ];
    image = buildImage({ entries, mtime: 1_700_000_000_000 }).image;
  });

  /** Boots from the image and restores what `store` holds. */
  async function boot(store: MemoryPersistStore, roots?: string[]) {
    const b = bootH5Box({ persistStore: store });
    await b.box.mountImage(image);
    await b.box.enablePersistence('rootfs-test', roots);
    return b;
  }

  it('removals, renames and type changes in the home directories last', async () => {
    const store = new MemoryPersistStore();
    const first = await boot(store);
    let before: string[];
    try {
      await sh(
        first.kernel,
        [
          'rm /root/demo.sh',
          'mv /root/README.txt /root/README.moved',
          'rm -r /root/dir/sub',
          'rm /root/dir/a.txt; mkdir /root/dir/a.txt; echo inside > /root/dir/a.txt/f',
          'rm /root/dir/b.txt; ln -s ../README.moved /root/dir/b.txt',
          'rm /root/link; echo was-a-link > /root/link',
          'rm -r /home/user/notes; echo was-a-directory > /home/user/notes',
          'rm -r /root/old; mkdir /root/old; echo new > /root/old/three',
        ].join('\n'),
      );
      await first.box.sync();
      before = [...(await listing(first.kernel, '/root')), ...(await listing(first.kernel, '/home'))];
      const whiteouts = [...store.records.values()].filter((r) => r.kind === 'whiteout').map((r) => r.path);
      // Under a directory that is gone or replaced, its own record says it all.
      assert.deepEqual(whiteouts.sort(), ['/root/README.txt', '/root/demo.sh', '/root/dir/sub', '/root/old/one', '/root/old/two']);
    } finally {
      first.box.shutdown();
    }

    const second = await boot(store);
    try {
      const after = [...(await listing(second.kernel, '/root')), ...(await listing(second.kernel, '/home'))];
      assert.deepEqual(after, before);
      assert.equal(await second.box.readFile('/root/dir/b.txt', 'utf-8'), await second.box.readFile('/root/README.moved', 'utf-8'));
      // What was restored is what was saved: nothing to write again.
      assert.deepEqual(await second.box.sync(), { written: 0, removed: 0 });
      // Undoing a change drops its record.
      await sh(second.kernel, 'rm -r /root/old; rm /root/README.moved; echo again > /root/demo.sh');
      await second.box.sync();
      assert.equal(store.records.get('/root/demo.sh')?.kind, 'file');
      assert.equal(store.records.get('/root/README.moved'), undefined);
      assert.equal(store.records.get('/root/old')?.kind, 'whiteout');
      assert.equal(store.records.get('/root/old/one'), undefined);
    } finally {
      second.box.shutdown();
    }
  });

  it('the whole root: only differences from the image and the kernel, nothing volatile or mounted', async () => {
    const store = new MemoryPersistStore();
    const first = await boot(store, ['/']);
    let before: string[];
    try {
      assert.deepEqual(await first.box.sync(), { written: 0, removed: 0 });
      assert.equal(store.records.size, 0, 'an untouched system saves nothing');
      // Another filesystem mounted inside the persisted tree.
      first.kernel.mkdirp('/mnt/scratch');
      first.kernel.vfs.mount('/mnt/scratch', new MemFs(first.kernel, 'tmpfs'));
      // An image mounted later comes back with it: unchanged, it is not copied.
      await first.box.mountImage(buildImage({ entries: [{ path: '/usr/share/later/file', data: 'later\n' }] }).image);
      await sh(
        first.kernel,
        [
          'rm /etc/motd',
          'echo edited > /etc/app.conf',
          'echo 10.0.0.1 example > /etc/hosts',
          'mv /srv/www /srv/web',
          'rm -r /opt/tests',
          'mkdir -p /usr/local/bin && cp /bin/toolbox /usr/local/bin/toolbox',
          'echo scratch > /tmp/t; mkdir -p /run/x; echo r > /run/x/f; echo m > /mnt/scratch/f',
        ].join('\n'),
      );
      await first.box.sync();
      before = await listing(first.kernel, '/');
      const records = [...store.records.values()];
      const at = (path: string) => store.records.get(path)?.kind;
      assert.deepEqual(
        [at('/etc/motd'), at('/etc/app.conf'), at('/etc/hosts'), at('/srv/www'), at('/srv/web/index.html'), at('/opt/tests')],
        ['whiteout', 'file', 'file', 'whiteout', 'file', 'whiteout'],
      );
      const paths = records.map((r) => r.path);
      for (const p of paths) assert.doesNotMatch(p, /^\/(tmp|run|proc|dev|mnt\/scratch|usr\/share\/later)(\/|$)/, p);
      assert.ok(!paths.some((p) => p.startsWith('/opt/tests/')), 'no whiteouts under a removed directory');
      assert.ok(!paths.includes('/etc/hostname') && !paths.includes('/bin/toolbox'), 'unchanged entries are not saved');
      assert.ok(records.length < 25, `${records.length} records: ${paths.join(' ')}`);
    } finally {
      first.box.shutdown();
    }

    const second = await boot(store, ['/']);
    try {
      await second.box.mountImage(buildImage({ entries: [{ path: '/usr/share/later/file', data: 'later\n' }] }).image);
      assert.deepEqual(await listing(second.kernel, '/'), before);
      assert.equal(await second.box.exists('/tmp/t'), false);
      assert.equal(await second.box.exists('/run/x'), false);
      assert.equal(await second.box.readFile('/etc/hosts', 'utf-8'), '10.0.0.1 example\n');
      assert.equal(await second.box.readFile('/etc/hostname', 'utf-8'), 'h5box\n');
      // The copied program runs from its restored copy.
      assert.equal(await sh(second.kernel, '/usr/local/bin/toolbox echo restored'), 'restored\n');
    } finally {
      second.box.shutdown();
    }
  });
});

describe('the default system', () => {
  it('without BusyBox, the toolbox is the whole userland', async () => {
    const t = await bootRootfs({ apps: false });
    try {
      const k = t.kernel;
      const applets = JSON.parse(readFileSync(join(USERLAND_DIR, 'applets.json'), 'utf8')) as string[];
      const bin = k.vfs.resolveInode(k.hostCtx, k.vfs.root, '/bin', false, null) as MemDir;
      assert.deepEqual([...bin.entries.keys()].sort(), ['toolbox', ...applets].sort());
      assert.equal(new TextDecoder().decode(await k.readFile('/etc/shells')), '/bin/sh\n');
      assert.equal((await t.exec(['sh', '-c', 'echo hello | wc -c'])).stdout.trim(), '6');
    } finally {
      t.stop();
    }
  });

  it('pip is a link to pip3 where the image has Python, and missing where it has none', async () => {
    const pip = async (appsDir?: string) => (await rootfsEntries({ appsDir })).find((e) => e.path === '/usr/bin/pip');
    assert.equal(await pip(), undefined);
    if (hasApp('python3')) assert.deepEqual(await pip(APPS_DIR), { path: '/usr/bin/pip', type: 'symlink', target: 'pip3' });
  });

  it('the welcome text fits a narrow terminal, with the programs of demo/apps and without', async () => {
    for (const appsDir of [undefined, APPS_DIR]) {
      const motd = (await rootfsEntries({ appsDir })).find((e) => e.path === '/etc/motd');
      const lines = String(motd?.data).replace(/\x1b\[[\d;]*m/g, '').split('\n');
      assert.deepEqual(lines.slice(0, 2), ['', '  Welcome to h5box']);
      // Beside the demo's side panel a terminal can be as narrow as this; a wider line would wrap there.
      for (const line of lines) assert.ok(line.length <= 56, `${line.length} columns: ${line}`);
      // A demo page without JavaScript executables adds " (?node=1)" after node (demo/main.ts).
      for (const line of lines.filter((l) => /^  Languages .*\bnode\b/.test(l))) {
        assert.ok(line.length + ' (?node=1)'.length <= 56, `${line.length} columns: ${line}`);
      }
      // The last paragraph: a short label, then what to type, all starting in one column.
      const rows = lines.slice(lines.lastIndexOf('', lines.length - 3) + 1, -2);
      assert.ok(rows.length >= 4, rows.join('\n'));
      for (const row of rows) assert.match(row, /^  \S.{12} \S/, row);
    }
  });

  describe('with BusyBox', { skip: !hasApp('busybox') && 'demo/apps/busybox.wasm is not there' }, () => {
    let t: TestKernel;
    const plain = (s: Session) => s.output.replace(/\x1b\[[0-9;]*m/g, '').replace(/\r/g, '');
    before(async () => {
      t = await bootRootfs();
    });
    after(() => t.stop());

    it('BusyBox is /bin/sh, every applet is where --install puts it, the toolbox keeps its name', async () => {
      const k = t.kernel;
      const applets = await busyboxApplets(join(APPS_DIR, 'busybox.wasm'));
      assert.ok(applets.length > 300 && applets.includes('bin/sh') && applets.includes('usr/sbin/httpd'));
      // Except the names a GNU program in demo/apps took over (tools/userland.mjs; userland.test.ts tests them).
      const gnu = onDemandCommands(new Set(ON_DEMAND.flatMap(({ app }) => (app && hasApp(app) ? [app] : []))));
      for (const applet of [...applets, 'usr/bin/busybox']) {
        const name = applet.slice(applet.lastIndexOf('/') + 1);
        if (gnu.has(name)) continue;
        assert.equal(k.vfs.readlink(k.hostCtx, k.vfs.root, `/${applet}`, null), '/bin/busybox', applet);
      }
      const r = await t.exec(['/bin/sh', '-c', 'busybox | head -1; /bin/toolbox echo toolbox; cat /etc/shells'], { cwd: '/root' });
      assert.match(r.stdout, /^BusyBox v1\.\d+\.\d+ .*\ntoolbox\n\/bin\/sh\n\/bin\/ash\n/);
    });

    it('scripts run with BusyBox ash: "$@" and #!/bin/sh', async () => {
      t.kernel.writeFile('/tmp/args.sh', '#!/bin/sh\nfor a in "$@"; do echo "[$a]"; done\n', 0o755);
      const r = await t.exec(['/tmp/args.sh', 'a b', 'c']);
      assert.equal(r.stdout, '[a b]\n[c]\n');
    });

    it('a login shell on a terminal reads /etc/profile: PATH and the prompt', async () => {
      const s = await t.session(['/bin/sh', '-l'], { env: { HOME: '/root', TERM: 'xterm' }, cwd: '/root' });
      await s.waitFor(/# $/);
      assert.match(plain(s), /root@h5box:~# $/);
      s.send('echo "[$PATH]"; command -v httpd\r');
      await s.waitFor(/# $/);
      assert.match(plain(s), /\n\[\/usr\/local\/sbin:\/usr\/local\/bin:\/usr\/sbin:\/usr\/bin:\/sbin:\/bin\]\n\/usr\/sbin\/httpd\n/);
      s.send('exit\r');
      assert.equal(await s.exit, 0);
    });

    it('bash: /bin/bash, and the same prompt in login and other interactive shells', { skip: !hasApp('bash') }, async () => {
      assert.equal((await t.exec(['/bin/bash', '-c', 'echo $BASH_VERSINFO'])).stdout, '5\n');
      assert.match(new TextDecoder().decode(await t.kernel.readFile('/etc/shells')), /\n\/bin\/bash\n$/);
      for (const argv of [['/bin/bash', '-l'], ['/bin/bash']]) {
        const s = await t.session(argv, { env: { HOME: '/root', TERM: 'xterm' }, cwd: '/root' });
        await s.waitFor(/# $/, 20000);
        assert.match(plain(s), /root@h5box:~# $/, argv.join(' '));
        s.send('exit\r');
        assert.equal(await s.exit, 0);
      }
    });

    it('git: the exec path and the templates are in place', { skip: !hasApp('git') }, async () => {
      const r = await t.exec(
        [
          '/bin/sh',
          '-c',
          [
            'set -e',
            'export HOME=/tmp/home; mkdir -p $HOME',
            "git config --global user.name 'Box User'; git config --global user.email box@h5box.invalid",
            'git config --global init.defaultBranch main',
            'git --exec-path',
            'git init -q /tmp/a && cd /tmp/a && echo 1 > f && git add f && git commit -qm one',
            // A clone from a path runs git-upload-pack from the exec path through /bin/sh.
            'git clone -q /tmp/a /tmp/b && cat /tmp/b/f',
          ].join('\n'),
        ],
        { env: { PATH: '/usr/bin:/bin' } },
      );
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.stdout, '/usr/libexec/git-core\n1\n');
      assert.equal(r.stderr, '');
    });
  });
});

describe('an image of some programs (docs/images.md)', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'h5box-apps-'));
  after(() => rmSync(tmp, { recursive: true, force: true }));
  let n = 0;
  /** A directory of stand-in files: name -> contents, or for a .tar.gz the files it holds. */
  const dir = (files: Record<string, string | Record<string, string>>): string => {
    const d = join(tmp, String(n++));
    mkdirSync(d);
    for (const [name, body] of Object.entries(files)) {
      if (typeof body === 'string') {
        writeFileSync(join(d, name), body);
        continue;
      }
      const src = join(tmp, `${n}-${name}.d`);
      for (const [p, text] of Object.entries(body)) {
        mkdirSync(dirname(join(src, p)), { recursive: true });
        writeFileSync(join(src, p), text);
      }
      execFileSync('tar', ['-czf', join(d, name), '-C', src, '.']);
    }
    return d;
  };
  const NPM = { 'npm/bin/npm-cli.js': '', 'npm/bin/npx-cli.js': '' };
  const build = async (appsDir: string, programs?: string[]) => {
    const warnings: string[] = [];
    const entries = await rootfsEntries({ appsDir, programs, onWarning: (w) => warnings.push(w) });
    return { paths: new Set(entries.map((e) => e.path)), warnings };
  };
  const NO_SHELL = "neither busybox.wasm nor bash.wasm: /bin/sh is the toolbox's small shell, and an agent's shell session cannot start";
  const NO_CA = 'without ca-certificates.crt: HTTPS over a gateway or the direct network cannot verify servers (the fetch network brings its own authority)';

  it('what the directory has, the image has; what cannot run is left out, with a warning', async () => {
    const node = await build(dir({ 'node.jsexe': 'js', 'npm.tar.gz': NPM, 'ca-certificates.crt': 'pem' }));
    for (const p of ['/usr/bin/node', '/usr/bin/npm', '/usr/bin/npx', '/usr/lib/node_modules/npm/bin/npm-cli.js', '/etc/ssl/certs/ca-certificates.crt']) {
      assert.ok(node.paths.has(p), p);
    }
    assert.deepEqual(node.warnings, [NO_SHELL]);

    const npmAlone = await build(dir({ 'npm.tar.gz': NPM, 'bash.wasm': 'b' }));
    assert.ok(!npmAlone.paths.has('/usr/bin/npm') && !npmAlone.paths.has('/usr/lib/node_modules/npm/bin/npm-cli.js'));
    assert.deepEqual(npmAlone.warnings, ['npm.tar.gz is left out: it needs node.jsexe']);

    const python = await build(dir({ 'python3.wasm': 'p', 'bash.wasm': 'b' }));
    assert.ok(!python.paths.has('/usr/bin/python3'));
    assert.deepEqual(python.warnings, ['python3.wasm is left out: it needs python3-lib.tar.gz']);
    const lib = await build(dir({ 'python3-lib.tar.gz': { 'bin/pip3': '' }, 'bash.wasm': 'b' }));
    assert.ok(!lib.paths.has('/usr/bin/pip3') && !lib.paths.has('/usr/bin/pip'));
    assert.deepEqual(lib.warnings, ['python3-lib.tar.gz is left out: it needs python3.wasm']);

    // Without the certificate authorities, or the HTTP transport, the programs are there all the same.
    const clients = await build(dir({ 'curl.wasm': 'c', 'git.wasm': 'g', 'bash.wasm': 'b' }));
    for (const p of ['/usr/bin/curl', '/usr/bin/git', '/usr/libexec/git-core/git-upload-pack']) assert.ok(clients.paths.has(p), p);
    assert.ok(!clients.paths.has('/etc/ssl/certs/ca-certificates.crt') && !clients.paths.has('/usr/libexec/git-core/git-remote-https'));
    assert.deepEqual(clients.warnings, [
      `curl.wasm ${NO_CA}`,
      'git.wasm without git-remote-http.wasm: git has no HTTP(S) transport',
      `git.wasm ${NO_CA}`,
    ]);
    assert.deepEqual((await build(dir({ 'file.wasm': 'f', 'bash.wasm': 'b' }))).warnings, ['file.wasm without file-magic.tar.gz: file misses its data']);
  });

  it('directories are no programs: the wheels of a program package (wheels/) change nothing, as does one named like a program', async () => {
    const d = dir({ 'bash.wasm': 'b', 'python3.wasm': 'p', 'python3-lib.tar.gz': { 'bin/pip3': '' } });
    const without = await rootfsEntries({ appsDir: d });
    const picked = await rootfsEntries({ appsDir: d, programs: ['python3'] });
    mkdirSync(join(d, 'wheels'));
    writeFileSync(join(d, 'wheels/regex-2026.11.19-cp314-cp314-linux_wasm32_wali.whl'), 'w');
    writeFileSync(join(d, 'wheels/SHA256SUMS'), 's');
    mkdirSync(join(d, 'tools.wasm'));
    assert.deepEqual(await rootfsEntries({ appsDir: d }), without);
    assert.deepEqual(await rootfsEntries({ appsDir: d, programs: ['python3'] }), picked);
    await assert.rejects(build(d, ['tools']), { message: `no tools in ${d}; it has: bash python3 python3-lib` });
  });

  it('wheels: the Python packages named, from wheels/, in site-packages as pip installs them; python3 comes along; what is wrong is an error', async () => {
    const SITE = '/usr/lib/python3.14/site-packages';
    const pyLib = { 'lib/python3.14/site-packages/pip-26.2.2.dist-info/METADATA': 'Name: pip\n', 'bin/pip3': '' };
    const withWheels = (...wheels: ReturnType<typeof forgeWheel>[]) => {
      const d = dir({ 'bash.wasm': 'b', 'python3.wasm': 'p', 'python3-lib.tar.gz': pyLib, 'ca-certificates.crt': 'pem' });
      mkdirSync(join(d, 'wheels'));
      for (const w of wheels) writeFileSync(join(d, 'wheels', w.file), w.bytes);
      return d;
    };
    const demo = forgeWheel();
    const d = withWheels(demo, forgeWheel({ name: 'Other_Pkg', version: '2.0', metadata: 'Requires-Dist: pip\nRequires-Dist: missing-dep>=1\n' }));
    const warnings: string[] = [];
    const entries = await rootfsEntries({ appsDir: d, programs: ['bash'], wheels: ['demo', 'other-pkg'], onWarning: (w) => warnings.push(w) });
    const paths = new Set(entries.map((e) => e.path));
    for (const p of ['/usr/bin/python3', `${SITE}/demo/__init__.py`, `${SITE}/demo/_c${EXT_SUFFIX}`, `${SITE}/demo-1.0.dist-info/INSTALLER`, `${SITE}/demo-1.0.dist-info/RECORD`, `${SITE}/Other_Pkg-2.0.dist-info/REQUESTED`]) {
      assert.ok(paths.has(p), p);
    }
    assert.deepEqual(warnings, ['wheels: Other_Pkg-2.0-cp314-cp314-linux_wasm32_wali.whl needs missing-dep, which the image does not have']);
    // Named in any spelling pip takes; none named, none installed.
    assert.equal(entries.length, (await rootfsEntries({ appsDir: d, programs: ['bash'], wheels: ['Demo', 'OTHER.PKG'] })).length);
    assert.ok(!(await rootfsEntries({ appsDir: d })).some((e) => e.path.startsWith(`${SITE}/demo`)));
    // What a package needs comes along when wheels/ has it, and what that needs, as pip installs dependencies
    // (without REQUESTED); named as well or not, each once.
    const top = forgeWheel({ name: 'top', metadata: 'Requires-Dist: other-pkg\nRequires-Dist: demo; python_version >= "3.14"\n' });
    const chain = withWheels(demo, top, forgeWheel({ name: 'Other_Pkg', version: '2.0', metadata: 'Requires-Dist: Demo\nRequires-Dist: missing-dep\n' }));
    for (const named of [['top'], ['top', 'demo'], ['demo', 'top']]) {
      const seen: string[] = [];
      const got = new Set((await rootfsEntries({ appsDir: chain, programs: ['bash'], wheels: named, onWarning: (w) => seen.push(w) })).map((e) => e.path));
      assert.deepEqual(
        ['top', 'Other_Pkg', 'demo'].map((p) => [p, got.has(`${SITE}/${p}-${p === 'Other_Pkg' ? '2.0' : '1.0'}.dist-info/RECORD`), got.has(`${SITE}/${p}-${p === 'Other_Pkg' ? '2.0' : '1.0'}.dist-info/REQUESTED`)]),
        [['top', true, true], ['Other_Pkg', true, false], ['demo', true, named.includes('demo')]],
        named.join(','),
      );
      assert.deepEqual(seen, ['wheels: Other_Pkg-2.0-cp314-cp314-linux_wasm32_wali.whl needs missing-dep, which the image does not have']);
    }

    await assert.rejects(rootfsEntries({ appsDir: d, wheels: ['numpy'] }), {
      message: `wheels: no wheel of numpy in ${d}/wheels; it has: Other_Pkg-2.0-cp314-cp314-linux_wasm32_wali.whl ${demo.file}`,
    });
    const two = withWheels(demo, forgeWheel({ version: '2.0' }));
    await assert.rejects(rootfsEntries({ appsDir: two, wheels: ['demo'] }), { message: `wheels: ${two}/wheels has several wheels of demo: ${demo.file}, demo-2.0-cp314-cp314-linux_wasm32_wali.whl` });
    const bad = forgeWheel({ files: { [`demo/_c${EXT_SUFFIX}`]: UNPREPARED } });
    await assert.rejects(rootfsEntries({ appsDir: withWheels(bad), wheels: ['demo'] }), { message: `${bad.file}: demo/_c${EXT_SUFFIX} did not go through tools/prepare-wasm.mjs` });
    const tagged = forgeWheel({ tag: 'cp314-cp314-manylinux_2_17_x86_64' });
    await assert.rejects(rootfsEntries({ appsDir: withWheels(tagged), wheels: ['demo'] }), /no tag the box's pip takes \(cp314-cp314-manylinux_2_17_x86_64\)/);
    const clash = forgeWheel({ name: 'clash', files: { 'demo/__init__.py': '', [`clash/_c${EXT_SUFFIX}`]: PREPARED } });
    await assert.rejects(rootfsEntries({ appsDir: withWheels(demo, clash), wheels: ['demo', 'clash'] }), { message: `wheels: ${clash.file} has ${SITE}/demo/__init__.py, which ${demo.file} has too` });
    const noPython = dir({ 'bash.wasm': 'b' });
    mkdirSync(join(noPython, 'wheels'));
    writeFileSync(join(noPython, 'wheels', demo.file), demo.bytes);
    await assert.rejects(rootfsEntries({ appsDir: noPython, wheels: ['demo'] }), { message: 'wheels: demo: the image has no Python (python3.wasm and python3-lib.tar.gz)' });
    const cli = spawnSync(process.execPath, [join(import.meta.dirname, '../../tools/mkrootfs.mjs'), join(tmp, 'x.h5img'), '--wheels', 'demo'], { encoding: 'utf8' });
    assert.equal(cli.status, 2);
    assert.match(cli.stderr, /^mkrootfs: --wheels needs --apps/);
  });

  // matplotlib's own: wheels.test.ts.
  it("matplotlib's font cache: none without matplotlib, so the image is what it was; one python3 cannot make, a warning and none", { skip: !hasApp('python3') && 'demo/apps/python3.wasm is not there' }, async () => {
    const entries = await rootfsEntries({ appsDir: APPS_DIR, programs: ['python3'] });
    assert.deepEqual(await fontCacheEntries(entries), []);
    const site = '/usr/lib/python3.14/site-packages/matplotlib';
    const broken = [...entries, { path: `${site}/__init__.py`, data: '' }, { path: `${site}/font_manager.py`, data: 'raise OSError("no fonts here")\n' }];
    const warnings: string[] = [];
    assert.deepEqual(await fontCacheEntries(broken, { onWarning: (w) => warnings.push(w) }), []);
    assert.deepEqual(warnings, ['matplotlib: no font cache in the image (a box makes it on its first import): python3 exited with 1: OSError: no fonts here']);
  });

  it('programs: by name, with what they need and want; unknown names and missing needs are errors', async () => {
    const d = dir({ 'node.jsexe': 'js', 'npm.tar.gz': NPM, 'ca-certificates.crt': 'pem', 'curl.wasm': 'c', 'python3.wasm': 'p', 'bash.wasm': 'b' });
    const npm = await build(d, ['bash', 'npm']);
    for (const p of ['/usr/bin/bash', '/usr/bin/node', '/usr/bin/npm', '/etc/ssl/certs/ca-certificates.crt']) assert.ok(npm.paths.has(p), p);
    assert.ok(!npm.paths.has('/usr/bin/curl') && !npm.paths.has('/usr/bin/python3'));
    assert.deepEqual(npm.warnings, []);
    await assert.rejects(build(d, ['node', 'ffmpeg', 'rg']), { message: `no ffmpeg, rg in ${d}; it has: bash ca-certificates curl node npm python3` });
    await assert.rejects(build(d, ['python3']), { message: `python3 needs python3-lib.tar.gz, which ${d} does not have` });
  });

  it('the command line: --help, the options, exit status', () => {
    const cli = join(import.meta.dirname, '../../tools/mkrootfs.mjs');
    const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
    const help = run('--help');
    assert.equal(help.status, 0);
    assert.match(help.stdout, /^usage: node tools\/mkrootfs\.mjs <out\.h5img> \[--apps <dir>\] \[--programs <name,\.\.\.>\] \[--extra <dir>:<path>\]\.\.\.\n/);
    for (const wrong of [[], [join(tmp, 'x.h5img'), '--programs', 'node'], [join(tmp, 'x.h5img'), '--bogus'], ['a.h5img', 'b.h5img']]) {
      assert.equal(run(...wrong).status, 2, wrong.join(' '));
    }
    const d = dir({ 'curl.wasm': 'c' });
    const unknown = run(join(tmp, 'x.h5img'), '--apps', d, '--programs', 'node');
    assert.equal(unknown.status, 1);
    assert.equal(unknown.stderr, `mkrootfs: no node in ${d}; it has: curl\n`);
    const out = join(tmp, 'curl.h5img');
    const ok = run(out, '--apps', d, '--programs', 'curl');
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stderr, `mkrootfs: warning: curl.wasm ${NO_CA}\nmkrootfs: warning: ${NO_SHELL}\n`);
    assert.match(ok.stdout, /^rootfs: \d+ entries, \d+ KiB -> \d+ KiB .*\nsha256 [0-9a-f]{64}\n$/);
    assert.ok(statSync(out).size > 0);
  });

  it("the image's digest: printed, in the result, found the same by sha256sum; mkimage --check reads the three versions and checks it", async () => {
    const out = join(tmp, 'pinned.h5img');
    const r = await buildRootfs(out, { appsDir: dir({ 'bash.wasm': 'b' }) });
    assert.match(r.sha256, /^[0-9a-f]{64}$/);
    // Without our tools (docs/images.md): N, where the index ends, is the sum of the two u64 at offset 16 of the header.
    const shell = execFileSync('sh', ['-c', `N=$(od -An -tu8 --endian=little -j16 -N16 "$1" | awk '{print $1 + $2}'); head -c "$N" "$1" | sha256sum`, 'sh', out], { encoding: 'utf8' });
    assert.equal(shell, `${r.sha256}  -\n`);
    const mkimage = join(import.meta.dirname, '../../tools/mkimage.mjs');
    const check = (...args: string[]) => spawnSync(process.execPath, [mkimage, '--check', ...args], { encoding: 'utf8' });
    const v1 = join(tmp, 'v1.h5img');
    const v2 = join(tmp, 'v2.h5img');
    writeFileSync(v1, V010_PLAIN);
    writeFileSync(v2, V010_LAYER);
    const all = check(out, v1, v2);
    assert.equal(all.status, 0, all.stderr);
    const [three, one, two] = all.stdout.split('\n');
    assert.match(three, new RegExp(`^${out}: version 3; id ${r.id}; sha256 ${r.sha256}; \\d+ entries, \\d+ files, [\\d.]+ MiB of contents: intact$`));
    assert.equal(one, `${v1}: version 1; id ad401e4e597dcbf3d6c53775ae1536ee; CRC-32 only, a SHA-256 cannot pin it; 5 entries, 2 files, 0.29 MiB of contents: intact`);
    assert.equal(
      two,
      `${v2}: version 2, a layer over ad401e4e597dcbf3d6c53775ae1536ee; id eec578ade8dc45afe7348d5b8a2b5f67; CRC-32 only, a SHA-256 cannot pin it; ` +
        '4 entries (1 whiteouts), 1 files (0 with contents in the images below), 0.00 MiB of contents: intact',
    );
    const pinned = check('--sha256', r.sha256.toUpperCase(), out);
    assert.equal(pinned.status, 0, pinned.stderr);
    assert.match(pinned.stdout, /: intact, the image pinned\n$/);
    const other = check('--sha256', '0'.repeat(64), out);
    assert.equal(other.status, 1);
    assert.equal(other.stderr, `${out}: EIO: the SHA-256 of the image's header and index is ${r.sha256}, not ${'0'.repeat(64)} as given\n`);
    assert.match(check('--sha256', digestOf(V010_PLAIN), v1).stderr, /EINVAL: the image is of version 1, whose chunks have no SHA-256: a SHA-256 cannot pin it/);
    assert.equal(check('--sha256', 'f00', out).status, 1);
    assert.equal(check('--sha256').status, 2);
  });

  it('the same files give the same image, byte for byte, picked by name or copied', { skip: !hasApp('busybox') && 'demo/apps/busybox.wasm is not there' }, async () => {
    const node = existsSync(join(APPS_DIR, 'node.jsexe')) && existsSync(join(APPS_DIR, 'npm.tar.gz'));
    const picked = ['busybox', ...(node ? ['node', 'npm'] : [])];
    const sha = async (options: Parameters<typeof rootfsEntries>[0]) =>
      createHash('sha256').update(buildImage({ entries: await rootfsEntries(options) }).image).digest('hex');
    const once = await sha({ appsDir: APPS_DIR, programs: picked });
    assert.equal(await sha({ appsDir: APPS_DIR, programs: picked }), once);
    // A directory of just those files (links to them), with the certificate authorities node brings along.
    const copy = join(tmp, 'copy');
    mkdirSync(copy);
    for (const f of ['busybox.wasm', ...(node ? ['node.jsexe', 'npm.tar.gz', 'ca-certificates.crt'] : [])]) {
      if (existsSync(join(APPS_DIR, f))) symlinkSync(join(APPS_DIR, f), join(copy, f));
    }
    assert.equal(await sha({ appsDir: copy }), once);
  });
});

describe("an embedder's own files: extra (docs/images.md)", () => {
  const tmp = mkdtempSync(join(tmpdir(), 'h5box-extra-'));
  after(() => rmSync(tmp, { recursive: true, force: true }));
  /** A host directory: path -> contents, or { link } for a symlink. */
  const tree = (name: string, files: Record<string, string | { link: string }>): string => {
    const d = join(tmp, name);
    mkdirSync(d, { recursive: true });
    for (const [p, body] of Object.entries(files)) {
      mkdirSync(dirname(join(d, p)), { recursive: true });
      if (typeof body === 'string') writeFileSync(join(d, p), body);
      else symlinkSync(body.link, join(d, p));
    }
    return d;
  };
  const modules = tree('modules', {
    'cjs-pkg/package.json': '{"name":"cjs-pkg","main":"index.js"}',
    'cjs-pkg/index.js': 'module.exports = 1;\n',
    'esm-pkg/package.json': '{"name":"esm-pkg","type":"module","exports":"./index.js"}',
    'esm-pkg/index.js': 'export default 2;\n',
    'esm-pkg/latest.js': { link: 'index.js' },
  });
  const fonts = tree('fonts', { 'truetype/own/a.ttf': 'font a', 'truetype/own/b.ttf': 'font b' });
  const MTIME = 1_700_000_000_000;
  const extra = [
    { from: modules, to: '/usr/lib/node_modules' },
    { from: fonts, to: '/usr/share/fonts' },
  ];

  it('a later file replaces what is at its path, directories merge, owned by root with the image time; each system file replaced is a warning', async () => {
    const over = tree('over', { 'cjs-pkg/index.js': 'module.exports = 3;\n', 'cjs-pkg/more.js': '' });
    // A host file that is not root's: one of another user where the test may make it so, else the test user's own.
    if (process.getuid?.() === 0) chownSync(join(over, 'cjs-pkg/index.js'), 1000, 1000);
    assert.notEqual(statSync(join(over, 'cjs-pkg/index.js')).uid, 0);
    const etc = tree('etc', { profile: 'replaced\n', 'motd/inside': 'a directory where a file was\n', 'h5box/own.md': 'mine\n' });
    const bin = tree('bin', { sh: 'not a shell\n' });
    const srv = tree('srv', { www: 'a file where a directory was\n' });
    const warnings: string[] = [];
    const entries = await rootfsEntries({
      extra: [
        { from: modules, to: '/usr/lib/node_modules' },
        { from: over, to: '/usr/lib/node_modules/' },
        { from: etc, to: '/etc' },
        { from: bin, to: '/bin' },
        { from: srv, to: '/srv' },
      ],
      onWarning: (w) => warnings.push(w),
    });
    assert.deepEqual(warnings, [
      `extra: ${etc}/motd replaces the system's file /etc/motd`,
      `extra: ${etc}/profile replaces the system's file /etc/profile`,
      `extra: ${bin}/sh replaces the system's symlink /bin/sh`,
      `extra: ${srv}/www replaces the system's directory /srv/www and everything in it`,
    ]);
    const { box, kernel } = bootH5Box({ log: () => {} });
    try {
      await box.mountImage(buildImage({ entries, mtime: MTIME }).image);
      const read = (p: string) => box.readFile(p, 'utf-8');
      const inode = (p: string) => kernel.vfs.resolveInode(kernel.hostCtx, kernel.vfs.root, p, false, null);
      assert.equal(await read('/usr/lib/node_modules/cjs-pkg/index.js'), 'module.exports = 3;\n');
      assert.equal(await read('/usr/lib/node_modules/cjs-pkg/package.json'), '{"name":"cjs-pkg","main":"index.js"}');
      assert.equal(await read('/usr/lib/node_modules/cjs-pkg/more.js'), '');
      assert.equal(await read('/usr/lib/node_modules/esm-pkg/latest.js'), 'export default 2;\n');
      assert.equal((inode('/usr/lib/node_modules/esm-pkg/latest.js') as MemSymlink).target, 'index.js');
      assert.equal(await read('/etc/profile'), 'replaced\n');
      assert.equal(await read('/etc/motd/inside'), 'a directory where a file was\n');
      assert.equal(await read('/etc/h5box/own.md'), 'mine\n');
      assert.match(await read('/etc/h5box/agent.md'), /\S/, 'the system files beside them are there');
      assert.equal(await read('/bin/sh'), 'not a shell\n');
      assert.equal(await read('/srv/www'), 'a file where a directory was\n');
      const own = inode('/usr/lib/node_modules/cjs-pkg/index.js');
      assert.deepEqual([own.uid, own.gid, own.mtime], [0, 0, MTIME]);
    } finally {
      box.shutdown();
    }
  });

  it('a directory the system has keeps its mode (as with cp -r); a new one takes the host directory\'s', async () => {
    // What mktemp -d makes: 0700, at the top and below.
    const closed = tree('closed', { 'etc/own.conf': 'mine\n', 'own/file': 'mine\n' });
    for (const d of [closed, join(closed, 'etc'), join(closed, 'own')]) chmodSync(d, 0o700);
    const modes = async (extra: { from: string; to: string }[]): Promise<(number | null)[]> => {
      const warnings: string[] = [];
      const entries = await rootfsEntries({ extra, onWarning: (w) => warnings.push(w) });
      assert.deepEqual(warnings, []);
      const { box, kernel } = bootH5Box({ log: () => {} });
      try {
        await box.mountImage(buildImage({ entries, mtime: MTIME }).image);
        if (extra.length) assert.equal(await box.readFile('/etc/own.conf', 'utf-8'), 'mine\n');
        return ['/', '/etc', '/own'].map((p) => {
          try {
            return kernel.vfs.resolveInode(kernel.hostCtx, kernel.vfs.root, p, false, null).mode & 0o7777;
          } catch {
            return null;
          }
        });
      } finally {
        box.shutdown();
      }
    };
    const [root, etc] = await modes([]);
    assert.deepEqual(await modes([{ from: closed, to: '/' }]), [root, etc, 0o700]);
    // Put together by hand, the later directory's mode is the one: the difference docs/images.md names.
    const byHand = buildImage({ entries: [...(await rootfsEntries()), ...entriesFromDirectory(closed, '/', { mtime: MTIME })], mtime: MTIME });
    const byOption = buildImage({ entries: await rootfsEntries({ extra: [{ from: closed, to: '/' }] }), mtime: MTIME });
    assert.notEqual(byHand.sha256, byOption.sha256);
  });

  it('a system directory an extra replaced by a file is the embedder\'s from then on: a later extra makes it a directory again', async () => {
    const first = tree('srv-file', { www: 'a file where a directory was\n' });
    const second = tree('srv-dir', { 'www/index.html': 'mine\n' });
    const warnings: string[] = [];
    const entries = await rootfsEntries({
      extra: [
        { from: first, to: '/srv' },
        { from: second, to: '/srv' },
      ],
      onWarning: (w) => warnings.push(w),
    });
    assert.deepEqual(warnings, [`extra: ${first}/www replaces the system's directory /srv/www and everything in it`]);
    const { box } = bootH5Box({ log: () => {} });
    try {
      await box.mountImage(buildImage({ entries, mtime: MTIME }).image);
      assert.equal(await box.readFile('/srv/www/index.html', 'utf-8'), 'mine\n');
      assert.deepEqual((await box.readDirectory('/srv/www')).map((e) => e.name), ['index.html']);
    } finally {
      box.shutdown();
    }
  });

  it('buildRootfs({ extra }) and rootfsEntries + entriesFromDirectory + writeImage give the same image, byte for byte', async () => {
    const saved = process.env.SOURCE_DATE_EPOCH;
    process.env.SOURCE_DATE_EPOCH = String(MTIME / 1000);
    try {
      const byOption = await buildRootfs(join(tmp, 'option.h5img'), { extra });
      assert.deepEqual(byOption.warnings, []);
      // As docs/images.md has it.
      const mtime = Number(process.env.SOURCE_DATE_EPOCH ?? 0) * 1000;
      const entries = [
        ...(await rootfsEntries()),
        ...entriesFromDirectory(modules, '/usr/lib/node_modules', { mtime }),
        ...entriesFromDirectory(fonts, '/usr/share/fonts', { mtime }),
      ];
      entries.push(...(await fontCacheEntries(entries)));
      const byHand = writeImage(join(tmp, 'hand.h5img'), { entries, mtime });
      assert.equal(byHand.sha256, byOption.sha256);
      assert.ok(readFileSync(join(tmp, 'option.h5img')).equals(readFileSync(join(tmp, 'hand.h5img'))));
      // With the host files' own times it would be another image.
      const hostTimes = buildImage({ entries: [...(await rootfsEntries()), ...extra.flatMap((e) => entriesFromDirectory(e.from, e.to))], mtime });
      assert.notEqual(hostTimes.sha256, byOption.sha256);
    } finally {
      if (saved === undefined) delete process.env.SOURCE_DATE_EPOCH;
      else process.env.SOURCE_DATE_EPOCH = saved;
    }
  });

  it('a host directory that is not one, or a path in the image that is not absolute: an error that names it', async () => {
    const out = join(tmp, 'never.h5img');
    const missing = join(tmp, 'missing');
    const file = join(modules, 'cjs-pkg/index.js');
    await assert.rejects(buildRootfs(out, { extra: [{ from: missing, to: '/x' }] }), { message: `extra: ${missing}: no such directory` });
    await assert.rejects(buildRootfs(out, { extra: [{ from: file, to: '/x' }] }), { message: `extra: ${file} is not a directory` });
    for (const to of ['usr/lib', '', '/usr/../etc']) {
      await assert.rejects(rootfsEntries({ extra: [{ from: modules, to }] }), { message: `extra: ${to} (for ${modules}) is not an absolute path in the image (without "..")` });
    }
    assert.equal(existsSync(out), false);
  });

  it('the command line: --extra <dir>:<path>, repeatable; warnings on stderr with exit status 0; mistakes exit with 2', async () => {
    const cli = join(import.meta.dirname, '../../tools/mkrootfs.mjs');
    const env = { ...process.env, SOURCE_DATE_EPOCH: String(MTIME / 1000) };
    const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env });
    const specs = extra.flatMap(({ from, to }) => ['--extra', `${from}:${to}`]);
    const same = run(join(tmp, 'cli.h5img'), ...specs);
    assert.equal(same.status, 0, same.stderr);
    assert.match(same.stdout, /^rootfs: \d+ entries, \d+ KiB -> \d+ KiB .*\nsha256 [0-9a-f]{64}\n$/);
    assert.equal(same.stderr, '');
    const byHand = buildImage({ entries: [...(await rootfsEntries()), ...extra.flatMap((e) => entriesFromDirectory(e.from, e.to, { mtime: MTIME }))], mtime: MTIME });
    assert.equal(same.stdout.split('\n')[1], `sha256 ${byHand.sha256}`);
    const bin = tree('cli-bin', { sh: 'not a shell\n' });
    const warned = run(join(tmp, 'warned.h5img'), ...specs, '--extra', `${bin}:/bin`);
    assert.equal(warned.status, 0, warned.stderr);
    assert.equal(warned.stderr, `mkrootfs: warning: extra: ${bin}/sh replaces the system's symlink /bin/sh\n`);
    const missing = join(tmp, 'missing');
    for (const [spec, message] of [
      [`${missing}:/x`, `extra: ${missing}: no such directory`],
      [`${join(bin, 'sh')}:/x`, `extra: ${join(bin, 'sh')} is not a directory`],
      [`${modules}:usr/lib`, `extra: usr/lib (for ${modules}) is not an absolute path in the image (without "..")`],
      // The path is to be said: left out, the directory would be spread over /.
      [modules, `extra: ${modules} names no path in the image (write <dir>:<path>)`],
    ]) {
      const r = run(join(tmp, 'wrong.h5img'), '--extra', spec);
      assert.equal(r.status, 2, spec);
      assert.ok(r.stderr.startsWith(`mkrootfs: ${message}\n\nusage: `), r.stderr);
    }
    assert.equal(existsSync(join(tmp, 'wrong.h5img')), false);
  });
});
