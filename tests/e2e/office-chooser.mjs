// A document program of the box (WordCraft, GridCraft: 99-display-wordcraft.mjs, 99-display-gridcraft.mjs) asks for its Open,
// Save and Save As through the portal, and the desktop's own file chooser answers (docs/toolchain-rust.md 选择框经 portal,
// docs/desktop.md 选择框). One scenario for both programs, over the desktop shell in the page (Chinese):
//   Open: the chooser is the program's window's (modal, over it, with the keyboard); the file it gives is the one the
//   program opens (what is typed and saved goes into that file); Escape and the Cancel button leave things as they were;
//   Save As with the type changed: the file has what the program wrote in that type, under the name given;
//   the embedder's handler that never answers: no chooser, the program waits and works; the handler gone, the ask is a cancel;
//   Save of an untitled document: asked where, the document is there;
//   no portal on the bus (the page gone, detach()), a page with no desktop (the portal answers 2), no bus at all (the address
//   names a socket that is not there): the program draws its own chooser, which takes a typed path; the time to it is returned.
// `app` says what differs (see wordcraft's and gridcraft's steps).
import { PORTAL_LIMITS } from '../../src/display/portal.ts';
import { keysFor } from '../integration/display-cases.ts';
import { clickIn } from './frame-focus.mjs';
import { look, setup } from './steps/99-display-shell-picker.mjs';

export { setup };

const W = 1100;
const H = 720;

/** In the page (set up with `setup(image)`): boot the image, enable the display, make the documents folder, attach the desktop. */
export async function startDesktop(p, lang) {
  p.bucket = undefined;
  await p.evaluate(async ([w, h, lang]) => {
    const container = window.g.container(w, h);
    window.box = await window.g.boot();
    await window.box.display.enable();
    await window.box.createDirectory('/root/Documents', { recursive: true });
    await window.box.display.attach(container, { desktop: { lang } });
  }, [W, H, lang]);
}

export const input = (p, events) => p.evaluate((events) => window.box.display.input(events), events);
export const key = (name, pressed) => ({ type: 'key', key: name, pressed });
/** A chord of input(): the modifiers down, the key, then everything up. */
export const chord = (p, mods, name) =>
  input(p, [...mods.map((m) => key(m, true)), key(name, true), key(name, false), ...[...mods].reverse().map((m) => key(m, false))]);

/** A chord by the page's keyboard (the screen is in the page: its keys reach the window that has the keyboard, in order with the page's clicks). */
export const press = (p, [mods, name]) => p.keyboard.press([...mods.map((m) => m.replace('Left', '')), name].join('+'));

const windows = (p) => p.evaluate(() => window.box.display.windows());
const state = (p) => p.evaluate(look);
const row = (s, name) => (s?.pickers.length === 1 ? s.pickers[0].rows.find((r) => r.name === name) : undefined);
const pickers = async (p) => (await windows(p)).filter((w) => w.kind === 'picker');
const click = (p, at) => clickIn(p, at.x, at.y);

/** `test()` until it is truthy; its last value in the error. */
async function until(p, what, test, ms = 30000) {
  let last;
  for (const end = performance.now() + ms; performance.now() < end; await p.waitForTimeout(25)) {
    last = await test();
    if (last) return last;
  }
  throw new Error(`timed out: ${what} (last: ${JSON.stringify(last)?.slice(0, 1500)})`);
}

/**
 * The portal's bucket of choosers (PORTAL_LIMITS) as this page's asks have left it: the next one waits until a chooser is in
 * it, as a person's asks find one (99-display-shell-portal.mjs has the same).
 */
async function paced(p) {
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
}

/** The chooser on the page (alone), once it shows `test`: what it shows, its window. */
async function chooser(p, what, test = (c) => c.rows.length > 0) {
  let seen = null;
  const s = await until(p, `${what}: one chooser showing it`, async () => {
    const all = await pickers(p);
    seen = { choosers: all.length };
    if (all.length !== 1) return null;
    const s = await state(p);
    seen = { shown: s?.pickers.map((c) => ({ name: c.name, types: c.types, rows: c.rows.length, accept: c.accept.text, note: c.note })) };
    return s?.pickers.length === 1 && s.pickers[0].window === all[0].id && test(s.pickers[0], s) ? s : null;
  }).catch((e) => {
    throw new Error(`${e.message}; seen ${JSON.stringify(seen)}`);
  });
  return { s, c: s.pickers[0], w: (await pickers(p))[0] };
}

const none = (p, what) => until(p, `${what}: no chooser`, async () => !(await pickers(p)).length && !(await state(p))?.pickers.length);
const windowOf = (p, pid, title) => windows(p).then((all) => all.find((w) => w.pid === pid && w.kind !== 'picker' && (title === undefined || w.title === title)));
const pixels = (p, id) => p.evaluate((id) => window.box.display.screenshot({ window: id }).then((png) => png?.length ?? 0), id);

/**
 * `app`: { name, desktop (the entry's id), cli (command-line program), env (its environment), ext, saveName (a name for Save),
 * saveAsName, make(ctx, file, text), text(ctx, file) (the document's text, by the command-line program), title(file) (the
 * window's title; none: untitled), keys: { open, save, saveAs } as [modifiers, key], typed (what type() adds), type(ctx)
 * (puts it in the focused document), otherType(names) (optional: the type of Save As to change to when the app offers more
 * than one), savedAsText (what a document saved in that type reads as: a RegExp), typeName(ctx, name) (the program's own
 * chooser: where its File name field is) }.
 */
export async function officeChooser({ p, assert, app, shot = async () => {} }) {
  const exec = (args) => p.evaluate(([cli, args, env]) => window.box.exec([cli, ...args], { env, timeoutMs: 60000 }), [app.cli, args, app.env]);
  const ctx = { p, exec, assert, input: (events) => input(p, events), press: (keys) => press(p, keys), chord: (mods, name) => chord(p, mods, name), until: (what, test, ms) => until(p, what, test, ms), windowOf: (pid, title) => windowOf(p, pid, title) };
  const A = `/root/Documents/甲.${app.ext}`;
  const B = `/root/Documents/乙.${app.ext}`;
  await app.make(ctx, A, 'alpha 甲');
  await app.make(ctx, B, 'beta 乙');
  // The program's own chooser is typed in by keys: names of ASCII.
  const C = `/root/Documents/own-one.${app.ext}`;
  const D = `/root/Documents/own-two.${app.ext}`;
  await app.make(ctx, C, 'gamma');
  await app.make(ctx, D, 'delta');
  const launch = (files) => p.evaluate(([id, files]) => window.box.display.launch(id, { files, env: { LANG: 'zh_CN.UTF-8' } }), [app.desktop, files]);
  // Closed by the signal: a document with changes asks to keep them first.
  const quit = async (pid) => {
    await p.evaluate((pid) => window.box.kill(pid, 9), pid).catch(() => {});
    await until(p, 'the program quits', async () => !(await p.evaluate(() => window.box.processes())).some((x) => x.pid === pid), 30000);
  };
  // The program's keys go by input(), the chooser's (the page's DOM) by the page's keyboard: a stretch of one kind, the other
  // after something visible (docs/display.md 输入的来源与仲裁).
  const ask = async (name, pid) => {
    await paced(p);
    // The click on a chooser's button is the page's: the keyboard goes back to the program's window by being given.
    const w = (await windows(p)).filter((x) => x.pid === pid && x.kind !== 'picker').pop();
    if (w) await p.evaluate((id) => window.box.display.update(id, { focused: true }), w.id);
    await chord(p, ...app.keys[name]);
  };
  const painted = async (w) => until(p, `${app.name} has painted`, async () => (await pixels(p, w.id)) > 2000, 90000);
  const timings = {};

  // Open, over the program's window.
  const pid = await launch([A]);
  const owner = await until(p, `${app.name} shows ${A}`, () => windowOf(p, pid, app.title(A)), 90000);
  await painted(owner);
  await ask('open', pid);
  let { s, c, w } = await chooser(p, 'Open', (c) => c.rows.some((r) => r.name === `乙.${app.ext}`));
  assert.deepEqual([c.role, c.modal], ['dialog', 'true'], 'a modal dialog');
  console.log('    Open chooser:', JSON.stringify({ label: c.label, accept: c.accept.text, cancel: c.cancel.text, types: c.types, name: c.name, title: w.title }));
  const over = (await windows(p)).find((x) => x.id === owner.id);
  assert.ok(
    Math.abs(w.x + w.width / 2 - (over.x + over.width / 2)) <= 1 && Math.abs(w.y + w.height / 2 - (over.y + over.height / 2)) <= 1,
    `over the program's window: ${JSON.stringify([w, over])}`,
  );
  assert.ok(w.focused, 'the chooser has the keyboard');
  await shot(p, `${app.name}-open`);
  await p.mouse.dblclick(row(s, `乙.${app.ext}`).x, row(s, `乙.${app.ext}`).y);
  await none(p, 'Open: the chooser goes once a file is chosen');
  const second = await until(p, `${app.name} opens ${B}`, () => windowOf(p, pid, app.title(B)), 60000);
  // The path it got is the one chosen and the content is that file's: what is typed and saved goes into it.
  await p.evaluate((id) => window.box.display.update(id, { focused: true }), second.id);
  await app.type(ctx);
  await app.saveInPlace(ctx, B);
  assert.equal(await app.text(ctx, B), `beta 乙${app.typed}`, 'Save wrote the file Open chose');
  assert.equal(await app.text(ctx, A), 'alpha 甲', 'the other file is as it was');

  // Cancel: Escape, and the button; nothing opens.
  const before = (await windows(p)).filter((x) => x.pid === pid && x.kind !== 'picker').map((x) => x.id).sort();
  await ask('open', pid);
  await chooser(p, 'Open to cancel');
  // A cancel within 300 ms of the ask is taken for a portal that never showed (craft-dialogs: TOO_QUICK), and asked again.
  await p.waitForTimeout(500);
  await p.keyboard.press('Escape');
  await none(p, 'Open: the chooser goes with Escape');
  await ask('open', pid);
  ({ c } = await chooser(p, 'Open to cancel by the button'));
  await p.waitForTimeout(500);
  await click(p, c.cancel);
  await none(p, 'Open: the chooser goes with Cancel');
  await p.waitForTimeout(500);
  assert.deepEqual((await windows(p)).filter((x) => x.pid === pid && x.kind !== 'picker').map((x) => x.id).sort(), before, 'a cancel opens nothing');

  // Save As (and with the type changed when the app offers more than one): the name given, the document in that type.
  await ask('saveAs', pid);
  ({ s, c, w } = await chooser(p, 'Save As', (c) => c.types && c.types.options.length > (app.otherType ? 1 : 0)));
  assert.ok(c.name.length > 0, `a name proposed: ${JSON.stringify(c.name)}`);
  await shot(p, `${app.name}-save-as`);
  let wanted = c.types.options[0];
  if (app.otherType) {
    wanted = app.otherType(c.types.options);
    assert.ok(wanted, `a type to change to among ${JSON.stringify(c.types.options)}`);
    const index = c.types.options.indexOf(wanted);
    await p.evaluate((index) => {
      const sel = (document.querySelector('#screen > div') ?? document.body.lastElementChild).shadowRoot.querySelector('.fp-foot select');
      sel.value = String(index);
      sel.dispatchEvent(new Event('change'));
    }, index);
    s = await until(p, 'the chooser has the type', async () => {
      const x = await state(p);
      return x.pickers[0]?.types.value === String(index) && x;
    });
  }
  const chosen = `/root/Documents/${app.saveAsName}`;
  await click(p, s.pickers[0].nameAt2);
  await p.keyboard.press('Control+KeyA');
  await p.keyboard.type(app.saveAsName);
  await click(p, (await state(p)).pickers[0].accept);
  // A name that is not there: no question; one that is: the question to replace, answered.
  const next = await until(p, 'saved or asked', async () => {
    const x = await state(p);
    return !x.pickers.length ? 'saved' : x.dialog ? x : null;
  });
  if (next !== 'saved') await click(p, next.answers.find((a) => a.text === '替换'));
  await none(p, 'Save As: the chooser goes');
  await until(p, `${chosen} is there`, () => p.evaluate((f) => window.box.exists(f), chosen), 30000);
  assert.match(await app.text(ctx, chosen), app.savedAsText, `the file holds the document in the type ${wanted}`);

  // The embedder's handler never answers: no chooser, the program waits (no limit cancels for the user), its window works;
  // the handler gone, the ask is answered 2, which after 300 ms is a cancel, and the next ask has the desktop's chooser again.
  await p.evaluate(() => {
    window.unanswered = [];
    window.stopAsk = window.box.display.onFileAsk((a) => (window.unanswered.push(a.ask), new Promise(() => {})));
  });
  await ask('open', pid);
  await p.waitForTimeout(3000);
  assert.equal(await p.evaluate(() => window.unanswered.length), 1, 'the handler was asked');
  assert.equal((await pickers(p)).length, 0, 'no chooser while the handler holds the ask');
  // Its window works meanwhile: a key edits the document, which the title says.
  const titles = async () => (await windows(p)).filter((x) => x.pid === pid && x.kind !== 'picker').map((x) => x.title).join(' | ');
  const calm = await titles();
  await app.type(ctx);
  await until(p, 'the program takes keys while the ask is held', async () => (await titles()) !== calm, 8000).catch(async (e) => {
    throw new Error(`${e.message}: was ${calm}, windows ${JSON.stringify((await windows(p)).map((x) => [x.pid, x.kind, x.title, x.focused]))}`);
  });
  await p.evaluate(() => window.stopAsk());
  if (app.dismissFallback) {
    await app.dismissFallback(ctx, pid);
  } else {
    await p.waitForTimeout(1000);
  }
  await ask('open', pid);
  await chooser(p, 'Open again once the handler is gone');
  await p.waitForTimeout(500);
  await p.keyboard.press('Escape');
  await none(p, 'the chooser goes with Escape');
  await quit(pid);

  // Save: an untitled document asks where.
  const fresh = await launch([]);
  const untitled = await until(p, `${app.name} (untitled)`, () => windowOf(p, fresh), 90000);
  await painted(untitled);
  await p.evaluate((id) => window.box.display.update(id, { focused: true }), untitled.id);
  // WordCraft starts on its start screen: a blank document first (GridCraft opens one).
  if (app.blank) await app.blank(ctx, fresh);
  await app.type(ctx);
  await p.waitForTimeout(800);
  await ask('save', fresh);
  ({ s, c } = await chooser(p, 'Save (untitled)'));
  const saved = `/root/Documents/${app.saveName}`;
  await click(p, c.nameAt2);
  await p.keyboard.press('Control+KeyA');
  await p.keyboard.type(app.saveName);
  await click(p, (await state(p)).pickers[0].accept);
  await none(p, 'Save: the chooser goes');
  await until(p, `${saved} is there`, () => p.evaluate((f) => window.box.exists(f), saved), 30000);
  assert.equal(await app.text(ctx, saved), app.typed, 'the untitled document is saved where it was asked to');

  // The page gone: the portal has left the bus, the next ask is the program's own chooser, which takes a typed path.
  await p.evaluate(() => window.box.display.detach());
  timings.detached = await ownChooser(ctx, app, fresh, untitled, 'the page gone', C, () => chord(p, ...app.keys.open));
  await app.opened(ctx, fresh, C);

  await quit(fresh);

  // A page with no desktop and no handler: the portal answers 2 at once, and the program draws its own chooser. And no bus at all
  // (the address names a socket that is not there): the same. Each a program of its own, with the one window the chooser is over.
  await p.evaluate(() => window.box.display.attach(document.querySelector('#screen'), { shell: false }));
  const alone = async (env, what, target) => {
    const launched = await p.evaluate(([id, file, env]) => window.box.display.launch(id, { files: [file], env: { LANG: 'zh_CN.UTF-8', ...env } }), [app.desktop, A, env]);
    const win = await until(p, `${app.name} (${what})`, () => windowOf(p, launched, app.title(A)), 90000);
    await painted(win);
    const t = await ownChooser(ctx, app, launched, win, what, target, () => chord(p, ...app.keys.open));
    await app.opened(ctx, launched, target);
    await quit(launched);
    return t;
  };
  timings.noDesktop = await alone({}, 'a page without a desktop', D);
  timings.noBus = await alone({ DBUS_SESSION_BUS_ADDRESS: 'unix:path=/nonexistent/bus' }, 'no bus', D);
  await p.evaluate(() => window.box.display.detach());
  return timings;
}

/**
 * The program's own chooser (no portal answers): `ask()` sent, it is drawn within a bound, and a path typed in its File name field
 * and Enter. Its fields are found in the window's picture: the boxes of 150 to 260 pixels, a gray border (a blue one: the
 * focus), from the top: Folder path, File name, File type. Returns the milliseconds from `ask()` to the chooser seen.
 */
async function ownChooser({ p, assert, input: send }, app, pid, win, what, target, ask) {
  const fields = () => p.evaluate(async ([id]) => {
    const png = await window.box.display.screenshot({ window: id });
    if (!png?.length) return null;
    const bitmap = await createImageBitmap(new Blob([png], { type: 'image/png' }));
    const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0);
    const { width, height } = bitmap;
    bitmap.close();
    const { data } = ctx.getImageData(0, 0, width, height);
    const gray = (i) => data[i] === data[i + 1] && data[i + 1] === data[i + 2] && data[i] > 100 && data[i] < 215;
    const blue = (i) => data[i + 2] - data[i] > 80 && data[i + 2] > data[i + 1];
    const found = [];
    for (let y = Math.floor(height / 4); y < Math.floor((height * 3) / 4); y++) {
      for (const [kind, is] of [['gray', gray], ['blue', blue]]) {
        let start = -1;
        for (let x = 0; x <= width; x++) {
          if (x < width && is(4 * (y * width + x))) start = start < 0 ? x : start;
          else {
            if (start >= 0 && x - start >= 150 && x - start <= 260) found.push({ y, x0: start, x1: x, kind });
            start = -1;
          }
        }
      }
    }
    // Rows of one box together: its top border to its bottom.
    const boxes = [];
    for (const f of found) {
      const last = boxes[boxes.length - 1];
      if (last && f.y - last.y1 <= 1 && Math.abs(f.x0 - last.x0) <= 3) {
        last.y1 = f.y;
        last.blue ||= f.kind === 'blue';
      } else boxes.push({ y0: f.y, y1: f.y, x0: f.x0, x1: f.x1, blue: f.kind === 'blue' });
    }
    // A box is a field when its two borders (top, bottom) are there, 15 to 45 pixels apart; the other rows are lines of the text.
    const k = width / window.innerWidth;
    return { width, height, k, boxes: boxes.filter((b) => b.y1 - b.y0 >= 0).map((b) => ({ ...b })) };
  }, [win.id]);
  // The fields: the boxes whose top border has a bottom border 15-45 pixels under it, of the same x.
  const named = (f) => {
    // Those near the middle of the window, where the chooser is (the program's own boxes of this size are at its sides).
    const tops = (f?.boxes ?? []).filter((b) => Math.abs((b.x0 + b.x1) / 2 - f.width / 2) < 160);
    return tops.filter((b, i) => tops.some((c, j) => j > i && Math.abs(c.x0 - b.x0) <= 3 && c.y0 - b.y1 >= 12 && c.y0 - b.y1 <= 45));
  };
  const started = performance.now();
  await ask();
  const seen = await until(p, `${what}: the program draws its own chooser`, async () => {
    const f = await fields().catch(() => null);
    return named(f).length >= 3 ? f : null;
  }, 20000);
  const ms = Math.round(performance.now() - started);
  assert.equal((await pickers(p)).length, 0, `${what}: no desktop chooser`);
  // The panel grows once it has listed its folder: click where two looks in a row agree.
  let again = named(seen);
  for (let i = 0; i < 20; i++) {
    await p.waitForTimeout(150);
    const next = named(await fields().catch(() => null));
    if (next.length === again.length && next.every((b, j) => b.y0 === again[j].y0)) break;
    again = next.length ? next : again;
  }
  const at = (await windows(p)).find((x) => x.id === win.id);
  const name = again[1];
  assert.ok(name, `${what}: the File name field among ${JSON.stringify(again)}`);
  for (let attempt = 0; attempt < 3; attempt++) {
    await input(p, [{ type: 'pointer', x: at.x + Math.round((name.x0 + 20) / seen.k * seen.k), y: at.y + name.y0 + 10 }, { type: 'button', pressed: true }, { type: 'button', pressed: false }]);
    const focused = await until(p, `${what}: the File name field has the focus`, async () => named(await fields().catch(() => null))[1]?.blue, 3000).catch(() => null);
    if (focused) break;
  }
  if (process.env.OFFICE_SHOTS) {
    const png = await p.evaluate((id) => window.box.display.screenshot({ window: id }).then((b) => Array.from(b)), win.id);
    (await import('node:fs')).writeFileSync(`${process.env.OFFICE_SHOTS}/${what.replace(/\W+/g, '-')}-before-typing.png`, Buffer.from(png));
  }
  await send([
    { type: 'key', key: 'ControlLeft', pressed: true }, { type: 'key', key: 'KeyA', pressed: true }, { type: 'key', key: 'KeyA', pressed: false }, { type: 'key', key: 'ControlLeft', pressed: false },
    ...keysFor(target), ...keysFor('\n'),
  ]);
  if (process.env.OFFICE_SHOTS) {
    await p.waitForTimeout(1500);
    const png = await p.evaluate((id) => window.box.display.screenshot({ window: id }).then((b) => Array.from(b)), win.id);
    (await import('node:fs')).writeFileSync(`${process.env.OFFICE_SHOTS}/${what.replace(/\W+/g, '-')}-after.png`, Buffer.from(png));
  }
  return { ms };
}
