#!/usr/bin/env node
// Summarizes a CDP recording (rec-chrome.mjs): the methods Playwright sent (with the parameter fields it used and how
// many times), the events it got, and the domains; as Markdown.
import fs from 'node:fs';

const file = process.argv[2];
const methods = new Map();
const events = new Map();
const keysOf = (o, prefix = '') => {
  const out = [];
  for (const [k, v] of Object.entries(o ?? {})) {
    out.push(prefix + k);
    if (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length < 12) out.push(...keysOf(v, `${prefix}${k}.`));
  }
  return out;
};
let argv = null;
for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
  if (!line) continue;
  const r = JSON.parse(line);
  if (r.argv) argv = r.argv;
  if (!r.msg) continue;
  const m = r.msg;
  if (r.dir === '>' && m.method) {
    const e = methods.get(m.method) ?? { n: 0, keys: new Set(), session: new Set() };
    e.n++;
    for (const k of keysOf(m.params)) e.keys.add(k);
    e.session.add(m.sessionId ? 'page' : 'browser');
    methods.set(m.method, e);
  } else if (r.dir === '<' && m.method) {
    const e = events.get(m.method) ?? { n: 0, keys: new Set() };
    e.n++;
    for (const k of Object.keys(m.params ?? {})) e.keys.add(k);
    events.set(m.method, e);
  }
}
const sort = (map) => [...map].sort(([a], [b]) => a.localeCompare(b));
console.log(`### ${file}\n`);
if (argv) console.log(`argv: \`${argv.filter((a) => !a.startsWith('--disable-features') && !a.startsWith('--enable-features')).join(' ')}\`\n`);
console.log('| method | times | on | parameter fields |\n| --- | --: | --- | --- |');
for (const [k, e] of sort(methods)) console.log(`| \`${k}\` | ${e.n} | ${[...e.session].join(', ')} | ${[...e.keys].join(', ')} |`);
console.log('\n| event | times | fields |\n| --- | --: | --- |');
for (const [k, e] of sort(events)) console.log(`| \`${k}\` | ${e.n} | ${[...e.keys].join(', ')} |`);
