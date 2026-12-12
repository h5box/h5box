#!/usr/bin/env node
// Records a model's run of a replay's task as a trail: serves demo/ (after `npm run build`, with the program package in demo/apps),
// opens the desktop page at 1920×1080 in Chromium (Playwright) at ?record=<id>&lang=<lang>&agent, waits while it warms the box up
// and lays out the replay's files, then runs an agent loop over an OpenAI-compatible Chat Completions API: the page's tools
// (h5box/agent's, but the checkpoints, demo/replay/player.ts live()) with a `title` each call must give, the replay's ask as the
// person's message, the box's notes for a model in the system prompt. Each call runs in the page's box and shows in its column.
//
// The trail (JSON, written after every turn): each turn's text, reasoning, tool calls with their real outputs, times and token
// counts. scripts/trail-to-replay.mjs makes a replay's steps of it.
//
// The key is read from --key-file only, sent in the Authorization header alone, and never printed nor written: whatever goes to
// the console or a file has it taken out.
//
// Usage: node scripts/record-agent.mjs --id gdp --lang zh --base-url https://api.example.com --model <model> --key-file <path>
//          [--out trails] [--max-turns 40] [--url http://host/]
// Writes <out>/<id>.<lang>.json (the trail) and <out>/<id>.<lang>.png (the page at the end).

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

/** What the model is told, before the box's notes. */
export function systemPrompt(lang, dir) {
  return [
    "You are an AI assistant working on the user's computer: a Linux desktop that runs in their browser.",
    `The user's files are in ${dir} (the desktop), where the shell starts; put what you make there too.`,
    `Write to the user in ${lang === 'zh' ? 'Chinese' : 'English'}. Before you call tools, tell the user in one short sentence what you are about to do.`,
    "Give every tool call a `title`: a few words in the user's language saying what it does; the user sees it as the step's name.",
    'Write plain text, no Markdown: the user reads your words as they are. You read text only: screenshots are not shown to you.',
    'The numbers you report must come from the data. When you are done, answer briefly: what you made, where it is, what you found.',
  ].join('\n');
}

const TITLE = { type: 'string', description: "What this call does, in a few words in the user's language (shown to the user as the step's name)." };

/** The page's tools with the `title` every call gives (taken out before the call runs). */
export function withTitles(tools) {
  return tools.map((t) => {
    const p = t.function.parameters;
    return { ...t, function: { ...t.function, parameters: { ...p, properties: { title: TITLE, ...p.properties }, required: ['title', ...(p.required ?? [])] } } };
  });
}

/**
 * Runs the model on the page's replay (the page at ?record=<id>&agent, warming up or ready) until it answers without calling a
 * tool, or `maxTurns` turns. `save(trail)` after each turn; `log` the progress. Returns the trail.
 */
export async function recordAgent(page, { baseUrl, model, key, maxTurns = 40, save = () => {}, log = () => {} }) {
  await page.waitForFunction(() => ['agent', 'failed'].includes(document.documentElement.dataset.replay ?? ''), null, { timeout: 300_000, polling: 200 });
  if ((await page.evaluate(() => document.documentElement.dataset.replay)) !== 'agent') throw new Error('the page did not get ready (data-replay=failed): see its console');
  const run = await page.evaluate(async () => {
    const r = await window.h5boxAgent();
    window.h5boxRun = r;
    return { ask: r.ask, dir: r.dir, tools: r.tools, notes: r.notes };
  });
  const url = new URL(page.url());
  const lang = url.searchParams.get('lang') === 'en' ? 'en' : 'zh';
  const system = [systemPrompt(lang, run.dir), run.notes].filter(Boolean).join('\n\n');
  const tools = withTitles(run.tools);
  const trail = {
    id: url.searchParams.get('record'),
    lang,
    started: new Date().toISOString(), // wall clock: when the run was recorded, for the trail's reader
    dir: run.dir,
    system,
    ask: run.ask,
    tools: tools.map((t) => t.function.name),
    turns: [],
    end: null,
  };
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: run.ask },
  ];
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  try {
    for (let n = 1; n <= maxTurns; n++) {
      const t0 = performance.now();
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ model, messages, tools, tool_choice: 'auto' }),
        signal: AbortSignal.timeout(900_000),
      });
      if (!res.ok) throw new Error(`the model's API: HTTP ${res.status}: ${(await res.text()).slice(0, 800)}`);
      const body = await res.json();
      const choice = body.choices?.[0];
      if (!choice?.message) throw new Error(`the model's API gave no message: ${JSON.stringify(body).slice(0, 800)}`);
      const msg = choice.message;
      const turn = { ms: Math.round(performance.now() - t0), text: msg.content ?? '', reasoning: msg.reasoning_content ?? undefined, finish: choice.finish_reason, usage: body.usage, calls: [] };
      trail.turns.push(turn);
      // A thinking model's reasoning goes back with its tool calls (as some providers' APIs want it while a task's calls go on).
      messages.push({ role: 'assistant', content: msg.content ?? '', ...(msg.reasoning_content ? { reasoning_content: msg.reasoning_content } : {}), ...(msg.tool_calls?.length ? { tool_calls: msg.tool_calls } : {}) });
      log(`turn ${n}: ${turn.ms} ms${turn.text ? `: ${turn.text.replace(/\s+/g, ' ').slice(0, 120)}` : ''}`);
      if (turn.text.trim()) await page.evaluate((t) => window.h5boxRun.say(t), turn.text.trim());
      if (!msg.tool_calls?.length) {
        trail.end = 'answer';
        break;
      }
      for (const tc of msg.tool_calls) {
        let args = null;
        try {
          args = JSON.parse(tc.function.arguments || '{}');
        } catch {
          // Given back to the model as the toolkit says it.
        }
        const { title = '', ...rest } = args && typeof args === 'object' ? args : {};
        const t1 = performance.now();
        const out = args && typeof args === 'object'
          ? await page.evaluate(([name, a, t]) => window.h5boxRun.call(name, a, t), [tc.function.name, rest, String(title)])
          : { content: 'Error: the arguments are not valid JSON.', isError: true };
        const call = { id: tc.id, tool: tc.function.name, title: String(title), args: args ? rest : tc.function.arguments, output: out.content, isError: out.isError, ms: Math.round(performance.now() - t1) };
        turn.calls.push(call);
        messages.push({ role: 'tool', tool_call_id: tc.id, content: out.content });
        log(`  ${call.tool} ${call.title}: ${call.ms} ms${call.isError || /^Exit code [1-9]\d*\.$/m.test(call.output) ? ' (failed)' : ''}`);
      }
      save(trail);
    }
    trail.end ??= 'max-turns';
  } catch (err) {
    trail.end = `error: ${err.message}`;
    throw err;
  } finally {
    await page.evaluate((failed) => window.h5boxRun.end(failed), trail.end !== 'answer').catch(() => {});
    save(trail);
  }
  return trail;
}

/** `text` with the key taken out. */
/** `text` without the key: as it is, and as it is inside a JSON string. */
export const redact = (text, key) => (key ? [key, JSON.stringify(key).slice(1, -1)].reduce((s, k) => s.split(k).join('[key]'), text) : text);

/** The key, once read: for what goes to the console when the run fails. */
let KEY = '';

async function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const { values: opt } = parseArgs({
    options: {
      id: { type: 'string', default: 'gdp' },
      lang: { type: 'string', default: 'zh' },
      'base-url': { type: 'string' },
      model: { type: 'string' },
      'key-file': { type: 'string' },
      out: { type: 'string', default: 'trails' },
      'max-turns': { type: 'string', default: '40' },
      url: { type: 'string' },
    },
  });
  for (const k of ['base-url', 'model', 'key-file']) if (!opt[k]) throw new Error(`--${k} is needed`);
  const key = (KEY = fs.readFileSync(opt['key-file'], 'utf8').trim());
  if (!key) throw new Error(`${opt['key-file']} is empty`);
  const say = (line) => console.log(redact(line, key));
  // Playwright is not a dependency of this package: whichever installation is there (a local one, or a global one on NODE_PATH).
  const require = createRequire(import.meta.url);
  let playwright;
  try {
    playwright = require('playwright');
  } catch {
    playwright = createRequire(path.join(spawnSync('npm', ['root', '-g'], { encoding: 'utf8' }).stdout.trim(), '/'))('playwright');
  }
  const out = path.resolve(opt.out);
  fs.mkdirSync(out, { recursive: true });
  const name = path.join(out, `${opt.id}.${opt.lang}`);

  let server = null;
  let base = opt.url;
  if (!base) {
    const { createServer } = await import('./serve.mjs');
    server = createServer(path.join(root, 'demo'));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}/`;
  }
  const url = new URL(base);
  url.searchParams.set('record', opt.id);
  url.searchParams.set('lang', opt.lang);
  url.searchParams.set('agent', '');

  const browser = await playwright.chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1, colorScheme: 'dark' });
    page.on('pageerror', (e) => say(`page error: ${e}`));
    await page.goto(url.href);
    say(`${opt.id} (${opt.lang}) with ${opt.model}: warming the box up…`);
    const trail = await recordAgent(page, {
      baseUrl: opt['base-url'],
      model: opt.model,
      key,
      maxTurns: Number(opt['max-turns']),
      save: (t) => fs.writeFileSync(`${name}.json`, redact(`${JSON.stringify(t, null, 2)}\n`, key)),
      log: say,
    }).finally(() => page.screenshot({ path: `${name}.png` }).catch(() => {}));
    const tokens = trail.turns.reduce((n, t) => n + (t.usage?.total_tokens ?? 0), 0);
    const calls = trail.turns.reduce((n, t) => n + t.calls.length, 0);
    say(`${name}.json: ${trail.turns.length} turns, ${calls} tool calls, ${tokens} tokens; ended: ${trail.end}`);
  } finally {
    await browser.close();
    server?.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    // The key never reaches the console, whatever the message is (an API's answer may quote what it was sent).
    console.error(redact(`record-agent: ${err.stack ?? err}`, KEY));
    process.exit(1);
  });
}
