// The desktop's icons where the user puts them (docs/desktop.md 桌面图标的位置), in an empty embedding page
// (../embedders.mjs), in the page and in a frame on another origin: a grid down the columns; one icon or several
// dragged onto its blank land in the cell under the pointer (several as they were to one another), onto a taken cell
// in the nearest free one, and nothing else moves; kept in ~/.config/h5box/desktop.json, so the desktop attached again
// has them where they were; a rename takes the cell along, an undone delete brings it back; a smaller desktop shows
// those out of it in free cells and puts them back once it is large again, the file unchanged; 排序方式 orders them;
// the arrow keys go by where they are, across empty cells. A file a program of the box wrote there, of any kind of
// bad, leaves the desktop as if there were none.
//
// With SHOTS=<directory>: pictures in Chinese at 1.25 device pixels a CSS pixel (put about, as attached again, ordered).
import path from 'node:path';
import { linkCachedImage } from '../../integration/image-cache.ts';
import { serveEmbedders } from '../embedders.mjs';
import { clickIn } from '../frame-focus.mjs';

const W = 1100;
const H = 720;
const SPOTS = '/root/.config/h5box/desktop.json';
const SHOTS = process.env.SHOTS || '';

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
      let d = document.getElementById('screen');
      if (!d) {
        d = document.createElement('div');
        d.id = 'screen';
        document.body.append(d);
      }
      d.style.cssText = `position: fixed; left: 0; top: 0; width: ${w}px; height: ${h}px`;
      return d;
    },
  };
}

/** In the document the screen is in: the desktop's icons (in the order of the document, which is what is read aloud), the menu, a drag. */
function look() {
  const host = document.querySelector('#screen > div') ?? document.body.lastElementChild;
  const root = host?.shadowRoot;
  const desk = root?.querySelector('.desk');
  if (!desk) return null;
  const middle = (e) => {
    const r = e.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  };
  return {
    desk: [...desk.querySelectorAll('.icon')].map((b) => ({ name: b.querySelector('span').textContent, selected: b.classList.contains('selected'), current: b.getAttribute('aria-current') === 'true', at: [Math.round(b.getBoundingClientRect().left), Math.round(b.getBoundingClientRect().top)], ...middle(b) })),
    drop: desk.classList.contains('drop'),
    ghost: root.querySelector('.f-ghost') ? [...root.querySelectorAll('.f-ghost > b, .f-ghost > span')].map((e) => e.textContent).join('') : null,
    // What is dragged, as drawn: its rect (left, top, right, bottom).
    ghostAt: ((c) => c && (({ left, top, right, bottom }) => [left, top, right, bottom])(c.getBoundingClientRect()))(root.querySelector('.f-ghost > :first-child')),
    // The file windows' script (desktop.files.js) is there: its styles are on the screen (shell.ts, as it comes).
    files: root.adoptedStyleSheets.some((sh) => [...sh.cssRules].some((r) => r.selectorText === '.fwin')),
    menu: [...root.querySelectorAll('.f-menu:not(.start)')].map((m) => [...m.querySelectorAll('button')].map((b) => ({ text: b.querySelector('span').textContent, ...middle(b) }))),
    rename: root.querySelector('.desk .fv-rename')?.value ?? null,
    toast: ((e) => (e && !e.hidden ? e.textContent : null))(root.querySelector('.toast')),
    active: root.activeElement ? `${root.activeElement.localName}.${root.activeElement.className}` : null,
  };
}

export default async function ({ page, step: run, skip, assert, root, browserName }) {
  const browser = page.context().browser();
  const { image: IMAGE, cleanup: cleanupImage } = await linkCachedImage(root, 'shell-place', { programs: [], fontCache: false });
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
  const open = async (locale = 'en-US', deviceScaleFactor = 1) => {
    const context = await browser.newContext({ viewport: { width: W, height: H + 40 }, locale, deviceScaleFactor });
    opened.push(context);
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
      throw new Error(`${err.message}: ${JSON.stringify(await state(p, frame).catch(() => null))?.slice(0, 3000)}`);
    });
  const read = (p, file) => p.evaluate((f) => window.box.readFile(f).then((b) => new TextDecoder().decode(b), () => null), file);
  const exists = (p, file) => p.evaluate((f) => window.box.exists(f), file);
  const click = (p, at, options) => clickIn(p, at.x, at.y, options);
  const press = (p, key) => p.keyboard.press(key);
  const icon = (s, name) => s.desk.find((i) => i.name === name);
  /** Where each icon is, by name: its top left. */
  const where = (s) => Object.fromEntries(s.desk.map((i) => [i.name, i.at]));
  /** The cell (column, row) of a point of the desktop's grid (files/view.ts: 48-pixel pictures, cells 90 × 94 four apart, ten around). */
  const cellOf = (x, y) => [Math.floor((x - 10) / 94), Math.floor((y - 10) / 98)];
  const cellAt = (s, name) => cellOf(icon(s, name).at[0] + 1, icon(s, name).at[1] + 1);
  /** The middle of cell (c, r). */
  const middleOf = (c, r) => ({ x: 10 + c * 94 + 45, y: 10 + r * 98 + 47 });
  /** What the file says (once it says what `test` wants). */
  const file = (p, what, test) => until(p, what, async () => {
    try {
      const j = JSON.parse((await read(p, SPOTS)) ?? '');
      return test(j) && j;
    } catch {
      return null;
    }
  });
  const shot = async (p, name) => {
    if (!SHOTS) return;
    await until(p, 'still', () => p.evaluate(() => (document.querySelector('#screen > div') ?? document.body.lastElementChild).shadowRoot.getAnimations().every((a) => a.playState !== 'running')));
    await p.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  };
  /** Presses on `from`, moves (a little first, then to `to`), and lets go: the drag over. */
  const drag = async (p, frame, from, to, ctrl = false) => {
    await p.mouse.move(from.x, from.y);
    await p.mouse.down();
    await p.mouse.move(from.x + 10, from.y + 8, { steps: 2 });
    await p.mouse.move(to.x, to.y, { steps: 6 });
    const s = await shows(p, frame, 'over the blank: the desktop takes it, nothing said', (x) => x.ghost === '' || x.ghost === String(Number(x.ghost)));
    await p.mouse.up();
    await shows(p, frame, 'let go', (x) => x.ghost === null);
    return s;
  };

  /** boot(), enable(), files on the desktop (`before` makes more, as a program of the box would), attach() with the desktop. */
  const start = async (p, frame, { lang = 'en', before = null } = {}) => {
    const movable = await p.evaluate(() => typeof Element.prototype.moveBefore === 'function');
    await p.evaluate(
      async ([url, movable, w, h, lang, before]) => {
        const container = window.g.container(w, h);
        const frame = url && (movable ? url : { url, parent: container });
        const box = (window.box = await window.g.boot(frame ? { frame } : {}));
        await box.display.enable();
        await box.exec('mkdir -p /root/Desktop/folder');
        for (const n of ['a.txt', 'b.txt', 'note.txt']) await box.writeFile(`/root/Desktop/${n}`, n);
        if (before) {
          const r = await box.exec(before);
          if (r.exitCode !== 0) throw new Error(`${before}: ${r.exitCode} ${r.stderr}`);
        }
        window.attach = () => box.display.attach(container, { desktop: { lang } });
        await window.attach();
      },
      [frame ? frameUrl : null, movable, W, H, lang, before],
    );
  };
  const reattach = async (p, frame) => {
    await p.evaluate(async () => {
      await window.box.display.detach();
      await window.attach();
    });
    return shows(p, frame, 'the desktop again', (x) => x.desk.length > 0);
  };
  const resize = (p, w) => p.evaluate((w) => (document.getElementById('screen').style.width = `${w}px`), w);
  /** The words the steps look for, in each language. */
  const WORDS = { en: { pc: 'This PC', bin: 'Recycle Bin', br: 'Browser', sortBy: 'Sort by', refresh: 'Refresh', by: ['Name', 'Date modified', 'Type', 'Size'] }, zh: { pc: '此电脑', bin: '回收站', br: '浏览器', sortBy: '排序方式', refresh: '刷新', by: ['名称', '修改日期', '类型', '大小'] } };
  const DEFAULT = ['This PC', 'Recycle Bin', 'Browser', 'folder', 'a.txt', 'b.txt', 'note.txt'];
  const defaultCell = (r) => [Math.floor(r / 6), r % 6];

  /** Each thing of 桌面图标的位置, one after another, by the mouse and the keys. */
  const placed = async (p, frame, label, lang = 'en') => {
    const t = WORDS[lang];
    const DEFAULT = [t.pc, t.bin, t.br, 'folder', 'a.txt', 'b.txt', 'note.txt'];
    await start(p, frame, { lang });
    if (!screenOf(p, frame) || (frame && browserName === 'firefox')) return skip(`desktop icons where put (${label})`, "Playwright's Firefox cannot reach into a cross-origin iframe (no evaluation, no input)");
    let s = await shows(p, frame, 'the desktop', (x) => x.desk.length === 7);
    // 1. Nothing put: as it always was, down the first column in its order; no file.
    assert.deepEqual(s.desk.map((i) => i.name), DEFAULT);
    assert.deepEqual(DEFAULT.map((n) => cellAt(s, n)), DEFAULT.map((_, r) => defaultCell(r)));
    assert.equal(await exists(p, SPOTS), false);

    // 2. One dragged onto the blank: in the cell under the pointer (held where it was pressed: its middle there), the
    // desktop lit while it is over the blank, nothing said beside it; nothing else moved; the file says where each is.
    const before = where(s);
    await p.mouse.move(icon(s, 'note.txt').x, icon(s, 'note.txt').y);
    await p.mouse.down();
    await p.mouse.move(icon(s, 'note.txt').x + 10, icon(s, 'note.txt').y + 8, { steps: 2 });
    await p.mouse.move(middleOf(5, 2).x + 20, middleOf(5, 2).y - 20, { steps: 6 });
    let over = await shows(p, frame, 'over the blank', (x) => x.ghost === '' && x.drop);
    assert.deepEqual(over.desk.map((i) => i.selected), [false, false, false, false, false, false, true]);
    await p.mouse.up();
    s = await shows(p, frame, 'note.txt in cell (5, 2)', (x) => x.ghost === null && !x.drop && cellAt(x, 'note.txt')[0] === 5);
    assert.deepEqual(cellAt(s, 'note.txt'), [5, 2]);
    for (const n of DEFAULT.slice(0, -1)) assert.deepEqual(icon(s, n).at, before[n], `${n} not moved`);
    let j = await file(p, 'the file written', (x) => x.files?.['note.txt']);
    assert.deepEqual(j, { version: 1, files: { folder: [0, 3], 'a.txt': [0, 4], 'b.txt': [0, 5], 'note.txt': [5, 2] }, system: { computer: [0, 0], trash: [0, 1], browser: [0, 2] }, places: {} });

    // 3. Two together (a.txt held, b.txt below it): as they were to one another, a.txt in the cell under the pointer.
    await click(p, icon(s, 'a.txt'));
    await p.keyboard.down('Control');
    await click(p, icon(s, 'b.txt'));
    await p.keyboard.up('Control');
    over = await drag(p, frame, icon(s, 'a.txt'), middleOf(8, 1));
    assert.equal(over.ghost, '2', 'their count beside them, nothing else said');
    s = await shows(p, frame, 'both moved', (x) => cellAt(x, 'a.txt')[0] === 8);
    assert.deepEqual([cellAt(s, 'a.txt'), cellAt(s, 'b.txt'), cellAt(s, 'note.txt'), cellAt(s, 'folder')], [[8, 1], [8, 2], [5, 2], [0, 3]]);

    // 4. Onto a cell another is in (note.txt's): the free cell nearest to it; note.txt where it was.
    await drag(p, frame, icon(s, 'folder'), icon(s, 'note.txt'));
    s = await shows(p, frame, 'folder beside note.txt', (x) => cellAt(x, 'folder')[0] !== 0);
    assert.deepEqual([cellAt(s, 'folder'), cellAt(s, 'note.txt')], [[4, 2], [5, 2]]);
    // System icons go elsewhere on the desktop too.
    await drag(p, frame, icon(s, t.bin), middleOf(2, 0));
    s = await shows(p, frame, 'the Recycle Bin moved', (x) => cellAt(x, t.bin)[0] === 2);
    j = await file(p, 'the file', (x) => x.system?.trash?.[0] === 2 && x.files?.folder?.[0] === 4);
    assert.deepEqual(j.system, { computer: [0, 0], trash: [2, 0], browser: [0, 2] });
    if (lang === 'zh') await shot(p, 'zh-placed');

    // 5. What reads the page aloud, and the keys, go down the columns: This PC, Browser, the Recycle Bin, folder, note.txt, a.txt, b.txt.
    assert.deepEqual(s.desk.map((i) => i.name), [t.pc, t.br, t.bin, 'folder', 'note.txt', 'a.txt', 'b.txt']);
    // The arrows by where they are, across empty cells: from b.txt (8, 2) left along its row to note.txt (5, 2), then
    // folder (4, 2); up: nothing above it in its column, the nearest column with one above (the Recycle Bin, column 2);
    // Home, End: the first and the last in that order.
    await click(p, icon(s, 'b.txt'));
    for (const [key, name] of [['ArrowLeft', 'note.txt'], ['ArrowLeft', 'folder'], ['ArrowUp', t.bin], ['ArrowRight', 'a.txt'], ['ArrowDown', 'b.txt'], ['Home', t.pc], ['End', 'b.txt']]) {
      await press(p, key);
      await shows(p, frame, `${key}: ${name}`, (x) => icon(x, name).selected && icon(x, name).current);
    }

    // 6. Renamed: in its cell still, and the file says so by its new name.
    await click(p, icon(s, 'note.txt'));
    await press(p, 'F2');
    await shows(p, frame, 'renaming', (x) => x.rename === 'note.txt');
    await p.keyboard.type('memo');
    await press(p, 'Enter');
    s = await shows(p, frame, 'renamed', (x) => icon(x, 'memo.txt'));
    assert.deepEqual(cellAt(s, 'memo.txt'), [5, 2]);
    j = await file(p, 'the file by the new name', (x) => x.files?.['memo.txt'] && !x.files['note.txt']);
    // 7. Deleted, then the delete undone: back in its cell, which was free.
    await press(p, 'Delete');
    s = await shows(p, frame, 'in the trash', (x) => !icon(x, 'memo.txt'));
    await press(p, 'Control+z');
    s = await shows(p, frame, 'back', (x) => icon(x, 'memo.txt'));
    assert.deepEqual(cellAt(s, 'memo.txt'), [5, 2]);
    // 8. New: in the first free cell (written by a program of the box).
    await p.evaluate(() => window.box.exec('echo new > /root/Desktop/new.txt'));
    s = await shows(p, frame, 'the new file', (x) => icon(x, 'new.txt'));
    assert.deepEqual(cellAt(s, 'new.txt'), [0, 1], 'the first free cell: where the Recycle Bin was');
    j = await file(p, 'the file with it', (x) => x.files?.['new.txt']);
    const kept = await read(p, SPOTS);

    // 9. A smaller desktop: those out of it in free cells meanwhile, the file as it was; as large again: where they were.
    const all = where(s);
    await resize(p, 600);
    s = await shows(p, frame, 'smaller', (x) => x.desk.every((i) => i.x < 600));
    assert.deepEqual([cellAt(s, 'a.txt'), cellAt(s, 'b.txt'), cellAt(s, 'folder')], [[0, 3], [0, 4], [4, 2]], 'those out of it in the first free cells, in their order');
    await resize(p, W);
    s = await shows(p, frame, 'large again', (x) => cellAt(x, 'a.txt')[0] === 8);
    assert.deepEqual(where(s), all);
    assert.equal(await read(p, SPOTS), kept, 'the file unchanged');

    // 10. Attached again (as the page loaded again, the home directory kept): where they were.
    s = await reattach(p, frame);
    await shows(p, frame, 'where they were', (x) => JSON.stringify(where(x)) === JSON.stringify(all));
    if (lang === 'zh') await shot(p, 'zh-again');

    // 11. 排序方式 (it comes with the file windows' script, loaded once the desktop is drawn): by name, down the first
    // column again, the system icons first; the file says so.
    await shows(p, frame, "the file windows' script", (x) => x.files);
    await click(p, middleOf(10, 5), { button: 'right' });
    s = await shows(p, frame, "the desktop's menu", (x) => x.menu.length === 1);
    assert.deepEqual(s.menu[0].map((m) => m.text).slice(1, 3), [t.sortBy, t.refresh]);
    await click(p, s.menu[0][1]);
    s = await shows(p, frame, 'its submenu', (x) => x.menu.length === 2);
    assert.deepEqual(s.menu[1].map((m) => m.text), t.by);
    await click(p, s.menu[1][0]);
    s = await shows(p, frame, 'by name', (x) => x.menu.length === 0 && cellAt(x, 'a.txt')[0] === 0);
    assert.deepEqual(s.desk.map((i) => [i.name, ...cellAt(s, i.name)]), [[t.pc, 0, 0], [t.bin, 0, 1], [t.br, 0, 2], ['folder', 0, 3], ['a.txt', 0, 4], ['b.txt', 0, 5], ['memo.txt', 1, 0], ['new.txt', 1, 1]]);
    await file(p, 'the file in that order', (x) => x.files?.['new.txt']?.[0] === 1 && x.system.trash[1] === 1);
    if (lang === 'zh') await shot(p, 'zh-sorted');
  };

  /** Files a program of the box wrote there, each of a kind of bad: the desktop as if there were none (and only what is good of one that is partly so). */
  const bad = async (p) => {
    const cases = [
      ['not JSON', `echo '{"version":1,"files":{' > F`],
      ['a directory', 'mkdir F'],
      ['too large', 'seq 1 100000 > F'],
      ['a link to /dev/zero', 'ln -s /dev/zero F'],
      ['numbers of every wrong kind', `echo '{"version":1,"files":{"note.txt":[-1,0],"a.txt":[1.5,0],"b.txt":["2",0],"folder":[1e9,0]},"system":{"computer":[3]}}' > F`],
      ['one good among bad', `echo '{"version":1,"files":{"note.txt":[3,1],"a.txt":null,"__proto__":[1,1]},"x":7}' > F`],
    ];
    for (const [what, sh] of cases) {
      await p.evaluate(() => window.box?.display.detach().catch(() => {}));
      await p.reload();
      await p.evaluate(setup, IMAGE);
      await start(p, false, { before: `mkdir -p /root/.config/h5box && cd /root/.config/h5box && ${sh.replace(/\bF\b/g, 'desktop.json')}` });
      const s = await shows(p, false, `the desktop (${what})`, (x) => x.desk.length === 7);
      const good = what === 'one good among bad';
      assert.deepEqual(s.desk.map((i) => [i.name, ...cellAt(s, i.name)]), DEFAULT.map((n, r) => (good && n === 'note.txt' ? [n, 3, 1] : [n, ...defaultCell(r)])), what);
    }
  };

  /**
   * A drag begun before the file windows' script (desktop.files.js, which does the drag) is there: note.txt pressed and
   * moved over cell (5, 2), `meanwhile` done, then the script let come (it is held back until then).
   */
  const early = async (meanwhile) => {
    const p = await open();
    let come;
    const gate = new Promise((r) => (come = r));
    await p.context().route(/\/desktop\.files\.js(\?[^/]*)?$/, (route) => gate.then(() => route.continue()).catch(() => {}));
    await start(p, false);
    let s = await shows(p, false, 'the desktop', (x) => x.desk.length === 7);
    await p.evaluate(() => document.querySelector('#screen > div').shadowRoot.addEventListener('gotpointercapture', (e) => (window.captured = { el: e.composedPath()[0], id: e.pointerId }), true));
    const from = icon(s, 'note.txt');
    await p.mouse.move(from.x, from.y);
    await p.mouse.down();
    await p.mouse.move(from.x + 10, from.y + 8, { steps: 2 });
    await p.mouse.move(middleOf(5, 2).x, middleOf(5, 2).y, { steps: 6 });
    s = await state(p, false);
    assert.equal(s.ghost, null, 'nothing dragged while its script is not there');
    assert.equal(s.files, false);
    await meanwhile(p);
    come();
    // Once its styles are on the screen, what was waiting for it has been done (in the same task).
    return [p, await shows(p, false, 'the script there', (x) => x.files)];
  };
  const settled = (p) => p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  /** Nothing dragged, nothing put: the pointer moved over the blank and pressed there, note.txt where it was, no file. */
  const nothing = async (p, s, what) => {
    assert.equal(s.ghost, null, `${what}: nothing dragged once the script is there`);
    await p.mouse.move(middleOf(6, 3).x, middleOf(6, 3).y, { steps: 3 });
    await p.mouse.click(middleOf(5, 2).x, middleOf(5, 2).y);
    await settled(p);
    s = await state(p, false);
    assert.deepEqual([s.ghost, s.drop, cellAt(s, 'note.txt')], [null, false, [1, 0]], `${what}: nothing put`);
    assert.equal(await exists(p, SPOTS), false, `${what}: nothing written`);
  };

  try {
    // The drag before its script is there (docs/desktop.md 桌面图标的位置): what ends it meanwhile ends it for good.
    await step('desktop icons where put (page): Esc while the drag waits for its script: no drag once it comes', async () => {
      const [p, s] = await early((p) => press(p, 'Escape'));
      assert.equal(s.ghost, null, 'nothing dragged once the script is there');
      await p.mouse.up();
      await nothing(p, await state(p, false), 'Esc');
    });
    await step('desktop icons where put (page): the pointer taken while the drag waits, let go off the desktop: no drag once it comes', async () => {
      const [p, s] = await early(async (p) => {
        await p.evaluate(() => window.captured.el.releasePointerCapture(window.captured.id));
        await p.mouse.move(W / 2, H + 20, { steps: 3 });
        await p.mouse.up();
      });
      await nothing(p, s, 'the pointer taken');
    });
    await step('desktop icons where put (page): let go while the drag waits: no drag, nothing put once its script comes', async () => {
      const [p, s] = await early((p) => p.mouse.up());
      await nothing(p, s, 'let go');
    });
    await step('desktop icons where put (page): held still while the drag waits: it starts where the pointer is once its script comes', async () => {
      const [p] = await early(async () => {});
      const s = await shows(p, false, 'dragged', (x) => x.ghost !== null);
      const [l, t, r, b] = s.ghostAt;
      const at = middleOf(5, 2);
      assert.ok(l < at.x && at.x < r && t < at.y && at.y < b, `under the pointer (${at.x}, ${at.y}): ${s.ghostAt}`);
      await p.mouse.up();
      await shows(p, false, 'note.txt in cell (5, 2)', (x) => x.ghost === null && cellAt(x, 'note.txt')[0] === 5);
      assert.deepEqual(cellAt(await state(p, false), 'note.txt'), [5, 2]);
    });
    await step('desktop icons where put (page): the drag\'s script is loaded once the desktop is drawn and idle: the first drag at once', async () => {
      const p = await open();
      let drawn = null;
      await p.context().route(/\/desktop\.files\.js(\?[^/]*)?$/, async (route) => {
        drawn ??= ((s) => s?.desk.length ?? 0)(await state(p, false).catch(() => null));
        await route.continue().catch(() => {});
      });
      await start(p, false);
      let s = await shows(p, false, 'the desktop', (x) => x.desk.length === 7);
      // Nothing pressed, nothing chosen: asked for all the same, not before the desktop was drawn.
      s = await shows(p, false, 'the script there, unasked', (x) => x.files);
      assert.equal(drawn, 7, 'asked for once the desktop was drawn');
      const from = icon(s, 'note.txt');
      await p.mouse.move(from.x, from.y);
      await p.mouse.down();
      await p.mouse.move(from.x + 10, from.y + 8, { steps: 2 });
      assert.notEqual((await state(p, false)).ghost, null, 'dragged at once');
      await p.mouse.up();
    });

    await step("desktop icons where put (page): the drag's script not loaded: said, and the drag no longer listens, though the button is still down", async () => {
      const p = await open();
      await p.context().route(/\/desktop\.files\.js(\?[^/]*)?$/, (route) => route.abort('failed'));
      // The listeners for a drag that waits (pointermove, lostpointercapture, keydown, in the capture phase) added and not removed since `mark`.
      await p.evaluate(() => {
        const [add, remove] = [EventTarget.prototype.addEventListener, EventTarget.prototype.removeEventListener];
        const live = (window.live = new Set());
        const key = (type, o) => ['pointermove', 'lostpointercapture', 'keydown'].includes(type) && (o === true || o?.capture) && window.marked;
        const ids = new WeakMap();
        let next = 0;
        const id = (x) => ids.get(x) ?? (ids.set(x, ++next), next);
        EventTarget.prototype.addEventListener = function (type, f, o) {
          if (key(type, o)) live.add(`${id(this)} ${type} ${id(f)}`);
          return add.call(this, type, f, o);
        };
        EventTarget.prototype.removeEventListener = function (type, f, o) {
          if (key(type, o)) live.delete(`${id(this)} ${type} ${id(f)}`);
          return remove.call(this, type, f, o);
        };
      });
      await start(p, false);
      const s = await shows(p, false, 'the desktop', (x) => x.desk.length === 7);
      const from = icon(s, 'note.txt');
      await p.mouse.move(from.x, from.y);
      await p.evaluate(() => (window.marked = true));
      await p.mouse.down();
      await p.mouse.move(from.x + 10, from.y + 8, { steps: 2 });
      await shows(p, false, 'said that it was not loaded', (x) => x.toast === 'The file operations could not be loaded. Try again.');
      assert.deepEqual(await p.evaluate(() => [...window.live]), [], 'no listener of the drag left while the button is down');
      await p.mouse.up();
    });
    await step('desktop icons where put (page): the script loaded first by what is not the desktop (an operation): 排序方式 in the first menu of the desktop', async () => {
      const p = await open();
      let n = 0;
      let failed = false;
      p.on('requestfailed', (r) => /\/desktop\.files\.js(\?[^/]*)?$/.test(r.url()) && (failed = true));
      // The desktop's own ask for it, ahead, fails; an operation's (Delete: into the trash) then has it.
      await p.context().route(/\/desktop\.files\.js(\?[^/]*)?$/, (route) => (n++ ? route.continue() : route.abort('failed')));
      await start(p, false);
      const d = await shows(p, false, 'the desktop', (x) => x.desk.length === 7);
      await until(p, 'the ask ahead failed', async () => n === 1 && failed);
      await p.evaluate(() => new Promise((r) => setTimeout(r, 0)));
      await click(p, icon(d, 'note.txt'));
      await press(p, 'Delete');
      await shows(p, false, 'the script there, by the operation', (x) => x.files && !icon(x, 'note.txt'));
      await click(p, middleOf(10, 5), { button: 'right' });
      const s = await shows(p, false, 'the menu of the desktop', (x) => x.menu.length === 1);
      assert.ok(s.menu[0].some((m) => m.text === 'Sort by'), `Sort by in it: ${JSON.stringify(s.menu[0].map((m) => m.text))}`);
    });
    await step('desktop icons where put (page): detached, the desktop waits no more for the file (its second at most)', async () => {
      const p = await open();
      // The timers of a second set from here on that neither ran nor were cleared.
      await p.evaluate(() => {
        const [set, clear] = [window.setTimeout, window.clearTimeout];
        const waiting = (window.waiting = new Set());
        window.setTimeout = (f, ms, ...rest) => {
          const id = set((...a) => (waiting.delete(id), f(...a)), ms, ...rest);
          if (ms === 1000) waiting.add(id);
          return id;
        };
        window.clearTimeout = (id) => (waiting.delete(id), clear(id));
      });
      await start(p, false);
      await shows(p, false, 'the desktop', (x) => x.desk.length === 7);
      assert.deepEqual(await p.evaluate(async () => [window.waiting.size, await window.box.display.detach(), window.waiting.size]), [1, undefined, 0]);
    });

    for (const frame of [false, true]) {
      const label = frame ? 'frame' : 'page';
      await step(`desktop icons where put (${label}): dragged, together, onto a taken cell, kept, renamed, undone, new, a smaller desktop, attached again, sorted, the arrows`, async () => placed(await open(), frame, label));
    }
    await step('desktop icons where put (page): a bad file a program wrote leaves the desktop as if there were none', async () => bad(await open()));
    if (SHOTS) await step('desktop icons where put (page): pictures in Chinese at 1.25', async () => placed(await open('zh-CN', 1.25), false, 'zh', 'zh'));
  } finally {
    for (const c of opened) await c.close().catch(() => {});
    await pages.close();
    cleanupImage();
  }
}
