// The file manager (apps/files/, docs/app-packages.md 第 6 步), the built-in application package of every image, in
// an empty embedding page (../embedders.mjs), in the page and in a frame on another origin: listed by apps() with its
// localized name, launched in a web window, it shows /root; window.h5box in its page (the box's files: a file of more
// than one piece written and read back, its errors with their names); what the screen leaves alone (a call that is not
// from a web window's iframe); a double click previews a text; a file dropped on it goes into the folder it shows.
// The numbers: launch() to the page's first paint, and to the list shown. Playwright's Firefox cannot reach into a
// cross-origin frame: in a frame there, the step checks what it can from outside (apps(), the window, the box's files).
// Its image is its own (the shared test image cache): the bundled toolbox and the file manager as the build made it
// (dist/apps), whatever demo/apps has.
import path from 'node:path';
import { linkCachedImage } from '../../integration/image-cache.ts';
import { clickIn } from '../frame-focus.mjs';
import { serveEmbedders } from '../embedders.mjs';

const ID = 'org.h5box.files';

/**
 * In the page: boot() with `image`, from the origin the kernel is on: the frame's, in a frame (the page's is another,
 * and serves no CORS), and a fixed container.
 */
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

export default async function ({ page, step, skip, assert, root, browserName }) {
  const browser = page.context().browser();
  const { image: IMAGE, cleanup: cleanupImage } = await linkCachedImage(root, 'files', { programs: [], packages: [path.join(root, 'dist/apps', ID)], fontCache: false });
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  const opened = [];
  const numbers = [];
  /** A page whose browser speaks `locale` (the file manager's language follows it), not whatever the machine's is. */
  const open = async (locale) => {
    const context = await browser.newContext({ viewport: { width: 1000, height: 700 }, locale });
    opened.push(context);
    const p = await context.newPage();
    p.on('pageerror', (e) => console.log(`    page error: ${e}`));
    await p.goto(pages.pageAt());
    await p.evaluate(setup, IMAGE);
    return p;
  };
  /** `test`'s first truthy answer, within `ms`. */
  const until = async (p, what, test, ms = 30000) => {
    let last;
    for (const end = performance.now() + ms; performance.now() < end; await p.waitForTimeout(30)) {
      last = await test().catch((e) => String(e));
      if (last && typeof last !== 'string') return last;
      if (last === true) return last;
    }
    throw new Error(`${what}: ${JSON.stringify(last)}`);
  };
  /**
   * The file manager's page: the frame whose window.h5box is the package's (its address is the package's portal's until
   * the portal's routing takes the prefix out of it, portal/routing.ts, which it does in the page's mode).
   */
  const appFrame = async (p) => {
    for (const f of p.frames()) {
      if (await f.evaluate((id) => globalThis.h5box?.app?.id === id, ID).catch(() => false)) return f;
    }
    return null;
  };

  try {
    // Each mode in a language of its own: the desktop's and the browser's, set here.
    for (const [frame, locale, lang, name] of [[false, 'zh-CN', 'zh', '文件管理器'], [true, 'en-US', 'en', 'Files']]) {
      const label = frame ? 'frame' : 'page';
      const reach = !(frame && browserName === 'firefox');
      await step(`the file manager (${label}): in its image, listed, launched; window.h5box.files; preview; a drop uploads`, async () => {
        const p = await open(locale);
        await p.evaluate(async ([frameUrl, locale]) => {
          const container = window.g.container(1000, 700);
          const movable = typeof Element.prototype.moveBefore === 'function';
          window.box = await window.g.boot(frameUrl ? { frame: movable ? frameUrl : { url: frameUrl, parent: container } } : {});
          await window.box.display.enable();
          await window.box.enablePortals(frameUrl ? {} : { serviceWorkerUrl: '/dist/portal.sw.js' });
          const web = frameUrl ? {} : { web: { links: (l) => l.type === 'Package' } };
          await window.box.display.attach(container, { desktop: { lang: locale }, ...web });
          await window.box.createDirectory('/root/fm', { recursive: true });
          await window.box.writeFile('/root/fm/hello.txt', '你好，盒子\n');
          await window.box.writeFile('/root/notes.md', '# notes\n');
        }, [frame ? frameUrl : null, locale]);

        // In the image, listed with its name in the language asked for (its manifest's name@zh, else its name) and its icon.
        const listedAs = (lang) => p.evaluate(([id, lang]) => window.box.display.apps({ lang }).then((a) => a.find((x) => x.id === id)), [ID, lang]);
        const app = await listedAs(locale);
        assert.deepEqual([app?.type, app?.name, app?.icon], ['Package', name, `/usr/share/h5box/apps/${ID}/icon.svg`]);
        assert.equal((await listedAs(frame ? 'zh-CN' : 'en-US'))?.name, frame ? '文件管理器' : 'Files');

        const t0 = await p.evaluate(() => performance.timeOrigin + performance.now());
        const wid = await p.evaluate((id) => window.box.display.launch(id), ID);
        assert.equal(typeof wid, 'number');
        const w = (await p.evaluate(() => window.box.display.windows())).find((x) => x.id === wid);
        assert.deepEqual([w.kind, w.app, w.url], ['web', ID, `file:///usr/share/h5box/apps/${ID}/index.html`]);
        if (!reach) {
          skip(`the file manager (${label}): its page`, "Playwright's Firefox cannot reach into a cross-origin iframe");
          await p.evaluate(() => window.box.shutdown());
          return;
        }

        // Its page: first paint, then the list of /root.
        const f = await until(p, 'its page', async () => (await appFrame(p)) ?? `frames: ${p.frames().map((x) => x.url()).join(' ')}`);
        const shown = await until(p, 'the list of /root', () =>
          f.evaluate(() => {
            const names = [...document.querySelectorAll('.file-item-container')].map((e) => e.title);
            if (!names.includes('notes.md') || !names.includes('fm')) return null;
            const fcp = performance.getEntriesByName('first-contentful-paint')[0];
            return { names, now: performance.timeOrigin + performance.now(), fcp: fcp ? performance.timeOrigin + fcp.startTime : null, lang: document.documentElement.lang, title: document.title };
          }),
        );
        assert.deepEqual([shown.lang, shown.title], [lang, name]);
        if (shown.fcp) numbers.push(`${label} (${browserName}): launch() to the file manager's first paint ${Math.round(shown.fcp - t0)} ms`);
        numbers.push(`${label} (${browserName}): launch() to the list of /root shown ${Math.round(shown.now - t0)} ms`);

        // window.h5box in its page: the package's id, the box's files; a large file in pieces; failures with their names.
        const api = await f.evaluate(async () => {
          const h = window.h5box;
          const out = { id: h.app.id, frozen: Object.isFrozen(h) && Object.isFrozen(h.files) };
          const big = Uint8Array.from({ length: 2.5 * 1024 * 1024 }, (_, i) => (i * 13) & 255);
          await h.files.write('/root/fm/big.bin', big);
          const back = new Uint8Array(await (await h.files.blob('/root/fm/big.bin')).arrayBuffer());
          out.big = back.length === big.length && back.every((b, i) => b === big[i]);
          out.stat = (({ name, type, size }) => ({ name, type, size }))(await h.files.stat('/root/fm/big.bin'));
          out.list = (await h.files.list('/root/fm')).map((e) => e.name).sort();
          await h.files.copy('/root/fm', '/root/fm2', { recursive: true });
          await h.files.rename('/root/fm2', '/tmp/fm2');
          out.copied = new TextDecoder().decode(await h.files.read('/tmp/fm2/hello.txt'));
          await h.files.remove('/tmp/fm2', { recursive: true });
          const fails = {};
          for (const [k, f] of Object.entries({
            missing: () => h.files.read('/root/none'),
            dir: () => h.files.remove('/root/fm'),
            relative: () => h.files.list('root'),
          })) {
            fails[k] = await f().then(() => 'ok', (e) => `${e.name} ${e.code} ${e.errno}`);
          }
          out.fails = fails;
          return out;
        });
        assert.deepEqual(api, {
          id: ID,
          frozen: true,
          big: true,
          stat: { name: 'big.bin', type: 'file', size: 2.5 * 1024 * 1024 },
          list: ['big.bin', 'hello.txt'],
          copied: '你好，盒子\n',
          fails: { missing: 'H5BoxError ENOENT 2', dir: 'H5BoxError EISDIR 21', relative: 'H5BoxError EINVAL 22' },
        });

        // What the screen leaves alone: a call from a window that is not a web window's iframe gets no answer.
        const screenDoc = frame ? p.frames().find((x) => x.url().startsWith(frameUrl)) : p;
        const stray = await screenDoc.evaluate(
          () =>
            new Promise((resolve) => {
              const { port1, port2 } = new MessageChannel();
              port1.onmessage = (ev) => resolve(ev.data);
              window.postMessage({ type: 'h5box-app', op: 'list', args: ['/'] }, location.origin, [port2]);
              setTimeout(() => resolve('no answer'), 500);
            }),
        );
        assert.equal(stray, 'no answer');

        // What the box's own commands see of a folder (the toolbox's ls), and of a file (cat).
        const ls = (dir) => p.evaluate((dir) => window.box.exec(['ls', '-1', dir]).then((r) => r.stdout.split('\n').filter(Boolean).sort()), dir);
        const cat = (file) => p.evaluate((file) => window.box.exec(['cat', file]).then((r) => r.stdout), file);
        const names = () => f.evaluate(() => [...document.querySelectorAll('.file-item-container')].map((e) => e.title).sort());
        const listed = (what, test) => until(p, what, async () => test(await names()));
        const item = (name) => `.file-item-container[title="${name}"]`;
        /**
         * Selects `name` alone (a click, frame-focus.mjs), then presses `keys` with the keyboard in the file manager's page. The click
         * comes a double click's time after the one before: another item where the last click was (a copy listed
         * there, say) would take the two as a double click, and open.
         */
        let clicked = 0;
        const onItem = async (name, keys) => {
          const wait = clicked + 800 - performance.now();
          if (wait > 0) await p.waitForTimeout(wait);
          // As clickIn: the key after it goes where the browser holds the focus, which follows the click later.
          const box = await f.locator(item(name)).boundingBox();
          await clickIn(p, box.x + box.width / 2, box.y + box.height / 2);
          clicked = performance.now();
          await f.press(item(name), keys);
        };

        // A person's first press in the window goes to the screen (its iframe takes none while the keyboard is away on the
        // embedder's page, display/webwin.ts): one with the mouse, in the window's empty lower corner, before the rest.
        const win = (await p.evaluate(() => window.box.display.windows())).find((x) => x.id === wid);
        const corner = () => clickIn(p, win.x + win.width - 12, win.y + win.height - 12);
        await corner();
        /**
         * Presses `keys` in the file manager's page, after a click in the window's corner: the browser sends a key to
         * the frame it holds focused, which a focus() in the page alone leaves behind (frame-focus.mjs).
         */
        const press = async (keys) => {
          await corner();
          await f.press('body', keys);
        };

        // Into fm: a double click on hello.txt previews it.
        await f.dblclick(item('fm'));
        await listed('the folder fm', (n) => n.includes('hello.txt'));
        await f.dblclick(item('hello.txt'));
        // (until() takes a string for a failure's text: the text in an object.)
        const preview = await until(p, 'the preview', () => f.evaluate(() => ((t) => (t == null ? null : { text: t }))(document.querySelector('.fm-preview pre')?.textContent)));
        assert.equal(preview.text, '你好，盒子\n');
        await f.press('body', 'Escape');
        await until(p, 'the preview closed', () => f.evaluate(() => !document.querySelector('.fm-preview')));

        // An SVG, the box's file and not to be trusted, is shown as a PNG drawn from it, its script never run.
        await p.evaluate(() => window.box.writeFile('/root/fm/pic.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><script>top.svgRan = true</script><rect width="40" height="20" fill="red"/></svg>'));
        await press('F5');
        await listed('pic.svg', (n) => n.includes('pic.svg'));
        await f.dblclick(item('pic.svg'));
        const pic = await until(p, 'the picture', () =>
          f.evaluate(async () => {
            const img = document.querySelector('.fm-preview img');
            if (!img?.complete || !img.naturalWidth) return null;
            const blob = await (await fetch(img.src)).blob();
            const head = [...new Uint8Array(await blob.slice(0, 4).arrayBuffer())];
            return { type: blob.type, head, size: [img.naturalWidth, img.naturalHeight], ran: (() => {
              try {
                return window.svgRan === true || top.svgRan === true;
              } catch {
                return window.svgRan === true;
              }
            })() };
          }),
        );
        assert.deepEqual(pic, { type: 'image/png', head: [0x89, 0x50, 0x4e, 0x47], size: [40, 20], ran: false });
        await f.press('body', 'Escape');
        await until(p, 'the picture closed', () => f.evaluate(() => !document.querySelector('.fm-preview')));
        await p.evaluate(() => window.box.remove('/root/fm/pic.svg'));
        await press('F5');
        await listed('pic.svg gone', (n) => !n.includes('pic.svg'));

        // New folder (its shortcut, Alt+Shift+N), rename (F2): what the box's ls sees.
        await press('Alt+Shift+N');
        await f.fill('textarea.rename-file', 'made');
        await f.press('textarea.rename-file', 'Enter');
        await listed('the new folder', (n) => n.includes('made'));
        // F2 again if the selection went: the list read again after the new folder (run() in main.tsx) can come
        // after the click and take the selection with it.
        for (let tries = 1; ; tries++) {
          await onItem('hello.txt', 'F2');
          if (await f.waitForSelector('textarea.rename-file', { timeout: 3000 }).then(() => true, () => false)) break;
          if (tries === 3) throw new Error('F2 on hello.txt: no name to edit, three times');
        }
        await f.fill('textarea.rename-file', 'greeting.txt');
        await f.press('textarea.rename-file', 'Enter');
        await listed('the renamed file', (n) => n.includes('greeting.txt') && !n.includes('hello.txt'));
        assert.deepEqual(await ls('/root/fm'), ['big.bin', 'greeting.txt', 'made']);

        // Copy and paste in the same folder: a free name ("greeting (2).txt"), the same bytes. Then delete it, with the confirm.
        await onItem('greeting.txt', 'Control+C');
        await press('Control+V');
        await listed('the copy', (n) => n.includes('greeting (2).txt'));
        assert.equal(await cat('/root/fm/greeting (2).txt'), '你好，盒子\n');
        await onItem('greeting (2).txt', 'Delete');
        await f.click('.file-delete-confirm-actions button:last-child');
        await listed('the copy deleted', (n) => !n.includes('greeting (2).txt'));
        assert.deepEqual(await ls('/root/fm'), ['big.bin', 'greeting.txt', 'made']);

        // Cut big.bin, into made, paste: a move.
        await onItem('big.bin', 'Control+X');
        await f.dblclick(item('made'));
        await listed('the folder made', (n) => n.length === 0);
        await press('Control+V');
        await listed('big.bin in made', (n) => n.includes('big.bin'));
        assert.deepEqual(await ls('/root/fm'), ['greeting.txt', 'made']);
        assert.deepEqual(await ls('/root/fm/made'), ['big.bin']);

        // Upload: the toolbar's dialog (Control+U) and its file input.
        await press('Control+U');
        await f.setInputFiles('input[type=file]', { name: 'up.txt', mimeType: 'text/plain', buffer: Buffer.from('uploaded') });
        await until(p, 'the uploaded file', () => p.evaluate(() => window.box.exists('/root/fm/made/up.txt')));
        assert.equal(await cat('/root/fm/made/up.txt'), 'uploaded');
        await f.press('body', 'Escape');

        // A file dropped on the window: written into the folder shown, with a free name where one is taken.
        await f.evaluate(() => {
          const dt = new DataTransfer();
          dt.items.add(new File(['dropped'], 'up.txt', { type: 'text/plain' }));
          const target = document.querySelector('.fm-main');
          target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
          target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
        });
        await until(p, 'the dropped file', () => p.evaluate(() => window.box.exists('/root/fm/made/up (2).txt')));
        assert.equal(await cat('/root/fm/made/up (2).txt'), 'dropped');
        await listed('the uploads listed', (n) => n.includes('up.txt') && n.includes('up (2).txt'));
        assert.deepEqual(await ls('/root/fm/made'), ['big.bin', 'up (2).txt', 'up.txt']);

        // Download: the file's bytes, by its name; big.bin's 2.5 MiB through the chunks. In a frame too: its iframe's
        // sandbox has allow-downloads (api/frame.ts frameAttributes). The first with its shortcut, Control+D, but in
        // Firefox, which keeps that key for itself (a bookmark: the page saw no keydown, workstation 11-27); the other
        // with the toolbar's button, as a person's click.
        const byButton = async (name) => {
          await onItem(name, 'Shift');
          await f.click('button.item-action.file-action:has-text("Download"), button.item-action.file-action:has-text("下载")');
        };
        for (const [name, size, how] of [['up (2).txt', 7, browserName === 'firefox' ? 'button' : 'key'], ['big.bin', 2.5 * 1024 * 1024, 'button']]) {
          const [download] = await Promise.all([p.waitForEvent('download'), how === 'key' ? onItem(name, 'Control+D') : byButton(name)]);
          assert.equal(download.suggestedFilename(), name);
          const chunks = [];
          for await (const c of await download.createReadStream()) chunks.push(c);
          assert.equal(Buffer.concat(chunks).length, size, name);
        }

        await p.evaluate((wid) => window.box.display.close(wid), wid);
        await p.evaluate(() => window.box.shutdown());
      });
    }

    await step('the file manager: the numbers', async () => {
      for (const n of numbers) console.log(`    ${n}`);
    });
  } finally {
    for (const c of opened) await c.close().catch(() => {});
    await pages.close();
    cleanupImage();
  }
}
