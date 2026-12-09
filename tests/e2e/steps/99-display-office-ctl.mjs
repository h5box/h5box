// Live GUI ctl checks for DeckCraft direct methods (issue 3) and WordCraft Start screen exit on file.open/file.new (issue 4).
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeImage } from '../../../tools/mkimage.mjs';
import { rootfsEntries } from '../../../tools/mkrootfs.mjs';
import { DECKCRAFT, DECKCRAFT_ENV } from '../../integration/deckcraft-cases.ts';
import { WORDCRAFT, WORDCRAFT_ENV } from '../../integration/wordcraft-cases.ts';
import { serveEmbedders } from '../embedders.mjs';
import { firefoxWithGl, hasWorkerGl, waitFor } from './99-display-egui.mjs';

const OFFICE_ENV = { PATH: '/bin:/usr/bin', HOME: '/root', LANG: 'zh_CN.UTF-8', XDG_RUNTIME_DIR: '/run/user/0' };

async function execJson(p, argv, env = OFFICE_ENV) {
  const res = await p.evaluate(([argv, env]) => window.box.exec(argv, { env, timeoutMs: 30000 }), [argv, env]);
  let parsed = null;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    // leave null so callers can assert on raw stdout/stderr
  }
  return { ...res, parsed };
}

async function waitWindowReady(p, app, pid) {
  return waitFor(
    () =>
      p.evaluate(
        async ([app, pid]) => {
          const wins = await window.box.display.windows();
          const w = wins.find((x) => x.pid === pid && x.kind !== 'picker');
          if (!w) return { ready: false, titles: wins.map((x) => [x.pid, x.title]) };
          const sock = `/run/user/0/${app}/control-${pid}.sock`;
          if (!(await window.box.exists(sock))) return { ready: false, sock: false };
          const png = await window.box.display.screenshot({ window: w.id });
          if (!png?.length) return { ready: false, colors: 0 };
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
          return { ready: colors.size > 4, window: w, colors: colors.size };
        },
        [app, pid],
      ),
    (r) => r.ready,
    `${app} pid ${pid} painted with ctl socket`,
    60000,
    150,
  ).then((r) => r.window);
}

async function settledShot(p, winId, label) {
  let last = null;
  for (const end = performance.now() + 15000; performance.now() < end; ) {
    const png = await p.evaluate(async (id) => Array.from(await window.box.display.screenshot({ window: id })), winId);
    if (png?.length && last && png.length === last.length && png.every((v, i) => v === last[i])) return png;
    last = png;
    await p.waitForTimeout(200);
  }
  throw new Error(`${label}: window did not settle`);
}

async function waitPixelsDiffer(p, winId, beforePng, label) {
  await waitFor(
    () =>
      p.evaluate(
        async ([id, before]) => {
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
          for (let i = 0; i < n; i += 4) {
            if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) diff++;
          }
          return diff;
        },
        [winId, beforePng],
      ),
    (diff) => diff > 100,
    label,
    15000,
    150,
  );
}

async function waitProcessGone(p, app, pid) {
  await waitFor(
    () =>
      p.evaluate(
        async ([app, pid]) => {
          const procs = await window.box.processes();
          const sock = await window.box.exists(`/run/user/0/${app}/control-${pid}.sock`);
          return { alive: procs.some((x) => x.pid === pid), sock };
        },
        [app, pid],
      ),
    (s) => !s.alive && !s.sock,
    `${app} pid ${pid} exits cleanly`,
    30000,
    150,
  );
}

export default async function ({ page, step, skip, assert, root, browserName }) {
  const appsDir = path.join(root, 'demo/apps');
  const have = (file) => fs.existsSync(path.join(appsDir, file));
  if (!have('wordcraft.wasm') || !have('deckcraft.wasm') || !have('busybox.wasm')) {
    return skip('office ctl e2e', 'demo/apps needs wordcraft.wasm, deckcraft.wasm and busybox.wasm');
  }
  const image = `demo/e2e-office-ctl-${randomBytes(4).toString('hex')}.h5img`;
  const entries = await rootfsEntries({ appsDir, programs: ['busybox', WORDCRAFT, DECKCRAFT] });
  writeImage(path.join(root, image), { entries, level: 0 });
  const pages = await serveEmbedders(root);
  let extraFirefox;
  let browser = page.context().browser();
  const withDesktop = async (run) => {
    const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: 1, locale: 'zh-CN' });
    try {
      const p = await context.newPage();
      await p.goto(pages.pageAt());
      await p.evaluate(
        async ({ image }) => {
          const { boot } = await import('/dist/h5box.js');
          const container = document.createElement('div');
          container.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;z-index:9999;background:#111';
          document.body.append(container);
          window.box = await boot({ rootfs: new URL('/' + image, location.href).href });
          await window.box.display.enable({ width: innerWidth, height: innerHeight });
          await window.box.display.attach(container, { desktop: { lang: 'zh-CN' } });
        },
        { image },
      );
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
    if (browserName === 'firefox' && !(await hasWorkerGl(page))) {
      extraFirefox = await firefoxWithGl();
      if (!extraFirefox) return skip('office ctl e2e', 'Firefox has no worker WebGL');
      browser = extraFirefox;
    } else if (!(await hasWorkerGl(page))) {
      return skip('office ctl e2e', 'browser has no worker WebGL');
    }

    await step('office ctl: DeckCraft accepts direct file.new, file.open, file.save, slide.new and engine.commands', async () => {
      await withDesktop(async (p) => {
        const seedPath = '/tmp/office-ctl-seed.pptx';
        const savedPath = '/tmp/office-ctl-saved.pptx';
        const mk = await p.evaluate(
          ([seedPath, env]) =>
            window.box.exec(
              [
                '/usr/bin/deckcraft-cli',
                'run',
                '--cmd',
                'slide.new={"layout":"title","title":"Seed Deck 演示"}',
                '--cmd',
                'slide.delete={"index":0}',
                '--save',
                seedPath,
              ],
              { env, timeoutMs: 30000 },
            ),
          [seedPath, DECKCRAFT_ENV],
        );
        assert.equal(mk.exitCode, 0, JSON.stringify(mk));

        // Launch DeckCraft with no file (Start screen).
        const pid = await p.evaluate(
          (env) => window.box.display.launch('deckcraft.desktop', { files: [], env: { LANG: env.LANG } }),
          DECKCRAFT_ENV,
        );
        await waitWindowReady(p, 'deckcraft', pid);

        const dcCtl = (...args) => execJson(p, ['/usr/bin/deckcraft', 'ctl', '--pid', String(pid), ...args], DECKCRAFT_ENV);

        // 1. engine.commands lists commands and supports optional search filtering (including empty match).
        const allCmds = await dcCtl('engine.commands');
        assert.equal(allCmds.exitCode, 0, JSON.stringify(allCmds));
        assert.equal(allCmds.parsed?.ok, true, allCmds.stdout);
        assert.ok(Array.isArray(allCmds.parsed.result) && allCmds.parsed.result.length > 50);
        const fileCmds = await dcCtl('engine.commands', '{"search":"file."}');
        assert.equal(fileCmds.exitCode, 0, JSON.stringify(fileCmds));
        assert.equal(fileCmds.parsed?.ok, true, fileCmds.stdout);
        assert.ok(fileCmds.parsed.result.length < allCmds.parsed.result.length, 'search filter should narrow engine.commands');
        for (const id of ['file.new', 'file.open', 'file.save']) {
          assert.ok(fileCmds.parsed.result.some((c) => c.id === id), `engine.commands missing ${id}`);
        }
        const noCmds = await dcCtl('engine.commands', '{"search":"no_such_command_xyz"}');
        assert.equal(noCmds.exitCode, 0, JSON.stringify(noCmds));
        assert.equal(noCmds.parsed?.ok, true, noCmds.stdout);
        assert.deepEqual(noCmds.parsed.result, [], noCmds.stdout);

        // 1b. Direct `file.open` failure paths (missing file / missing path) exit 1 with empty stdout & stderr error.
        const missingFile = await dcCtl('file.open', '{"path":"/tmp/office-ctl-missing.pptx"}');
        assert.equal(missingFile.exitCode, 1, JSON.stringify(missingFile));
        assert.equal(missingFile.stdout.trim(), '', missingFile.stdout);
        assert.ok(missingFile.stderr.trim().length > 0, JSON.stringify(missingFile));
        const missingPath = await dcCtl('file.open', '{}');
        assert.equal(missingPath.exitCode, 1, JSON.stringify(missingPath));
        assert.equal(missingPath.stdout.trim(), '', missingPath.stdout);
        assert.ok(missingPath.stderr.trim().length > 0, JSON.stringify(missingPath));

        // 2. Direct `file.new` works without wrapping in engine.execute and leaves Start screen.
        const created = await dcCtl('file.new', '{}');
        assert.equal(created.exitCode, 0, `direct file.new failed: ${JSON.stringify(created)}`);
        assert.equal(created.parsed?.ok, true, created.stdout);
        await waitFor(
          async () => (await dcCtl('ui.inspect')).parsed?.result,
          (ui) => ui && ui.backstage == null && Array.isArray(ui.slideRect),
          'DeckCraft leaves Start screen after direct file.new',
          15000,
          150,
        );

        // 3. Direct `slide.new` and `file.save` write a valid PPTX containing the new slide.
        const added = await dcCtl('slide.new', JSON.stringify({ layout: 'title', title: 'Direct Ctl Slide' }));
        assert.equal(added.exitCode, 0, `direct slide.new failed: ${JSON.stringify(added)}`);
        assert.equal(added.parsed?.ok, true, added.stdout);

        const saved = await dcCtl('file.save', JSON.stringify({ path: savedPath }));
        assert.equal(saved.exitCode, 0, `direct file.save failed: ${JSON.stringify(saved)}`);
        assert.equal(saved.parsed?.ok, true, saved.stdout);
        const savedInfo = await p.evaluate(
          ([savedPath, env]) => window.box.exec(['/usr/bin/deckcraft-cli', 'info', savedPath], { env, timeoutMs: 30000 }),
          [savedPath, DECKCRAFT_ENV],
        );
        assert.equal(savedInfo.exitCode, 0, JSON.stringify(savedInfo));
        assert.ok(savedInfo.stdout.includes('Direct Ctl Slide'), savedInfo.stdout);

        // 4. Direct `file.open` opens an existing PPTX on disk.
        const opened = await dcCtl('file.open', JSON.stringify({ path: seedPath }));
        assert.equal(opened.exitCode, 0, `direct file.open failed: ${JSON.stringify(opened)}`);
        assert.equal(opened.parsed?.ok, true, opened.stdout);
        const inspected = await dcCtl('document.inspect', '{}');
        assert.equal(inspected.exitCode, 0, JSON.stringify(inspected));
        assert.ok(inspected.stdout.includes('Seed Deck 演示'), inspected.stdout);

        // 4b. Live window `/usr/bin/ctl --list` returns a JSON line with pid, socket, and documents.
        const listed = await p.evaluate(
          (env) => window.box.exec(['/usr/bin/ctl', '--list'], { env, timeoutMs: 30000 }),
          OFFICE_ENV,
        );
        assert.equal(listed.exitCode, 0, JSON.stringify(listed));
        assert.equal(listed.stderr.trim(), '', listed.stderr);
        const listLines = listed.stdout
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line));
        const dcEntry = listLines.find((entry) => entry.pid === pid);
        assert.ok(dcEntry, `ctl --list missing live deckcraft pid ${pid}: ${listed.stdout}`);
        assert.equal(dcEntry.socket, `/run/user/0/deckcraft/control-${pid}.sock`);
        assert.ok(Array.isArray(dcEntry.documents) && dcEntry.documents.length >= 1, JSON.stringify(dcEntry));

        // 5. `app.new` opens an unnamed presentation; making it dirty causes `app.quit '{"save":true}'` to fail cleanly.
        const appNew = await dcCtl('app.new', '{}');
        assert.equal(appNew.exitCode, 0, JSON.stringify(appNew));
        assert.equal(appNew.parsed?.ok, true, appNew.stdout);
        const dirtySlide = await dcCtl('slide.new', JSON.stringify({ layout: 'title', title: 'Unsaved Slide' }));
        assert.equal(dirtySlide.exitCode, 0, JSON.stringify(dirtySlide));
        const quitSaveFail = await dcCtl('app.quit', '{"save":true}');
        assert.equal(quitSaveFail.exitCode, 1, JSON.stringify(quitSaveFail));
        assert.equal(quitSaveFail.stdout.trim(), '', quitSaveFail.stdout);
        assert.match(quitSaveFail.stderr, /could not be saved|not every presentation/i);

        // 6. Unknown method still fails cleanly with empty stdout and a discovery hint on stderr.
        const unknown = await dcCtl('does.not.exist', '{}');
        assert.equal(unknown.exitCode, 1, JSON.stringify(unknown));
        assert.equal(unknown.stdout.trim(), '', unknown.stdout);
        assert.match(unknown.stderr, /engine\.commands/);

        // Save the unnamed dirty deck so all open presentations are clean, then quit cleanly.
        const savedDirty = await dcCtl('file.save', JSON.stringify({ path: '/tmp/office-ctl-dirty.pptx' }));
        assert.equal(savedDirty.exitCode, 0, JSON.stringify(savedDirty));
        const quit = await dcCtl('app.quit', '{}');
        assert.equal(quit.exitCode, 0, JSON.stringify(quit));
        await waitProcessGone(p, 'deckcraft', pid);
      });
    });

    await step('office ctl: WordCraft ctl file.open and file.new leave Start screen and display the document', async () => {
      await withDesktop(async (p) => {
        const docPath = '/tmp/office-ctl-doc.docx';
        const corruptPath = '/tmp/office-ctl-corrupt.docx';
        const tplPath = '/tmp/office-ctl-template.dotx';
        const marker = 'Opened from Start screen 文档内容';
        const tplMarker = 'Created from template 模板内容';
        const mk = await p.evaluate(
          ([docPath, marker, env]) =>
            window.box.exec(
              ['/usr/bin/wordcraft-cli', 'run', '--cmd', `text.insert=${JSON.stringify({ text: marker })}`, '--save', docPath],
              { env, timeoutMs: 30000 },
            ),
          [docPath, marker, WORDCRAFT_ENV],
        );
        assert.equal(mk.exitCode, 0, JSON.stringify(mk));
        const mkTpl = await p.evaluate(
          ([tplPath, tplMarker, env]) =>
            window.box.exec(
              [
                '/usr/bin/wordcraft-cli',
                'run',
                '--cmd',
                `text.insert=${JSON.stringify({ text: tplMarker })}`,
                '--cmd',
                `file.saveTemplate=${JSON.stringify({ path: tplPath })}`,
              ],
              { env, timeoutMs: 30000 },
            ),
          [tplPath, tplMarker, WORDCRAFT_ENV],
        );
        assert.equal(mkTpl.exitCode, 0, JSON.stringify(mkTpl));
        await p.evaluate(([corruptPath]) => window.box.writeFile(corruptPath, 'not a valid zip or docx payload'), [corruptPath]);

        // Sub-case A: launch with no file (Start screen), check error paths keep Backstage open,
        // then `ctl file.open` leaves Start screen, and re-opening from Backstage hits `alreadyOpen: true`.
        const pid1 = await p.evaluate(
          (env) => window.box.display.launch('wordcraft.desktop', { files: [], env: { LANG: env.LANG } }),
          WORDCRAFT_ENV,
        );
        const w1 = await waitWindowReady(p, 'wordcraft', pid1);
        const wcCtl = (pid, ...args) => execJson(p, ['/usr/bin/wordcraft', 'ctl', '--pid', String(pid), ...args], WORDCRAFT_ENV);

        const startUi1 = await wcCtl(pid1, 'ui.inspect');
        assert.equal(startUi1.exitCode, 0, JSON.stringify(startUi1));
        assert.equal(startUi1.parsed?.result?.ui?.backstage, true, `expected Start screen backstage=true: ${startUi1.stdout}`);
        const startShot1 = await settledShot(p, w1.id, 'WordCraft Start screen before file.open');

        // Missing file and corrupt file must fail (exit 1, empty stdout) and keep Start screen open.
        for (const badPath of ['/tmp/office-ctl-no-such.docx', corruptPath]) {
          const badOpen = await wcCtl(pid1, 'file.open', JSON.stringify({ path: badPath }));
          assert.equal(badOpen.exitCode, 1, `expected failure opening ${badPath}: ${JSON.stringify(badOpen)}`);
          assert.equal(badOpen.stdout.trim(), '', badOpen.stdout);
          assert.ok(badOpen.stderr.trim().length > 0, JSON.stringify(badOpen));
          const stillStart = await wcCtl(pid1, 'ui.inspect');
          assert.equal(stillStart.exitCode, 0, JSON.stringify(stillStart));
          assert.equal(stillStart.parsed?.result?.ui?.backstage, true, `backstage must remain true after failed open of ${badPath}`);
        }

        const opened = await wcCtl(pid1, 'file.open', JSON.stringify({ path: docPath }));
        assert.equal(opened.exitCode, 0, JSON.stringify(opened));
        assert.equal(opened.parsed?.ok, true, opened.stdout);

        const afterOpenUi = await waitFor(
          async () => (await wcCtl(pid1, 'ui.inspect')).parsed?.result,
          (ui) => ui && ui.ui?.backstage === false && Array.isArray(ui.pages) && ui.pages.length >= 1,
          'WordCraft leaves Start screen and lays out pages after ctl file.open',
          15000,
          150,
        );
        assert.equal(afterOpenUi.ui.backstage, false);
        assert.ok(afterOpenUi.canvasRect != null, JSON.stringify(afterOpenUi));
        await waitPixelsDiffer(p, w1.id, startShot1, 'WordCraft window switches visually from Start screen to opened document');

        const insp1 = await wcCtl(pid1, 'document.inspect', '{"text":true}');
        assert.equal(insp1.exitCode, 0, JSON.stringify(insp1));
        assert.ok(insp1.stdout.includes(marker), insp1.stdout);

        // Live window `/usr/bin/ctl --list` returns a JSON line for WordCraft with pid, socket, and documents.
        const wcListed = await p.evaluate(
          (env) => window.box.exec(['/usr/bin/ctl', '--list'], { env, timeoutMs: 30000 }),
          OFFICE_ENV,
        );
        assert.equal(wcListed.exitCode, 0, JSON.stringify(wcListed));
        assert.equal(wcListed.stderr.trim(), '', wcListed.stderr);
        const wcEntries = wcListed.stdout
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line));
        const wcEntry = wcEntries.find((entry) => entry.pid === pid1);
        assert.ok(wcEntry, `ctl --list missing live wordcraft pid ${pid1}: ${wcListed.stdout}`);
        assert.equal(wcEntry.socket, `/run/user/0/wordcraft/control-${pid1}.sock`);
        assert.ok(Array.isArray(wcEntry.documents) && wcEntry.documents.length >= 1, JSON.stringify(wcEntry));

        // Return to Backstage, then re-open the same document path: must return alreadyOpen=true and leave Backstage.
        const toBackstage = await wcCtl(pid1, 'ui.backstage', '{"on":true}');
        assert.equal(toBackstage.exitCode, 0, JSON.stringify(toBackstage));
        await waitFor(
          async () => (await wcCtl(pid1, 'ui.inspect')).parsed?.result,
          (ui) => ui && ui.ui?.backstage === true,
          'WordCraft returns to Backstage via ui.backstage',
          15000,
          150,
        );
        const reopened = await wcCtl(pid1, 'file.open', JSON.stringify({ path: docPath }));
        assert.equal(reopened.exitCode, 0, JSON.stringify(reopened));
        assert.equal(reopened.parsed?.ok, true, reopened.stdout);
        assert.equal(reopened.parsed?.result?.alreadyOpen, true, reopened.stdout);
        const afterReopenUi = await waitFor(
          async () => (await wcCtl(pid1, 'ui.inspect')).parsed?.result,
          (ui) => ui && ui.ui?.backstage === false && Array.isArray(ui.pages) && ui.pages.length >= 1,
          'WordCraft leaves Backstage when re-opening an already-open document',
          15000,
          150,
        );
        assert.equal(afterReopenUi.ui.backstage, false);

        const q1 = await wcCtl(pid1, 'app.quit', '{"force":true}');
        assert.equal(q1.exitCode, 0, JSON.stringify(q1));
        await waitProcessGone(p, 'wordcraft', pid1);

        // Sub-case B: launch with no file (Start screen), then `ctl file.new`.
        const pid2 = await p.evaluate(
          (env) => window.box.display.launch('wordcraft.desktop', { files: [], env: { LANG: env.LANG } }),
          WORDCRAFT_ENV,
        );
        const w2 = await waitWindowReady(p, 'wordcraft', pid2);
        const startUi2 = await wcCtl(pid2, 'ui.inspect');
        assert.equal(startUi2.exitCode, 0, JSON.stringify(startUi2));
        assert.equal(startUi2.parsed?.result?.ui?.backstage, true, `expected Start screen backstage=true: ${startUi2.stdout}`);
        const startShot2 = await settledShot(p, w2.id, 'WordCraft Start screen before file.new');

        const created = await wcCtl(pid2, 'file.new', '{}');
        assert.equal(created.exitCode, 0, JSON.stringify(created));
        assert.equal(created.parsed?.ok, true, created.stdout);

        const afterNewUi = await waitFor(
          async () => (await wcCtl(pid2, 'ui.inspect')).parsed?.result,
          (ui) => ui && ui.ui?.backstage === false && Array.isArray(ui.pages) && ui.pages.length >= 1,
          'WordCraft leaves Start screen and lays out pages after ctl file.new',
          15000,
          150,
        );
        assert.equal(afterNewUi.ui.backstage, false);
        assert.ok(afterNewUi.canvasRect != null, JSON.stringify(afterNewUi));
        await waitPixelsDiffer(p, w2.id, startShot2, 'WordCraft window switches visually from Start screen to new document');

        // Verify unified `/usr/bin/ctl` works against the live window as well.
        const viaUnified = await execJson(p, ['/usr/bin/ctl', 'wordcraft', '--pid', String(pid2), 'text.insert', '{"text":"Created via ctl"}']);
        assert.equal(viaUnified.exitCode, 0, JSON.stringify(viaUnified));
        assert.equal(viaUnified.parsed?.ok, true, viaUnified.stdout);
        const insp2 = await wcCtl(pid2, 'document.inspect', '{"text":true}');
        assert.equal(insp2.exitCode, 0, JSON.stringify(insp2));
        assert.ok(insp2.stdout.includes('Created via ctl'), insp2.stdout);

        const q2 = await wcCtl(pid2, 'app.quit', '{"force":true}');
        assert.equal(q2.exitCode, 0, JSON.stringify(q2));
        await waitProcessGone(p, 'wordcraft', pid2);

        // Sub-case C: launch with no file (Start screen), then `ctl file.newFromTemplate`.
        const pid3 = await p.evaluate(
          (env) => window.box.display.launch('wordcraft.desktop', { files: [], env: { LANG: env.LANG } }),
          WORDCRAFT_ENV,
        );
        await waitWindowReady(p, 'wordcraft', pid3);
        const startUi3 = await wcCtl(pid3, 'ui.inspect');
        assert.equal(startUi3.exitCode, 0, JSON.stringify(startUi3));
        assert.equal(startUi3.parsed?.result?.ui?.backstage, true, `expected Start screen backstage=true: ${startUi3.stdout}`);

        const fromTpl = await wcCtl(pid3, 'file.newFromTemplate', JSON.stringify({ path: tplPath }));
        assert.equal(fromTpl.exitCode, 0, JSON.stringify(fromTpl));
        assert.equal(fromTpl.parsed?.ok, true, fromTpl.stdout);
        const afterTplUi = await waitFor(
          async () => (await wcCtl(pid3, 'ui.inspect')).parsed?.result,
          (ui) => ui && ui.ui?.backstage === false && Array.isArray(ui.pages) && ui.pages.length >= 1,
          'WordCraft leaves Start screen after ctl file.newFromTemplate',
          15000,
          150,
        );
        assert.equal(afterTplUi.ui.backstage, false);
        const insp3 = await wcCtl(pid3, 'document.inspect', '{"text":true}');
        assert.equal(insp3.exitCode, 0, JSON.stringify(insp3));
        assert.ok(insp3.stdout.includes(tplMarker), insp3.stdout);

        const q3 = await wcCtl(pid3, 'app.quit', '{"force":true}');
        assert.equal(q3.exitCode, 0, JSON.stringify(q3));
        await waitProcessGone(p, 'wordcraft', pid3);
      });
    });
  } finally {
    await extraFirefox?.close();
    await pages.close();
    fs.rmSync(path.join(root, image), { force: true });
  }
}
