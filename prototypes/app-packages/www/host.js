// The screen's side of the prototype (in the embedding page, mode=page, or in the box's frame, mode=frame): it holds a
// package's files in memory (as h5box would read them from the box: www/pkg/, plus std.js and SnapDOM), registers the
// service worker that can give them (proto.sw.js) and answers it, and opens the package's entry page in a window of
// one of these kinds (VARIANTS):
//   a          the worker's route, the page on the screen's origin (as web windows are now);
//   b          the same, the page sent with `Content-Security-Policy: sandbox allow-scripts` (an opaque origin);
//   b0         b without COEP and CORP on the responses;
//   b-inline   b, the entry page the host made of the files inlined (one document, as an installer could make);
//   b-locked   b-inline with a policy of the host's besides the sandbox (proto.sw.js LOCKED);
//   c-inline   the host makes the document (srcdoc) of the files, each inlined, in an iframe sandbox="allow-scripts";
//   c-blob     the same, the files as blob: URLs the host made;
//   c-blobdoc  the document itself a blob: URL the host made, its files too, in the same sandbox;
//   c-blobdoc-inline  that document with its files inlined.
// It reports to the embedding page by messages (embed.html: window.said, window.call()).

const mode = new URL(import.meta.url).searchParams.get('mode') ?? 'page';
const up = (m) => (mode === 'frame' ? parent.postMessage({ host: true, ...m }, '*') : window.postMessage({ host: true, ...m }, '*'));
const port = location.port;
const origins = { embedder: `http://127.0.0.1:${port}`, frame: `http://localhost:${port}` };

const sheet = new CSSStyleSheet();
sheet.replaceSync(`
html, body { margin: 0; height: 100%; }
#screen { position: fixed; left: 0; top: 320px; width: 400px; height: 80px; background: #234; color: #fff; outline: none; }
#win { position: fixed; left: 0; top: 0; width: 400px; height: 300px; overflow: hidden; background: #fff; }
#win iframe { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; display: block; }
#win .cover { position: absolute; inset: 0; }
#win .cover.painted { background: rgba(0, 0, 0, 0.01); }
`);
document.adoptedStyleSheets = [sheet];

// The screen: a focusable element of the host's (its keys, presses and captured moves are counted).
const screen = document.createElement('div');
screen.id = 'screen';
screen.tabIndex = 0;
screen.textContent = 'screen';
document.body.append(screen);
const log = { keys: [], moves: 0, capturedMoves: 0, coverPresses: 0, downs: [], user: [], titles: [], violations: [] };
// Where each press in this document landed (its target).
document.addEventListener('pointerdown', (e) => log.downs.push(e.target.id || e.target.className || e.target.tagName), true);
screen.addEventListener('keydown', (e) => log.keys.push(e.key));
// A drag that starts on the screen: its pointer captured; with `guard`, the package's iframe takes no pointer events
// until the button is up (so that no other process's frame is under the pointer meanwhile).
let guard = false;
screen.addEventListener('pointerdown', (e) => {
  screen.setPointerCapture(e.pointerId);
  log.capturedMoves = 0;
  if (guard && frame) frame.style.pointerEvents = 'none';
});
screen.addEventListener('lostpointercapture', () => frame && (frame.style.pointerEvents = ''));
screen.addEventListener('pointermove', (e) => {
  log.moves++;
  if (screen.hasPointerCapture(e.pointerId)) log.capturedMoves++;
});
document.addEventListener('securitypolicyviolation', (e) => log.violations.push(`${e.effectiveDirective} ${String(e.blockedURI).slice(0, 30)}`));

// The package, as read from the box.
const FILES = ['index.html', 'style.css', 'app.js', 'mod.js', 'dyn.js', 'worker.js', 'img.svg', 'data.json'];
const TYPES = { html: 'text/html; charset=utf-8', css: 'text/css', js: 'text/javascript', svg: 'image/svg+xml', json: 'application/json' };
const files = new Map();
const typeOf = (p) => TYPES[p.split('.').pop()] ?? 'application/octet-stream';
async function readPackage() {
  for (const f of FILES) files.set(f, { type: typeOf(f), bytes: new Uint8Array(await (await fetch(`/pkg/${f}`)).arrayBuffer()) });
  files.set('std.js', { type: TYPES.js, bytes: new Uint8Array(await (await fetch('/std.js')).arrayBuffer()) });
  files.set('.h5box/snapdom.js', { type: TYPES.js, bytes: new Uint8Array(await (await fetch('/snapdom.js')).arrayBuffer()) });
  files.set('.probe.js', { type: TYPES.js, bytes: new TextEncoder().encode('window.__probeLoaded = true;\n') });
}
const text = (f) => new TextDecoder().decode(files.get(f).bytes);

// The service worker asks for files (proto.sw.js ask()).
navigator.serviceWorker?.addEventListener('message', (e) => {
  if (e.data?.file === undefined) return;
  const inline = (e.data.variant === 'b-inline' || e.data.variant === 'b-locked') && e.data.file === 'index.html';
  e.ports[0].postMessage(inline ? { type: TYPES.html, bytes: new TextEncoder().encode(assemble('inline')) } : (files.get(e.data.file) ?? null));
});
async function worker() {
  if (!navigator.serviceWorker) return 'no navigator.serviceWorker';
  const reg = await navigator.serviceWorker.register('/proto.sw.js', { scope: '/' });
  const w = reg.installing ?? reg.waiting ?? reg.active;
  if (w.state !== 'activated') await new Promise((r) => w.addEventListener('statechange', () => w.state === 'activated' && r()));
  return 'activated';
}
const seen = async () => {
  const reg = await navigator.serviceWorker.getRegistration('/');
  if (!reg?.active) return [];
  const ch = new MessageChannel();
  const got = new Promise((r) => (ch.port1.onmessage = (e) => r(e.data)));
  reg.active.postMessage('seen', [ch.port2]);
  return got;
};
const passed = async () => (await fetch('/requests')).json();

/** The entry page as one document: its files inlined, or as blob: URLs of the host's. */
const blobs = [];
function assemble(how) {
  const url = (f) => {
    if (how === 'inline') return `data:${files.get(f).type};base64,${btoa(String.fromCharCode(...files.get(f).bytes))}`;
    const u = URL.createObjectURL(new Blob([files.get(f).bytes], { type: files.get(f).type }));
    blobs.push(u);
    return u;
  };
  let html = text('index.html');
  html = html.replace(/<script( type="module")? src="([^"]+)"><\/script>/g, (_, m, f) => (how === 'inline' ? `<script${m ?? ''}>\n${text(f)}\n</script>` : `<script${m ?? ''} src="${url(f)}"></script>`));
  html = html.replace(/<link rel="stylesheet" href="([^"]+)">/g, (_, f) => (how === 'inline' ? `<style>\n${text(f)}\n</style>` : `<link rel="stylesheet" href="${url(f)}">`));
  html = html.replace(/<img id="img" src="([^"]+)"/g, (_, f) => `<img id="img" src="${url(f)}"`);
  return html;
}

const win = document.createElement('div');
win.id = 'win';
win.addEventListener('pointerdown', (e) => e.target === win && log.coverPresses++);
document.body.append(win);
let frame = null;
let cover = null;
let current = null;
const VARIANTS = ['a', 'b', 'b0', 'b-inline', 'b-locked', 'c-inline', 'c-blob', 'c-blobdoc', 'c-blobdoc-inline'];

/** Opens the entry page as `variant`: what it said (when, what it reached and loaded), what the worker and the server saw. */
async function open(variant) {
  for (const u of blobs.splice(0)) URL.revokeObjectURL(u);
  win.replaceChildren();
  cover = null;
  log.violations = [];
  log.titles = [];
  await seen();
  await passed();
  frame = document.createElement('iframe');
  const r = (current = { variant, said: [], t: {} });
  if (variant.startsWith('c-')) frame.sandbox = 'allow-scripts';
  const t0 = performance.now();
  if (variant === 'c-inline') frame.srcdoc = assemble('inline');
  else if (variant === 'c-blob') frame.srcdoc = assemble('blob');
  else if (variant === 'c-blobdoc') {
    const u = URL.createObjectURL(new Blob([assemble('blob')], { type: 'text/html' }));
    blobs.push(u);
    frame.src = u;
  } else if (variant === 'c-blobdoc-inline') {
    const u = URL.createObjectURL(new Blob([assemble('inline')], { type: 'text/html' }));
    blobs.push(u);
    frame.src = u;
  } else frame.src = `/__app__/${variant}/index.html`;
  const done = new Promise((resolve) => (r.finish = resolve));
  frame.addEventListener('load', () => (r.t.load ??= Math.round(performance.now() - t0)));
  win.append(frame);
  r.t0 = t0;
  const timer = setTimeout(() => r.finish(), 8000);
  await done;
  clearTimeout(timer);
  await new Promise((res) => setTimeout(res, 100));
  const sw = (await seen()).filter((x) => x.path.startsWith(`/__app__/${variant}/`) || x.client === r.client);
  return { variant, mode, t: r.t, probes: r.probes ?? null, said: r.said, sw, passed: await passed(), violations: log.violations.slice(), titles: log.titles.slice(), scriptBytes: { std: files.get('std.js').bytes.length, snapdom: files.get('.h5box/snapdom.js').bytes.length } };
}

addEventListener('message', (e) => {
  const m = e.data ?? {};
  // The package's page (its source is the iframe's window; the origin may be "null").
  if (m.pkg && frame && e.source === frame.contentWindow && current) {
    const r = current;
    const at = Math.round(performance.now() - r.t0);
    if (m.hello) {
      r.t.hello = at;
      frame.contentWindow.postMessage({ config: { origins } }, '*');
    }
    if (m.loaded) r.t.loaded = at;
    if (m.probes) {
      r.t.probes = at;
      r.probes = m.probes;
      r.finish();
    }
    if (m.ask !== undefined) frame.contentWindow.postMessage({ answer: m.ask, file: files.get(m.file) ?? null }, '*');
    if (m.user) log.user.push(m.user);
    if (m.title) log.titles.push(m.title);
    if (m.done !== undefined) r.replies?.get(m.done)?.(m.value);
    if (!m.ask && !m.done && !m.user) r.said.push(Object.keys(m).filter((k) => k !== 'pkg').join(','));
    return;
  }
  if (m.cmd === undefined) return;
  void command(m.cmd, m.arg).then(
    (value) => up({ reply: m.id, value }),
    (err) => up({ reply: m.id, value: { error: String(err?.message ?? err) } }),
  );
});

let nextStd = 1;
async function command(cmd, arg) {
  if (cmd === 'variants') return VARIANTS;
  if (cmd === 'open') return open(arg);
  if (cmd === 'std') {
    // An op of the page's standard script; its answer (or none within 4 s).
    const id = nextStd++;
    current.replies ??= new Map();
    const got = new Promise((resolve) => {
      current.replies.set(id, resolve);
      setTimeout(() => resolve({ error: 'no answer within 4 s' }), 4000);
    });
    frame.contentWindow.postMessage({ std: arg, id }, '*');
    return got;
  }
  if (cmd === 'guard') return (guard = !!arg);
  if (cmd === 'cover') {
    // A cover over the iframe (arg 'clear': no paint of its own; 'painted': all but transparent), or none of it and the
    // iframe without pointer events ('none'), or neither (false).
    if (frame) frame.style.pointerEvents = arg === 'none' ? 'none' : '';
    if (arg && arg !== 'none' && !cover) {
      cover = document.createElement('div');
      cover.className = arg === 'painted' ? 'cover painted' : 'cover';
      cover.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        log.coverPresses++;
      });
      win.append(cover);
      // (Hit-testing follows a frame later: two frames.)
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    } else if ((!arg || arg === 'none') && cover) {
      cover.remove();
      cover = null;
    }
    return { cover: cover?.className ?? null, frame: frame?.style.pointerEvents ?? null };
  }
  if (cmd === 'focus') {
    // The keyboard into the package's iframe (as webwin.ts gives it), or back to the screen.
    if (arg === 'frame') frame.focus();
    else {
      if (document.activeElement === frame) frame.blur();
      screen.focus();
    }
    return { active: document.activeElement?.id || document.activeElement?.tagName, hasFocus: document.hasFocus() };
  }
  if (cmd === 'log') {
    const out = structuredClone({ ...log, violations: undefined });
    Object.assign(log, { keys: [], moves: 0, capturedMoves: 0, coverPresses: 0, downs: [], user: [], titles: [] });
    return { ...out, active: document.activeElement?.id || document.activeElement?.tagName || null };
  }
  if (cmd === 'inflate') return inflate(arg ?? 1 << 20);
  return { error: `no command ${cmd}` };
}

/** A zip's entries are deflate-raw: whether the browser inflates it (DecompressionStream), how long `n` bytes take. */
async function inflate(n) {
  if (typeof DecompressionStream === 'undefined') return { available: false };
  const words = ['window', 'package', 'manifest', 'script', 'style', 'icon', 'entry', 'h5box'];
  const plain = new TextEncoder().encode(Array.from({ length: n / 8 }, (_, i) => words[(i * 7) % 8]).join(' ').slice(0, n));
  const pipe = async (stream, bytes) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
  let packed;
  try {
    packed = await pipe(new CompressionStream('deflate-raw'), plain);
  } catch (e) {
    return { available: false, error: e.name };
  }
  const times = [];
  let out;
  for (let i = 0; i < 5; i++) {
    const t = performance.now();
    out = await pipe(new DecompressionStream('deflate-raw'), packed);
    times.push(Math.round((performance.now() - t) * 10) / 10);
  }
  return { available: true, plain: plain.length, packed: packed.length, same: out.length === plain.length && out.every((b, i) => b === plain[i]), ms: times };
}

await readPackage();
const sw = await worker().catch((e) => `err:${e.name}: ${e.message}`);
up({ ready: true, mode, sw, isolated: self.crossOriginIsolated, origin: location.origin });
