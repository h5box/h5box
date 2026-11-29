#!/usr/bin/env node
// What reading files in the thread's own worker saves in a browser (kernel/lease.ts, docs/compat.md): the page
// boots two boxes of the demo's image, one as it comes and one with `fileLeases: false`, and runs filescan
// (tests/programs/filescan.c: open, fstat, read to the end, close of each file) in them by turns. The time is the
// program's own, from all its threads being up to the last file. Not a test: no lane of npm run regress runs it.
//
// Usage: npm run build && [BROWSER=firefox|webkit] node tests/e2e/lease-bench.mjs [--rounds N] [--only <regex>] [--frame]
//   --frame   the boxes in frames (boot({ frame })) instead of on the page

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createServer } from '../../scripts/serve.mjs';

const { values: opts } = parseArgs({
  options: {
    rounds: { type: 'string', default: '11' },
    only: { type: 'string' },
    frame: { type: 'boolean' },
  },
});
const playwright = createRequire(import.meta.url)('playwright');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const server = createServer(path.join(root, 'demo'));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const frameUrl = `http://localhost:${port}/dist/frame.html`;

// Files of one size, then the runs over them: [threads or procs, how many, files, microseconds of computing after each file].
const LOADS = [
  { name: '1 KiB x 2000', setup: ['2000'], runs: [['threads', '1'], ['threads', '4'], ['procs', '1'], ['procs', '4']], files: '2000' },
  { name: '1 KiB x 1000, 100 us of computing after each', setup: ['1000'], runs: [['threads', '1'], ['threads', '4']], files: '1000', think: '100' },
  { name: '16 KiB x 1000', setup: ['1000', '16384'], runs: [['threads', '1'], ['threads', '4']], files: '1000' },
  { name: '64 KiB x 500', setup: ['500', '65536'], runs: [['threads', '1'], ['threads', '4']], files: '500' },
  { name: '1 MiB x 40', setup: ['40', '1048576'], runs: [['threads', '1'], ['threads', '4']], files: '40' },
].filter((l) => !opts.only || new RegExp(opts.only).test(l.name));

const browser = await playwright[process.env.BROWSER ?? 'chromium'].launch();
const page = await browser.newPage();
page.on('console', (m) => m.type() === 'error' && console.log(`  [console] ${m.text()}`));
await page.goto(`http://127.0.0.1:${port}/`);
await page.waitForFunction(() => window.h5box && window.boot, null, { timeout: 120000 });
if (!(await page.evaluate(() => window.h5box.exists('/opt/tests/filescan')))) {
  console.log('the image has no /opt/tests/filescan: npm run build:programs && npm run build');
  process.exit(1);
}

await page.evaluate(async (frame) => {
  const image = frame ? { rootfs: new URL('../rootfs.h5img', frame).href, frame } : { rootfs: new URL('rootfs.h5img', location.href).href };
  window.leaseBoxes = { on: await window.boot({ ...image, hostname: 'leases-on' }), off: await window.boot({ ...image, hostname: 'leases-off', fileLeases: false }) };
  window.filescan = async (which, args) => {
    let out = '';
    const code = await window.leaseBoxes[which].run('/opt/tests/filescan', args, { onStdout: (d) => (out += new TextDecoder().decode(d)), onStderr: (d) => (out += new TextDecoder().decode(d)) });
    if (code !== 0) throw new Error(`filescan ${args.join(' ')} in the box with leases ${which}: ${code} ${out}`);
    return out;
  };
}, opts.frame ? frameUrl : null);

const median = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1];
const rounds = Number(opts.rounds);
console.log(`${process.env.BROWSER ?? 'chromium'} ${browser.version()}, boxes ${opts.frame ? 'in frames' : 'on the page'}; filescan's wall time in ms, median (least) of ${rounds} rounds by turns`);
for (const load of LOADS) {
  console.log(load.name);
  for (const which of ['on', 'off']) await page.evaluate(([which, args]) => window.filescan(which, args), [which, ['setup', ...load.setup]]);
  for (const run of load.runs) {
    const args = [...run, load.files, ...(load.think ? [load.think] : [])];
    const ms = { on: [], off: [] };
    for (const which of ['on', 'off']) await page.evaluate(([which, args]) => window.filescan(which, args), [which, args]);
    for (let i = 0; i < rounds; i++) {
      for (const which of i % 2 ? ['on', 'off'] : ['off', 'on']) {
        const out = await page.evaluate(([which, args]) => window.filescan(which, args), [which, args]);
        ms[which].push(Number(/wall_us (\d+)/.exec(out)[1]) / 1000);
      }
    }
    const show = (a) => `${median(a).toFixed(1)} (${Math.min(...a).toFixed(1)})`;
    console.log(`  ${run.join(' ').padEnd(10)} without ${show(ms.off).padEnd(14)} with ${show(ms.on).padEnd(14)} with / without ${(median(ms.on) / median(ms.off)).toFixed(2)}`);
  }
}

await page.evaluate(async () => {
  for (const box of Object.values(window.leaseBoxes)) await box.shutdown();
});
await browser.close();
server.close();
