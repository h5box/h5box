// C++ exceptions in the browser (docs/dynamic-loading.md, C++ 异常): first what
// the runtime relies on, that this engine lets the error of a trap through
// WebAssembly's catch_all handlers (in the page and in a worker, where
// processes run); then the cases of tests/integration/cxx-cases.ts. The
// programs and libraries (tests/programs/bin/cxx) are written into the box
// from here.
import fs from 'node:fs';
import path from 'node:path';
import { CATCH_ALL_EXPECTED, CXX_CASES, CXX_DIR, catchAllProbe, checkCxx } from '../../integration/cxx-cases.ts';
import { fillBox, serveHostFiles, urlPath } from '../host-files.mjs';

const BIN = path.join(import.meta.dirname, '../../programs/bin/cxx');
const PROG_DIR = '/opt/tests';

export default async function ({ page, step, assert, has, capture }) {
  await step("c++: the engine lets a trap's error through every catch_all, in the page and in a worker", async () => {
    assert.deepEqual(await page.evaluate(catchAllProbe), CATCH_ALL_EXPECTED);
    const inWorker = await page.evaluate(async (src) => {
      const w = new Worker(URL.createObjectURL(new Blob([`${src}\nonmessage = () => postMessage(catchAllProbe());`], { type: 'text/javascript' })));
      try {
        return await new Promise((resolve, reject) => {
          w.onmessage = (e) => resolve(e.data);
          w.onerror = (e) => reject(new Error(e.message));
          w.postMessage(0);
        });
      } finally {
        w.terminate();
      }
    }, `const catchAllProbe = ${catchAllProbe.toString()};`);
    assert.deepEqual(inWorker, CATCH_ALL_EXPECTED);
  });

  const served = await serveHostFiles((p) => path.join(BIN, path.basename(p)));
  try {
    await step('c++: the programs and their libraries go into the box', async () => {
      const files = fs.readdirSync(BIN).map((n) =>
        n.endsWith('.wasm')
          ? { path: `${PROG_DIR}/${n.slice(0, -5)}`, url: urlPath(`/${n}`), mode: 0o755 }
          : { path: `${CXX_DIR}/${n}`, url: urlPath(`/${n}`), mode: 0o644 },
      );
      await page.evaluate(fillBox, { box: 'h5box', origin: served.origin, files, links: [] });
      assert.equal(await has(`${CXX_DIR}/libcxa.so`), true);
    });

    const cxxCases = CXX_CASES.filter((c) => c.browser);
    assert.ok(cxxCases.length > 0, 'no CXX_CASES marked for browser');
    for (const c of cxxCases) {
      await step(c.name, async () => {
        const r = await capture(`${PROG_DIR}/${c.prog}`, c.args.map((a) => (a === '$DIR' ? CXX_DIR : a)));
        const problem = checkCxx(c, r.code, r.out);
        assert.equal(problem, null, `${problem}\n${r.out}`);
      });
    }
  } finally {
    await served.close();
  }
}
