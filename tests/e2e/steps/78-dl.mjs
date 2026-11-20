// Dynamic loading in the browser (docs/dynamic-loading.md): the cases of
// tests/integration/dl-cases.ts that the page runs too. /opt/tests/dltest
// is in the root filesystem image (tests/programs/bin); its libraries
// (tests/programs/bin/dl) and the files it must refuse are written into the
// box from here (BAD_DIR). With VERBOSE, each case's time and dlopen()'s are printed
// (docs/architecture.md, 浏览器差异).
import fs from 'node:fs';
import path from 'node:path';
import { DL_CASES, LIB_DIR, badFiles, checkCase, checkRefused } from '../../integration/dl-cases.ts';
import { fillBox, serveHostFiles, urlPath } from '../host-files.mjs';

const LIBS = path.join(import.meta.dirname, '../../programs/bin/dl');
const PROG = '/opt/tests/dltest';

export default async function ({ page, step, assert, has, capture }) {
  if (!(await has(PROG))) return;
  const served = await serveHostFiles((p) => path.join(LIBS, path.basename(p)));
  try {
    await step('dl: the libraries and the files to refuse go into the box', async () => {
      const files = fs.readdirSync(LIBS).map((n) => ({ path: `${LIB_DIR}/${n}`, url: urlPath(`/${n}`), mode: 0o644 }));
      await page.evaluate(fillBox, { box: 'h5box', origin: served.origin, files, links: [] });
      const bad = badFiles(new Uint8Array(fs.readFileSync(path.join(LIBS, 'libbasic.so')))).filter((f) => f.bytes);
      // writeFile makes the directories (BAD_DIR) as needed.
      await page.evaluate(
        async (list) => {
          for (const f of list) await window.h5box.writeFile(f.path, new Uint8Array(f.bytes));
        },
        bad.map((f) => ({ path: f.path, bytes: [...f.bytes] })),
      );
      assert.equal(await has(`${LIB_DIR}/libsqlite.so`), true);
    });

    for (const c of DL_CASES) {
      await step(c.name, async () => {
        const t0 = performance.now();
        const r = await capture(PROG, c.args);
        const problem = checkCase(c, r.code, r.out);
        assert.equal(problem, null, `${problem}\n${r.out}`);
        if (process.env.VERBOSE) {
          const dlopen = /^bench: dlopen ([\d.]+) ms$/m.exec(r.out);
          console.log(`  ${Math.round(performance.now() - t0)} ms${dlopen ? `, dlopen of libsqlite.so ${dlopen[1]} ms` : ''}`);
        }
      });
    }

    await step('dl: every broken file is refused with a message; the process goes on', async () => {
      const files = badFiles(new Uint8Array(fs.readFileSync(path.join(LIBS, 'libbasic.so'))));
      const r = await capture(PROG, ['errors', ...files.map((f) => (f.path === '$PROG' ? PROG : f.path))]);
      assert.equal(r.code, 0, r.out);
      assert.equal(checkRefused(files, PROG, r.out), null, r.out);
    });
  } finally {
    await served.close();
  }
}
