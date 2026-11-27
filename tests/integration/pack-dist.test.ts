// The release package of the built files (scripts/pack-dist.mjs): two builds of one tree give the same
// bytes; once unpacked, sha256sum -c passes; the manifest, the licences and the archive's headers are as
// docs/architecture.md (构建与发布件) says. It builds dist/ twice, in a copy of the tree (a commit of its own):
// a build rewrites dist/, demo/dist and demo/rootfs.h5img, which browser tests beside it may be serving.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { copyTree } from '../../scripts/tree.ts';

const EPOCH = 1_700_000_000;

describe('the dist package (scripts/pack-dist.mjs)', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'h5box-pack-'));
  after(() => rmSync(tmp, { recursive: true, force: true }));
  const repo = join(tmp, 'tree');
  copyTree(join(import.meta.dirname, '../..'), repo);
  // The copy is a checkout of one commit, whether the tree is one or not: the manifest names it.
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@h5box.test', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'the tree');

  it('two builds give the same package; its sums, manifest, licences and entries check out', () => {
    const pack = (out: string) => {
      const r = spawnSync(process.execPath, [join(repo, 'scripts/pack-dist.mjs'), '--out', out], {
        cwd: repo,
        encoding: 'utf8',
        env: { ...process.env, SOURCE_DATE_EPOCH: String(EPOCH) },
      });
      assert.equal(r.status, 0, r.stderr);
      return out;
    };
    const [a, b] = [pack(join(tmp, 'a')), pack(join(tmp, 'b'))];
    const { version } = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
    const top = `h5box-dist-${version}`;
    const gz = readFileSync(join(a, `${top}.tar.gz`));
    assert.ok(gz.equals(readFileSync(join(b, `${top}.tar.gz`))), 'the same bytes from both builds');
    assert.equal(readFileSync(join(a, 'SHA256SUMS'), 'utf8'), readFileSync(join(b, 'SHA256SUMS'), 'utf8'));
    // gzip: no time in its header, Unix as the system.
    assert.deepEqual([...gz.subarray(4, 8), gz[9]], [0, 0, 0, 0, 3]);

    execFileSync('tar', ['-xzf', join(a, `${top}.tar.gz`), '-C', a]);
    if (!spawnSync('sha256sum', ['--version']).error) execFileSync('sha256sum', ['--quiet', '-c', 'SHA256SUMS'], { cwd: a });
    const sums = readFileSync(join(a, 'SHA256SUMS'), 'utf8').trimEnd().split('\n');
    assert.match(sums[0], new RegExp(`^${createHash('sha256').update(gz).digest('hex')}  ${top}\\.tar\\.gz$`));

    // What it holds: every file of the build, the licences and the manifest.
    const dir = join(a, top);
    const under = (d: string, at = ''): string[] =>
      readdirSync(join(d, at), { withFileTypes: true })
        .flatMap((e) => (e.isDirectory() ? under(d, `${at}${e.name}/`) : [`${at}${e.name}`]))
        .sort();
    const built = under(join(repo, 'dist'));
    for (const f of ['h5box.js', 'agent.js', 'agent.desktop.js', 'lite.js', 'kernel.worker.js', 'process.worker.js', 'lite.worker.js', 'frame.js', 'portal.sw.js', 'portal.capture.js']) {
      assert.ok(built.includes(f) && built.includes(`${f}.map`), f);
    }
    assert.ok(built.includes('frame.html'));
    // The built-in application packages, as an image takes them, with the page API's script they load.
    for (const f of ['manifest.json', 'index.html', 'icon.svg', 'files.js', 'files.css', 'LICENSES.txt']) assert.ok(built.includes(`apps/org.h5box.files/${f}`), f);
    assert.ok(built.includes('portal.app.js'));
    // The agent's desktop tools are a file of their own, which agent.js loads from next to it when they are first used.
    const agent = readFileSync(join(repo, 'dist/agent.js'), 'utf8');
    assert.ok(agent.includes('import("./agent.desktop.js")') && !agent.includes('took over the desktop'), 'agent.js leaves the desktop tools to agent.desktop.js');
    assert.ok(readFileSync(join(repo, 'dist/agent.desktop.js'), 'utf8').includes('took over the desktop'));
    // The licence texts NOTICE points to go along whole, among them those of code that is in the built files.
    const texts = readdirSync(join(repo, 'LICENSES')).map((f) => `LICENSES/${f}`);
    for (const f of ['LICENSES/wayland-protocols.txt', 'LICENSES/xkeyboard-config-COPYING.txt']) assert.ok(texts.includes(f), f);
    const names = [...built, 'LICENSE', 'NOTICE', 'THIRD-PARTY-LICENSES.txt', 'MANIFEST.json', ...texts].sort();
    assert.deepEqual(readdirSync(dir).sort(), [...new Set(names.map((n) => n.split('/')[0]))].sort());
    assert.deepEqual(sums.slice(1).map((l) => l.slice(66)), names.map((n) => `${top}/${n}`));
    const manifest = JSON.parse(readFileSync(join(dir, 'MANIFEST.json'), 'utf8'));
    assert.equal(manifest.version, version);
    assert.equal(manifest.commit, git('rev-parse', 'HEAD'));
    assert.deepEqual(
      manifest.files.map((f: { path: string }) => f.path),
      names.filter((n) => n !== 'MANIFEST.json'),
    );
    for (const f of manifest.files) {
      const data = readFileSync(join(dir, f.path));
      assert.deepEqual([f.bytes, f.sha256], [data.length, createHash('sha256').update(data).digest('hex')], f.path);
      if (built.includes(f.path)) assert.ok(readFileSync(join(repo, 'dist', f.path)).equals(data), f.path);
    }
    const licences = readFileSync(join(dir, 'THIRD-PARTY-LICENSES.txt'), 'utf8');
    for (const [name, file] of [['just-bash', 'lite.worker.js'], ['re2js', 'lite.worker.js'], ['ieee754', 'lite.worker.js'], ['picomatch', 'agent.js, kernel.worker.js'], ['ignore', 'agent.js'], ['@zumer/snapdom', 'portal.capture.js'], ['react', 'apps/org.h5box.files/files.js'], ['@cubone/react-file-manager', 'apps/org.h5box.files/files.css, apps/org.h5box.files/files.js'], ['react-icons', 'apps/org.h5box.files/files.js'], ['i18next', 'apps/org.h5box.files/files.js']]) {
      assert.match(licences, new RegExp(`\\n${name} \\S+ \\([^)]+\\), in ${file}\\n`), name);
    }

    // The archive: one directory, entries in name order, owned by 0:0, all of $SOURCE_DATE_EPOCH.
    const archive = gunzipSync(gz);
    const field = (h: Buffer, at: number, len: number) => h.subarray(at, at + len).toString('latin1').replace(/\0.*$/s, '');
    const entries: string[] = [];
    for (let at = 0; archive[at] !== 0; ) {
      const h = archive.subarray(at, at + 512);
      const size = parseInt(field(h, 124, 12), 8);
      entries.push(field(h, 0, 100));
      assert.deepEqual([field(h, 108, 8), field(h, 116, 8), parseInt(field(h, 136, 12), 8), field(h, 265, 32)], ['0000000', '0000000', EPOCH, ''], String(entries.at(-1)));
      at += 512 + Math.ceil(size / 512) * 512;
    }
    assert.deepEqual(entries, [`${top}/`, ...names.map((n) => `${top}/${n}`)]);
    assert.ok(statSync(join(a, `${top}.tar.gz`)).size < 4 << 20);
  });
});
