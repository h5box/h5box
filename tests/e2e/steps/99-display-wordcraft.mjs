// The real WordCraft binaries use the same Wayland, GL and input paths as other desktop programs.
import fs from 'node:fs';
import path from 'node:path';
import { CLIPBOARD_TOOLS } from '../../integration/display-data-control-cases.ts';
import { keysFor } from '../../integration/display-cases.ts';
import { linkCachedImage } from '../../integration/image-cache.ts';
import {
  DOCUMENT_PATH, NO_WORDCRAFT_GPU, WORDCRAFT, WORDCRAFT_CLI, WORDCRAFT_ENV,
} from '../../integration/wordcraft-cases.ts';
import { serveEmbedders } from '../embedders.mjs';
import { clickIn } from '../frame-focus.mjs';
import { officeChooser, setup as officeSetup, startDesktop } from '../office-chooser.mjs';
import { firefoxWithGl, hasWorkerGl, startEgui, waitFor } from './99-display-egui.mjs';

const EGUI = 'egui-glow-demo';
const OPENING_LINE = 'A page from WordCraft.';
const CHINESE_EDIT = '汉字';
const DOCUMENT_FONT = 'DejaVu Sans Mono';
const PLAIN_MIME = 'text/plain;charset=utf-8';
const HTML_MIME = 'text/html';
const SAVE_AS_DIR = '/tmp/wordcraft-chooser';
const SAVE_AS_NAME = 'wordcraft-dialog.docx';
const SAVE_AS_PATH = SAVE_AS_DIR + '/' + SAVE_AS_NAME;

/** What officeChooser() (../office-chooser.mjs) needs of WordCraft. */
const OFFICE = {
  name: 'WordCraft',
  desktop: 'wordcraft.desktop',
  cli: '/usr/bin/wordcraft-cli',
  env: WORDCRAFT_ENV,
  ext: 'docx',
  saveName: 'saved.docx',
  saveAsName: 'as-text.txt',
  keys: { open: [['ControlLeft'], 'KeyO'], save: [['ControlLeft'], 'KeyS'], saveAs: [[], 'F12'] },
  typed: 'x',
  title: (file) => `${file.split('/').pop().replace(/\.[^.]*$/, '')} - 文档`,
  async make({ exec, assert }, file, text) {
    const made = await exec(['run', '--cmd', 'format.font=' + JSON.stringify({ name: DOCUMENT_FONT }), '--cmd', 'text.insert=' + JSON.stringify({ text }), '--save', file]);
    assert.equal(made.exitCode, 0, JSON.stringify(made));
  },
  async text({ exec, assert }, file) {
    const read = await exec(['text', file]);
    assert.equal(read.exitCode, 0, JSON.stringify(read));
    return read.stdout.trimEnd();
  },
  async blank({ chord, input, p, windowOf }, pid) {
    await chord(['ControlLeft'], 'KeyN');
    await p.waitForTimeout(1500);
    // The page of the new document gets the caret by a click (as composeChinese does).
    const w = await windowOf(pid);
    await input([{ type: 'pointer', x: w.x + 330, y: w.y + 295 }, { type: 'button', pressed: true }, { type: 'button', pressed: false }]);
    await p.waitForTimeout(500);
  },
  async type({ input }) {
    await input([key('End', true), key('End', false), key('KeyX', true), key('KeyX', false)]);
  },
  async saveInPlace({ p, chord, until }, file) {
    const mtime = () => p.evaluate(async (file) => (await window.box.stat(file)).mtimeMs, file);
    const before = await mtime();
    await chord(['ControlLeft'], 'KeyS');
    await until(`Ctrl+S writes ${file}`, async () => (await mtime()) !== before, 15000);
  },
  otherType: (names) => names.find((n) => /txt|text|文本/i.test(n)),
  savedAsText: /beta 乙x/,
  async opened({ p, until, windowOf }, pid, file) {
    await until(`${file} is open`, () => windowOf(pid, OFFICE.title(file)), 20000).catch(async (error) => {
      throw new Error(`${error.message}: ${JSON.stringify((await p.evaluate(() => window.box.display.windows())).map((w) => [w.pid, w.kind, w.title]))}`);
    });
  },
};

function runCli(p, args) {
  return p.evaluate(([args, env]) => window.box.exec(['/usr/bin/wordcraft-cli', ...args], { env, timeoutMs: 30000 }), [args, WORDCRAFT_ENV]);
}

async function startWordCraft(p, file, launch = false) {
  await p.evaluate(async ([file, env, launch]) => {
    const run = (window.wordCraftRun = {});
    if (launch) {
      const apps = await window.box.display.apps({ lang: 'zh_CN' });
      if (!apps.some((a) => a.id === 'wordcraft.desktop')) throw new Error('wordcraft.desktop is not registered');
      // The entry sets no chooser variable: this step is about the program's own chooser, which the variable asks for alone.
      run.pid = await window.box.display.launch('wordcraft.desktop', { files: [file], env: { LANG: env.LANG, WORDCRAFT_FILE_DIALOG: env.WORDCRAFT_FILE_DIALOG } });
      return;
    }
    window.box.exec(['/usr/bin/wordcraft', ...(file ? [file] : [])], { env, timeoutMs: 180000 }).then(
      (result) => { run.result = result; },
      (error) => { run.error = String(error); },
    );
  }, [file, WORDCRAFT_ENV, launch]);
}

function wordCraftResult(p) {
  return waitFor(() => p.evaluate(() => {
    const { result, error } = window.wordCraftRun;
    if (error) throw new Error(error);
    return result;
  }), Boolean, 'WordCraft exits', 30000);
}

function launchedWordCraftGone(p) {
  return waitFor(() => p.evaluate(async () => {
    const { pid } = window.wordCraftRun;
    const running = (await window.box.processes()).some((p) => p.pid === pid);
    const windows = (await window.box.display.windows()).filter((w) => w.pid === pid);
    return { running, windows: windows.map((w) => w.title) };
  }), ({ running, windows }) => !running && !windows.length, 'launched WordCraft closes', 30000);
}

async function createDocument(p, assert, font = DOCUMENT_FONT) {
  const result = await runCli(p, [
    'run',
    '--cmd', 'format.font=' + JSON.stringify({ name: font }),
    '--cmd', 'text.insert=' + JSON.stringify({ text: OPENING_LINE }),
    '--save', DOCUMENT_PATH,
  ]);
  assert.equal(result.exitCode, 0, JSON.stringify(result));
}

function paintedWindow(p) {
  return waitFor(() => p.evaluate(async () => {
    const { result, error, pid } = window.wordCraftRun;
    if (result || error) throw new Error('WordCraft stopped before painting: ' + JSON.stringify(window.wordCraftRun));
    const windows = await window.box.display.windows();
    const w = windows.find((w) => w.title === 'wordcraft - 文档');
    if (!w && pid && !(await window.box.processes()).some((p) => p.pid === pid)) throw new Error('wordcraft.desktop quit before painting');
    if (!w) return { titles: windows.map((w) => w.title) };
    const png = await window.box.display.screenshot({ window: w.id });
    if (!png?.length) return { window: w, colors: 0 };
    const bitmap = await createImageBitmap(new Blob([png], { type: 'image/png' }));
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
  }), (picture) => picture.colors > 8, 'WordCraft paints the document', 60000, 150).then((picture) => picture.window);
}

// The embedder's input(): by the kernel worker's own messages. The page's clicks and keys go by the screen's port, and
// nothing orders the two ways (docs/display.md 输入的来源与仲裁): one stretch of interaction takes one way, all page or
// all input(), or waits for something visible between them.
const input = (p, events) => p.evaluate((events) => window.box.display.input(events), events);
const key = (key, pressed) => ({ type: 'key', key, pressed });
const press = (name) => [key(name, true), key(name, false)];
const ctrl = (p, name) => input(p, [key('ControlLeft', true), ...press(name), key('ControlLeft', false)]);
const pointerClick = (p, x, y) => input(p, [
  { type: 'pointer', x, y }, { type: 'button', pressed: true }, { type: 'button', pressed: false },
]);
const clickDocument = (p, w) => pointerClick(p, w.x + 330, w.y + 295);
const windowTitle = (p, id) => p.evaluate(async (id) => (await window.box.display.windows()).find((w) => w.id === id)?.title, id);
const dirtyDocument = (p, w) => waitFor(() => windowTitle(p, w.id), (title) => title?.includes(' • - 文档'), 'WordCraft marks the document as edited', 15000);
const closeWindow = (p, id) => p.evaluate((id) => window.box.display.close(id), id);

function focusedIme() {
  return [...document.querySelectorAll('div')].some((el) => {
    const shadow = el.shadowRoot;
    const textarea = shadow?.querySelector('textarea.ime');
    return textarea && shadow.activeElement === textarea;
  });
}

async function composeChinese(p, w, screen, browserName) {
  // Click the first line on the document page. The viewport and scale are fixed below.
  const x = w.x + 330;
  const y = w.y + 295;
  if (!screen) {
    // Playwright's Firefox cannot direct native keyboard input into the cross-origin frame.
    await pointerClick(p, x, y);
    await waitForTextInput(p, 'WordCraft');
    await input(p, [...press('End'), ...press('KeyX')]);
    return input(p, [{ type: 'preedit', text: 'hanzi' }, { type: 'text', text: CHINESE_EDIT }]);
  }
  // The click, the keys and the commit all come from the page, through the screen's one port, in order. input() goes
  // by the kernel worker's own messages, which a busy worker may take before the click (docs/display.md
  // 输入的来源与仲裁): the keys then moved the old caret and the commit went where the click put it.
  await clickIn(p, x, y);
  await screen.waitForFunction(focusedIme, null, { timeout: 10000 });
  await p.keyboard.press('End');
  await p.keyboard.press('x');
  if (browserName === 'chromium') {
    const cdp = await p.context().newCDPSession(p);
    try {
      await cdp.send('Input.imeSetComposition', { text: 'hanzi', selectionStart: 5, selectionEnd: 5 });
      await cdp.send('Input.insertText', { text: CHINESE_EDIT });
    } finally {
      await cdp.detach();
    }
  } else {
    await p.keyboard.insertText(CHINESE_EDIT);
  }
}

function waitForTextInput(p, app) {
  return waitFor(() => p.evaluate(async () => {
    try {
      await window.box.display.input([{ type: 'preedit', text: '' }]);
      return true;
    } catch (error) {
      if (error.code !== 'EINVAL') throw error;
      return false;
    }
  }), Boolean, app + ' enables Wayland text input');
}

async function documentText(p, file, assert) {
  const read = await runCli(p, ['text', file]);
  assert.equal(read.exitCode, 0, JSON.stringify(read));
  return read.stdout.trimEnd();
}

/** Ctrl+S, by the page's keyboard where the input before it was the page's (`byPage`), else by input(). */
async function save(p, file, assert, byPage = false) {
  const mtime = () => p.evaluate(async (file) => (await window.box.stat(file)).mtimeMs, file);
  const before = await mtime();
  if (byPage) await p.keyboard.press('Control+KeyS');
  else await ctrl(p, 'KeyS');
  await waitFor(mtime, (time) => time !== before, 'Ctrl+S writes ' + file, 15000);
  return documentText(p, file, assert);
}

function readClipboard(p, mime) {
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

async function checkDocumentClipboard(p, w, assert, expected) {
  await ctrl(p, 'KeyA');
  await ctrl(p, 'KeyC');
  await waitFor(() => readClipboard(p), (text) => text === expected, 'WordCraft copies the edited document');
  const copiedHtml = await readClipboard(p, HTML_MIME);
  assert.ok(copiedHtml?.includes(expected), JSON.stringify(copiedHtml));
  assert.match(copiedHtml, /<(p|span|div)\b/i);
  assert.equal(await wlPaste(p, HTML_MIME, assert), copiedHtml);

  const rich = 'Rich paste from h5box';
  const html = '<p><strong>' + rich + '</strong></p>';
  await p.evaluate((data) => window.box.display.writeClipboard(data), { [PLAIN_MIME]: rich, [HTML_MIME]: html });
  assert.equal(await wlPaste(p, PLAIN_MIME, assert), rich);
  assert.equal(await wlPaste(p, HTML_MIME, assert), html);
  // The selection still spans the document. A Wayland paste may finish after the key returns.
  await ctrl(p, 'KeyV');
  await dirtyDocument(p, w);
  assert.equal(await save(p, DOCUMENT_PATH, assert), rich);
  const converted = await runCli(p, ['convert', DOCUMENT_PATH, '/tmp/pasted.html']);
  assert.equal(converted.exitCode, 0, JSON.stringify(converted));
  const formatted = await p.evaluate(async () => new TextDecoder().decode(await window.box.readFile('/tmp/pasted.html')));
  assert.match(formatted, /<strong>Rich paste from h5box<\/strong>/);
  return rich;
}

async function screenPixel(p, x, y) {
  const png = await p.screenshot({ clip: { x, y, width: 1, height: 1 } });
  return p.evaluate(async (png) => (await window.pngPixels(png, [[0, 0]])).pixels[0], png.toString('base64'));
}

async function dismissMissingFontNotice(p, w) {
  // At this viewport size the notice dims the right side of the white page outside its dialog.
  const paper = async () => (await screenPixel(p, w.x + 950, w.y + 540))[0];
  await waitFor(paper, (red) => red > 150 && red < 185, 'the Aptos notice dims the page', 10000);
  await p.mouse.click(w.x + 777, w.y + 575);
  await waitFor(paper, (red) => red > 245, 'the Aptos notice closes', 10000);
}

async function enterFileName(p, w, y, name) {
  // At the fixed viewport size this is the right border of the File name field
  // once the chooser has listed the fixture directory. The border turns blue on focus.
  const border = () => screenPixel(p, w.x + 661, w.y + y);
  await waitFor(border, ([r, g, b]) => r > 120 && r < 150 && r === g && g === b, 'the chooser draws the File name field', 10000, 100);
  await p.mouse.click(w.x + 570, w.y + y);
  await waitFor(border, ([r, g, b]) => b - r > 80 && b > g, 'the File name field gets focus', 10000, 100);
  await ctrl(p, 'KeyA');
  await input(p, [...keysFor(name), ...press('Enter')]);
}

async function checkBuiltInFileDialog(p, w, assert) {
  const mkdir = await p.evaluate((dir) => window.box.exec(['/bin/mkdir', dir]), SAVE_AS_DIR);
  assert.equal(mkdir.exitCode, 0, JSON.stringify(mkdir));
  const exists = (file) => p.evaluate((file) => window.box.exists(file), file);
  const title = () => windowTitle(p, w.id);
  const savedTitle = 'wordcraft-dialog - 文档';

  // The click before this was the page's: the key too, by the same port.
  await p.keyboard.press('F12');
  // Accepting a path in another folder lists that folder before saving, then remembers it for Open.
  await enterFileName(p, w, 464, SAVE_AS_PATH);
  await waitFor(() => exists(SAVE_AS_PATH), Boolean, 'built-in Save As writes the DOCX in the chosen folder');
  await waitFor(title, (name) => name === savedTitle, 'WordCraft shows the new document name');
  assert.equal(await documentText(p, SAVE_AS_PATH, assert), OPENING_LINE);

  await ctrl(p, 'KeyW');
  await waitFor(title, (name) => name === '文档', 'WordCraft closes the document');
  await ctrl(p, 'KeyO');
  await enterFileName(p, w, 452, SAVE_AS_NAME);
  // input() queues the keys. Typing before Open completes can still change the chooser's file name.
  await waitFor(title, (name) => name === savedTitle, 'built-in Open reopens the saved document');
  // Closing the notice must give the document its keyboard focus back.
  await dismissMissingFontNotice(p, w);

  // Use the browser's keyboard without clicking the reopened document.
  await p.keyboard.press('End');
  await p.keyboard.press('z');
  await dirtyDocument(p, w);
  assert.equal(await save(p, SAVE_AS_PATH, assert), OPENING_LINE + 'z');
}

async function checkEguiInterop(p, assert, wordWindow, expected) {
  await ctrl(p, 'KeyA');
  await ctrl(p, 'KeyC');
  await waitFor(() => readClipboard(p), (text) => text === expected, 'WordCraft republishes the saved text');
  await p.evaluate((name) => window.runProgram(name, []), EGUI);
  const until = (predicate, description) => waitFor(async () => {
    const run = await p.evaluate(() => window.eguiRun);
    if (run.result && !predicate(run.text)) throw new Error(`${description}: ${JSON.stringify(run.result)}`);
    return run.text;
  }, predicate, description);
  const layout = /^layout button \d+ \d+ text (\d+) (\d+) cjk /m;
  const [, tx, ty] = (await until((text) => layout.test(text), 'egui layout')).match(layout);
  const eguiWindow = await waitFor(
    () => p.evaluate(async (name) => (await window.box.display.windows()).find((w) => w.title === name && w.focused), EGUI),
    Boolean, 'egui gets the keyboard',
  );
  await pointerClick(p, eguiWindow.x + Number(tx), eguiWindow.y + Number(ty));
  await waitForTextInput(p, 'egui');
  await ctrl(p, 'KeyV');
  await until((text) => text.includes(`text ${expected}`), 'egui receives WordCraft clipboard');
  const fromEgui = expected + '!';
  await input(p, [...press('End'), ...keysFor('!')]);
  await until((text) => text.includes(`text ${fromEgui}`), 'egui edits the text');
  await ctrl(p, 'KeyA');
  await ctrl(p, 'KeyC');
  await waitFor(() => readClipboard(p), (text) => text === fromEgui, 'egui copies the edited text');
  await p.evaluate((id) => window.box.display.update(id, { focused: true }), wordWindow.id);
  await clickDocument(p, wordWindow);
  await ctrl(p, 'KeyA');
  await ctrl(p, 'KeyV');
  await dirtyDocument(p, wordWindow);
  assert.equal(await save(p, DOCUMENT_PATH, assert), fromEgui);
  await closeWindow(p, eguiWindow.id);
  const exit = await waitFor(() => p.evaluate(() => window.eguiRun.result), Boolean, 'egui closes');
  assert.equal(exit.exitCode, 0, JSON.stringify(exit));
}

export default async function ({ page, step, skip, assert, root, browserName }) {
  const appsDir = path.join(root, 'demo/apps');
  const have = (file) => fs.existsSync(path.join(appsDir, file));
  if (!have('wordcraft.wasm') || !have('wordcraft-cli.wasm')) return skip('WordCraft', 'demo/apps needs wordcraft and wordcraft-cli');
  const programs = [WORDCRAFT, WORDCRAFT_CLI, EGUI, ...CLIPBOARD_TOOLS];
  const missing = ['wordcraft.desktop', ...[EGUI, ...CLIPBOARD_TOOLS].map((app) => app + '.wasm')].filter((file) => !have(file));
  assert.deepEqual(missing, [], 'the WordCraft program package includes its desktop entry and the clipboard clients');
  // Reuse the cached uncompressed image; a fresh context and box for each embedder keep settings and selections apart.
  const { image, cleanup: cleanupImage } = await linkCachedImage(root, 'wordcraft', { appsDir, programs });
  const pages = await serveEmbedders(root);
  const frameUrl = 'http://localhost:' + pages.port + '/dist/frame.html';
  let extraFirefox;
  let browser = page.context().browser();
  const withPage = async (frame, run) => {
    const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: 1 });
    try {
      const p = await context.newPage();
      await p.goto(pages.pageAt());
      await p.evaluate(startEgui, { image, frameUrl: frame ? frameUrl : null });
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
      assert.equal(browserName, 'webkit', 'Chromium and Firefox must paint WordCraft');
      await step('WordCraft without worker WebGL 2 exits with an EGL error', () => withPage(false, async (p) => {
        await startWordCraft(p);
        const result = await wordCraftResult(p);
        assert.equal(result.timedOut, false, JSON.stringify(result));
        assert.equal(result.signal, null, JSON.stringify(result));
        assert.ok(result.exitCode > 0, JSON.stringify(result));
        assert.match(result.stdout + result.stderr, NO_WORDCRAFT_GPU);
      }));
      return;
    }

    for (const frame of [false, true]) {
      await step('WordCraft draws, edits, saves and copies a DOCX on ' + (frame ? 'a frame' : 'the page'), () => withPage(frame, async (p) => {
        await createDocument(p, assert);
        const launched = !frame;
        await startWordCraft(p, DOCUMENT_PATH, launched);
        const w = await paintedWindow(p);
        const screen = frame && browserName === 'firefox' ? null : frame
          ? p.frames().find((f) => f.url().startsWith(frameUrl)) : p;
        if (!(frame && browserName === 'firefox')) assert.ok(screen, 'the WordCraft screen exists');
        await composeChinese(p, w, screen, browserName);
        const edited = OPENING_LINE + 'x' + CHINESE_EDIT;
        // The commit was the page's (but in Firefox's frame): Ctrl+S by the same way, or it may save before the commit.
        assert.equal(await save(p, DOCUMENT_PATH, assert, Boolean(screen)), edited);
        const pasted = await checkDocumentClipboard(p, w, assert, edited);
        if (!frame && browserName === 'chromium') await checkEguiInterop(p, assert, w, pasted);
        await closeWindow(p, w.id);
        if (launched) await launchedWordCraftGone(p);
        else {
          const result = await wordCraftResult(p);
          assert.equal(result.exitCode, 0, JSON.stringify(result));
        }
      }));
    }

    if (browserName !== 'webkit') {
      await step('WordCraft restores typing after closing the Aptos notice, also after reopening a DOCX', () => withPage(false, async (p) => {
        // The box has no Aptos, so opening and reopening this document shows the missing-font notice.
        await createDocument(p, assert, 'Aptos');
        await startWordCraft(p, DOCUMENT_PATH, true);
        const w = await paintedWindow(p);
        await dismissMissingFontNotice(p, w);
        await clickIn(p, w.x + 330, w.y + 295);
        await p.waitForFunction(focusedIme, null, { timeout: 10000 });
        await checkBuiltInFileDialog(p, w, assert);
        await closeWindow(p, w.id);
        await launchedWordCraftGone(p);
      }));
      await step("WordCraft's Open, Save and Save As are the desktop's chooser (the portal): the file it gives, the type changed, cancel; its own chooser once the page is gone or there is no bus", async () => {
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
    }
  } finally {
    await extraFirefox?.close();
    await pages.close();
    cleanupImage();
  }
}
