// WASI preview1 programs run by the kernel (src/runtime/wasi.ts): typed at the page's terminal like any
// program, in a pipeline, and ended by ^C while they read the terminal and while they compute. The programs are
// the ones of tests/integration/wasi-exec.test.ts (assembled from text, tests/integration/wasi-wat.ts); the
// calls themselves are tested there, in Node: here it is the browser's workers and the terminal.
import { CAT, HELLO, SPIN } from '../../integration/wasi-wat.ts';

export default async function ({ page, step, assert, capture, type, expectOutput }) {
  const press = async (key) => {
    await page.waitForTimeout(300);
    await page.keyboard.press(key);
  };
  const programs = { '/tmp/hello.wasm': HELLO(7), '/tmp/cat.wasm': CAT(), '/tmp/spin.wasm': SPIN() };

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
}
