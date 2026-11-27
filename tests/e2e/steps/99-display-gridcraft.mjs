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
  NO_GRIDCRAFT_GPU,
  WORKBOOK_PATH,
} from '../../integration/gridcraft-cases.ts';
import { serveEmbedders } from '../embedders.mjs';
import { firefoxWithGl, hasWorkerGl, startEgui, waitFor } from './99-display-egui.mjs';

const PLAIN_MIME = 'text/plain;charset=utf-8';
const HTML_MIME = 'text/html';
const SAVE_AS_DIR = '/tmp/gridcraft-chooser';
const SAVE_AS_NAME = 'gridcraft-dialog.xlsx';
const SAVE_AS_PATH = `${SAVE_AS_DIR}/${SAVE_AS_NAME}`;
const WORKBOOK_NAME = path.posix.basename(WORKBOOK_PATH);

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
      run.pid = await window.box.display.launch('gridcraft.desktop', { files: file ? [file] : [], env: { LANG: env.LANG } });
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
    const shot = await window.agent.runTool(window.kit, 'desktop_look', { action: 'screenshot', window: w.id });
    if (shot.isError || !shot.images?.length) return { window: w, colors: 0 };
    const b64 = shot.images[0].data;
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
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
    actions: [
      { type: 'key', keys: 'Right' },
      { type: 'key', keys: 'Down', repeat: 3 },
      { type: 'key', keys: 'ctrl+v' },
      { type: 'key', keys: 'ctrl+s' },
    ],
  });
  assert.equal(paste.isError, false, paste.content);
  await waitFor(() => windowTitle(p, w.id), (title) => title === WORKBOOK_NAME, 'Ctrl+S clears the Edited title marker', 15000);
  const cat = await runCli(p, ['cat', WORKBOOK_PATH, '--range', 'B4:B4']);
  assert.equal(cat.exitCode, 0, JSON.stringify(cat));
  assert.ok(cat.stdout.includes(pastedValue), cat.stdout);
}

async function enterBuiltInChooserPath(p, w, yOffset, targetPath, assert) {
  // Click the File name field of the centered craft-dialogs FilePanel, replace it and press Enter.
  // Exact pixel offsets on a 1200x900 viewport are verified on workstation in Phase 2.
  const shot = await tool(p, 'desktop_look', { action: 'screenshot' });
  assert.equal(shot.isError, false, shot.content);
  const clickAndSubmit = await tool(p, 'desktop_input', {
    actions: [
      { type: 'click', x: w.x + 570, y: w.y + yOffset },
      { type: 'key', keys: 'ctrl+a' },
      { type: 'type', text: targetPath },
      { type: 'key', keys: 'Return' },
    ],
  });
  assert.equal(clickAndSubmit.isError, false, clickAndSubmit.content);
}

async function checkBuiltInFileDialog(p, w, assert) {
  const mkdir = await p.evaluate((dir) => window.box.exec(['/bin/mkdir', '-p', dir]), SAVE_AS_DIR);
  assert.equal(mkdir.exitCode, 0, JSON.stringify(mkdir));
  const exists = (file) => p.evaluate((file) => window.box.exists(file), file);
  const title = () => windowTitle(p, w.id);

  // Trigger Save As (Ctrl+Shift+S, handled globally regardless of grid focus) -> craft-dialogs built-in FilePanel.
  const saveAs = await tool(p, 'desktop_input', { actions: [{ type: 'key', keys: 'ctrl+shift+s' }] });
  assert.equal(saveAs.isError, false, saveAs.content);
  await enterBuiltInChooserPath(p, w, 464, SAVE_AS_PATH, assert);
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
  await enterBuiltInChooserPath(p, w, 452, WORKBOOK_PATH, assert);
  await waitFor(title, (name) => name === WORKBOOK_NAME, 'built-in Open switches back to the original workbook', 15000);
}

export default async function ({ page, step, skip, assert, root, browserName }) {
  const appsDir = path.join(root, 'demo/apps');
  const have = (file) => fs.existsSync(path.join(appsDir, file));
  if (!have('gridcraft.wasm') || !have('gridcraft-cli.wasm')) return skip('GridCraft', 'demo/apps needs gridcraft and gridcraft-cli');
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
        assert.match(result.stdout + result.stderr, NO_GRIDCRAFT_GPU);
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
        }));
    }
  } finally {
    await extraFirefox?.close();
    await pages.close();
    fs.rmSync(path.join(root, image), { force: true });
  }
}
