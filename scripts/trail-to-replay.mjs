#!/usr/bin/env node
// Makes a replay's steps (demo/replay/scripts.ts) of a model's recorded runs (scripts/record-agent.mjs), one per language:
// what the model said, as `say` steps, and its tool calls, as calls with the same arguments (the run's folder as {{dir}}).
// Played back, the calls run again in the page's box: what they show is what the box gives then, which for these is what the
// model got (the e2e step compares them).
//
// What may be curated, in <id>.edit.json, per language, by call ("<turn>.<call>", from 1) or turn ("<turn>"):
//   drop:  { "3.2": "why" }       a call left out: a wait or a look again that told the model nothing new (the reason is listed)
//   say:   { "2": "words" }       the model's words smoothed ("" leaves them out); no number in them that its own words lack
//   title: { "3.1": "words" }     a step's line
//   hold:  { "3.1": 2400 }        a step's least time (ms); else from how long it took
//   show:  { "3.1": true }        whether it opens on its output; else bash's that gave 2 to 30 lines
// Nothing else changes: no call is added, no argument or output edited; a call that failed for the model is kept, marked `fails`.
//
// Usage: node scripts/trail-to-replay.mjs --id gdp [--dir demo/replay/trails]
// Reads <dir>/<id>.zh.json, <dir>/<id>.en.json and <dir>/<id>.edit.json (if there), writes <dir>/<id>.ts, prints what was curated.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

/** Whether a call failed for the model: the toolkit said so, or bash's command exited non-zero. */
export const failed = (call) => call.isError || (call.tool === 'bash' && /^Exit code [1-9]\d*\.$/m.test(call.output));

/** The numbers in a text (thousands' commas out). */
const numbers = (text) => (text.replace(/(\d),(\d{3})/g, '$1$2').match(/\d+(?:\.\d+)?/g) ?? []);

/** `v` with the run's folder as {{dir}}, in every string of it. */
function withDir(v, dir) {
  if (typeof v === 'string') return v.split(dir).join('{{dir}}');
  if (Array.isArray(v)) return v.map((x) => withDir(x, dir));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, withDir(x, dir)]));
  return v;
}

/**
 * The steps of a trail, with `edit` (one language's curation) applied; `changes`: each curation, as a line for the report;
 * `calls`: each call kept, with what it gave the model, in the steps' order (for comparing a play with the run).
 */
export function convert(trail, edit = {}) {
  const { drop = {}, say = {}, title = {}, hold = {}, show = {} } = edit;
  const steps = [];
  const changes = [];
  const calls = [];
  const known = new Set();
  trail.turns.forEach((turn, i) => {
    const t = String(i + 1);
    known.add(t);
    const text = turn.text.trim();
    if (t in say) {
      const extra = numbers(say[t]).filter((n) => !numbers(text).includes(n));
      if (extra.length) throw new Error(`say ${t}: ${extra.join(', ')} is not in the model's words`);
      changes.push(say[t] ? `${t} 措辞：“${text}” → “${say[t]}”` : `${t} 去掉这句：“${text}”`);
    }
    const words = t in say ? say[t] : text;
    if (words) steps.push({ say: words });
    turn.calls.forEach((call, j) => {
      const k = `${t}.${j + 1}`;
      known.add(k);
      if (k in drop) {
        if (!drop[k]) throw new Error(`drop ${k}: say why`);
        changes.push(`${k} 去掉 ${call.tool}「${call.title}」：${drop[k]}`);
        return;
      }
      if (typeof call.args !== 'object') throw new Error(`${k}: its arguments were not JSON; keep it out with a drop`);
      const step = { tool: call.tool, title: title[k] ?? call.title, args: withDir(call.args, trail.dir) };
      if (k in title) changes.push(`${k} 标题：“${call.title}” → “${title[k]}”`);
      const lines = call.output.trimEnd().split('\n').length;
      if (show[k] ?? (call.tool === 'bash' && !failed(call) && lines >= 2 && lines <= 30)) step.show = true;
      if (failed(call)) step.fails = true;
      step.hold = hold[k] ?? Math.max(800, Math.round((call.ms * 1.3) / 100) * 100);
      steps.push(step);
      calls.push({ key: k, output: call.output, fails: failed(call) });
    });
  });
  for (const [what, map] of Object.entries({ drop, say, title, hold, show }))
    for (const k of Object.keys(map)) if (!known.has(k)) throw new Error(`${what} ${k}: the run has no such ${k.includes('.') ? 'call' : 'turn'}`);
  return { steps, changes, calls };
}

/** The module of a replay's steps, each language's run converted. */
export function module(id, converted) {
  const lines = [
    `// Made by scripts/trail-to-replay.mjs of the model's runs ${id}.zh.json and ${id}.en.json and their curation ${id}.edit.json:`,
    '// edit those and make it again, not this.',
    "import type { Step } from '../scripts.ts';",
    '',
    'export const steps: Record<\'zh\' | \'en\', Step[]> = {',
  ];
  for (const [lang, { steps }] of Object.entries(converted)) lines.push(`  ${lang}: [`, ...steps.map((s) => `    ${JSON.stringify(s)},`), '  ],');
  lines.push('};', '');
  return lines.join('\n');
}

function main() {
  const { values: opt } = parseArgs({ options: { id: { type: 'string', default: 'gdp' }, dir: { type: 'string', default: 'demo/replay/trails' } } });
  const at = (f) => path.join(opt.dir, f);
  const edits = fs.existsSync(at(`${opt.id}.edit.json`)) ? JSON.parse(fs.readFileSync(at(`${opt.id}.edit.json`), 'utf8')) : {};
  const converted = {};
  for (const lang of ['zh', 'en']) {
    const trail = JSON.parse(fs.readFileSync(at(`${opt.id}.${lang}.json`), 'utf8'));
    if (trail.end !== 'answer') throw new Error(`${opt.id}.${lang}.json: the run did not end with an answer (${trail.end})`);
    converted[lang] = convert(trail, edits[lang]);
    const { steps, changes } = converted[lang];
    console.log(`${lang}: ${steps.filter((s) => 'tool' in s).length} calls of ${trail.turns.reduce((n, t) => n + t.calls.length, 0)}, ${steps.filter((s) => s.fails).length} failed; curated:`);
    for (const c of changes) console.log(`  - ${c}`);
    if (!changes.length) console.log('  (nothing)');
  }
  fs.writeFileSync(at(`${opt.id}.ts`), module(opt.id, converted));
  console.log(`wrote ${at(`${opt.id}.ts`)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
