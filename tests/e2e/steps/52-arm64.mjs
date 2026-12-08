// AArch64 Linux programs in the browser (src/arm64, docs/arm64-jit.md): a box booted with `arm64: { jit: false }`
// runs the fixtures of tests/programs/arm64 on the core. The kernel fetches the core (arm64.core.wasm) when the
// first one is loaded and the process workers load arm64.js; then one booted with `arm64: true` runs them with the
// code translated to WebAssembly modules that the worker compiles as the program runs, and that the next process
// which runs the file takes from the file's cache (a buffer the kernel's worker makes and every process worker gets). What the
// programs do is tested in Node (tests/integration/arm64.test.ts): here it is the browser's workers, the script
// loaded on demand, and WebAssembly modules compiled in a worker while the guest runs.
import fs from 'node:fs';
import path from 'node:path';

export default async function ({ page, step, skip, assert, root, requested, downloads }) {
  const dir = path.join(root, 'tests', 'programs', 'arm64', 'bin');
  const programs = ['hello', 'hello-pie', 'threads', 'compute', 'smp'].map((name) => [name, [...fs.readFileSync(path.join(dir, name))]]);

  /** page.evaluate(...args) in a box of its own: the runner checks one worker-script download per page load, and this box's is not one of those. */
  const inBox = async (...args) => {
    const seen = requested.length;
    try {
      return await page.evaluate(...args);
    } finally {
      for (let i = requested.length - 1; i >= seen; i--) {
        if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
      }
    }
  };

  /** Boots a box with `arm64`, runs the fixtures in it and returns what they printed and how they ended. */
  const runAll = (arm64) =>
    inBox(
      async ([programs, arm64]) => {
        const box = await window.boot({ arm64 });
        try {
          for (const [name, bytes] of programs) await box.writeFile(`/tmp/${name}`, new Uint8Array(bytes), { mode: 0o755 });
          const run = async (name, args) => {
            let out = '';
            try {
              const code = await box.run(`/tmp/${name}`, args, { onStdout: (d) => (out += new TextDecoder().decode(d)) });
              return { code, out };
            } catch (err) {
              return { error: String(err), out };
            }
          };
          const t0 = performance.now();
          const compute = await run('compute', []);
          const ms = performance.now() - t0;
          // Again: with translation, from what the first run entered in the file's cache.
          const t1 = performance.now();
          const again = await run('compute', []);
          return {
            ms,
            again: performance.now() - t1,
            compute,
            computeAgain: again,
            hello: await run('hello', ['one']),
            pie: await run('hello-pie', ['one']),
            threads: await run('threads', ['threads']),
            signal: await run('threads', ['signal']),
            fork: await run('threads', ['fork']),
            order: await run('smp', ['order']),
            patch: await run('smp', ['patch']),
          };
        } finally {
          await box.shutdown();
        }
      },
      [programs, arm64],
    );

  const HELLO = /^hello from aarch64: argc=2\narg 1: one\n(?:.*\n)*machine=aarch64\nfib63=6557470319842 mulhi=1440672 div=-76923077\nfile: line 42\nsize=8 mode=644\n$/;
  const check = (r) => {
    assert.deepEqual(r.compute, { code: 0, out: '' });
    assert.deepEqual(r.computeAgain, { code: 0, out: '' });
    assert.equal(r.hello.code, 0, JSON.stringify(r.hello));
    assert.match(r.hello.out, HELLO);
    assert.match(r.pie.out, HELLO);
    assert.deepEqual(r.threads, { code: 0, out: 'threads: counter=80000 plain=80000 sum=100\n' });
    assert.deepEqual(r.signal, { code: 0, out: 'signal: got=10 fp=3.0\nrestart: n=1 c=x got=14\n' });
    assert.deepEqual(r.fork, { code: 0, out: 'fork: exited=1 code=7\n' });
    // Two threads' accesses in the order the architecture allows, and code one of them replaced run by the other.
    assert.deepEqual(r.order, { code: 0, out: 'order: sb=0 sb+dmb=0 mp=0 mp+dmb=0 spin=80000\n' });
    assert.deepEqual(r.patch, { code: 0, out: 'patch: the new code runs\n' });
  };

  await step('arm64: without the option an AArch64 executable does not run, and arm64.js is not loaded', async () => {
    const before = downloads('/arm64.js');
    const r = await runAll(undefined);
    assert.match(r.hello.error ?? '', /ENOEXEC/);
    assert.equal(downloads('/arm64.js'), before);
  });

  await step('arm64: static programs run interpreted on the core with { jit: false } (start-up, threads, signals, fork)', async () => {
    const before = [downloads('/arm64.js'), downloads('/arm64.core.wasm')];
    const r = await runAll({ jit: false });
    check(r);
    console.log(`  compute on the core: ${r.ms.toFixed(0)} ms; again: ${r.again.toFixed(0)} ms`);
    assert.ok(downloads('/arm64.js') > before[0], 'the process workers load arm64.js');
    assert.equal(downloads('/arm64.core.wasm'), before[1] + 1, 'the kernel fetches the core once, for all the processes');
  });

  await step('arm64: the same as by default, the code that runs often translated to WebAssembly in the worker', async () => {
    const r = await runAll(true);
    check(r);
    console.log(`  compute translated: ${r.ms.toFixed(0)} ms; again, taking the translations from the file's cache: ${r.again.toFixed(0)} ms`);
  });

  // A dynamically linked program: Alpine's BusyBox and musl's ld.so (tests/programs/arm64/fetch.mjs puts them under
  // demo/apps/arm64/alpine, which the server serves). The kernel's worker reads the name of the interpreter from shared
  // memory, which a browser's TextDecoder does not take; the processes after the first get the modules it compiled.
  const DYNAMIC = "arm64: a dynamically linked program (Alpine's BusyBox and musl's ld.so), translated, three times";
  if (!fs.existsSync(path.join(root, 'demo', 'apps', 'arm64', 'alpine', 'bin', 'busybox'))) skip(DYNAMIC, 'demo/apps/arm64/alpine is not there (node tests/programs/arm64/fetch.mjs)');
  else
    await step(DYNAMIC, async () => {
      const runs = await inBox(async () => {
        const box = await window.boot({ arm64: true });
        try {
          const get = async (p) => new Uint8Array(await (await fetch(`apps/arm64/alpine/${p}`)).arrayBuffer());
          await box.createDirectory('/lib', { recursive: true });
          await box.writeFile('/lib/ld-musl-aarch64.so.1', await get('lib/ld-musl-aarch64.so.1'), { mode: 0o755 });
          await box.writeFile('/tmp/busybox', await get('bin/busybox'), { mode: 0o755 });
          const runs = [];
          for (let i = 0; i < 3; i++) {
            let out = '';
            const t0 = performance.now();
            const code = await box.run('/tmp/busybox', ['sh', '-c', 'i=0; while [ $i -lt 3000 ]; do i=$((i+1)); done; echo $i'], { onStdout: (d) => (out += new TextDecoder().decode(d)) });
            runs.push({ code, out, ms: performance.now() - t0 });
          }
          return runs;
        } finally {
          await box.shutdown();
        }
      });
      for (const run of runs) assert.deepEqual({ code: run.code, out: run.out }, { code: 0, out: '3000\n' });
      console.log(`  BusyBox sh, 3000 rounds: ${runs.map((run) => run.ms.toFixed(0)).join(', ')} ms`);
    });
}
