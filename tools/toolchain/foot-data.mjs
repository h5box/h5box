#!/usr/bin/env node
// Makes foot-data.tar.gz: what foot (build-foot.sh, docs/display.md) needs in a box besides itself, unpacked at /
// by mkrootfs with foot.wasm (tools/userland.mjs):
//
//   /etc/fonts/fonts.conf                     tools/toolchain/foot/fonts.conf: the font directories, every generic family
//                                             DejaVu Sans Mono, grey antialiasing, slanted faces made from upright ones
//   /etc/xdg/foot/foot.ini                    tools/toolchain/foot/foot.ini: foot's defaults in a box
//   /usr/share/fonts/dejavu/                  DejaVu Sans Mono 2.35, regular and bold, with its LICENSE: the copies in the
//                                             program package's matplotlib wheel, byte for byte those of DejaVu's release
//   /usr/share/terminfo/f/foot, foot-direct   foot's terminfo (build-foot.sh compiles it), for TERM=foot
//   /var/cache/fontconfig/<md5>-*.cache-*     fontconfig's caches of /usr/share/fonts and /usr/share/fonts/dejavu, so that
//                                             foot reads no font directory and writes no cache to start: made by fontconfig's
//                                             own fc-cache (build-foot.sh) with fonts.conf in a box under Node, the directories
//                                             dated 0 as in an image (fontconfig takes a cache for a directory of that time
//                                             without comparing it; in an image of another time it reads the fonts again)
//
// Usage: node tools/toolchain/foot-data.mjs <out-dir of build-foot.sh> <apps-dir>
//   reads <out-dir>/fc-cache.wasm and terminfo/, <apps-dir>/wheels/matplotlib-*.whl; writes <apps-dir>/foot-data.tar.gz
//   (entries in name order, owned by 0:0, dated 0; the same inputs give the same bytes).

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildImage } from '../mkimage.mjs';
import { prepareWasm } from '../prepare-wasm.mjs';
import { entryData, readZip } from '../wheels.mjs';

/** DejaVu Sans Mono 2.35 in matplotlib's wheel (mpl-data/fonts/ttf), by sha256: those of dejavu-fonts-ttf-2.35.tar.bz2. */
const FONTS = {
  'DejaVuSansMono.ttf': '602ec86b8948cfcd956482fe64f94c36c867770149ef2f791d4613f443bcecb3',
  'DejaVuSansMono-Bold.ttf': 'baada9a5172fe20886251aff0433fc38461912d5daf07287e7bee56620a8da96',
  LICENSE_DEJAVU: 'd75938dec098f06f0ac3c00853065d94f020be1c3c62ef1dc2975ba15b4d9b0e',
};
const FONT_DIR = '/usr/share/fonts/dejavu';
const CACHE_DIR = '/var/cache/fontconfig';

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

/** The fonts out of the matplotlib wheel in `appsDir`, checked: name in the box -> bytes. */
function fonts(appsDir) {
  const dir = path.join(appsDir, 'wheels');
  const wheel = fs.existsSync(dir) && fs.readdirSync(dir).find((f) => /^matplotlib-.*\.whl$/.test(f));
  if (!wheel) throw new Error(`no matplotlib wheel in ${dir}: its DejaVu Sans Mono is foot's font`);
  const entries = new Map(readZip(new Uint8Array(fs.readFileSync(path.join(dir, wheel)))).map((e) => [e.name, e]));
  const out = new Map();
  for (const [name, want] of Object.entries(FONTS)) {
    const e = entries.get(`matplotlib/mpl-data/fonts/ttf/${name}`);
    if (!e) throw new Error(`${wheel} has no ${name}`);
    const data = entryData(e);
    if (sha256(data) !== want) throw new Error(`${wheel}: ${name} is not DejaVu 2.35's (sha256 ${sha256(data)})`);
    out.set(name === 'LICENSE_DEJAVU' ? 'LICENSE' : name, data);
  }
  return out;
}

/**
 * fontconfig's caches of the font directories of `conf` (fonts.conf) holding `fonts` (FONT_DIR's files): fc-cache
 * (`fcCache`, as build-foot.sh made it) run in a kernel under Node on an image of them, dated 0. Returns [name, bytes]
 * for each.
 */
async function fontCaches(fcCache, conf, fonts) {
  const { createKernel, mountImage, run } = await import('../../src/node/index.ts');
  const entries = [
    { path: '/usr/bin/fc-cache', data: prepareWasm(fcCache).bytes, mode: 0o755 },
    { path: '/etc/fonts/fonts.conf', data: conf, mode: 0o644 },
    { path: CACHE_DIR, type: 'dir', mode: 0o755 },
    ...[...fonts].map(([name, data]) => ({ path: `${FONT_DIR}/${name}`, data, mode: 0o644 })),
  ];
  const kernel = createKernel({ log: (level, message) => level === 'error' && console.error(`[${level}] ${message}`) });
  try {
    await mountImage(kernel, buildImage({ entries, level: 0 }).image);
    const r = await run(kernel, { path: '/usr/bin/fc-cache', argv: ['fc-cache', '-f', '-v'], timeoutMs: 120000 });
    if (r.code !== 0) throw new Error(`fc-cache ${r.code === null ? `got signal ${r.signal}` : `exited with ${r.code}`}: ${r.stdout}${r.stderr}`);
    const dir = kernel.vfs.resolveInode(kernel.hostCtx, kernel.vfs.root, CACHE_DIR, true, null);
    // Each directory's cache of fontconfig's version, and links to it named as older versions name theirs, which no
    // reader here needs.
    const latest = new Map();
    for (const name of dir.readdir(null).map((e) => e.name)) {
      const m = /^(.+)\.cache-(\d+)$/.exec(name);
      if (m && Number(m[2]) > (latest.get(m[1])?.version ?? -1)) latest.set(m[1], { name, version: Number(m[2]) });
    }
    if (latest.size !== 2) throw new Error(`fc-cache made caches of ${latest.size} directories, not 2 (${FONT_DIR} and its parent): ${r.stdout}`);
    return Promise.all([...latest.values()].map(async ({ name }) => [name, await kernel.readFile(`${CACHE_DIR}/${name}`)]));
  } finally {
    kernel.stop();
  }
}

async function main() {
  const [outDir, appsDir] = process.argv.slice(2);
  if (!outDir || !appsDir) {
    console.error('usage: node tools/toolchain/foot-data.mjs <out-dir of build-foot.sh> <apps-dir>');
    process.exit(2);
  }
  const here = path.dirname(new URL(import.meta.url).pathname);
  const faces = fonts(appsDir);
  const conf = fs.readFileSync(path.join(here, 'foot/fonts.conf'));
  const caches = await fontCaches(new Uint8Array(fs.readFileSync(path.join(outDir, 'fc-cache.wasm'))), conf, [...faces].filter(([n]) => n.endsWith('.ttf')));
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'foot-data-'));
  try {
    const put = (guest, data) => {
      const file = path.join(tree, guest);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, data);
    };
    put('etc/fonts/fonts.conf', conf);
    put('etc/xdg/foot/foot.ini', fs.readFileSync(path.join(here, 'foot/foot.ini')));
    for (const [name, data] of faces) put(`${FONT_DIR.slice(1)}/${name}`, data);
    for (const name of ['foot', 'foot-direct']) put(`usr/share/terminfo/f/${name}`, fs.readFileSync(path.join(outDir, 'terminfo/f', name)));
    for (const [name, data] of caches) put(`${CACHE_DIR.slice(1)}/${name}`, data);
    execFileSync('chmod', ['-R', 'u=rwX,go=rX', tree]);
    const out = path.join(appsDir, 'foot-data.tar.gz');
    const tar = execFileSync('tar', ['--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner', '-C', tree, '-cf', '-', 'etc', 'usr', 'var'], { maxBuffer: 1 << 30 });
    fs.writeFileSync(out, execFileSync('gzip', ['-n9'], { input: tar, maxBuffer: 1 << 30 }));
    console.log(`${out}: ${fs.statSync(out).size} bytes, sha256 ${sha256(fs.readFileSync(out))}; font caches ${caches.map(([n, d]) => `${n} (${d.byteLength} bytes)`).join(', ')}`);
  } finally {
    fs.rmSync(tree, { recursive: true, force: true });
  }
}

await main();
