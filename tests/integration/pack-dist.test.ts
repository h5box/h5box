// The release package of the built files (scripts/pack-dist.mjs): two builds of one tree give the same
// bytes; once unpacked, sha256sum -c passes; the manifest, the licences and the archive's headers are as
// docs/architecture.md (构建与发布件) says. It builds dist/ twice, in a copy of the tree (a commit of its own):
// a build rewrites dist/, demo/dist and demo/rootfs.h5img, which browser tests beside it may be serving.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { copyTree } from '../../scripts/tree.ts';

const EPOCH = 1_700_000_000;
const DIST_MAIN_BUDGET = 2 * 2 ** 20;
const DIST_MAPS_BUDGET = 2 * 2 ** 20;
const T0_GZ_BUDGET = 300 * 1024;
const KERNEL_GZ_BUDGET = 210 * 1024;
const DESKTOP_FIRST_SCREEN_GZ_BUDGET = 400 * 1024;
const T0_FILES = ['h5box.js', 'kernel.worker.js', 'process.worker.js'] as const;
const DESKTOP_FIRST_SCREEN_FILES = [...T0_FILES, 'display.js', 'screen.js', 'display.worker.js', 'shell.js', 'desktop.js'] as const;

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
    const mapsGz = readFileSync(join(a, `${top}-maps.tar.gz`));
    assert.ok(gz.equals(readFileSync(join(b, `${top}.tar.gz`))), 'the same main bytes from both builds');
    assert.ok(mapsGz.equals(readFileSync(join(b, `${top}-maps.tar.gz`))), 'the same maps bytes from both builds');
    assert.equal(readFileSync(join(a, 'SHA256SUMS'), 'utf8'), readFileSync(join(b, 'SHA256SUMS'), 'utf8'));
    assert.equal(readFileSync(join(a, 'SHA256SUMS.maps'), 'utf8'), readFileSync(join(b, 'SHA256SUMS.maps'), 'utf8'));
    // gzip: no time in its header, Unix as the system.
    assert.deepEqual([...gz.subarray(4, 8), gz[9]], [0, 0, 0, 0, 3]);
    assert.deepEqual([...mapsGz.subarray(4, 8), mapsGz[9]], [0, 0, 0, 0, 3]);

    // Unpack ONLY the main runtime archive first: sha256sum -c SHA256SUMS passes without -maps.tar.gz.
    execFileSync('tar', ['-xzf', join(a, `${top}.tar.gz`), '-C', a]);
    const hasSha256sum = !spawnSync('sha256sum', ['--version']).error;
    if (hasSha256sum) execFileSync('sha256sum', ['--quiet', '-c', 'SHA256SUMS'], { cwd: a });
    const sums = readFileSync(join(a, 'SHA256SUMS'), 'utf8').trimEnd().split('\n');
    assert.match(sums[0], new RegExp(`^${createHash('sha256').update(gz).digest('hex')}  ${top}\\.tar\\.gz$`));

    // What the main archive holds: runtime files (no .map), the licences and MANIFEST.json.
    const dir = join(a, top);
    const under = (d: string, at = ''): string[] =>
      readdirSync(join(d, at), { withFileTypes: true })
        .flatMap((e) => (e.isDirectory() ? under(d, `${at}${e.name}/`) : [`${at}${e.name}`]))
        .sort();
    const built = under(join(repo, 'dist'));
    const runtimeBuilt = built.filter((f) => !f.endsWith('.map'));
    const mapBuilt = built.filter((f) => f.endsWith('.map'));
    assert.ok(mapBuilt.length > 0, 'dist/ built source maps');
    for (const f of ['h5box.js', 'agent.js', 'agent.desktop.js', 'lite.js', 'kernel.worker.js', 'process.worker.js', 'lite.worker.js', 'frame.js', 'portal.sw.js', 'portal.capture.js']) {
      assert.ok(runtimeBuilt.includes(f) && mapBuilt.includes(`${f}.map`), f);
    }
    assert.ok(runtimeBuilt.includes('frame.html'));
    // Every .js in the main runtime archive retains //# sourceMappingURL so overlay-unpacking -maps works zero-config.
    for (const f of runtimeBuilt.filter((n) => n.endsWith('.js'))) {
      const code = readFileSync(join(dir, f), 'utf8');
      assert.ok(code.includes(`//# sourceMappingURL=${f}.map`), `${f} retains sourceMappingURL`);
    }
    // The agent's desktop tools are a file of their own, which agent.js loads from next to it when they are first used.
    const agent = readFileSync(join(repo, 'dist/agent.js'), 'utf8');
    assert.ok(agent.includes('import("./agent.desktop.js")') && !agent.includes('took over the desktop'), 'agent.js leaves the desktop tools to agent.desktop.js');
    assert.ok(readFileSync(join(repo, 'dist/agent.desktop.js'), 'utf8').includes('took over the desktop'));
    // The licence texts NOTICE points to go along whole, among them those of code that is in the built files.
    const texts = readdirSync(join(repo, 'LICENSES')).map((f) => `LICENSES/${f}`);
    for (const f of ['LICENSES/wayland-protocols.txt', 'LICENSES/xkeyboard-config-COPYING.txt']) assert.ok(texts.includes(f), f);
    const names = [...runtimeBuilt, 'LICENSE', 'NOTICE', 'THIRD-PARTY-LICENSES.txt', 'MANIFEST.json', ...texts].sort();
    assert.ok(!names.some((n) => n.endsWith('.map')), 'main archive has no .map files');
    assert.deepEqual(under(dir), names);
    assert.deepEqual(sums.slice(1).map((l) => l.slice(66)), names.map((n) => `${top}/${n}`));
    const manifest = JSON.parse(readFileSync(join(dir, 'MANIFEST.json'), 'utf8'));
    assert.equal(manifest.name, 'h5box-dist');
    assert.equal(manifest.version, version);
    assert.equal(manifest.commit, git('rev-parse', 'HEAD'));
    assert.deepEqual(
      manifest.files.map((f: { path: string }) => f.path),
      names.filter((n) => n !== 'MANIFEST.json'),
    );
    for (const f of manifest.files) {
      const data = readFileSync(join(dir, f.path));
      assert.deepEqual([f.bytes, f.sha256], [data.length, createHash('sha256').update(data).digest('hex')], f.path);
      if (runtimeBuilt.includes(f.path)) assert.ok(readFileSync(join(repo, 'dist', f.path)).equals(data), f.path);
    }
    // Licence scan still ran against all dist/*.map; kernel.worker.js no longer bundles picomatch.
    const licences = readFileSync(join(dir, 'THIRD-PARTY-LICENSES.txt'), 'utf8');
    for (const [name, file] of [['just-bash', 'lite.worker.js'], ['re2js', 'lite.worker.js'], ['ieee754', 'lite.worker.js'], ['picomatch', 'agent.js'], ['ignore', 'agent.js'], ['@zumer/snapdom', 'portal.capture.js']]) {
      assert.match(licences, new RegExp(`\\n${name} \\S+ \\([^)]+\\), in ${file}\\n`), name);
    }

    // Companion maps archive: unpack standalone in b, check SHA256SUMS.maps, LICENSE/NOTICE, and MANIFEST.maps.json.
    execFileSync('tar', ['-xzf', join(b, `${top}-maps.tar.gz`), '-C', b]);
    if (hasSha256sum) execFileSync('sha256sum', ['--quiet', '-c', 'SHA256SUMS.maps'], { cwd: b });
    const mapSums = readFileSync(join(b, 'SHA256SUMS.maps'), 'utf8').trimEnd().split('\n');
    assert.match(mapSums[0], new RegExp(`^${createHash('sha256').update(mapsGz).digest('hex')}  ${top}-maps\\.tar\\.gz$`));
    const mapNames = [...mapBuilt, 'LICENSE', 'NOTICE', 'MANIFEST.maps.json'].sort();
    const mapDir = join(b, top);
    assert.deepEqual(under(mapDir), mapNames);
    assert.deepEqual(mapSums.slice(1).map((l) => l.slice(66)), mapNames.map((n) => `${top}/${n}`));
    const mapManifest = JSON.parse(readFileSync(join(mapDir, 'MANIFEST.maps.json'), 'utf8'));
    assert.equal(mapManifest.name, 'h5box-dist-maps');
    assert.equal(mapManifest.version, version);
    assert.equal(mapManifest.commit, git('rev-parse', 'HEAD'));
    assert.deepEqual(
      mapManifest.files.map((f: { path: string }) => f.path),
      [...mapBuilt, 'LICENSE', 'NOTICE'].sort(),
    );
    for (const f of mapManifest.files) {
      const data = readFileSync(join(mapDir, f.path));
      assert.deepEqual([f.bytes, f.sha256], [data.length, createHash('sha256').update(data).digest('hex')], f.path);
      const srcPath = f.path === 'LICENSE' || f.path === 'NOTICE' ? join(repo, f.path) : join(repo, 'dist', f.path);
      assert.ok(readFileSync(srcPath).equals(data), f.path);
    }

    // Overlay-unpack in both directions (main then maps in a; maps then main in b): byte-identical LICENSE/NOTICE, both sums pass.
    execFileSync('tar', ['-xzf', join(a, `${top}-maps.tar.gz`), '-C', a]);
    execFileSync('tar', ['-xzf', join(b, `${top}.tar.gz`), '-C', b]);
    if (hasSha256sum) {
      execFileSync('sha256sum', ['--quiet', '-c', 'SHA256SUMS'], { cwd: a });
      execFileSync('sha256sum', ['--quiet', '-c', 'SHA256SUMS.maps'], { cwd: a });
      execFileSync('sha256sum', ['--quiet', '-c', 'SHA256SUMS'], { cwd: b });
      execFileSync('sha256sum', ['--quiet', '-c', 'SHA256SUMS.maps'], { cwd: b });
      // Release-page SHA256SUMS appends h5box-apps-* lines: dist-only check passes with --ignore-missing and fails without it.
      const relSums = `${readFileSync(join(a, 'SHA256SUMS'), 'utf8')}${'0'.repeat(64)}  h5box-apps-${version}.tar.gz\n${'0'.repeat(64)}  h5box-apps-${version}-source.tar\n`;
      writeFileSync(join(a, 'SHA256SUMS.release'), relSums);
      execFileSync('sha256sum', ['--quiet', '-c', '--ignore-missing', 'SHA256SUMS.release'], { cwd: a });
      const strict = spawnSync('sha256sum', ['--quiet', '-c', 'SHA256SUMS.release'], { cwd: a, encoding: 'utf8' });
      assert.notEqual(strict.status, 0, 'concatenated release SHA256SUMS requires --ignore-missing when apps archives are absent');
    }
    assert.deepEqual(under(dir), [...new Set([...names, ...mapNames])].sort());
    assert.deepEqual(under(mapDir), [...new Set([...names, ...mapNames])].sort());

    // Both archives: one directory, entries in name order, owned by 0:0, all of $SOURCE_DATE_EPOCH.
    const checkTar = (archiveGz: Buffer, expected: string[]) => {
      const archive = gunzipSync(archiveGz);
      const field = (h: Buffer, at: number, len: number) => h.subarray(at, at + len).toString('latin1').replace(/\0.*$/s, '');
      const entries: string[] = [];
      for (let at = 0; archive[at] !== 0; ) {
        const h = archive.subarray(at, at + 512);
        const size = parseInt(field(h, 124, 12), 8);
        entries.push(field(h, 0, 100));
        assert.deepEqual([field(h, 108, 8), field(h, 116, 8), parseInt(field(h, 136, 12), 8), field(h, 265, 32)], ['0000000', '0000000', EPOCH, ''], String(entries.at(-1)));
        at += 512 + Math.ceil(size / 512) * 512;
      }
      assert.deepEqual(entries, [`${top}/`, ...expected.map((n) => `${top}/${n}`)]);
    };
    checkTar(gz, names);
    checkTar(mapsGz, mapNames);

    // Tiered size budgets:
    // 1. First-screen gz9 budgets (T0 headless core <= 300 KiB, kernel.worker.js <= 210 KiB, full desktop <= 400 KiB).
    const gz9 = (f: string) => gzipSync(readFileSync(join(dir, f)), { level: 9 }).byteLength;
    const kernelGz = gz9('kernel.worker.js');
    assert.ok(kernelGz <= KERNEL_GZ_BUDGET, `kernel.worker.js: ${kernelGz} B gz9 > ${KERNEL_GZ_BUDGET} B`);
    const t0Gz = T0_FILES.reduce((sum, f) => sum + gz9(f), 0);
    assert.ok(t0Gz <= T0_GZ_BUDGET, `T0 first-screen: ${t0Gz} B gz9 > ${T0_GZ_BUDGET} B`);
    const desktopGz = DESKTOP_FIRST_SCREEN_FILES.reduce((sum, f) => sum + gz9(f), 0);
    assert.ok(desktopGz <= DESKTOP_FIRST_SCREEN_GZ_BUDGET, `desktop first-screen: ${desktopGz} B gz9 > ${DESKTOP_FIRST_SCREEN_GZ_BUDGET} B`);
    // 2. Runtime dist archive <= 2.0 MiB (without .map) and companion maps archive <= 2.0 MiB.
    const mainSize = statSync(join(a, `${top}.tar.gz`)).size;
    const mapsSize = statSync(join(a, `${top}-maps.tar.gz`)).size;
    assert.ok(mainSize <= DIST_MAIN_BUDGET, `main dist archive: ${mainSize} B > ${DIST_MAIN_BUDGET} B`);
    assert.ok(mapsSize <= DIST_MAPS_BUDGET, `companion maps archive: ${mapsSize} B > ${DIST_MAPS_BUDGET} B`);

    // 3. Source-map gate: every dist/*.js must have a matching .js.map so licence scanning cannot silently skip a bundle.
    const hiddenMap = join(repo, 'dist/audio.js.map');
    const savedMap = join(tmp, 'audio.js.map.bak');
    renameSync(hiddenMap, savedMap);
    try {
      const missing = spawnSync(process.execPath, [join(repo, 'scripts/pack-dist.mjs'), '--no-build', '--out', join(tmp, 'missing')], {
        cwd: repo,
        encoding: 'utf8',
      });
      assert.notEqual(missing.status, 0, 'pack-dist must fail when any dist/*.js lacks its .js.map');
      assert.match(missing.stderr, /missing source maps.*audio\.js/);
    } finally {
      renameSync(savedMap, hiddenMap);
    }
  });
});
