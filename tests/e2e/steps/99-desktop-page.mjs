// The site's front page, the desktop (demo/index.html, its script demo/desktop.ts in computer.js): a box that opens as a computer. In
// browser contexts of its own (an empty profile each): the splash goes and the desktop is drawn with the system icons and the welcome file, which
// the notepad opens (Chinese and English); with demo/apps, the terminal and the word processor on it. A file written on
// the desktop is there after a reload, the deleted welcome file is not put back; ?reset=1 asks, keeps the home folder on
// "keep", empties it on "empty"; #reset at the end of an address with ?net= does the same, on the open page with no
// reload, and leaves the address as it was (character for character); an address that says it was answered (#reset=yes)
// asks all the same; a reset while another tab has the computer open deletes nothing ("checking" while it waits). Leaving with
// changes not stored yet, or a notepad not saved, asks (beforeunload); a store that fails is said on the notice. The
// desktop follows the window (1024x600, 1920x1080) with no page scroll bar. Failures said as a person would: a page
// served without the isolation headers (no retry), the kernel's worker and a script of the display that did not come
// (aborted: a retry; 404: none), the kernel's worker throwing; then the retry. Prints the times and bytes of a cold start (empty cache) and of a reload.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** In the page: what the desktop shows (the screen's shadow root), with the page's state. */
function look() {
  const root = document.querySelector('#screen > div')?.shadowRoot;
  const mid = (e) => {
    const r = e.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  };
  const panel = root?.querySelector('.panel')?.getBoundingClientRect();
  const se = document.scrollingElement;
  return {
    state: document.documentElement.dataset.state,
    step: document.getElementById('step')?.textContent ?? null,
    detail: document.getElementById('detail')?.textContent ?? null,
    buttons: [...document.querySelectorAll('#actions button')].map((b) => b.textContent),
    splash: !!document.getElementById('splash'),
    icons: root ? [...root.querySelectorAll('.desk .icon')].map((b) => ({ name: b.querySelector('span')?.textContent ?? b.textContent, ...mid(b) })) : [],
    panel: panel && { left: panel.left, right: panel.right, bottom: panel.bottom },
    view: [innerWidth, innerHeight],
    scroll: [se.scrollWidth - se.clientWidth, se.scrollHeight - se.clientHeight],
    notepad: root?.querySelector('textarea.np-text')?.value ?? null,
    notice: document.getElementById('notice')?.hidden === false ? document.getElementById('notice').textContent : null,
    // The widths of the lines the step's text is set in.
    lines: (() => {
      const e = document.getElementById('step');
      if (!e) return [];
      const range = document.createRange();
      range.selectNodeContents(e);
      const by = new Map();
      for (const r of range.getClientRects()) by.set(Math.round(r.top), (by.get(Math.round(r.top)) ?? 0) + r.width);
      return [...by.values()];
    })(),
  };
}

export default async function ({ page, step, assert, root, browserName }) {
  const apps = fs.existsSync(path.join(root, 'demo/apps/foot.wasm')) && fs.existsSync(path.join(root, 'demo/apps/wordcraft.wasm'));
  const { createServer } = await import(pathToFileURL(path.join(root, 'scripts/serve.mjs')).href);
  // A server of its own (the demo's directory, as the developer view's), counting the bytes it sends.
  const server = createServer(path.join(root, 'demo'));
  let sent = 0;
  server.on('request', (req, res) => {
    for (const m of ['write', 'end']) {
      const f = res[m].bind(res);
      res[m] = (chunk, ...rest) => {
        if (chunk && typeof chunk !== 'function') sent += Buffer.byteLength(chunk);
        return f(chunk, ...rest);
      };
    }
  });
  // The same without COOP and COEP.
  const plain = createServer(path.join(root, 'demo'), { isolated: false });
  await Promise.all([server, plain].map((s) => new Promise((r) => s.listen(0, '127.0.0.1', r))));
  const at = (s, q = '') => `http://127.0.0.1:${s.address().port}/${q}`;
  const browser = page.context().browser();
  const contexts = [];
  const open = async (viewport = { width: 1280, height: 800 }) => {
    const ctx = await browser.newContext({ viewport });
    contexts.push(ctx);
    const p = await ctx.newPage();
    p.on('pageerror', (e) => console.log(`  desktop page error: ${e}`));
    return p;
  };
  const until = async (p, what, fn, arg, ms = 120_000) => {
    try {
      await p.waitForFunction(fn, arg, { timeout: ms, polling: 100 });
    } catch (err) {
      throw new Error(`${what}: ${err.message}\n${JSON.stringify(await p.evaluate(look))}`);
    }
  };
  const ready = (p) => until(p, 'desktop drawn', () => document.documentElement.dataset.state === 'ready' && !document.getElementById('splash'));
  const hasIcon = (p, name, yes = true) =>
    until(p, `icon ${name} ${yes ? 'there' : 'gone'}`, ([n, y]) => [...(document.querySelector('#screen > div')?.shadowRoot?.querySelectorAll('.desk .icon span') ?? [])].some((s) => s.textContent === n) === y, [name, yes], 30_000);

  try {
    let p;
    await step('desktop page: the desktop drawn, its system icons and the welcome file, opened in the notepad', async () => {
      p = await open();
      sent = 0;
      let t = performance.now();
      await p.goto(at(server, '?lang=zh'));
      await ready(p);
      const cold = [performance.now() - t, sent];
      t = performance.now();
      sent = 0;
      await p.reload();
      await ready(p);
      console.log(`  ${browserName}: cold start ${Math.round(cold[0])} ms, ${(cold[1] / 1e6).toFixed(2)} MB; reload ${Math.round(performance.now() - t)} ms, ${(sent / 1e6).toFixed(2)} MB`);
      assert.equal(await p.title(), 'h5box');
      const l = await p.evaluate(look);
      const names = l.icons.map((i) => i.name);
      assert.deepEqual(names.slice(0, 2), ['此电脑', '回收站'], names.join());
      assert.ok(names.includes('欢迎.txt'), names.join());
      if (apps) {
        const list = await p.evaluate(() => window.h5box.display.apps({ lang: 'zh-CN' }));
        for (const id of ['foot.desktop', 'wordcraft.desktop']) assert.ok(list.some((a) => a.desktop && a.id.endsWith(id)), `${id} on the desktop: ${names.join()}`);
      }
      const w = l.icons.find((i) => i.name === '欢迎.txt');
      await p.mouse.dblclick(w.x, w.y);
      await until(p, 'the welcome file in the notepad', () => /^欢迎使用 h5box\n/.test(document.querySelector('#screen > div').shadowRoot.querySelector('textarea.np-text')?.value ?? ''));
      const wins = await p.evaluate(() => window.h5box.display.windows());
      assert.ok(wins.some((x) => x.kind === 'notepad' && x.path === '/root/Desktop/欢迎.txt'), JSON.stringify(wins));
    });

    await step('desktop page: in English, Welcome.txt; with ?node=1, node runs, as it does not without', async () => {
      const e = await open();
      await e.goto(at(server, '?lang=en&node=1'));
      await ready(e);
      await hasIcon(e, 'Welcome.txt');
      const names = (await e.evaluate(look)).icons.map((i) => i.name);
      assert.deepEqual(names.slice(0, 2), ['This PC', 'Recycle Bin'], names.join());
      assert.match(await e.evaluate(() => window.h5box.readFile('/root/Desktop/Welcome.txt', 'utf-8')), /^Welcome to h5box\n/);
      if (fs.existsSync(path.join(root, 'demo/apps/node.jsexe'))) {
        const node = (q) => q.evaluate(() => window.h5box.exec('node -e "console.log(6 * 7)"', { timeoutMs: 120_000 }));
        const on = await node(e);
        assert.deepEqual([on.exitCode, on.stdout], [0, '42\n'], on.stderr);
        assert.notEqual((await node(p)).exitCode, 0, 'node without ?node=1');
      }
    });

    await step("desktop page: the desktop's browser opens a page the box serves where the browser keeps it apart (DIP), else says why", async () => {
      const b = await open();
      await b.goto(at(server, '?lang=zh'));
      await ready(b);
      await b.evaluate(async () => {
        await window.h5box.createDirectory('/srv/hello', { recursive: true });
        await window.h5box.writeFile('/srv/hello/index.html', '<!doctype html><meta charset="utf-8"><title>盒里的网页</title><p>你好');
        window.h5box.run('/bin/toolbox', ['httpd', '-p', '8000', '/srv/hello']);
      });
      await hasIcon(b, '浏览器');
      const icon = (await b.evaluate(look)).icons.find((i) => i.name === '浏览器');
      await b.mouse.dblclick(icon.x, icon.y);
      await until(b, 'the browser window', () => document.querySelector('#screen > div').shadowRoot.querySelector('.br .br-url'), undefined, 30_000);
      await b.evaluate(() => document.querySelector('#screen > div').shadowRoot.querySelector('.br .br-url').focus());
      await b.keyboard.type('http://localhost:8000/');
      await b.keyboard.press('Enter');
      // Chromium honours the portals' Document-Isolation-Policy; Firefox and WebKit do not, and the page says so instead.
      if (browserName === 'chromium') {
        await until(b, 'the page in the browser', () => document.querySelector('#screen > div').shadowRoot.querySelector('.br-tabs .br-tab-t')?.textContent === '盒里的网页', undefined, 30_000);
        assert.equal((await b.evaluate(look)).notice, null);
      } else {
        await until(b, 'the notice', () => /没法把盒里的网页和本页隔开/.test(document.getElementById('notice')?.hidden === false ? document.getElementById('notice').textContent : ''), undefined, 30_000);
        const title = await b.evaluate(() => document.querySelector('#screen > div').shadowRoot.querySelector('.br-tabs .br-tab-t')?.textContent);
        assert.notEqual(title, '盒里的网页');
      }
    });

    await step('desktop page: the home folder kept across a reload, the deleted welcome file not put back', async () => {
      await p.evaluate(async () => {
        await window.h5box.writeFile('/root/Desktop/kept.txt', 'still here\n');
        await window.h5box.exec('rm /root/Desktop/欢迎.txt');
        await window.h5box.sync();
      });
      await p.reload();
      await ready(p);
      await hasIcon(p, 'kept.txt');
      await hasIcon(p, '欢迎.txt', false);
      assert.equal(await p.evaluate(() => window.h5box.readFile('/root/Desktop/kept.txt', 'utf-8')), 'still here\n');
    });

    await step('desktop page: ?reset=1 asks; keeps the home folder on "keep", empties it on "empty"', async () => {
      await p.goto(at(server, '?lang=zh&reset=1'));
      await until(p, 'asked', () => document.documentElement.dataset.state === 'asking');
      assert.deepEqual((await p.evaluate(look)).buttons, ['不清空，照常打开', '清空，从头开始']);
      await p.getByRole('button', { name: '不清空，照常打开' }).click();
      await ready(p);
      await hasIcon(p, 'kept.txt');
      assert.ok(!new URL(p.url()).searchParams.has('reset'), p.url());
      await p.goto(at(server, '?lang=zh&reset=1'));
      await until(p, 'asked', () => document.documentElement.dataset.state === 'asking');
      await p.getByRole('button', { name: '清空，从头开始' }).click();
      await ready(p);
      await hasIcon(p, '欢迎.txt');
      await hasIcon(p, 'kept.txt', false);
      assert.ok(!new URL(p.url()).searchParams.has('reset'), p.url());
    });

    await step('desktop page: #reset at the end of an address with ?net= asks and keeps the address; added to the open page, asks with no reload', async () => {
      // As the address is given online: the gateway's address as it is, not encoded.
      const address = at(server, '?lang=zh&net=ws://127.0.0.1:9/token/');
      const q = await open();
      await q.goto(`${address}#reset`);
      await until(q, 'asked', () => document.documentElement.dataset.state === 'asking');
      await q.getByRole('button', { name: '不清空，照常打开' }).click();
      await ready(q);
      const kept = () => assert.equal(q.url(), address);
      kept();
      // ?reset=1 among the others: only it goes.
      await q.goto(at(server, '?lang=zh&reset=1&net=ws://127.0.0.1:9/token/'));
      await until(q, 'asked', () => document.documentElement.dataset.state === 'asking');
      await q.getByRole('button', { name: '不清空，照常打开' }).click();
      await ready(q);
      kept();
      await q.evaluate(async () => {
        await window.h5box.writeFile('/root/Desktop/mine.txt', 'mine\n');
        await window.h5box.sync();
        window.stayed = true;
        location.hash = 'reset';
      });
      await until(q, 'asked on the open page', () => document.documentElement.dataset.state === 'asking');
      assert.equal(await q.evaluate(() => window.stayed), true, 'not reloaded to ask');
      await q.getByRole('button', { name: '不清空，照常打开' }).click();
      await ready(q);
      kept();
      await hasIcon(q, 'mine.txt');
      await q.evaluate(() => (location.hash = 'reset'));
      await until(q, 'asked again', () => document.documentElement.dataset.state === 'asking');
      await q.getByRole('button', { name: '清空，从头开始' }).click();
      await until(q, 'started afresh', () => !window.stayed && document.documentElement.dataset.state === 'ready' && !document.getElementById('splash'));
      await hasIcon(q, '欢迎.txt');
      await hasIcon(q, 'mine.txt', false);
      kept();
    });

    await step('desktop page: an address that says the reset was answered (#reset=yes, #reset=1) asks all the same; "keep" keeps the files', async () => {
      const ctx = (await open()).context();
      for (const hash of ['#reset=yes', '#reset=1']) {
        const a = await ctx.newPage();
        await a.goto(at(server, '?lang=zh'));
        await ready(a);
        await a.evaluate(async () => {
          await window.h5box.writeFile('/root/Desktop/mine.txt', 'mine\n');
          await window.h5box.sync();
        });
        await a.close();
        const q = await ctx.newPage();
        await q.goto(at(server, `?lang=zh${hash}`));
        await until(q, 'asked or started', () => ['asking', 'ready', 'failed'].includes(document.documentElement.dataset.state));
        assert.equal(await q.evaluate(() => document.documentElement.dataset.state), 'asking', `${hash}: asked first`);
        await q.getByRole('button', { name: '不清空，照常打开' }).click();
        await ready(q);
        assert.equal(await q.evaluate(() => window.h5box.readFile('/root/Desktop/mine.txt', 'utf-8')), 'mine\n', hash);
        assert.equal(q.url(), at(server, '?lang=zh'));
        await q.close();
      }
    });

    await step('desktop page: a reset while another tab has the computer open deletes nothing, says so, and tries again', async () => {
      const a = await open();
      await a.goto(at(server, '?lang=zh'));
      await ready(a);
      await a.evaluate(async () => {
        await window.h5box.writeFile('/root/Desktop/other.txt', 'other\n');
        await window.h5box.sync();
      });
      const b = await a.context().newPage();
      await b.goto(at(server, '?lang=zh&reset=1'));
      await until(b, 'asked', () => document.documentElement.dataset.state === 'asking');
      await b.getByRole('button', { name: '清空，从头开始' }).click();
      await until(b, 'checking while it waits', () => document.getElementById('step').textContent === '正在检查…', undefined, 2000);
      await until(b, 'refused', () => document.documentElement.dataset.state === 'failed');
      const l = await b.evaluate(look);
      assert.equal(l.step, '这台电脑还在另一个标签页里开着，没有清空。关掉那个标签页，再试一次。', JSON.stringify(l));
      assert.deepEqual(l.buttons, ['不清空，照常打开', '再试一次']);
      // The other tab goes on storing.
      await a.evaluate(async () => {
        await window.h5box.writeFile('/root/Desktop/other.txt', 'still\n');
        await window.h5box.sync();
      });
      await a.close();
      await b.getByRole('button', { name: '再试一次' }).click();
      await ready(b);
      await hasIcon(b, '欢迎.txt');
      await hasIcon(b, 'other.txt', false);
      assert.equal(new URL(b.url()).search, '?lang=zh');
    });

    await step('desktop page: leaving with changes not stored yet, or a notepad not saved, asks first; otherwise not, and the file is there', async () => {
      const q = await open();
      await q.goto(at(server, '?lang=zh'));
      await ready(q);
      const dialogs = [];
      q.on('dialog', (d) => {
        dialogs.push(d.type());
        d.accept().catch(() => {});
      });
      const stored = () => until(q, 'all stored', () => window.h5box.volumesPending === false, undefined, 30_000);
      await stored();
      // Browsers ask only on a page the user has used.
      await q.mouse.click(900, 300);
      await q.evaluate(() => window.h5box.writeFile('/root/Desktop/late.txt', 'late\n'));
      assert.equal(await q.evaluate(() => window.h5box.volumesPending), true);
      await q.reload();
      await ready(q);
      assert.deepEqual(dialogs, ['beforeunload'], 'written, not stored yet');
      await q.evaluate(() => window.h5box.writeFile('/root/Desktop/kept2.txt', 'kept\n'));
      await stored();
      await q.mouse.click(900, 300);
      await q.reload();
      await ready(q);
      assert.deepEqual(dialogs, ['beforeunload'], 'stored: no question');
      assert.equal(await q.evaluate(() => window.h5box.readFile('/root/Desktop/kept2.txt', 'utf-8')), 'kept\n');
      // A notepad with changes not saved.
      await hasIcon(q, 'kept2.txt');
      const icon = (await q.evaluate(look)).icons.find((i) => i.name === 'kept2.txt');
      await q.mouse.dblclick(icon.x, icon.y);
      const text = q.locator('#screen > div').locator('textarea.np-text');
      await text.click();
      await q.keyboard.press('End');
      await q.keyboard.type('!');
      await until(q, 'the notepad unsaved', async () => (await window.h5box.display.windows()).some((w) => w.kind === 'notepad' && w.title.startsWith('●')));
      await stored();
      await q.reload();
      await ready(q);
      assert.deepEqual(dialogs, ['beforeunload', 'beforeunload'], 'a notepad not saved');
    });

    await step('desktop page: a store that fails (its quota) is said on the notice, which goes once a commit succeeds', async () => {
      const q = await open();
      await q.goto(at(server, '?lang=zh'));
      await ready(q);
      await q.evaluate(() => {
        window.realPut = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function () {
          throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        };
        return window.h5box.writeFile('/root/Desktop/big.txt', 'big\n');
      });
      await until(q, 'the notice', () => /^存不下了/.test(document.getElementById('notice').hidden ? '' : document.getElementById('notice').textContent), undefined, 30_000);
      await q.evaluate(() => (IDBObjectStore.prototype.put = window.realPut));
      await until(q, 'the notice gone', () => document.getElementById('notice').hidden && !window.h5box.volumesPending, undefined, 30_000);
    });

    // The screen is the window less the replay column on its right (demo/replay), which keeps it to the window's edge.
    await step('desktop page: the desktop follows the window, no scroll bar', async () => {
      for (const [width, height] of [[1024, 600], [1920, 1080], [1280, 800]]) {
        await p.setViewportSize({ width, height });
        await until(
          p,
          `taskbar across ${width}x${height}`,
          ([w, h]) => {
            const r = document.querySelector('#screen > div')?.shadowRoot?.querySelector('.panel')?.getBoundingClientRect();
            const side = document.getElementById('replay').getBoundingClientRect();
            return r && r.left === 0 && Math.round(r.right) === Math.round(side.left) && Math.round(side.right) === w && Math.round(r.bottom) === h;
          },
          [width, height],
          20_000,
        );
        const l = await p.evaluate(look);
        assert.deepEqual(l.scroll, [0, 0], `${width}x${height}: ${JSON.stringify(l)}`);
        // The display's output is the window's (device pixels), not only the page's boxes.
        await until(p, `output ${width}x${height}`, async ([w, h]) => {
          const o = await window.h5box.display.info();
          const sw = Math.round(document.getElementById('screen').getBoundingClientRect().width);
          return sw < w && Math.round(o.width / o.scale) === sw && Math.round(o.height / o.scale) === h;
        }, [width, height], 20_000);
      }
    });

    await step('desktop page: served without the isolation headers, it says so', async () => {
      const q = await open();
      await q.goto(at(plain, '?lang=en'));
      await until(q, 'failed', () => document.documentElement.dataset.state === 'failed');
      const l = await q.evaluate(look);
      assert.equal(l.step, 'This site is not set up right, so the computer cannot start.');
      assert.match(l.detail, /not cross-origin isolated.*Cross-Origin-Opener-Policy: same-origin.*Cross-Origin-Embedder-Policy: require-corp/, l.detail);
      assert.deepEqual(l.buttons, [], 'trying again does not help');
    });

    await step('desktop page: at a plain http address that is not localhost, it says to open it at https, not to send headers', async () => {
      // No test reaches this machine by another address: the page is told what a browser tells it there, that it is no
      // secure context (http://<an address of the LAN>:8080 on a phone; no header isolates such a page).
      const q = await open();
      await q.addInitScript(() => Object.defineProperty(window, 'isSecureContext', { value: false }));
      await q.goto(at(plain, '?lang=en'));
      await until(q, 'failed', () => document.documentElement.dataset.state === 'failed');
      const l = await q.evaluate(look);
      assert.equal(l.step, 'This address is not a secure connection, so the computer cannot start.');
      assert.match(l.detail, /starts with https:\/\/.*localhost.*not a secure context/, l.detail);
      assert.doesNotMatch(l.detail, /must send the headers/);
      assert.deepEqual(l.buttons, [], 'trying again does not help');
    });

    await step('desktop page: a file that did not come is named (the kernel worker, the display), and the retry works', async () => {
      // Not on the server (404: the site's administrator, no retry), or not downloaded (the network: a retry); in lines none of which is a word or two.
      const cases = [
        ['kernel.worker.js', (r) => r.fulfill({ status: 404, body: 'not found' }), '服务器上没有 kernel.worker.js，这台电脑启动不了。请联系网站的管理员。', []],
        ['screen.js', (r) => r.fulfill({ status: 404, body: 'not found' }), '服务器上没有 screen.js，这台电脑启动不了。请联系网站的管理员。', []],
        ['kernel.worker.js', (r) => r.abort(), '没能下载 kernel.worker.js，可能是网络的问题。检查一下网络，再点重试。', ['重试']],
        ['screen.js', (r) => r.abort(), '没能下载 screen.js，可能是网络的问题。检查一下网络，再点重试。', ['重试']],
      ];
      let q;
      for (const [file, how, said, buttons] of cases) {
        // Each in a context of its own: nothing an earlier load of the page fetched stands in for the file.
        q = await open();
        await q.route(`**/dist/${file}`, how);
        await q.goto(at(server, '?lang=zh'));
        await until(q, 'failed', () => document.documentElement.dataset.state === 'failed');
        const l = await q.evaluate(look);
        assert.equal(l.step, said, JSON.stringify(l));
        assert.deepEqual(l.buttons, buttons, said);
        assert.ok(Math.min(...l.lines) >= Math.max(...l.lines) / 4, `lines of ${JSON.stringify(l.lines)}: ${l.step}`);
        await q.unroute(`**/dist/${file}`);
      }
      await q.getByRole('button', { name: '重试' }).click();
      await ready(q);
    });

    await step("desktop page: the kernel's worker stopping on an error with no message is not taken for a file that did not download", async () => {
      const q = await open();
      await q.addInitScript(() => {
        const Real = window.Worker;
        window.Worker = class extends Real {
          constructor(url, options) {
            super(url, options);
            if (String(url).endsWith('/kernel.worker.js')) setTimeout(() => this.dispatchEvent(new ErrorEvent('error', { message: '' })));
          }
        };
      });
      await q.goto(at(server, '?lang=zh'));
      await until(q, 'failed', () => document.documentElement.dataset.state === 'failed');
      const l = await q.evaluate(look);
      assert.equal(l.step, '电脑没能启动，请重试。', JSON.stringify(l));
      assert.match(l.detail, /kernel worker/, l.detail);
    });
  } finally {
    for (const c of contexts) await c.close().catch(() => {});
    server.close();
    plain.close();
  }
}
