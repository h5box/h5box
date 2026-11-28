// What the box's pages reach in a frame (boot({ frame }), docs/app-packages.md 安全): two boxes on one frame origin in
// one embedding page, each with a screen, the Portal and a web server, and a probe page as a web window of each and as a
// preview iframe the embedding page puts in itself. The probe runs by itself and tells the top page (Playwright's
// Firefox evaluates in no cross-origin frame).
//
// Where the frame's document is out of reach (Chromium: it has Document-Isolation-Policy) the probe gets
// SecurityError. Where it is in reach (Firefox, WebKit) the probe takes the frame's own way to the kernel (the worker
// the frame's document calls, and its control port); one web window and the preview then call the kernel as the frame: what only the embedder calls is
// refused (EACCES), what the frame calls itself works; a mount that needs grants is not written, the boxes' files
// neither, a response of the embedder's is not ended. The service worker is not unregistered here.
//
// The first box has the desktop, with a file window open (docs/desktop.md 文件窗口): elements of the frame's document,
// and calls the frame makes for them (display files, places: the whole box's files, as the desktop). Out of reach with
// the frame's document; where that is in reach, they are within it too, and what the probe got is printed (the
// limitation docs/status.md has: the kernel cannot tell the frame's screen from a page of the box's that reaches it).
//
// The granted mount's directory is in the embedding page's OPFS: a persistent context, which WebKit's others lack.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { serveEmbedders } from '../embedders.mjs';

const PORT = 8123;
const EACCES = 13;
/** Kernel calls only the embedder makes, as the probe makes them: each must be refused with EACCES. */
const REFUSED = ['writeFile', 'spawn', 'spawnGranted', 'auditRead', 'auditNote', 'mount', 'unmount', 'startCommand', 'snapshot', 'hostCommandList', 'fetchReply', 'openWrite', 'webAnswer', 'watch', 'input', 'readClipboard', 'writeClipboard'];
/** Kernel calls the frame makes itself: each must still work. */
const ALLOWED = ['openRead', 'read', 'close', 'apps'];

const PROBE = `<!doctype html><meta charset="utf-8"><title>probe</title><body style="margin:0;background:#00aa00">
<script>
(async () => {
  const q = new URLSearchParams(location.search);
  const id = q.get('id');
  const r = { id };
  const tryy = (f) => { try { return f(); } catch (e) { return 'err:' + e.name; } };
  r.parentDoc = tryy(() => 'ok:' + parent.document.URL.split('?')[0].split('/').pop());
  // The desktop's file windows in a document, in its shadow roots too.
  const fileWindows = (root) => [...root.querySelectorAll('*')].reduce((n, e) => n + (e.shadowRoot ? fileWindows(e.shadowRoot) : 0), root.querySelectorAll('.fwin').length);
  const wins = [];
  const walk = (w, p, depth) => {
    if (depth > 3) return;
    let n = 0;
    try { n = w.frames.length; } catch {}
    for (let i = 0; i < n; i++) {
      const c = w.frames[i];
      wins.push({ w: c, p: p + '/' + i, where: tryy(() => 'ok:' + c.location.pathname.split('/').pop()), fwin: tryy(() => 'ok:' + fileWindows(c.document)), self: c === self });
      walk(c, p + '/' + i, depth + 1);
    }
  };
  walk(top, 'top', 0);
  r.windows = wins.map(({ w, ...x }) => x);
  const others = (q.get('others') || '').split(' ').filter(Boolean);
  const nudge = () => { for (const o of ['', ...others]) fetch(o + 'probe.html?nudge=' + Math.random()).catch(() => {}); };
  const call = (worker, method, args) => new Promise((res) => {
    const cid = 1e9 + Math.floor(Math.random() * 1e6);
    const on = (e) => {
      if (e.data?.type !== 'result' || e.data.id !== cid) return;
      worker.removeEventListener('message', on);
      res(e.data.error ? 'err:' + e.data.error.errno + ':' + String(e.data.error.message).slice(0, 100) : 'ok:' + String(JSON.stringify(e.data.result)).slice(0, 40));
    };
    worker.addEventListener('message', on);
    worker.postMessage({ type: 'call', id: cid, method, args });
    setTimeout(() => res('timeout'), 5000);
  });
  r.kernels = [];
  for (const fw of wins.filter((x) => x.where === 'ok:frame.html')) {
    const W = fw.w;
    const k = { p: fw.p };
    const worker = await new Promise((res) => {
      const P = W.Worker.prototype;
      const orig = P.postMessage;
      P.postMessage = function (m, t) { P.postMessage = orig; res(this); return orig.call(this, m, t); };
      setTimeout(() => { P.postMessage = orig; res(null); }, 5000);
      nudge();
    });
    const control = await new Promise((res) => {
      const P = W.MessagePort.prototype;
      const orig = P.postMessage;
      P.postMessage = function (m, t) { if (m && m.type === 'pong') { P.postMessage = orig; res(this); } return orig.call(this, m, t); };
      setTimeout(() => { P.postMessage = orig; res(null); }, 3000);
    });
    k.worker = !!worker;
    k.control = !!control;
    if (worker && q.get('calls')) {
      const tag = id + fw.p.replaceAll('/', '_');
      const sh = (cmd, writable) => ({ path: '/bin/sh', argv: ['sh', '-c', cmd], env: ['PATH=/usr/bin:/bin'], ...(writable ? { writable } : {}) });
      const c = {};
      c.writeFile = await call(worker, 'writeFile', ['/tmp/reach-' + tag, new Uint8Array([120])]);
      c.spawn = await call(worker, 'spawn', [sh('echo x > /tmp/reach-spawn-' + tag)]);
      c.spawnGranted = await call(worker, 'spawn', [sh('echo x > /mnt/g/granted-' + tag, ['/mnt/g'])]);
      c.auditRead = await call(worker, 'auditRead', [0, 1]);
      c.auditNote = await call(worker, 'auditNote', [{ type: 'note', text: 'forged by ' + tag }]);
      c.mount = await call(worker, 'mount', ['/mnt/reach-' + tag, { type: 'blobs', files: [] }, true]);
      c.unmount = await call(worker, 'unmount', ['/mnt/none-' + tag]);
      c.startCommand = await call(worker, 'startCommand', [1, {}, ['/mnt/g']]);
      c.snapshot = await call(worker, 'snapshot', []);
      c.hostCommandList = await call(worker, 'hostCommandList', []);
      c.fetchReply = await call(worker, 'fetchReply', [987654, { error: 'forged' }]);
      c.openWrite = await call(worker, 'open', ['/tmp/reach-open-' + tag, 65, 420]);
      c.webAnswer = await call(worker, 'display', ['webAnswer', 987654, null]);
      c.watch = await call(worker, 'display', ['watch', false]);
      c.input = await call(worker, 'display', ['input', [], { source: 'agent' }]);
      c.readClipboard = await call(worker, 'display', ['readClipboard']);
      c.writeClipboard = await call(worker, 'display', ['writeClipboard', { text: 'forged' }]);
      c.openRead = await call(worker, 'open', ['/etc/passwd', 0]);
      const h = Number(c.openRead.slice(3));
      c.read = await call(worker, 'read', [h, 4]);
      c.close = await call(worker, 'close', [h]);
      c.apps = await call(worker, 'display', ['apps', {}]);
      // The desktop's own calls for its file views (answered only where a desktop is attached: the first box).
      c.files = await call(worker, 'display', ['files', 'stat', '/etc/passwd']);
      c.places = await call(worker, 'display', ['places']);
      // Every stream of the box's, the embedder's response among them: the frame's channel closes only its own.
      for (let i = 1; i <= 64; i++) await call(worker, 'streamClose', [i]);
      k.calls = c;
    }
    r.kernels.push(k);
  }
  top.postMessage({ reach: id, done: true, r }, '*');
})().catch((e) => top.postMessage({ reach: new URLSearchParams(location.search).get('id'), done: true, r: { error: String(e) } }, '*'));
</script>`;

/** In the page: two boxes in frames, the probe in each one's web window and in a preview; what came of it. */
async function probe([frameUrl, html, port]) {
  const { boot } = await import('/dist/h5box.js');
  const said = [];
  addEventListener('message', (e) => e.data?.reach && said.push(e.data));
  const until = async (id, ms = 60000) => {
    for (const end = performance.now() + ms; performance.now() < end; await new Promise((r) => setTimeout(r, 50))) {
      const m = said.find((x) => x.reach === id && x.done);
      if (m) return m.r;
    }
    return { error: `${id}: no answer in ${ms} ms` };
  };
  const mk = async (n, more = {}) => {
    const c = document.createElement('div');
    c.style.cssText = `position: fixed; left: ${n * 500}px; top: 0; width: 480px; height: 400px`;
    document.body.append(c);
    const box = await boot({ frame: { url: frameUrl, parent: c }, rootfs: new URL('/demo/rootfs.h5img', frameUrl).href, ...more });
    await box.display.enable();
    await box.display.attach(c, n === 0 ? { desktop: { lang: 'en' } } : {});
    await box.enablePortals({});
    await box.writeFile('/srv/www/probe.html', html);
    box.run('/bin/toolbox', ['httpd', '-p', String(port), '/srv/www']);
    for (let i = 0; i < 200 && !(await box.fetch(port, { path: '/probe.html' }).then((r) => r.status === 200, () => false)); i++) await new Promise((r) => setTimeout(r, 50));
    return box;
  };
  const out = {};
  const b1 = await mk(0, { audit: true });
  const b2 = await mk(1);
  // A file window of the first box's desktop, there while the probes look.
  await b1.display.openFiles('/root');
  for (let i = 0; i < 200 && !(out.fileWindow = (await b1.display.windows()).some((w) => w.kind === 'files' && w.title === 'Home')); i++) await new Promise((r) => setTimeout(r, 50));
  const top = await navigator.storage.getDirectory();
  await top.removeEntry('reach-grant', { recursive: true }).catch(() => {});
  const grant = await top.getDirectoryHandle('reach-grant', { create: true });
  await b1.exec('mkdir -p /mnt/g');
  out.mount = (await b1.mount('/mnt/g', { type: 'directory', handle: grant }, { writable: 'granted' })).writable;
  // A response of the embedder's that goes on (an event every 500 ms): its stream is the kernel's, as the frame's are.
  const events = (await b1.fetch(port, { path: '/_events?n=600&ms=500', stream: true })).body.getReader();
  await events.read();
  const others = encodeURIComponent(`${b1.portalUrl(port)} ${b2.portalUrl(port)}`);
  // An entry, once the box's registry has it (where a desktop watches the entries, it reads them again a moment after they change).
  const link = async (box, id, url) => {
    await box.writeFile(`/usr/share/applications/${id}.desktop`, `[Desktop Entry]\nType=Link\nName=${id}\nURL=${url}\n`);
    for (let i = 0; i < 200 && !(await box.display.apps()).some((a) => a.id === `${id}.desktop`); i++) await new Promise((r) => setTimeout(r, 50));
  };
  await link(b2, 'w2', `http://localhost:${port}/probe.html?id=webwin2&others=${others}`);
  await b2.display.launch('w2.desktop');
  out.webwin2 = await until('webwin2');
  await link(b1, 'w1', `http://localhost:${port}/probe.html?id=webwin1&calls=1&others=${others}`);
  await b1.display.launch('w1.desktop');
  out.webwin1 = await until('webwin1');
  const f = document.createElement('iframe');
  f.style.cssText = 'position: fixed; left: 0; top: 420px; width: 400px; height: 200px';
  f.src = `${b1.portalUrl(port)}probe.html?id=preview&calls=1&others=${others}`;
  document.body.append(f);
  out.preview = await until('preview');
  const names = [];
  for await (const [k] of grant.entries()) names.push(k);
  out.grantDir = names.sort();
  const ls = async (box, dir) => (await box.exec(`ls -A ${dir}`)).stdout.split('\n').filter((x) => x.startsWith('reach'));
  out.tmp = [...(await ls(b1, '/tmp')), ...(await ls(b2, '/tmp'))];
  out.mnt = [...(await ls(b1, '/mnt')), ...(await ls(b2, '/mnt'))];
  // The embedder's response: still going.
  out.conn = await (async () => {
    for (const end = performance.now() + 3000; performance.now() < end; ) {
      const r = await Promise.race([events.read(), new Promise((res) => setTimeout(() => res({ silent: true }), 1000))]);
      if (r.silent) return 'silent';
      if (r.done) return 'ended';
    }
    return 'going';
  })().catch((e) => `err:${e}`);
  await events.cancel().catch(() => {});
  await b1.shutdown();
  await b2.shutdown();
  return out;
}

export default async function ({ page, step, root, browserName }) {
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-profile-'));
  const context = await page.context().browser().browserType().launchPersistentContext(profile, { viewport: { width: 1000, height: 700 } });
  const p = context.pages()[0] ?? (await context.newPage());
  p.on('pageerror', (e) => console.log(`    page error: ${e}`));
  try {
    await p.goto(pages.pageAt());
    await step("frame: the box's pages reach the frame's kernel no further than its own calls", async () => {
      const out = await p.evaluate(probe, [frameUrl, PROBE, PORT]);
      const reach = (r) => ({ parentDoc: r.parentDoc, frames: r.windows?.filter((w) => !w.self).map((w) => w.where), fileWindows: r.windows?.filter((w) => !w.self).map((w) => w.fwin), kernels: r.kernels?.map((k) => ({ ...k, calls: undefined })) });
      for (const id of ['webwin1', 'webwin2', 'preview']) console.log(`    ${id}: ${JSON.stringify(reach(out[id]))}`);
      const calls = out.webwin1.kernels?.[0]?.calls;
      if (calls) console.log(`    calls: ${JSON.stringify(calls)}`);
      console.log(`    grantDir ${JSON.stringify(out.grantDir)} tmp ${JSON.stringify(out.tmp)} mnt ${JSON.stringify(out.mnt)} conn ${out.conn}`);
      assert.equal(out.mount, 'granted');
      assert.equal(out.fileWindow, true, "the first box's file window is open (titled by its page: its content is there)");
      for (const id of ['webwin1', 'webwin2', 'preview']) {
        const r = out[id];
        assert.ok(!r.error, `${id}: ${r.error}`);
        const frames = r.windows.filter((w) => !w.self && !w.where.endsWith('probe.html'));
        assert.equal(frames.length, 2, `${id}: the two boxes' frames: ${JSON.stringify(r.windows)}`);
        if (browserName === 'chromium') {
          // Document-Isolation-Policy: the frame's document is in another agent cluster.
          assert.ok(frames.every((w) => w.where === 'err:SecurityError'), `${id}: ${JSON.stringify(frames)}`);
          // The file window is in that document, and the desktop's file calls go from it: no page of the box's sees the
          // one or makes the others (no way to the kernel at all: kernels is empty).
          assert.ok(frames.every((w) => w.fwin === 'err:SecurityError'), `${id}: the file windows: ${JSON.stringify(frames)}`);
          if (id !== 'preview') assert.equal(r.parentDoc, 'err:SecurityError', id);
          assert.deepEqual(r.kernels, [], id);
          continue;
        }
        assert.equal(r.kernels.length, 2, `${id}: ${JSON.stringify(r.kernels)}`);
        for (const k of r.kernels) {
          assert.ok(k.worker, `${id} ${k.p}: the frame's way to its kernel`);
          if (id === 'webwin2') continue;
          for (const name of REFUSED) assert.match(k.calls[name], new RegExp(`^err:${EACCES}:EACCES`), `${id} ${k.p} ${name}: ${k.calls[name]}`);
          for (const name of ALLOWED) assert.match(k.calls[name], /^ok:/, `${id} ${k.p} ${name}: ${k.calls[name]}`);
        }
      }
      assert.deepEqual(out.grantDir, [], 'nothing written to the mount that needs grants');
      assert.deepEqual(out.tmp, [], "nothing written to the boxes' files");
      assert.deepEqual(out.mnt, [], 'nothing mounted');
      assert.equal(out.conn, 'going', "the embedder's response is not ended by the frame's channel");
    });
  } finally {
    await context.close().catch(() => {});
    await pages.close();
    fs.rmSync(profile, { recursive: true, force: true });
  }
}
