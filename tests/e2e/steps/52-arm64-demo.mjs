// Demo page ARM64 switch (?arm64=1, ?arm64=interp) and bundled /opt/arm64 examples:
// without the parameter AArch64 execution stays off (arm64.js is not loaded, /opt/arm64/hello prints a
// clear hint pointing to ?arm64=1, and the raw ELF in /opt/arm64/bin/hello fails with ENOEXEC);
// with ?arm64=1 or ?arm64=interp the demo page runs /opt/arm64/hello (and compute, threads) and passes the
// same setting to boxes booted from the page console via window.boot().

const HELLO_OUT = /^hello from aarch64: argc=1\npagesz=4096 at_random=1\nmachine=aarch64\nfib63=6557470319842 mulhi=1440672 div=-76923077\nfile: line 42\nsize=8 mode=644\n$/;

/** Reads the full text currently in a page's xterm buffer. */
const xtermText = (p) =>
  p.evaluate(() => {
    const b = window.xterm?.buffer.active;
    if (!b) return '';
    const lines = [];
    for (let i = 0; i < b.length; i++) lines.push(b.getLine(i).translateToString(true));
    return lines.join('\n').replace(/\n+$/, '\n');
  });

/** Runs a command in `p`'s page box and returns its exit code and combined output. */
const runIn = (p, cmd, args = []) =>
  p.evaluate(
    async ([cmd, args]) => {
      let out = '';
      const code = await window.h5box.run(cmd, args, {
        cwd: '/root',
        onStdout: (d) => (out += new TextDecoder().decode(d)),
        onStderr: (d) => (out += new TextDecoder().decode(d)),
      });
      return { code, out };
    },
    [cmd, args],
  );

export default async function ({ page, step, assert, capture, screen, url, requested, downloads }) {
  const seen = requested.length;
  const context = await page.context().browser().newContext({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  const p = await context.newPage();
  p.on('console', (msg) => msg.type() === 'error' && errors.push(msg.text()));
  p.on('pageerror', (err) => errors.push(String(err)));

  try {
    await step('arm64 demo: off by default, /opt/arm64/hello prints a ?arm64=1 hint and arm64.js is not loaded', async () => {
      const arm64Before = downloads('/arm64.js');
      const coreBefore = downloads('/arm64.core.wasm');
      const status = await page.locator('#status').textContent();
      assert.doesNotMatch(status ?? '', /\bARM64\b/);

      const readme = await page.evaluate(() => window.h5box.readFile('/opt/arm64/README', 'utf-8'));
      assert.match(readme, /\?arm64=1/);
      assert.match(readme, /\?arm64=interp/);

      const motd = await screen();
      const row = motd.split('\n').find((line) => /^\s*ARM64\s/.test(line));
      assert.ok(row, `ARM64 row missing from welcome text:\n${motd}`);
      assert.match(row, /\/opt\/arm64\/hello \(\?arm64=1\)/, row);
      assert.ok(row.trimEnd().length <= 56, row);

      const refused = await capture('/bin/sh', ['-c', '/opt/arm64/hello']);
      assert.equal(refused.code, 126, refused.out);
      assert.match(refused.out, /Exec format error/, refused.out);
      assert.match(refused.out, /\?arm64=1/, refused.out);

      const rawErr = await page.evaluate(async () => {
        try {
          await window.h5box.run('/opt/arm64/bin/hello', []);
          return null;
        } catch (err) {
          return { code: err?.code ?? null, message: String(err) };
        }
      });
      assert.equal(rawErr?.code, 'ENOEXEC', JSON.stringify(rawErr));
      assert.equal(downloads('/arm64.js'), arm64Before);
      assert.equal(downloads('/arm64.core.wasm'), coreBefore);
    });

    await step('arm64 demo: ?arm64=1 runs /opt/arm64 examples in the demo page and inherits to console window.boot()', async () => {
      await p.goto(`${url}?arm64=1`);
      await p.waitForSelector('#status[data-state="ready"]', { timeout: 60000 });
      const status = await p.locator('#status').textContent();
      assert.match(status ?? '', /\bARM64\b/);
      assert.doesNotMatch(status ?? '', /interpreter/);

      await p.waitForFunction(
        () => {
          const b = window.xterm?.buffer.active;
          if (!b) return false;
          let text = '';
          for (let i = 0; i < b.length; i++) text += b.getLine(i).translateToString(true) + '\n';
          return /root@h5box.*# /.test(text);
        },
        null,
        { timeout: 60000 },
      );
      const motd = await xtermText(p);
      const row = motd.split('\n').find((line) => /^\s*ARM64\s/.test(line));
      assert.ok(row, `ARM64 row missing:\n${motd}`);
      assert.match(row, /\/opt\/arm64\/hello/, row);
      assert.doesNotMatch(row, /\?arm64=1/, row);

      // Run in the interactive terminal, just as a user on the demo page does.
      await p.click('#terminal');
      await p.keyboard.type('/opt/arm64/hello\n');
      await p.waitForFunction(
        () => {
          const b = window.xterm?.buffer.active;
          if (!b) return false;
          let text = '';
          for (let i = 0; i < b.length; i++) text += b.getLine(i).translateToString(true) + '\n';
          return /hello from aarch64: argc=1/.test(text) && /machine=aarch64/.test(text);
        },
        null,
        { timeout: 60000 },
      );

      // Verify all bundled examples via the box API as well.
      const hello = await runIn(p, '/opt/arm64/hello');
      assert.equal(hello.code, 0, hello.out);
      assert.match(hello.out, HELLO_OUT);

      const compute = await runIn(p, '/opt/arm64/compute');
      assert.deepEqual(compute, { code: 0, out: '' });

      const threads = await runIn(p, '/opt/arm64/threads');
      assert.equal(threads.code, 0, threads.out);
      assert.match(threads.out, /threads: counter=80000 plain=80000 sum=100\n/);
      assert.match(threads.out, /fork: exited=1 code=7\n/);

      // Boxes started from the console via window.boot() inherit ?arm64=1, unless overridden with arm64: false.
      const inherited = await p.evaluate(async () => {
        const rootfs = new URL('rootfs.h5img', location.href).href;
        const boxOn = await window.boot({ rootfs });
        let onOut = '';
        let onCode = -1;
        try {
          onCode = await boxOn.run('/opt/arm64/hello', [], {
            onStdout: (d) => (onOut += new TextDecoder().decode(d)),
            onStderr: (d) => (onOut += new TextDecoder().decode(d)),
          });
        } finally {
          await boxOn.shutdown();
        }
        const boxOff = await window.boot({ rootfs, arm64: false });
        let offErr = null;
        try {
          await boxOff.run('/opt/arm64/bin/hello', []);
        } catch (err) {
          offErr = err?.code ?? String(err);
        } finally {
          await boxOff.shutdown();
        }
        return { onCode, onOut, offErr };
      });
      assert.equal(inherited.onCode, 0, inherited.onOut);
      assert.match(inherited.onOut, HELLO_OUT);
      assert.equal(inherited.offErr, 'ENOEXEC');
    });

    await step('arm64 demo: ?arm64=interp runs /opt/arm64/hello interpreted and inherits to console window.boot()', async () => {
      await p.goto(`${url}?arm64=interp`);
      await p.waitForSelector('#status[data-state="ready"]', { timeout: 60000 });
      const status = await p.locator('#status').textContent();
      assert.match(status ?? '', /ARM64 \(interpreter\)/);

      const hello = await runIn(p, '/opt/arm64/hello');
      assert.equal(hello.code, 0, hello.out);
      assert.match(hello.out, HELLO_OUT);

      const inherited = await p.evaluate(async () => {
        const box = await window.boot({ rootfs: new URL('rootfs.h5img', location.href).href });
        let out = '';
        let code = -1;
        try {
          code = await box.run('/opt/arm64/hello', [], {
            onStdout: (d) => (out += new TextDecoder().decode(d)),
            onStderr: (d) => (out += new TextDecoder().decode(d)),
          });
        } finally {
          await box.shutdown();
        }
        return { code, out };
      });
      assert.equal(inherited.code, 0, inherited.out);
      assert.match(inherited.out, HELLO_OUT);
      assert.deepEqual(errors, []);
    });
  } finally {
    await context.close();
    // run.mjs checks one process.worker.js download per load of the first page; extra contexts and boxes are separate.
    for (let i = requested.length - 1; i >= seen; i--) {
      if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
    }
  }
}
