#!/usr/bin/env node
// Fetches the third-party AArch64 programs the tests run into demo/apps/arm64/, which is not committed:
// tests/integration/arm64.test.ts runs the cases of each one that is there and skips the others. Every package is
// checked against its digest below; a package the mirror no longer has (a newer revision replaced it) needs the
// version and the digest here brought up to date.
//
//   busybox   a static BusyBox: Alpine Linux's busybox-static (GPL-2.0)
//   alpine/   dynamically linked musl programs as Alpine Linux's packages lay them out: busybox, openssl with
//             libcrypto, libssl and the legacy provider (Apache-2.0), musl's ld.so and C library (MIT); python3
//             (PSF-2.0) with its library compiled and the libraries it loads (expat, bzip2, libffi, gdbm, xz,
//             mpdecimal, ncurses, readline, sqlite, zlib, libgcc, libstdc++), lua5.4 (MIT), sqlite (public
//             domain), bash (GPL-3.0)
//   debian/   glibc programs as Debian 12's packages lay them out: coreutils (GPL-3.0), glibc's ld.so and libraries
//             (LGPL-2.1), libselinux (public domain), libpcre2 (BSD-3-Clause)
//   go-test   tests/programs/arm64/go built for linux/arm64 (static, the Go runtime: BSD-3-Clause), if `go` is there
//
//   node tests/programs/arm64/fetch.mjs
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ALPINE = 'https://dl-cdn.alpinelinux.org/alpine/v3.22/main/aarch64/';
const DEBIAN = 'https://deb.debian.org/debian/pool/main/';
const BUSYBOX_STATIC = ['busybox-static-1.37.0-r21.apk', '0abd6363fa000084690b08e3df5500c3ea890a641d6807666c06ad2b0fa60541'];
const BUSYBOX_STATIC_BIN = '5b64e6ff24110ba9018b0f175668de57ad706b1cf0f1ef47fb31d6688f9a9391';
const ALPINE_PACKAGES = [
  ['busybox-1.37.0-r21.apk', '895c2730bdc4197fb3d1da33b8727bb03e9a9df898f73af72e249595930b6cd3'],
  ['musl-1.2.5-r13.apk', 'd616c430bcbe0bf452b7f6ea2669f2cad14e85644a7599f4f495115d021742ef'],
  ['openssl-3.5.10-r0.apk', '6b30a1cb80485481837e68044c5af0ff62d20377aaabd10dec96b4a6fe58359a'],
  ['libcrypto3-3.5.10-r0.apk', 'a22ab2d4e0413ea6ac2d2050b84c7ac609b581d1ecdb3abbc86a350c5fc37c64'],
  ['libssl3-3.5.10-r0.apk', '2a45d4a4023329815c6fc1c4a18ad59584f00b9cd82a8d64b90519b1034ab399'],
  // Interpreters, which the translator runs as the code of a real program comes: python3, lua, sqlite and bash.
  ['python3-3.12.16-r0.apk', 'd21dd05b578d14c84a735d66d8623e9454bdc18a1b3841815b37948ce3e2aa92'],
  ['python3-pycache-pyc0-3.12.16-r0.apk', '024147092032dcbbbefd75d22d11a2b8b230627ee34952185fcd113b4a20d42a'],
  ['lua5.4-5.4.7-r0.apk', 'b83b59897529cb95f14219bb822ceb299b4cdde81652d590b0ffb84cb9658de4'],
  ['lua5.4-libs-5.4.7-r0.apk', '5e1b30140996de0b281b557385da7e87c099a554fc7f78c65023b708c3677b58'],
  ['sqlite-3.49.2-r1.apk', '23cc7ebfee1170d2e6be5740ef5eae1c522691e164e399629f9147705370e8c9'],
  ['sqlite-libs-3.49.2-r1.apk', '204910bcbb13df4d517cb01acb178ebe14f12ff0e55a04b38d1565941780ee29'],
  ['bash-5.2.37-r0.apk', '411e1fec2dccd603bc9f23586f7b8df2211613ece49b20c71c17412ab2667c44'],
  ['libexpat-2.11.0-r0.apk', 'fd28ec2d3e5d8c6e424d957f4cdbf69c02725c3ac56b19bf7267c02facaaa7ec'],
  ['libbz2-1.0.8-r6.apk', '1d588037cc45108acafdbb1507e9f683019a8816fb74d9aba9b0a2dc099463c4'],
  ['libffi-3.8.2-r0.apk', 'e29da42c85b8c3cbc4dfd08c9926b23c2e7ee98a84be6724b50b22208da3109a'],
  ['gdbm-1.24-r0.apk', 'dd9525bc443d995b86bc0671f6ac4384cff9e3e3d28822ac6279d08796ed7acc'],
  ['xz-libs-5.8.5-r0.apk', '7ada1c654d85dda5a9569defad0d243cf560a127e0211fd6e50a3c95f40e76d6'],
  ['mpdecimal-4.0.1-r0.apk', 'c299cd2c5d39c452054257965fb13e307562038f948b761030abbc55d1346223'],
  ['libncursesw-6.5_p20250503-r0.apk', '419b375e8a4345e7172b1f0f3a3c57db61374f5408cdb875d9e860bd4c243aca'],
  ['libpanelw-6.5_p20250503-r0.apk', 'e09049ba44385a53ad9c39386a1868ef677c025859ea38fe286072263799537c'],
  ['ncurses-terminfo-base-6.5_p20250503-r0.apk', '3d37403e0b5ab9eb0c1ce269444e4a385faec9fe6af452c1c6956806b13d2bd6'],
  ['readline-8.2.13-r1.apk', '334af29dbf6b5a71a87af4d6a58e2967a8f711a51d00093de0e1498daf83ceb2'],
  ['zlib-1.4-r0.apk', '279972bab4f817182d9617984880bc29471f1d3016f92265be10d71e6f95ca74'],
  ['libgcc-14.2.0-r6.apk', 'ba1835eec3ad8a120efd3d5020e561d53553a0513763a08f509e3ce6d4baa9ca'],
  ['libstdc++-14.2.0-r6.apk', '0d2f054057a4f932e985a129eccb79908b40964185139a0a609aed3032aba064'],
];
const DEBIAN_PACKAGES = [
  ['c/coreutils/coreutils_9.1-1_arm64.deb', 'ec8f090a14c684879dce251254d8d9ed0876d4480f750d5807ef04e5435e1c4d'],
  ['g/glibc/libc6_2.36-9+deb12u14_arm64.deb', '01f4330719fd4f65580e16ea5a0527f372fca750e8f588d26deaf09f2d3b1cf4'],
  ['libs/libselinux/libselinux1_3.4-1+b6_arm64.deb', '29201edf23ebae40844d6c289afdb9bba52f927d55096ed1b1cd37e040135edc'],
  ['p/pcre2/libpcre2-8-0_10.42-1_arm64.deb', 'b2448d0a8a3db7fbeac231e7ef93811346c1fb5f96ccf6f631701d8a4eb39206'],
];

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '..', '..', '..', 'demo', 'apps', 'arm64');
const work = mkdtempSync(join(tmpdir(), 'h5box-arm64-'));

/** The file at `url`, saved in the work directory if its digest is `digest`. */
async function fetchChecked(url, digest) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (sha256(bytes) !== digest) throw new Error(`${url}: not the package this script was written for (sha256 differs)`);
  const file = join(work, url.slice(url.lastIndexOf('/') + 1));
  writeFileSync(file, bytes);
  return file;
}

/** Extracts a tar archive (compressed as tar sees for itself) into `dir`, documentation left out. */
function untar(archive, dir, exclude) {
  mkdirSync(dir, { recursive: true });
  execFileSync('tar', ['-xf', archive, '-C', dir, `--exclude=${exclude}`], { stdio: ['ignore', 'ignore', 'ignore'] });
}

/** The data archive of a Debian package (an ar archive: debian-binary, control.tar.*, data.tar.*), saved beside it. */
function debData(deb) {
  const b = readFileSync(deb);
  if (b.subarray(0, 8).toString('latin1') !== '!<arch>\n') throw new Error(`${deb}: not an ar archive`);
  for (let at = 8; at + 60 <= b.length; ) {
    const name = b.subarray(at, at + 16).toString('latin1').trim().replace(/\/$/, '');
    const size = Number(b.subarray(at + 48, at + 58).toString('latin1').trim());
    if (name.startsWith('data.tar')) {
      const file = `${deb}.${name}`;
      writeFileSync(file, b.subarray(at + 60, at + 60 + size));
      return file;
    }
    at += 60 + size + (size & 1);
  }
  throw new Error(`${deb}: no data.tar in it`);
}

try {
  mkdirSync(out, { recursive: true });

  const staticApk = await fetchChecked(ALPINE + BUSYBOX_STATIC[0], BUSYBOX_STATIC[1]);
  untar(staticApk, join(work, 'static'), 'usr/share');
  const bin = readFileSync(join(work, 'static', 'bin', 'busybox.static'));
  if (sha256(bin) !== BUSYBOX_STATIC_BIN) throw new Error('the binary in the package is not the expected one (sha256 differs)');
  writeFileSync(join(out, 'busybox'), bin);
  chmodSync(join(out, 'busybox'), 0o755);
  console.log(`${join(out, 'busybox')}: ${bin.length} bytes`);

  rmSync(join(out, 'alpine'), { recursive: true, force: true });
  for (const [name, digest] of ALPINE_PACKAGES) untar(await fetchChecked(ALPINE + name, digest), join(out, 'alpine'), 'usr/share');
  // The packages' own records (.PKGINFO, .SIGN.*, scripts) are at the top of each.
  for (const name of readdirSync(join(out, 'alpine'))) if (name.startsWith('.')) rmSync(join(out, 'alpine', name), { force: true });
  console.log(`${join(out, 'alpine')}: ${ALPINE_PACKAGES.map(([name]) => name).join(', ')}`);

  rmSync(join(out, 'debian'), { recursive: true, force: true });
  for (const [path, digest] of DEBIAN_PACKAGES) untar(debData(await fetchChecked(DEBIAN + path, digest)), join(out, 'debian'), './usr/share');
  console.log(`${join(out, 'debian')}: ${DEBIAN_PACKAGES.map(([path]) => path.slice(path.lastIndexOf('/') + 1)).join(', ')}`);

  try {
    const env = { ...process.env, GOOS: 'linux', GOARCH: 'arm64', CGO_ENABLED: '0', GOFLAGS: '-mod=mod' };
    execFileSync('go', ['build', '-trimpath', '-ldflags=-s -w', '-o', join(out, 'go-test'), '.'], { cwd: join(here, 'go'), env, stdio: ['ignore', 'inherit', 'inherit'] });
    console.log(`${join(out, 'go-test')}: ${readFileSync(join(out, 'go-test')).length} bytes`);
  } catch (err) {
    console.log(`go-test: not built (${err.code === 'ENOENT' ? 'no go on PATH' : err.message})`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
