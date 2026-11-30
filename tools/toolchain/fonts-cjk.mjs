#!/usr/bin/env node
// Makes the CJK font layer (docs/images.md 字体, docs/display.md 输入法): Noto Sans SC for the box's programs, which
// the default image does not have. One package of files, at / in a box:
//
//   /usr/share/fonts/noto-sans-sc/NotoSansSC-Regular.otf   Noto Sans SC 2.004 (Sans2.004 of noto-cjk), regular: the
//                                                          Chinese characters of GB 18030 and kana (no Hangul)
//   /usr/share/fonts/noto-sans-sc/LICENSE                  its licence, the SIL Open Font License 1.1
//   /etc/fonts/conf.d/65-noto-sans-sc.conf                 fonts/65-noto-sans-sc.conf: its directory, and monospace,
//                                                          sans-serif and serif falling back to it (foot's fonts.conf
//                                                          reads conf.d)
//   /var/cache/fontconfig/<md5>-*.cache-*                  fontconfig's cache of that directory, dated IMAGE_EPOCH (font-caches.mjs):
//                                                          foot reads no font directory and writes no cache for it
//
// in two forms: <apps-dir>/fonts-noto-sans-sc.tar.gz, a data package (mkrootfs --programs fonts-noto-sans-sc puts it in
// an image), and with --image, an image of the same files dated IMAGE_EPOCH to mount on a running box (box.mountImage()).
//
// Usage: node tools/toolchain/fonts-cjk.mjs <out-dir of build-foot.sh> <apps-dir> [--zip <18_NotoSansSC.zip>] [--image <out.h5img>]
//   reads <out-dir>/fc-cache.wasm; the release archive (downloaded to <out-dir>/18_NotoSansSC.zip when not given),
//   checked by its sha256, as are the files taken from it. The same inputs give the same bytes.

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { IMAGE_EPOCH } from '../image-epoch.mjs';
import { entriesFromDirectory, writeImage } from '../mkimage.mjs';
import { entryData, readZip } from '../wheels.mjs';
import { CACHE_DIR, fontCaches } from './font-caches.mjs';

/** The release archive of noto-cjk's Sans2.004 with the region-specific (subset) OTFs of Noto Sans SC, and what is taken of it. */
const ZIP = {
  url: 'https://github.com/notofonts/noto-cjk/releases/download/Sans2.004/18_NotoSansSC.zip',
  sha256: '4d107c09ada479d3e48b6e78c83835773cbd9214bf6e12cdb7b60f8e068292ec',
  files: {
    'NotoSansSC-Regular.otf': 'faa6c9df652116dde789d351359f3d7e5d2285a2b2a1f04a2d7244df706d5ea9',
    LICENSE: '6a73f9541c2de74158c0e7cf6b0a58ef774f5a780bf191f2d7ec9cc53efe2bf2',
  },
};
const FONT_DIR = '/usr/share/fonts/noto-sans-sc';
const CONF = '/etc/fonts/conf.d/65-noto-sans-sc.conf';
const NAME = 'fonts-noto-sans-sc';

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { zip: { type: 'string' }, image: { type: 'string' } } });
  const [outDir, appsDir] = positionals;
  if (!outDir || !appsDir) {
    console.error('usage: node tools/toolchain/fonts-cjk.mjs <out-dir of build-foot.sh> <apps-dir> [--zip <18_NotoSansSC.zip>] [--image <out.h5img>]');
    process.exit(2);
  }
  const here = path.dirname(new URL(import.meta.url).pathname);
  const zip = values.zip ?? path.join(outDir, path.basename(ZIP.url));
  if (!fs.existsSync(zip)) execFileSync('curl', ['-fsSL', '-o', zip, ZIP.url], { stdio: 'inherit' });
  const archive = fs.readFileSync(zip);
  if (sha256(archive) !== ZIP.sha256) throw new Error(`${zip}: sha256 ${sha256(archive)}, not ${ZIP.sha256}`);
  const entries = new Map(readZip(new Uint8Array(archive)).map((e) => [e.name, e]));
  const files = Object.entries(ZIP.files).map(([name, want]) => {
    const e = entries.get(name);
    if (!e) throw new Error(`${zip} has no ${name}`);
    const data = entryData(e);
    if (sha256(data) !== want) throw new Error(`${zip}: ${name} has sha256 ${sha256(data)}, not ${want}`);
    return [`${FONT_DIR}/${name}`, data];
  });
  const conf = fs.readFileSync(path.join(here, 'fonts/65-noto-sans-sc.conf'));
  const fontsConf = fs.readFileSync(path.join(here, 'foot/fonts.conf'));
  const fcCache = new Uint8Array(fs.readFileSync(path.join(outDir, 'fc-cache.wasm')));
  const [[cacheName, cache]] = (await fontCaches(fcCache, [['/etc/fonts/fonts.conf', fontsConf], [CONF, conf], ...files], [FONT_DIR])).values();

  const tree = fs.mkdtempSync(path.join(os.tmpdir(), `${NAME}-`));
  try {
    const put = (guest, data) => {
      const file = path.join(tree, guest);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, data);
    };
    for (const [guest, data] of files) put(guest, data);
    put(CONF, conf);
    put(`${CACHE_DIR}/${cacheName}`, cache);
    execFileSync('chmod', ['-R', 'u=rwX,go=rX', tree]);
    const out = path.join(appsDir, `${NAME}.tar.gz`);
    const tar = execFileSync('tar', ['--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner', '-C', tree, '-cf', '-', 'etc', 'usr', 'var'], { maxBuffer: 1 << 30 });
    fs.writeFileSync(out, execFileSync('gzip', ['-n9'], { input: tar, maxBuffer: 1 << 30 }));
    console.log(`${out}: ${fs.statSync(out).size} bytes, sha256 ${sha256(fs.readFileSync(out))}; font cache ${cacheName} (${cache.byteLength} bytes)`);
    if (values.image) {
      // The same files dated IMAGE_EPOCH, without the root itself (mounted at /, its directories merge with the box's).
      const mtime = IMAGE_EPOCH * 1000;
      const image = writeImage(values.image, { entries: entriesFromDirectory(tree, '/', { mtime }).filter((e) => e.path !== '/'), mtime });
      console.log(`${values.image}: ${image.bytes} bytes, sha256 ${image.sha256}`);
    }
  } finally {
    fs.rmSync(tree, { recursive: true, force: true });
  }
}

await main();
