// WASI preview1 programs run by the kernel (src/runtime/wasi.ts): typed at the page's terminal like any
// program, in a pipeline, and ended by ^C while they read the terminal and while they compute. The programs are
// the ones of tests/integration/wasi-exec.test.ts (assembled from text, tests/integration/wasi-wat.ts); the
// calls themselves are tested there, in Node: here it is the browser's workers and the terminal, and a page's
// shared memories, of which it holds about 120 at a time, in a box with a memory limit and in one without.
import { CAT, HELLO, SPIN, wasi } from '../../integration/wasi-wat.ts';

export default async function ({ page, step, assert, capture, type, expectOutput, requested }) {
  const press = async (key) => {
    await page.waitForTimeout(300);
    await page.keyboard.press(key);
  };
  const programs = { '/tmp/hello.wasm': HELLO(7), '/tmp/cat.wasm': CAT(), '/tmp/spin.wasm': SPIN() };
  /**
   * Starts `program` (which prints hello) 200 times one after another in a new box with these limits: the first
   * few that failed, the time a program took, and the box's process workers.
   */
  const starts = async (program, limits) => {
    const seen = requested.length;
    try {
      const r = await page.evaluate(
        async ([bytes, limits]) => {
          const box = await window.boot({ limits });
          try {
            await box.writeFile('/hello.wasm', new Uint8Array(bytes), { mode: 0o755 });
            const failed = [];
            const t0 = performance.now();
            for (let i = 0; i < 200; i++) {
              let out = '';
              try {
                const code = await box.run('/hello.wasm', [], { onStdout: (d) => (out += new TextDecoder().decode(d)) });
                if (code !== 0 || out !== 'hello\n') failed.push(`${i}: ${code} ${JSON.stringify(out)}`);
              } catch (err) {
                failed.push(`${i}: ${err}`);
              }
            }
            return { failed: failed.slice(0, 5), ms: (performance.now() - t0) / 200, workers: await box.link.call('workerPool', false) };
          } finally {
            await box.shutdown();
          }
        },
        [[...program], limits],
      );
      console.log(`  ${JSON.stringify(limits)}: ${r.ms.toFixed(2)} ms a program; workers made ${r.workers.made}, ended ${r.workers.ended}, reused ${r.workers.reused}`);
      return r;
    } finally {
      // The runner checks one worker-script download per page load: this box's is not one of those.
      for (let i = requested.length - 1; i >= seen; i--) {
        if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
      }
    }
  };

  await step('a WASI program runs from the terminal, in a pipeline, with its exit status', async () => {
    await page.evaluate(async (files) => {
      for (const [path, bytes] of files) await window.h5box.writeFile(path, new Uint8Array(bytes), { mode: 0o755 });
    }, Object.entries(programs).map(([path, bytes]) => [path, [...bytes]]));
    const direct = await capture('/tmp/hello.wasm', []);
    assert.deepEqual([direct.out, direct.code], ['hello\n', 7]);
    await page.click('#terminal');
    await type('cd /tmp; ./hello.wasm; echo "st=$?"; echo through-a-pipe | ./cat.wasm | ./cat.wasm; seq 1 20000 | ./cat.wasm | wc -l\n');
    await expectOutput(/\nhello\nst=7\nthrough-a-pipe\n *20000\n/);
  });

  await step('^C ends a WASI program that reads the terminal, and one that computes without a call', async () => {
    await type('./cat.wasm\n');
    await page.waitForTimeout(300);
    await type('copied back\n');
    await expectOutput(/copied back\ncopied back\n/);
    await press('Control+C');
    await type('echo "st=$?"\n');
    await expectOutput(/\nst=130\n/);
    await type('./spin.wasm\n');
    await expectOutput(/\nspinning\n/);
    await press('Control+C');
    await type('echo "st=$?"\n');
    await expectOutput(/\nst=130\n/);
  });

  await step('a box with a memory limit starts 200 WASI programs one after another, none refused memory', async () => {
    // Each program's maximum is held below what it would have (kernel.ts allocMemory): the next one reuses the
    // last one's memory, rather than one more until the page has no room for another (ENOMEM); so the workers
    // that ran them are reused too, none ended for holding a memory that had to go.
    const r = await starts(HELLO(), { memoryBytes: 1 << 30 });
    assert.deepEqual(r.failed, []);
    assert.ok(r.workers.ended === 0 && r.workers.made <= 5, `workers made ${r.workers.made}, ended ${r.workers.ended}`);
  });

  await step('a box with a memory limit and one without start 200 WASI programs that grow their memory, none refused', async () => {
    // Grown, a program's memory is of no use to the next one, which gets a new one (kernel.ts allocMemory): one
    // more each time, until the page frees those it is done with.
    const grows = wasi((h) => `(drop (memory.grow (i32.const 16))) (call $out ${h.s('hello\n')})`);
    for (const limits of [{ memoryBytes: 1 << 30 }, {}]) assert.deepEqual((await starts(grows, limits)).failed, [], JSON.stringify(limits));
  });
}
