// A box with the real wl-clipboard tools and, for the focused client, the glow eframe demo.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeImage } from '../../../tools/mkimage.mjs';
import { rootfsEntries } from '../../../tools/mkrootfs.mjs';
import { CLIPBOARD_CASES, CLIPBOARD_TOOLS, checkClipboardCase } from '../../integration/display-data-control-cases.ts';
import { serveEmbedders } from '../embedders.mjs';
import { firefoxWithGl, hasWorkerGl, startEgui, waitFor } from './99-display-egui.mjs';

const EGUI = 'egui-glow-demo';

export default async function ({ page, step, skip, assert, root, browserName }) {
  const appsDir = path.join(root, 'demo/apps');
  const hasApp = (name) => fs.existsSync(path.join(appsDir, name + '.wasm'));
  const missing = CLIPBOARD_TOOLS.filter((name) => !hasApp(name));
  if (missing.length) return skip('data control', 'demo/apps needs ' + missing.join(' and '));
  const withEgui = hasApp(EGUI);
  const image = 'demo/e2e-data-control-' + randomBytes(4).toString('hex') + '.h5img';
  const programs = withEgui ? [...CLIPBOARD_TOOLS, EGUI] : CLIPBOARD_TOOLS;
  const entries = await rootfsEntries({ appsDir, programs });
  writeImage(path.join(root, image), { entries, level: 0 });
  const pages = await serveEmbedders(root);
  const browser = page.context().browser();
  const withPage = async (browser, run) => {
    const context = await browser.newContext({ viewport: { width: 960, height: 700 }, deviceScaleFactor: 1 });
    try {
      const p = await context.newPage();
      await p.goto(pages.pageAt());
      try {
        await p.evaluate(startEgui, { image, frameUrl: null });
        await run(p);
      } finally {
        await p.evaluate(() => window.box?.shutdown());
      }
    } finally {
      await context.close();
    }
  };

  try {
    await step('data control: text, HTML and PNG transfer both ways without focus and the selection clears after exit', async () => {
      await withPage(browser, async (p) => {
        for (const fixture of CLIPBOARD_CASES) await p.evaluate(checkClipboardCase, fixture);
      });
    });
    if (!withEgui) return skip('data control with egui', 'demo/apps needs ' + EGUI);
    if (browserName === 'webkit' && !(await hasWorkerGl(page))) return skip('data control with egui', 'no worker WebGL 2');
    await step('data control: wl-copy and wl-paste exchange text with the focused egui client', async () => {
      const extra = browserName === 'firefox' && !(await hasWorkerGl(page)) ? await firefoxWithGl() : null;
      try {
        await withPage(extra?.browser ?? browser, (p) => checkEgui(p, assert));
      } finally {
        await extra?.close();
      }
    });
  } finally {
    await pages.close();
    fs.rmSync(path.join(root, image), { force: true });
  }
}

async function checkEgui(p, assert) {
  await p.evaluate((name) => window.runProgram(name, []), EGUI);
  const until = (pattern) => waitFor(async () => {
    const run = await p.evaluate(() => window.eguiRun);
    if (run.result && !pattern.test(run.text)) throw new Error(`egui exited before ${pattern}: ${JSON.stringify(run.result)}`);
    return run.text;
  }, (text) => pattern.test(text), `egui output should match ${pattern}`);
  const layout = /^layout button \d+ \d+ text (\d+) (\d+) cjk /m;
  const [, tx, ty] = (await until(layout)).match(layout);
  const w = await waitFor(
    () => p.evaluate(async (name) => (await window.box.display.windows()).find((w) => w.title === name && w.focused), EGUI),
    Boolean, 'egui has the keyboard',
  );
  const input = (events) => p.evaluate((events) => window.box.display.input(events), events);
  const key = (key, pressed) => ({ type: 'key', key, pressed });
  const press = (k) => [key(k, true), key(k, false)];
  const ctrl = (k) => input([key('ControlLeft', true), ...press(k), key('ControlLeft', false)]);
  await input([
    { type: 'pointer', x: w.x + Number(tx), y: w.y + Number(ty) },
    { type: 'button', pressed: true },
    { type: 'button', pressed: false },
  ]);
  await waitFor(() => p.evaluate(async () => {
    try {
      await window.box.display.input([{ type: 'preedit', text: '' }]);
      return true;
    } catch (error) {
      if (error.code !== 'EINVAL') throw error;
      return false;
    }
  }), Boolean, 'egui enables text input');

  const text = 'wl-copy to egui';
  await p.evaluate(async (text) => {
    const state = (window.clipboardOwner = { stderr: '', exit: null });
    const decoder = new TextDecoder();
    const owner = window.box.run('/usr/bin/wl-copy', ['--foreground', '--type', 'text/plain;charset=utf-8'], {
      stdin: text,
      onStderr: (b) => { state.stderr += decoder.decode(b, { stream: true }); },
    });
    owner.exited.then(
      (status) => { state.exit = status; },
      (error) => { state.exit = { error: String(error) }; },
    );
    await owner.started;
  }, text);
  const publication = await waitFor(
    () => p.evaluate(async () => ({ text: await window.box.display.readClipboard(), owner: window.clipboardOwner })),
    (r) => r.text === text || r.owner.exit !== null,
    'wl-copy publishes text',
  );
  assert.equal(publication.text, text, JSON.stringify(publication.owner));
  await ctrl('KeyV');
  await until(/^text wl-copy to egui$/m);
  await input([...press('End'), ...press('KeyA')]);
  await until(/^text wl-copy to eguia$/m);
  await ctrl('KeyA');
  await ctrl('KeyC');
  const cancelled = await waitFor(
    () => p.evaluate(() => window.clipboardOwner), (owner) => owner.exit !== null, 'wl-copy is cancelled by the egui selection',
  );
  assert.equal(cancelled.exit.code, 0, JSON.stringify(cancelled));
  const pasted = await p.evaluate(() => window.box.exec(['/usr/bin/wl-paste', '--no-newline', '--type', 'text/plain;charset=utf-8'], { timeoutMs: 15000 }));
  assert.equal(pasted.exitCode, 0, JSON.stringify(pasted));
  assert.equal(pasted.stdout, text + 'a');
  await p.evaluate((id) => window.box.display.close(id), w.id);
  const exit = await waitFor(() => p.evaluate(() => window.eguiRun.result), Boolean, 'egui closes');
  assert.equal(exit.exitCode, 0, JSON.stringify(exit));
}
