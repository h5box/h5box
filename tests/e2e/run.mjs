#!/usr/bin/env node
// End-to-end test in a real browser: serves the demo, opens it in Chromium,
// Firefox or WebKit (Playwright), drives the terminal like a user would, and
// exercises the public API from page context.
//
// Usage: node tests/e2e/run.mjs            (after `npm run build`)
//        BROWSER=firefox node tests/e2e/run.mjs     (chromium, firefox or webkit; default chromium)
//        STEPS=portal node tests/e2e/run.mjs        (only some steps, see `only` below)
//        STEP_FILES=45-relay.mjs,run.mjs node tests/e2e/run.mjs   (only some step files, see `picked` below)
//        STEP_TIMEOUT=600 node tests/e2e/run.mjs    (seconds a step, or a step file between its steps, may take; default 300)
//        RESULTS=/path/to.json node tests/e2e/run.mjs  (also writes each step's outcome and time there)
//        SCREENSHOT=/path/to.png node tests/e2e/run.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../../scripts/serve.mjs';
import { HEAD_PROBE } from '../../src/shared/image-head.ts';
import { GIT_LAYOUT } from '../integration/git-cases.ts';

// Playwright is not a dependency of this package: use whichever installation
// is available (a local devDependency or a global one on NODE_PATH).
const playwright = createRequire(import.meta.url)('playwright');
// Users' browsers run in a UTF-8 locale; containers often have none, and Chromium on Linux then takes no name
// beyond ASCII in OPFS or a directory handle (docs/local-dir.md). Every browser launched below inherits it.
process.env.LANG = 'C.UTF-8';
const browserName = process.env.BROWSER || 'chromium';
if (!['chromium', 'firefox', 'webkit'].includes(browserName)) throw new Error(`BROWSER=${browserName}: chromium, firefox or webkit`);
// STEPS=<regular expression, case-insensitive>: the steps of this file whose
// names match, and the step files (tests/e2e/steps) whose file names match,
// all of their steps. STEP_FILES=<names, comma-separated>: those step files,
// all of their steps, and with run.mjs among them the steps of this file (how
// npm run regress picks and shards). Either way the steps marked `always` run:
// booting, and the checks at the end that hold whatever else ran.
const only = process.env.STEPS ? new RegExp(process.env.STEPS, 'i') : null;
const stepTimeout = Number(process.env.STEP_TIMEOUT || 300) * 1000;
const started = performance.now();

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const stepsDir = path.join(root, 'tests/e2e/steps');
const picked = process.env.STEP_FILES ? new Set(process.env.STEP_FILES.split(',').filter(Boolean)) : null;
for (const name of picked ?? []) {
  if (name !== 'run.mjs' && !fs.existsSync(path.join(stepsDir, name))) throw new Error(`STEP_FILES: no step file ${name} in tests/e2e/steps`);
}
/** Whether the steps written in this file run. */
const ownSteps = picked === null || picked.has('run.mjs');
const server = createServer(path.join(root, 'demo'));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
// The developer view: the page the steps run on (the site's front page is the desktop, 99-desktop-page.mjs).
const url = `http://127.0.0.1:${server.address().port}/dev.html`;
// WORKER_REUSE=<JSON> opens the demo with ?reuse=: its box and those the steps boot with window.boot get
// that BootOptions.workerReuse (false, or e.g. {"shareHeld":false,"pinned":2}; docs/process-start.md).
// Steps that open the page with parameters of their own (a gateway, a frame) keep the default.
const query = process.env.WORKER_REUSE ? `?reuse=${encodeURIComponent(process.env.WORKER_REUSE)}` : '';
const home = url + query;
// Every request the server sees, to check how often the page downloads a file.
const requested = [];
server.on('request', (req) => requested.push(req.url));
const downloads = (name) => requested.filter((u) => u.endsWith(name)).length;
// --- root filesystem image: what the server sent of it ---
const imageSize = fs.statSync(path.join(root, 'demo/rootfs.h5img')).size;
const imageLog = [];
server.on('request', (req, res) => {
  if (!req.url.split('?')[0].endsWith('/rootfs.h5img')) return;
  res.on('finish', () => {
    const bytes = Number(res.getHeader('content-length') ?? 0);
    imageLog.push({ range: req.headers.range ?? null, status: res.statusCode, bytes });
  });
});
// --- end root filesystem image ---

const browser = await playwright[browserName].launch();
console.log(`${browserName} ${browser.version()}`);
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const consoleErrors = [];
/** The step each of consoleErrors came during or after: what to look at when one is unexpected. */
const consoleSteps = [];
let lastStep = 'before the first step';
const consoleError = (text) => {
  consoleErrors.push(text);
  consoleSteps.push(lastStep);
};
page.on('console', (msg) => {
  // A resource that failed to load: the message has no address, its location does.
  const where = /^Failed to load resource/.test(msg.text()) && msg.location().url;
  if (msg.type() === 'error') consoleError(where ? `${msg.text()} [${where}]` : msg.text());
  if (process.env.VERBOSE) console.log(`[browser ${msg.type()}] ${msg.text()}`);
});
page.on('pageerror', (err) => consoleError(String(err)));
// Every load of the page (the first visit and each reload) boots a box. (Firefox
// also reports the load of the new page's initial about:blank.)
let pageLoads = 0;
page.on('load', () => page.url().startsWith(url) && pageLoads++);

const results = [];
/** Each step's outcome and the time of each step file, for RESULTS. */
const outcomes = [];
const fileTimes = [];
let failed = false;
/** Notes how a step went, as it ends. */
const report = (line, outcome) => {
  results.push(line);
  outcomes.push(outcome);
  console.log(line);
};
/** The step file running, or run.mjs. */
let currentFile = 'run.mjs';
/** Set while a step file that STEPS or STEP_FILES picked runs: all of its steps run. */
let wholeFile = false;
/** Steps in progress, and when the code between steps last got somewhere (see outsideSteps). */
let inStep = 0;
let betweenSteps = performance.now();
async function step(name, fn, { always = false } = {}) {
  const file = currentFile;
  if (!always && !wholeFile && (!ownSteps || (only && !only.test(name)))) {
    report(`skip ${name}`, { file, name, status: 'skip' });
    return;
  }
  const t0 = performance.now();
  let timer;
  inStep++;
  lastStep = `during "${name}"`;
  try {
    // page.evaluate() has no timeout of its own: a step that hangs fails instead of stopping the run.
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`the step took longer than ${stepTimeout / 1000} s`)), stepTimeout);
    });
    await Promise.race([fn(), timeout]);
    const ms = Math.round(performance.now() - t0);
    report(`ok   ${name} (${ms} ms)`, { file, name, status: 'ok', ms, always });
  } catch (err) {
    failed = true;
    const error = String(err?.stack ?? err);
    report(`FAIL ${name}\n     ${error.split('\n').join('\n     ')}`, { file, name, status: 'fail', ms: Math.round(performance.now() - t0), always, error });
  } finally {
    clearTimeout(timer);
    inStep--;
    lastStep = `after "${name}"`;
    betweenSteps = performance.now();
  }
}

/** A step that cannot run here, and why (a fixture is missing): the result file and the regression's summary say so. */
function skip(name, reason) {
  report(`skip ${name} (${reason})`, { file: currentFile, name, status: 'skip', reason });
}

/** Ends the run: what a step file does outside its steps did not come back. */
class Stuck extends Error {}

/** A part of what a failure reports: what `answer` came to, its error, or that it did not come in 5 s. */
const ask = (what, answer, show = JSON.stringify) =>
  Promise.race([
    answer.then((v) => `${what}: ${show(v)}`, (e) => `${what}: ${String(e).split('\n')[0]}`),
    new Promise((resolve) => setTimeout(() => resolve(`${what}: no answer in 5 s`), 5000)),
  ]);

/** What of the page still answers, and the system call each thread of the first box is in. */
const pageState = async () => [
  await ask('the page computes 1 + 1', page.evaluate(() => 1 + 1)),
  await ask("the first box's kernel answers exists('/')", page.evaluate(() => window.h5box.exists('/'))),
  await ask("the first box's processes", page.evaluate(async () => (await window.h5box.processes()).map((p) => `${p.pid} ${p.comm} ${p.state} ${p.threads.map((x) => `${x.tid}:${x.call ?? '-'}/${x.channel}`).join(' ')}`))),
  `workers of the page: ${page.workers().length}`,
];

/**
 * Waits for `done`, a step file's run. What the file does before, between and
 * after its steps (looking for a program, shutting a box down) has no timeout
 * of its own either: when that takes longer than a step may, the run ends,
 * saying what of the page still answers.
 */
async function outsideSteps(file, done) {
  betweenSteps = performance.now();
  let timer;
  const stuck = new Promise((_, reject) => {
    timer = setInterval(() => !inStep && performance.now() - betweenSteps > stepTimeout && reject(new Stuck()), 1000);
  });
  try {
    await Promise.race([done, stuck]);
  } catch (err) {
    if (!(err instanceof Stuck)) throw err;
    failed = true;
    const name = `${file}: outside its steps, no progress for ${stepTimeout / 1000} s; the run ends here`;
    const answers = await pageState();
    report([`FAIL ${name}`, ...answers].join('\n     '), { file, name, status: 'fail', error: answers.join('\n') });
    throw err;
  } finally {
    clearInterval(timer);
  }
}

/** Text currently in the terminal (scrollback included). */
const screen = () =>
  page.evaluate(() => {
    const b = window.xterm.buffer.active;
    const lines = [];
    for (let i = 0; i < b.length; i++) lines.push(b.getLine(i).translateToString(true));
    return lines.join('\n').replace(/\n+$/, '\n');
  });

let mark = 0;
/** Waits for `pattern` to appear in terminal output produced after the last match. */
async function expectOutput(pattern, timeout = 20000) {
  const deadline = performance.now() + timeout;
  for (;;) {
    const text = await screen();
    const m = pattern.exec(text.slice(mark));
    if (m) {
      mark += m.index + m[0].length;
      return m;
    }
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${pattern}\n--- terminal ---\n${text}`);
    await page.waitForTimeout(50);
  }
}

async function type(text) {
  await page.keyboard.type(text);
}

/**
 * page.waitForFunction() for what the terminal shows; it looks once per animation frame. A timeout
 * says what there was to see: whether `shown` holds when asked directly, the animation frames of
 * half a second, what of the page answers, the box's processes, and the screen.
 */
async function onTerminal(shown, arg, timeout) {
  try {
    await page.waitForFunction(shown, arg, { timeout });
  } catch (err) {
    const frames = () =>
      new Promise((resolve) => {
        let n = 0;
        let counting = true;
        const frame = () => counting && (n++, requestAnimationFrame(frame));
        requestAnimationFrame(frame);
        setTimeout(() => resolve(((counting = false), n)), 500);
      });
    const state = [
      await ask('it holds when asked directly', page.evaluate(shown, arg)),
      await ask('animation frames in 500 ms', page.evaluate(frames)),
      ...(await pageState()),
      await ask('the terminal', screen(), (text) => `\n${text}`),
    ];
    throw new Error(`${err.message}\n${state.join('\n')}`, { cause: err });
  }
}

const has = (file) => page.evaluate((f) => window.h5box.exists(f), file);
const capture = (cmd, args, stdin) =>
  page.evaluate(
    async ([cmd, args, stdin]) => {
      let out = '';
      const code = await window.h5box.run(cmd, args, {
        stdin,
        cwd: '/root',
        onStdout: (d) => (out += new TextDecoder().decode(d)),
        onStderr: (d) => (out += new TextDecoder().decode(d)),
      });
      return { code, out };
    },
    [cmd, args, stdin],
  );

try {
  await step(
    'page is cross-origin isolated and boots',
    async () => {
      await page.goto(home);
      assert.equal(await page.evaluate(() => crossOriginIsolated), true);
      await page.waitForSelector('#status[data-state="ready"]', { timeout: 30000 });
      await expectOutput(/Welcome to h5box/);
      await expectOutput(/root@h5box.*# /);
    },
    { always: true },
  );

  // --- root filesystem image ---
  await step('booting downloads a small part of the root filesystem image, in ranges', async () => {
    // The demo mounts /root as a volume; on a fresh profile its first commit (a quiet second after the mount)
    // reads /root's files from the image: one more request, before this step or after it as the machine is busy.
    // Committed here first, it is always counted.
    await page.evaluate(() => window.h5box.sync());
    const bytes = imageLog.reduce((n, e) => n + e.bytes, 0);
    console.log(`  rootfs.h5img at boot: ${imageLog.length} requests, ${bytes} of ${imageSize} bytes`);
    assert.equal(imageLog[0].range, `bytes=0-${HEAD_PROBE - 1}`, 'header and index first (src/kernel/fs/image.ts: HEAD_PROBE)');
    assert.ok(imageLog.every((e) => e.status === 206 && e.range), JSON.stringify(imageLog));
    assert.ok(imageLog.length <= 4, JSON.stringify(imageLog));
    // What the shell needs lies at the start of the image: the first read, the
    // shell's binary (BusyBox or the toolbox) and at most one more chunk; /root's files, one chunk.
    const shell = await page.evaluate(() => window.h5box.stat('/bin/sh'));
    assert.ok(bytes <= HEAD_PROBE + shell.size + 2 * 262144, `${bytes} of ${imageSize} bytes`);
  });
  // --- end root filesystem image ---

  await step('typing a command runs a process and shows its output', async () => {
    await page.click('#terminal');
    await type('echo hello from the browser\n');
    await expectOutput(/hello from the browser\n/);
    await expectOutput(/# /);
  });

  // --- the default system ---
  await step('the default system: BusyBox with every applet and a login shell, or the toolbox alone', async () => {
    if (await has('/bin/busybox')) {
      // Every applet where `busybox --install -s` puts it (a link to BusyBox, or the GNU program of that
      // name from demo/apps: tools/userland.mjs), the toolbox at its own name.
      const r = await capture('/bin/sh', [
        '-c',
        [
          'for p in $(busybox --list-full); do [ -x "/$p" ] || echo "missing /$p"; done',
          'readlink /bin/sh; readlink /usr/sbin/httpd; readlink /usr/bin/busybox',
          '/bin/toolbox echo toolbox; cat /etc/shells',
        ].join('\n'),
      ]);
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /^\/bin\/busybox\n\/bin\/busybox\n\/bin\/busybox\ntoolbox\n\/bin\/sh\n\/bin\/ash\n/);
      // The terminal runs ash as a login shell: /etc/profile set PATH and the prompt.
      await type('echo "$0 $(readlink /proc/$$/exe) $PATH"\n');
      await expectOutput(/\nsh \/bin\/busybox \/usr\/local\/sbin:\/usr\/local\/bin:\/usr\/sbin:\/usr\/bin:\/sbin:\/bin\nroot@h5box:~# /);
    } else {
      const applets = JSON.parse(fs.readFileSync(path.join(root, 'userland/applets.json'), 'utf8'));
      const bin = await page.evaluate(() => window.h5box.readDirectory('/bin'));
      assert.deepEqual(bin.map((e) => e.name).sort(), ['toolbox', ...applets].sort());
    }
  });
  // --- end the default system ---

  await step('pipelines: several processes connected by pipes', async () => {
    await type('seq 1 30 | grep 2 | sort -r | head -n 3\n');
    await expectOutput(/\n29\n28\n27\n/);
    await type('ls /bin | wc -l\n');
    const m = await expectOutput(/\n\s*(\d+)\n/);
    assert.ok(Number(m[1]) >= 30, `expected many programs in /bin, got ${m[1]}`);
  });

  await step('files persist across commands; redirection works', async () => {
    await type('echo persisted > /tmp/note; cat /tmp/note; cat < /tmp/note | wc -c\n');
    await expectOutput(/\npersisted\n\s*10\n/);
  });

  for (const [prog, marker] of [
    ['fs', /fs ok/],
    ['procs', /procs ok/],
    ['signals', /signals ok/],
    ['event', /event ok/], // event syscalls: eventfd, timerfd, epoll
    ['jmp', /jmp ok/],
    ['mem', /mem ok/],
    ['threads', /threads ok counter=80000/],
    ['pty', /pty ok/], // pty
    ['inotify', /inotify ok/], // inotify
    ['sysmisc', /sysmisc ok/], // administration, kernel log, signalfd
    ['ipc', /ipc ok/], // System V IPC
  ]) {
    await step(`kernel test program in the browser: ${prog}`, async () => {
      await type(`/opt/tests/${prog}; echo exit=$?\n`);
      await expectOutput(marker, 30000);
      await expectOutput(/exit=0\n/);
    });
  }

  await step('^C interrupts the foreground job, the shell survives', async () => {
    await type('sleep 100\n');
    await page.waitForTimeout(300);
    await page.keyboard.press('Control+C');
    await expectOutput(/\^C/);
    await type('echo status=$?\n');
    await expectOutput(/status=130\n/);
  });

  await step('the process panel lists the shell', async () => {
    await page.waitForFunction(
      () => [...document.querySelectorAll('#processes tr')].some((r) => r.textContent.includes('sh')),
      null,
      { timeout: 5000 },
    );
  });

  await step('API: run a program with captured output', async () => {
    const r = await page.evaluate(async () => {
      const chunks = [];
      const code = await window.h5box.run('/bin/sh', ['-c', 'echo from api; echo err >&2; exit 3'], {
        onStdout: (d) => chunks.push(new TextDecoder().decode(d)),
      });
      // The bundles are minified; names shown inside the box must not come from class names.
      const fds = [];
      await window.h5box.run('/bin/ls', ['-l', '/proc/self/fd'], {
        onStdout: (d) => fds.push(new TextDecoder().decode(d)),
      });
      return { code, out: chunks.join(''), fds: fds.join('') };
    });
    assert.equal(r.code, 3);
    assert.equal(r.out, 'from api\n');
    assert.match(r.fds, / 1 -> anon_inode:\[host-sink\]\n/);
  });

  await step('API: files and directories', async () => {
    const r = await page.evaluate(async () => {
      const box = window.h5box;
      await box.createDirectory('/home/user/project/src', { recursive: true });
      const f = await box.createFile('/home/user/project/src/main.txt', 'utf-8');
      await f.write('line one\n');
      await f.write('line two\n');
      const size = await f.getSize();
      await f.close();
      const again = await box.openFile('/home/user/project/src/main.txt', 'utf-8');
      const text = await again.read();
      await again.close();
      await box.writeFile('/home/user/project/data.bin', new Uint8Array([1, 2, 3, 4]));
      const bin = await box.readFile('/home/user/project/data.bin');
      const entries = await box.readDirectory('/home/user/project');
      const st = await box.stat('/home/user/project/src/main.txt');
      let missing = null;
      try {
        await box.readFile('/nope');
      } catch (err) {
        missing = err.code;
      }
      // A process sees what the API wrote.
      const out = [];
      await box.run('/bin/cat', ['/home/user/project/src/main.txt'], { onStdout: (d) => out.push(new TextDecoder().decode(d)) });
      return { size, text, bin: [...bin], entries, st, missing, cat: out.join('') };
    });
    assert.equal(r.size, 18);
    assert.equal(r.text, 'line one\nline two\n');
    assert.deepEqual(r.bin, [1, 2, 3, 4]);
    assert.deepEqual(
      r.entries.sort((a, b) => a.name.localeCompare(b.name)),
      [
        { name: 'data.bin', type: 'file' },
        { name: 'src', type: 'directory' },
      ],
    );
    assert.equal(r.st.type, 'file');
    assert.equal(r.st.size, 18);
    assert.equal(r.missing, 'ENOENT');
    assert.equal(r.cat, 'line one\nline two\n');
  });

  await step('API: kill a running process', async () => {
    const r = await page.evaluate(async () => {
      const p = window.h5box.run('/bin/sleep', ['100']);
      await p.started;
      await p.kill();
      return p.exited;
    });
    assert.deepEqual(r, { code: null, signal: 15 });
  });

  // --- memory reuse: processes started one after another never run out of memories ---
  await step('60 processes in a row, a 50-command script, no stale memory', async () => {
    const r = await page.evaluate(async () => {
      const box = window.h5box;
      const text = () => {
        const dec = new TextDecoder();
        const sink = (d) => (sink.out += dec.decode(d));
        sink.out = '';
        return sink;
      };
      let failed = 0;
      let firstError = null;
      // 60 sequential runs (>7× the 8-entry memory pool) catch leaks without running hundreds of times.
      for (let i = 0; i < 60; i++) {
        try {
          if ((await box.run('/bin/true', [])) !== 0) failed++;
        } catch (err) {
          failed++;
          firstError ??= String(err.message);
        }
      }
      const out = text();
      const err = text();
      const script = Array.from({ length: 50 }, (_, i) => `echo ${i}`).join('; ');
      const code = await box.run('/bin/sh', ['-c', script], { onStdout: out, onStderr: err });
      // Nothing a process leaves in its memory is visible to the next one.
      const reuse = text();
      const codes = [];
      for (const mode of ['dirty', 'check', 'fork', 'check']) {
        codes.push(await box.run('/opt/tests/reuse', ['reuse', mode], { onStdout: reuse, onStderr: reuse }));
      }
      return { failed, firstError, code, out: out.out, err: err.out, codes, reuse: reuse.out };
    });
    assert.deepEqual({ failed: r.failed, firstError: r.firstError }, { failed: 0, firstError: null });
    assert.equal(r.code, 0);
    assert.equal(r.err, '');
    assert.equal(r.out, Array.from({ length: 50 }, (_, i) => `${i}\n`).join(''));
    assert.deepEqual(r.codes, [0, 0, 0, 0], r.reuse);
  });
  // --- end memory reuse ---

  await step('portal: a server in the box is reachable from the page and in an iframe', async () => {
    // The toolbox's server in every image (BusyBox's httpd takes other options).
    await type('/bin/toolbox httpd -p 8080 /srv/www &\n');
    await expectOutput(/serving \/srv\/www on port 8080/);
    await page.waitForSelector('#portals a[data-port="8080"]', { timeout: 10000 });
    const href = await page.getAttribute('#portals a[data-port="8080"]', 'href');
    assert.match(href, /\/__portal__\/[a-z0-9]+\/8080\/$/);

    // fetch() from the page goes through the service worker into the box.
    const fetched = await page.evaluate(async (url) => {
      const res = await fetch(url);
      const css = await fetch(new URL('style.css', url));
      const missing = await fetch(new URL('nope.txt', url));
      return {
        status: res.status,
        type: res.headers.get('content-type'),
        text: await res.text(),
        cssType: css.headers.get('content-type'),
        missing: missing.status,
      };
    }, href);
    assert.equal(fetched.status, 200);
    assert.match(fetched.type, /text\/html/);
    assert.match(fetched.text, /Hello from inside the box/);
    assert.match(fetched.cssType, /text\/css/);
    assert.equal(fetched.missing, 404);

    // The iframe preview renders the page, including a script and a
    // stylesheet referenced by absolute path. Looked at from the page (the
    // preview is same-origin), not through Playwright's frames: under load its
    // Firefox goes on reporting the frame as about:blank after the document has
    // loaded through the service worker (docs/architecture.md, 浏览器差异).
    // Through them in Chromium, where the preview is isolated from the page
    // (the Portal's Document-Isolation-Policy) and the page reaches nothing in it.
    const isolated = browserName === 'chromium';
    const previewFrame = async () => (await page.$('#preview')).contentFrame();
    const preview = async (fn) =>
      isolated
        ? (await previewFrame()).evaluate(`(${fn})(document, window)`)
        : page.evaluate(`(${fn})(document.querySelector('#preview').contentDocument, document.querySelector('#preview').contentWindow)`);
    const shown = await (isolated
      ? (await previewFrame()).waitForFunction(() => document.querySelector('#clock:not(:empty)') != null, null, { timeout: 10000 })
      : page.waitForFunction(() => document.querySelector('#preview').contentDocument?.querySelector('#clock:not(:empty)') != null, null, { timeout: 10000 })
    ).then(() => true, () => false);
    assert.ok(shown, `the preview shows ${await preview((doc, win) => `${win.location.href}: ${doc.documentElement.outerHTML.slice(0, 300)}`)}`);
    assert.equal(await preview((doc) => doc.querySelector('h1').textContent), 'Hello from inside the box');
    const fontSize = await preview((doc, win) => win.getComputedStyle(doc.querySelector('h1')).fontSize);
    assert.equal(fontSize, '20px', 'the stylesheet at /style.css must be served by the portal');

    // The server logged the requests it handled, in the box's terminal.
    await expectOutput(/GET \/style\.css/);

    // API: a direct request without the service worker.
    const direct = await page.evaluate(async () => {
      const r = await window.h5box.fetch(8080, { path: '/app.js' });
      return { status: r.status, body: new TextDecoder().decode(r.body) };
    });
    assert.equal(direct.status, 200);
    assert.match(direct.body, /Script loaded through the portal/);

    // Stopping the server removes the portal.
    await type('kill $!\n');
    await page.waitForSelector('#portals a[data-port="8080"]', { state: 'detached', timeout: 10000 });
  });

  // Optional: real-world programs fetched with `npm run fetch:apps`.
  if (await has('/usr/bin/lua')) {
    await step('real program: Lua (errors are caught with setjmp/longjmp)', async () => {
      const r = await capture('/usr/bin/lua', [
        '-e',
        'print(_VERSION, 2^10); print(pcall(error, "boom")); local t = {} for i = 1, 1e5 do t[i] = i end print(#t)',
      ]);
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /^Lua 5\.\d\t1024\.0\nfalse\tboom\n100000\n$/);
      const repl = await capture('/usr/bin/lua', [], 'print(6 * 7)\n');
      assert.match(repl.out, /> 42\n/);
    });
  }

  if (await has('/usr/bin/sqlite3')) {
    await step('real program: SQLite (database file on the box filesystem)', async () => {
      const sql =
        "create table t(x, y); insert into t values (1, 'a'), (2, 'b'), (3, 'c'); " +
        'select count(*), sum(x), group_concat(y) from t;';
      const r = await capture('/usr/bin/sqlite3', ['/tmp/e2e.db', sql]);
      assert.equal(r.code, 0, r.out);
      assert.equal(r.out, '3|6|a,b,c\n');
      const again = await capture('/usr/bin/sqlite3', ['/tmp/e2e.db', 'select y from t where x = 2;']);
      assert.equal(again.out, 'b\n');
    });
  }

  if (await has('/usr/bin/vim')) {
    await step('real program: Vim (full-screen terminal application)', async () => {
      // With a vimrc present, Vim does not look for its (absent) runtime defaults.
      await page.evaluate(() => window.h5box.writeFile('/root/.vimrc', 'set nocompatible\n'));
      await page.click('#terminal');
      await type('vim /tmp/edited.txt\n');
      await onTerminal(
        () => {
          const b = window.xterm.buffer.active;
          for (let i = 0; i < b.length; i++) if (b.getLine(i).translateToString(true).startsWith('~')) return true;
          return false;
        },
        null,
        30000,
      );
      await type('iwritten with vim');
      await page.keyboard.press('Escape');
      // Vim waits briefly after ESC to tell it apart from an escape sequence.
      await page.waitForTimeout(700);
      await type(':wq\n');
      await onTerminal(
        () => {
          const b = window.xterm.buffer.active;
          const last = b.getLine(b.baseY + b.cursorY)?.translateToString(true) ?? '';
          return /# $/.test(last);
        },
        null,
        20000,
      );
      mark = 0;
      await type('cat /tmp/edited.txt; echo vim-done\n');
      await expectOutput(/written with vim\nvim-done\n/, 20000);
    });
  }

  if (await has('/bin/busybox')) {
    // Built with the real C toolchain (tools/toolchain) against wali-musl. The
    // image installs the applets as a distribution would: tar, for one, starts gzip by name.
    await step('real program: BusyBox (ash, awk, sed, tar, find, script on a pty)', async () => {
      const script = [
        'set -e',
        'cd /tmp; mkdir -p bb/src; cd bb',
        'for i in 1 2 3 4 5; do echo "line $i"; done > src/a.txt',
        `awk '{ s += $2 } END { print "sum=" s }' src/a.txt`,
        'sed -n 2p src/a.txt | tr a-z A-Z',
        'tar czf a.tgz src; rm -r src; tar xzf a.tgz; wc -l < src/a.txt',
        `find . -name '*.txt' | sort`,
        'script -q -c "echo in-a-pty" /dev/null',
        'echo done-$((6 * 7))',
      ].join('\n');
      const r = await capture('/bin/sh', ['-c', script]);
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /^sum=15\nLINE 2\n5\n\.\/src\/a\.txt\n/);
      assert.match(r.out, /in-a-pty\r?\n/);
      assert.match(r.out, /done-42\n$/);
    });
  }

  if ((await has('/usr/bin/git')) && (await has('/bin/busybox'))) {
    // Built with tools/toolchain/build-git.sh. Full CLI cases run in tests/integration/git.test.ts;
    // here we exercise Git's interactive editor (vi) and pager (less) on the page's terminal.
    const env = 'set -e\nexport HOME=/tmp/githome\n';
    const config = GIT_LAYOUT.split('\n').filter((l) => l.startsWith('git config'));
    await step('real program: Git (vi and less on the terminal)', async () => {
      const r = await capture('/bin/sh', ['-c', `${env}mkdir -p $HOME\n${config.join('\n')}`]);
      assert.equal(r.code, 0, r.out);

      // git commit opens vi, git log runs less, on the page's terminal.
      await page.click('#terminal');
      await type('sh\n');
      await type(`${env.replace('set -e\n', '')}git init -q /tmp/term && cd /tmp/term && git commit --allow-empty\n`);
      const onScreen = (text) =>
        onTerminal(
          (t) => {
            const b = window.xterm.buffer.active;
            for (let i = 0; i < b.length; i++) if (b.getLine(i).translateToString(true).includes(t)) return true;
            return false;
          },
          text,
          30000,
        );
      await onScreen('# Please enter the commit message');
      await type('iedited in the browser');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(700);
      await type(':wq\n');
      await onScreen('] edited in the browser');
      await type('git log --format=%s\n');
      await page.waitForTimeout(700);
      await type('q');
      mark = 0;
      await type('\necho "git-$(git log -1 --format=%s | tr \' \' -)"; exit\n');
      await expectOutput(/\ngit-edited-in-the-browser\n/, 20000);
    });
  }

  if (await has('/bin/bash')) {
    // Built with tools/toolchain/build-bash.sh against wali-musl.
    await step('real program: bash (a script; readline, completion, jobs and ^C on the terminal)', async () => {
      const script = [
        'set -euo pipefail',
        'declare -A m=([a]=1 [b]=2); arr=(x y z)',
        'f() { local n=$1; echo $(( n * ${#arr[@]} + ${m[b]} )); }',
        'echo "f=$(f 4)"',
        'while read -r l; do echo "l$l"; done < <(seq 1 3)',
        'trap "echo bye" EXIT',
        'shopt -s extglob; mkdir -p /tmp/bx; touch /tmp/bx/a.txt /tmp/bx/b.log',
        'echo /tmp/bx/!(*.log)',
      ].join('\n');
      const r = await capture('/bin/bash', ['-c', script]);
      assert.equal(r.code, 0, r.out);
      assert.equal(r.out, 'f=14\nl1\nl2\nl3\n/tmp/bx/a.txt\nbye\n');

      // Interactive, on the demo's terminal: ~/.bashrc reads /etc/bash.bashrc, which sets the prompt.
      await page.click('#terminal');
      await type('bash\n');
      await type('echo "in-bash-$BASH_VERSINFO"\n');
      await expectOutput(/\nin-bash-5\nroot@h5box:~# $/m, 30000);
      // Readline: left arrow, insert, ^E.
      await type('echo ac');
      await page.keyboard.press('ArrowLeft');
      await type('b');
      await page.keyboard.press('Control+E');
      await type('d\n');
      await expectOutput(/\nabcd\n/);
      // Tab completes a command name.
      await type('whoa');
      await page.keyboard.press('Tab');
      await type('\n');
      await expectOutput(/whoami\s*\nroot\n/);
      // Job control.
      await type('sleep 100 &\n');
      await expectOutput(/\[1\] \d+\n/);
      await type('jobs\n');
      await expectOutput(/\[1\]\+\s+Running\s+sleep 100 &\n/);
      await type('kill %1\n');
      await expectOutput(/\[1\]\+\s+Terminated\s+sleep 100\n/);
      // ^C interrupts a foreground command, the shell carries on.
      await type('sleep 100\n');
      await page.waitForTimeout(300);
      await page.keyboard.press('Control+C');
      await expectOutput(/\^C/);
      await page.waitForTimeout(200);
      await type('echo "rc=$?"\n');
      await expectOutput(/\nrc=130\n/);
      await type('exit\n');
      await expectOutput(/\nexit\n[^\n]*root@h5box[^\n]*# $/m);
    });
  }

  // Steps that live in their own files: tests/e2e/steps/*.mjs, each exporting
  // `default async function (ctx)`. They run here in name order, on a booted
  // page with the shell at its prompt, before the steps that reload the page.
  if (fs.existsSync(stepsDir)) {
    const ctx = { page, step, skip, assert, has, capture, type, expectOutput, screen, root, url, server, requested, downloads, browserName };
    for (const file of fs.readdirSync(stepsDir).sort()) {
      if (!file.endsWith('.mjs') || (picked && !picked.has(file)) || (only && !only.test(file))) continue;
      wholeFile = only !== null || picked !== null;
      currentFile = file;
      const t0 = performance.now();
      try {
        await outsideSteps(file, (await import(`./steps/${file}`)).default(ctx));
      } finally {
        fileTimes.push({ file, ms: Math.round(performance.now() - t0) });
        wholeFile = false;
        currentFile = 'run.mjs';
      }
    }
  }

  await step("/root's volume: files, removals, renames and type changes there survive a reload; the rest starts afresh", async () => {
    await type('cd /root; echo "kept across reloads" > keep.txt; mkdir -p notes; echo n1 > notes/one.txt; ln -s keep.txt link; echo files-written\n');
    await expectOutput(/\nfiles-written\n/);
    await page.evaluate(() => window.h5box.writeFile('/tmp/volatile.txt', 'not kept'));
    await page.evaluate(() => window.h5box.writeFile('/etc/outside.txt', 'not kept either'));
    await page.evaluate(() => window.h5box.sync());

    await page.reload();
    await page.waitForSelector('#status[data-state="ready"]', { timeout: 30000 });
    mark = 0;
    await expectOutput(/root@h5box.*# /);
    const after = await page.evaluate(async () => {
      const box = window.h5box;
      return {
        keep: await box.readFile('/root/keep.txt', 'utf-8'),
        nested: await box.readFile('/root/notes/one.txt', 'utf-8'),
        link: await box.readFile('/root/link', 'utf-8'),
        volatile: await box.exists('/tmp/volatile.txt'),
        outside: await box.exists('/etc/outside.txt'),
        system: await box.exists('/bin/toolbox'),
      };
    });
    assert.deepEqual(after, {
      keep: 'kept across reloads\n',
      nested: 'n1\n',
      link: 'kept across reloads\n',
      volatile: false,
      outside: false,
      system: true,
    });
    // Removals last too, also of what the image put in /root (the volume's first mount copied it in), and so do
    // renames and type changes; outside /root a removal does not.
    await page.click('#terminal');
    await type(
      'rm -r /root/notes /root/link /root/demo.sh /srv/www/style.css; mv /root/README.txt /root/README.old; ' +
        'rm /root/keep.txt; mkdir /root/keep.txt; echo inside > /root/keep.txt/f; echo files-removed\n',
    );
    await expectOutput(/\nfiles-removed\n/);
    await page.evaluate(() => window.h5box.sync());
    await page.reload();
    await page.waitForSelector('#status[data-state="ready"]', { timeout: 30000 });
    mark = 0;
    await expectOutput(/root@h5box.*# /);
    const later = await page.evaluate(async () => {
      const box = window.h5box;
      const removed = ['/root/notes', '/root/link', '/root/demo.sh', '/root/README.txt'];
      return {
        removed: await Promise.all(removed.map((p) => box.exists(p))),
        moved: await box.readFile('/root/README.old', 'utf-8'),
        dir: (await box.stat('/root/keep.txt')).type,
        inside: await box.readFile('/root/keep.txt/f', 'utf-8'),
        outside: await box.exists('/srv/www/style.css'),
      };
    });
    assert.deepEqual(later.removed, [false, false, false, false]);
    assert.match(later.moved, /^This filesystem lives in memory/);
    assert.deepEqual([later.dir, later.inside, later.outside], ['directory', 'inside\n', true]);
  });

  // --- root filesystem image ---
  // The header and index are asked of the server at every boot (src/kernel/fs/image.ts: openImageUrl): Chromium's HTTP
  // cache answers on a 304; Firefox and WebKit are expected to get them again (docs/snapshots.md "格式与完整性").
  // The first read is HEAD_PROBE (384 KiB). Chromium's cache knows the file's length and revalidates only what the
  // file has: an image smaller than that (the one without demo/apps) is asked for up to its end.
  const first = Math.min(HEAD_PROBE, imageSize);
  const onlyHead = (entries) => {
    if (browserName === 'chromium' || entries[0]?.status === 304) {
      return assert.deepEqual(entries, [{ range: `bytes=0-${first - 1}`, status: 304, bytes: 0 }]);
    }
    assert.deepEqual(entries, [{ range: `bytes=0-${HEAD_PROBE - 1}`, status: 206, bytes: first }]);
    console.log('     (the header and index came again: no HTTP cache of Range responses here)');
  };
  await step('a reload boots from the cached image: the header and index asked again, no chunks', async () => {
    const before = imageLog.length;
    await page.reload();
    await page.waitForSelector('#status[data-state="ready"]', { timeout: 30000 });
    mark = 0;
    await expectOutput(/root@h5box.*# /);
    // Files read before the reload (the portal step served these) come from the cache too.
    const readSome = () => Promise.all(['/srv/www/app.js', '/opt/tests/fs'].map((f) => window.h5box.readFile(f)));
    await page.evaluate(readSome);
    if (browserName !== 'webkit') return onlyHead(imageLog.slice(before));
    // Playwright's WebKit contexts are ephemeral, and there the Cache API keeps
    // nothing across a reload (docs/architecture.md, 浏览器差异): WebKit shows
    // the cache at work in a persistent context of its own.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-webkit-'));
    const seen = requested.length;
    const persistent = await playwright.webkit.launchPersistentContext(dir);
    try {
      const p = persistent.pages()[0] ?? (await persistent.newPage());
      const ready = () => p.waitForSelector('#status[data-state="ready"]', { timeout: 30000 });
      await p.goto(home);
      await ready();
      await p.evaluate(readSome);
      // The chunks and which image they are of go into the cache in the background.
      await p.evaluate(async () => {
        const cache = await caches.open('h5box-images');
        for (let i = 0; i < 100 && !(await cache.keys()).some((r) => r.url.includes('/head?')); i++) await new Promise((r) => setTimeout(r, 50));
      });
      await p.waitForTimeout(500);
      const start = imageLog.length;
      await p.reload();
      await ready();
      await p.evaluate(readSome);
      onlyHead(imageLog.slice(start));
    } finally {
      await persistent.close();
      fs.rmSync(dir, { recursive: true, force: true });
      // Loads of another page: the next step counts worker-script downloads for this one's.
      for (let i = requested.length - 1; i >= seen; i--) if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
    }
  });
  // --- end root filesystem image ---

  await step(
    'the process worker script is downloaded once per boot, not once per process',
    async () => {
      // Every page load boots once; dozens of processes have run since, from a
      // server that forbids caching. Steps that boot boxes of their own leave
      // those boxes' downloads out of `requested`, so this holds for any of them.
      assert.ok(pageLoads >= 1);
      assert.equal(downloads('/process.worker.js'), pageLoads);
    },
    { always: true },
  );

  await step('boot option cacheWorkerScript: false starts workers from the script URL', async () => {
    const before = downloads('/process.worker.js');
    const r = await page.evaluate(async () => {
      // Without reuse each process starts a worker of its own. With it, how many workers three short processes
      // take depends on whether the pool tops itself up before the first ends (in WebKit, now and then it does not).
      const box = await window.boot({ rootfs: 'rootfs.h5img', cacheWorkerScript: false, workerReuse: false });
      const chunks = [];
      const codes = [];
      for (let i = 0; i < 3; i++) {
        codes.push(
          await box.run('/bin/echo', ['plain', String(i)], { onStdout: (d) => chunks.push(new TextDecoder().decode(d)) }),
        );
      }
      await box.shutdown();
      return { codes, out: chunks.join('') };
    });
    assert.deepEqual(r, { codes: [0, 0, 0], out: 'plain 0\nplain 1\nplain 2\n' });
    assert.ok(downloads('/process.worker.js') - before >= 3, 'expected one download per worker');
  });

  if (await has('/bin/bash')) {
    await step('?shell=bash: the terminal runs bash as the login shell', async () => {
      await page.goto(`${home}${query ? '&' : '?'}shell=bash`);
      await page.waitForSelector('#status[data-state="ready"]', { timeout: 30000 });
      mark = 0;
      await expectOutput(/root@h5box.*# /);
      await page.click('#terminal');
      await type('echo "$0 $BASH_VERSINFO $PATH"\n');
      await expectOutput(/\nbash 5 \/usr\/local\/sbin:[^\n]*\nroot@h5box:~# /);
      await page.goto(home);
      await page.waitForSelector('#status[data-state="ready"]', { timeout: 30000 });
    });
  }

  await step(
    'no errors were logged to the browser console',
    async () => {
      // The portal test requests a missing file on purpose, and the portal
      // streams step cancels bodies the service worker streams, which Firefox
      // reports as an error of the service worker (docs/architecture.md, 浏览器差异).
      const expected = browserName === 'firefox' ? /status of 404|A ServiceWorker intercepted the request and encountered an unexpected error/ : /status of 404/;
      const unexpected = consoleErrors.map((e, i) => (expected.test(e) ? null : `${e} (${consoleSteps[i]})`)).filter((e) => e !== null);
      assert.deepEqual(unexpected, []);
    },
    { always: true },
  );

  if (process.env.SCREENSHOT) {
    await type('clear\n');
    await page.waitForTimeout(200);
    await type('ls -l /bin | head -n 6; ps; seq 1 5 | sort -r | head -n 3\n');
    await page.waitForTimeout(1500);
    await page.screenshot({ path: process.env.SCREENSHOT });
  }
} catch (err) {
  if (!(err instanceof Stuck)) throw err;
} finally {
  const count = (word) => results.filter((r) => r.startsWith(word)).length;
  if (failed) console.log(`--- failed steps ---\n${results.filter((r) => r.startsWith('FAIL')).join('\n')}`);
  console.log(`${browserName} ${browser.version()}: ${count('ok')} passed, ${count('FAIL')} failed, ${count('skip')} skipped`);
  if (failed && consoleErrors.length) console.log('--- browser console errors ---\n' + consoleErrors.map((e, i) => `${e} (${consoleSteps[i]})`).join('\n'));
  if (process.env.RESULTS) {
    const run = { browser: browserName, version: browser.version(), ms: Math.round(performance.now() - started), steps: outcomes, files: fileTimes, consoleErrors };
    fs.writeFileSync(process.env.RESULTS, `${JSON.stringify(run, null, 1)}\n`);
  }
  // A browser that is stuck may not close either.
  await Promise.race([browser.close(), new Promise((resolve) => setTimeout(resolve, 10000))]);
  server.close();
}
process.exit(failed ? 1 : 0);
