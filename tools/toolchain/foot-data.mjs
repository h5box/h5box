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
//                                             foot reads no font directory and writes no cache to start (font-caches.mjs)
//
// Usage: node tools/toolchain/foot-data.mjs <out-dir of build-foot.sh> <apps-dir>
//   reads <out-dir>/fc-cache.wasm and terminfo/, <apps-dir>/wheels/matplotlib-*.whl; writes <apps-dir>/foot-data.tar.gz
//   (entries in name order, owned by 0:0, dated 0; the same inputs give the same bytes).

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { entryData, readZip } from '../wheels.mjs';
import { CACHE_DIR, fontCaches } from './font-caches.mjs';

/** DejaVu Sans Mono 2.35 in matplotlib's wheel (mpl-data/fonts/ttf), by sha256: those of dejavu-fonts-ttf-2.35.tar.bz2. */
const FONTS = {
  'DejaVuSansMono.ttf': '602ec86b8948cfcd956482fe64f94c36c867770149ef2f791d4613f443bcecb3',
  'DejaVuSansMono-Bold.ttf': 'baada9a5172fe20886251aff0433fc38461912d5daf07287e7bee56620a8da96',
  LICENSE_DEJAVU: 'd75938dec098f06f0ac3c00853065d94f020be1c3c62ef1dc2975ba15b4d9b0e',
};
const FONT_DIR = '/usr/share/fonts/dejavu';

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

async function main() {
  const [outDir, appsDir] = process.argv.slice(2);
  if (!outDir || !appsDir) {
    console.error('usage: node tools/toolchain/foot-data.mjs <out-dir of build-foot.sh> <apps-dir>');
    process.exit(2);
  }
  const here = path.dirname(new URL(import.meta.url).pathname);
  const faces = fonts(appsDir);
  const conf = fs.readFileSync(path.join(here, 'foot/fonts.conf'));
  const ttf = [...faces].filter(([n]) => n.endsWith('.ttf')).map(([n, data]) => [`${FONT_DIR}/${n}`, data]);
  const made = await fontCaches(new Uint8Array(fs.readFileSync(path.join(outDir, 'fc-cache.wasm'))), [['/etc/fonts/fonts.conf', conf], ...ttf], [path.dirname(FONT_DIR), FONT_DIR]);
  const caches = [...made.values()];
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
