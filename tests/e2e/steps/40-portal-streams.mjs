// Portals that stream, and WebSockets: through the service worker (fetch,
// EventSource and the WebSocket shim in portal iframes) and through the page
// API (box.fetch with stream: true, box.webSocket). A server's log tells what
// the box saw; its child processes show which connections are still open.

const PORT = 8081;

// Documents served by the box. Their scripts record what happened in `window`.
const SSE_HTML = `<!doctype html><title>sse</title><script>
window.events = [];
const source = new EventSource('/_events?n=4&ms=250');
source.onmessage = (e) => events.push({ id: e.lastEventId, data: e.data, at: Math.round(performance.now()) });
source.addEventListener('done', () => { events.push({ done: true }); source.close(); });
source.onerror = () => events.push({ error: true });
</script>`;

const WS_HTML = `<!doctype html><title>ws</title><script>
window.result = (async () => {
  const shim = document.head.firstElementChild;
  const opened = (ws) => new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('WebSocket error'));
  });
  const got = [];
  // What applications usually do: a URL on their own host.
  const ws = new WebSocket('ws://' + location.host + '/_ws', ['chat', 'other']);
  ws.binaryType = 'arraybuffer';
  ws.onmessage = (e) => got.push(typeof e.data === 'string' ? e.data : new Uint8Array(e.data).join(','));
  await opened(ws);
  ws.send('from the frame');
  ws.send(new Uint8Array([4, 5, 6]).buffer);
  ws.send('/frag');
  // A URL with the portal prefix, relative to the document.
  const ws2 = new WebSocket(new URL('_ws', location.href).href.replace(/^http/, 'ws'));
  ws2.onmessage = (e) => got.push('second: ' + e.data);
  await opened(ws2);
  ws2.send('hi');
  while (got.length < 5) await new Promise((r) => setTimeout(r, 10));
  const closed = new Promise((resolve) => (ws.onclose = (e) => resolve([e.code, e.reason, e.wasClean])));
  ws.close(4000, 'frame done');
  ws2.close();
  return {
    shim: shim && shim.tagName === 'SCRIPT' && shim.getAttribute('data-h5box-portal'),
    instance: ws instanceof WebSocket,
    protocol: ws.protocol,
    url: ws.url,
    got: got.sort(),
    closed: await closed,
  };
})().catch((e) => ({ error: String(e) }));
</script>`;

const HOLD_HTML = `<!doctype html><title>hold</title><script>
const ws = new WebSocket('ws://' + location.host + '/_ws');
ws.onopen = () => (window.opened = true);
</script>`;

export default async function ({ page, step, assert, browserName }) {
  const log = () => page.evaluate(() => window.portalLog);
  const clearLog = () => page.evaluate(() => (window.portalLog = ''));
  /** The server and the children serving open connections. */
  const servers = () =>
    page.evaluate(
      async (port) =>
        (await window.h5box.processes()).filter((p) => p.argv[1] === 'httpd' && p.argv.includes(String(port)) && p.state !== 'zombie').length,
      PORT,
    );
  async function until(what, test, timeout = 10000) {
    const deadline = performance.now() + timeout;
    while (!(await test())) {
      if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}; server log:\n${await log()}`);
      await page.waitForTimeout(25);
    }
  }
  /** Opens a document of the server in a new iframe. */
  const frame = (id, path) =>
    page.evaluate(
      ([id, port, path]) => {
        const f = document.createElement('iframe');
        f.id = id;
        f.src = window.h5box.portalUrl(port) + path;
        document.body.append(f);
      },
      [id, PORT, path],
    );
  const removeFrame = (id) => page.evaluate((id) => document.getElementById(id).remove(), id);
  // What `fn` returns in the frame's document: from the page where it reaches the document (Firefox, WebKit), by
  // Playwright in Chromium, where the Portal's Document-Isolation-Policy keeps the page out of it (undefined while
  // there is no document to run in).
  const inFrame = async (id, fn) => {
    if (browserName !== 'chromium') return page.evaluate(([id, script]) => document.getElementById(id)?.contentWindow?.eval(script), [id, `(${fn})()`]);
    const f = await (await page.$(`#${id}`))?.contentFrame();
    return f?.evaluate(fn).catch(() => undefined);
  };

  await step('portal streams: a server with streaming endpoints starts in the box', async () => {
    await page.evaluate(
      async ([port, files]) => {
        const box = window.h5box;
        for (const [name, text] of Object.entries(files)) await box.writeFile(`/srv/streams/${name}`, text);
        window.portalLog = '';
        window.portalServer = box.run('/bin/toolbox', ['httpd', '-p', String(port), '/srv/streams'], {
          onStdout: (d) => (window.portalLog += new TextDecoder().decode(d)),
        });
      },
      [PORT, { 'index.html': '<!doctype html><title>streams</title>', 'sse.html': SSE_HTML, 'ws.html': WS_HTML, 'hold.html': HOLD_HTML }],
    );
    await until('the server', async () => /serving/.test(await log()));
  });

  await step('portal streams: a chunked response arrives chunk by chunk (service worker and box.fetch)', async () => {
    const r = await page.evaluate(async (port) => {
      const read = async (body, t0) => {
        const reader = body.getReader();
        const arrivals = [];
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return arrivals;
          arrivals.push({ at: Math.round(performance.now() - t0), text: new TextDecoder().decode(value) });
        }
      };
      let t0 = performance.now();
      const res = await fetch(window.h5box.portalUrl(port) + '_stream?n=5&ms=300');
      const viaWorker = { head: Math.round(performance.now() - t0), type: res.headers.get('content-type'), arrivals: await read(res.body, t0) };
      t0 = performance.now();
      const direct = await window.h5box.fetch(port, { path: '/_stream?n=3&ms=300', stream: true });
      const viaApi = { head: Math.round(performance.now() - t0), status: direct.status, arrivals: await read(direct.body, t0) };
      return { viaWorker, viaApi };
    }, PORT);
    console.log(`  service worker: head after ${r.viaWorker.head} ms, chunks at ${r.viaWorker.arrivals.map((a) => a.at).join(', ')} ms`);
    console.log(`  box.fetch:      head after ${r.viaApi.head} ms, chunks at ${r.viaApi.arrivals.map((a) => a.at).join(', ')} ms`);
    for (const [via, n] of [
      [r.viaWorker, 5],
      [r.viaApi, 3],
    ]) {
      const text = via.arrivals.map((a) => a.text).join('');
      assert.equal(text, Array.from({ length: n }, (_, i) => `chunk ${i}\n`).join(''));
      const first = via.arrivals[0].at;
      const last = via.arrivals[via.arrivals.length - 1].at;
      // The first chunk is there long before the server has written the last one.
      assert.ok(last - first >= (n - 1) * 300 - 150, JSON.stringify(via));
      assert.ok(first < 300 + (n - 1) * 150, JSON.stringify(via));
    }
    assert.match(r.viaWorker.type, /text\/plain/);
  });

  await step('portal streams: a large download streams; an unread body pauses the server', async () => {
    const size = 32 << 20;
    const r = await page.evaluate(async ([port, size]) => {
      // Through the service worker. (Chromium's fetch() reads a body into
      // memory even when the script does not, whatever the server: what
      // shows back-pressure is the page API below.)
      const t0 = performance.now();
      const res = await fetch(window.h5box.portalUrl(port) + `_bytes?n=${size}`);
      const reader = res.body.getReader();
      let received = 0;
      let last = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        received += value.byteLength;
        last = value[value.byteLength - 1];
      }
      const ms = Math.round(performance.now() - t0);
      // Through box.fetch(): the server waits while nobody reads.
      window.portalLog = '';
      const direct = await window.h5box.fetch(port, { path: `/_bytes?n=${size}`, stream: true });
      const directReader = direct.body.getReader();
      let rest = (await directReader.read()).value.byteLength;
      await new Promise((resolve) => setTimeout(resolve, 500));
      const logWhilePaused = window.portalLog;
      for (;;) {
        const { value, done } = await directReader.read();
        if (done) break;
        rest += value.byteLength;
      }
      return { length: res.headers.get('content-length'), received, last, ms, logWhilePaused, rest };
    }, [PORT, size]);
    console.log(`  ${size >> 20} MiB through the service worker in ${r.ms} ms (${Math.round((size / 1048576 / r.ms) * 1000)} MiB/s)`);
    assert.deepEqual([r.length, r.received, r.last], [String(size), size, 'a'.charCodeAt(0) + ((size - 1) % 26)]);
    assert.equal(r.logWhilePaused, 'GET /_bytes\n');
    assert.equal(r.rest, size);
    await until('the server to finish', async () => (await log()).includes(`/_bytes: sent ${size} bytes`));
  });

  await step('portal streams: server-sent events reach an EventSource in a portal iframe', async () => {
    await frame('sse-frame', 'sse.html');
    const events = async () => (await inFrame('sse-frame', () => window.events)) ?? [];
    await until('the events', async () => (await events()).some((e) => e.done));
    const all = await events();
    await removeFrame('sse-frame');
    const messages = all.filter((e) => e.data);
    assert.deepEqual(
      messages.map((e) => [e.id, e.data]),
      [0, 1, 2, 3].map((i) => [String(i), `event ${i}`]),
    );
    assert.ok(messages[3].at - messages[0].at >= 500, JSON.stringify(all));
    assert.ok(!all.some((e) => e.error), JSON.stringify(all));
  });

  await step('portal streams: WebSocket echo through box.webSocket()', async () => {
    const r = await page.evaluate(async (port) => {
      const ws = window.h5box.webSocket(port, '/_ws', ['chat']);
      ws.binaryType = 'arraybuffer';
      const got = [];
      ws.onmessage = (e) => got.push(typeof e.data === 'string' ? e.data : Array.from(new Uint8Array(e.data)));
      await new Promise((resolve, reject) => {
        ws.onopen = resolve;
        ws.onerror = () => reject(new Error('WebSocket error'));
      });
      ws.send('hello');
      ws.send(new Uint8Array([1, 2, 3]));
      ws.send('/ping abc');
      while (got.length < 3) await new Promise((r) => setTimeout(r, 10));
      const closed = new Promise((resolve) => (ws.onclose = (e) => resolve([e.code, e.reason, e.wasClean])));
      ws.close(1000, 'bye');
      return { protocol: ws.protocol, got, closed: await closed };
    }, PORT);
    assert.deepEqual(r, { protocol: 'chat', got: ['hello', [1, 2, 3], 'pong: abc'], closed: [1000, 'bye', true] });
    await until('the server log', async () => /\/_ws: closed \(1000\)/.test(await log()));
  });

  await step('portal streams: a page in a portal iframe uses WebSocket unchanged (the shim)', async () => {
    const box = await page.evaluate(() => window.h5box.id);
    await frame('ws-frame', 'ws.html');
    await until('the frame to be done', async () => !!(await inFrame('ws-frame', () => window.result)));
    const r = await inFrame('ws-frame', () => window.result);
    await removeFrame('ws-frame');
    assert.deepEqual(r, {
      shim: `${box}/${PORT}`,
      instance: true,
      protocol: 'chat',
      url: new URL('/_ws', page.url()).href.replace(/^http/, 'ws'),
      got: ['4,5,6', 'fragmented', 'from the frame', 'pong: between', 'second: hi'],
      closed: [4000, 'frame done', true],
    });
  });

  await step('portal streams: a reader that goes away closes the connection in the box', async () => {
    const gone = async (what, pattern) => {
      await until(`the server to see ${what} go away`, async () => pattern.test(await log()));
      await until(`the child serving ${what} to exit`, async () => (await servers()) === 1);
    };
    await until('earlier connections to close', async () => (await servers()) === 1);

    // An aborted fetch, through the service worker.
    await clearLog();
    await page.evaluate(async (port) => {
      const abort = new AbortController();
      const res = await fetch(window.h5box.portalUrl(port) + '_stream?n=1000&ms=50', { signal: abort.signal });
      const reader = res.body.getReader();
      await reader.read();
      abort.abort();
      await reader.read().catch(() => {});
    }, PORT);
    await gone('an aborted fetch', /\/_stream: client went away/);

    // A cancelled body, through the page API.
    await clearLog();
    await page.evaluate(async (port) => {
      const res = await window.h5box.fetch(port, { path: '/_bytes?n=100000000', stream: true });
      const reader = res.body.getReader();
      await reader.read();
      await reader.cancel();
    }, PORT);
    await gone('a cancelled body', /\/_bytes: client went away after \d+ bytes/);

    // A frame showing a stream, removed.
    await clearLog();
    await frame('stream-frame', '_stream?n=1000&ms=50');
    await until('the stream to start', async () => (await servers()) === 2);
    await page.waitForTimeout(300);
    await removeFrame('stream-frame');
    await gone('a removed frame', /\/_stream: client went away/);

    // A frame with an open WebSocket, removed.
    await clearLog();
    await frame('hold-frame', 'hold.html');
    await until('the WebSocket to open', async () => !!(await inFrame('hold-frame', () => window.opened)));
    assert.equal(await servers(), 2);
    await removeFrame('hold-frame');
    await gone('the WebSocket of a removed frame', /\/_ws: connection lost/);
  });

  await step('portal streams: the server stops', async () => {
    await page.evaluate(async () => {
      await window.portalServer.kill();
      await window.portalServer.exited;
    });
    assert.equal(await servers(), 0);
  });
}
