// Prints what run.mjs recorded, a line a point: node prototypes/app-packages/summarize.mjs <results.json>... [--only <variant,...>]
// For each browser, mode and window kind: ran or not (and why: the server got its files, CSP said no), what the page
// reached and loaded, its picture, the synthetic input, the real mouse and keyboard, and the first-script and load times.

import fs from 'node:fs';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { only: { type: 'string' } } });
const only = values.only ? new Set(values.only.split(',')) : null;
const med = (xs) => {
  const s = xs.filter((x) => typeof x === 'number').sort((a, b) => a - b);
  return s.length ? `${s[0]}–${s.at(-1)} (n=${s.length})` : '—';
};
for (const file of positionals) {
  const r = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const [browser, b] of Object.entries(r.browsers)) {
    console.log(`== ${browser} ${b.version}${b.inflate ? `; inflate ${JSON.stringify(b.inflate)}` : ''}`);
    for (const [mode, m] of Object.entries(b.modes)) {
      console.log(`-- ${mode}: host ${JSON.stringify(m.ready)}`);
      for (const [v, x] of Object.entries(m.variants)) {
        if (only && !only.has(v)) continue;
        const ts = m.timings[v] ?? [];
        console.log(`${v}: ${x.ran ? 'RAN' : 'did not run'}; first script ${med(ts.map((t) => t.hello))} ms, load ${med(ts.map((t) => t.loaded ?? t.load))} ms; said ${x.said.join(' | ')}`);
        if (x.sw.length) console.log(`   via the worker: ${x.sw.map((s) => `${s.path.split('/').pop()}(${s.dest}${s.client ? '' : ', no client'})`).join(' ')}`);
        if (x.passed.length) console.log(`   past the worker, to the server: ${x.passed.map((s) => s.url.split('/').pop()).join(' ')}`);
        if (x.violations.length) console.log(`   CSP in the host: ${x.violations.join('; ')}`);
        if (x.titles?.length) console.log(`   titles: ${x.titles.join(' | ')}`);
        if (x.probes) console.log(`   probes: ${JSON.stringify(x.probes)}`);
        if (x.capture) console.log(`   capture: ${JSON.stringify(x.capture)}`);
        if (x.input) console.log(`   input: ${JSON.stringify(x.input)}`);
        if (x.real) console.log(`   real: ${JSON.stringify(x.real)}`);
        if (x.console?.length) console.log(`   console: ${x.console.slice(0, 6).join(' || ')}`);
      }
    }
  }
}
