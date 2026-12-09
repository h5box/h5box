// The desktop tools (src/agent/desktop.ts, dist/agent.js) on a display attached to a page (docs/agent.md 桌面工具,
// docs/display.md 输入的来源与仲裁, 操作提示), in an empty embedding page (../embedders.mjs) and in a frame on another
// origin. An output of 1600 x 1000 is more than a screenshot gives (1356 x 847): the agent clicks the C client's
// window (wl-client) where the scaled picture shows it, and the click lands there. Playwright's real mouse held: the
// agent's input is refused; let go, it waits out the quiet time, then goes on; the agent holding a button when the
// user moves: the button goes up first, and the agent's next call is told the user took over; a click on the shell's
// panel counts as the user's too, and with the desktop mode a press or a key on the launcher (focus put there is not).
// The container resized under the agent's picture: its click is refused, and lands after a new screenshot. The notice
// is in the screen's shadow root while the agent operates, its mark at the agent's pointer, and goes after the idle time. With
// H5BOX_SHOTS=<directory>, a picture of the page with the notice is kept there. The notice is checked in pictures of the
// page too (its orange at the top and at the mark), and in the screen's document where Playwright reaches it. Playwright's
// Firefox sends no mouse events into a cross-origin iframe, nor reaches into its document: there, the steps with the
// real mouse are skipped in the frame, and the notice is seen in pictures alone, with the reasons.
import { serveEmbedders } from '../embedders.mjs';

/** In the page: boot() with the demo's image, a fixed container, the agent module, the notice in the screen's shadow root. */
async function setup() {
  const { boot } = await import('/dist/h5box.js');
  window.agent = await import('/dist/agent.js');
  document.body.style.margin = '0';
  window.g = {
    boot: (options = {}) => boot({ rootfs: '/demo/rootfs.h5img', ...options }),
    container(w, h) {
      let d = document.getElementById('screen');
      if (!d) {
        d = document.createElement('div');
        d.id = 'screen';
        document.body.append(d);
      }
      d.style.cssText = `position: fixed; left: 0; top: 0; width: ${w}px; height: ${h}px`;
      return d;
    },
    tool: (name, args) => window.agent.runTool(window.kit, name, args),
    /** What a job printed so far (the agent's run starts programs as jobs). */
    printed: async (job) => {
      const r = await window.kit.jobs.read(job);
      window.g.outs[job] = (window.g.outs[job] ?? '') + r.stdout + r.stderr;
      return window.g.outs[job];
    },
    outs: {},
  };
}

/** The notice in the screen's shadow root of `doc` (this document, or the frame's): shown, its text, its mark's place. */
function notice() {
  const host = [...document.querySelectorAll('body *')].find((e) => e.shadowRoot?.querySelector('.screen'));
  if (!host) return { screen: false };
  const layer = host.shadowRoot.querySelector('.agent');
  if (!layer) return { made: false };
  const mark = layer.querySelector('.pointer');
  return { made: true, shown: !layer.hidden, text: layer.querySelector('.notice').textContent, mark: mark.hidden ? null : mark.style.transform };
}

export default async function ({ page, step, assert, has, root, browserName }) {
  if (!(await has('/usr/bin/wl-client'))) return;
  const browser = page.context().browser();
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  const opened = [];
  const open = async () => {
    const context = await browser.newContext({ viewport: { width: 1700, height: 1100 }, locale: 'zh-CN' });
    opened.push(context);
    const p = await context.newPage();
    await p.goto(pages.pageAt());
    await p.evaluate(setup);
    return p;
  };
  /** The document the screen is in: the page's, or the frame's (null where Playwright does not reach it: its Firefox, a cross-origin frame). */
  const docOf = (p, where) => (where === 'page' ? p.mainFrame() : (p.frames().find((f) => f.url().includes('/dist/frame.html')) ?? null));
  /**
   * The notice's orange (#f0a020) in a picture of the page: pixels of it in the band at the top middle (the notice), and
   * around (x, y), CSS pixels (the agent's mark). What shows, wherever the screen is.
   */
  const orange = (p, x, y) =>
    p.screenshot().then((png) =>
      p.evaluate(
        async ([b64, x, y]) => {
          const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type: 'image/png' }));
          const g = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d', { willReadFrequently: true });
          g.drawImage(bitmap, 0, 0);
          const count = (x0, y0, w, h) => {
            const d = g.getImageData(x0, y0, w, h).data;
            let n = 0;
            for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i] - 240) < 30 && Math.abs(d[i + 1] - 160) < 30 && Math.abs(d[i + 2] - 32) < 40) n++;
            return n;
          };
          return { top: count(600, 0, 400, 40), mark: count(Math.round(x) - 15, Math.round(y) - 15, 30, 30) };
        },
        [png.toString('base64'), x, y],
      ),
    );
  const tool = (p, name, args) => p.evaluate(([n, a]) => window.g.tool(n, a), [name, args]);
  /**
   * Until the display has heard the user's last input (operator() passes `test`). The screen sends it on a port of its
   * own, the agent's calls go in the kernel worker's messages: Firefox may deliver the port's message after round trips
   * the page began later (docs/testing.md), and the agent's next call would come first.
   */
  const untilHeard = async (p, test, what) => {
    let o;
    for (const end = performance.now() + 10000; !test((o = await p.evaluate(() => window.box.display.operator()))) && performance.now() < end; ) await p.waitForTimeout(10);
    assert.ok(test(o), `${what}: ${JSON.stringify(o)}`);
  };
  const until = async (p, job, pattern, ms = 30000) => {
    let text = '';
    for (const end = performance.now() + ms; performance.now() < end; await p.waitForTimeout(25)) if (pattern.test((text = await p.evaluate((j) => window.g.printed(j), job)))) return text;
    throw new Error(`timed out waiting for ${pattern}; the program printed:\n${text}`);
  };
  const quietMs = 1500;
  const idleMs = 4000;

  /** The steps for a box on page `p` (in a frame or not): the client, the scaled click, the user first, the notice. */
  const desktop = async (p, where, realMouse) => {
    const run = await tool(p, 'desktop_manage', { action: 'run', command: 'wl-client agent org.example.agent 200 120 ffff00' });
    assert.equal(run.isError, false, run.content);
    const job = Number(/job (\d+)/.exec(run.content)[1]);
    await until(p, job, /^mapped$/m);
    const shot = await tool(p, 'desktop_look', { action: 'screenshot' });
    const img = shot.images[0];
    assert.deepEqual([img.width, img.height], [1356, 847], `${where}: the 1600 x 1000 output scaled to fit`);
    const w = (await p.evaluate(() => window.box.display.windows()))[0];
    const k = 1356 / 1600;
    // Where the picture shows the window's middle, in the picture's pixels.
    const [x, y] = [Math.floor((w.x + 100) * k), Math.floor((w.y + 60) * k)];
    const click = await tool(p, 'desktop_input', { actions: [{ type: 'click', x, y }] });
    assert.match(click.content, /^Done: clicked at /, click.content);
    // The notice, at once (the idle time runs from the click): shown, in Chinese (the browser's language), its mark at the agent's pointer.
    const found = docOf(p, where);
    const n1 = found ? await found.evaluate(notice) : { screen: false };
    const doc = n1.screen === false ? null : found;
    if (doc) {
      assert.deepEqual([n1.made, n1.shown, n1.text], [true, true, 'Agent 正在操作'], `${where}: the notice`);
      assert.match(n1.mark ?? '', /^translate\(\d+(\.\d+)?px, \d+(\.\d+)?px\)$/);
    } else if (where === 'page') assert.fail('the page has no screen');
    else console.log(`  the notice in the frame read from pictures of the page alone: Playwright's ${browserName} does not reach into the cross-origin frame's document`);
    const shown = await orange(p, w.x + 100, w.y + 60);
    assert.ok(shown.top > 20 && shown.mark > 10, `${where}: the notice and the mark in the page's picture: ${JSON.stringify(shown)}`);
    if (process.env.H5BOX_SHOTS) await p.screenshot({ path: `${process.env.H5BOX_SHOTS}/agent-notice-${where}-${browserName}.png` });
    // The client hears it at its own place of that pixel's middle: within a pixel of its middle.
    const heard = await until(p, job, /pointer (?:motion|enter) [\d.]+ [\d.]+\nbutton 272 1\nbutton 272 0/m);
    const [, hx, hy] = /pointer (?:motion|enter) ([\d.]+) ([\d.]+)\nbutton 272 1\nbutton 272 0/m.exec(heard);
    assert.ok(Math.abs(Number(hx) - 100) <= 1.5 && Math.abs(Number(hy) - 60) <= 1.5, `${where}: the click is at ${hx}, ${hy} of the window, not its middle (100, 60)`);
    let gone = await orange(p, w.x + 100, w.y + 60);
    for (const end = performance.now() + idleMs + 3000; (gone.top || gone.mark) && performance.now() < end; gone = await orange(p, w.x + 100, w.y + 60)) await p.waitForTimeout(100);
    assert.deepEqual(gone, { top: 0, mark: 0 }, `${where}: the notice goes after the idle time`);
    if (doc) assert.equal((await doc.evaluate(notice)).shown, false, `${where}: the notice is hidden`);
    if (!realMouse) return;

    // The user holds the real mouse button: the agent's input is refused, nothing of it reaches the client.
    const cx = w.x + 20;
    const cy = w.y + 20;
    await p.mouse.move(cx, cy);
    await p.mouse.down();
    await until(p, job, /button 272 1\n?$/);
    const held = await tool(p, 'desktop_input', { actions: [{ type: 'key', keys: 'a' }] });
    assert.deepEqual([held.isError, /holding a key or button/.test(held.content)], [true, true], held.content);
    await p.mouse.up();
    await untilHeard(p, (o) => !o.holding, `${where}: the user let go`);
    const up = performance.now();
    const quiet = await tool(p, 'desktop_input', { actions: [{ type: 'key', keys: 'a' }] });
    assert.match(quiet.content, /used it just now/, `${where}: within the quiet time, ${Math.round(performance.now() - up)} ms after the user let go the agent was told: ${quiet.content}`);
    assert.doesNotMatch(await p.evaluate((j) => window.g.printed(j), job), /key 30 1/, 'no key of the agent\'s');
    await p.waitForTimeout(quietMs + 100);
    const after = await tool(p, 'desktop_input', { actions: [{ type: 'key', keys: 'a' }] });
    assert.equal(after.isError, false, after.content);
    await until(p, job, /key 30 1\nkey 30 0/);

    // The agent holds the button; the user moves the mouse: the agent's button comes up first, then the user's move.
    const down = await tool(p, 'desktop_input', { actions: [{ type: 'mouse_down', x, y }] });
    assert.equal(down.isError, false, down.content);
    await until(p, job, /button 272 1\n?$/);
    await p.mouse.move(cx + 10, cy + 10);
    const order = await until(p, job, /button 272 1\nbutton 272 0\npointer motion 30\.0 30\.0/);
    assert.ok(order, `${where}: released before the user's move`);
    assert.equal((await p.evaluate(() => window.box.display.operator())).who, 'user', `${where}: the user operates`);
    const told = await tool(p, 'desktop_input', { actions: [{ type: 'mouse_up' }] });
    assert.match(told.content, /The user took over the desktop while you held keys or buttons down: they were released for you/, told.content);
    await p.waitForTimeout(quietMs + 100);
    return { job, w };
  };

  try {
    await step('agent desktop on a page: a scaled screenshot clicked where it shows, the user first, the notice', async () => {
      const p = await open();
      const appsReqs = [];
      p.on('request', (req) => { if (/\/display\.apps\.js(?:\?|$)/.test(req.url())) appsReqs.push(req.url()); });
      await p.evaluate(async ([quietMs, idleMs]) => {
        window.box = await window.g.boot();
        await window.box.display.enable();
        await window.box.display.attach(window.g.container(1600, 1000), { agent: { quietMs, idleMs } });
        window.kit = new window.agent.AgentToolkit(window.box, { desktop: true });
      }, [quietMs, idleMs]);
      // Non-desktop page (shell: true, desktop: false): display.apps.js is not fetched.
      assert.equal(appsReqs.length, 0, 'non-desktop attach makes 0 requests for display.apps.js');
      const { job } = await desktop(p, 'page', true);
      // The shell's buttons are the user's too: a click on the panel starts the quiet time.
      const task = p.locator('.panel button').first();
      await task.click();
      await untilHeard(p, (o) => o.who === 'user', "the panel's button is the user's");
      const panel = await tool(p, 'desktop_input', { actions: [{ type: 'key', keys: 'a' }] });
      assert.match(panel.content, /used it just now/, 'after the panel\'s button');
      // The button of the window that has the keyboard minimizes it (99-display-shell-keys): a second click shows it again, where it was.
      const shown = async () => (await p.evaluate(() => window.box.display.windows()))[0]?.state !== 'minimized';
      if (!(await shown())) await task.click();
      for (const end = performance.now() + 10000; !(await shown()) && performance.now() < end; ) await p.waitForTimeout(50);
      assert.ok(await shown(), "the window's button shows it again");
      await p.waitForTimeout(quietMs + 100);
      // The output changes under the agent's picture (the container is resized): its click is refused, not made elsewhere.
      await p.evaluate(() => window.g.container(1500, 1000));
      for (const end = performance.now() + 10000; (await p.evaluate(() => window.box.display.info())).width !== 1500 && performance.now() < end; ) await p.waitForTimeout(50);
      const stale = await tool(p, 'desktop_input', { actions: [{ type: 'click', x: 100, y: 100 }] });
      assert.match(stale.content, /^The screen changed since you last looked \(its size or scale\)/, stale.content);
      assert.equal(stale.isError, true);
      const again = await tool(p, 'desktop_look', { action: 'screenshot' });
      assert.deepEqual([again.images[0].width, again.images[0].height], [1313, 875], 'the 1500 x 1000 output scaled to fit');
      const w2 = (await p.evaluate(() => window.box.display.windows()))[0];
      const k2 = 1313 / 1500;
      const before = (await p.evaluate((j) => window.g.printed(j), job)).length;
      const hit = await tool(p, 'desktop_input', { actions: [{ type: 'click', x: Math.floor((w2.x + 50) * k2), y: Math.floor((w2.y + 30) * k2) }] });
      assert.equal(hit.isError, false, hit.content);
      const click = /pointer (?:motion|enter) ([\d.]+) ([\d.]+)\nbutton 272 1\nbutton 272 0/;
      let late = '';
      for (const end = performance.now() + 30000; !click.test(late) && performance.now() < end; await p.waitForTimeout(25)) late = (await p.evaluate((j) => window.g.printed(j), job)).slice(before);
      const [, lx, ly] = click.exec(late) ?? [late, NaN, NaN];
      assert.ok(Math.abs(Number(lx) - 50) <= 1.5 && Math.abs(Number(ly) - 30) <= 1.5, `after a new screenshot the click is at ${lx}, ${ly}, not 50, 30`);
      // Turned off: no notice made, the rules as before.
      await p.evaluate(async () => {
        await window.box.display.detach();
        await window.box.display.attach(window.g.container(1600, 1000), { agent: { notice: false } });
      });
      await tool(p, 'desktop_look', { action: 'windows' });
      const moved = await tool(p, 'desktop_input', { actions: [{ type: 'move', x: 5, y: 5 }] });
      assert.equal(moved.isError, false, moved.content);
      assert.equal((await p.evaluate(notice)).made, false, 'notice: false makes none');
      await p.evaluate(() => window.box.shutdown());
    });

    await step('agent desktop with the desktop mode: a press or a key on the taskbar is the user\'s input, the notice goes', async () => {
      const p = await open();
      const appsReqs = [];
      p.on('request', (req) => { if (/\/display\.apps\.js(?:\?|$)/.test(req.url())) appsReqs.push(req.url()); });
      await p.evaluate(async ([quietMs, idleMs]) => {
        window.box = await window.g.boot();
        await window.box.display.enable();
        await window.box.display.attach(window.g.container(1600, 1000), { desktop: true, agent: { quietMs, idleMs } });
        window.kit = new window.agent.AgentToolkit(window.box, { desktop: true });
      }, [quietMs, idleMs]);
      // Desktop mode loads display.apps.js on demand and lists applications cleanly.
      const deskApps = await p.evaluate(() => window.box.display.apps());
      assert.ok(Array.isArray(deskApps), 'desktop mode lists apps via lazy display.apps.js');
      assert.ok(appsReqs.length >= 1, `desktop mode fetches display.apps.js on demand, got ${appsReqs.length}`);
      await tool(p, 'desktop_look', { action: 'windows' });
      const move = async (x) => {
        const r = await tool(p, 'desktop_input', { actions: [{ type: 'move', x, y: 300 }] });
        assert.equal(r.isError, false, r.content);
        assert.deepEqual([(await p.evaluate(() => window.box.display.operator())).who, (await p.evaluate(notice)).shown], ['agent', true], 'the agent operates, the notice shows');
      };
      await move(300);
      // The launcher's button takes its press (the screen does not see it): still the user's, the notice goes at once.
      await p.locator('.launcher').click();
      // Its menu by what it is to a screen reader (a menu named as the launcher is), not by a class of its look.
      const named = await p.locator('.launcher').getAttribute('aria-label');
      assert.equal(await p.getByRole('menu', { name: named, exact: true }).isVisible(), true, 'the launcher opened its menu');
      await untilHeard(p, (o) => o.who === 'user', "a press on the launcher is the user's");
      assert.equal((await p.evaluate(notice)).shown, false, 'the notice goes when the user presses the launcher');
      const pressed = await tool(p, 'desktop_input', { actions: [{ type: 'key', keys: 'a' }] });
      assert.match(pressed.content, /used it just now/, 'after a press on the launcher');
      await p.keyboard.press('Escape');
      await p.waitForTimeout(quietMs + 100);
      // Focus put on the launcher is no input; a key there is.
      await p.locator('.launcher').focus();
      await move(320);
      await p.keyboard.press('ArrowDown');
      await untilHeard(p, (o) => o.who === 'user', "a key on the launcher is the user's");
      const keyed = await tool(p, 'desktop_input', { actions: [{ type: 'key', keys: 'a' }] });
      assert.match(keyed.content, /used it just now/, 'after a key on the launcher');
      // A click with no press or key before it (assistive technology activates buttons so) is the user's too.
      await p.keyboard.press('Escape');
      await p.waitForTimeout(quietMs + 100);
      await move(340);
      await p.locator('.launcher').dispatchEvent('click');
      await untilHeard(p, (o) => o.who === 'user', "a click alone on the launcher is the user's");
      await p.evaluate(() => window.box.shutdown());
    });

    await step('agent desktop in a frame on another origin: the same, the notice in the frame\'s document', async () => {
      const p = await open();
      const movable = await p.evaluate(() => typeof Element.prototype.moveBefore === 'function');
      await p.evaluate(async ([url, movable, quietMs, idleMs]) => {
        const frame = movable ? url : { url, parent: window.g.container(1600, 1000) };
        window.box = await window.g.boot({ frame, rootfs: new URL('/demo/rootfs.h5img', url).href });
        await window.box.display.enable();
        await window.box.display.attach(window.g.container(1600, 1000), { agent: { quietMs, idleMs } });
        window.kit = new window.agent.AgentToolkit(window.box, { desktop: true });
      }, [frameUrl, movable, quietMs, idleMs]);
      if (browserName === 'firefox') console.log("  the real mouse in the frame not tried: Playwright's Firefox sends no mouse events into a cross-origin iframe");
      await desktop(p, 'frame', browserName !== 'firefox');
      await p.evaluate(() => window.box.shutdown());
    });

    await step("agent handoff 'pause': sticky pause past quietMs, 0 ms resume, webwin no self-pause & click pause, cross-origin frame", async () => {
      // 1) Direct page: sticky pause, < 8 px jitter guard, refusal past quietMs, 0 ms resume, and webwin focus handoff.
      const p = await open();
      const appsReqs = [];
      p.on('request', (req) => { if (/\/display\.apps\.js(?:\?|$)/.test(req.url())) appsReqs.push(req.url()); });
      await p.evaluate(async () => {
        window.box = await window.g.boot();
        await window.box.display.enable();
        await window.box.display.attach(window.g.container(1600, 1000), {
          web: { links: () => true },
          agent: { handoff: 'pause', quietMs: 400, idleMs: 4000 },
        });
        window.kit = new window.agent.AgentToolkit(window.box, { desktop: true });
      });
      assert.equal(appsReqs.length, 0, 'handoff pause page with shell: true fetches 0 display.apps.js');

      const run = await tool(p, 'desktop_manage', { action: 'run', command: 'wl-client handoff org.example.handoff 220 140 00ff00' });
      assert.equal(run.isError, false, run.content);
      const job = Number(/job (\d+)/.exec(run.content)[1]);
      await until(p, job, /^mapped$/m);
      const w = (await p.evaluate(() => window.box.display.windows()))[0];
      await tool(p, 'desktop_look', { action: 'screenshot' });

      // Agent clicks window -> who === 'agent', not paused.
      const moveOk = await p.evaluate(async ([x, y]) => {
        await window.box.display.input([{ type: 'pointer', x, y }], { source: 'agent' });
        return window.box.display.operator();
      }, [w.x + 100, w.y + 60]);
      assert.equal(moveOk.who, 'agent');
      assert.equal(moveOk.paused, undefined);

      // < 8 px pointer jitter does not pause.
      await p.mouse.move(w.x + 20, w.y + 20);
      await p.mouse.move(w.x + 25, w.y + 20);
      await p.waitForTimeout(80);
      const afterJitter = await p.evaluate(() => window.box.display.operator());
      assert.equal(afterJitter.paused, undefined, '< 8 px jitter must not pause');

      // Real user click triggers sticky pause immediately.
      await p.mouse.click(w.x + 25, w.y + 20);
      await untilHeard(p, (o) => o.paused === true && o.pausedBy === 'user', 'click triggers sticky pause');

      // Wait 2.5 s (past quietMs = 400 ms and default 2000 ms): agent input/update/launch/writeClipboard still refused ECANCELED.
      await p.waitForTimeout(2500);
      const stillPaused = await p.evaluate(() => window.box.display.operator());
      assert.deepEqual([stillPaused.who, stillPaused.paused, stillPaused.pausedBy], [null, true, 'user']);

      const refusedInput = await tool(p, 'desktop_input', { actions: [{ type: 'key', keys: 'a' }] });
      assert.equal(refusedInput.isError, true);
      assert.match(refusedInput.content, /^\[PAUSED_BY_USER\]/, refusedInput.content);

      const codes = await p.evaluate(async (wid) => {
        const codeOf = (pr) => pr.then(() => 'ok', (e) => e.code ?? String(e));
        const input = await codeOf(window.box.display.input([{ type: 'key', key: 'KeyA', pressed: true }], { source: 'agent' }));
        const update = await codeOf(window.box.display.update(wid, { focused: true }, { source: 'agent' }));
        const launch = await codeOf(window.box.display.launch('web.desktop', { source: 'agent' }));
        const clipAgent = await codeOf(window.box.display.writeClipboard('blocked', { source: 'agent' }));
        await window.box.display.writeClipboard('embedder-ok');
        const clipRead = await window.box.display.readClipboard();
        return { input, update, launch, clipAgent, clipRead };
      }, w.id);
      assert.deepEqual(codes, { input: 'ECANCELED', update: 'ECANCELED', launch: 'ECANCELED', clipAgent: 'ECANCELED', clipRead: 'embedder-ok' });

      // resumeAgent() unblocks immediately (0 ms delay, 0 EBUSY residue).
      const resumed = await p.evaluate(async ([x, y]) => {
        await window.box.display.resumeAgent();
        await window.box.display.input([{ type: 'pointer', x, y }], { source: 'agent' });
        await window.box.display.writeClipboard('agent-ok', { source: 'agent' });
        return { op: window.box.display.operator(), clip: await window.box.display.readClipboard() };
      }, [w.x + 80, w.y + 50]);
      assert.equal(resumed.op.paused, undefined);
      assert.equal(resumed.clip, 'agent-ok');

      // 2) webwin: AI launch & activation never self-pause; user click into focused webwin iframe pauses immediately.
      await p.evaluate(async () => {
        await window.box.enablePortals({ serviceWorkerUrl: '/dist/portal.sw.js' });
        await window.box.writeFile('/srv/www/index.html', '<!doctype html><body style="margin:0;background:#0a0"><button id="b" style="width:100vw;height:100vh">ok</button></body>');
        window.webServer = window.box.run('/bin/toolbox', ['httpd', '-p', '8124', '/srv/www']);
        for (let i = 0; i < 200 && !(await window.box.fetch(8124, { path: '/index.html' }).then((r) => r.status === 200, () => false)); i++) {
          await new Promise((r) => setTimeout(r, 50));
        }
        await window.box.writeFile('/usr/share/applications/web.desktop', '[Desktop Entry]\nType=Link\nName=Web\nURL=http://localhost:8124/index.html\n');
        // Focus .screen so webwin keyboard() programmatically calls target.frame.focus().
        const host = [...document.querySelectorAll('body *')].find((e) => e.shadowRoot?.querySelector('.screen'));
        host.shadowRoot.querySelector('.screen').focus();
      });
      const webId = await p.evaluate(async () => {
        await window.box.display.input([{ type: 'pointer', x: 10, y: 10 }], { source: 'agent' });
        return window.box.display.launch('web.desktop', { source: 'agent' });
      });
      assert.equal(appsReqs.length, 1, 'display.apps.js loaded once on first launch()');
      await p.waitForTimeout(300);
      assert.equal((await p.evaluate(() => window.box.display.operator())).paused, undefined, 'AI launch of webwin must not self-pause');
      // Repeated AI focus switches between wl-client and webwin: 0 self-pause.
      for (let i = 0; i < 5; i++) {
        await p.evaluate(async ([wlId, wwId]) => {
          await window.box.display.update(wlId, { focused: true }, { source: 'agent' });
          await window.box.display.update(wwId, { focused: true }, { source: 'agent' });
        }, [w.id, webId]);
        await p.waitForTimeout(40);
      }
      assert.equal((await p.evaluate(() => window.box.display.operator())).paused, undefined, 'AI activating webwin repeatedly must not self-pause');

      // Put focus on .screen (programmatic, no user input) while webwin remains the display's focused window, then click inside webwin iframe -> sticky pause.
      const ww = (await p.evaluate(() => window.box.display.windows())).find((x) => x.id === webId);
      assert.ok(ww && ww.focused, 'webwin is focused');
      await p.evaluate(async () => {
        const host = [...document.querySelectorAll('body *')].find((e) => e.shadowRoot?.querySelector('.screen'));
        host.shadowRoot.querySelector('.screen').focus();
        await window.box.display.setAgentActivity({ label: 'Working in app' });
      });
      await p.waitForTimeout(40);
      await p.mouse.click(ww.x + Math.floor(ww.width / 2), ww.y + Math.floor(ww.height / 2));
      await untilHeard(p, (o) => o.paused === true && o.pausedBy === 'user', 'clicking focused webwin iframe triggers sticky pause');
      await p.evaluate(() => window.box.shutdown());

      // 3) Cross-origin frame: handoff 'pause' attach + pauseAgent/resumeAgent/setAgentActivity + onOperator (+ real mouse on Chromium).
      const pf = await open();
      const movable = await pf.evaluate(() => typeof Element.prototype.moveBefore === 'function');
      await pf.evaluate(async ([url, movable]) => {
        const frame = movable ? url : { url, parent: window.g.container(1600, 1000) };
        window.box = await window.g.boot({ frame, rootfs: new URL('/demo/rootfs.h5img', url).href });
        await window.box.display.enable();
        window.ops = [];
        window.box.display.onOperator((o) => window.ops.push(o));
        await window.box.display.attach(window.g.container(1600, 1000), { agent: { handoff: 'pause', quietMs: 400, idleMs: 4000 } });
        window.kit = new window.agent.AgentToolkit(window.box, { desktop: true });
      }, [frameUrl, movable]);

      await pf.evaluate(async () => {
        await window.box.display.setAgentActivity({ label: 'Frame task', badge: 'ctl' });
        await window.box.display.pauseAgent('embedder');
      });
      await untilHeard(pf, (o) => o.paused === true && o.pausedBy === 'embedder', 'frame pauseAgent');
      const frameOps = await pf.evaluate(() => window.ops);
      assert.ok(frameOps.some((o) => o.activity?.label === 'Frame task'), 'frame onOperator heard activity');
      assert.ok(frameOps.some((o) => o.paused === true && o.pausedBy === 'embedder'), 'frame onOperator heard paused');
      await pf.evaluate(() => window.box.display.resumeAgent());
      await untilHeard(pf, (o) => o.paused !== true, 'frame resumeAgent');

      if (browserName !== 'firefox') {
        const runF = await tool(pf, 'desktop_manage', { action: 'run', command: 'wl-client fpause org.example.fpause 200 120 0000ff' });
        const jobF = Number(/job (\d+)/.exec(runF.content)[1]);
        await until(pf, jobF, /^mapped$/m);
        const wf = (await pf.evaluate(() => window.box.display.windows()))[0];
        await pf.evaluate(([x, y]) => window.box.display.input([{ type: 'pointer', x, y }], { source: 'agent' }), [wf.x + 50, wf.y + 50]);
        await pf.mouse.click(wf.x + 20, wf.y + 20);
        await untilHeard(pf, (o) => o.paused === true && o.pausedBy === 'user', 'frame real mouse triggers sticky pause');
        await pf.waitForTimeout(2500);
        const fCode = await pf.evaluate(() => window.box.display.input([{ type: 'key', key: 'KeyA', pressed: true }], { source: 'agent' }).then(() => 'ok', (e) => e.code));
        assert.equal(fCode, 'ECANCELED');
        await pf.evaluate(async ([x, y]) => {
          await window.box.display.resumeAgent();
          await window.box.display.input([{ type: 'pointer', x, y }], { source: 'agent' });
        }, [wf.x + 60, wf.y + 60]);
      }
      await pf.evaluate(() => window.box.shutdown());
    });
  } finally {
    for (const c of opened) await c.close();
    await pages.close();
  }
}
