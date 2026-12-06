#!/usr/bin/env node
// Numbers of the serial line in a browser (docs/serial.md 数字), run by hand after `npm run build`:
//   node tests/e2e/serial-bench.mjs            (BROWSER=chromium|firefox, default chromium)
// Over the tests' loopback plug in the kernel's worker (serial-fake.mjs): a byte written and read back, a MiB
// through the line, the same two through a pseudo-terminal for scale; and what boot() costs with BootOptions.serial:
// without it, with it and nothing granted (the browser's own navigator.serial where it has one), with a port granted.

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BENCH } from '../integration/serial-bench.ts';
import { serveEmbedders } from './embedders.mjs';
import { installFakeSerial } from './serial-fake.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const playwright = createRequire(import.meta.url)('playwright');
const browserName = process.env.BROWSER || 'chromium';
const browser = await playwright[browserName].launch();
const pages = await serveEmbedders(root);
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

/** A page with a box booted with `options`; `fake`: the plug as navigator.serial, with `granted` ports. */
async function page(options, { fake = true, granted = [] } = {}) {
  const context = await browser.newContext();
  if (fake) await installFakeSerial(context, () => granted);
  const p = await context.newPage();
  p.on('pageerror', (e) => console.log(`page error: ${e}`));
  await p.goto(pages.pageAt());
  const times = await p.evaluate(async (options) => {
    const { boot } = await import('/dist/h5box.js');
    const t0 = performance.now();
    const box = (window.box = await boot({ rootfs: new URL('/demo/rootfs.h5img', location.href).href, ...options }));
    const booted = performance.now() - t0;
    // The first command: the box is up to running programs.
    await box.exec('true');
    return { booted, ran: performance.now() - t0 };
  }, options);
  return { p, context, times };
}

try {
  console.log(`${browserName} ${browser.version()}`);
  // --- the line -------------------------------------------------------------------------------------------
  {
    const { p, context } = await page({ serial: true }, { granted: [{ usbVendorId: 0x1a86, usbProductId: 0x7523 }] });
    for (let run = 1; run <= 5; run++) {
      const r = await p.evaluate((source) => window.box.exec(`python3 - <<'PY'\n${source}\nPY`, { timeout: 120000 }), BENCH);
      console.log(`run ${run}: ${r.stdout.trim() || r.stderr}`);
    }
    await context.close();
  }
  // --- boot -----------------------------------------------------------------------------------------------
  const kinds = [
    ['without the option', {}, {}],
    ['serial: true, nothing granted (the fake)', { serial: true }, {}],
    ["serial: true, nothing granted (the browser's own)", { serial: true }, { fake: false }],
    ['serial: true, a port granted', { serial: true }, { granted: [{ usbVendorId: 0x1a86, usbProductId: 0x7523 }] }],
  ];
  const booted = kinds.map(() => []);
  const ran = kinds.map(() => []);
  const device = [];
  for (let round = 0; round < 7; round++) {
    for (const [i, [, options, how]] of kinds.entries()) {
      const { p, context, times } = await page(options, how);
      booted[i].push(times.booted);
      ran[i].push(times.ran);
      if (how.granted) device.push(await p.evaluate(() => window.box.exec('until [ -e /dev/ttyUSB0 ]; do sleep 0.01; done').then((r) => r.durationMs)));
      await context.close();
    }
  }
  for (const [i, [name]] of kinds.entries()) console.log(`boot, ${name}: boot() ${median(booted[i]).toFixed(1)} ms, first command done ${median(ran[i]).toFixed(1)} ms (medians of 7)`);
  console.log(`a port granted: /dev/ttyUSB0 is there when the first command looks (${median(device).toFixed(0)} ms for the loop that waits for it)`);
} finally {
  await browser.close();
  await pages.close();
}
