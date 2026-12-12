// The desktop page's replays (demo/replay in replay.js, the column on the right of demo/index.html, computer.js), in browser contexts of their own. Recording
// the GDP replay (?record=gdp, Chinese and English, 1920x1080), a model's runs curated (demo/replay/trails): the page warms the box up
// behind its curtain, says it is ready, and on the click plays the title card, every call the model made (python3 on the World Bank's
// files, matplotlib, deckcraft over ctl) and the end card; each call ends as it did in the model's run (done, or failed where the
// model's failed) and gives back what it gave the model, but for times and process ids. The front page (1440x900): the desktop keeps
// the image's demos in its examples folder, the replay plays from its card in /opt/replay to the end, its slides are there. A model's run recorded (scripts/record-agent.mjs) with a model server of the step's own: the call it makes
// runs in the box, its output goes back, the trail holds it and not the key. At 1440x900 and on a phone held upright the page does not scroll; the column is beside the screen or folded.
// The office programs draw with WebGL 2 in a worker: where the browser has none, the front page offers the replay as one it cannot
// play and says why; Playwright's Firefox has it only with a display (docs/gui.md), so there the plays run in a Firefox on an Xvfb
// of the step's own, as 99-display-gridcraft does; another engine without it skips them.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SCRIPTS, stepsOf } from '../../../demo/replay/scripts.ts';
import { firefoxWithGl, hasWorkerGl } from './99-display-egui.mjs';

/** In the page: where the replay is, and its cards (the tool calls) with their states. */
function look() {
  const col = document.getElementById('replay')?.shadowRoot;
  return {
    phase: document.documentElement.dataset.replay ?? null,
    status: col?.querySelector('.status')?.className ?? null,
    tools: [...(col?.querySelectorAll('.steps-l > li') ?? [])].map((t) => ({ state: t.className, title: t.querySelector('.st b')?.textContent, out: t.querySelector('.out')?.textContent ?? null })),
    end: !!col?.querySelector('.curtain.end.shown'),
    icons: [...(document.querySelector('#screen > div')?.shadowRoot?.querySelectorAll('.desk .icon span') ?? [])].map((s) => s.textContent),
  };
}

export default async function ({ page, step, skip, assert, root, browserName }) {
  // The replay needs the program package's office programs and Python with its wheels.
  if (!['deckcraft.wasm', 'python3.wasm'].every((f) => fs.existsSync(path.join(root, 'demo/apps', f)))) {
    console.log('  skipped: demo/apps has no deckcraft or python3');
    return;
  }
  const episode = SCRIPTS.find((s) => s.id === 'gdp');
  // The model's runs as curated: each call kept, with what it gave the model.
  const { convert } = await import(pathToFileURL(path.join(root, 'scripts/trail-to-replay.mjs')).href);
  const trails = path.join(root, 'demo/replay/trails');
  const edit = JSON.parse(fs.readFileSync(path.join(trails, 'gdp.edit.json'), 'utf8'));
  const run = Object.fromEntries(['zh', 'en'].map((lang) => [lang, convert(JSON.parse(fs.readFileSync(path.join(trails, `gdp.${lang}.json`), 'utf8')), edit[lang]).calls]));
  for (const lang of ['zh', 'en']) assert.equal(stepsOf(episode, lang).filter((s) => 'tool' in s).length, run[lang].length, `trails/gdp.ts is not trails/gdp.edit.json's (${lang})`);
  const { createServer } = await import(pathToFileURL(path.join(root, 'scripts/serve.mjs')).href);
  const server = createServer(path.join(root, 'demo'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const at = (q) => `http://127.0.0.1:${server.address().port}/${q}`;
  const own = page.context().browser();
  /** The browser the plays run in: this one, or a Firefox with a display (WebGL 2 in a worker). */
  let browser = own;
  let extraFirefox;
  const contexts = [];
  const open = async (options) => {
    const ctx = await (options.browser ?? browser).newContext(options.context ?? options);
    contexts.push(ctx);
    const p = await ctx.newPage();
    const errors = [];
    // What the replay says when something fails (console.warn 'replay: …'), for the failure's message.
    const warns = [];
    p.on('pageerror', (e) => errors.push(String(e)));
    p.on('console', (m) => {
      // The page asks once whether this browser keeps the box's pages apart (demo/desktop.ts keptApart), at a portal address
      // nothing listens on: its 502 is the answer it expects.
      if (m.type() === 'error' && /\/__portal__\/[^/]+\/1\/$/.test(m.location().url)) return;
      if (m.type() === 'error') errors.push(m.text());
      else if (m.type() === 'warning' && /^replay:|^\[kernel\]/.test(m.text())) warns.push(m.text().slice(0, 2000));
    });
    return { p, errors, warns };
  };
  const until = async (p, what, fn, arg, ms = 180_000) => {
    try {
      await p.waitForFunction(fn, arg, { timeout: ms, polling: 200 });
    } catch (err) {
      throw new Error(`${what}: ${err.message}\n${JSON.stringify(await p.evaluate(look))}`);
    }
  };
  /** Why a play failed: the failed steps opened (their command and what came back), and what the replay said. */
  const why = async (p, warns) => {
    await p.evaluate(() => {
      for (const b of document.getElementById('replay').shadowRoot.querySelectorAll('.steps-l > li.failed .st[aria-expanded="false"]')) b.click();
    });
    const failed = await p.evaluate(() =>
      [...document.getElementById('replay').shadowRoot.querySelectorAll('.steps-l > li.failed')].map((li) => ({ title: li.querySelector('.st b')?.textContent, command: li.querySelector('code')?.textContent, out: li.querySelector('.out')?.textContent })),
    );
    return JSON.stringify({ failed, said: warns });
  };
  /** Every call of the replay ended as in the model's run, in order: done, or failed where the model's failed. */
  const asRun = (l, lang) => {
    assert.equal(l.tools.length, run[lang].length, JSON.stringify(l.tools));
    l.tools.forEach((t, i) => assert.equal(t.state, run[lang][i].fails ? 'failed' : 'done', `${run[lang][i].key}: ${JSON.stringify(t)}`));
  };
  /**
   * An output without what differs from machine to machine and run to run: times of day, process ids, ls's block and link
   * counts, and the size of a picture read_file scaled down for the model (the browser's encoder makes it; the picture's own
   * size and pixels are compared).
   */
  const steady = (out) => out.replace(/^([-dl][rwxst-]{9}) +\d+ /gm, '$1 <n> ').replace(/(scaled down to \d+x\d+ pixels \(\w+, )\d+ bytes/g, '$1<n> bytes').replace(/\b[A-Z][a-z]{2} +\d{1,2} +\d\d:\d\d\b/g, '<time>').replace(/("pid":\s*|control-)\d+/g, '$1<pid>').replace(/^total \d+$/gm, 'total <n>');

  try {
    const gl = await hasWorkerGl(page);
    if (!gl) {
      await step('desktop replay: without WebGL 2 in a worker, the front page offers the GDP replay as one it cannot play, and says why', async () => {
        const { p, errors } = await open({ browser: own, context: { viewport: { width: 1440, height: 900 } } });
        await p.goto(at('?lang=zh'));
        await until(p, 'the card says why', () => !!document.getElementById('replay')?.shadowRoot?.querySelector('.card.off .why'), null, 120_000);
        const card = await p.evaluate(() => {
          const c = document.getElementById('replay').shadowRoot.querySelector('.card');
          c.click();
          return { disabled: c.disabled, why: c.querySelector('.why').textContent, playing: !document.getElementById('replay').shadowRoot.querySelector('.stage').hidden };
        });
        assert.equal(card.disabled, true, JSON.stringify(card));
        assert.match(card.why, /WebGL 2/, card.why);
        assert.equal(card.playing, false, 'a click plays nothing');
        assert.deepEqual(errors, []);
      });
      if (browserName !== 'firefox') {
        skip('desktop replay: the plays', `${browserName} has no WebGL 2 in a worker here: GridCraft and DeckCraft cannot draw`);
      } else {
        extraFirefox = await firefoxWithGl();
        browser = extraFirefox.browser;
      }
    }
    /** Whether the plays can run: here, or in the Firefox with a display. */
    const plays = gl || !!extraFirefox;
    for (const lang of plays ? ['zh', 'en'] : []) {
      await step(`desktop replay: recording the GDP replay (${lang}): ready after warming up, every call as in the model's run, the end card`, async () => {
        const { p, errors, warns } = await open({ viewport: { width: 1920, height: 1080 } });
        await p.goto(at(`?record=gdp&lang=${lang}`));
        await until(p, 'ready', () => ['ready', 'failed'].includes(document.documentElement.dataset.replay), null, 240_000);
        assert.equal((await p.evaluate(look)).phase, 'ready', `warming up failed: ${warns.join(' | ')}`);
        // The desktop holds the replay's program alone, and its data.
        const want = [lang === 'zh' ? '演示' : 'Presentations', ...Object.keys(episode.data)];
        await until(p, `the desktop: ${want}`, (w) => {
          const names = [...document.querySelector('#screen > div').shadowRoot.querySelectorAll('.desk .icon span')].map((s) => s.textContent).slice(3);
          return names.length === w.length && w.every((n) => names.includes(n));
        }, want, 10_000);
        await p.evaluate(() => document.getElementById('replay').shadowRoot.querySelector('.ready').click());
        await until(p, 'the play ended', () => ['end', 'failed'].includes(document.documentElement.dataset.replay), null, 900_000);
        const l = await p.evaluate(look);
        assert.equal(l.phase, 'end', `${JSON.stringify(l.tools)}\n${await why(p, warns)}`);
        asRun(l, lang);
        // Each call gave back what it gave the model: the numbers on the World Bank's files are the run's.
        const outs = await p.evaluate(() => window.h5boxReplay.entries.flatMap((e) => (e.kind === 'steps' ? e.steps.map((s) => s.output) : [])));
        outs.forEach((out, i) => assert.equal(steady(out), steady(run[lang][i].output), `${lang} ${run[lang][i].key}`));
        await until(p, 'the end card', () => !!document.getElementById('replay').shadowRoot.querySelector('.curtain.end.shown'), null, 15_000);
        const wins = await p.evaluate(() => window.h5box.display.windows());
        assert.ok(wins.some((w) => w.app === 'deckcraft.desktop'), JSON.stringify(wins));
        assert.deepEqual(errors, []);
      });
    }

    // A model's run recorded (scripts/record-agent.mjs) with a model of this step's own, an OpenAI-compatible server on this
    // machine: the page lays out the replay's data and offers h5box/agent's tools, each call asked for a title; the call runs in
    // the box and its output goes back; the trail holds it all and not the key.
    if (plays) await step('desktop replay: recording a model\'s run of the GDP replay with a local model: its tool call runs in the box, the trail has it, not the key', async () => {
      const { recordAgent } = await import(pathToFileURL(path.join(root, 'scripts/record-agent.mjs')).href);
      const key = 'test-key-not-a-secret';
      const asked = [];
      const model = http.createServer(async (req, res) => {
        let body = '';
        for await (const c of req) body += c;
        const r = JSON.parse(body);
        asked.push({ auth: req.headers.authorization, tools: r.tools.map((t) => [t.function.name, t.function.parameters.required?.[0]]), messages: r.messages });
        const answer = asked.length === 1
          ? { role: 'assistant', content: '先数一下有多少行。', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ title: '数行数', command: 'wc -l API_*.csv' }) } }] }
          : { role: 'assistant', content: `共 ${/^(\d+) /.exec(r.messages.at(-1).content)?.[1]} 行。` };
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ choices: [{ message: answer, finish_reason: answer.tool_calls ? 'tool_calls' : 'stop' }], usage: { total_tokens: 1 } }));
      });
      await new Promise((r) => model.listen(0, '127.0.0.1', r));
      try {
        const { p, errors, warns } = await open({ viewport: { width: 1920, height: 1080 } });
        await p.goto(at('?record=gdp&lang=zh&agent'));
        const trail = await recordAgent(p, { baseUrl: `http://127.0.0.1:${model.address().port}/v1`, model: 'local', key }).catch(async (err) => {
          throw new Error(`${err.message}: ${warns.join(' | ')}`);
        });
        assert.equal(trail.end, 'answer');
        assert.equal(asked[0].auth, `Bearer ${key}`);
        assert.deepEqual(asked[0].tools.map(([n]) => n), ['bash', 'read_file', 'write_file', 'edit_file', 'list_dir', 'glob', 'grep', 'desktop_look', 'desktop_input', 'desktop_manage']);
        assert.ok(asked[0].tools.every(([, first]) => first === 'title'), JSON.stringify(asked[0].tools));
        assert.match(asked[0].messages[0].content, /# This machine: h5box/);
        assert.equal(asked[0].messages[1].content, trail.ask);
        // The World Bank's file as it is: 4 lines before the header, a row for each country and aggregate.
        const [c] = trail.turns[0].calls;
        assert.deepEqual([c.tool, c.title, c.args], ['bash', '数行数', { command: 'wc -l API_*.csv' }]);
        assert.equal(c.output, '271 API_NY.GDP.PCAP.KD_DS2_en_csv_v2_256881.csv');
        assert.equal(asked[1].messages.at(-1).content, c.output);
        assert.equal(trail.turns[1].text, '共 271 行。');
        assert.ok(!JSON.stringify(trail).includes(key), 'the key is not in the trail');
        const l = await p.evaluate(look);
        assert.deepEqual(l.tools.map((t) => [t.state, t.title]), [['done', '数行数']]);
        assert.match(l.status, /\bdone\b/);
        assert.deepEqual(errors, []);
      } finally {
        model.close();
      }
    });

    if (plays) await step('desktop replay: the front page keeps the demos in its examples folder and plays the GDP replay from its card', async () => {
      const { p, errors, warns } = await open({ viewport: { width: 1440, height: 900 } });
      await p.goto(at('?lang=zh'));
      await until(p, 'desktop drawn', () => document.documentElement.dataset.state === 'ready' && !!document.getElementById('replay').shadowRoot);
      await until(p, 'the examples folder', () => [...(document.querySelector('#screen > div')?.shadowRoot?.querySelectorAll('.desk .icon span') ?? [])].some((s) => s.textContent === '示例'), null, 30_000);
      const names = (await p.evaluate(look)).icons;
      for (const n of ['表格', '演示', '文档', '终端']) assert.ok(names.includes(n), names.join());
      assert.ok(!names.includes('齿轮'), `a demo left on the desktop: ${names.join()}`);
      const apps = await p.evaluate(() => window.h5box.display.apps({ lang: 'zh-CN' }));
      assert.ok(apps.some((a) => a.desktop && a.id === '/root/Desktop/示例/es2gears.desktop'), 'es2gears in the examples folder');
      await p.evaluate(() => document.getElementById('replay').shadowRoot.querySelector('.card').click());
      await until(p, 'the play ended', () => /\b(done|failed|stopped)\b/.test(document.getElementById('replay').shadowRoot.querySelector('.status')?.className ?? ''), null, 900_000);
      const l = await p.evaluate(look);
      assert.match(l.status, /\bdone\b/, `${JSON.stringify(l.tools)}\n${await why(p, warns)}`);
      asRun(l, 'zh');
      const r = await p.evaluate(() => window.h5box.exec('ls /opt/replay'));
      assert.match(r.stdout, /人均GDP增速排名\.pptx/, r.stdout);
      assert.deepEqual(errors, []);
    });

    await step('desktop replay: at 1440x900 the column is beside the screen, on a phone held upright it is folded; no scroll bar', async () => {
      for (const [viewport, folded] of [
        [{ width: 1440, height: 900 }, false],
        [{ width: 390, height: 844 }, true],
      ]) {
        const { p } = await open({ viewport });
        await p.goto(at('?lang=zh'));
        await until(p, 'desktop drawn', () => document.documentElement.dataset.state === 'ready' && !!document.getElementById('replay').shadowRoot);
        const m = await p.evaluate(() => {
          const se = document.scrollingElement;
          const r = document.getElementById('replay').getBoundingClientRect();
          const s = document.getElementById('screen').getBoundingClientRect();
          return { scroll: [se.scrollWidth - se.clientWidth, se.scrollHeight - se.clientHeight], replay: [r.left, r.right, r.width], screen: s.right };
        });
        assert.deepEqual(m.scroll, [0, 0], JSON.stringify(m));
        assert.equal(m.replay[1], viewport.width, JSON.stringify(m));
        assert.equal(m.screen, m.replay[0], JSON.stringify(m));
        assert.equal(m.replay[2], folded ? 44 : 380, JSON.stringify(m));
      }
    });
  } finally {
    for (const c of contexts) await c.close().catch(() => {});
    await extraFirefox?.close();
    server.close();
  }
}
