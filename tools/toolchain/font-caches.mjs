// fontconfig's caches of font directories, made as a box would make them, for the data packages that bring fonts
// (foot-data.mjs, fonts-cjk.mjs, fonts-office.mjs): fontconfig's own fc-cache (build-foot.sh) runs in a kernel under Node on an image of
// the files, its directories dated IMAGE_EPOCH as in an image (a cache holds the time of its directory, and
// fontconfig takes it only of a directory of that time; in an image of another time it reads the fonts again and writes
// caches of its own).

import crypto from 'node:crypto';
import { IMAGE_EPOCH } from '../image-epoch.mjs';
import { buildImage } from '../mkimage.mjs';
import { prepareWasm } from '../prepare-wasm.mjs';

export const CACHE_DIR = '/var/cache/fontconfig';

/**
 * The caches fc-cache (`fcCache`, as build-foot.sh made it) makes of `dirs` in a box of `files` ([path, bytes]: a
 * fonts.conf, its conf.d, the fonts): dir -> [name in CACHE_DIR, bytes], the name fontconfig's (the MD5 of the
 * directory's path). Throws if it made none of one of them.
 */
export async function fontCaches(fcCache, files, dirs) {
  const { createKernel, mountImage, run } = await import('../../src/node/index.ts');
  const entries = [
    { path: '/usr/bin/fc-cache', data: prepareWasm(fcCache).bytes, mode: 0o755 },
    { path: CACHE_DIR, type: 'dir', mode: 0o755 },
    ...files.map(([path, data]) => ({ path, data, mode: 0o644 })),
  ];
  const kernel = createKernel({ log: (level, message) => level === 'error' && console.error(`[${level}] ${message}`) });
  try {
    await mountImage(kernel, buildImage({ entries, mtime: IMAGE_EPOCH * 1000, level: 0 }).image);
    const r = await run(kernel, { path: '/usr/bin/fc-cache', argv: ['fc-cache', '-f', '-v'], timeoutMs: 120000 });
    if (r.code !== 0) throw new Error(`fc-cache ${r.code === null ? `got signal ${r.signal}` : `exited with ${r.code}`}: ${r.stdout}${r.stderr}`);
    const names = kernel.vfs.resolveInode(kernel.hostCtx, kernel.vfs.root, CACHE_DIR, true, null).readdir(null).map((e) => e.name);
    const out = new Map();
    for (const dir of dirs) {
      // Its cache of fontconfig's version; fc-cache also links names of older versions to it, which no reader here needs.
      const md5 = crypto.createHash('md5').update(dir).digest('hex');
      const name = names
        .filter((n) => n.startsWith(`${md5}-`) && /\.cache-\d+$/.test(n))
        .sort((a, b) => Number(/(\d+)$/.exec(b)[1]) - Number(/(\d+)$/.exec(a)[1]))[0];
      if (!name) throw new Error(`fc-cache made no cache of ${dir}: ${r.stdout}`);
      out.set(dir, [name, await kernel.readFile(`${CACHE_DIR}/${name}`)]);
    }
    return out;
  } finally {
    kernel.stop();
  }
}
