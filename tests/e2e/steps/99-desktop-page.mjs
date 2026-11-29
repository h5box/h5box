// The site's front page, the desktop (demo/index.html, its script demo/desktop.ts in computer.js): a box that opens as a computer. In
// browser contexts of its own (an empty profile each): the splash goes and the desktop is drawn with the system icons and the welcome file, which
// the notepad opens (Chinese and English); with demo/apps, the terminal and the word processor on it. A file written on
// the desktop is there after a reload, the deleted welcome file is not put back; ?reset=1 asks, keeps the home folder on
// "keep", empties it on "empty"; the desktop follows the window (1024x600, 1920x1080) with no page scroll bar. Failures
// said as a person would: a page served without the isolation headers, the kernel's worker and a script of the display
// that did not come (a route aborts each), then the retry. Prints the times and bytes of a cold start (empty cache) and of a reload.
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

    await step('desktop page: in English, Welcome.txt', async () => {
      const e = await open();
      await e.goto(at(server, '?lang=en'));
      await ready(e);
      await hasIcon(e, 'Welcome.txt');
      const names = (await e.evaluate(look)).icons.map((i) => i.name);
      assert.deepEqual(names.slice(0, 2), ['This PC', 'Recycle Bin'], names.join());
      assert.match(await e.evaluate(() => window.h5box.readFile('/root/Desktop/Welcome.txt', 'utf-8')), /^Welcome to h5box\n/);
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

    await step('desktop page: the desktop follows the window, no scroll bar', async () => {
      for (const [width, height] of [[1024, 600], [1920, 1080], [1280, 800]]) {
        await p.setViewportSize({ width, height });
        await until(
          p,
          `taskbar across ${width}x${height}`,
          ([w, h]) => {
            const r = document.querySelector('#screen > div')?.shadowRoot?.querySelector('.panel')?.getBoundingClientRect();
            return r && r.left === 0 && Math.round(r.right) === w && Math.round(r.bottom) === h;
          },
          [width, height],
          20_000,
        );
        const l = await p.evaluate(look);
        assert.deepEqual(l.scroll, [0, 0], `${width}x${height}: ${JSON.stringify(l)}`);
        // The display's output is the window's (device pixels), not only the page's boxes.
        await until(p, `output ${width}x${height}`, async ([w, h]) => {
          const o = await window.h5box.display.info();
          return Math.round(o.width / o.scale) === w && Math.round(o.height / o.scale) === h;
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
    });

    await step('desktop page: a file that did not come is named (the kernel worker, the display), and the retry works', async () => {
      const q = await open();
      for (const file of ['kernel.worker.js', 'screen.js']) {
        await q.route(`**/dist/${file}`, (r) => r.abort());
        await q.goto(at(server, '?lang=zh'));
        await until(q, 'failed', () => document.documentElement.dataset.state === 'failed');
        const l = await q.evaluate(look);
        assert.equal(l.step, `有个文件没下载下来（${file}）。检查一下网络，再点重试。`, JSON.stringify(l));
        assert.deepEqual(l.buttons, ['重试']);
        await q.unroute(`**/dist/${file}`);
      }
      await q.getByRole('button', { name: '重试' }).click();
      await ready(q);
    });
  } finally {
    for (const c of contexts) await c.close().catch(() => {});
    server.close();
    plain.close();
  }
}
