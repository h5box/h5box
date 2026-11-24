// Application packages (docs/app-packages.md) in an empty embedding page (../embedders.mjs), in the page and in a frame on
// another origin, in a box of no image: the step writes a package of many files into the box (~/.local/share/h5box/apps),
// sees it come in apps() as the display watches, and launches it in a web window: in the page only where attach()'s
// web.links lets it (it is asked of a package, no port), in a frame by default. The package's page checks itself and says
// so to the top page (Playwright's Firefox cannot reach into a cross-origin frame): module imports, relative and dynamic,
// an absolute path, CSS with @import and url(), fetch of its JSON and of a file of more than 1 MiB (which the box's page
// streams), the shim, a WebSocket (it has no server), another
// package's address and paths out of it refused; it goes to a second page and back, and reloads; then it reads its JSON
// again and again: rewritten, the new; its entry page rewritten, a new window has it; its directory deleted, gone from
// apps() and its address no more. Time limits by performance.now().
import { serveEmbedders } from '../embedders.mjs';

const USER = '/root/.local/share/h5box/apps';
/** A file of the package's larger than what goes whole (1 MiB): its bytes are (i * 7 + 3) mod 256. */
const BIG = 1.5 * 1024 * 1024;
const bigSum = () => {
  let h = 0;
  for (let i = 0; i < BIG; i++) h = (h * 31 + ((i * 7 + 3) & 255)) >>> 0;
  return h;
};

/** In the page: boot() of no image, a fixed container, and what the package's pages say (window.said). */
async function setup() {
  const { boot } = await import('/dist/h5box.js');
  document.body.style.margin = '0';
  window.said = [];
  addEventListener('message', (e) => e.data?.pkg && window.said.push({ ...e.data, at: performance.now() }));
  window.g = {
    boot: (options = {}) => boot(options),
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

/** The package's files (`id`; `v`: its entry page's version), as the step writes them into the box. */
function packageFiles(id, v = 1) {
  const say = `const say = (m) => top.postMessage({ pkg: ${JSON.stringify(id)}, shim: document.querySelector('script[data-h5box-portal]')?.getAttribute('data-h5box-portal') ?? null, path: location.pathname, origin: location.origin, nav: performance.getEntriesByType('navigation')[0]?.type ?? null, ...m }, '*');`;
  return {
    'index.html': `<!doctype html><meta charset="utf-8"><meta name="v" content="${v}"><title>${id}</title>
<link rel="stylesheet" href="style/main.css"><script type="module" src="js/main.js"></script>
<p id="p">包</p>`,
    'two.html': `<!doctype html><meta charset="utf-8"><title>two</title><script type="module">${say}
say({ page: 'two' });
sessionStorage.setItem('pkg-step', '2');
location.href = 'index.html';
</script>`,
    'style/main.css': '@import "more.css";\nbody { background: url("../img/dot.svg") no-repeat; }\n',
    'style/more.css': '#p { color: rgb(0, 170, 0); }\n',
    'img/dot.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="7" height="7"><rect width="7" height="7" fill="#0a0"/></svg>',
    'icon.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8" fill="#c0f"/></svg>',
    'js/lib/a.js': "export const a = 'a';\n",
    'js/lib/b.js': "export const b = 'b';\n",
    'abs.js': "export const abs = 'abs';\n",
    'data/d.json': '{"v":1}',
    'js/main.js': `import { a } from './lib/a.js';
${say}
if (document.readyState !== 'complete') await new Promise((r) => addEventListener('load', r));
const out = { page: 'index', v: document.querySelector('meta[name=v]').content, a };
const tryIt = async (f) => { try { return await f(); } catch (e) { return String(e); } };
out.b = await tryIt(async () => (await import('./lib/b.js')).b);
out.abs = await tryIt(async () => (await import('/abs.js')).abs);
out.json = await tryIt(async () => (await (await fetch('data/d.json')).json()).v);
out.big = await tryIt(async () => {
  const r = await fetch('data/big.bin');
  const bytes = new Uint8Array(await r.arrayBuffer());
  let h = 0;
  for (const b of bytes) h = (h * 31 + b) >>> 0;
  return [r.status, r.headers.get('content-type'), bytes.length, h];
});
out.color = getComputedStyle(document.getElementById('p')).color;
out.bg = await new Promise((resolve) => {
  const img = new Image();
  img.onload = () => resolve(img.naturalWidth);
  img.onerror = () => resolve('error');
  img.src = getComputedStyle(document.body).backgroundImage.slice(5, -2);
});
out.ws = await new Promise((resolve) => {
  const ws = new WebSocket('/ws');
  ws.onopen = () => resolve('open');
  ws.onerror = () => resolve('error');
  setTimeout(() => resolve('no answer'), 5000);
});
const base = '/__portal__/' + (out.shim = document.querySelector('script[data-h5box-portal]')?.getAttribute('data-h5box-portal') ?? '').split('/')[0] + '/app/';
out.other = await tryIt(async () => (await fetch(base + 'org.h5box.none/index.html')).status);
out.escape = await tryIt(async () => (await fetch(base + ${JSON.stringify(id)} + '/..%2f' + ${JSON.stringify(id)} + '%2fmanifest.json')).status);
out.escapeOwn = await tryIt(async () => (await fetch('/..%2fmanifest.json')).status);
say(out);
const step = sessionStorage.getItem('pkg-step') ?? '0';
if (step === '0') {
  sessionStorage.setItem('pkg-step', '1');
  location.href = 'two.html';
} else if (step === '2') {
  sessionStorage.setItem('pkg-step', '3');
  location.reload();
} else {
  let last = '';
  setInterval(async () => {
    const now = await tryIt(async () => { const r = await fetch('data/d.json'); return r.status + ' ' + (await r.text()); });
    if (now !== last) say({ poll: (last = now) });
  }, 100);
}
`,
    'manifest.json': JSON.stringify({ id, name: 'Test package', 'name@zh-CN': '测试包', icon: 'icon.svg', entry: 'index.html' }),
  };
}

/** In the document the screen is in: the taskbar's buttons (text, the icon's data: type). */
function look() {
  const root = (document.querySelector('#screen > div') ?? document.body.lastElementChild)?.shadowRoot;
  return root ? [...root.querySelectorAll('.panel .tasks button')].map((b) => ({ text: b.textContent, src: b.querySelector('img')?.src.slice(0, 22) ?? null })) : null;
}

export default async function ({ page, step, skip, assert, root, browserName }) {
  const browser = page.context().browser();
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  const opened = [];
  const numbers = [];
  const open = async () => {
    const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
    opened.push(context);
    const p = await context.newPage();
    p.on('pageerror', (e) => console.log(`    page error: ${e}`));
    await p.goto(pages.pageAt());
    await p.evaluate(setup);
    return p;
  };
  const said = (p) => p.evaluate(() => window.said);
  /** `test`'s first truthy answer, within `ms`. */
  const until = async (p, what, test, ms = 20000) => {
    for (const end = performance.now() + ms; performance.now() < end; await p.waitForTimeout(30)) {
      const s = await test();
      if (s) return s;
    }
    throw new Error(`${what}: ${JSON.stringify(await said(p))}`);
  };
  const windows = (p) => p.evaluate(() => window.box.display.windows());
  /** What launch(id) answers: the window's id, or the error's code and message. */
  const launch = (p, id) => p.evaluate((id) => window.box.display.launch(id).then((w) => w, (e) => `${e.code} ${e.message}`), id);
  /** attach() as a desktop; web.links: none given, or one that lets packages open and keeps what it was asked. */
  const attach = (p, links) =>
    p.evaluate(async (links) => {
      window.asked = [];
      const web = links ? { web: { links: (l) => (window.asked.push(l), l.type === 'Package') } } : {};
      await window.box.display.attach(window.g.container(1000, 700), { desktop: { lang: 'zh-CN' }, ...web });
    }, links);
  const write = (p, id, files) =>
    p.evaluate(
      async ([dir, files]) => {
        for (const [name, text] of Object.entries(files)) await window.box.writeFile(`${dir}/${name}`, text);
      },
      [`${USER}/${id}`, files],
    );
  const pkgSaid = async (p, id, test) => (await said(p)).filter((m) => m.pkg === id && test(m));

  try {
    for (const frame of [false, true]) {
      const label = frame ? 'frame' : 'page';
      const reach = !(frame && browserName === 'firefox');
      const id = `org.h5box.test.${label}`;
      await step(`application packages (${label}): put in the box, listed as the display watches; ${frame ? 'opened by default' : "opened where attach()'s web.links lets it"}; a page of many files works from the box's files`, async () => {
        const p = await open();
        await p.evaluate(async (frameUrl) => {
          const container = window.g.container(1000, 700);
          const movable = typeof Element.prototype.moveBefore === 'function';
          window.box = await window.g.boot(frameUrl ? { frame: movable ? frameUrl : { url: frameUrl, parent: container } } : {});
          await window.box.display.enable();
          await window.box.enablePortals(frameUrl ? {} : { serviceWorkerUrl: '/dist/portal.sw.js' });
          window.listed = [];
          window.box.display.onApps((apps) => window.listed.push(apps.filter((a) => a.type === 'Package').map((a) => a.id)));
          await window.box.display.apps();
        }, frame ? frameUrl : null);
        await attach(p, false);
        // The directory first, its files, the manifest last (as an agent writes them): the display's watch has it.
        const files = packageFiles(id);
        await p.evaluate((dir) => window.box.createDirectory(dir, { recursive: true }), `${USER}/${id}`);
        await write(p, id, files);
        await p.evaluate(([file, n]) => window.box.writeFile(file, Uint8Array.from({ length: n }, (_, i) => (i * 7 + 3) & 255)), [`${USER}/${id}/data/big.bin`, BIG]);
        await until(p, 'listed', async () => (await p.evaluate(() => window.listed.at(-1) ?? [])).includes(id));
        if (!frame) {
          // In the page none opens unless web.links lets it (its page would be on the embedder's origin).
          assert.match(String(await launch(p, id)), new RegExp(`^EACCES .*${id.replace(/\./g, '\\.')}: file://.*web: \\{ links \\}`));
          await p.evaluate(() => window.box.display.detach());
          await attach(p, true);
        }
        const t0 = await p.evaluate(() => performance.now());
        const wid = await launch(p, id);
        assert.equal(typeof wid, 'number', String(wid));
        const first = await until(p, 'its entry page ran', async () => (await pkgSaid(p, id, (m) => m.page === 'index'))[0]);
        numbers.push(`${label} (${browserName}): launch() to the package's page's report ${Math.round(first.at - t0)} ms`);
        const screenOrigin = frame ? `http://localhost:${pages.port}` : `http://127.0.0.1:${pages.port}`;
        const { at, ...got } = first;
        assert.deepEqual(got, {
          pkg: id,
          shim: got.shim,
          path: '/index.html',
          origin: screenOrigin,
          nav: 'navigate',
          page: 'index',
          v: '1',
          a: 'a',
          b: 'b',
          abs: 'abs',
          json: 1,
          big: [200, 'application/octet-stream', BIG, bigSum()],
          color: 'rgb(0, 170, 0)',
          bg: 7,
          ws: 'error',
          other: 404,
          escape: 400,
          escapeOwn: 400,
        });
        assert.match(got.shim, new RegExp(`^[^/]+/app/${id.replace(/\./g, '\\.')}$`), 'the shim, of the package');
        if (!frame) assert.deepEqual(await p.evaluate(() => window.asked), [{ type: 'Package', url: `file://${USER}/${id}/index.html`, app: id }], 'web.links was asked of the package, no port');
        const w = (await windows(p)).find((x) => x.id === wid);
        assert.deepEqual([w.kind, w.app, w.url, w.title, w.pid], ['web', id, `file://${USER}/${id}/index.html`, 'Test package', 0]);
        // To its second page and back, then a reload: each its own, through the package's portal.
        await until(p, 'the second page, back, a reload', async () => (await pkgSaid(p, id, (m) => m.page)).length >= 4);
        const pagesSaid = (await pkgSaid(p, id, (m) => m.page)).map((m) => [m.page, m.nav, m.path, m.json ?? null, m.shim === got.shim]);
        assert.deepEqual(pagesSaid.slice(0, 4), [
          ['index', 'navigate', '/index.html', 1, true],
          ['two', 'navigate', '/two.html', null, true],
          ['index', 'navigate', '/index.html', 1, true],
          ['index', 'reload', '/index.html', 1, true],
        ]);
        if (reach) {
          // The taskbar's button has the manifest's icon and localized name.
          const tasks = await until(p, 'its taskbar button', async () => {
            const s = await (frame ? p.frames().find((f) => f.url().startsWith(frameUrl)) : p).evaluate(look);
            return s?.length === 1 && s[0].src?.startsWith('data:image/svg+xml') && s;
          });
          assert.equal(tasks[0].text, '测试包');
        } else skip(`application packages (${label}): its taskbar button`, "Playwright's Firefox cannot reach into a cross-origin iframe");

        // Its JSON rewritten: read again, the new (no cache in the way, WebKit's memory cache neither).
        await until(p, 'it reads its JSON', async () => (await pkgSaid(p, id, (m) => m.poll)).at(-1)?.poll === '200 {"v":1}');
        await write(p, id, { 'data/d.json': '{"v":2}' });
        await until(p, 'it reads the new JSON', async () => (await pkgSaid(p, id, (m) => m.poll)).at(-1)?.poll === '200 {"v":2}');
        // Its entry page rewritten: a new window loads the new one.
        await p.evaluate((wid) => window.box.display.close(wid), wid);
        await write(p, id, { 'index.html': packageFiles(id, 2)['index.html'] });
        const n = (await pkgSaid(p, id, (m) => m.page === 'index')).length;
        const again = await launch(p, id);
        const second = await until(p, 'the new entry page', async () => (await pkgSaid(p, id, (m) => m.page === 'index'))[n]);
        assert.deepEqual([second.v, second.json], ['2', 2]);
        // Its directory deleted: no longer listed, its address gives nothing, launch() knows it not.
        await until(p, 'it reads its JSON again', async () => (await pkgSaid(p, id, (m) => m.poll)).filter((m) => m.at > second.at).at(-1)?.poll === '200 {"v":2}');
        await p.evaluate((dir) => window.box.remove(dir, { recursive: true }), `${USER}/${id}`);
        await until(p, 'not listed', async () => !(await p.evaluate(() => window.listed.at(-1) ?? [])).includes(id));
        await until(p, 'its address gives nothing', async () => (await pkgSaid(p, id, (m) => m.poll)).at(-1)?.poll.startsWith('404 '));
        assert.match(String(await launch(p, id)), /^ENOENT /);
        await p.evaluate((w) => window.box.display.close(w), again);
        await p.evaluate(() => window.box.shutdown());
      });
    }

    await step('application packages: the numbers', async () => {
      for (const n of numbers) console.log(`    ${n}`);
    });
  } finally {
    for (const c of opened) await c.close().catch(() => {});
    await pages.close();
  }
}
