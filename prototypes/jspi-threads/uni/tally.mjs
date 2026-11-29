// Compares two TAP reports of the same tests (node --test --test-reporter=tap):
// what passes in the first and not in the second.
//
//   node prototypes/jspi-threads/uni/tally.mjs <workers.tap> <uni.tap> [<more uni .tap, whose tests replace the earlier files'>...]

import { readFileSync } from 'node:fs';

/** Leaf tests by their path of names: 'ok', 'fail' or 'skip'. A test with subtests counts only through them. */
function leaves(file) {
  const out = new Map();
  const stack = [];
  const lines = readFileSync(file, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const sub = /^(\s*)# Subtest: (.*)$/.exec(lines[i]);
    if (sub) {
      const depth = sub[1].length / 4;
      stack.length = depth;
      stack[depth] = { name: sub[2], children: 0 };
      continue;
    }
    const m = /^(\s*)(ok|not ok) \d+ - (.*)$/.exec(lines[i]);
    if (!m) continue;
    const depth = m[1].length / 4;
    const entry = stack[depth];
    const skipped = /# SKIP/.test(m[3]);
    const name = m[3].replace(/ # (SKIP|TODO).*$/, '');
    const path = [...stack.slice(0, depth).map((s) => s.name), name].join(' > ');
    if (depth > 0 && stack[depth - 1]) stack[depth - 1].children++;
    if (entry && entry.name === name && entry.children > 0) continue;
    out.set(path, skipped ? 'skip' : m[2] === 'ok' ? 'ok' : 'fail');
  }
  return out;
}

const [workersFile, ...uniFiles] = process.argv.slice(2);
const workers = leaves(workersFile);
const uni = new Map();
for (const f of uniFiles) for (const [k, v] of leaves(f)) uni.set(k, v);

const count = (m) => {
  const c = { ok: 0, fail: 0, skip: 0 };
  for (const v of m.values()) c[v]++;
  return c;
};
console.log('workers', JSON.stringify(count(workers)));
console.log('uni    ', JSON.stringify(count(uni)));
let ran = 0;
let same = 0;
const lost = [];
const missing = [];
for (const [k, v] of workers) {
  if (v !== 'ok') continue;
  ran++;
  const u = uni.get(k);
  if (u === 'ok') same++;
  else if (u === undefined) missing.push(k);
  else lost.push(`${u}: ${k}`);
}
console.log(`of ${ran} tests that pass with workers: ${same} pass on the prototype, ${lost.length} do not, ${missing.length} did not report`);
for (const l of lost) console.log('  ' + l);
for (const l of missing) console.log('  missing: ' + l);
