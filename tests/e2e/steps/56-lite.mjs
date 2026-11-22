// A lite box (src/lite, docs/lite.md): boot({ fallback: 'lite' }) where the
// box cannot have shared memory. In a page that is not cross-origin isolated
// it gives a bash emulated in JavaScript, in a worker of its own: the agent's
// tools (dist/agent.js) run in it as in a full box, host commands work, and
// what needs the kernel is refused with EOPNOTSUPP; the page stays smooth
// while a command spins. A frame without shared memory starts the lite box's
// worker on its own origin. In a page that is isolated the same options give
// a full box, and nothing of the lite box is downloaded. h5box served from
// another origin than the page (with CORS) starts the lite box's worker from
// a blob: URL; what the page's Content-Security-Policy or that server do not
// allow fails boot() at once, each with a code of its own.
//
// Servers of its own, as 56-frame-isolation does: the repository without COOP
// and COEP at 127.0.0.1 (h5box at /dist/), the repository with them, the
// demo's files at localhost without Document-Isolation-Policy on frame.html,
// the repository with CORS (at localhost, another origin), and with CORS a
// directory whose lite.worker.js throws.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const NO_SHARED_MEMORY = 'EOPNOTSUPP: no shared memory for h5box';

export default async function ({ page, step, assert, root }) {
  const { createServer } = await import(pathToFileURL(path.join(root, 'scripts/serve.mjs')).href);
  /** Starts `server` on 127.0.0.1; returns its port and the paths it was asked for. */
  const listen = async (server) => {
    const asked = [];
    server.on('request', (req) => asked.push(new URL(req.url, 'http://x').pathname));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { port: server.address().port, asked };
  };
  const brokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-lite-broken-'));
  fs.writeFileSync(path.join(brokenDir, 'lite.worker.js'), "throw new Error('broken on purpose');\n");
  fs.copyFileSync(path.join(root, 'dist/lite.js'), path.join(brokenDir, 'lite.js'));
  // The other origins serve with CORS as an embedder's origin must (with CORP cross-origin: WebKit checks it on CORS requests too).
  const servers = [
    createServer(root, { isolated: false }),
    createServer(root),
    createServer(path.join(root, 'demo'), { documentIsolation: false }),
    createServer(root, { isolated: false, cors: true }),
    createServer(brokenDir, { isolated: false, cors: true }),
  ];
  const [plain, isolated, frames, cors, broken] = await Promise.all(servers.map(listen));
  const frameUrl = `http://localhost:${frames.port}/dist/frame.html`;

  const context = await page.context().browser().newContext();
  const errors = [];
  const warnings = [];
  const p = await context.newPage();
  p.on('console', (msg) => (msg.type() === 'error' ? errors : msg.type() === 'warning' ? warnings : []).push(msg.text()));
  p.on('pageerror', (err) => errors.push(String(err)));

  try {
    await p.goto(`http://127.0.0.1:${plain.port}/lite-embedder`);

    await step('lite box: a page without shared memory boots one with fallback, and the agent tools run in it', async () => {
      const r = await p.evaluate(async () => {
        const { boot } = await import('/dist/h5box.js');
        const agent = await import('/dist/agent.js');
        const asked = [];
        const box = await boot({
          fallback: 'lite',
          storageKey: 'lite-e2e',
          hostname: 'litebox',
          commands: {
            'ask-user': { description: 'Asks the user a question: ask-user QUESTION', run: (ctx) => `yes to ${ctx.argv.slice(1).join(' ')} (from ${ctx.cwd})\n` },
            upper: async (ctx) => (await ctx.stdin.text()).toUpperCase(),
            fail: () => {
              throw Object.assign(new Error('no luck'), { exitCode: 3 });
            },
            later: (ctx) =>
              new Promise((resolve) => {
                asked.push(ctx.argv[1]);
                ctx.signal.addEventListener('abort', () => resolve(`aborted: ${ctx.signal.reason?.code}`));
              }),
          },
        });
        window.liteBox = box;
        const kit = new agent.AgentToolkit(box, { cwd: '/root', timeoutMs: 30000, checkpoints: true });
        const use = (id, name, input) => ({ type: 'tool_use', id, name, input });
        const claude = await agent.runClaudeTools(kit, [
          use('c1', 'bash', { command: 'mkdir -p /root/proj && cd /root/proj && export STAGE=one && echo ready' }),
          use('c2', 'str_replace_based_edit_tool', { command: 'create', path: 'app.py', file_text: 'def greet():\n    return "hi"\n' }),
          use('c3', 'str_replace_based_edit_tool', { command: 'str_replace', path: 'app.py', old_str: '"hi"', new_str: '"hello"' }),
          use('c4', 'str_replace_based_edit_tool', { command: 'view', path: 'app.py' }),
          use('c5', 'bash', { command: 'pwd; echo $STAGE; grep -c hello app.py; ls missing' }),
          use('c6', 'bash', { command: "printf 'b\\na\\n' | sort > s.txt && cat s.txt | tr a-z A-Z; for i in 1 2 3; do echo -n $i; done; echo; echo $((6*7))" }),
          use('c7', 'bash', { command: 'echo quiet | upper; ask-user deploy; fail; echo "rc=$?"; hostname; whoami' }),
          use('c8', 'bash', { command: 'git status; python3 -V' }),
          use('c9', 'checkpoint', {}),
        ]);
        const slow = await agent.runClaudeTool(kit, use('d1', 'bash', { command: 'sleep 30' }), { timeoutMs: 300 });
        // The shell's command limit ends it, however long that takes on a loaded machine (13 s and more in Firefox):
        // not the toolkit's 30 s.
        const spin = await agent.runClaudeTool(kit, use('d2', 'bash', { command: 'while true; do :; done' }), { timeoutMs: 120000 });
        const waiting = await agent.runClaudeTool(kit, use('d3', 'bash', { command: 'later x' }), { timeoutMs: 300 });
        const after = await agent.runClaudeTool(kit, use('d4', 'bash', { command: 'echo $STAGE; pwd' }));
        const generic = {
          grep: await agent.runTool(kit, 'grep', { pattern: 'hello', path: '/root/proj' }),
          glob: await agent.runTool(kit, 'glob', { pattern: '**/*.py', path: '/root' }),
          list: await agent.runTool(kit, 'list_dir', { path: '/root/proj' }),
        };
        const refused = {};
        for (const [name, call] of [
          ['processes', () => box.processes()],
          ['mount', () => box.mount('/mnt', { kind: 'opfs' })],
          ['snapshot', () => box.snapshot()],
          ['enablePortals', () => box.enablePortals()],
          ['createTerminal', () => box.createTerminal({})],
          ['run', () => box.run('/bin/sh')],
          ['jobs.start', () => kit.jobs.start('sleep 1')],
          ['audit.read', () => box.audit.read()],
        ]) {
          try {
            await call();
            refused[name] = 'did not fail';
          } catch (err) {
            refused[name] = `${err.name} ${err.code}`;
          }
        }
        const out = {
          mode: box.mode,
          reason: box.reason,
          ignored: box.ignoredOptions,
          claude: claude.results.map((x) => x.content),
          unhandled: claude.unhandled.map((u) => u.id),
          slow,
          spin,
          waiting,
          asked,
          after: after.content,
          generic,
          refused,
          tools: agent.genericTools(kit).map((t) => t.name),
          claudeTools: agent.claudeTools({ checkpoints: kit }).map((t) => t.name),
          notes: await agent.withAgentNotes(kit, 'You help.'),
          file: await box.readFile('/root/proj/app.py', 'utf-8'),
        };
        await kit.close();
        return out;
      });
      assert.equal(r.mode, 'lite');
      assert.ok(r.reason.startsWith(`${NO_SHARED_MEMORY} in this page: it is not cross-origin isolated.`), r.reason);
      assert.deepEqual(r.ignored, ['storageKey']);
      const [c1, c2, c3, c4, c5, c6, c7, c8] = r.claude;
      assert.equal(c1, 'ready');
      assert.equal(c2, 'File created successfully at: /root/proj/app.py');
      assert.match(c3, /^Replaced 1 occurrence in \/root\/proj\/app\.py/);
      assert.equal(c4, '     1\tdef greet():\n     2\t    return "hello"');
      assert.equal(c5, '/root/proj\none\n1\nls: missing: No such file or directory\nExit code 2.');
      assert.equal(c6, 'A\nB\n123\n42');
      assert.equal(c7, 'QUIET\nyes to deploy (from /root/proj)\nrc=3\nlitebox\nroot\nfail: no luck');
      assert.match(c8, /git: command not found/);
      // just-bash's own words for the commands its browser build has not (tar, sqlite3, python3, ...): exit 127 as well.
      assert.match(c8, /python3: command not available in browser environments/);
      // A lite box takes no checkpoints: the tools are not offered, so a call to one is the embedder's to handle.
      assert.deepEqual(r.unhandled, ['c9']);
      assert.ok(!r.tools.includes('checkpoint') && r.tools.includes('grep'), r.tools.join());
      assert.deepEqual(r.claudeTools, ['bash', 'str_replace_based_edit_tool']);
      assert.equal(r.slow.is_error, true);
      assert.match(r.slow.content, /timed out|interrupted/i);
      assert.match(r.spin.content, /too many commands executed/);
      assert.equal(r.waiting.is_error, true);
      assert.deepEqual(r.asked, ['x']);
      assert.equal(r.after, 'one\n/root/proj');
      assert.match(r.generic.grep.content, /app\.py:2:\s+return "hello"/);
      assert.match(r.generic.glob.content, /\/root\/proj\/app\.py/);
      assert.match(r.generic.list.content, /app\.py/);
      for (const [name, how] of Object.entries(r.refused)) assert.equal(how, 'H5BoxError EOPNOTSUPP', name);
      assert.match(r.notes, /^You help\.\n\n# This sandbox: a limited shell/);
      assert.match(r.notes, /Not available: git, python, node/);
      assert.match(r.notes, /`ask-user`: Asks the user a question/);
      assert.equal(r.file, 'def greet():\n    return "hello"\n');
      // Its two scripts, from next to h5box.js; nothing of a full box's.
      assert.deepEqual(plain.asked.filter((u) => u.startsWith('/dist/') && u.endsWith('.js')).sort(), ['/dist/agent.js', '/dist/h5box.js', '/dist/lite.js', '/dist/lite.worker.js']);
      assert.deepEqual(warnings.filter((w) => /lite box/.test(w)), ['[h5box] a lite box does not honor these boot options: storageKey (docs/lite.md)']);
    });

    await step('lite box: the page stays smooth while a command spins, and its files and commands are its own', async () => {
      const r = await p.evaluate(async () => {
        const box = window.liteBox;
        let gap = 0;
        let last = performance.now();
        const timer = setInterval(() => {
          const now = performance.now();
          gap = Math.max(gap, now - last);
          last = now;
        }, 5);
        const t0 = performance.now();
        const spun = await box.exec('i=0; while true; do i=$((i+1)); done', { timeoutMs: 120000 });
        const ms = performance.now() - t0;
        clearInterval(timer);
        const big = await box.exec('seq 1 50000', { maxOutputBytes: 1000 });
        const argv = await box.exec(['printf', '%s|', 'a b', '$HOME', '*']);
        const bytes = await box.exec('printf hi', { encoding: 'buffer' });
        await box.writeFile('/tmp/in.txt', 'from the page\n');
        await box.registerCommand('late', { run: () => 'registered later\n' });
        const late = await box.exec('cat /tmp/in.txt; late; echo x > /tmp/out.txt', { cwd: '/tmp' });
        return {
          gap,
          ms,
          spun: [spun.exitCode, spun.stderr],
          big: [big.truncated, big.stdout.length < 1100, /omitted/.test(big.stdout)],
          argv: argv.stdout,
          bytes: Array.from(bytes.stdout),
          late: late.stdout,
          out: await box.readFile('/tmp/out.txt', 'utf-8'),
          entries: (await box.readDirectory('/tmp')).map((e) => `${e.name}:${e.type}`).sort(),
          commands: box.commands().map((c) => c.name),
          missing: await box.stat('/nowhere').catch((err) => err.code),
        };
      });
      console.log(`  a loop that spins: ended by the shell's command limit after ${r.ms.toFixed(0)} ms; the page's timer was late by at most ${r.gap.toFixed(1)} ms`);
      assert.equal(r.spun[0], 126);
      assert.match(r.spun[1], /too many commands executed/);
      assert.ok(r.gap < 100, `${r.gap} ms`);
      assert.deepEqual(r.big, [true, true, true]);
      assert.equal(r.argv, 'a b|$HOME|*|');
      assert.deepEqual(r.bytes, [104, 105]);
      assert.equal(r.late, 'from the page\nregistered later\n');
      assert.equal(r.out, 'x\n');
      assert.ok(r.entries.includes('in.txt:file') && r.entries.includes('out.txt:file'), r.entries.join());
      assert.deepEqual(r.commands.sort(), ['ask-user', 'fail', 'late', 'later', 'upper']);
      assert.equal(r.missing, 'ENOENT');
      await p.evaluate(() => window.liteBox.shutdown());
    });

    await step('lite box: a script whose #! line names a host command runs it, with the script and its arguments', async () => {
      const r = await p.evaluate(async () => {
        const { boot } = await import('/dist/h5box.js');
        const calls = [];
        const browser = async (ctx) => {
          calls.push({ argv: ctx.argv, stdin: await ctx.stdin.text(), script: await ctx.box.readFile(ctx.argv[2], 'utf-8'), cwd: ctx.cwd });
          return 'done\n';
        };
        const box = await boot({ fallback: 'lite', commands: { browser } });
        try {
          await box.writeFile('/skills/web/scripts/open', '#!/bin/browser run\nopen https://example.com\n', { mode: 0o755 });
          const r = await box.exec('echo in | /skills/web/scripts/open --tab "a b"; cd /skills/web/scripts && ./open; echo "rc=$?"');
          return { out: r.stdout, err: r.stderr, calls };
        } finally {
          await box.shutdown();
        }
      });
      assert.deepEqual([r.out, r.err], ['done\ndone\nrc=0\n', '']);
      assert.deepEqual(r.calls, [
        { argv: ['browser', 'run', '/skills/web/scripts/open', '--tab', 'a b'], stdin: 'in\n', script: '#!/bin/browser run\nopen https://example.com\n', cwd: '/' },
        { argv: ['browser', 'run', '/skills/web/scripts/open'], stdin: '', script: '#!/bin/browser run\nopen https://example.com\n', cwd: '/skills/web/scripts' },
      ]);
    });

    await step('lite box: without fallback, boot() still rejects with EOPNOTSUPP', async () => {
      const r = await p.evaluate(async () => {
        const { boot } = await import('/dist/h5box.js');
        return boot({}).then(
          () => 'booted',
          (err) => err.code,
        );
      });
      assert.equal(r, 'EOPNOTSUPP');
    });

    await step('lite box: a frame without shared memory starts the lite box on its own origin', async () => {
      const before = plain.asked.length;
      const r = await p.evaluate(async (frame) => {
        const { boot } = await import('/dist/h5box.js');
        const box = await boot({ frame, fallback: 'lite', commands: { where: () => `${location.origin}\n` } });
        try {
          const r = await box.exec('echo framed | tr a-z A-Z; where');
          return { mode: box.mode, reason: box.reason, out: r.stdout };
        } finally {
          await box.shutdown();
        }
      }, frameUrl);
      assert.equal(r.mode, 'lite');
      assert.ok(r.reason.startsWith(`${NO_SHARED_MEMORY} in the frame ${frameUrl}`), r.reason);
      assert.match(r.out, /^FRAMED\nhttp:\/\/127\.0\.0\.1:\d+\n$/);
      // The worker came from the frame's origin; this page loaded only the page's side.
      assert.ok(frames.asked.includes('/dist/lite.worker.js'), frames.asked.join());
      assert.ok(!frames.asked.includes('/dist/kernel.worker.js'), frames.asked.join());
      assert.ok(!plain.asked.slice(before).includes('/dist/lite.worker.js'), plain.asked.slice(before).join());
    });

    const corsDist = `http://localhost:${cors.port}/dist/`;
    await step('lite box: h5box from another origin starts its worker from a blob: URL, and it runs commands', async () => {
      const before = plain.asked.length;
      const r = await p.evaluate(async (dist) => {
        const { boot } = await import(`${dist}h5box.js`);
        const box = await boot({ fallback: 'lite', baseUrl: dist, commands: { where: () => `${location.origin}\n` } });
        try {
          const r = await box.exec('echo across | tr a-z A-Z; where', { stdin: '' });
          return { mode: box.mode, out: r.stdout, err: r.stderr };
        } finally {
          await box.shutdown();
        }
      }, corsDist);
      assert.deepEqual([r.mode, r.err], ['lite', '']);
      assert.match(r.out, /^ACROSS\nhttp:\/\/127\.0\.0\.1:\d+\n$/);
      assert.ok(cors.asked.includes('/dist/lite.worker.js') && cors.asked.includes('/dist/lite.js'), cors.asked.join());
      assert.ok(!plain.asked.slice(before).some((u) => u.startsWith('/dist/')), plain.asked.slice(before).join());
    });

    await step("lite box: across origins, what the page's policy or the script's server do not allow fails boot() at once, by code", async () => {
      const fromHere = errors.length;
      const cases = [
        // [the page's Content-Security-Policy, baseUrl]
        ["connect-src 'self'", corsDist],
        ['', `http://localhost:${plain.port}/dist/`], // no CORS
        ["worker-src 'self'", corsDist],
        ["script-src 'self' http://localhost:* 'unsafe-inline'", corsDist], // no worker-src: script-src's
        ['', `http://localhost:${cors.port}/nowhere/`],
        ['', `http://localhost:${broken.port}/`],
        // Only h5box.js may be loaded as a script: the page's side of the lite box (lite.js) may not.
        ['script-src http://localhost:*/dist/h5box.js; worker-src blob:', corsDist],
      ];
      const results = [];
      for (const [policy, dist] of cases) {
        await p.goto(`http://127.0.0.1:${plain.port}/lite-csp`);
        results.push(
          await p.evaluate(
            async ([policy, dist, h5box]) => {
              if (policy) {
                const meta = document.createElement('meta');
                meta.httpEquiv = 'Content-Security-Policy';
                meta.content = policy;
                document.head.append(meta);
              }
              const { boot } = await import(h5box);
              const t0 = performance.now();
              return boot({ fallback: 'lite', baseUrl: dist }).then(
                async (box) => (await box.shutdown(), 'booted'),
                (err) => ({ code: err.code, message: err.message, ms: Math.round(performance.now() - t0) }),
              );
            },
            [policy, dist, `${corsDist}h5box.js`],
          ),
        );
      }
      for (const [i, r] of results.entries()) console.log(`  ${cases[i][0] || 'no policy'}, ${cases[i][1]}: ${r.code} in ${r.ms} ms`);
      const [connect, noCors, worker, script, missing, thrown, pageSide] = results;
      assert.equal(pageSide.code, 'ECONNREFUSED');
      assert.match(pageSide.message, /^ECONNREFUSED: cannot load http:\/\/localhost:\d+\/dist\/lite\.js \(.+\): .*script-src/);
      assert.equal(connect.code, 'ECONNREFUSED');
      assert.match(connect.message, /^ECONNREFUSED: cannot download http:\/\/localhost:\d+\/dist\/lite\.worker\.js \(.+\): .*Access-Control-Allow-Origin.*connect-src/);
      assert.equal(noCors.code, 'ECONNREFUSED');
      for (const r of [worker, script]) {
        assert.equal(r.code, 'EACCES');
        assert.match(r.message, /^EACCES: this page may not start a worker from a blob: URL.*worker-src/);
      }
      assert.deepEqual([missing.code, missing.message.replace(/\d+/, 'P')], ['ENOENT', 'ENOENT: cannot download http://localhost:P/nowhere/lite.worker.js: HTTP 404']);
      assert.equal(thrown.code, 'EIO');
      assert.match(thrown.message, /^the lite box's worker failed: .*broken on purpose/);
      // None waits for a timeout.
      assert.ok(results.every((r) => r.ms < 3000), JSON.stringify(results));
      // What the browser says of each refusal, and nothing else.
      await p.waitForTimeout(200);
      const said = errors.splice(fromHere);
      // The lite box's two scripts on the test's origins, and the blob: worker of this page.
      const lite = String.raw`http://localhost:\d+/(dist|nowhere)/lite(\.worker)?\.js`;
      const blob = String.raw`blob:http://127\.0\.0\.1:\d+/`;
      const expected = [
        // Chromium.
        /violates the following Content Security Policy|Refused to connect|blocked by CORS policy|net::ERR_FAILED|status of 404|broken on purpose/,
        // Firefox (its quotes are curly): the page's CSP, CORS, a 404's MIME type for the module.
        new RegExp(String.raw`Content-Security-Policy: The page’s settings blocked (the loading of a resource \(connect-src\)|a script \(script-src-elem\)) at ${lite} `),
        new RegExp(String.raw`Content-Security-Policy: The page’s settings blocked a worker script \(worker-src\) at ${blob}`),
        new RegExp(String.raw`Cross-Origin Request Blocked: The Same Origin Policy disallows reading the remote resource at ${lite}\. \(Reason: CORS (header ‘Access-Control-Allow-Origin’ missing|request did not succeed)\)`),
        new RegExp(String.raw`Loading module from “${lite}” was blocked because of a disallowed MIME type`),
        // WebKit (its usual words).
        new RegExp(String.raw`Refused to load (${blob}|${lite}) because it does not appear in the (worker|script)-src directive`),
        new RegExp(String.raw`${lite}.* due to access control checks|Origin http://127\.0\.0\.1:\d+ is not allowed by Access-Control-Allow-Origin`),
        // WebKit, seen: the page's side of h5box from the origin without CORS refused by its CORP (same-origin), the
        // download of its worker's script (the address as WebKit writes it, "http: /"), and this page's blob: worker.
        new RegExp(String.raw`^(Failed to load resource: )?Cancelled load to http://localhost:${plain.port}/dist/lite\.js because it violates the resource's Cross-Origin-Resource-Policy response header\.$`),
        new RegExp(String.raw`^Fetch API cannot load http: /localhost:${plain.port}/dist/lite\.worker\.js due to access control checks\.$`),
        new RegExp(String.raw`^Refused to load blob:http://127\.0\.0\.1:${plain.port}/[0-9a-f-]{36} because it does not appear in the worker-src directive of the Content Security Policy\.$`),
      ];
      assert.deepEqual(said.filter((e) => !expected.some((x) => x.test(e))), []);
    });

    await step('lite box: an isolated page with fallback still gets a full box, and downloads nothing of the lite one', async () => {
      await p.goto(`http://127.0.0.1:${isolated.port}/lite-isolated`);
      const r = await p.evaluate(async () => {
        const { boot } = await import('/dist/h5box.js');
        const box = await boot({ fallback: 'lite' });
        try {
          return { isolated: crossOriginIsolated, mode: box.mode, ps: (await box.processes()).length >= 0 };
        } finally {
          await box.shutdown();
        }
      });
      assert.deepEqual(r, { isolated: true, mode: 'full', ps: true });
      assert.ok(isolated.asked.includes('/dist/kernel.worker.js'));
      assert.ok(!isolated.asked.some((u) => /\/lite(\.worker)?\.js$/.test(u)), isolated.asked.join());
    });

    await step('lite box: nothing unexpected in the console', async () => {
      // The embedding documents are 404s on purpose.
      assert.deepEqual(errors.filter((e) => !/status of 404/.test(e)), []);
    });
  } finally {
    await p.evaluate(() => window.liteBox?.shutdown()).catch(() => {});
    await context.close();
    await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))));
    fs.rmSync(brokenDir, { recursive: true, force: true });
  }
}
