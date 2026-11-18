// The experimental Node.js runtime in the browser: node started from the
// API and from a shell, CommonJS modules, child processes, and an HTTP
// server that the page reaches through its portal. JavaScript executables
// are off unless a box is booted with jsExecutables, so the page boots a
// second box for this (the demo's own box refuses to run node; the demo
// enables it with ?node=1). Skipped without /usr/bin/node in the demo's
// image (demo/apps/node.jsexe, built by tools/nodejs/build.mjs).
export default async function ({ page, step, assert, has, capture, requested, url }) {
  if (!(await has('/usr/bin/node'))) return;
  const seen = requested.length;
  // Runs a program in the second box (window.nodebox) and returns its exit code and output.
  const run = (cmd, args) =>
    page.evaluate(
      async ([cmd, args]) => {
        let out = '';
        const code = await window.nodebox.run(cmd, args, {
          cwd: '/root',
          onStdout: (d) => (out += new TextDecoder().decode(d)),
          onStderr: (d) => (out += new TextDecoder().decode(d)),
        });
        return { code, out };
      },
      [cmd, args],
    );
  const write = (file, text) => page.evaluate(([f, t]) => window.nodebox.writeFile(f, t), [file, text]);

  try {
    await step('Node.js: off by default, on in a box booted with jsExecutables', async () => {
      const refused = await capture('/bin/sh', ['-c', 'node -e 0; echo status=$?']);
      assert.match(refused.out, /Permission denied\nstatus=126\n$/, refused.out);
      await page.evaluate(async () => {
        window.nodebox = await window.boot({ rootfs: new URL('rootfs.h5img', location.href).href, jsExecutables: true });
        await window.nodebox.enablePortals({ serviceWorkerUrl: new URL('portal.sw.js', location.href) });
      });
      assert.deepEqual(await run('/bin/sh', ['-c', 'node -p "[1, 2, 3].map((x) => x * 7).join()"']), { code: 0, out: '7,14,21\n' });
    });

    await step('Node.js: the welcome text says how to turn it on where the page has it off', async () => {
      // The Languages row of the demo's terminal, as a page opened with `query` prints it (a context of its
      // own, as wide as the demo's page).
      const context = await page.context().browser().newContext({ viewport: { width: 1280, height: 800 } });
      const p = await context.newPage();
      const languages = async (query) => {
        await p.goto(url + query);
        const row = await p.waitForFunction(
          () => {
            const b = window.xterm?.buffer.active;
            for (let i = 0; b && i < b.length; i++) {
              const line = b.getLine(i).translateToString(true);
              if (/^\s*Languages\s/.test(line)) return line;
            }
            return null;
          },
          null,
          { timeout: 60000 },
        );
        return row.jsonValue();
      };
      try {
        const off = await languages('');
        assert.match(off, /\bnode \(\?node=1\)/, off);
        assert.ok(off.trimEnd().length <= 56, off);
        const on = await languages('?node=1');
        assert.match(on, /\bnode\b/, on);
        assert.doesNotMatch(on, /\?node=1/, on);
      } finally {
        await context.close();
      }
    });

    await step('Node.js: scripts, modules and child processes (box.run)', async () => {
      await write('/tmp/njs/lib.js', 'module.exports = (n) => n * 2;\n');
      await write('/tmp/njs/node_modules/dep/package.json', '{"name":"dep","main":"main.js"}');
      await write('/tmp/njs/node_modules/dep/main.js', "exports.name = 'dep';\n");
      await write(
        '/tmp/njs/main.js',
        "const cp = require('child_process');\n" +
          "const out = cp.execFileSync('/bin/echo', ['child']).toString().trim();\n" +
          "setTimeout(() => console.log(require('./lib')(21), require('dep').name, out, process.argv[2]), 1);\n",
      );
      const t0 = performance.now();
      const r = await run('/usr/bin/node', ['/tmp/njs/main.js', 'arg']);
      assert.deepEqual(r, { code: 0, out: '42 dep child arg\n' });
      console.log(`  node script with a child process: ${Math.round(performance.now() - t0)} ms`);
    });

    await step('Node.js: an http.createServer in the box, reached through its portal', async () => {
      const port = 18100;
      await write(
        '/tmp/njs/server.js',
        `require('http').createServer((req, res) => res.end('node says ' + req.url)).listen(${port}, () => console.log('listening'));\n`,
      );
      const body = await page.evaluate(async (port) => {
        let out = '';
        const proc = window.nodebox.run('/usr/bin/node', ['/tmp/njs/server.js'], { onStdout: (d) => (out += new TextDecoder().decode(d)) });
        for (let i = 0; i < 400 && !out.includes('listening'); i++) await new Promise((r) => setTimeout(r, 25));
        try {
          const res = await fetch(window.nodebox.portalUrl(port) + 'hello');
          return await res.text();
        } finally {
          await proc.kill();
          await proc.exited;
        }
      }, port);
      assert.equal(body, 'node says /hello');
    });
  } finally {
    await page.evaluate(async () => {
      await window.nodebox?.shutdown();
      delete window.nodebox;
    });
    // The runner checks one worker-script download per page load: the second box's is not one of those.
    for (let i = requested.length - 1; i >= seen; i--) {
      if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
    }
  }
}
