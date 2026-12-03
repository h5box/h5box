// Front-end routing in the portal preview (src/portal/routing.ts): a
// single-page application whose routes are written for the root of its
// server ("/", "/about", "/users/<id>") works in an iframe without a base or
// basename. Two Python servers in the box (A and B, the same application)
// answer any path that is not a file with the application's page, and say
// who they are. In iframes of the demo page: the first screen matches "/";
// the application's own navigation (pushState); a reload, a link, an
// assignment to location.href, a deep link and going back all reach the same
// server in the box; its stylesheet, module, fetch(), worker and import() by
// absolute path too; A and B at the same path do not mix. A plain page of
// the server keeps its relative links, its server's redirect, and its GET and
// POST forms in the box. The demo's own address (/about) stays the demo
// server's, in an iframe and in a tab; a portal page in a tab of its own
// keeps its prefix. Without Python the steps are skipped.

const PORTS = { A: 8095, B: 8096 };

const SERVER = `import http.server, html, io, json, os, sys, urllib.parse
port, name, root = int(sys.argv[1]), sys.argv[2], sys.argv[3]
class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=root, **kwargs)
    def reply(self, body, kind):
        data = body.encode()
        self.send_response(200)
        self.send_header('Content-Type', kind + '; charset=utf-8')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        return io.BytesIO(data)
    def send_head(self):
        path = urllib.parse.urlsplit(self.path).path
        if path == '/api/whoami':
            return self.reply(json.dumps({'server': name}), 'application/json')
        if path == '/' or not os.path.exists(self.translate_path(self.path)):
            # The application's page for every route.
            with open(os.path.join(root, 'index.html')) as f:
                return self.reply(f.read().replace('%SERVER%', name), 'text/html')
        return super().send_head()
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get('Content-Length', 0))).decode()
        page = '<!doctype html><title>posted</title><body data-server="%s" data-posted="%s">posted' % (name, html.escape(body))
        self.copyfile(self.reply(page, 'text/html'), self.wfile)
http.server.ThreadingHTTPServer(('', port), Handler).serve_forever()
`;

const FILES = {
  'index.html': `<!doctype html>
<html><head><meta charset="utf-8"><title>spa</title><link rel="stylesheet" href="/app.css"></head>
<body data-server="%SERVER%">
<nav><a id="spa-about" data-spa href="/about">about</a> <a id="full-x" href="/x">x</a> <a id="blank" href="/users/9" target="_blank">new window</a></nav>
<main id="view"></main>
<script type="module" src="/app.js"></script>
</body></html>
`,
  'app.css': 'main { font-size: 23px }\n',
  'app.js': `const view = document.getElementById('view');
function render() {
  const p = location.pathname;
  const user = /^\\/users\\/(\\d+)$/.exec(p);
  view.textContent = p === '/' ? 'home' : p === '/about' ? 'about' : p === '/x' ? 'x' : user ? 'user ' + user[1] : 'no route for ' + p;
}
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-spa]');
  if (!a) return;
  e.preventDefault();
  history.pushState(null, '', a.getAttribute('href'));
  render();
});
addEventListener('popstate', render);
render();
// Requests by absolute path, as bundlers and dev servers make them: which server answers them.
const whoami = () => fetch('/api/whoami').then((r) => r.text()).then((t) => (t.startsWith('{') ? JSON.parse(t).server : t.slice(0, 200)), String);
window.spa = {
  id: Math.random().toString(36).slice(2),
  reached: Promise.all([
    whoami(),
    new Promise((resolve) => {
      const w = new Worker('/worker.js');
      w.onmessage = (e) => resolve(e.data);
      w.onerror = () => resolve('the worker did not load');
    }),
    import('/lazy.js').then((m) => m.word, (e) => String(e)),
  ]).then(([api, worker, lazy]) => ({ api, worker, lazy })),
};
`,
  'worker.js': "fetch('/api/whoami').then((r) => r.text()).then((t) => postMessage(t.startsWith('{') ? JSON.parse(t).server : t.slice(0, 200)), (e) => postMessage(String(e)));\n",
  'lazy.js': "export const word = 'lazy';\n",
  'static/index.html': `<!doctype html><meta charset="utf-8"><title>plain</title><body data-page="plain">
<a id="sub" href="sub">sub (the server redirects to sub/)</a>
<form id="get" action="sub/"><input name="q" value="1"></form>
<form id="post" method="post" action="echo"><input name="a" value="b c"><textarea name="t">x
y</textarea></form>
<img id="pic" src="pic.svg">
`,
  'static/pic.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="7" height="5"></svg>',
  'static/sub/index.html': '<!doctype html><title>sub</title><body data-page="sub"><a id="up" href="../">up</a>',
};

export default async function ({ page, step, assert, has, capture, url, requested, browserName }) {
  if (!(await has('/usr/bin/python3')) || !(await has('/bin/busybox'))) return;
  const sh = (script) => capture('/bin/busybox', ['sh', '-c', script]);

  /**
   * What the iframe `id` shows, read from the page (see the portal step in
   * run.mjs). With `fresh`, only a document not looked at before: a document
   * that is being left gets its prefix back first.
   */
  const shows = (id, fresh = false) =>
    inFrame(id, (fresh) => {
      const d = document;
      const w = window;
      if (d.readyState !== 'complete' || !(d.body?.dataset.server || d.body?.dataset.page) || (fresh && w.seenByTest)) return null;
      w.seenByTest = true;
      return {
        path: w.location.pathname + w.location.search,
        server: d.body.dataset.server ?? null,
        view: d.getElementById('view')?.textContent ?? null,
        page: d.body.dataset.page ?? null,
        posted: d.body.dataset.posted ?? null,
        id: w.spa?.id ?? null,
      };
    }, fresh).then((r) => r ?? null);
  /**
   * Waits for the next document in the iframe; for the application, also for
   * its requests (so that none is cut short by the next navigation), which
   * must have reached the server that served the document.
   */
  async function next(id, what) {
    const deadline = performance.now() + 15000;
    for (;;) {
      const now = await shows(id, true);
      if (now?.id) {
        const reached = await inFrame(id, () => window.spa.reached);
        assert.deepEqual(reached, { api: now.server, worker: now.server, lazy: 'lazy' }, `${what}: the requests of the document`);
      }
      if (now) return now;
      if (performance.now() > deadline) throw new Error(`${what}: the frame shows ${JSON.stringify(await shows(id))}`);
      await page.waitForTimeout(50);
    }
  }
  /**
   * `fn` (a function, given `arg`, or a script) run in the document of the iframe `id`. From the page where it reaches
   * the document (Firefox and WebKit: Playwright's Firefox can go on reporting a frame as about:blank, see run.mjs), by
   * Playwright in Chromium, where the Portal's Document-Isolation-Policy keeps the page out of it (undefined while there
   * is no document to run in: loading, navigating).
   */
  async function inFrame(id, fn, arg) {
    const script = typeof fn === 'string' ? fn : `(${fn})(${JSON.stringify(arg ?? null)})`;
    if (browserName !== 'chromium') return page.evaluate(([id, script]) => document.getElementById(id)?.contentWindow?.eval(script), [id, script]);
    const f = await (await page.$(`#${id}`))?.contentFrame();
    return f ? f.evaluate(script).catch(() => undefined) : undefined;
  }
  const open = (id, port, path) =>
    page.evaluate(
      ([id, port, path]) => {
        document.getElementById(id)?.remove();
        const f = document.createElement('iframe');
        f.id = id;
        f.name = id;
        f.src = window.h5box.portalUrl(port) + path;
        document.body.append(f);
      },
      [id, port, path],
    );

  await step('portal routing: two single-page applications start in the box (Python)', async () => {
    await page.evaluate(async (files) => {
      for (const [name, text] of Object.entries(files)) await window.h5box.writeFile(`/srv/spa/${name}`, text);
    }, { ...FILES, 'server.py': SERVER });
    const start = await sh(`cd /srv/spa
      python3 -u server.py ${PORTS.A} A /srv/spa > /tmp/spa-A.log 2>&1 & echo $! > /tmp/spa.pids
      python3 -u server.py ${PORTS.B} B /srv/spa > /tmp/spa-B.log 2>&1 & echo $! >> /tmp/spa.pids`);
    assert.equal(start.code, 0, start.out);
    for (const port of Object.values(PORTS)) await page.waitForSelector(`#portals a[data-port="${port}"]`, { timeout: 30000 });
  });

  try {
    await step('portal routing: the application sees its routes at the root, and its requests reach its server', async () => {
      await open('route-a', PORTS.A, '');
      const first = await next('route-a', 'the first screen');
      assert.deepEqual([first.path, first.view, first.server], ['/', 'home', 'A']);
      const fontSize = await inFrame('route-a', () => getComputedStyle(document.getElementById('view')).fontSize);
      assert.equal(fontSize, '23px', 'the stylesheet at /app.css comes from the box');

      // The application's own navigation: the same document.
      await inFrame('route-a', "document.getElementById('spa-about').click()");
      const about = await shows('route-a');
      assert.deepEqual([about.path, about.view, about.id], ['/about', 'about', first.id]);

      // A reload (a dev server's full reload does this) comes back to the route, from the box.
      await inFrame('route-a', 'location.reload()');
      const reloaded = await next('route-a', 'after location.reload()');
      assert.deepEqual([reloaded.path, reloaded.view, reloaded.server], ['/about', 'about', 'A']);

      // A link that loads a document, and an assignment to location.href.
      await inFrame('route-a', "document.getElementById('full-x').click()");
      const x = await next('route-a', 'after a click on <a href="/x">');
      assert.deepEqual([x.path, x.view, x.server], ['/x', 'x', 'A']);
      await inFrame('route-a', "location.href = '/users/42'");
      const user = await next('route-a', "after location.href = '/users/42'");
      assert.deepEqual([user.path, user.view, user.server], ['/users/42', 'user 42', 'A']);

      // Back to a document that was left: its entry got the prefix back.
      await inFrame('route-a', 'history.back()');
      const back = await next('route-a', 'after history.back()');
      assert.deepEqual([back.path, back.view, back.server], ['/x', 'x', 'A']);

      // A link into a new window: the box's page, at its portal address.
      const [popup] = await Promise.all([page.context().waitForEvent('page'), inFrame('route-a', "document.getElementById('blank').click()")]);
      try {
        await popup.waitForFunction(() => window.spa, null, { timeout: 15000 });
        const portal = new URL(await page.evaluate((port) => window.h5box.portalUrl(port), PORTS.A)).pathname;
        assert.deepEqual(await popup.evaluate(async () => [location.pathname, document.body.dataset.server, (await window.spa.reached).api]), [`${portal}users/9`, 'A', 'A']);
      } finally {
        await popup.close();
      }

      // A deep link.
      await open('route-a', PORTS.A, 'users/7?tab=2');
      const deep = await next('route-a', 'a deep link');
      assert.deepEqual([deep.path, deep.view, deep.server], ['/users/7?tab=2', 'user 7', 'A']);

      // The service worker forgets everything when the browser stops it (idle workers are stopped):
      // the document, whose address no longer says which portal it is in, still reaches its server.
      // Only Chromium lets a test stop it (DevTools protocol).
      if (browserName === 'chromium') {
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('ServiceWorker.enable');
        await cdp.send('ServiceWorker.stopAllWorkers');
        await cdp.detach();
        const after = await inFrame('route-a', "fetch('/api/whoami').then((r) => r.json()).then((j) => j.server)");
        assert.equal(after, 'A');
      }
    });

    await step('portal routing: two applications at the same path stay apart', async () => {
      await open('route-a', PORTS.A, 'about');
      await open('route-b', PORTS.B, 'about');
      const [a, b] = [await next('route-a', 'A'), await next('route-b', 'B')];
      assert.deepEqual([a.path, a.server, b.path, b.server], ['/about', 'A', '/about', 'B']);
      await inFrame('route-a', 'location.reload()');
      await inFrame('route-b', 'location.reload()');
      const [a2, b2] = [await next('route-a', 'A reloaded'), await next('route-b', 'B reloaded')];
      assert.deepEqual([a2.server, b2.server], ['A', 'B']);
      await inFrame('route-b', "document.getElementById('full-x').click()");
      assert.equal((await next('route-b', 'B after a link')).server, 'B');
    });

    await step('portal routing: a plain page keeps its relative links, redirects and forms in the box', async () => {
      await open('route-a', PORTS.A, 'static/');
      const plain = await next('route-a', 'the plain page');
      assert.deepEqual([plain.path, plain.page], ['/static/', 'plain']);
      assert.equal(await inFrame('route-a', () => document.getElementById('pic').naturalWidth), 7);
      // <a href="sub">: Python answers with a redirect to /static/sub/.
      await inFrame('route-a', "document.getElementById('sub').click()");
      const sub = await next('route-a', 'after <a href="sub">');
      assert.deepEqual([sub.path, sub.page], ['/static/sub/', 'sub']);
      await inFrame('route-a', "document.getElementById('up').click()");
      const up = await next('route-a', 'after <a href="../">');
      assert.deepEqual([up.path, up.page], ['/static/', 'plain']);
      await inFrame('route-a', "document.getElementById('get').submit()");
      const got = await next('route-a', 'after the GET form');
      assert.deepEqual([got.path, got.page], ['/static/sub/?q=1', 'sub']);
      await inFrame('route-a', 'history.back()');
      const again = await next('route-a', 'back on the plain page');
      assert.equal(again.page, 'plain');
      await inFrame('route-a', "document.getElementById('post').submit()");
      const posted = await next('route-a', 'after the POST form');
      assert.deepEqual([posted.path, posted.server, posted.posted], ['/static/echo', 'A', 'a=b+c&t=x%0D%0Ay']);
    });

    await step("portal routing: the demo's own addresses stay its own; a portal tab keeps its prefix", async () => {
      // A link of the demo page into the preview: the demo's server (no such file), not the box.
      await open('route-a', PORTS.A, 'about');
      await next('route-a', 'the application');
      await page.evaluate(() => {
        const a = document.createElement('a');
        a.href = '/about';
        a.target = 'route-a';
        document.body.append(a);
        a.click();
        a.remove();
      });
      await page.waitForFunction(() => {
        const d = document.getElementById('route-a').contentDocument;
        return d?.readyState === 'complete' && d.body && !d.defaultView.seenByTest;
      });
      assert.equal(await page.evaluate(() => document.getElementById('route-a').contentDocument.body.dataset.server ?? 'not the box'), 'not the box');
      // An iframe and a tab of the demo's origin at /about: the demo's server (no such file), not the box.
      await page.evaluate((src) => {
        const f = document.createElement('iframe');
        f.id = 'route-host';
        f.src = src;
        document.body.append(f);
      }, new URL('/about', url).href);
      await page.waitForFunction(() => document.getElementById('route-host').contentDocument?.readyState === 'complete');
      const hostFrame = await page.evaluate(() => document.getElementById('route-host').contentDocument.body?.dataset.server ?? 'not the box');
      assert.equal(hostFrame, 'not the box');
      // A tab of the same browser context (Playwright's page here has no context to open pages in).
      const [tab] = await Promise.all([page.context().waitForEvent('page'), page.evaluate(() => window.open('about:blank'))]);
      try {
        const res = await tab.goto(new URL('/about', url).href);
        assert.equal(res.status(), 404);
        assert.equal(requested.filter((u) => u === '/about').length, 3, 'the demo server answered all three');
        // A portal page in a tab: the prefix stays (a reload from the toolbar must find the box), and its links stay in the box.
        const portal = await page.evaluate((port) => window.h5box.portalUrl(port), PORTS.A);
        const inTab = async () => {
          await tab.waitForFunction(() => window.spa);
          return tab.evaluate(async () => [location.pathname, document.body.dataset.server, (await window.spa.reached).api]);
        };
        await tab.goto(`${portal}about`);
        assert.deepEqual(await inTab(), [`${new URL(portal).pathname}about`, 'A', 'A']);
        await Promise.all([tab.waitForURL(/\/x$/), tab.click('#full-x')]);
        assert.deepEqual(await inTab(), [`${new URL(portal).pathname}x`, 'A', 'A']);
        await tab.reload();
        assert.deepEqual(await inTab(), [`${new URL(portal).pathname}x`, 'A', 'A']);
      } finally {
        await tab.close();
        await page.evaluate(() => document.getElementById('route-host').remove());
      }
    });
  } finally {
    await page.evaluate(() => ['route-a', 'route-b'].forEach((id) => document.getElementById(id)?.remove()));
    await sh('kill $(cat /tmp/spa.pids); rm -f /tmp/spa.pids');
    for (const port of Object.values(PORTS)) await page.waitForSelector(`#portals a[data-port="${port}"]`, { state: 'detached', timeout: 10000 });
  }
}
