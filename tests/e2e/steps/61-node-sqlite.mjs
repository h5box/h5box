// node:sqlite in the browser (docs/node-sqlite.md): the scripts of
// tests/integration/sqlite-cases.ts (a database file; worker threads of one
// process locking each other out; WAL without shared memory), then, with
// python3, sqlite3 and BusyBox in the image, node:sqlite, Python's sqlite3 and
// the sqlite3 program writing one database at once and recovering the hot
// journal a killed writer left: the kernel's fcntl locks between processes in
// workers of their own; and WAL across processes (none of them gets WAL with
// shared memory; exclusive WAL one at a time; mmap rules). Boots a box of its
// own with jsExecutables, as 50-nodejs does. Skipped without /usr/bin/node
// and its native library.
import { INTEROP_EXPECTED, INTEROP_SCRIPT, NODE_CASES, SHARING_EXPECTED, SHARING_SCRIPT } from '../../integration/sqlite-cases.ts';

export default async function ({ page, step, assert, has, requested }) {
  if (!(await has('/usr/bin/node'))) return;
  const seen = requested.length;
  /** Runs `argv` in the step's box; resolves with its exit code and output. */
  const run = (argv, files = {}) =>
    page.evaluate(
      async ({ argv, files }) => {
        window.sqlbox ??= await window.boot({ rootfs: new URL('rootfs.h5img', location.href).href, jsExecutables: true });
        for (const [path, text] of Object.entries(files)) await window.sqlbox.writeFile(path, text);
        let out = '';
        const code = await window.sqlbox.run(argv[0], argv.slice(1), {
          cwd: '/tmp',
          onStdout: (d) => (out += new TextDecoder().decode(d)),
          onStderr: (d) => (out += new TextDecoder().decode(d)),
        });
        return { code, out };
      },
      { argv, files },
    );
  try {
    // A runtime built without its native library has no node:sqlite.
    if ((await run(['/bin/sh', '-c', 'mkdir -p /tmp/sq && node -p process.versions.sqlite'])).out === 'undefined\n') return;
    await step('Node.js: node:sqlite (a database file, worker threads locking each other out, WAL without shared memory)', async () => {
      for (const [i, c] of NODE_CASES.entries()) {
        const r = await run(['/usr/bin/node', `/tmp/sq/case${i}.js`], { [`/tmp/sq/case${i}.js`]: c.script });
        assert.equal(r.code, 0, `${c.name}\n${r.out}`);
        assert.equal(r.out, c.expected, c.name);
      }
    });
    for (const p of ['/usr/bin/python3', '/usr/bin/sqlite3', '/bin/busybox']) if (!(await has(p))) return;
    await step('Node.js: node:sqlite, Python and sqlite3 write one database at once, and recover a killed writer\'s hot journal', async () => {
      const t0 = performance.now();
      const r = await run(['/bin/busybox', 'sh', '-c', INTEROP_SCRIPT]);
      assert.equal(r.code, 0, r.out);
      assert.equal(r.out, INTEROP_EXPECTED);
      console.log(`  3 × 150 concurrent transactions and 3 hot-journal recoveries in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
    });
    await step('Node.js: WAL across processes (Python, sqlite3, node:sqlite): nothing lost, exclusive WAL one at a time', async () => {
      const r = await run(['/bin/busybox', 'sh', '-c', SHARING_SCRIPT]);
      assert.equal(r.code, 0, r.out);
      assert.equal(r.out, SHARING_EXPECTED);
    });
  } finally {
    await page.evaluate(async () => {
      await window.sqlbox?.shutdown();
      delete window.sqlbox;
    });
    // The runner checks one worker-script download per page load: this box's are not those.
    for (let i = requested.length - 1; i >= seen; i--) {
      if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
    }
  }
}
