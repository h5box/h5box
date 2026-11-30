// A program of the box asks for a file chooser through the session bus's portal (docs/desktop.md 选择框, docs/display.md
// 会话总线与 portal): with no handler of the embedder's, the desktop's own chooser answers it. The client is the Python
// one of tests/integration/session-bus-cases.ts (it speaks the protocol itself), started under wlwin
// (tests/programs/wlwin.c) where it needs a window of its own: `sh -c 'python3 … & exec wlwin …'` makes wlwin its
// parent, whose window is then the chooser's owner. In the page (Chinese) and in a frame on another origin (English):
// open (the program's title and button word, modal over its window, a file with a Chinese name: its URI), save as (its
// name, asked before replacing), a folder, several files, a filter changed (its index back), cancel, Request.Close and
// the client killed (the chooser goes), a second request for the window (2 at once), an embedder's handler first (no
// chooser) and the chooser again once it stops. In the page: a chooser closed before its folder was looked up, and
// a program opening and closing them in a loop, leave no chooser and no watch behind. With H5BOX_PORTAL_DEMO (the research's portal-demo.wasm, executable, rfd through
// libdbus and zbus): a file chosen and a cancel, each way, printed. With SHOTS=<directory>: the open and the save as.
// Playwright's Firefox cannot reach into a cross-origin frame: there the frame step is skipped.
import fs from 'node:fs';
import path from 'node:path';
import { linkCachedImage } from '../../integration/image-cache.ts';
import { DBUS_CLIENT_PY } from '../../integration/session-bus-cases.ts';
import { PORTAL_LIMITS } from '../../../src/display/portal.ts';
import { serveEmbedders } from '../embedders.mjs';
import { clickIn } from '../frame-focus.mjs';
import { look, setup } from './99-display-shell-picker.mjs';

const W = 1100;
const H = 720;
const SHOTS = process.env.SHOTS || '';
const DEMO = process.env.H5BOX_PORTAL_DEMO || '';
const NAME = '中文 文件#1 %?.txt';

export default async function ({ page, step: run, skip, assert, root, browserName }) {
  const apps = path.join(root, 'demo/apps');
  if (!fs.existsSync(path.join(apps, 'python3.wasm'))) return skip('file chooser through the portal', 'no python3 in demo/apps');
  const browser = page.context().browser();
  const demo = DEMO && fs.existsSync(DEMO) ? DEMO : '';
  const { image: IMAGE, cleanup: cleanupImage } = await linkCachedImage(root, 'shell-portal', {
    appsDir: apps,
    programs: ['busybox', 'python3'],
    fontCache: false,
    extra: demo ? [{ from: path.dirname(demo), to: '/opt/portal-demo' }] : [],
  });
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  const opened = [];
  const step = async (name, fn) => {
    try {
      await run(name, fn);
    } finally {
      for (const c of opened.splice(0)) await c.close().catch(() => {});
    }
  };
  const open = async (locale) => {
    const context = await browser.newContext({ viewport: { width: W, height: H + 40 }, locale });
    opened.push(context);
    const p = await context.newPage();
    p.on('pageerror', (e) => console.log(`    page error: ${e}`));
    await p.goto(pages.pageAt());
    await p.evaluate(setup, IMAGE);
    return p;
  };
  const screenOf = (p, frame) => (frame ? p.frames().find((f) => f.url().startsWith(frameUrl)) : p);
  const state = (p, frame) => screenOf(p, frame).evaluate(look);
  const until = async (p, what, test, ms = 30000) => {
    let last;
    for (const end = performance.now() + ms; performance.now() < end; await p.waitForTimeout(10)) {
      last = await test();
      if (last) return last;
    }
    throw new Error(`timed out: ${what}`);
  };
  const shows = (p, frame, what, test) =>
    until(p, what, async () => {
      const s = await state(p, frame);
      return s && test(s) ? s : null;
    }).catch(async (err) => {
      throw new Error(`${err.message}: ${JSON.stringify(await state(p, frame).catch(() => null))?.slice(0, 2000)}`);
    });
  const windows = (p) => p.evaluate(() => window.box.display.windows());
  const click = (p, at) => clickIn(p, at.x, at.y);
  const ctrlClick = async (p, at) => {
    await p.keyboard.down('Control');
    await click(p, at);
    await p.keyboard.up('Control');
  };
  const row = (x, name) => (x.pickers.length === 1 ? x.pickers[0].rows.find((r) => r.name === name) : undefined);
  /**
   * Client `id` asking (`args` of DBUS_CLIENT_PY's request): alone, or (`owner`) under a wlwin of its own, the window
   * it asks over; `twice`: two clients under the one wlwin. Its output is window.outs[id].
   */
  /**
   * The portal's bucket of choosers (PORTAL_LIMITS) as this page's requests have left it, by this step's own count (every
   * request counted, one that gets no chooser too): the next one waits until a chooser is in it, as a person's requests
   * find one. On a quick machine the tenth request of a page comes within its first second otherwise, and is answered
   * 2 ("file choosers were opened too often").
   */
  const paced = async (p) => {
    const b = (p.bucket ??= { tokens: PORTAL_LIMITS.choosers, at: performance.now() });
    const fill = () => {
      const now = performance.now();
      b.tokens = Math.min(PORTAL_LIMITS.choosers, b.tokens + (now - b.at) / PORTAL_LIMITS.chooserMs);
      b.at = now;
    };
    fill();
    if (b.tokens < 1) {
      await p.waitForTimeout(Math.ceil((1 - b.tokens) * PORTAL_LIMITS.chooserMs) + 50);
      fill();
    }
    b.tokens--;
  };
  const client = async (p, id, args, { owner = false, twice = false, program = null } = {}) => {
    // The chooser of the step before gone first: the one that comes is this request's.
    await none(p, p.frameMode, `no chooser before ${id}`);
    // Not a program that asks as fast as it can (the churn): the bucket is what stops that one.
    if (!program) for (let i = twice ? 2 : 1; i; i--) await paced(p);
    await p.evaluate(
      ([id, args, owner, twice, program]) => {
        const q = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
        const py = `/usr/bin/python3 /tmp/dbus.py request ${args.map(q).join(' ')}`;
        const [exe, argv] = program
          ? program
          : owner
            ? ['/bin/sh', ['-c', `${py} & ${twice ? `${py.replace('request', 'request title=second')} & ` : ''}exec /opt/tests/wlwin Prog prog 900 600 2060a0 /tmp/wl-${id}.log`]]
            : ['/usr/bin/python3', ['/tmp/dbus.py', 'request', ...args]];
        window.outs ??= {};
        window.outs[id] = '';
        const decoder = new TextDecoder();
        const put = (d) => (window.outs[id] += decoder.decode(d));
        window.runs ??= {};
        window.runs[id] = window.box.run(exe, argv, { onStdout: put, onStderr: put });
        Promise.resolve(window.runs[id]).catch((e) => (window.outs[id] += `[failed: ${e?.message ?? e}]\n`));
      },
      [id, args, owner, twice, program],
    );
  };
  const out = (p, id, re, what = String(re), ms = 30000) =>
    until(p, `client ${id}: ${what}`, async () => {
      const o = await p.evaluate((id) => window.outs[id], id);
      return re.test(o) ? o : null;
    }, ms).catch(async (err) => {
      throw new Error(`${err.message}: ${await p.evaluate((id) => window.outs[id], id)}`);
    });
  const response = async (p, id) => JSON.parse(/response \d+ (.*) in \d+ ms/.exec(await out(p, id, /response \d+ .* in \d+ ms/, 'its Response'))[1]);
  const code = async (p, id) => Number(/response (\d+)/.exec(await out(p, id, /response \d+ /, 'its Response'))[1]);
  /**
   * The chooser the request just made brought, once it shows `test`: the one in box.display.windows() not seen before
   * (`p.seen`), and on the page that one alone. Its window and what it shows.
   */
  const chooser = async (p, frame, what, test = (c) => c.rows.length > 0) => {
    p.seen ??= new Set();
    const w = await until(p, `${what} in windows()`, async () => {
      const all = (await windows(p)).filter((x) => x.kind === 'picker');
      return all.length === 1 && !p.seen.has(all[0].id) && all[0];
    }).catch(async (err) => {
      // What there is instead: the windows, what the clients printed, the portal's lines in the kernel log.
      const more = await p
        .evaluate(async () => ({
          windows: (await window.box.display.windows()).map((x) => `${x.id} ${x.kind} ${x.title}`),
          outs: window.outs,
          log: await window.box.exec('dmesg | grep -i portal | tail -n 6').then((r) => r.stdout, (e) => String(e)),
        }))
        .catch((e) => String(e));
      throw new Error(`${err.message}: seen ${[...p.seen]}; ${JSON.stringify(more).slice(0, 4000)}`);
    });
    p.seen.add(w.id);
    const s = await shows(p, frame, what, (x) => x.pickers.length === 1 && x.pickers[0].window === w.id && test(x.pickers[0], x));
    return { s, c: s.pickers[0], w: (await windows(p)).find((x) => x.id === w.id) ?? w };
  };
  const none = async (p, frame, what) => {
    await until(p, what, async () => !(await windows(p)).some((x) => x.kind === 'picker'));
    await shows(p, frame, `${what} (the page)`, (x) => !x.pickers.length);
  };
  const shot = async (p, name) => {
    if (!SHOTS) return;
    await until(p, 'still', () => p.evaluate(() => (document.querySelector('#screen > div') ?? document.body.lastElementChild).shadowRoot.getAnimations().every((a) => a.playState !== 'running')));
    await p.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  };
  const kill = (p, id) => p.evaluate(async (id) => window.box.kill(window.runs[id].pid, 9), id);
  /** Every wlwin and client still running ends. */
  const endAll = (p) =>
    p.evaluate(async () => {
      for (const r of Object.values(window.runs ?? {})) if (r.pid) await window.box.kill(r.pid, 9).catch(() => {});
    });

  const start = async (p, frame, lang) => {
    p.frameMode = frame;
    const movable = await p.evaluate(() => typeof Element.prototype.moveBefore === 'function');
    await p.evaluate(
      async ([url, movable, w, h, lang, client, name]) => {
        const container = window.g.container(w, h);
        const frame = url && (movable ? url : { url, parent: container });
        const box = (window.box = await window.g.boot({ ...(frame && { frame }) }));
        await box.display.enable();
        await box.createDirectory('/root/Documents/sub', { recursive: true });
        await box.writeFile(`/root/Documents/${name}`, 'one\n');
        await box.writeFile('/root/Documents/b.md', 'B\n');
        await box.writeFile('/tmp/dbus.py', client);
        // Each chooser's title as windows() first had it.
        window.firstTitle = {};
        box.display.onWindows((all) => all.forEach((x) => x.kind === 'picker' && !(x.id in window.firstTitle) && (window.firstTitle[x.id] = x.title)));
        await box.display.attach(container, { desktop: { lang } });
      },
      [frame ? frameUrl : null, movable, W, H, lang, DBUS_CLIENT_PY, NAME],
    );
  };
  const uri = (p) => `file://${p.split('/').map(encodeURIComponent).join('/')}`;
  const DOCS = 'folder=/root/Documents';

  const all = async (p, frame, zh) => {
    await start(p, frame, zh ? 'zh-CN' : 'en');
    const t = zh ? { open: '打开', save: '保存', cancel: '取消', yes: '替换' } : { open: 'Open', save: 'Save', cancel: 'Cancel', yes: 'Replace' };

    // Open, over the program's window: its title and button word; a file with a Chinese name, its URI.
    await client(p, 'open', ['title=读一个文本', 'label=_Read', 'filters', DOCS], { owner: true });
    let { c, w } = await chooser(p, frame, 'the chooser the program asked for', (c) => c.rows.some((r) => r.name === NAME));
    const owner = (await windows(p)).find((x) => x.title === 'Prog' || x.appId === 'prog');
    assert.ok(owner, JSON.stringify(await windows(p)));
    assert.deepEqual([w.title, c.label, c.accept.text, c.cancel.text, c.role, c.modal, w.focused], ['读一个文本', '读一个文本', 'Read', t.cancel, 'dialog', 'true', true]);
    assert.ok(Math.abs(w.x + w.width / 2 - (owner.x + owner.width / 2)) <= 1 && Math.abs(w.y + w.height / 2 - (owner.y + owner.height / 2)) <= 1, `over its owner: ${JSON.stringify([w, owner])}`);
    if (zh) await shot(p, 'zh-portal-open');
    await p.mouse.dblclick(row(await state(p, frame), NAME).x, row(await state(p, frame), NAME).y);
    assert.deepEqual(await response(p, 'open'), { current_filter: ['Text', [[0, '*.txt'], [1, 'text/plain']]], uris: [uri(`/root/Documents/${NAME}`)] });
    await none(p, frame, 'the chooser gone once chosen');

    // A second request for the window while one is open: 2 at once; the first one stays.
    await client(p, 'two', [DOCS], { owner: true, twice: true });
    ({ c, w } = await chooser(p, frame, 'one chooser for the window'));
    assert.equal(await code(p, 'two'), 2);
    assert.equal((await windows(p)).filter((x) => x.kind === 'picker').length, 1);
    // Cancelled (Escape): 1.
    await p.keyboard.press('Escape');
    await until(p, 'the other answered 1', async () => (await p.evaluate(() => window.outs.two)).match(/response 1 /));
    await none(p, frame, 'no chooser after Escape');

    // The client killed: its chooser goes.
    await client(p, 'killed', [DOCS]);
    await chooser(p, frame, 'the chooser of the client to kill');
    await kill(p, 'killed');
    await none(p, frame, 'the chooser gone with its client');

    // Request.Close: the chooser goes, and no Response.
    await client(p, 'close', [DOCS, 'closeon=/tmp/close-now']);
    await chooser(p, frame, 'the chooser to close');
    await p.evaluate(() => window.box.writeFile('/tmp/close-now', ''));
    await out(p, 'close', /closed: ok\nno Response: True\n/);
    await none(p, frame, 'the chooser gone with Close');

    // Save as: its name; asked before replacing; the URI of the name.
    await client(p, 'save', ['method=SaveFile', `name=${NAME}`, DOCS]);
    ({ c } = await chooser(p, frame, 'save as', (c) => c.name === NAME));
    assert.equal(c.accept.text, t.save);
    if (zh) await shot(p, 'zh-portal-save');
    await click(p, c.accept);
    let s = await shows(p, frame, 'asked to replace', (x) => x.dialog);
    await click(p, s.answers.find((a) => a.text === t.yes));
    assert.deepEqual(await response(p, 'save'), { uris: [uri(`/root/Documents/${NAME}`)] });

    // A folder: the one it is in where none is chosen.
    await client(p, 'folder', ['directory', DOCS]);
    ({ c } = await chooser(p, frame, 'a folder', (c) => c.rows.some((r) => r.name === 'sub')));
    await click(p, c.accept);
    assert.deepEqual(await response(p, 'folder'), { uris: ['file:///root/Documents'] });

    // Several files.
    await client(p, 'many', ['multiple', DOCS]);
    ({ c } = await chooser(p, frame, 'several', (c) => c.rows.some((r) => r.name === 'b.md')));
    await click(p, row(await state(p, frame), 'b.md'));
    await ctrlClick(p, row(await state(p, frame), NAME));
    s = await shows(p, frame, 'two chosen', (x) => x.pickers[0].rows.filter((r) => r.selected).length === 2);
    await click(p, s.pickers[0].accept);
    // In the view's order, which is the language's.
    assert.deepEqual((await response(p, 'many')).uris.sort(), [uri('/root/Documents/b.md'), uri(`/root/Documents/${NAME}`)].sort());

    // A filter changed: the program hears it.
    await client(p, 'filter', ['filters', 'current=0', DOCS]);
    ({ c } = await chooser(p, frame, 'the text filter', (c) => c.types?.value === '0' && !c.rows.some((r) => r.name === 'b.md')));
    assert.deepEqual(c.types.options, ['Text', 'All']);
    await screenOf(p, frame).evaluate(() => {
      const sel = (document.querySelector('#screen > div') ?? document.body.lastElementChild).shadowRoot.querySelector('.fp-foot select');
      sel.value = '1';
      sel.dispatchEvent(new Event('change'));
    });
    s = await shows(p, frame, 'all files', (x) => row(x, 'b.md'));
    await p.mouse.dblclick(row(s, 'b.md').x, row(s, 'b.md').y);
    assert.deepEqual(await response(p, 'filter'), { current_filter: ['All', [[0, '*']]], uris: [uri('/root/Documents/b.md')] });

    // No title: the chooser's own, in windows() as on its title bar from the first time it is there. A long button word:
    // one line (its words not spilling over its height), cut with an ellipsis, within the chooser. Cancel (the button): 1.
    await client(p, 'cancel', ['title=', `label=${'很长的按钮字 Long button word '.repeat(12)}`, DOCS]);
    ({ c, w } = await chooser(p, frame, 'to cancel'));
    assert.deepEqual([c.label, await p.evaluate((id) => window.firstTitle[id], w.id), w.title], [t.open, t.open, t.open]);
    const button = await screenOf(p, frame).evaluate(() => {
      const pick = (document.querySelector('#screen > div') ?? document.body.lastElementChild).shadowRoot.querySelector('.fwin.pick');
      const [accept, cancel] = pick.querySelectorAll('.fp-buttons button');
      const [a, k, r] = [accept, cancel, pick].map((e) => e.getBoundingClientRect());
      return { line: accept.scrollHeight <= accept.clientHeight && a.height === k.height, cut: accept.scrollWidth > accept.clientWidth && getComputedStyle(accept).textOverflow, within: a.left >= r.left && k.right <= r.right };
    });
    assert.deepEqual(button, { line: true, cut: 'ellipsis', within: true });
    await click(p, c.cancel);
    assert.equal(await code(p, 'cancel'), 1);

    // The embedder's handler answers first: no chooser; stopped, the chooser again.
    await p.evaluate(() => {
      window.stop = window.box.display.onFileAsk((a) => {
        window.asked = a;
        return { paths: ['/root/from handler.txt'] };
      });
    });
    await client(p, 'handler', [DOCS]);
    assert.deepEqual(await response(p, 'handler'), { uris: ['file:///root/from%20handler.txt'] });
    assert.equal((await windows(p)).some((x) => x.kind === 'picker'), false);
    await p.evaluate(() => window.stop());
    await client(p, 'after', [DOCS]);
    ({ c } = await chooser(p, frame, 'the chooser once the handler stopped'));
    await click(p, c.cancel);
    assert.equal(await code(p, 'after'), 1);
    await endAll(p);
  };

  /**
   * A chooser closed while what it starts in is still being looked up (the page's stat held back until it is gone): once
   * the answer comes, nothing of it is left. A program opening and closing choosers in a loop (churn, over 4
   * connections): the bucket refuses most (2 at once); once it is done, no chooser is left, in windows() or on the page.
   * Both: the directories the page watches (its display calls watchFiles, as they go to the box) are those of before. The
   * bucket full again, a request has its chooser.
   */
  const churn = async (p) => {
    await p.evaluate(() => {
      window.held = [];
      for (const proto of [Worker.prototype, MessagePort.prototype]) {
        const post = proto.postMessage;
        proto.postMessage = function (m, ...rest) {
          if (m?.type === 'call' && m.method === 'display' && m.args?.[0] === 'watchFiles') window.watched = JSON.stringify(m.args[1]);
          if (window.hold && m?.type === 'call' && m.method === 'display' && m.args?.[0] === 'files' && m.args[1] === 'stat') return void window.held.push(() => post.call(this, m, ...rest));
          return post.call(this, m, ...rest);
        };
      }
    });
    await start(p, false, 'en');
    const quiet = async (what) => {
      await none(p, false, what);
      // Settled: the same list for a while (the views tell it as they go).
      let last = null;
      let since = performance.now();
      return until(p, `${what}: the directories watched settled`, async () => {
        const w = await p.evaluate(() => window.watched ?? null);
        if (w !== last) [last, since] = [w, performance.now()];
        return performance.now() - since > 1000 && w !== null && w;
      });
    };
    const before = await quiet('none before');
    await p.evaluate(() => (window.hold = true));
    await client(p, 'held', [DOCS, 'closeon=/tmp/close-held']);
    await shows(p, false, 'the chooser, its folder not looked up yet', (x) => x.pickers.length === 1);
    await p.evaluate(() => window.box.writeFile('/tmp/close-held', ''));
    await out(p, 'held', /closed: ok\n/);
    await none(p, false, 'the chooser gone with Close');
    assert.ok(await p.evaluate(() => window.held.length > 0), 'a stat held back');
    await p.evaluate(() => ((window.hold = false), window.held.splice(0).forEach((f) => f())));
    assert.equal(await quiet('none once its stat is answered'), before);
    await client(p, 'churn', [], { program: ['/usr/bin/python3', ['/tmp/dbus.py', 'churn', '300', '4']] });
    await out(p, 'churn', /churned 300 in \d+ ms \(0 errors\)/, 'the churn', 120000);
    assert.equal(await quiet('none after the churn'), before);
    // A request has its chooser again once the bucket has one (2 until then).
    let id;
    for (let i = 0; ; i++) {
      id = `after${i}`;
      await client(p, id, [DOCS]);
      const got = await until(p, 'a chooser or 2', async () => ((await windows(p)).some((x) => x.kind === 'picker') ? 'open' : /response 2 /.test(await p.evaluate((id) => window.outs[id], id)) && 'refused'));
      if (got === 'open') break;
    }
    const { c } = await chooser(p, false, 'a chooser after the churn');
    await click(p, c.cancel);
    assert.equal(await code(p, id), 1);
    await endAll(p);
  };

  /** portal-demo (rfd through libdbus: open; zbus: craft-save): a file chosen, and a cancel, each. */
  const realClients = async (p) => {
    await start(p, false, 'en');
    // Where rfd starts: its working directory.
    await p.evaluate((name) => window.box.writeFile(`/tmp/${name}`, 'one\n'), NAME);
    const lines = [];
    for (const [cmd, choose] of [['open', true], ['open', false], ['craft-save', true], ['craft-save', false]]) {
      const id = `${cmd}-${choose}`;
      await client(p, id, [], { program: [`/opt/portal-demo/${path.basename(demo)}`, [cmd]] });
      const { c } = await chooser(p, false, `${cmd}'s chooser`, (c) => cmd !== 'open' || c.rows.some((r) => r.name === NAME)).catch(async (err) => {
        throw new Error(`${err.message}\n${id} printed: ${await p.evaluate((id) => window.outs[id], id)}`);
      });
      if (choose && cmd === 'open') await p.mouse.dblclick(row(await state(p, false), NAME).x, row(await state(p, false), NAME).y);
      else await click(p, choose ? c.accept : c.cancel);
      if (choose && cmd !== 'open') {
        // The name it gave may be there: replaced.
        const s = await shows(p, false, 'saved or asked', (x) => !x.pickers.length || x.dialog);
        if (s?.dialog) await click(p, s.answers.find((a) => a.text === 'Replace'));
      }
      lines.push(...(await out(p, id, new RegExp(`${cmd}: .* in \\d+ ms`))).trim().split('\n').map((l) => `${choose ? 'chosen' : 'cancelled'}: ${l}`));
      await none(p, false, `${cmd}'s chooser gone`);
    }
    console.log(`  portal-demo with the desktop's chooser:\n${lines.map((l) => `    ${l}`).join('\n')}`);
    assert.ok(lines.some((l) => l.startsWith('chosen: open: Some(') && l.includes(NAME)), lines.join('\n'));
    assert.ok(lines.some((l) => l.startsWith('cancelled: open: None')), lines.join('\n'));
  };

  try {
    await step('file chooser through the portal (page, Chinese): open over the program\'s window, save as, a folder, several, a filter, cancel, Close, killed, one a window, the handler first', async () => all(await open('zh-CN'), false, true));
    await step('file chooser through the portal: opened and closed in a loop, none is left, nor what it watched; a chooser again after', async () => churn(await open('en-US')));
    if (browserName === 'firefox') skip('file chooser through the portal (frame)', "Playwright's Firefox cannot reach into a cross-origin iframe (no evaluation, no input)");
    else await step('file chooser through the portal (frame): the same', async () => all(await open('en-US'), true, false));
    if (demo) await step('file chooser through the portal: portal-demo (rfd through libdbus, zbus), a file and a cancel', async () => realClients(await open('en-US')));
    else skip('file chooser through the portal: portal-demo', 'H5BOX_PORTAL_DEMO not given');
  } finally {
    for (const c of opened) await c.close().catch(() => {});
    await pages.close();
    cleanupImage();
  }
}
