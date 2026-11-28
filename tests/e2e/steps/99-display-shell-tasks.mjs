// The desktop's task manager (docs/desktop.md 任务管理器), in an empty embedding page (../embedders.mjs), in the page
// and in a frame on another origin. Its image is its own (the shared test image cache): the bundled toolbox and wlwin
// (tests/programs/wlwin.c) registered as an application, whose window makes its process an application's.
//
// Opened from the launcher (its second entry) and from the taskbar's menu: one window at most, the one there raised with
// the keyboard. A table as a screen reader is told of it (a grid, its column headers sorted or not, rows chosen or not)
// in two groups; the keys choose, sort is by the headers; Delete ends a process. In the page (where the test can stand
// between the screen and the kernel, and runs the page's clock): it reads the processes only while it can be seen;
// SIGKILL follows SIGTERM 3 s later for a process still there; a process gone already is said so in the window; a limit
// of the box's that takes effect is a notice with a button to it, one a minute. Playwright's Firefox can neither
// evaluate in nor send input into a cross-origin frame: there the steps check what box.display says and skip the rest.
import { linkCachedImage } from '../../integration/image-cache.ts';
import { serveEmbedders } from '../embedders.mjs';
import { clickIn } from '../frame-focus.mjs';

const W = 1000;
const H = 680;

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

/** In the document the screen is in: what the task manager, the menus and the notices show. */
function look() {
  const host = document.querySelector('#screen > div') ?? document.body.lastElementChild;
  const root = host?.shadowRoot;
  if (!root) return null;
  const middle = (e) => {
    const r = e.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  };
  const tm = root.querySelector('.tm');
  const grid = tm?.querySelector('[role="grid"]');
  const active = root.activeElement;
  return {
    tm: tm && {
      said: `${grid.getAttribute('role')} ${grid.getAttribute('aria-label')}`,
      active: grid.getAttribute('aria-activedescendant'),
      heads: [...tm.querySelectorAll('[role="columnheader"]')].map((h) => ({ text: h.textContent, sort: h.getAttribute('aria-sort'), ...middle(h) })),
      groups: [...tm.querySelectorAll('[role="rowgroup"]')].map((g) => ({
        label: g.querySelector('[role="rowheader"]').textContent,
        rows: [...g.querySelectorAll('.tm-row')].map((r) => {
          const [name, pid, cpu, memory] = [...r.querySelectorAll('[role="gridcell"]')];
          return { id: r.id, name: name.querySelector('span').textContent, note: name.querySelector('i')?.textContent ?? '', title: name.title, icon: !!name.querySelector('img'), pid: Number(pid.textContent), cpu: cpu.textContent, memory: memory.textContent, selected: r.getAttribute('aria-selected') === 'true', ...middle(r) };
        }),
      })),
      sum: [...tm.querySelectorAll('.tm-sum span')].map((s) => ({ text: s.textContent, hit: s.classList.contains('hit') })),
      say: tm.querySelector('.tm-say').textContent,
      end: (({ disabled }) => ({ disabled, ...middle(tm.querySelector('.tm-foot .f-btn')) }))(tm.querySelector('.tm-foot .f-btn')),
    },
    active: active ? `${active.localName}.${active.className}` : null,
    launcher: middle(root.querySelector('.launcher')),
    panel: (({ left, top, width, height }) => ({ x: left + width - 260, y: top + height / 2 }))(root.querySelector('.panel').getBoundingClientRect()),
    buttons: [...root.querySelectorAll('.panel .tasks button')].map((b) => b.textContent),
    menu: [...root.querySelectorAll('.f-menu')].map((m) => ({ label: m.getAttribute('aria-label'), items: [...m.querySelectorAll('button')].map((b) => ({ text: b.querySelector('span').textContent, ...middle(b) })), lines: m.querySelectorAll('hr').length })),
    notices: [...root.querySelectorAll('.f-task.limit')].map((n) => ({ text: n.querySelector('strong').textContent, role: n.getAttribute('role'), button: { text: n.querySelector('button').textContent, ...middle(n.querySelector('button')) } })),
    violations: window.violations ?? null,
    scripts: performance.getEntriesByType('resource').map((e) => e.name.split('/').pop()).filter((n) => /^desktop(\.files|\.tasks)?\.js$/.test(n)),
  };
}

export default async function ({ page, step: run, skip, assert, root, browserName }) {
  const browser = page.context().browser();
  const { image: IMAGE, cleanup: cleanupImage } = await linkCachedImage(root, 'shell-tasks', {
    programs: [],
    fontCache: false,
    extraEntries: [{ path: '/usr/share/applications/term.desktop', data: '[Desktop Entry]\nType=Application\nName=Term\nExec=/opt/tests/wlwin Term term 300 200 1e1e1e /tmp/term.log\n', mode: 0o644 }],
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
  let clock = null;
  /** `timers`: the page's timers are the test's to run on (Playwright's clock), for what takes seconds to happen. */
  const open = async (timers = false) => {
    const context = await browser.newContext({ viewport: { width: W, height: H + 40 }, locale: 'en-US' });
    opened.push(context);
    clock = timers ? context.clock : null;
    await clock?.install();
    const p = await context.newPage();
    p.on('pageerror', (e) => console.log(`    page error: ${e}`));
    await p.goto(pages.pageAt());
    await p.evaluate(setup, IMAGE);
    return p;
  };
  const screenOf = (p, frame) => (frame ? p.frames().find((f) => f.url().startsWith(frameUrl)) : p);
  const state = (p, frame) => screenOf(p, frame).evaluate(look);
  const until = async (p, what, test, ms = 15000) => {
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
  const click = (p, at, options) => clickIn(p, at.x, at.y, options);
  const rows = (s, group) => s.tm?.groups.find((g) => g.label.startsWith(group))?.rows ?? [];
  const named = (s, name) => s.tm?.groups.flatMap((g) => g.rows).find((r) => r.name === name);
  /** boot() (with `limits`), enable(), Term launched and a sleep in the background, attach() with the desktop. */
  const start = async (p, frame, limits) => {
    const movable = await p.evaluate(() => typeof Element.prototype.moveBefore === 'function');
    await p.evaluate(
      async ([url, movable, w, h, limits]) => {
        const container = window.g.container(w, h);
        const frame = url && (movable ? url : { url, parent: container });
        const box = (window.box = await window.g.boot({ ...(frame && { frame }), ...(limits && { limits }) }));
        await box.display.enable();
        await box.display.attach(container, { desktop: { lang: 'en' } });
        window.sleeper = box.run('/bin/sleep', ['1000']);
        await window.sleeper.started;
      },
      [frame ? frameUrl : null, movable, W, H, limits ?? null],
    );
    await until(p, 'Term', async () => (await p.evaluate(() => window.box.display.launch('term.desktop').then(() => true, () => false))));
    await until(p, "Term's window", async () => (await windows(p)).find((w) => w.app === 'term.desktop'), 30000);
    const s = screenOf(p, frame);
    if (s) await s.evaluate(() => {
      window.violations = [];
      document.addEventListener('securitypolicyviolation', (e) => window.violations.push(`${e.violatedDirective} ${e.blockedURI}`));
    });
  };
  const sleeperPid = (p) => p.evaluate(() => window.sleeper.pid);

  /** Opened, shown, chosen, sorted, opened again from the taskbar, a process ended: in the page, or in a frame. */
  const table = async (p, frame, label) => {
    await start(p, frame);
    const reach = !!screenOf(p, frame) && !(frame && browserName === 'firefox');
    if (!reach) {
      skip(`task manager (${label}): its table, its keys and its menus`, "Playwright's Firefox cannot reach into a cross-origin iframe (no evaluation, no input)");
      return;
    }
    let s = await state(p, frame);
    assert.deepEqual(s.scripts, ['desktop.js'], 'no task manager before it is opened');
    // The launcher: the file explorer, the task manager, a line, the applications.
    await click(p, s.launcher);
    s = await shows(p, frame, "the launcher's menu", (x) => x.menu.length === 1);
    assert.deepEqual([s.menu[0].items.map((i) => i.text), s.menu[0].lines], [['File Explorer', 'Task Manager', 'Term'], 1]);
    await click(p, s.menu[0].items[1]);
    const id = (await until(p, 'its window', async () => (await windows(p)).find((w) => w.kind === 'tasks'))).id;
    s = await shows(p, frame, 'its table read', (x) => x.tm && rows(x, 'Apps').length === 1 && rows(x, 'Background').some((r) => r.name === 'sleep'));
    assert.deepEqual(s.scripts, ['desktop.js', 'desktop.tasks.js']);
    assert.ok(s.buttons.includes('Task Manager'), `its taskbar button: ${s.buttons}`);
    // As a screen reader is told: a grid named as the window, its columns, the name sorted from A.
    assert.equal(s.tm.said, 'grid Task Manager');
    assert.deepEqual(s.tm.heads.map((h) => [h.text, h.sort]), [['Name', 'ascending'], ['PID', 'none'], ['CPU', 'none'], ['Memory', 'none']]);
    // Term by its registered name and picture; sleep by its command, its command line in full; no init, no window of the page's own.
    const term = rows(s, 'Apps')[0];
    assert.deepEqual([term.name, term.title, term.icon], ['Term', 'Term', true]);
    const sleep = named(s, 'sleep');
    assert.deepEqual([sleep.pid, sleep.title, sleep.icon], [await sleeperPid(p), 'sleep 1000', false]);
    assert.ok(!s.tm.groups.flatMap((g) => g.rows).some((r) => r.pid <= 1), 'no init');
    assert.match(s.tm.groups[1].label, /^Background processes \(\d+\)$/);
    // The box's totals, with its limits.
    assert.deepEqual(s.tm.sum.map((x) => x.text.replace(/[\d.]+( [KMG]?B)?/g, 'n')), ['Processes n / n', 'Tasks n / n', 'Memory n', 'Storage n']);
    // The CPU: none known at the first read; a share at the next (2 s on).
    assert.ok(s.tm.groups.flatMap((g) => g.rows).every((r) => r.cpu === '—'), 'no CPU at the first read');
    s = await shows(p, frame, 'the next read', (x) => rows(x, 'Apps')[0]?.cpu.endsWith('%'), 5000);
    // The keyboard is the table's (the window has it).
    s = await shows(p, frame, 'the keyboard in the table', (x) => x.active === 'div.tm-grid');
    assert.equal((await windows(p)).find((w) => w.id === id).focused, true);
    await p.keyboard.press('Home');
    s = await shows(p, frame, 'Home: the first', (x) => rows(x, 'Apps')[0]?.selected);
    assert.equal(s.tm.active, rows(s, 'Apps')[0].id);
    await p.keyboard.press('ArrowDown');
    s = await shows(p, frame, 'down: the next', (x) => rows(x, 'Background')[0]?.selected && !rows(x, 'Apps')[0].selected);
    await p.keyboard.press('End');
    s = await shows(p, frame, 'End: the last', (x) => rows(x, 'Background').at(-1)?.selected);
    // A header sorts by it, within each group: a number from the largest down first.
    await click(p, s.tm.heads[1]);
    s = await shows(p, frame, 'by PID', (x) => x.tm.heads[1].sort === 'descending');
    const pids = rows(s, 'Background').map((r) => r.pid);
    assert.deepEqual(pids, [...pids].sort((a, b) => b - a));
    assert.ok(rows(s, 'Background').at(-1).selected === false || pids.length === 1, 'the one chosen stays chosen where it went');
    // Again, from the taskbar's menu: the same window, with the keyboard.
    await click(p, { x: s.panel.x, y: s.panel.y }, { button: 'right' });
    s = await shows(p, frame, "the taskbar's menu", (x) => x.menu.length === 1);
    assert.deepEqual([s.menu[0].label, s.menu[0].items.map((i) => i.text)], ['Taskbar', ['Task Manager']]);
    await click(p, s.menu[0].items[0]);
    s = await shows(p, frame, 'the menu gone', (x) => x.menu.length === 0);
    assert.deepEqual((await windows(p)).filter((w) => w.kind === 'tasks').map((w) => [w.id, w.focused]), [[id, true]]);
    // Delete ends the one chosen (sleep: SIGTERM is enough), without asking.
    s = await shows(p, frame, 'the keyboard in the table again', (x) => x.active === 'div.tm-grid');
    await click(p, named(s, 'sleep'));
    s = await shows(p, frame, 'sleep chosen', (x) => named(x, 'sleep')?.selected && !x.tm.end.disabled);
    await p.keyboard.press('Delete');
    const st = await p.evaluate(() => window.sleeper.exited);
    assert.equal(st.signal, 15);
    s = await shows(p, frame, 'sleep gone from the table', (x) => !named(x, 'sleep'), 5000);
    assert.deepEqual([s.tm.say, s.tm.end.disabled], ['', true]);
    assert.deepEqual(s.violations, [], "nothing the document's policy stopped");
  };

  /** In the page, on the page's clock, the test between the screen and the kernel: when it reads; SIGKILL after SIGTERM; a process gone; a limit's notice. */
  const timing = async (p) => {
    await start(p, false, { processes: 12 });
    // Every display call the screen makes, counted; SIGTERM to the process the test names held back (as if it took no notice).
    await p.evaluate(() => {
      const link = window.box.link;
      const call = link.call.bind(link);
      window.calls = [];
      window.deaf = 0;
      link.call = (method, op, ...args) => {
        if (method === 'display') window.calls.push(op === 'kill' ? `kill ${args[0]} ${args[1]}` : op);
        if (method === 'display' && op === 'kill' && args[0] === window.deaf && args[1] === 15) return Promise.resolve();
        return call(method, op, ...args);
      };
    });
    const reads = () => p.evaluate(() => window.calls.filter((c) => c === 'tasks').length);
    let s = await state(p, false);
    await click(p, s.launcher);
    s = await shows(p, false, "the launcher's menu", (x) => x.menu.length === 1);
    await click(p, s.menu[0].items[1]);
    s = await shows(p, false, 'its table read', (x) => named(x, 'sleep'));
    const tid = (await windows(p)).find((w) => w.kind === 'tasks').id;
    // Every 2 s while it is seen.
    let n = await reads();
    await clock.fastForward(2100);
    await until(p, 'a read 2 s on', async () => (await reads()) === n + 1);
    // Minimized: none at all; shown again: one at once.
    await p.evaluate((tid) => window.box.display.update(tid, { state: 'minimized' }), tid);
    await until(p, 'minimized', async () => (await windows(p)).find((w) => w.id === tid).state === 'minimized');
    n = await reads();
    await clock.fastForward(10_000);
    await p.waitForTimeout(100);
    assert.equal(await reads(), n, 'no read while minimized');
    await p.evaluate((tid) => window.box.display.update(tid, { focused: true }), tid);
    await until(p, 'a read once shown again', async () => (await reads()) === n + 1);
    // The page hidden: none; shown: one at once.
    await p.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    n = await reads();
    await clock.fastForward(10_000);
    await p.waitForTimeout(100);
    assert.equal(await reads(), n, 'no read while the page is hidden');
    await p.evaluate(() => {
      delete document.hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await until(p, 'a read once the page shows', async () => (await reads()) === n + 1);
    // A process that takes no notice of SIGTERM: "Ending…" on its row, SIGKILL 3 s later, gone.
    const pid = await sleeperPid(p);
    await p.evaluate((pid) => (window.deaf = pid), pid);
    s = await shows(p, false, 'sleep listed', (x) => named(x, 'sleep'));
    await click(p, named(s, 'sleep'), { button: 'right' });
    s = await shows(p, false, 'its menu', (x) => x.menu.length === 1);
    assert.deepEqual(s.menu[0].items.map((i) => i.text), ['End task']);
    await click(p, s.menu[0].items[0]);
    s = await shows(p, false, 'Ending…', (x) => named(x, 'sleep')?.note === 'Ending…' && x.tm.end.disabled);
    // (The page's clock runs on meanwhile: 2 s on, short of 3 s with what the test took itself.)
    await clock.fastForward(2000);
    await p.waitForTimeout(200);
    assert.deepEqual(await p.evaluate((pid) => window.calls.filter((c) => c.startsWith(`kill ${pid} `)), pid), [`kill ${pid} 15`], 'no SIGKILL before 3 s');
    await clock.fastForward(1100);
    const st = await p.evaluate(() => Promise.race([window.sleeper.exited, new Promise((r) => setTimeout(r, 10_000, 'still there'))]));
    assert.equal(st.signal, 9, 'SIGKILL 3 s on');
    s = await shows(p, false, 'gone', (x) => !named(x, 'sleep'));
    // One gone already (ended elsewhere since the last read): said so in the window, no card.
    const other = await p.evaluate(async () => {
      const q = window.box.run('/bin/sleep', ['1000']);
      return q.started;
    });
    await clock.fastForward(2100);
    s = await shows(p, false, 'the other listed', (x) => x.tm.groups.flatMap((g) => g.rows).some((r) => r.pid === other));
    await click(p, s.tm.groups.flatMap((g) => g.rows).find((r) => r.pid === other));
    await p.evaluate((pid) => window.box.kill(pid, 9), other);
    await p.keyboard.press('Delete');
    s = await shows(p, false, 'said in the window', (x) => x.tm.say === '“sleep” is not running any more.');
    assert.deepEqual(s.notices, []);
    // The box's process limit (12) met: a notice with the task manager a press away; another of the same limit within a minute, none.
    await p.evaluate((tid) => window.box.display.close(tid), tid);
    const fill = () => p.evaluate(async () => {
      const ps = Array.from({ length: 12 }, () => window.box.run('/bin/sleep', ['1000']));
      await Promise.allSettled(ps.map((q) => q.started));
      window.fillers = [...(window.fillers ?? []), ...ps];
    });
    const empty = () => p.evaluate(async () => {
      for (const q of window.fillers) if (q.pid) await window.box.kill(q.pid, 9).catch(() => {});
      await Promise.allSettled(window.fillers.map((q) => q.exited));
      window.fillers = [];
    });
    await fill();
    s = await shows(p, false, 'the notice', (x) => x.notices.length === 1);
    assert.deepEqual([s.notices[0].text, s.notices[0].role, s.notices[0].button.text], ['The process limit was reached', 'alert', 'Task Manager']);
    await click(p, s.notices[0].button);
    s = await shows(p, false, 'the task manager from it', (x) => x.tm && x.notices.length === 0);
    s = await shows(p, false, 'the limit stands out', (x) => x.tm?.sum[0]?.hit);
    assert.match(s.tm.sum[0].text, /^Processes 12 \/ 12$/);
    await empty();
    await clock.fastForward(2000);
    await p.waitForTimeout(1100);
    await fill();
    await p.waitForTimeout(300);
    assert.deepEqual((await state(p, false)).notices, [], 'none again within a minute');
    await empty();
    await clock.fastForward(61_000);
    // (The kernel tells of one limit once a second at most, by its own clock: the page's runs on the test's.)
    await p.waitForTimeout(1100);
    await fill();
    await shows(p, false, 'again a minute on', (x) => x.notices.length === 1);
    await empty();
  };

  try {
    for (const frame of [false, true]) {
      const label = frame ? 'frame' : 'page';
      await step(`task manager (${label}): from the launcher and the taskbar, one window; its table (groups, names, a screen reader's roles), keys, sort; Delete ends a process`, async () => {
        const p = await open();
        await table(p, frame, label);
      });
    }
    await step('task manager (page): reads only while seen; SIGKILL 3 s after a SIGTERM that did not end it; a process gone said in the window; a limit is a notice, one a minute', async () => {
      const p = await open(true);
      await timing(p);
    });
  } finally {
    for (const c of opened) await c.close().catch(() => {});
    await pages.close();
    cleanupImage();
  }
}
