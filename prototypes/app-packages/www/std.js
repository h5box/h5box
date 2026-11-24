// The standard script of the prototype (what h5box would put first in each package page): it talks to the screen's
// document by postMessage only (the page may be on an opaque origin), and
//   - says it ran (hello), and what the page reaches and what of its own loads (probes), once the host gave its config;
//   - tells the host of the user's own input in the page (trusted pointerdown, keydown, wheel: for the arbiter), and of
//     the title as it changes;
//   - on the host's word: draws the page into a picture (SnapDOM, which it asks the host for: std.load()), tries the
//     ways synthetic input can drive the page (an agent's), takes the keyboard itself (a page stealing focus), says
//     the keys it got.
// Not h5box's code: a prototype's, to measure with.
(() => {
  const t0 = performance.now();
  const post = (m) => parent.postMessage({ pkg: true, ...m }, '*');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const name = (e) => `err:${e?.name ?? e}`;
  const tryv = (f) => {
    try {
      return `ok:${f()}`;
    } catch (e) {
      return name(e);
    }
  };
  const tryp = async (f) => {
    try {
      return `ok:${await f()}`;
    } catch (e) {
      return name(e);
    }
  };
  let config = null;
  const configured = new Promise((resolve) => (config = resolve));
  const keys = [];
  /** Bytes of a file the host gives (the package's or h5box's), asked by name. */
  const asked = new Map();
  let nextAsk = 1;
  const ask = (file) =>
    new Promise((resolve) => {
      const id = nextAsk++;
      asked.set(id, resolve);
      post({ ask: id, file });
    });
  /** A script the host gives, run from a blob: URL of this document's own (allowed where the policy has blob:). */
  const load = async (file) => {
    const f = await ask(file);
    if (!f) throw new Error(`no ${file}`);
    const url = URL.createObjectURL(new Blob([f.bytes], { type: 'text/javascript' }));
    await new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = url;
      s.onload = resolve;
      s.onerror = () => reject(new Error(`${file} did not load from ${url.slice(0, 12)}…`));
      document.head.append(s);
    });
  };

  addEventListener('message', (e) => {
    if (e.source !== parent) return;
    const m = e.data ?? {};
    if (m.config) config(m.config);
    if (m.answer !== undefined && asked.has(m.answer)) {
      asked.get(m.answer)(m.file);
      asked.delete(m.answer);
    }
    if (m.std) void run(m.std, m.arg).then((value) => post({ done: m.id, value }), (err) => post({ done: m.id, value: { error: name(err), message: String(err?.message ?? err) } }));
  });

  // The user's own input in the page (the arbiter hears of it); the agent's synthetic events are not trusted.
  let lastUser = 0;
  for (const type of ['pointerdown', 'keydown', 'wheel']) {
    addEventListener(
      type,
      (e) => {
        if (type === 'keydown') keys.push({ key: e.key, trusted: e.isTrusted });
        if (!e.isTrusted || performance.now() - lastUser < 50) return;
        lastUser = performance.now();
        post({ user: type });
      },
      { capture: true, passive: true },
    );
  }
  new MutationObserver(() => post({ title: document.title })).observe(document.querySelector('title') ?? document.head, { childList: true, subtree: true, characterData: true });

  post({ hello: true, origin: String(self.origin), at: t0 });

  async function probes() {
    const c = await configured;
    const r = { origin: String(self.origin), crossOriginIsolated: self.crossOriginIsolated, location: String(location.href).slice(0, 40) };
    r.parent = tryv(() => typeof parent.document.title);
    r.top = tryv(() => typeof top.location.href);
    r.idb = await new Promise((resolve) => {
      try {
        const q = indexedDB.open('probe');
        q.onsuccess = () => resolve('ok');
        q.onerror = () => resolve(name(q.error));
      } catch (e) {
        resolve(name(e));
      }
    });
    r.caches = await tryp(async () => typeof (await caches.open('probe')));
    r.localStorage = tryv(() => (localStorage.setItem('probe', '1'), localStorage.getItem('probe')));
    r.cookie = tryv(() => ((document.cookie = 'probe=1'), document.cookie.includes('probe=1')));
    // (An opaque origin's navigator.serviceWorker throws, in Chromium.)
    r.serviceWorker = await tryp(async () => (typeof navigator.serviceWorker === 'undefined' ? 'none' : (await navigator.serviceWorker.getRegistration()) ? 'registration' : 'no registration'));
    r.controlled = tryv(() => !!navigator.serviceWorker?.controller);
    // Out of the box: the embedding page's origin and the frame's, by fetch (CORS allows it there).
    for (const [k, origin] of Object.entries(c.origins)) r[`fetch ${k}`] = await tryp(async () => (await fetch(`${origin}/requests`)).status);
    await wait(150);
    const p = window.__pkg ?? {};
    r.css = getComputedStyle(document.body).color === 'rgb(1, 2, 3)';
    r.img = (document.getElementById('img')?.naturalWidth ?? 0) > 0;
    Object.assign(r, { app: !!p.app, mod: !!p.mod, dyn: p.dyn ?? null, fetch: p.fetch ?? null, worker: p.worker ?? null });
    r.blobScript = await tryp(async () => {
      await load('.probe.js');
      return window.__probeLoaded === true;
    });
    return r;
  }
  void (document.readyState === 'complete' ? Promise.resolve() : new Promise((r) => addEventListener('load', r, { once: true })))
    .then(() => post({ loaded: performance.now() }))
    .then(probes)
    .then((p) => post({ probes: p }), (err) => post({ probes: { error: name(err) } }));

  /** The page as a picture (SnapDOM): its size, how long it took, and whether the image and the text are in it. */
  async function capture() {
    const t = performance.now();
    if (!window.snapdom) await load('.h5box/snapdom.js');
    const loaded = performance.now() - t;
    const t1 = performance.now();
    const result = await window.snapdom(document.documentElement, { cache: 'disabled', dpr: 1, scale: 1 });
    const canvas = await result.toCanvas();
    const g = canvas.getContext('2d');
    // How much of the image's box and of the heading's is drawn (not white): the image (magenta) and the text.
    const inked = (id) =>
      tryv(() => {
        const b = document.getElementById(id).getBoundingClientRect();
        const d = g.getImageData(Math.round(b.left + scrollX), Math.round(b.top + scrollY), Math.max(1, Math.round(b.width)), Math.max(1, Math.round(b.height))).data;
        let n = 0;
        for (let i = 0; i < d.length; i += 4) if (d[i] < 200 || d[i + 1] < 200 || d[i + 2] < 200) n++;
        return Math.round((100 * n) / (d.length / 4));
      });
    const png = await tryp(async () => (await new Promise((r) => canvas.toBlob(r, 'image/png'))).size);
    return { loadMs: Math.round(loaded), drawMs: Math.round(performance.now() - t1), width: canvas.width, height: canvas.height, imageInked: inked('img'), headingInked: inked('h'), png, warnings: (result.warnings ?? []).map((w) => w.code ?? String(w)).slice(0, 5) };
  }

  /** What synthetic events (an agent's, as the standard script would make them) do to the page's controls. */
  async function input() {
    const $ = (id) => document.getElementById(id);
    const out = {};
    const fire = (el, type, init = {}) => el.dispatchEvent(new (type.startsWith('key') ? KeyboardEvent : type.startsWith('pointer') ? PointerEvent : type === 'wheel' ? WheelEvent : MouseEvent)(type, { bubbles: true, cancelable: true, composed: true, ...init }));
    // A button: a synthetic click runs its handler, untrusted.
    let clicked = null;
    $('btn').addEventListener('click', (e) => (clicked = e.isTrusted), { once: true });
    fire($('btn'), 'pointerdown');
    fire($('btn'), 'mousedown');
    fire($('btn'), 'pointerup');
    fire($('btn'), 'mouseup');
    fire($('btn'), 'click');
    out.button = clicked === null ? 'no click' : `clicked, isTrusted ${clicked}`;
    // An input: keys alone type nothing; execCommand('insertText') types (and fires input); setting the value does not fire input.
    const inp = $('inp');
    inp.focus();
    let inputs = [];
    inp.addEventListener('input', (e) => inputs.push(e.isTrusted));
    for (const type of ['keydown', 'keypress', 'keyup']) fire(inp, type, { key: 'a', code: 'KeyA' });
    out.keysAlone = JSON.stringify(inp.value);
    const exec = tryv(() => document.execCommand('insertText', false, 'hi'));
    out.insertText = `${exec}, value ${JSON.stringify(inp.value)}, input events ${JSON.stringify(inputs)}`;
    inputs = [];
    inp.value = 'set';
    out.setValue = `value ${JSON.stringify(inp.value)}, input events ${inputs.length}`;
    // Selection: the API selects; a synthetic ctrl+a does not.
    inp.setSelectionRange(0, 1);
    out.selection = `${inp.selectionStart}-${inp.selectionEnd}`;
    fire(inp, 'keydown', { key: 'a', code: 'KeyA', ctrlKey: true });
    out.ctrlA = `${inp.selectionStart}-${inp.selectionEnd} after a synthetic ctrl+a`;
    // contenteditable: insertText at the caret.
    const ce = $('ce');
    ce.focus();
    getSelection().selectAllChildren(ce);
    getSelection().collapseToEnd();
    out.contenteditable = `${tryv(() => document.execCommand('insertText', false, '!'))}, text ${JSON.stringify(ce.textContent)}`;
    // Scrolling: a synthetic wheel scrolls nothing; scrollBy does.
    const sc = $('scroller');
    fire(sc, 'wheel', { deltaY: 100 });
    await wait(50);
    out.wheel = `scrollTop ${sc.scrollTop} after a synthetic wheel`;
    sc.scrollBy(0, 100);
    out.scrollBy = `scrollTop ${sc.scrollTop} after scrollBy`;
    // A drag: synthetic pointer and mouse events start no HTML drag (no dragstart).
    let dragged = false;
    $('drag').addEventListener('dragstart', () => (dragged = true), { once: true });
    const r = $('drag').getBoundingClientRect();
    fire($('drag'), 'pointerdown', { clientX: r.left + 5, clientY: r.top + 5, buttons: 1 });
    fire($('drag'), 'mousedown', { clientX: r.left + 5, clientY: r.top + 5, buttons: 1 });
    for (let i = 1; i <= 5; i++) {
      fire($('drag'), 'pointermove', { clientX: r.left + 5 + 20 * i, clientY: r.top + 5, buttons: 1 });
      fire($('drag'), 'mousemove', { clientX: r.left + 5 + 20 * i, clientY: r.top + 5, buttons: 1 });
    }
    fire($('drag'), 'mouseup', { clientX: r.left + 105, clientY: r.top + 5 });
    out.drag = dragged ? 'dragstart' : 'no dragstart';
    // An input method: a synthetic composition puts no text in.
    inp.value = '';
    inp.focus();
    inp.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    inp.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中' }));
    out.composition = `value ${JSON.stringify(inp.value)} after compositionstart/end`;
    out.compositionInsertText = `${tryv(() => document.execCommand('insertText', false, '中'))}, value ${JSON.stringify(inp.value)}`;
    // <select>: a synthetic mousedown opens nothing (no way to tell from the page); a value set, with change, is.
    const sel = $('sel');
    let changed = 0;
    sel.addEventListener('change', () => changed++);
    fire(sel, 'mousedown');
    sel.value = 'two';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    out.select = `value ${sel.value}, change ${changed}`;
    // What wants the user's activation: none comes of synthetic events.
    out.activation = `isActive ${navigator.userActivation?.isActive ?? 'no API'}`;
    out.clipboard = await tryp(() => navigator.clipboard.writeText('x'));
    out.fullscreen = await tryp(() => document.documentElement.requestFullscreen());
    out.open = tryv(() => String(window.open('about:blank') !== null));
    // A link, last (in a srcdoc document it resolves against the embedding page's address, and a click leaves the
    // page): a synthetic click follows it (its activation behaviour), here to #target.
    const before = String(location.href).slice(0, 40);
    if (location.protocol === 'about:') out.link = `not clicked: in ${before} it is ${$('link').href.slice(0, 60)} (the embedding document's address)`;
    else {
      fire($('link'), 'click');
      await wait(20);
      out.link = location.hash === '#target' ? 'followed' : `not followed (${location.hash || 'no hash'}), href ${$('link').href.slice(0, 50)}, was at ${before}`;
    }
    return out;
  }

  async function run(op, arg) {
    if (op === 'capture') return capture();
    if (op === 'input') return input();
    if (op === 'grab') {
      // Takes the keyboard (no user activation): does the page get the keys typed next?
      document.getElementById('inp').focus();
      return { active: document.activeElement?.id ?? null, hasFocus: document.hasFocus() };
    }
    if (op === 'keys') return keys.splice(0);
    if (op === 'rects') return Object.fromEntries(['btn', 'inp', 'scroller'].map((id) => [id, document.getElementById(id).getBoundingClientRect().toJSON()]));
    return { error: `no op ${op}`, arg };
  }
})();
