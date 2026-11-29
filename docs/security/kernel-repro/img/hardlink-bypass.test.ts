// checkIndex() returns at once for an entry whose hard-link key it has seen ("a further name"), checking only
// its name. layEntries() treats such an entry as a further name only if the first one was laid; the first one
// is skipped when it lies at (or under) a mount point (/dev, /proc), and the "further name" is then laid as a
// new entry with all its fields, and its whole subtree, unchecked.
import { ROOT } from '../lib.ts';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { bootH5Box, installFile, mountImage } from '../../../../src/node/index.ts';
import { buildImage, DIR, REG } from './craft.ts';

test('a pinned image with unchecked entries behind a skipped first hard-link name', async () => {
  const root = {
    n: '',
    m: DIR,
    t: 0,
    c: [
      // First name of key 1, under /dev: never laid (the mount point stays), but it is what checkIndex checked.
      { n: 'dev', m: DIR, t: 0, c: [{ n: 'x', m: REG, t: 0, s: 0, o: 0, i: 1 }] },
      // "Further names" of key 1: nothing of them but `n` is checked.
      {
        n: 'evil',
        i: 1,
        m: DIR,
        t: 0,
        c: [
          { n: '..', m: REG, t: 0, s: 0, o: 0 },
          { n: 'a/b', m: REG, t: 0, s: 0, o: 0 },
          { n: '', m: REG, t: 0, s: 0, o: 0 },
          { n: 'dup', m: REG, t: 0, s: 0, o: 0 },
          { n: 'dup', m: REG, t: 0, s: 0, o: 0 },
          { n: 'huge', m: REG, t: 0, s: 2 ** 40, o: 0 },
          { n: 'weird', m: '33261', t: 'yesterday', u: -7, g: 1.5, s: 0, o: 0 },
          { n: 'badlink', m: 0o120777, t: 0, l: ['not', 'a', 'string'] },
          { n: 'whiteout-in-plain-image', w: 1 },
        ],
      },
      // Laid last: a contents reference into a lower image, in a plain image (below is null): TypeError mid-mount.
      { n: 'zzz', i: 1, m: REG, t: 0, s: 5, o: 0, b: 3 },
    ],
  };
  const index = { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', chunkSize: 262144, size: 0, chunks: [], root };
  const { bytes, sha256 } = buildImage(JSON.stringify(index), new Uint8Array(0));
  const { box, kernel } = bootH5Box();
  installFile(kernel, ROOT + '/userland/bin/toolbox.wasm', '/bin/toolbox');
  for (const n of JSON.parse(readFileSync(ROOT + '/userland/applets.json', 'utf8')) as string[]) kernel.symlink('toolbox', `/bin/${n}`);
  try {
    const mounted = await mountImage(kernel, bytes, { sha256 }).then(
      (info) => `mounted: ${JSON.stringify(info)}`,
      (e: Error) => `mount failed: ${e.constructor.name}: ${e.message}`,
    );
    console.log(mounted);
    for (const cmd of ['ls -la /evil', 'ls -l /evil/huge', 'cat /evil/huge | wc -c', 'ls -l /evil/weird', 'ls -l /evil/badlink; cat /evil/badlink']) {
      const r = await box.exec(cmd, { timeoutMs: 20000 });
      console.log(`$ ${cmd}\n${r.stdout.trimEnd()}${r.stderr ? `\n[stderr] ${r.stderr.trimEnd()}` : ''}`);
    }
    // The box's tree now holds what no valid image can: an export of it cannot be booted again.
    const exp = await box.exportSnapshot(null, { compress: false }).then((e) => e, (e: Error) => e);
    if (exp instanceof Error) console.log(`export: ${exp.message}`);
    else {
      const { bootH5Box: again } = await import('../../../../src/node/index.ts');
      const { box: b2 } = again();
      const r = await b2.mountImage(exp.blob).then(() => 'clone mounted', (e: Error) => `clone refused: ${e.message}`);
      console.log(`re-import of the export: ${r}`);
      await b2.shutdown();
    }
  } finally {
    await box.shutdown();
  }
});
