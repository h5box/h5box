// The real WordCraft binaries use the same Wayland, GL and input paths as other desktop programs.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeImage } from '../../../tools/mkimage.mjs';
import { rootfsEntries } from '../../../tools/mkrootfs.mjs';
import {
  DOCUMENT_PATH, NO_WORDCRAFT_GPU, WORDCRAFT, WORDCRAFT_CLI, WORDCRAFT_ENV,
} from '../../integration/wordcraft-cases.ts';
import { serveEmbedders } from '../embedders.mjs';
import { clickIn } from '../frame-focus.mjs';
import { firefoxWithGl, hasWorkerGl, startEgui, waitFor } from './99-display-egui.mjs';

const EGUI = 'egui-glow-demo';
const OPENING_LINE = 'A page from WordCraft.';
const CHINESE_EDIT = '汉字';
const DOCUMENT_FONT = 'DejaVu Sans Mono';

function runCli(p, args) {
  return p.evaluate(([args, env]) => window.box.exec(['/usr/bin/wordcraft-cli', ...args], { env, timeoutMs: 30000 }), [args, WORDCRAFT_ENV]);
}

async function startWordCraft(p, file, launch = false) {
  await p.evaluate(async ([file, env, launch]) => {
    const run = (window.wordCraftRun = {});
    if (launch) {
      const apps = await window.box.display.apps({ lang: 'zh_CN' });
      if (!apps.some((a) => a.id === 'wordcraft.desktop')) throw new Error('wordcraft.desktop is not registered');
      run.pid = await window.box.display.launch('wordcraft.desktop', { files: [file], env });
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
    return pid && !(await window.box.processes()).some((p) => p.pid === pid);
  }), Boolean, 'launched WordCraft closes', 30000);
}

async function createDocument(p, assert) {
  // Choose a font the box has so the missing font notice cannot cover the document.
  const result = await runCli(p, [
    'run',
    '--cmd', 'format.font=' + JSON.stringify({ name: DOCUMENT_FONT }),
    '--cmd', 'text.insert=' + JSON.stringify({ text: OPENING_LINE }),
    '--save', DOCUMENT_PATH,
  ]);
  assert.equal(result.exitCode, 0, JSON.stringify(result));
}

function paintedWindow(p) {
  return waitFor(() => p.evaluate(async () => {
    const { result, error } = window.wordCraftRun;
    if (result || error) throw new Error('WordCraft stopped before painting: ' + JSON.stringify(window.wordCraftRun));
    const windows = await window.box.display.windows();
    const w = windows.find((w) => w.title === 'wordcraft - WordCraft');
    if (!w) return { titles: windows.map((w) => w.title) };
    const png = await window.box.display.screenshot({ window: w.id });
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

const input = (p, events) => p.evaluate((events) => window.box.display.input(events), events);
const key = (key, pressed) => ({ type: 'key', key, pressed });
const press = (name) => [key(name, true), key(name, false)];
const ctrl = (p, name) => input(p, [key('ControlLeft', true), ...press(name), key('ControlLeft', false)]);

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
  if (screen) {
    await clickIn(p, x, y);
    await screen.waitForFunction(focusedIme, null, { timeout: 10000 });
  } else {
    // Playwright's Firefox cannot direct native keyboard input into the cross-origin frame.
    await input(p, [
      { type: 'pointer', x, y }, { type: 'button', pressed: true }, { type: 'button', pressed: false },
    ]);
    await waitFor(() => p.evaluate(async () => {
      try {
        await window.box.display.input([{ type: 'preedit', text: '' }]);
        return true;
      } catch (error) {
        if (error.code !== 'EINVAL') throw error;
        return false;
      }
    }), Boolean, 'WordCraft enables Wayland text input');
  }
  await input(p, [...press('End'), ...press('KeyX')]);
  if (!screen) return input(p, [{ type: 'preedit', text: 'hanzi' }, { type: 'text', text: CHINESE_EDIT }]);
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

async function save(p, file, assert) {
  const mtime = () => p.evaluate(async (file) => (await window.box.stat(file)).mtimeMs, file);
  const before = await mtime();
  await ctrl(p, 'KeyS');
  await waitFor(mtime, (time) => time !== before, 'Ctrl+S writes ' + file, 15000);
  const read = await runCli(p, ['text', file]);
  assert.equal(read.exitCode, 0, JSON.stringify(read));
  return read.stdout.trimEnd();
}

async function checkDocumentClipboard(p, assert, expected) {
  const rich = 'Rich paste from h5box';
  await p.evaluate((text) => {
    const run = (window.wlCopyRun = { result: null, stderr: '' });
    const decoder = new TextDecoder();
    const proc = window.box.run('/usr/bin/wl-copy', ['--foreground', '--type', 'text/plain;charset=utf-8'], {
      stdin: text,
      onStderr: (bytes) => { run.stderr += decoder.decode(bytes, { stream: true }); },
    });
    proc.exited.then((status) => { run.result = status; }, (error) => { run.result = { error: String(error) }; });
  }, rich);
  await waitFor(() => p.evaluate(async () => ({ text: await window.box.display.readClipboard(), run: window.wlCopyRun })),
    (state) => state.text === rich || state.run?.result, 'wl-copy publishes text');
  await p.waitForTimeout(250);
  await ctrl(p, 'KeyV');
  const pasted = await save(p, DOCUMENT_PATH, assert);
  assert.equal(pasted, expected + rich);

  await ctrl(p, 'KeyA');
  await ctrl(p, 'KeyC');
  const copy = await waitFor(
    () => p.evaluate(() => window.box.display.readClipboard()),
    (text) => text?.trimEnd() === pasted,
    'Ctrl+C copies the edited document',
  );
  const html = await p.evaluate(async () => {
    const data = await window.box.display.readClipboard('text/html');
    return data && new TextDecoder().decode(data);
  });
  assert.ok(html?.includes(rich) && html.includes(expected), JSON.stringify({ copy, html }));
  assert.match(html, /<(p|span|div)\b/i);
}

export default async function ({ page, step, skip, assert, root, browserName }) {
  const appsDir = path.join(root, 'demo/apps');
  const have = (file) => fs.existsSync(path.join(appsDir, file));
  if (!have('wordcraft.wasm') || !have('wordcraft-cli.wasm')) return skip('WordCraft', 'demo/apps needs wordcraft and wordcraft-cli');
  const programs = [WORDCRAFT, WORDCRAFT_CLI, EGUI];
  const image = 'demo/e2e-wordcraft-' + randomBytes(4).toString('hex') + '.h5img';
  // Build just the image this step needs. A fresh context and box for each embedder keep settings and selections apart.
  const entries = await rootfsEntries({ appsDir, programs });
  writeImage(path.join(root, image), { entries, level: 0 });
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
        assert.equal(await save(p, DOCUMENT_PATH, assert), edited);
        await checkDocumentClipboard(p, assert, edited);
        await p.evaluate((id) => window.box.display.close(id), w.id);
        if (launched) await launchedWordCraftGone(p);
        else {
          const result = await wordCraftResult(p);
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
