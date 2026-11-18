// Kernel gaps in the browser: tests/programs/gaps.c (descriptors and
// credentials over UNIX sockets, copy_file_range, socket options, named
// semaphores, shared file mappings, the memory reported) and, with Python
// from demo/apps built with the patched libc, multiprocessing. gaps.c
// listens on TCP ports, which the demo would preview, so it runs in a second
// box, booted with a memory size of its own; the Python case uses UNIX
// sockets only and runs in the demo's box.
import fs from 'node:fs';
import path from 'node:path';
import { KERNEL_SEMAPHORES_IMPORT, PY_MP_CASE, PY_VARS } from '../../integration/python-cases.ts';

const GiB = 1024 ** 3;

export default async function ({ page, step, assert, has, capture, requested, root }) {
  if (!(await has('/opt/tests/gaps'))) return;
  const seen = requested.length;
  // Runs a program in the second box (window.gapsbox) and returns its exit code and output.
  const run = (cmd, args) =>
    page.evaluate(
      async ([cmd, args]) => {
        let out = '';
        const code = await window.gapsbox.run(cmd, args, {
          onStdout: (d) => (out += new TextDecoder().decode(d)),
          onStderr: (d) => (out += new TextDecoder().decode(d)),
        });
        return { code, out };
      },
      [cmd, args],
    );
  try {
    await step('kernel gaps: descriptor passing, copy_file_range, socket options, named semaphores (gaps.c)', async () => {
      await page.evaluate(async (memory) => {
        window.gapsbox = await window.boot({ rootfs: new URL('rootfs.h5img', location.href).href, memory });
      }, 3 * GiB);
      const r = await run('/opt/tests/gaps', []);
      assert.deepEqual(r, {
        code: 0,
        out: 'rights ok\ncopy_file_range ok\nsockopts ok\nsemaphores ok\nshared mappings ok\ngaps ok\n',
      });
      assert.deepEqual(await run('/opt/tests/gaps', ['memory']), { code: 0, out: `memory ${3 * GiB}\n` });
    });
  } finally {
    await page.evaluate(async () => {
      await window.gapsbox?.shutdown();
      delete window.gapsbox;
    });
    // The runner checks one worker-script download per page load: the second box's is not one of those.
    for (let i = requested.length - 1; i >= seen; i--) {
      if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
    }
  }

  const python = path.join(root, 'demo/apps/python3.wasm');
  if (!(await has('/usr/bin/python3')) || !(await has('/bin/busybox'))) return;
  if (!fs.readFileSync(python).includes(KERNEL_SEMAPHORES_IMPORT)) return;
  await step('python: multiprocessing (Pool with fork and forkserver, Queue, Lock, Event, pipes, SCM_RIGHTS)', async () => {
    const t0 = performance.now();
    const r = await capture('/bin/busybox', ['sh', '-c', PY_VARS + PY_MP_CASE.script]);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.out, PY_MP_CASE.expected);
    console.log(`  multiprocessing case: ${Math.round(performance.now() - t0)} ms`);
  });
}
