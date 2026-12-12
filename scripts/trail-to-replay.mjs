#!/usr/bin/env node
// Makes a replay's steps (demo/replay/scripts.ts) of a model's recorded runs (scripts/record-agent.mjs), one per language:
// what the model said, as `say` steps, and its tool calls, as calls with the same arguments (the run's folder as {{dir}}).
// Played back, the calls run again in the page's box: what they show is what the box gives then, which for these is what the
// model got (the e2e step compares them).
//
// What may be curated, in <id>.edit.json, per language, by call ("<turn>.<call>", from 1) or turn ("<turn>"):
//   drop:  { "3.2": "why" }       a call left out: a wait or a look again that told the model nothing new (the reason is listed);
//                                 not one that failed for the model
//   say:   { "2": "words" }       the model's words smoothed ("" leaves them out); no number in them that its own words lack,
//                                 and only where it said something
//   title: { "3.1": "words" }     a step's line; no number in it that the model's title lacks
//   hold:  { "3.1": 2400 }        a step's least time (ms, more than 0); else from how long it took
//   show:  { "3.1": true }        whether it opens on its output; else bash's that gave 2 to 30 lines
//   bind:  { "pid": { "from": "18.1", "pattern": "control-(\\d+)\\.sock" } }
//          a value the model read in a call's output and wrote into later calls (a process's id): played back, it is
//          taken from that call's output then (capture), and the later calls' arguments have {{pid}} where they had it
// Nothing else changes: no step is added, no argument or output edited; a call that failed for the model is kept, marked `fails`.
// Any other key, or a key of the wrong kind (a call's where a turn's is meant), is refused.
//
// Usage: node scripts/trail-to-replay.mjs --id gdp [--dir demo/replay/trails]
// Reads <dir>/<id>.zh.json, <dir>/<id>.en.json and <dir>/<id>.edit.json (if there), writes <dir>/<id>.ts, prints what was curated.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

/** Whether a call failed for the model: the toolkit said so, or bash's command exited non-zero. */
export const failed = (call) => call.isError || (call.tool === 'bash' && /^Exit code [1-9]\d*\.$/m.test(call.output));

/** Each curation, and the keys it takes: a call's ("<turn>.<call>") or a turn's ("<turn>"); bind's are names. */
const KINDS = { drop: /^\d+\.\d+$/, say: /^\d+$/, title: /^\d+\.\d+$/, hold: /^\d+\.\d+$/, show: /^\d+\.\d+$/, bind: /^\w+$/ };

/** The numbers in a text (thousands' commas out). */
const numbers = (text) => (text.replace(/(\d),(\d{3})/g, '$1$2').match(/\d+(?:\.\d+)?/g) ?? []);

/**
 * What a rewording changed, line by line (a line diff), each change as the part that differs with a little of what is around
 * it: “…old…” → “…new…”, or a line left out or added.
 */
export function edits(before, after) {
  const a = before.split('\n');
  const b = after.split('\n');
  // The longest common subsequence of lines, from the end.
  const n = a.map(() => b.map(() => 0)).concat([b.map(() => 0)]);
  for (const row of n) row.push(0);
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) n[i][j] = a[i] === b[j] ? n[i + 1][j + 1] + 1 : Math.max(n[i + 1][j], n[i][j + 1]);
  const out = [];
  let gone = [];
  let come = [];
  const flush = () => {
    for (let k = 0; k < Math.max(gone.length, come.length); k++) {
      if (k >= come.length) out.push(`去掉一行“${gone[k]}”`);
      else if (k >= gone.length) out.push(`加一行“${come[k]}”`);
      else out.push(fragment(gone[k], come[k]));
    }
    gone = [];
    come = [];
  };
  for (let i = 0, j = 0; i < a.length || j < b.length; ) {
    if (i < a.length && j < b.length && a[i] === b[j]) (flush(), i++, j++);
    else if (j < b.length && (i === a.length || n[i][j + 1] >= n[i + 1][j])) come.push(b[j++]);
    else gone.push(a[i++]);
  }
  flush();
  return out;
}

/** “…old…” → “…new…”: the part of a line that changed, with up to 8 characters around it. */
function fragment(x, y) {
  let p = 0;
  while (p < x.length && p < y.length && x[p] === y[p]) p++;
  let q = 0;
  while (q < x.length - p && q < y.length - p && x[x.length - 1 - q] === y[y.length - 1 - q]) q++;
  const from = Math.max(0, p - 8);
  const cut = (s) => `${from > 0 ? '…' : ''}${s.slice(from, Math.min(s.length, s.length - q + 8))}${q > 8 ? '…' : ''}`;
  return `“${cut(x)}” → “${cut(y)}”`;
}

/** `v` with each of `swaps` ([text, what replaces it]) made in every string of it. */
function swapped(v, swaps) {
  if (typeof v === 'string') return swaps.reduce((s, [from, to]) => s.split(from).join(to), v);
  if (Array.isArray(v)) return v.map((x) => swapped(x, swaps));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, swapped(x, swaps)]));
  return v;
}

/**
 * The steps of a trail, with `edit` (one language's curation) applied; `changes`: each curation, as a line for the report;
 * `calls`: each call kept, with what it gave the model, in the steps' order (for comparing a play with the run).
 */
export function convert(trail, edit = {}) {
  for (const k of Object.keys(edit)) if (!(k in KINDS)) throw new Error(`${k}: not a curation (${Object.keys(KINDS).join(', ')})`);
  const { drop = {}, say = {}, title = {}, hold = {}, show = {}, bind = {} } = edit;
  for (const [what, map] of Object.entries({ drop, say, title, hold, show }))
    for (const k of Object.keys(map)) if (!KINDS[what].test(k)) throw new Error(`${what} ${k}: ${what === 'say' ? 'a turn ("<turn>")' : 'a call ("<turn>.<call>")'} is meant`);
  for (const [k, ms] of Object.entries(hold)) if (!(typeof ms === 'number' && ms > 0)) throw new Error(`hold ${k}: ${ms} is not a time of more than 0 ms`);
  const at = (k) => trail.turns[Number(k.split('.')[0]) - 1]?.calls[Number(k.split('.')[1]) - 1];
  /** The run's folder as {{dir}}; from each bound call on, the value it gave as {{name}}. */
  const swaps = [[trail.dir, '{{dir}}']];
  const binds = Object.entries(bind).map(([name, { from, pattern }]) => {
    const call = at(from);
    if (!call) throw new Error(`bind ${name}: the run has no call ${from}`);
    if (from in drop) throw new Error(`bind ${name}: ${from} is dropped`);
    const m = new RegExp(pattern).exec(call.output);
    if (!m?.[1]) throw new Error(`bind ${name}: ${pattern} finds nothing in ${from}'s output`);
    const off = m[0].indexOf(m[1]);
    return { name, from, pattern, text: m[0], as: `${m[0].slice(0, off)}{{${name}}}${m[0].slice(off + m[1].length)}`, value: m[1] };
  });
  const steps = [];
  const changes = [];
  const calls = [];
  const known = new Set();
  /** The calls whose arguments name the run's folder. */
  const inDir = [];
  trail.turns.forEach((turn, i) => {
    const t = String(i + 1);
    known.add(t);
    const text = turn.text.trim();
    if (t in say) {
      if (!text) throw new Error(`say ${t}: the model said nothing in this turn`);
      const extra = numbers(say[t]).filter((n) => !numbers(text).includes(n));
      if (extra.length) throw new Error(`say ${t}: ${extra.join(', ')} is not in the model's words`);
      if (!say[t]) changes.push(`${t} 去掉这句：“${text}”`);
      else for (const d of edits(text, say[t])) changes.push(`${t} 措辞：${d}`);
    }
    const words = t in say ? say[t] : text;
    if (words) steps.push({ say: words });
    turn.calls.forEach((call, j) => {
      const k = `${t}.${j + 1}`;
      known.add(k);
      if (k in drop) {
        if (!drop[k]) throw new Error(`drop ${k}: say why`);
        if (failed(call)) throw new Error(`drop ${k}: it failed for the model, which is kept`);
        changes.push(`${k} 去掉 ${call.tool}「${call.title}」：${drop[k]}`);
        return;
      }
      if (typeof call.args !== 'object') throw new Error(`${k}: its arguments were not JSON; keep it out with a drop`);
      for (const b of binds) if (!swaps.some(([t]) => t === b.text) && JSON.stringify(call.args).includes(b.text)) throw new Error(`bind ${b.name}: ${k} uses ${b.text} before ${b.from} gave it`);
      const step = { tool: call.tool, title: title[k] ?? call.title, args: swapped(call.args, swaps) };
      if (k in title) {
        const extra = numbers(title[k]).filter((n) => !numbers(call.title).includes(n));
        if (extra.length) throw new Error(`title ${k}: ${extra.join(', ')} is not in the model's title`);
        changes.push(`${k} 标题：“${call.title}” → “${title[k]}”`);
      }
      if (JSON.stringify(call.args).includes(trail.dir)) inDir.push(k);
      const lines = call.output.trimEnd().split('\n').length;
      if (show[k] ?? (call.tool === 'bash' && !failed(call) && lines >= 2 && lines <= 30)) step.show = true;
      if (failed(call)) step.fails = true;
      for (const b of binds.filter((b) => b.from === k)) {
        step.capture = { name: b.name, pattern: b.pattern };
        swaps.push([b.text, b.as]);
        changes.push(`${k} 起参数里的 ${b.text} 换成 ${b.as}：模型从这一步的输出读到 ${b.value} 后写进后面的调用；回放时取同一步当时输出里的值`);
      }
      step.hold = hold[k] ?? Math.max(800, Math.round((call.ms * 1.3) / 100) * 100);
      steps.push(step);
      calls.push({ key: k, output: call.output, fails: failed(call) });
    });
  });
  for (const [what, map] of Object.entries({ drop, say, title, hold, show }))
    for (const k of Object.keys(map)) if (!known.has(k)) throw new Error(`${what} ${k}: the run has no such ${k.includes('.') ? 'call' : 'turn'}`);
  if (inDir.length) changes.unshift(`参数里的 ${trail.dir} 换成 {{dir}}（${inDir.length} 个调用：${inDir.join('、')}）：模型在这个目录里做；回放在页面给的目录里做`);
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
