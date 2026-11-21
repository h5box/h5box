// Dynamic loading in the browser (docs/dynamic-loading.md): the cases of
// tests/integration/dl-cases.ts that the page runs too. The program and its
// libraries (tests/programs/bin/dl: dltest.wasm, *.so) are not in the root
// filesystem image: they and the files the program must refuse (BAD_DIR) are
// written into the box from here. With VERBOSE, each case's time and
// dlopen()'s are printed (docs/architecture.md, 浏览器差异).
import fs from 'node:fs';
import path from 'node:path';
import { DL_CASES, LIB_DIR, badFiles, checkCase, checkRefused } from '../../integration/dl-cases.ts';
import { fillBox, serveHostFiles, urlPath } from '../host-files.mjs';

const LIBS = path.join(import.meta.dirname, '../../programs/bin/dl');
const PROG = '/opt/tests/dltest';

export default async function ({ page, step, assert, has, capture }) {
  const served = await serveHostFiles((p) => path.join(LIBS, path.basename(p)));
  try {
    await step('dl: the program, its libraries and the files to refuse go into the box', async () => {
      const libs = fs.readdirSync(LIBS).filter((n) => n.endsWith('.so'));
      const files = libs.map((n) => ({ path: `${LIB_DIR}/${n}`, url: urlPath(`/${n}`), mode: 0o644 }));
      files.push({ path: PROG, url: '/dltest.wasm', mode: 0o755 });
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
        const dlopen = /^bench: dlopen ([\d.]+) ms$/m.exec(r.out);
        console.log(`  ${Math.round(performance.now() - t0)} ms${dlopen ? `, dlopen of libsqlite.so (1.1 MB) ${dlopen[1]} ms` : ''}`);
        // 255 libraries: dlopen of some of them, a thread and a fork with them all.
        for (const l of r.out.match(/^lots: (dlopen|a thread|fork).*$/gm) ?? []) console.log(`  ${l}`);
      });
    }

    await step('dl: every broken file is refused with a message; the process goes on', async () => {
      const files = badFiles(new Uint8Array(fs.readFileSync(path.join(LIBS, 'libbasic.so'))));
      const r = await capture(PROG, ['errors', ...files.map((f) => (f.path === '$PROG' ? PROG : f.path))]);
      assert.equal(r.code, 0, r.out);
      assert.equal(checkRefused(files, PROG, r.out), null, r.out);
    });

    // What dlopen() does in a process worker, at sizes past the test libraries (numpy's largest is 3.8 MB):
    // compile a module synchronously, grow a function table.
    await step('dl: a worker compiles a 4 MB and a 16 MB module synchronously; a table grows to 2^20 slots', async () => {
      const r = await page.evaluate(async () => {
        const src = `onmessage = (e) => {
          const out = [];
          for (const mb of e.data) {
            const leb = (n) => { const b = []; do { let x = n & 127; n >>>= 7; if (n) x |= 128; b.push(x); } while (n); return b; };
            const body = [0, 0x41, 1]; // no locals; i32.const 1
            for (let i = 0; i < 680; i++) body.push(0x41, 1, 0x6a); // i32.const 1; i32.add
            body.push(0x0b);
            const fn = [...leb(body.length), ...body];
            const n = Math.floor((mb << 20) / fn.length);
            const code = new Uint8Array(fn.length * n + 5);
            const head = leb(n);
            code.set(head, 0);
            for (let i = 0; i < n; i++) code.set(fn, head.length + i * fn.length);
            const codeLen = head.length + n * fn.length;
            const funcs = [...leb(n), ...new Array(n).fill(0)];
            const parts = [[0, 0x61, 0x73, 0x6d, 1, 0, 0, 0], [1, 5, 1, 0x60, 0, 1, 0x7f], [3, ...leb(funcs.length), ...funcs], [10, ...leb(codeLen)]];
            const size = parts.reduce((s, p) => s + p.length, 0) + codeLen;
            const bytes = new Uint8Array(size);
            let at = 0;
            for (const p of parts) { bytes.set(p, at); at += p.length; }
            bytes.set(code.subarray(0, codeLen), at);
            const t0 = performance.now();
            const m = new WebAssembly.Module(bytes);
            const t1 = performance.now();
            new WebAssembly.Instance(m, {});
            out.push({ mb: size / 1048576, compile: t1 - t0, instantiate: performance.now() - t1 });
          }
          const t = new WebAssembly.Table({ initial: 0, element: 'anyfunc' });
          const t2 = performance.now();
          for (let i = 0; i < 1024; i++) t.grow(1024);
          out.push({ table: t.length, ms: performance.now() - t2 });
          postMessage(out);
        };`;
        const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
        try {
          return await new Promise((resolve, reject) => {
            w.onmessage = (e) => resolve(e.data);
            w.onerror = (e) => reject(new Error(e.message));
            w.postMessage([4, 16]);
          });
        } finally {
          w.terminate();
        }
      });
      for (const x of r) console.log(`  ${JSON.stringify(x, (k, v) => (typeof v === 'number' && !Number.isInteger(v) ? Math.round(v * 10) / 10 : v))}`);
      assert.equal(r.length, 3);
      assert.equal(r[2].table, 1 << 20);
    });
  } finally {
    await served.close();
  }
}
