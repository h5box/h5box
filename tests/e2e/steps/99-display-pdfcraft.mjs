// The real PdfCraft binary uses the same Wayland, GL, portal chooser and per-PID Unix control socket paths as other desktop programs.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeImage } from '../../../tools/mkimage.mjs';
import { rootfsEntries } from '../../../tools/mkrootfs.mjs';
import { NO_EGL_GPU } from '../../integration/display-cases.ts';
import {
  CHINESE_NOTE,
  CHINESE_SECOND,
  CHINESE_TITLE,
  PDFCRAFT,
  PDFCRAFT_CLI,
  PDFCRAFT_ENV,
  SCRIPTED_FORM_PATH,
  makeChinesePdf,
  makeScriptedFormPdf,
  parsePdfFormDetails,
} from '../../integration/pdfcraft-cases.ts';
import { serveEmbedders } from '../embedders.mjs';
import { pointerReaches } from '../frame-focus.mjs';
import { officeChooser, setup as officeSetup, startDesktop } from '../office-chooser.mjs';
import { firefoxWithGl, hasWorkerGl, startEgui, waitFor } from './99-display-egui.mjs';

const DOC_PATH = '/tmp/pdfcraft-e2e.pdf';
const DOC_NAME = path.posix.basename(DOC_PATH);

function writePdf(p, file, pages) {
  const bytes = Array.from(makeChinesePdf(pages));
  return p.evaluate(([f, b]) => window.box.writeFile(f, new Uint8Array(b)), [file, bytes]);
}

function runCli(p, args) {
  return p.evaluate(([args, env]) => window.box.exec(['/usr/bin/pdfcraft-cli', ...args], { env, timeoutMs: 30000 }), [args, PDFCRAFT_ENV]);
}

function runCtl(p, args) {
  return p.evaluate(([args, env]) => window.box.exec(['/usr/bin/pdfcraft', 'ctl', ...args], { env, timeoutMs: 30000 }), [args, PDFCRAFT_ENV]);
}

/** What officeChooser() (../office-chooser.mjs) needs of PdfCraft: Ctrl+B adds a bookmark (marks dirty & persists on save). */
const OFFICE = {
  name: 'PdfCraft',
  desktop: 'pdfcraft.desktop',
  cli: '/usr/bin/pdfcraft-cli',
  env: PDFCRAFT_ENV,
  ext: 'pdf',
  saveName: 'saved.pdf',
  saveAsName: 'saved-as.pdf',
  keys: { open: [['ControlLeft'], 'KeyO'], save: [['ControlLeft'], 'KeyS'], saveAs: [['ControlLeft', 'ShiftLeft'], 'KeyS'] },
  typed: '+bm',
  title: (file) => `${file.split('/').pop()} — PDF`,
  async make({ p }, file, text) {
    await writePdf(p, file, [[text]]);
  },
  async text({ exec, assert }, file) {
    const read = await exec(['text', file]);
    assert.equal(read.exitCode, 0, JSON.stringify(read));
    const info = await exec(['info', file]);
    assert.equal(info.exitCode, 0, JSON.stringify(info));
    const bm = (JSON.parse(info.stdout).bookmarks ?? 0) > 0 ? '+bm' : '';
    return `${read.stdout.trim()}${bm}`;
  },
  async blank({ p, assert, until }, pid) {
    await until('PdfCraft control socket ready', () => p.evaluate((pid) => window.box.exists(`/run/user/0/pdfcraft/control-${pid}.sock`), pid), 20000);
    const created = await runCtl(p, ['--pid', String(pid), 'ui.command', '{"id":"create.blank"}']);
    assert.equal(created.exitCode, 0, JSON.stringify(created));
    await until('PdfCraft blank document open', async () => {
      const r = await runCtl(p, ['--pid', String(pid), 'ui.state']);
      if (r.exitCode !== 0) return false;
      const st = JSON.parse(r.stdout).result;
      return st.documents?.length > 0 && st.active != null;
    }, 15000);
  },
  async type({ chord, p, until }) {
    const pid = await p.evaluate(async () => {
      const ws = await window.box.display.windows();
      return (ws.find((w) => w.kind !== 'picker' && w.focused) ?? ws.find((w) => w.kind !== 'picker'))?.pid ?? null;
    });
    await chord(['ControlLeft'], 'KeyB');
    await until('PdfCraft document becomes dirty after Ctrl+B', async () => {
      const args = pid ? ['--pid', String(pid), 'ui.state'] : ['ui.state'];
      const r = await runCtl(p, args);
      if (r.exitCode !== 0) return false;
      const st = JSON.parse(r.stdout).result;
      return st.documents?.some((d) => d.active && d.dirty === true) === true;
    }, 15000);
  },
  async saveInPlace({ p, chord, until }, file) {
    const mtime = () => p.evaluate(async (file) => (await window.box.stat(file)).mtimeMs, file);
    const before = await mtime();
    await chord(['ControlLeft'], 'KeyS');
    await until(`Ctrl+S writes ${file}`, async () => (await mtime()) !== before, 15000);
  },
  savedAsText: /beta 乙\+bm/,
  async opened({ p, until, windowOf }, pid, file) {
    await until(`${file} is open`, () => windowOf(pid, OFFICE.title(file)), 20000).catch(async (error) => {
      throw new Error(`${error.message}: ${JSON.stringify((await p.evaluate(() => window.box.display.windows())).map((w) => [w.pid, w.kind, w.title]))}`);
    });
  },
  async dismissFallback({ p, assert, until }, pid) {
    await until('Response(2) opens PdfCraft own chooser after 3 s wait', async () => {
      const r = await runCtl(p, ['--pid', String(pid), 'ui.inspect', '{"query":"文件名","limit":10}']);
      return r.exitCode === 0 && JSON.parse(r.stdout).result?.count > 0;
    }, 15000);
    const esc = await runCtl(p, ['--pid', String(pid), 'ui.key', '{"key":"Escape"}']);
    assert.equal(esc.exitCode, 0, JSON.stringify(esc));
    await until('PdfCraft own chooser closes on Escape', async () => {
      const r = await runCtl(p, ['--pid', String(pid), 'ui.inspect', '{"query":"文件名","limit":10}']);
      return r.exitCode === 0 && JSON.parse(r.stdout).result?.count === 0;
    }, 15000);
  },
};

async function startPdfCraft(p, file, launch = false) {
  await p.evaluate(async ([file, env, launch]) => {
    const run = (window.pdfCraftRun = {});
    if (launch) {
      const apps = await window.box.display.apps({ lang: 'zh_CN' });
      if (!apps.some((a) => a.id === 'pdfcraft.desktop')) throw new Error('pdfcraft.desktop is not registered');
      run.pid = await window.box.display.launch('pdfcraft.desktop', { files: file ? [file] : [], env: { LANG: env.LANG } });
      return;
    }
    window.box.exec(['/usr/bin/pdfcraft', ...(file ? [file] : [])], { env, timeoutMs: 180000 }).then(
      (result) => { run.result = result; },
      (error) => { run.error = String(error); },
    );
  }, [file, PDFCRAFT_ENV, launch]);
}

function pdfCraftResult(p) {
  return waitFor(() => p.evaluate(() => {
    const { result, error } = window.pdfCraftRun;
    if (error) throw new Error(error);
    return result;
  }), Boolean, 'PdfCraft exits', 30000);
}

function launchedPdfCraftGone(p) {
  return waitFor(() => p.evaluate(async () => {
    const { pid } = window.pdfCraftRun;
    const running = (await window.box.processes()).some((proc) => proc.pid === pid);
    const windows = (await window.box.display.windows()).filter((w) => w.pid === pid);
    return { running, windows: windows.map((w) => w.title) };
  }), ({ running, windows }) => !running && !windows.length, 'launched PdfCraft closes', 30000);
}

async function paintedWindow(p, expectedTitle) {
  const info = await waitFor(() => p.evaluate(async (expectedTitle) => {
    const { result, error, pid } = window.pdfCraftRun;
    if (result || error) throw new Error('PdfCraft stopped before painting: ' + JSON.stringify(window.pdfCraftRun));
    const windows = await window.box.display.windows();
    const w = windows.find((win) => (expectedTitle ? win.title === expectedTitle : Boolean(win.title)));
    if (!w && pid && !(await window.box.processes()).some((proc) => proc.pid === pid)) throw new Error('pdfcraft.desktop quit before painting');
    if (!w) return { titles: windows.map((win) => win.title), colors: 0 };
    const png = await window.box.display.screenshot({ window: w.id });
    if (!png?.length) return { window: w, colors: 0 };
    const bitmap = await createImageBitmap(new Blob([png], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(100, 100);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0, 100, 100);
    bitmap.close();
    const { data } = ctx.getImageData(0, 0, 100, 100);
    const colors = new Set();
    for (let i = 0; i < data.length; i += 4) if (data[i + 3] === 255) colors.add((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]);
    return { window: w, colors: colors.size };
  }, expectedTitle), (pic) => pic.colors > 8, `PdfCraft paints ${expectedTitle ?? 'window'}`, 90000, 150);
  // Started from a shell (as an agent does) or from its desktop entry, the box draws the frame: one set of window buttons.
  if (!info.window.decorated) throw new Error(`PdfCraft drew its own title bar: ${JSON.stringify(info.window)}`);
  return info.window;
}

export default async function ({ page, step, skip, assert, root, browserName }) {
  const appsDir = path.join(root, 'demo/apps');
  const have = (file) => fs.existsSync(path.join(appsDir, file));
  if (!have('pdfcraft.wasm')) return skip('PdfCraft', 'demo/apps needs pdfcraft.wasm');
  assert.ok(have('pdfcraft.desktop'), 'the PdfCraft program package includes pdfcraft.desktop');
  const image = `demo/e2e-pdfcraft-${randomBytes(4).toString('hex')}.h5img`;
  const entries = await rootfsEntries({ appsDir, programs: [PDFCRAFT, PDFCRAFT_CLI] });
  writeImage(path.join(root, image), { entries, level: 0 });
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  let extraFirefox;
  let browser = page.context().browser();
  const withPage = async (frame, run) => {
    const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: 1, locale: 'zh-CN' });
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
      assert.equal(browserName, 'webkit', 'Chromium and Firefox must paint PdfCraft');
      await step('PdfCraft without worker WebGL 2 exits with an EGL error', () => withPage(false, async (p) => {
        await startPdfCraft(p);
        const result = await pdfCraftResult(p);
        assert.equal(result.timedOut, false, JSON.stringify(result));
        assert.equal(result.signal, null, JSON.stringify(result));
        assert.ok(result.exitCode > 0, JSON.stringify(result));
        assert.match(result.stdout + result.stderr, NO_EGL_GPU);
      }));
      return;
    }

    for (const frame of [false, true]) {
      await step(`PdfCraft launches in Chinese, turns pages, adds a note, saves, and stays idle on ${frame ? 'a frame' : 'the page'}`, () =>
        withPage(frame, async (p) => {
          await writePdf(p, DOC_PATH, [[CHINESE_TITLE, '第一页内容'], [CHINESE_SECOND, '第二页内容']]);
          const launched = !frame;
          await startPdfCraft(p, DOC_PATH, launched);
          const w = await paintedWindow(p, `${DOC_NAME} — PDF`);

          // Verify control socket and Chinese UI labels on first frame.
          // The first ctl connection enables access-tree capture (keep_access_tree) for subsequent frames.
          const sock = `/run/user/0/pdfcraft/control-${w.pid}.sock`;
          await waitFor(() => p.evaluate((s) => window.box.exists(s), sock), Boolean, 'PdfCraft control socket', 20000);
          await runCtl(p, ['--pid', String(w.pid), 'ui.state']);
          const inspectFile = await waitFor(
            () => runCtl(p, ['--pid', String(w.pid), 'ui.inspect', '{"query":"文件","limit":20}']),
            (r) => r.exitCode === 0,
            'PdfCraft ui.inspect returns Chinese File widgets',
            15000,
            100,
          );
          const inspectTools = await runCtl(p, ['--pid', String(w.pid), 'ui.inspect', '{"query":"工具","limit":20}']);
          assert.equal(inspectTools.exitCode, 0, JSON.stringify(inspectTools));
          assert.ok(inspectFile.stdout.includes('合并文件') && inspectTools.stdout.includes('所有工具'), `${inspectFile.stdout}\n${inspectTools.stdout}`);

          // Turn to page 2 and verify ui.state reports page 2.
          const go2 = await runCtl(p, ['--pid', String(w.pid), 'ui.set', '{"key":"page","value":"2"}']);
          assert.equal(go2.exitCode, 0, JSON.stringify(go2));
          const st2 = await waitFor(async () => {
            const r = await runCtl(p, ['--pid', String(w.pid), 'ui.state']);
            return r.exitCode === 0 ? JSON.parse(r.stdout) : null;
          }, (s) => s?.result?.active?.page === 2 && s?.result?.active?.pages_on_screen?.length > 0, 'PdfCraft turns to page 2', 15000);

          // Add a sticky note annotation on page 2 via GUI tool + click + type, then save and verify via CLI.
          const noteTool = await runCtl(p, ['--pid', String(w.pid), 'ui.command', '{"id":"comment.note"}']);
          assert.equal(noteTool.exitCode, 0, JSON.stringify(noteTool));
          const pageRect = st2.result.active.pages_on_screen.find((x) => x.page === 2)?.rect ?? st2.result.active.pages_on_screen[0].rect;
          const cx = Math.round((pageRect[0] + pageRect[2]) / 2);
          const cy = Math.round((pageRect[1] + pageRect[3]) / 2);
          const placed = await runCtl(p, ['--pid', String(w.pid), 'ui.click', JSON.stringify({ x: cx, y: cy })]);
          assert.equal(placed.exitCode, 0, JSON.stringify(placed));
          await waitFor(async () => {
            const r = await runCtl(p, ['--pid', String(w.pid), 'ui.state']);
            return r.exitCode === 0 && JSON.parse(r.stdout)?.result?.active?.comment_composer_open === true;
          }, Boolean, 'sticky note composer opens', 15000, 100);
          const typed = await runCtl(p, ['--pid', String(w.pid), 'ui.type', JSON.stringify({ text: CHINESE_NOTE })]);
          assert.equal(typed.exitCode, 0, JSON.stringify(typed));
          const posted = await runCtl(p, ['--pid', String(w.pid), 'ui.key', '{"key":"Enter","ctrl":true}']);
          assert.equal(posted.exitCode, 0, JSON.stringify(posted));
          await waitFor(
            () => p.evaluate(async (id) => (await window.box.display.windows()).find((x) => x.id === id)?.title, w.id),
            (t) => t === `${DOC_NAME} • — PDF`,
            'PdfCraft marks document modified after adding note',
            15000,
          );

          const mtimeBefore = await p.evaluate(async (f) => (await window.box.stat(f)).mtimeMs, DOC_PATH);
          const saved = await runCtl(p, ['--pid', String(w.pid), 'ui.command', '{"id":"file.save"}']);
          assert.equal(saved.exitCode, 0, JSON.stringify(saved));
          await waitFor(
            () => p.evaluate(async (f) => (await window.box.stat(f)).mtimeMs, DOC_PATH),
            (m) => m !== mtimeBefore,
            'file.save writes updated PDF',
            15000,
          );

          // Read back saved annotation with pdfcraft-cli.
          const info = await runCli(p, ['info', DOC_PATH]);
          assert.equal(info.exitCode, 0, JSON.stringify(info));
          assert.ok(JSON.parse(info.stdout).annotations >= 1, info.stdout);
          await p.evaluate((doc) => window.box.writeFile('/tmp/read-back.json', JSON.stringify([
            { tool: 'doc_open', args: { path: doc } },
            { tool: 'comment_list', args: { doc: 1 } },
          ])), DOC_PATH);
          const comments = await runCli(p, ['run', '--script', '/tmp/read-back.json']);
          assert.equal(comments.exitCode, 0, JSON.stringify(comments));
          assert.ok(comments.stdout.includes(CHINESE_NOTE), comments.stdout);

          // Wait until GPU swaps stay unchanged for 1 consecutive second (up to 15 s), then confirm zero swaps while idle.
          if (!frame) {
            const gpu = await waitFor(() => p.workers().find((wk) => wk.url().includes('gpu.worker.js')), Boolean, 'the GPU worker', 15000);
            const swaps = () => gpu.evaluate(() => self.h5boxGpu.swaps);
            let last = await swaps();
            let stableSince = performance.now();
            await waitFor(async () => {
              const cur = await swaps();
              if (cur !== last) {
                last = cur;
                stableSince = performance.now();
              }
              return performance.now() - stableSince >= 1000;
            }, Boolean, 'PdfCraft startup swaps settle for 1 s', 15000, 200);
            const before = await swaps();
            await p.waitForTimeout(3000);
            assert.equal((await swaps()) - before, 0, 'PdfCraft must not swap frames while idle');
          }

          const quit = await runCtl(p, ['--pid', String(w.pid), 'ui.quit']);
          assert.equal(quit.exitCode, 0, JSON.stringify(quit));
          if (launched) await launchedPdfCraftGone(p);
          else {
            const r = await pdfCraftResult(p);
            assert.equal(r.exitCode, 0, JSON.stringify(r));
          }
        }));
    }

    if (browserName !== 'webkit') {
      await step('PdfCraft opens a scripted-calculation form PDF without error, fills and saves a static field silently without running JS', () =>
        withPage(false, async (p) => {
          const pdfBytes = Array.from(makeScriptedFormPdf());
          await p.evaluate(([f, b]) => window.box.writeFile(f, new Uint8Array(b)), [SCRIPTED_FORM_PATH, pdfBytes]);
          await startPdfCraft(p, SCRIPTED_FORM_PATH, true);
          const w = await paintedWindow(p, `${path.posix.basename(SCRIPTED_FORM_PATH)} — PDF`);

          const sock = `/run/user/0/pdfcraft/control-${w.pid}.sock`;
          await waitFor(() => p.evaluate((s) => window.box.exists(s), sock), Boolean, 'PdfCraft control socket (form)', 20000);
          const st1Raw = await runCtl(p, ['--pid', String(w.pid), 'ui.state']);
          assert.equal(st1Raw.exitCode, 0, JSON.stringify(st1Raw));
          const st1 = JSON.parse(st1Raw.stdout).result;
          // Opening a PDF with /OpenAction and /AA /C JavaScript shows no error dialog or notice.
          assert.equal(st1.dialog, null, st1Raw.stdout);
          assert.equal(st1.notice, null, st1Raw.stdout);
          assert.deepEqual(st1.active.page_errors, [], st1Raw.stdout);
          assert.equal(st1.documents[0]?.pages, 1, st1Raw.stdout);

          // Click `qty`, `code` (custom Keystroke /AA /K), and `label` (custom Format /AA /F) on page 1
          // (595x842 MediaBox), wait for field focus, edit each, commit with Tab, and save in place.
          const pr = st1.active.pages_on_screen[0].rect;
          const editField = async (name, pdfX, pdfYDown, text) => {
            const sx = Math.round(pr[0] + (pdfX / 595) * (pr[2] - pr[0]));
            const sy = Math.round(pr[1] + (pdfYDown / 842) * (pr[3] - pr[1]));
            assert.equal((await runCtl(p, ['--pid', String(w.pid), 'ui.click', JSON.stringify({ x: sx, y: sy })])).exitCode, 0);
            await waitFor(async () => {
              const r = await runCtl(p, ['--pid', String(w.pid), 'ui.inspect', JSON.stringify({ query: name, limit: 20 })]);
              if (r.exitCode !== 0) return false;
              return JSON.parse(r.stdout).result?.widgets?.some((wg) => wg.label === name && wg.focused === true) === true;
            }, Boolean, `form field ${name} takes focus`, 15000, 100);
            assert.equal((await runCtl(p, ['--pid', String(w.pid), 'ui.key', '{"key":"a","ctrl":true}'])).exitCode, 0);
            assert.equal((await runCtl(p, ['--pid', String(w.pid), 'ui.type', JSON.stringify({ text })])).exitCode, 0);
            assert.equal((await runCtl(p, ['--pid', String(w.pid), 'ui.key', '{"key":"Tab"}'])).exitCode, 0);
          };
          await editField('qty', 220, 123, '7'); // qty [160,708,280,730]
          await editField('code', 250, 283, 'ABC-42'); // code [160,548,340,570] (/AA /K)
          await editField('label', 250, 323, 'Visible-Label'); // label [160,508,340,530] (/AA /F)
          await waitFor(async () => {
            const r = await runCtl(p, ['--pid', String(w.pid), 'ui.state']);
            return r.exitCode === 0 && JSON.parse(r.stdout).result.documents[0]?.dirty === true;
          }, Boolean, 'scripted form becomes dirty after static edit', 15000, 100);

          const mtimeBefore = await p.evaluate(async (f) => (await window.box.stat(f)).mtimeMs, SCRIPTED_FORM_PATH);
          assert.equal((await runCtl(p, ['--pid', String(w.pid), 'ui.command', '{"id":"file.save"}'])).exitCode, 0);
          await waitFor(
            () => p.evaluate(async (f) => (await window.box.stat(f)).mtimeMs, SCRIPTED_FORM_PATH),
            (m) => m !== mtimeBefore,
            'file.save writes edited scripted form PDF',
            15000,
            100,
          );
          const st2 = JSON.parse((await runCtl(p, ['--pid', String(w.pid), 'ui.state'])).stdout).result;
          assert.equal(st2.dialog, null, JSON.stringify(st2));
          assert.ok(st2.notice === null || /^已保存/.test(st2.notice), JSON.stringify(st2));
          assert.equal(st2.documents[0]?.dirty, false, JSON.stringify(st2));

          // Verify saved bytes with independent ISO 32000 parser + pdfcraft-cli: static edits and
          // custom Keystroke/Format fields persist in both `/V` and `/AP /N` appearance streams, while JS calc is skipped.
          const savedBytes = new Uint8Array(await p.evaluate(async (f) => Array.from(await window.box.readFile(f)), SCRIPTED_FORM_PATH));
          const { values: parsedFields, appearances } = parsePdfFormDetails(savedBytes);
          assert.equal(parsedFields.get('qty'), '7', JSON.stringify([...parsedFields]));
          assert.equal(parsedFields.get('price'), '15', JSON.stringify([...parsedFields]));
          assert.equal(parsedFields.get('total'), '30', `JS calculation must stay disabled: ${JSON.stringify([...parsedFields])}`);
          assert.equal(parsedFields.get('note'), 'draft', JSON.stringify([...parsedFields]));
          assert.equal(parsedFields.get('code'), 'ABC-42', JSON.stringify([...parsedFields]));
          assert.equal(parsedFields.get('label'), 'Visible-Label', JSON.stringify([...parsedFields]));
          assert.ok(appearances.get('code')?.text.includes('ABC-42'), `code appearance missing entered text: ${JSON.stringify(appearances.get('code'))}`);
          assert.ok(appearances.get('label')?.text.includes('Visible-Label'), `label appearance missing entered text: ${JSON.stringify(appearances.get('label'))}`);

          const info = await runCli(p, ['info', SCRIPTED_FORM_PATH]);
          assert.equal(info.exitCode, 0, JSON.stringify(info));
          const parsedInfo = JSON.parse(info.stdout);
          assert.equal(parsedInfo.acroform_fields, 6, info.stdout);
          assert.equal(parsedInfo.javascript, true, info.stdout);
          assert.deepEqual(parsedInfo.repairs, [], info.stdout);
          assert.deepEqual(parsedInfo.warnings, [], info.stdout);

          // Preferences opens in its own child viewport: inspect that viewport with a positive control
          // ("填写与签名" page exists) and confirm the JavaScript page is hidden when boa_engine is not built in.
          assert.equal((await runCtl(p, ['--pid', String(w.pid), 'ui.command', '{"id":"app.preferences"}'])).exitCode, 0);
          await waitFor(async () => {
            const r = await runCtl(p, ['--pid', String(w.pid), 'ui.state']);
            return r.exitCode === 0 && JSON.parse(r.stdout).result.dialog === 'preferences';
          }, Boolean, 'preferences dialog opens', 15000, 100);
          const prefsWin = await waitFor(
            () => p.evaluate(async (mainId) => (await window.box.display.windows()).find((x) => x.id !== mainId && x.title === '首选项'), w.id),
            Boolean,
            'preferences child window appears',
            15000,
            100,
          );
          await p.evaluate((id) => window.box.display.update(id, { focused: true }), prefsWin.id);
          const posControl = await waitFor(async () => {
            const r = await runCtl(p, ['--pid', String(w.pid), 'ui.inspect', '{"viewport":"focused","query":"填写与签名","limit":20}']);
            if (r.exitCode !== 0) return null;
            const res = JSON.parse(r.stdout).result;
            return res?.viewport === 'child' && res.count > 0 ? res : null;
          }, Boolean, 'preferences child viewport inspect positive control finds 填写与签名', 15000, 100);
          assert.equal(posControl.viewport, 'child', JSON.stringify(posControl));
          assert.ok(posControl.count > 0, JSON.stringify(posControl));
          const jsWidgets = await runCtl(p, ['--pid', String(w.pid), 'ui.inspect', '{"viewport":"focused","query":"JavaScript","limit":20}']);
          assert.equal(jsWidgets.exitCode, 0, JSON.stringify(jsWidgets));
          const jsRes = JSON.parse(jsWidgets.stdout).result;
          assert.equal(jsRes.viewport, 'child', jsWidgets.stdout);
          assert.equal(jsRes.count, 0, jsWidgets.stdout);
          await p.evaluate(async (mainId) => {
            for (const win of await window.box.display.windows()) {
              if (win.id !== mainId) await window.box.display.close(win.id);
            }
          }, w.id);
          await waitFor(async () => {
            const r = await runCtl(p, ['--pid', String(w.pid), 'ui.state']);
            return r.exitCode === 0 && JSON.parse(r.stdout).result.dialog === null;
          }, Boolean, 'preferences dialog closes', 15000, 100);

          assert.equal((await runCtl(p, ['--pid', String(w.pid), 'ui.quit'])).exitCode, 0);
          await launchedPdfCraftGone(p);
        }));

      await step('PdfCraft distinguishes portal Response(2) fallback from Response(1) user cancel for both Open and Save As without wall-clock cutoffs', () =>
        withPage(false, async (p) => {
          await writePdf(p, DOC_PATH, [[CHINESE_TITLE, '门户回复码区分测试']]);
          await startPdfCraft(p, DOC_PATH, true);
          const w = await paintedWindow(p, `${DOC_NAME} — PDF`);
          const sock = `/run/user/0/pdfcraft/control-${w.pid}.sock`;
          await waitFor(() => p.evaluate((s) => window.box.exists(s), sock), Boolean, 'PdfCraft control socket (portal codes)', 20000);

          const ownChooserCount = async () => {
            const r = await runCtl(p, ['--pid', String(w.pid), 'ui.inspect', '{"query":"文件名","limit":10}']);
            assert.equal(r.exitCode, 0, JSON.stringify(r));
            return JSON.parse(r.stdout).result.count;
          };
          const dismissOwnChooser = async (label) => {
            const esc = await runCtl(p, ['--pid', String(w.pid), 'ui.key', '{"key":"Escape"}']);
            assert.equal(esc.exitCode, 0, `${label}: ${JSON.stringify(esc)}`);
            await waitFor(ownChooserCount, (n) => n === 0, `${label}: own chooser closes`, 15000, 100);
          };

          // 1. Response(1) = user cancel (immediate, <50 ms): neither Open nor Save As opens the builtin chooser or asks the portal again;
          // app stays normal.
          await p.evaluate(() => {
            window.portalAsks = [];
            window.stopPortalAsk = window.box.display.onFileAsk((a) => {
              window.portalAsks.push(a.kind);
              return { cancel: true };
            });
          });
          for (const [label, cmd, expectedAsk] of [['Open Response(1)', 'file.open', 'open'], ['Save As Response(1)', 'file.save_as', 'save']]) {
            const beforeCount = await p.evaluate(() => window.portalAsks.length);
            const r = await runCtl(p, ['--pid', String(w.pid), 'ui.command', JSON.stringify({ id: cmd })]);
            assert.equal(r.exitCode, 0, `${label}: ${JSON.stringify(r)}`);
            await waitFor(() => p.evaluate(() => window.portalAsks.length), (n) => n > beforeCount, `${label}: handler received ask`, 15000, 100);
            assert.equal(await p.evaluate(() => window.portalAsks.at(-1)), expectedAsk, label);
            // Falling back took 424–951 ms in the full regression; watch for 3 s so a slow one under load is still caught.
            const since = performance.now();
            await waitFor(async () => {
              const done = performance.now() - since >= 3000;
              assert.equal(await ownChooserCount(), 0, `${label}: must not open builtin chooser`);
              return done;
            }, Boolean, `${label}: no builtin chooser for 3 s`, 15000, 150);
            // Save As taking 1 for a retry would ask the portal a second time.
            assert.equal(await p.evaluate(() => window.portalAsks.length), beforeCount + 1, `${label}: must not ask the portal again`);
            const st = await runCtl(p, ['--pid', String(w.pid), 'ui.state']);
            assert.equal(st.exitCode, 0, `${label}: app unresponsive after cancel`);
            assert.equal(JSON.parse(st.stdout).result.dialog, null, `${label}: unexpected dialog after cancel`);
          }
          await p.evaluate(() => window.stopPortalAsk());

          // 2. Response(2) = portal unavailable (both immediate no-handler and delayed 500 ms after >300 ms): Open and Save As both fall back to builtin chooser.
          for (const [label, cmd] of [['Open Response(2) immediate', 'file.open'], ['Save As Response(2) immediate', 'file.save_as']]) {
            const r = await runCtl(p, ['--pid', String(w.pid), 'ui.command', JSON.stringify({ id: cmd })]);
            assert.equal(r.exitCode, 0, `${label}: ${JSON.stringify(r)}`);
            await waitFor(ownChooserCount, (n) => n > 0, `${label}: opens builtin chooser`, 15000, 100);
            await dismissOwnChooser(label);
          }
          for (const [label, cmd] of [['Open Response(2) delayed 500ms', 'file.open'], ['Save As Response(2) delayed 500ms', 'file.save_as']]) {
            await p.evaluate(() => {
              window.portalAsks = [];
              window.stopPortalAsk = window.box.display.onFileAsk((a) => {
                window.portalAsks.push(a.kind);
                return new Promise(() => {});
              });
            });
            const r = await runCtl(p, ['--pid', String(w.pid), 'ui.command', JSON.stringify({ id: cmd })]);
            assert.equal(r.exitCode, 0, `${label}: ${JSON.stringify(r)}`);
            await waitFor(() => p.evaluate(() => window.portalAsks.length), (n) => n >= 1, `${label}: handler held ask`, 15000, 100);
            await p.waitForTimeout(500);
            await p.evaluate(() => window.stopPortalAsk());
            await waitFor(ownChooserCount, (n) => n > 0, `${label}: opens builtin chooser even after >300ms`, 15000, 100);
            await dismissOwnChooser(label);
          }

          assert.equal((await runCtl(p, ['--pid', String(w.pid), 'ui.quit'])).exitCode, 0);
          await launchedPdfCraftGone(p);
        }));

      await step("PdfCraft's Open, Save and Save As use the desktop chooser (portal) and fall back to its own chooser without a bus", async () => {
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
        await step('PdfCraft ctl controls two desktop windows over per-PID Unix sockets without opening any TCP port on ' + (frame ? 'a frame' : 'the page'), async () => {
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
              const doc1 = '/tmp/ctl-one.pdf';
              const doc2 = '/tmp/ctl-two.pdf';
              await writePdf(p, doc1, [['窗口一第一页'], ['窗口一第二页']]);
              await writePdf(p, doc2, [['窗口二第一页'], ['窗口二第二页']]);

              const launchDoc = (file) => p.evaluate(
                ([file, env]) => window.box.display.launch('pdfcraft.desktop', { files: [file], env: { LANG: env.LANG } }),
                [file, PDFCRAFT_ENV],
              );
              // PdfCraft hands a second plain launch over to the running instance via single_instance;
              // --new-window starts a second independent process with its own control-<pid>.sock.
              const launchNewWindow = (file) => p.evaluate(async ([file, env]) => {
                const proc = window.box.run('/usr/bin/pdfcraft', ['--new-window', file], {
                  env: { ...env, XDG_RUNTIME_DIR: '/run/user/0', WAYLAND_DISPLAY: 'wayland-0' },
                });
                return proc.started;
              }, [file, PDFCRAFT_ENV]);
              const waitReady = (pid, expectedTitle) => waitFor(() => p.evaluate(async ([pid, expectedTitle]) => {
                const wins = await window.box.display.windows();
                const w = wins.find((x) => x.pid === pid && x.title === expectedTitle);
                if (!w) return { titles: wins.map((x) => [x.pid, x.title]), sock: false, colors: 0 };
                const sock = `/run/user/0/pdfcraft/control-${pid}.sock`;
                if (!(await window.box.exists(sock))) return { window: w, sock: false, colors: 0 };
                const png = await window.box.display.screenshot({ window: w.id });
                if (!png?.length) return { window: w, sock: true, colors: 0 };
                return { window: w, sock: true, colors: png.length };
              }, [pid, expectedTitle]), (r) => r.sock && r.colors > 2000, `PdfCraft ${expectedTitle} ready`, 90000, 150).then((r) => r.window);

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

              const pid1 = await launchDoc(doc1);
              await waitReady(pid1, 'ctl-one.pdf — PDF');
              const pid2 = await launchNewWindow(doc2);
              const w2 = await waitReady(pid2, 'ctl-two.pdf — PDF');

              // --list reports both windows.
              const listed = await runCtl(p, ['--list']);
              assert.equal(listed.exitCode, 0, JSON.stringify(listed));
              const items = listed.stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
              assert.ok(items.some((x) => x.pid === pid1 && JSON.stringify(x.documents).includes('ctl-one')), listed.stdout);
              assert.ok(items.some((x) => x.pid === pid2 && JSON.stringify(x.documents).includes('ctl-two')), listed.stdout);

              // Turn page on pid1 only; pid2 stays on page 1.
              const turn1 = await runCtl(p, ['--pid', String(pid1), 'ui.set', '{"key":"page","value":"2"}']);
              assert.equal(turn1.exitCode, 0, JSON.stringify(turn1));
              const burst = await Promise.all(
                Array.from({ length: 8 }, () => runCtl(p, ['--pid', String(pid1), 'ui.state'])),
              );
              for (const r of burst) {
                assert.equal(r.exitCode, 0, JSON.stringify(r));
                assert.equal(JSON.parse(r.stdout).result.active.page, 2, r.stdout);
              }
              const st2 = await runCtl(p, ['--pid', String(pid2), 'ui.state']);
              assert.equal(st2.exitCode, 0, JSON.stringify(st2));
              assert.equal(JSON.parse(st2.stdout).result.active.page, 1, st2.stdout);

              // No TCP ports opened, and onPortal never fired.
              const net = await p.evaluate(async () => {
                const read = async (f) => (await window.box.exists(f)) ? new TextDecoder().decode(await window.box.readFile(f)).trim().split('\n').slice(1).filter(Boolean) : [];
                return { portals: window.ctlPortals, tcp: await read('/proc/net/tcp'), tcp6: await read('/proc/net/tcp6') };
              });
              assert.deepEqual(net.portals, [], 'onPortal must not fire for Unix control sockets');
              assert.deepEqual(net.tcp, [], '/proc/net/tcp must stay empty');
              assert.deepEqual(net.tcp6, [], '/proc/net/tcp6 must stay empty');

              // Close window 2 via shell close button (or ui.quit in cross-origin Firefox frame) and verify socket cleanup.
              const screen = frame ? p.frames().find((f) => f.url().startsWith(frameUrl)) : p;
              if (screen) {
                await p.evaluate((id) => window.box.display.update(id, { focused: true }), w2.id);
                const btn = await waitFor(() => screen.evaluate(closeButtonOf, w2.id), (b) => b && b.hit, 'PdfCraft window 2 close button reachable', 15000, 100);
                const offset = frame ? await (await screen.frameElement()).boundingBox() : { x: 0, y: 0 };
                const cx = Math.round(offset.x + btn.x + btn.width / 2);
                const cy = Math.round(offset.y + btn.y + btn.height / 2);
                if (frame) await pointerReaches(p, screen, cx, cy);
                await p.mouse.click(cx, cy);
              } else {
                const q2 = await runCtl(p, ['--pid', String(pid2), 'ui.quit']);
                assert.equal(q2.exitCode, 0, JSON.stringify(q2));
              }
              await waitFor(() => p.evaluate(async (p2) => {
                const procs = await window.box.processes();
                const sock = await window.box.exists(`/run/user/0/pdfcraft/control-${p2}.sock`);
                return { alive: procs.some((x) => x.pid === p2), sock };
              }, pid2), (s) => !s.alive && !s.sock, 'PdfCraft window 2 exits and removes socket', 30000, 150);

              const q1 = await runCtl(p, ['--pid', String(pid1), 'ui.quit']);
              assert.equal(q1.exitCode, 0, JSON.stringify(q1));
              await waitFor(() => p.evaluate(async (p1) => {
                const procs = await window.box.processes();
                const sock = await window.box.exists(`/run/user/0/pdfcraft/control-${p1}.sock`);
                return { alive: procs.some((x) => x.pid === p1), sock };
              }, pid1), (s) => !s.alive && !s.sock, 'PdfCraft window 1 exits and removes socket', 30000, 150);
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
