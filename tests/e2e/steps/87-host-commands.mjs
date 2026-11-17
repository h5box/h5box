// Host commands in the browser (docs/host-commands.md): the demo's own
// (notify, typed at the terminal, changes the page); then a box of its own in
// the demo page, booted with commands whose handlers run in the page, and one
// in a frame on another origin whose handlers run in the embedding page too.
// Each runs a command with arguments in a pipe, stdin read by the handler, a
// throw, one registered at run time, 8 MiB of output and of input, a handler
// that never returns ended by a timeout (its AbortSignal fires), a handler
// that runs another command in the box; then what a call costs, against
// /bin/true started the same way.

const N = 50;

export default async function ({ page, url, step, assert, has, requested, type, expectOutput }) {
  await step('host commands: the demo\'s notify, typed at the terminal, shows in the page\'s status bar', async () => {
    const before = await page.textContent('#status');
    try {
      await page.click('#terminal');
      await type('notify hello from the box && echo notified\n');
      await expectOutput(/\nnotified\n/);
      assert.equal(await page.textContent('#status'), 'hello from the box');
      assert.equal(await page.getAttribute('#status', 'data-state'), 'ready');
    } finally {
      await page.evaluate((text) => (document.querySelector('#status').textContent = text), before);
    }
  });

  const seen = requested.length;
  const frameUrl = `http://localhost:${new URL(url).port}/dist/frame.html`;
  const busybox = await has('/bin/busybox');
  try {
    for (const where of ['page', 'frame']) {
      await step(`host commands (${where}): arguments, pipes, stdin, a throw, run-time registration, 8 MiB both ways, abort, re-entry`, async () => {
        const r = await page.evaluate(run, { frameUrl: where === 'frame' ? frameUrl : null, n: N, busybox });
        assert.equal(r.greet.stdout, 'HELLO BOX\n', JSON.stringify(r.greet));
        assert.equal(r.up, 'ABC\n');
        assert.deepEqual(r.fail, { stderr: 'fail: nope\n', exitCode: 1 });
        assert.equal(r.later, 'later\n');
        assert.equal(r.bigOut, `${8 << 20}\n`);
        assert.equal(r.bigIn, `${8 << 20}\n`);
        assert.equal(r.timedOut, true);
        assert.match(r.end, /^hang ended before its handler did: killed by SIG(TERM|KILL)$/);
        assert.match(r.nest, /^hello inner\n/);
        assert.deepEqual(r.commands, [{ name: 'greet', description: 'Greets someone.' }, 'up', 'big', 'count', 'hang', 'fail', 't', 'nest', 'later']);
        const ms = (a) => `${a.avg.toFixed(1)} / p95 ${a.p95.toFixed(1)} ms`;
        console.log(`  ${where}: a call from the page ${ms(r.cost.call)}, /bin/true ${ms(r.cost.truecall)}; 8 MiB out (to wc) ${r.bigOutMs} ms, through two calls ${r.bigInMs} ms`);
        if (r.cost.loop) console.log(`  ${where}: in a shell loop ${r.cost.loop.call.toFixed(2)} ms a call, /bin/true ${r.cost.loop.truecall.toFixed(2)} ms`);
      });
    }
  } finally {
    // Boxes of their own: run.mjs counts worker-script downloads per load of the page (as 82-snapshots.mjs).
    for (let i = requested.length - 1; i >= seen; i--) if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
  }
}

/** In the page: boots a box with host commands (in a frame for `frameUrl`) and runs the checks. */
async function run({ frameUrl, n, busybox }) {
  let end = null;
  const enc = new TextEncoder();
  const commands = {
    greet: { description: 'Greets someone.', run: (ctx) => `hello ${ctx.argv[1] ?? 'world'}\n` },
    up: async (ctx) => (await ctx.stdin.text()).toUpperCase(),
    big: async (ctx) => {
      const line = enc.encode(`${'x'.repeat(1023)}\n`);
      const chunk = new Uint8Array(64 << 10);
      for (let i = 0; i < chunk.length; i += line.length) chunk.set(line, i);
      for (let sent = 0; sent < Number(ctx.argv[1]); sent += chunk.length) await ctx.stdout.write(chunk);
    },
    count: async (ctx) => {
      let total = 0;
      for (let d = await ctx.stdin.read(); d; d = await ctx.stdin.read()) total += d.length;
      return `${total}\n`;
    },
    hang: (ctx) =>
      new Promise((_, reject) =>
        ctx.signal.addEventListener('abort', () => {
          end = ctx.signal.reason.message;
          reject(ctx.signal.reason);
        }),
      ),
    fail: () => {
      throw new Error('nope');
    },
    t: () => 0,
    nest: async (ctx) => (await ctx.box.exec(['greet', 'inner'])).stdout,
  };
  const options = frameUrl ? { frame: frameUrl, rootfs: `${new URL(frameUrl).origin}/rootfs.h5img`, commands } : { rootfs: 'rootfs.h5img', commands };
  const box = await window.boot(options);
  const out = {};
  try {
    out.greet = await box.exec('greet box | up');
    out.up = (await box.exec('echo abc | up')).stdout;
    const fail = await box.exec('fail');
    out.fail = { stderr: fail.stderr, exitCode: fail.exitCode };
    await box.registerCommand('later', () => 'later\n');
    out.later = (await box.exec('later')).stdout;
    let t0 = performance.now();
    out.bigOut = (await box.exec(`big ${8 << 20} | wc -c`)).stdout.trim() + '\n';
    out.bigOutMs = Math.round(performance.now() - t0);
    t0 = performance.now();
    out.bigIn = (await box.exec(`big ${8 << 20} | count`)).stdout;
    out.bigInMs = Math.round(performance.now() - t0);
    out.timedOut = (await box.exec('hang', { timeoutMs: 300 })).timedOut;
    for (let i = 0; i < 100 && end === null; i++) await new Promise((r) => setTimeout(r, 20));
    out.end = end;
    out.nest = (await box.exec('nest')).stdout;
    out.commands = box.commands().map((c) => (c.description ? c : c.name));

    const times = async (argv) => {
      const all = [];
      for (let i = 0; i < n; i++) {
        const s = performance.now();
        const r = await box.exec(argv);
        if (r.exitCode !== 0) throw new Error(`${argv}: ${r.exitCode} ${r.stderr}`);
        all.push(performance.now() - s);
      }
      all.sort((a, b) => a - b);
      return { avg: all.reduce((a, b) => a + b, 0) / all.length, p95: all[Math.floor(all.length * 0.95)] };
    };
    out.cost = { call: await times(['/usr/local/bin/t']), truecall: await times(['/bin/true']) };
    if (busybox) {
      const loop = async (cmd) => {
        const s = performance.now();
        const r = await box.exec(`i=0; while [ $i -lt ${n} ]; do ${cmd}; i=$((i+1)); done`);
        if (r.exitCode !== 0) throw new Error(`${cmd}: ${r.stderr}`);
        return (performance.now() - s) / n;
      };
      out.cost.loop = { call: await loop('t'), truecall: await loop('/bin/true') };
    }
  } finally {
    await box.shutdown();
  }
  return out;
}
