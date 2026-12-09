// The real GridCraft binaries use the same Wayland, GL, clipboard and agent desktop tool paths as other desktop programs.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeImage } from '../../../tools/mkimage.mjs';
import { rootfsEntries } from '../../../tools/mkrootfs.mjs';
import { CLIPBOARD_TOOLS } from '../../integration/display-data-control-cases.ts';
import {
  CHINESE_LABEL,
  FORMULA_TEXT,
  FORMULA_VALUE,
  GRIDCRAFT,
  GRIDCRAFT_CLI,
  GRIDCRAFT_ENV,
  WORKBOOK_PATH,
  WPS_DISPIMG_FIXTURE,
  WPS_DISPIMG_PATH,
} from '../../integration/gridcraft-cases.ts';
import { NO_EGL_GPU, keysFor } from '../../integration/display-cases.ts';
import { serveEmbedders } from '../embedders.mjs';
import { pointerReaches } from '../frame-focus.mjs';
import { officeChooser, setup as officeSetup, startDesktop } from '../office-chooser.mjs';
import { firefoxWithGl, hasWorkerGl, startEgui, waitFor } from './99-display-egui.mjs';

const PLAIN_MIME = 'text/plain;charset=utf-8';
const HTML_MIME = 'text/html';
const SAVE_AS_DIR = '/tmp/gridcraft-chooser';
const SAVE_AS_NAME = 'gridcraft-dialog.xlsx';
const SAVE_AS_PATH = `${SAVE_AS_DIR}/${SAVE_AS_NAME}`;
const WORKBOOK_NAME = path.posix.basename(WORKBOOK_PATH);

const keyEvent = (key, pressed) => ({ type: 'key', key, pressed });

/** What officeChooser() (../office-chooser.mjs) needs of GridCraft: A1 is the text, A2 what the keyboard types (two different keys: the same one twice in one input() is one). */
const OFFICE = {
  name: 'GridCraft',
  desktop: 'gridcraft.desktop',
  cli: '/usr/bin/gridcraft-cli',
  env: GRIDCRAFT_ENV,
  ext: 'xlsx',
  saveName: 'saved.xlsx',
  saveAsName: 'as-csv.csv',
  keys: { open: [['ControlLeft'], 'KeyO'], save: [['ControlLeft'], 'KeyS'], saveAs: [['ControlLeft', 'ShiftLeft'], 'KeyS'] },
  typed: '\nab',
  title: (file) => file.split('/').pop(),
  async make({ exec, assert }, file, text) {
    const made = await exec(['run', '--cmd', `cell.set=${JSON.stringify({ cell: 'A1', input: text })}`, '--out', file]);
    assert.equal(made.exitCode, 0, JSON.stringify(made));
  },
  async text({ exec, assert }, file) {
    const read = await exec(['cat', file, '--range', 'A1:A2']);
    assert.equal(read.exitCode, 0, JSON.stringify(read));
    return read.stdout.trimEnd();
  },
  async type({ input, p }) {
    // A key at a time: GridCraft takes one edit key a frame, and one input() is one batch of events.
    for (const events of [[keyEvent('ArrowDown', true), keyEvent('ArrowDown', false)], ...keysFor('ab').reduce((all, e, i) => (i % 2 ? (all.at(-1).push(e), all) : [...all, [e]]), []), keysFor('\n')]) {
      await input(events);
      await p.waitForTimeout(150);
    }
  },
  async saveInPlace({ p, chord, until }, file) {
    const mtime = () => p.evaluate(async (file) => (await window.box.stat(file)).mtimeMs, file);
    const before = await mtime();
    await chord(['ControlLeft'], 'KeyS');
    await until(`Ctrl+S writes ${file}`, async () => (await mtime()) !== before, 15000);
  },
  otherType: (names) => names.find((n) => /csv/i.test(n)),
  savedAsText: /beta 乙\nab/,
  async opened({ p, until, windowOf }, pid, file) {
    await until(`${file} is open`, () => windowOf(pid, OFFICE.title(file)), 20000).catch(async (error) => {
      throw new Error(`${error.message}: ${JSON.stringify((await p.evaluate(() => window.box.display.windows())).map((w) => [w.pid, w.kind, w.title]))}`);
    });
  },
};

function runCli(p, args) {
  return p.evaluate(([args, env]) => window.box.exec(['/usr/bin/gridcraft-cli', ...args], { env, timeoutMs: 30000 }), [args, GRIDCRAFT_ENV]);
}

function tool(p, name, args) {
  return p.evaluate(([n, a]) => window.agent.runTool(window.kit, n, a), [name, args]);
}

async function createWorkbook(p, assert) {
  const result = await runCli(p, [
    'run',
    '--cmd', `cell.set=${JSON.stringify({ cell: 'A1', input: CHINESE_LABEL })}`,
    '--cmd', 'cell.set={"cell":"B1","input":"12"}',
    '--cmd', 'cell.set={"cell":"B2","input":"30"}',
    '--cmd', `cell.set=${JSON.stringify({ cell: 'B3', input: FORMULA_TEXT })}`,
    '--out', WORKBOOK_PATH,
  ]);
  assert.equal(result.exitCode, 0, JSON.stringify(result));
}

async function startGridCraft(p, file, launch = false) {
  await p.evaluate(async ([file, env, launch]) => {
    const run = (window.gridCraftRun = {});
    if (launch) {
      const apps = await window.box.display.apps({ lang: 'zh_CN' });
      if (!apps.some((a) => a.id === 'gridcraft.desktop')) throw new Error('gridcraft.desktop is not registered');
      // The entry sets no chooser variable: the steps that use the program's own chooser ask for it alone.
      run.pid = await window.box.display.launch('gridcraft.desktop', { files: file ? [file] : [], env: { LANG: env.LANG, GRIDCRAFT_FILE_DIALOG: env.GRIDCRAFT_FILE_DIALOG } });
      return;
    }
    window.box.exec(['/usr/bin/gridcraft', ...(file ? [file] : [])], { env, timeoutMs: 180000 }).then(
      (result) => { run.result = result; },
      (error) => { run.error = String(error); },
    );
  }, [file, GRIDCRAFT_ENV, launch]);
}

function gridCraftResult(p) {
  return waitFor(() => p.evaluate(() => {
    const { result, error } = window.gridCraftRun;
    if (error) throw new Error(error);
    return result;
  }), Boolean, 'GridCraft exits', 30000);
}

function launchedGridCraftGone(p) {
  return waitFor(() => p.evaluate(async () => {
    const { pid } = window.gridCraftRun;
    const running = (await window.box.processes()).some((proc) => proc.pid === pid);
    const windows = (await window.box.display.windows()).filter((w) => w.pid === pid);
    return { running, windows: windows.map((w) => w.title) };
  }), ({ running, windows }) => !running && !windows.length, 'launched GridCraft closes', 30000);
}

async function paintedWindow(p, expectedTitle) {
  const windowInfo = await waitFor(() => p.evaluate(async (expectedTitle) => {
    const { result, error, pid } = window.gridCraftRun;
    if (result || error) throw new Error('GridCraft stopped before painting: ' + JSON.stringify(window.gridCraftRun));
    const windows = await window.box.display.windows();
    const w = windows.find((win) => (expectedTitle ? win.title === expectedTitle : Boolean(win.title)));
    if (!w && pid && !(await window.box.processes()).some((proc) => proc.pid === pid)) throw new Error('gridcraft.desktop quit before painting');
    if (!w) return { titles: windows.map((win) => win.title), colors: 0 };
    // GridCraft draws only when something changes: the screenshot reads the last frame it showed (docs/display.md).
    const shot = await window.agent.runTool(window.kit, 'desktop_look', { action: 'screenshot', window: w.id });
    if (shot.isError || !shot.images?.length) return { window: w, colors: 0 };
    const bitmap = await createImageBitmap(new Blob([shot.images[0].data], { type: shot.images[0].mimeType }));
    const canvas = new OffscreenCanvas(100, 100);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0, 100, 100);
    bitmap.close();
    const { data } = ctx.getImageData(0, 0, 100, 100);
    const colors = new Set();
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] === 255) colors.add((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]);
    }
    return { window: w, colors: colors.size };
  }, expectedTitle), (picture) => picture.colors > 8, 'GridCraft paints the workbook', 60000, 150);
  // Started from a shell (as an agent does) or from its desktop entry, the box draws the frame: one set of window buttons.
  if (!windowInfo.window.decorated) throw new Error(`GridCraft drew its own title bar: ${JSON.stringify(windowInfo.window)}`);
  // Also take a full-screen screenshot through the agent tool so subsequent desktop_input coordinates are anchored.
  await tool(p, 'desktop_look', { action: 'screenshot' });
  return windowInfo.window;
}

const windowTitle = (p, id) => p.evaluate(async (id) => (await window.box.display.windows()).find((w) => w.id === id)?.title, id);

async function readClipboard(p, mime) {
  return p.evaluate(async (mime) => {
    if (!mime) return window.box.display.readClipboard();
    const bytes = await window.box.display.readClipboard(mime);
    return bytes && new TextDecoder().decode(bytes);
  }, mime);
}

async function wlPaste(p, mime, assert) {
  const pasted = await p.evaluate((mime) => window.box.exec(['/usr/bin/wl-paste', '--no-newline', '--type', mime], { timeoutMs: 15000 }), mime);
  assert.equal(pasted.exitCode, 0, JSON.stringify(pasted));
  return pasted.stdout;
}

async function checkClipboard(p, w, assert) {
  // Select A1 (initial focus on open) and copy via agent desktop_input.
  const copy = await tool(p, 'desktop_input', { actions: [{ type: 'key', keys: 'ctrl+c' }] });
  assert.equal(copy.isError, false, copy.content);
  await waitFor(() => readClipboard(p), (text) => text?.includes(CHINESE_LABEL), 'GridCraft copies A1 to clipboard', 15000);
  const copiedHtml = await readClipboard(p, HTML_MIME);
  assert.ok(copiedHtml?.includes(CHINESE_LABEL), JSON.stringify(copiedHtml));
  assert.equal(await wlPaste(p, PLAIN_MIME, assert), await readClipboard(p));

  // Write clipboard from host and paste into B4 via agent desktop_input.
  const pastedValue = '99';
  const write = await tool(p, 'desktop_manage', { action: 'write_clipboard', text: pastedValue });
  assert.equal(write.isError, false, write.content);
  const paste = await tool(p, 'desktop_input', {
    actions: [{ type: 'key', keys: 'Right' }, { type: 'key', keys: 'Down', repeat: 3 }, { type: 'key', keys: 'ctrl+v' }],
  });
  assert.equal(paste.isError, false, paste.content);
  // The paste reads the Wayland offer after the key returns: save once the title says it is edited.
  await waitFor(() => windowTitle(p, w.id), (title) => title === `${WORKBOOK_NAME} — Edited`, 'the paste edits the workbook', 15000);
  const save = await tool(p, 'desktop_input', { actions: [{ type: 'key', keys: 'ctrl+s' }] });
  assert.equal(save.isError, false, save.content);
  await waitFor(() => windowTitle(p, w.id), (title) => title === WORKBOOK_NAME, 'Ctrl+S clears the Edited title marker', 15000);
  const cat = await runCli(p, ['cat', WORKBOOK_PATH, '--range', 'B4:B4']);
  assert.equal(cat.exitCode, 0, JSON.stringify(cat));
  assert.ok(cat.stdout.includes(pastedValue), cat.stdout);
}

/** A column of the agent's screenshot of the screen: the pixels at screen x from y0 to y1 (its picture may be scaled). */
async function screenColumn(p, x, y0, y1) {
  return p.evaluate(async ([x, y0, y1]) => {
    const shot = await window.agent.runTool(window.kit, 'desktop_look', { action: 'screenshot' });
    const { data, mimeType, width } = shot.images[0];
    const k = width / innerWidth; // the display is as wide as the page (startEgui)
    const bitmap = await createImageBitmap(new Blob([data], { type: mimeType }));
    const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    const column = [];
    for (let y = y0; y < y1; y++) column.push(Array.from(ctx.getImageData(Math.round(x * k), Math.round(y * k), 1, 1).data));
    return { k, column };
  }, [x, y0, y1]);
}

/** The middle y of the first run of at least 15 pixels in `column` (from y0) that `is` takes. */
function run(column, y0, is) {
  for (let y = 0, start = -1; y <= column.length; y++) {
    if (y < column.length && is(column[y])) start = start < 0 ? y : start;
    else if (start >= 0 && y - start >= 15) return y0 + ((start + y) >> 1);
    else start = -1;
  }
  return null;
}

async function enterBuiltInChooserPath(p, w, targetPath, assert) {
  // The craft-dialogs panel is centred on the window, its height going with the folder's list: its File name field's
  // right border is 59 px right of the centre, gray until it has the focus (the Folder path field has it first), then blue.
  const at = await p.evaluate((id) => window.box.display.windows().then((ws) => ws.find((x) => x.id === id)), w.id);
  const [cx, cy] = [at.x + Math.floor(at.width / 2), at.y + Math.floor(at.height / 2)];
  const [y0, y1] = [cy - 200, cy + 200];
  const gray = ([r, g, b]) => r > 170 && r < 200 && r === g && g === b;
  const blue = ([r, g, b]) => b - r > 80 && b > g;
  // The panel grows once it has listed the folder: click where two looks in a row agree, and look again if it moved.
  let focused = false;
  for (let attempt = 0; attempt < 3 && !focused; attempt++) {
    let y = null;
    const { k } = await waitFor(async () => {
      const r = await screenColumn(p, cx + 59, y0, y1);
      const now = run(r.column, y0, gray);
      const stable = now !== null && now === y;
      y = now;
      return { ...r, stable };
    }, ({ stable }) => stable, 'the chooser draws the File name field', 15000, 150);
    const click = await tool(p, 'desktop_input', { actions: [{ type: 'click', x: Math.round((cx - 36) * k), y: Math.round(y * k) }] });
    assert.equal(click.isError, false, click.content);
    focused = await waitFor(() => screenColumn(p, cx + 59, y0, y1), ({ column }) => run(column, y0, blue) !== null, 'the File name field gets focus', 3000, 100)
      .then(() => true, () => false);
  }
  assert.ok(focused, 'the File name field gets focus');
  const submit = await tool(p, 'desktop_input', { actions: [{ type: 'key', keys: 'ctrl+a' }, { type: 'type', text: targetPath }, { type: 'key', keys: 'Return' }] });
  assert.equal(submit.isError, false, submit.content);
}

async function checkBuiltInFileDialog(p, w, assert) {
  const mkdir = await p.evaluate((dir) => window.box.exec(['/bin/mkdir', '-p', dir]), SAVE_AS_DIR);
  assert.equal(mkdir.exitCode, 0, JSON.stringify(mkdir));
  const exists = (file) => p.evaluate((file) => window.box.exists(file), file);
  const title = () => windowTitle(p, w.id);

  // Trigger Save As (Ctrl+Shift+S, handled globally regardless of grid focus) -> craft-dialogs built-in FilePanel.
  const saveAs = await tool(p, 'desktop_input', { actions: [{ type: 'key', keys: 'ctrl+shift+s' }] });
  assert.equal(saveAs.isError, false, saveAs.content);
  await enterBuiltInChooserPath(p, w, SAVE_AS_PATH, assert);
  await waitFor(() => exists(SAVE_AS_PATH), Boolean, 'built-in Save As writes the XLSX in the chosen folder', 15000);
  await waitFor(title, (name) => name === SAVE_AS_NAME, 'GridCraft shows the saved workbook title', 15000);

  const cat = await runCli(p, ['cat', SAVE_AS_PATH, '--range', 'A1:B3']);
  assert.equal(cat.exitCode, 0, JSON.stringify(cat));
  assert.ok(cat.stdout.includes(CHINESE_LABEL) && cat.stdout.includes(FORMULA_VALUE), cat.stdout);
  const formulas = await runCli(p, ['cat', SAVE_AS_PATH, '--range', 'B3:B3', '--formulas']);
  assert.equal(formulas.exitCode, 0, JSON.stringify(formulas));
  assert.ok(formulas.stdout.includes(FORMULA_TEXT), formulas.stdout);

  // Reopen the original workbook via Ctrl+O -> built-in FilePanel.
  const open = await tool(p, 'desktop_input', { actions: [{ type: 'key', keys: 'ctrl+o' }] });
  assert.equal(open.isError, false, open.content);
  await enterBuiltInChooserPath(p, w, WORKBOOK_PATH, assert);
  // Each workbook has a window of its own (GridCraft's DocWindows): Open adds one for it, which the step closes again.
  const opened = await waitFor(() => p.evaluate((name) => window.box.display.windows().then((ws) => ws.find((x) => x.title === name)), WORKBOOK_NAME),
    Boolean, 'built-in Open shows the original workbook in a window', 15000);
  assert.notEqual(opened.id, w.id);
  assert.equal(await title(), SAVE_AS_NAME);
  const close = await tool(p, 'desktop_manage', { action: 'close', window: opened.id });
  assert.equal(close.isError, false, close.content);
  await waitFor(() => p.evaluate((id) => window.box.display.windows().then((ws) => ws.some((x) => x.id === id)), opened.id), (left) => !left,
    'the opened workbook window closes', 15000);
}

export default async function ({ page, step, skip, assert, root, browserName }) {
  const appsDir = path.join(root, 'demo/apps');
  const have = (file) => fs.existsSync(path.join(appsDir, file));
  if (!have('gridcraft.wasm')) return skip('GridCraft', 'demo/apps needs gridcraft.wasm');
  const programs = [GRIDCRAFT, GRIDCRAFT_CLI, ...CLIPBOARD_TOOLS];
  const missing = ['gridcraft.desktop', ...CLIPBOARD_TOOLS.map((app) => `${app}.wasm`)].filter((file) => !have(file));
  assert.deepEqual(missing, [], 'the GridCraft program package includes its desktop entry and the clipboard clients');
  const image = `demo/e2e-gridcraft-${randomBytes(4).toString('hex')}.h5img`;
  const entries = await rootfsEntries({ appsDir, programs });
  writeImage(path.join(root, image), { entries, level: 0 });
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  let extraFirefox;
  let browser = page.context().browser();
  const withPage = async (frame, run) => {
    const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: 1 });
    try {
      const p = await context.newPage();
      await p.goto(pages.pageAt());
      await p.evaluate(startEgui, { image, frameUrl: frame ? frameUrl : null });
      await p.evaluate(async () => {
        window.agent = await import('/dist/agent.js');
        window.kit = new window.agent.AgentToolkit(window.box, { desktop: true });
      });
      try {
        await run(p);
      } finally {
        await p.evaluate(() => window.box.shutdown());
      }
    } finally {
      await context.close();
    }
  };

  try {
    const gl = await hasWorkerGl(page);
    if (!gl && browserName === 'firefox') {
      extraFirefox = await firefoxWithGl();
      browser = extraFirefox.browser;
    } else if (!gl) {
      assert.equal(browserName, 'webkit', 'Chromium and Firefox must paint GridCraft');
      await step('GridCraft without worker WebGL 2 exits with an EGL error', () => withPage(false, async (p) => {
        await startGridCraft(p);
        const result = await gridCraftResult(p);
        assert.equal(result.timedOut, false, JSON.stringify(result));
        assert.equal(result.signal, null, JSON.stringify(result));
        assert.ok(result.exitCode > 0, JSON.stringify(result));
        assert.match(result.stdout + result.stderr, NO_EGL_GPU);
      }));
      return;
    }

    for (const frame of [false, true]) {
      await step(`GridCraft launches in Chinese, copies, saves via built-in chooser and round-trips on ${frame ? 'a frame' : 'the page'}`, () =>
        withPage(frame, async (p) => {
          await createWorkbook(p, assert);
          const launched = !frame;
          await startGridCraft(p, WORKBOOK_PATH, launched);
          const w = await paintedWindow(p, WORKBOOK_NAME);
          await checkClipboard(p, w, assert);
          if (!frame && browserName !== 'webkit') await checkBuiltInFileDialog(p, w, assert);
          const close = await tool(p, 'desktop_manage', { action: 'close', window: w.id });
          assert.equal(close.isError, false, close.content);
          if (launched) await launchedGridCraftGone(p);
          else {
            const result = await gridCraftResult(p);
            assert.equal(result.exitCode, 0, JSON.stringify(result));
          }
          // With gridcraft-language.patch, following LANG does not pin language in ui.json until explicitly chosen.
          const ui = await p.evaluate(async () => new TextDecoder().decode(await window.box.readFile('/root/.config/gridcraft/ui.json')));
          assert.equal(Object.hasOwn(JSON.parse(ui), 'language'), false, ui.slice(0, 300));
        }));
    }
    if (browserName !== 'webkit') {
      await step('GridCraft renders WPS DISPIMG cell images proportionally on desktop, keeps formulas, and shows #REF! for missing IDs', () =>
        withPage(false, async (p) => {
          const fixtureBytes = fs.readFileSync(path.join(root, WPS_DISPIMG_FIXTURE));
          await p.evaluate(
            ([file, bytes]) => window.box.writeFile(file, new Uint8Array(bytes)),
            [WPS_DISPIMG_PATH, Array.from(fixtureBytes)],
          );
          await startGridCraft(p, WPS_DISPIMG_PATH, true);
          const w = await paintedWindow(p, path.posix.basename(WPS_DISPIMG_PATH));
          await waitFor(
            () => p.evaluate(() => window.box.exists(`/run/user/0/gridcraft/control-${window.gridCraftRun.pid}.sock`)),
            Boolean,
            'GridCraft control socket ready for WPS DISPIMG check',
            15000,
            100,
          );
          const ctl = (args) => p.evaluate(
            ([args, env]) => window.box.exec(['/usr/bin/gridcraft', 'ctl', ...args], { env, timeoutMs: 30000 }),
            [args, GRIDCRAFT_ENV],
          );

          // Verify DISPIMG cells keep original formulas and resolve picture metadata; missing ID shows #REF!, not #NAME?.
          for (const [cell, id, width, height] of [
            ['B2', 'ID_RED_01', 64, 32],
            ['B3', 'ID_GREEN_02', 32, 64],
            ['B4', 'ID_BLUE_03', 48, 48],
          ]) {
            const res = await ctl(['cell.get', JSON.stringify({ cell })]);
            assert.equal(res.exitCode, 0, JSON.stringify(res));
            const info = JSON.parse(res.stdout).result;
            assert.equal(info.type, 'picture', res.stdout);
            assert.equal(info.formula, `=DISPIMG("${id}",1)`, res.stdout);
            assert.equal(info.input, `=DISPIMG("${id}",1)`, res.stdout);
            assert.equal(info.text, `[图片 ${id} ${width}×${height} png]`, res.stdout);
            assert.equal(info.picture?.id, id, res.stdout);
            assert.equal(info.picture?.width, width, res.stdout);
            assert.equal(info.picture?.height, height, res.stdout);
          }
          const missingRes = await ctl(['cell.get', '{"cell":"B5"}']);
          assert.equal(missingRes.exitCode, 0, JSON.stringify(missingRes));
          const missingInfo = JSON.parse(missingRes.stdout).result;
          assert.equal(missingInfo.type, 'error', missingRes.stdout);
          assert.equal(missingInfo.text, '#REF!', missingRes.stdout);
          assert.equal(missingInfo.formula, '=DISPIMG("ID_MISSING_99",1)', missingRes.stdout);

          // Select B2 so the formula bar shows =DISPIMG("ID_RED_01",1), then inspect rendered pixels in the grid.
          const sel = await ctl(['engine.execute', JSON.stringify({ command: 'selection.set', params: { cell: 'B2' } })]);
          assert.equal(sel.exitCode, 0, JSON.stringify(sel));
          const boxes = await waitFor(
            () => p.evaluate(async (id) => {
              const png = await window.box.display.screenshot({ window: id });
              if (!png?.length) return null;
              const bmp = await createImageBitmap(new Blob([png], { type: 'image/png' }));
              const c = new OffscreenCanvas(bmp.width, bmp.height);
              const ctx = c.getContext('2d', { willReadFrequently: true });
              ctx.drawImage(bmp, 0, 0);
              bmp.close();
              const { width, height } = c;
              const { data } = ctx.getImageData(0, 0, width, height);
              const yMin = Math.floor(height * 0.16);
              const yMax = Math.floor(height * 0.90);
              const mk = () => ({ count: 0, minX: width, maxX: -1, minY: height, maxY: -1 });
              const red = mk();
              const green = mk();
              const blue = mk();
              const add = (box, x, y) => {
                box.count++;
                if (x < box.minX) box.minX = x;
                if (x > box.maxX) box.maxX = x;
                if (y < box.minY) box.minY = y;
                if (y > box.maxY) box.maxY = y;
              };
              for (let y = yMin; y < yMax; y++) {
                for (let x = 0; x < width; x++) {
                  const i = (y * width + x) * 4;
                  const r = data[i], g = data[i + 1], b = data[i + 2];
                  if (r >= 210 && g <= 50 && b >= 40 && b <= 80) add(red, x, y);
                  else if (r <= 40 && g >= 175 && b >= 50 && b <= 90) add(green, x, y);
                  else if (r <= 50 && g >= 70 && g <= 110 && b >= 215) add(blue, x, y);
                }
              }
              return { width, height, red, green, blue };
            }, w.id),
            (b) => b && b.red.count >= 400 && b.green.count >= 400 && b.blue.count >= 400,
            'GridCraft paints all three WPS DISPIMG images into cells B2:B4',
            15000,
            150,
          );
          const span = (b) => ({ w: b.maxX - b.minX + 1, h: b.maxY - b.minY + 1, cy: (b.minY + b.maxY) / 2 });
          const r = span(boxes.red);
          const g = span(boxes.green);
          const b = span(boxes.blue);
          assert.ok(r.cy < g.cy && g.cy < b.cy, `rows ordered B2 < B3 < B4: ${JSON.stringify({ r, g, b })}`);
          assert.ok(r.w > r.h * 1.4, `ID_RED_01 (64x32) keeps 2:1 aspect: ${JSON.stringify(r)}`);
          assert.ok(g.h > g.w * 1.4, `ID_GREEN_02 (32x64) keeps 1:2 aspect: ${JSON.stringify(g)}`);
          assert.ok(Math.abs(b.w - b.h) <= Math.max(b.w, b.h) * 0.25, `ID_BLUE_03 (48x48) keeps 1:1 aspect: ${JSON.stringify(b)}`);

          // Edit another cell in the desktop app, save, and verify images are preserved on disk.
          const edit = await ctl(['engine.execute', JSON.stringify({ command: 'cell.set', params: { cell: 'C2', input: '15' } })]);
          assert.equal(edit.exitCode, 0, JSON.stringify(edit));
          const save = await ctl(['app.save', '{}']);
          assert.equal(save.exitCode, 0, JSON.stringify(save));
          const catAfter = await runCli(p, ['cat', WPS_DISPIMG_PATH]);
          assert.equal(catAfter.exitCode, 0, JSON.stringify(catAfter));
          assert.ok(catAfter.stdout.includes('[图片 ID_RED_01 64×32 png]'), catAfter.stdout);
          assert.ok(catAfter.stdout.includes('[图片 ID_GREEN_02 32×64 png]'), catAfter.stdout);
          assert.ok(catAfter.stdout.includes('[图片 ID_BLUE_03 48×48 png]'), catAfter.stdout);
          assert.ok(catAfter.stdout.includes('65'), catAfter.stdout);

          const close = await tool(p, 'desktop_manage', { action: 'close', window: w.id });
          assert.equal(close.isError, false, close.content);
          await launchedGridCraftGone(p);
        }));

      await step('GridCraft fast-typing header and formula column via desktop_input lands every cell accurately', () =>
        withPage(false, async (p) => {
          const fastWb = '/tmp/gridcraft-fast-type.xlsx';
          const seed = [
            ['产品', '数量', '单价'],
            ['苹果', 12, 8.5],
            ['香蕉', 30, 3.2],
            ['樱桃', 5, 42],
            ['橙子', 18, 6.0],
            ['葡萄', 10, 15.5],
          ];
          const mk = await runCli(p, [
            'run',
            '--cmd', `range.setValues=${JSON.stringify({ range: 'A1:C6', values: seed })}`,
            '--out', fastWb,
          ]);
          assert.equal(mk.exitCode, 0, JSON.stringify(mk));

          await startGridCraft(p, fastWb, true);
          const w = await paintedWindow(p, 'gridcraft-fast-type.xlsx');
          await waitFor(
            () => p.evaluate(() => window.box.exists(`/run/user/0/gridcraft/control-${window.gridCraftRun.pid}.sock`)),
            Boolean,
            'GridCraft control socket ready for fast-typing check',
            15000,
            100,
          );
          const ctl = (args) => p.evaluate(
            ([args, env]) => window.box.exec(['/usr/bin/gridcraft', 'ctl', ...args], { env, timeoutMs: 30000 }),
            [args, GRIDCRAFT_ENV],
          );

          // Navigate to D1 in one desktop_input call (click inside grid + Ctrl+Home + Right*3), then fast-type header
          // and 5 formulas in a single batched desktop_input call.
          const shot = await tool(p, 'desktop_look', { action: 'screenshot', window: w.id });
          assert.equal(shot.isError, false, shot.content);
          const nav = await tool(p, 'desktop_input', {
            window: w.id,
            actions: [
              { type: 'click', x: 90, y: 240 },
              { type: 'key', keys: 'ctrl+Home' },
              { type: 'key', keys: 'Right', repeat: 3 },
            ],
          });
          assert.equal(nav.isError, false, nav.content);

          const hdr = await tool(p, 'desktop_input', {
            actions: [
              { type: 'type', text: 'Total' },
              { type: 'key', keys: 'Return' },
            ],
          });
          assert.equal(hdr.isError, false, hdr.content);

          const formulas = await tool(p, 'desktop_input', {
            actions: [
              { type: 'type', text: '=B2*C2' }, { type: 'key', keys: 'Return' },
              { type: 'type', text: '=B3*C3' }, { type: 'key', keys: 'Return' },
              { type: 'type', text: '=B4*C4' }, { type: 'key', keys: 'Return' },
              { type: 'type', text: '=B5*C5' }, { type: 'key', keys: 'Return' },
              { type: 'type', text: '=B6*C6' }, { type: 'key', keys: 'Return' },
            ],
          });
          assert.equal(formulas.isError, false, formulas.content);

          const expected = [
            ['D1', 'Total', null, 'Total'],
            ['D2', '=B2*C2', '=B2*C2', '102'],
            ['D3', '=B3*C3', '=B3*C3', '96'],
            ['D4', '=B4*C4', '=B4*C4', '210'],
            ['D5', '=B5*C5', '=B5*C5', '108'],
            ['D6', '=B6*C6', '=B6*C6', '155'],
          ];
          for (const [cell, input, formula, text] of expected) {
            const res = await ctl(['cell.get', JSON.stringify({ cell })]);
            assert.equal(res.exitCode, 0, JSON.stringify(res));
            const info = JSON.parse(res.stdout).result;
            assert.equal(info.input, input, `${cell} input: ${res.stdout}`);
            assert.equal(info.formula, formula, `${cell} formula: ${res.stdout}`);
            assert.equal(info.text, text, `${cell} text: ${res.stdout}`);
          }
          for (let row = 1; row <= 6; row++) {
            const res = await ctl(['cell.get', JSON.stringify({ cell: `E${row}` })]);
            assert.equal(res.exitCode, 0, JSON.stringify(res));
            const info = JSON.parse(res.stdout).result;
            assert.equal(info.input, '', `E${row} must stay empty: ${res.stdout}`);
          }
          const insp = await ctl(['document.inspect', '{}']);
          assert.equal(insp.exitCode, 0, JSON.stringify(insp));
          const doc = JSON.parse(insp.stdout).result;
          assert.equal(doc.mode, 'Ready', insp.stdout);
          assert.equal(doc.activeCell, 'D7', insp.stdout);

          const saved = await ctl(['app.save', '{}']);
          assert.equal(saved.exitCode, 0, JSON.stringify(saved));
          const close = await tool(p, 'desktop_manage', { action: 'close', window: w.id });
          assert.equal(close.isError, false, close.content);
          await launchedGridCraftGone(p);
        }));

      await step("GridCraft's Open, Save and Save As are the desktop's chooser (the portal): the file it gives, the type changed, cancel; its own chooser once the page is gone or there is no bus", async () => {
        const context = await browser.newContext({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 1, locale: 'zh-CN' });
        try {
          const p = await context.newPage();
          p.on('pageerror', (e) => console.log(`    page error: ${e}`));
          await p.goto(pages.pageAt());
          await p.evaluate(officeSetup, image);
          await startDesktop(p, 'zh-CN');
          try {
            console.log('  ', JSON.stringify(await officeChooser({ p, assert, app: OFFICE })));
          } finally {
            await p.evaluate(() => window.box.shutdown());
          }
        } finally {
          await context.close();
        }
      });

      for (const frame of [false, true]) {
        await step('GridCraft ctl controls two desktop windows over per-PID Unix sockets without opening any TCP port on ' + (frame ? 'a frame' : 'the page'), async () => {
          const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: 1, locale: 'zh-CN' });
          try {
            const p = await context.newPage();
            await p.goto(pages.pageAt());
            await p.evaluate(async ({ image, frameUrl }) => {
              const { boot } = await import('/dist/h5box.js');
              const container = document.createElement('div');
              container.style.cssText = 'position:fixed; inset:0';
              document.body.append(container);
              window.box = await boot({
                rootfs: new URL('/' + image, frameUrl ?? location.href).href,
                ...(frameUrl && { frame: { url: frameUrl, parent: container } }),
              });
              window.ctlPortals = [];
              window.box.onPortal((info) => window.ctlPortals.push(info));
              await window.box.enablePortals(frameUrl ? {} : { serviceWorkerUrl: '/dist/portal.sw.js' });
              await window.box.display.enable({ width: innerWidth, height: innerHeight });
              await window.box.display.attach(container, { desktop: { lang: 'zh-CN' } });
            }, { image, frameUrl: frame ? frameUrl : null });
            try {
              const wb1 = '/tmp/ctl-one.xlsx';
              const wb2 = '/tmp/ctl-two.xlsx';
              for (const [wb, text] of [[wb1, 'SheetOne'], [wb2, 'SheetTwo']]) {
                const mk = await runCli(p, ['run', '--cmd', `cell.set=${JSON.stringify({ cell: 'A1', input: text })}`, '--out', wb]);
                assert.equal(mk.exitCode, 0, JSON.stringify(mk));
              }

              const launchWb = (file) => p.evaluate(
                ([file, env]) => window.box.display.launch('gridcraft.desktop', { files: [file], env: { LANG: env.LANG } }),
                [file, GRIDCRAFT_ENV],
              );
              const waitPainted = (pid, expectedTitle) => waitFor(() => p.evaluate(async ([pid, expectedTitle]) => {
                const wins = await window.box.display.windows();
                const w = wins.find((x) => x.pid === pid && x.title === expectedTitle);
                if (!w) return { titles: wins.map((x) => [x.pid, x.title]), colors: 0 };
                const sock = `/run/user/0/gridcraft/control-${pid}.sock`;
                if (!(await window.box.exists(sock))) return { window: w, sock: false, colors: 0 };
                const png = await window.box.display.screenshot({ window: w.id });
                if (!png?.length) return { window: w, sock: true, colors: 0 };
                const bitmap = await createImageBitmap(new Blob([png], { type: 'image/png' }));
                const canvas = new OffscreenCanvas(100, 100);
                const ctx = canvas.getContext('2d', { willReadFrequently: true });
                ctx.drawImage(bitmap, 0, 0, 100, 100);
                bitmap.close();
                const { data } = ctx.getImageData(0, 0, 100, 100);
                const colors = new Set();
                for (let i = 0; i < data.length; i += 4) if (data[i + 3] === 255) colors.add((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]);
                return { window: w, sock: true, colors: colors.size };
              }, [pid, expectedTitle]), (r) => r.sock && r.colors > 8, `GridCraft ${expectedTitle} ready`, 60000, 150).then((r) => r.window);

              const ctl = (args) => p.evaluate(
                ([args, env]) => window.box.exec(['/usr/bin/gridcraft', 'ctl', ...args], { env, timeoutMs: 30000 }),
                [args, GRIDCRAFT_ENV],
              );

              const settledShot = async (id, what) => {
                let last = null;
                for (const end = performance.now() + 15000; performance.now() < end; ) {
                  const png = await p.evaluate(async (id) => Array.from(await window.box.display.screenshot({ window: id })), id);
                  if (png?.length && last && png.length === last.length && png.every((v, i) => v === last[i])) return png;
                  last = png;
                  await p.waitForTimeout(200);
                }
                throw new Error(`${what}: window did not settle`);
              };

              const closeButtonOf = (id) => {
                const root = [...document.querySelectorAll('div')]
                  .map((el) => el.shadowRoot)
                  .find((r) => r?.querySelector(`.frame[data-window="${id}"]`));
                const b = root?.querySelector(`.frame[data-window="${id}"] .bar button.close`);
                if (!b) return null;
                const r = b.getBoundingClientRect();
                const at = root.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                return { x: r.left, y: r.top, width: r.width, height: r.height, hit: !!at && b.contains(at) };
              };

              const pid1 = await launchWb(wb1);
              const w1 = await waitPainted(pid1, 'ctl-one.xlsx');
              const beforePng = await settledShot(w1.id, 'GridCraft ctl-one before edit');

              const marker = 'CtlCellOne 中文';
              const rSet = await ctl(['engine.execute', JSON.stringify({ command: 'cell.set', params: { cell: 'C2', input: marker } })]);
              assert.equal(rSet.exitCode, 0, JSON.stringify(rSet));
              assert.equal(JSON.parse(rSet.stdout).ok, true, rSet.stdout);

              const rGet = await ctl(['cell.get', '{"cell":"C2"}']);
              assert.equal(rGet.exitCode, 0, JSON.stringify(rGet));
              assert.ok(rGet.stdout.includes(marker), rGet.stdout);

              // After waiting for a settled baseline above, a pixel change confirms the window repainted for the edit.
              await waitFor(() => p.evaluate(async ([id, before]) => {
                const after = await window.box.display.screenshot({ window: id });
                if (!after?.length) return 0;
                const decode = async (bytes) => {
                  const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
                  const c = new OffscreenCanvas(bmp.width, bmp.height);
                  const ctx = c.getContext('2d');
                  ctx.drawImage(bmp, 0, 0);
                  bmp.close();
                  return ctx.getImageData(0, 0, c.width, c.height).data;
                };
                const a = await decode(new Uint8Array(before));
                const b = await decode(after);
                let diff = 0;
                const n = Math.min(a.length, b.length);
                for (let i = 0; i < n; i += 4) if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) diff++;
                return diff;
              }, [w1.id, beforePng]), (diff) => diff > 0, 'GridCraft settled window pixels change after ctl edit', 15000, 150);

              // Concurrency: 8 simultaneous ctl calls against the same window must all succeed and keep its socket intact.
              const burst = await Promise.all(
                Array.from({ length: 8 }, () => ctl(['--pid', String(pid1), 'cell.get', '{"cell":"C2"}'])),
              );
              for (const r of burst) {
                assert.equal(r.exitCode, 0, JSON.stringify(r));
                assert.equal(JSON.parse(r.stdout).ok, true, r.stdout);
                assert.ok(r.stdout.includes(marker), r.stdout);
              }
              assert.equal(await p.evaluate((p1) => window.box.exists(`/run/user/0/gridcraft/control-${p1}.sock`), pid1), true, 'socket stays after concurrent ctl burst');
              const listedAfterBurst = await ctl(['--list']);
              assert.equal(listedAfterBurst.exitCode, 0, JSON.stringify(listedAfterBurst));
              assert.ok(
                listedAfterBurst.stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).some((x) => x.pid === pid1),
                listedAfterBurst.stdout,
              );

              // Launch a second Spreadsheets window and verify --list and --pid targeting.
              const pid2 = await launchWb(wb2);
              const w2 = await waitPainted(pid2, 'ctl-two.xlsx');
              const listed = await ctl(['--list']);
              assert.equal(listed.exitCode, 0, JSON.stringify(listed));
              const items = listed.stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
              const entry1 = items.find((x) => x.pid === pid1);
              const entry2 = items.find((x) => x.pid === pid2);
              assert.ok(entry1 && JSON.stringify(entry1.documents).includes('ctl-one'), listed.stdout);
              assert.ok(entry2 && JSON.stringify(entry2.documents).includes('ctl-two'), listed.stdout);

              for (const [pid, tag] of [[pid1, 'ONLY_SHEET_ONE'], [pid2, 'ONLY_SHEET_TWO']]) {
                const r = await ctl(['--pid', String(pid), 'engine.execute', JSON.stringify({ command: 'cell.set', params: { cell: 'D1', input: tag } })]);
                assert.equal(r.exitCode, 0, JSON.stringify(r));
              }
              const check1 = await ctl(['--pid', String(pid1), 'cell.get', '{"cell":"D1"}']);
              const check2 = await ctl(['--pid', String(pid2), 'cell.get', '{"cell":"D1"}']);
              assert.equal(check1.exitCode, 0, JSON.stringify(check1));
              assert.equal(check2.exitCode, 0, JSON.stringify(check2));
              assert.ok(check1.stdout.includes('ONLY_SHEET_ONE') && !check1.stdout.includes('ONLY_SHEET_TWO'), check1.stdout);
              assert.ok(check2.stdout.includes('ONLY_SHEET_TWO') && !check2.stdout.includes('ONLY_SHEET_ONE'), check2.stdout);

              // No TCP ports opened, and onPortal never fired.
              const net = await p.evaluate(async () => {
                const read = async (f) => (await window.box.exists(f)) ? new TextDecoder().decode(await window.box.readFile(f)).trim().split('\n').slice(1).filter(Boolean) : [];
                return { portals: window.ctlPortals, tcp: await read('/proc/net/tcp'), tcp6: await read('/proc/net/tcp6') };
              });
              assert.deepEqual(net.portals, [], 'onPortal must not fire for Unix control sockets');
              assert.deepEqual(net.tcp, [], '/proc/net/tcp must stay empty');
              assert.deepEqual(net.tcp6, [], '/proc/net/tcp6 must stay empty');

              // Close window 2 by clicking the shell's close button (save first so no unsaved prompt blocks close)
              // and verify its socket is removed; on Firefox cross-origin frame where Playwright cannot query the iframe, fall back to app.quit.
              const screen = frame ? p.frames().find((f) => f.url().startsWith(frameUrl)) : p;
              if (screen) {
                const saved2 = await ctl(['--pid', String(pid2), 'app.save', '{}']);
                assert.equal(saved2.exitCode, 0, JSON.stringify(saved2));
                await p.evaluate((id) => window.box.display.update(id, { focused: true }), w2.id);
                const btn = await waitFor(
                  () => screen.evaluate(closeButtonOf, w2.id),
                  (b) => b && b.hit,
                  'GridCraft window 2 close button reachable',
                  15000,
                  100,
                );
                const offset = frame ? await (await screen.frameElement()).boundingBox() : { x: 0, y: 0 };
                const cx = Math.round(offset.x + btn.x + btn.width / 2);
                const cy = Math.round(offset.y + btn.y + btn.height / 2);
                if (frame) await pointerReaches(p, screen, cx, cy);
                await p.mouse.click(cx, cy);
              } else {
                const quit2 = await ctl(['--pid', String(pid2), 'app.quit']);
                assert.equal(quit2.exitCode, 0, JSON.stringify(quit2));
              }
              await waitFor(() => p.evaluate(async (p2) => {
                const procs = await window.box.processes();
                const sock = await window.box.exists(`/run/user/0/gridcraft/control-${p2}.sock`);
                return { alive: procs.some((x) => x.pid === p2), sock };
              }, pid2), (s) => !s.alive && !s.sock, 'GridCraft window 2 exits via close button and removes socket', 30000, 150);

              const quit1 = await ctl(['--pid', String(pid1), 'app.quit']);
              assert.equal(quit1.exitCode, 0, JSON.stringify(quit1));
              await waitFor(() => p.evaluate(async (p1) => {
                const procs = await window.box.processes();
                const sock = await window.box.exists(`/run/user/0/gridcraft/control-${p1}.sock`);
                return { alive: procs.some((x) => x.pid === p1), sock };
              }, pid1), (s) => !s.alive && !s.sock, 'GridCraft window 1 exits via app.quit and removes socket', 30000, 150);
            } finally {
              await p.evaluate(() => window.box.shutdown());
            }
          } finally {
            await context.close();
          }
        });
      }
    }
  } finally {
    await extraFirefox?.close();
    await pages.close();
    fs.rmSync(path.join(root, image), { force: true });
  }
}
