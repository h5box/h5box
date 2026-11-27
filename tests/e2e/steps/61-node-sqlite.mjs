// node:sqlite in the browser (docs/node-sqlite.md): the full API, interop and
// WAL cases run under Node (tests/integration/nodejs-sqlite.test.ts); here we
// keep the representative multi-worker case (worker threads of one process
// locking each other out across browser Web Workers). Boots a box of its own
// with jsExecutables, as 50-nodejs does. Skipped without /usr/bin/node and its
// native library.
import { NODE_CASES } from '../../integration/sqlite-cases.ts';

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
    await step('Node.js: node:sqlite (worker threads locking each other out in browser workers)', async () => {
      const cases = NODE_CASES.filter((c) => c.browser);
      assert.ok(cases.length > 0, 'no NODE_CASES marked for browser');
      for (const [i, c] of cases.entries()) {
        const file = `/tmp/sq/case${i}.js`;
        const r = await run(['/usr/bin/node', file], { [file]: c.script });
        assert.equal(r.code, 0, `${c.name}\n${r.out}`);
        assert.equal(r.out, c.expected, c.name);
      }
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
