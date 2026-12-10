// The browser's image loader (HttpSource, Cache API) with indexes well over
// 64 KiB: one Range request while the index fits the first read (one chunk),
// one more for the rest when it does not. The images (tests/integration/
// image-cases.ts) are written next to the demo's for the step and removed after,
// under names of this run (another browser's run may share the tree).
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HEAD_PROBE } from '../../../src/shared/image-head.ts';
import { manyFiles } from '../../integration/image-cases.ts';

export default async function ({ page, step, assert, root, server, requested }) {
  const seen = requested.length;
  const run = randomBytes(4).toString('hex');
  await step('image loader: an index of 150 KiB in one request, one over HEAD_PROBE in two', async () => {
    for (const [count, requests] of [
      [12000, 1],
      [32000, 2],
    ]) {
      const { image, indexLength } = manyFiles(count);
      const name = `e2e-index-${count}-${run}.h5img`;
      const file = path.join(root, 'demo', name);
      fs.writeFileSync(file, image);
      const ranges = [];
      const count_ = (req) => req.url.split('?')[0].endsWith(`/${name}`) && ranges.push(req.headers.range ?? null);
      server.on('request', count_);
      try {
        const r = await page.evaluate(async (name) => {
          const box = await window.boot({});
          try {
            const info = await box.mountImage(new URL(name, location.href).href);
            const [first] = await box.readDirectory('/many/d99');
            return { entries: info.entries, text: await box.readFile(`/many/d99/${first.name}`, 'utf-8') };
          } finally {
            await box.shutdown();
          }
        }, name);
        assert.equal(r.entries, count + 101);
        assert.match(r.text, /^file \d+\n$/);
        // The index, then (one more request) the chunk with the file.
        const head = [`bytes=0-${HEAD_PROBE - 1}`, `bytes=${HEAD_PROBE}-${indexLength + 47}`].slice(0, requests);
        assert.deepEqual(ranges.slice(0, requests), head, `${indexLength}-byte index: ${JSON.stringify(ranges)}`);
        console.log(`  ${indexLength}-byte index: ${requests} request(s) for the head, ${ranges.length} in all`);
      } finally {
        server.off('request', count_);
        fs.rmSync(file, { force: true });
      }
    }
  });
  // Boxes of its own: run.mjs counts worker-script downloads per load of the page (as 10-clock.mjs).
  for (let i = requested.length - 1; i >= seen; i--) if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
}
