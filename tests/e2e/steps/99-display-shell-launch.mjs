// Launches from the desktop (docs/desktop.md 外壳的桌面模式: 启动中, 再点一次), the taskbar over a fullscreen window, and the
// file windows' script asked for ahead at most 2 s after the desktop is drawn, in an empty embedding page (../embedders.mjs),
// in the page and (the first and third) in a frame on another origin. Its image is its own (the shared test image cache): the
// bundled toolbox and wlwin (tests/programs/wlwin.c), once as itself and once as a program of 1 MiB more (a custom section)
// that nothing else reads, so that its download is the test's to hold (Playwright's routes, as a slow network would) or to
// fail (as no network would). Playwright's Firefox can neither evaluate in nor send input into a cross-origin frame: there
// the steps that need it are skipped.
import fs from 'node:fs';
import path from 'node:path';
import { linkCachedImage } from '../../integration/image-cache.ts';
import { serveEmbedders } from '../embedders.mjs';
import { clickIn, pressesReach } from '../frame-focus.mjs';

const W = 1000;
const H = 680;
const IMAGE_FILES = /\.h5img(\?[^/]*)?$/;

/** wlwin with a custom section of `bytes` (zeros) at its end: the same program, its own bytes in the image. */
function padded(wasm, bytes) {
  const name = Buffer.from('h5box-test-padding');
  const leb = (n) => {
    const out = [];
    do {
      out.push((n & 0x7f) | (n > 0x7f ? 0x80 : 0));
      n >>>= 7;
    } while (n);
    return Buffer.from(out);
  };
  const payload = Buffer.concat([leb(name.length), name, Buffer.alloc(bytes)]);
  return new Uint8Array(Buffer.concat([wasm, Buffer.from([0]), leb(payload.length), payload]));
}

/** In the page: boot() with `image`, from the origin the kernel is on (the frame's, in a frame), and a fixed container. */
async function setup(image) {
  const { boot } = await import('/dist/h5box.js');
  document.body.style.margin = '0';
  window.g = {
    boot: (options = {}) => {
      const frame = typeof options.frame === 'string' ? options.frame : options.frame?.url;
      return boot({ rootfs: new URL(`/${image}`, frame ?? location.href).href, ...options });
    },
    container(w, h) {
      const d = document.createElement('div');
      d.id = 'screen';
      d.style.cssText = `position: fixed; left: 0; top: 0; width: ${w}px; height: ${h}px`;
      document.body.append(d);
      return d;
    },
  };
}

/** In the document the screen is in: the taskbar, its placeholders, the menu, the word in the corner, the desktop. */
function look() {
  const host = document.querySelector('#screen > div') ?? document.body.lastElementChild;
  const root = host?.shadowRoot;
  if (!root) return null;
  const middle = (e) => {
    const r = e.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  };
  const panel = root.querySelector('.panel');
  const toast = root.querySelector('.toast');
  return {
    panel: panel && { hidden: panel.hidden, shown: panel.getBoundingClientRect().height > 0 && getComputedStyle(panel).display !== 'none' },
    launcher: middle(root.querySelector('.launcher')),
    launching: [...root.querySelectorAll('.launching')].map((d) => ({ text: d.textContent, role: d.getAttribute('role'), flashing: d.getAnimations().length > 0 })),
    menu: [...root.querySelectorAll('[role="menuitem"]')].map((m) => ({ text: m.textContent, ...middle(m) })),
    toast: toast && !toast.hidden ? { text: toast.textContent, title: toast.title } : null,
    desk: [...root.querySelectorAll('[role="option"]')].map((i) => i.textContent),
  };
}

export default async function ({ page, step: run, skip, assert, root, browserName }) {
  const browser = page.context().browser();
  const wlwin = fs.readFileSync(path.join(root, 'tests/programs/bin/wlwin.wasm'));
  const entry = (name, exec) => ({ path: `/usr/share/applications/${name.toLowerCase()}.desktop`, data: `[Desktop Entry]\nType=Application\nName=${name}\nExec=${exec}\n`, mode: 0o644 });
  const { image: IMAGE, cleanup: cleanupImage } = await linkCachedImage(root, 'shell-launch', {
    programs: [],
    fontCache: false,
    extraEntries: [
      { path: '/opt/slow/slowwin', data: padded(wlwin, 1 << 20), mode: 0o755 },
      entry('Term', '/opt/tests/wlwin Term term 300 200 1e1e1e /tmp/term.log'),
      // Through env, as the office programs are: env starts at once (it was run before), the program it executes downloads.
      entry('Slow', 'env /opt/slow/slowwin Slow slow 300 200 2e2e2e /tmp/slow.log'),
      entry('Direct', '/opt/slow/slowwin Direct direct 300 200 3e3e3e'),
      entry('Broken', '/opt/none/here'),
    ],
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
  const open = async ({ lang = 'en-US', clock = false, init } = {}) => {
    const context = await browser.newContext({ viewport: { width: W, height: H + 40 }, locale: lang });
    opened.push(context);
    if (clock) await context.clock.install();
    if (init) await context.addInitScript(init);
    const p = await context.newPage();
    p.on('pageerror', (e) => console.log(`    page error: ${e}`));
    await p.goto(pages.pageAt());
    await p.evaluate(setup, IMAGE);
    return p;
  };
  const screenOf = (p, frame) => (frame ? p.frames().find((f) => f.url().startsWith(frameUrl)) : p);
  const state = (p, frame) => screenOf(p, frame).evaluate(look);
  const until = async (p, what, test, ms = 20000) => {
    let last;
    for (const end = performance.now() + ms; performance.now() < end; await p.waitForTimeout(8)) {
      last = await test();
      if (last) return last;
    }
    throw new Error(`timed out: ${what}`);
  };
  const shows = (p, frame, what, test, ms) =>
    until(p, what, async () => {
      const s = await state(p, frame);
      return s && test(s) ? s : null;
    }, ms).catch(async (err) => {
      throw new Error(`${err.message}: ${JSON.stringify(await state(p, frame).catch(() => null))?.slice(0, 2500)}`);
    });
  const windows = (p) => p.evaluate(() => window.box.display.windows());
  const click = (p, at) => clickIn(p, at.x, at.y);
  /** How many processes run `program` (as their program, or as what env is to execute). */
  const running = async (p, program) => (await p.evaluate(() => window.box.processes())).filter((x) => x.argv.includes(program)).length;
  /** boot(), enable(), attach() with the desktop (`lang`); a program of the toolbox run (env is at hand from then on). */
  const start = async (p, frame, lang = 'en') => {
    const movable = await p.evaluate(() => typeof Element.prototype.moveBefore === 'function');
    await p.evaluate(
      async ([url, movable, w, h, lang]) => {
        const container = window.g.container(w, h);
        const frame = url && (movable ? url : { url, parent: container });
        const box = (window.box = await window.g.boot({ ...(frame && { frame }) }));
        await box.display.enable();
        await box.display.attach(container, { desktop: { lang } });
        await box.exec('env true');
      },
      [frame ? frameUrl : null, movable, W, H, lang],
    );
    // The registry has them (it settles first: launching before that is ENOENT).
    await until(p, 'the applications', async () => (await p.evaluate(() => window.box.display.apps())).some((a) => a.id === 'broken.desktop'));
    const s = screenOf(p, frame);
    if (frame && s && browserName !== 'firefox') pressesReach(p, () => screenOf(p, frame));
  };
  const reachable = (p, frame) => !!screenOf(p, frame) && !(frame && browserName === 'firefox');
  const UNREACHABLE = "Playwright's Firefox cannot reach into a cross-origin iframe (no evaluation, no input)";
  /** The launcher's menu opened by a click, and `name` in it chosen: by a click, or by the keys (down to it, Enter). */
  const choose = async (p, frame, name, keys = false) => {
    let s = await state(p, frame);
    if (keys) {
      await screenOf(p, frame).evaluate(() => ((document.querySelector('#screen > div') ?? document.body.lastElementChild).shadowRoot.querySelector('.launcher').focus()));
      await p.keyboard.press('ArrowDown');
    } else await click(p, s.launcher);
    s = await shows(p, frame, "the launcher's menu", (x) => x.menu.some((m) => m.text === name));
    if (!keys) return click(p, s.menu.find((m) => m.text === name));
    for (let i = s.menu.findIndex((m) => m.text === name); i > 0; i--) await p.keyboard.press('ArrowDown');
    await p.keyboard.press('Enter');
  };

  /**
   * Starting while its program downloads (held here: a slow network), for as long as that takes; chosen again meanwhile, by
   * a click and by the keys: no second one, its placeholder shown up; once its window is there, another is another window.
   */
  const slow = async (p, frame, label) => {
    await start(p, frame);
    if (!reachable(p, frame)) return skip(`launch (${label}): one at a time while it downloads`, UNREACHABLE);
    let letGo;
    const held = new Promise((r) => (letGo = r));
    let asked = 0;
    await p.context().route(IMAGE_FILES, async (route) => {
      asked++;
      await held;
      // (Let go of by unroute() too, which may come first.)
      return route.continue().catch(() => {});
    });
    try {
      await choose(p, frame, 'Slow');
      let s = await shows(p, frame, 'starting', (x) => x.launching.length === 1);
      assert.deepEqual(s.launching, [{ text: 'Starting Slow…', role: 'status', flashing: false }]);
      await until(p, 'its program asked for (held)', async () => asked > 0);
      await choose(p, frame, 'Slow');
      s = await shows(p, frame, 'shown up', (x) => x.launching.length === 1 && x.launching[0].flashing);
      await shows(p, frame, 'still', (x) => !x.launching[0].flashing);
      await choose(p, frame, 'Slow', true);
      s = await shows(p, frame, 'shown up again', (x) => x.launching.length === 1 && x.launching[0].flashing);
      assert.equal(await running(p, '/opt/slow/slowwin'), 1, 'one of it');
    } finally {
      letGo();
      await p.context().unroute(IMAGE_FILES);
    }
    await until(p, "Slow's window", async () => (await windows(p)).filter((w) => w.app === 'slow.desktop').length === 1, 30000);
    await shows(p, frame, 'started', (x) => x.launching.length === 0);
    // Its window there: another is another (Slow is no SingleMainWindow application).
    await choose(p, frame, 'Slow');
    await until(p, "Slow's second window", async () => (await windows(p)).filter((w) => w.app === 'slow.desktop').length === 2, 30000);
    assert.equal(await running(p, '/opt/slow/slowwin'), 2);
    await p.evaluate(() => window.box.shutdown());
  };

  /** No network for what is not downloaded yet: it cannot be downloaded, said so (in Chinese here), the kernel's words in the title; another failure is "cannot open". */
  const offline = async (p, label) => {
    await start(p, false, 'zh-CN');
    await p.context().route(IMAGE_FILES, (route) => route.abort('internetdisconnected'));
    const said = [];
    p.on('console', (m) => m.type() === 'warning' && said.push(m.text()));
    try {
      // env, which runs, cannot execute it: it quits, and the display knows why.
      await choose(p, false, 'Slow');
      let s = await shows(p, false, 'Slow: no network', (x) => !!x.toast, 30000);
      assert.equal(s.toast.text, '“Slow”下载不下来，检查网络后再试');
      // What env said (stderr's last line), in the title.
      assert.match(s.toast.title, /^env: .*slowwin: Input\/output error$/);
      await shows(p, false, 'no longer starting', (x) => x.launching.length === 0);
      await p.evaluate(() => (document.querySelector('#screen > div').shadowRoot.querySelector('.toast').hidden = true));
      // Started itself: launch() fails.
      await choose(p, false, 'Direct');
      s = await shows(p, false, 'Direct: no network', (x) => !!x.toast, 30000);
      assert.deepEqual([s.toast.text, /^EIO: cannot fetch /.test(s.toast.title)], ['“Direct”下载不下来，检查网络后再试', true]);
      await p.evaluate(() => (document.querySelector('#screen > div').shadowRoot.querySelector('.toast').hidden = true));
    } finally {
      await p.context().unroute(IMAGE_FILES);
    }
    await choose(p, false, 'Broken');
    const s = await shows(p, false, 'Broken: cannot open', (x) => !!x.toast);
    assert.deepEqual([s.toast.text, /^ENOENT: .*\/opt\/none\/here/.test(s.toast.title)], ['打不开“Broken”', true]);
    assert.ok(said.some((t) => /ENOENT: .*\/opt\/none\/here/.test(t)) && said.some((t) => /^direct\.desktop: EIO: cannot fetch /.test(t)), `the console: ${JSON.stringify(said)}`);
    console.log(`  (${label}) offline: said in words, the kernel's in the title`);
    await p.evaluate(() => window.box.shutdown());
  };

  /** The taskbar is not drawn over the top window while it has the keyboard and is fullscreen; it is back once another is on top, or it leaves fullscreen. */
  const fullscreen = async (p, frame, label) => {
    await start(p, frame);
    if (!reachable(p, frame)) return skip(`taskbar (${label}): not over a fullscreen window`, UNREACHABLE);
    const terms = async (n) => until(p, `${n} windows of Term`, async () => {
      const list = (await windows(p)).filter((w) => w.app === 'term.desktop');
      return list.length === n && list;
    }, 30000);
    await p.evaluate(() => window.box.display.launch('term.desktop'));
    const [a] = await terms(1);
    await p.evaluate(() => window.box.display.launch('term.desktop'));
    const b = (await terms(2)).find((w) => w.id !== a.id);
    const update = (id, change) => p.evaluate(([id, change]) => window.box.display.update(id, change), [id, change]);
    const win = async (id, test, what) => until(p, what, async () => (await windows(p)).find((w) => w.id === id && test(w)));
    await update(b.id, { focused: true });
    await win(b.id, (w) => w.focused, 'b focused');
    await shows(p, frame, 'the taskbar', (x) => x.panel.shown);
    await update(b.id, { state: 'fullscreen' });
    await win(b.id, (w) => w.state === 'fullscreen' && w.focused, 'b fullscreen');
    await shows(p, frame, 'no taskbar over b fullscreen', (x) => x.panel.hidden && !x.panel.shown);
    // Another on top (and with the keyboard): the taskbar is back; b again: gone again.
    await update(a.id, { focused: true });
    await win(a.id, (w) => w.focused, 'a focused');
    await shows(p, frame, 'the taskbar over a', (x) => !x.panel.hidden && x.panel.shown);
    await update(b.id, { focused: true });
    await win(b.id, (w) => w.focused, 'b focused again');
    await shows(p, frame, 'no taskbar over b again', (x) => x.panel.hidden);
    // b leaves fullscreen: back.
    await update(b.id, { state: 'normal' });
    await win(b.id, (w) => w.state === 'normal', 'b normal');
    await shows(p, frame, 'the taskbar once b is not fullscreen', (x) => !x.panel.hidden && x.panel.shown);
    await p.evaluate(() => window.box.shutdown());
  };

  try {
    await step('launch (page): starting while its program downloads; chosen again: no second one, its placeholder shown up', async () => {
      await slow(await open(), false, 'page');
    });
    await step('launch (frame): starting while its program downloads; chosen again: no second one, its placeholder shown up', async () => {
      const p = await open();
      await slow(p, true, 'frame');
    });
    await step('launch (page, zh-CN): no network for a program not downloaded yet, said so; another failure: cannot open', async () => {
      await offline(await open({ lang: 'zh-CN' }), 'page');
    });
    await step('taskbar (page): not over the top window fullscreen with the keyboard; back once another is on top or it leaves fullscreen', async () => {
      await fullscreen(await open(), false, 'page');
    });
    await step('taskbar (frame): not over the top window fullscreen with the keyboard; back once another is on top or it leaves fullscreen', async () => {
      await fullscreen(await open(), true, 'frame');
    });
    await step("preload (page): the page never idle, the file windows' script is asked for 2 s after the desktop is drawn", async () => {
      // Idle time never comes: what requestIdleCallback has the page do then, at its timeout, on the page's (the test's) clock.
      const p = await open({
        clock: true,
        init: () => {
          window.idleAsked = [];
          window.requestIdleCallback = (fn, options) => {
            window.idleAsked.push({ at: performance.now(), timeout: options?.timeout });
            return setTimeout(() => fn({ didTimeout: true, timeRemaining: () => 0 }), options?.timeout ?? 2 ** 31 - 1);
          };
        },
      });
      // (The faked clock fakes performance too, whose entries are none: the requests tell.)
      const script = [];
      p.on('request', (r) => /\/desktop\.files\.js(\?|$)/.test(r.url()) && script.push(r.url()));
      await p.context().clock.pauseAt((await p.evaluate(() => Date.now())) + 1000); // wall clock: the page's own, faked: where it stops
      const booting = start(p, false);
      // The page's timers run only as the test moves its clock: a frame at a time until the desktop is drawn and asks.
      for (const end = performance.now() + 30000; !(await p.evaluate(() => window.idleAsked.length)); await p.context().clock.runFor(16)) {
        if (performance.now() > end) throw new Error('the desktop never asked for idle time');
      }
      await booting;
      const [{ at, timeout }] = await p.evaluate(() => window.idleAsked);
      assert.equal(timeout, 2000);
      const left = at + 2000 - (await p.evaluate(() => performance.now()));
      assert.ok(left > 0, `${left} ms left`);
      await p.context().clock.runFor(left - 1);
      await p.evaluate(() => window.box.exec('true'));
      assert.deepEqual(script, [], 'not before 2 s');
      await p.context().clock.runFor(1);
      await until(p, 'asked for at 2 s', async () => script.length === 1);
      // (Shutting down waits on the page's timers.)
      await p.context().clock.resume();
      await p.evaluate(() => window.box.shutdown());
    });
  } finally {
    await pages.close();
    cleanupImage();
  }
}
