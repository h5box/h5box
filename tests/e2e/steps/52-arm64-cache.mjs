// Browser IndexedDB persistence for AArch64 translation caches (src/arm64/cache-store.web.ts, arm64.cache.js):
//   - off by default: neither boot() nor boot({ arm64: true }) downloads arm64.cache.js or writes IndexedDB;
//   - with boot({ arm64: { cache: true } }): loads arm64.cache.js lazily, writes ArrayBuffer + meta on shutdown,
//     hits IndexedDB across a full page reload, and silently deletes + recovers from a corrupted IDB entry;
//   - frame mode: frame CSP allows arm64.cache.js, arm64.js and arm64.core.wasm;
//   - ephemeral / non-persistent browser context degrades cleanly without errors;
//   - dynamically linked Alpine bash loop (when demo/apps/arm64/alpine is present) persists and hits across reload.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { serveEmbedders } from '../embedders.mjs';

/** Builds a small static AArch64 ELF with `loopCount` independent hot leaf functions (guarantees >= loopCount cache records). */
function multiRecordElf(loopCount, exitCode) {
  const code = [];
  const funcsStart = loopCount * 2 + 3;
  for (let k = 0; k < loopCount; k++) {
    const funcWord = funcsStart + k * 4;
    const adrWord = k * 2;
    const byteOff = (funcWord - adrWord) * 4;
    const immlo = byteOff & 3;
    const immhi = (byteOff >>> 2) & 0x7ffff;
    code.push((0x10000001 | (immlo << 29) | (immhi << 5)) >>> 0);
    code.push(0xd63f0020);
  }
  code.push((0xd2800000 | ((exitCode & 0xffff) << 5)) >>> 0);
  code.push(0xd2800ba8);
  code.push(0xd4000001);
  for (let k = 0; k < loopCount; k++) {
    code.push(0xd2809602);
    code.push(0xf1000442);
    code.push(0x54ffffe1);
    code.push(0xd65f03c0);
  }
  const vaddr = 0x400000;
  const codeAt = 64 + 56;
  const bytes = new Uint8Array(codeAt + 4 * code.length);
  const dv = new DataView(bytes.buffer);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  dv.setUint16(16, 2, true);
  dv.setUint16(18, 183, true);
  dv.setUint32(20, 1, true);
  dv.setBigUint64(24, BigInt(vaddr + codeAt), true);
  dv.setBigUint64(32, 64n, true);
  dv.setUint16(52, 64, true);
  dv.setUint16(54, 56, true);
  dv.setUint16(56, 1, true);
  dv.setUint32(64, 1, true);
  dv.setUint32(68, 5, true);
  dv.setBigUint64(72, 0n, true);
  dv.setBigUint64(80, BigInt(vaddr), true);
  dv.setBigUint64(88, BigInt(vaddr), true);
  dv.setBigUint64(96, BigInt(bytes.length), true);
  dv.setBigUint64(104, BigInt(bytes.length), true);
  dv.setBigUint64(112, 4096n, true);
  code.forEach((w, i) => dv.setUint32(codeAt + 4 * i, w, true));
  return [...bytes];
}

async function setup() {
  const { boot } = await import('/dist/h5box.js');
  window.boot = (options = {}) => boot({ baseUrl: '/dist/', ...options });
  window.inspectIdb = () =>
    new Promise((resolve, reject) => {
      const req = indexedDB.open('h5box-arm64-cache-v1', 1);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'key' });
        if (!d.objectStoreNames.contains('data')) d.createObjectStore('data');
      };
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const d = req.result;
        const tx = d.transaction(['meta', 'data'], 'readonly');
        const mReq = tx.objectStore('meta').getAll();
        const kReq = tx.objectStore('data').getAllKeys();
        const vReq = tx.objectStore('data').getAll();
        tx.oncomplete = () => {
          const meta = mReq.result ?? [];
          const keys = kReq.result ?? [];
          const vals = vReq.result ?? [];
          const types = vals.map((v) => (v instanceof ArrayBuffer ? 'ArrayBuffer' : ArrayBuffer.isView(v) ? 'View' : typeof v));
          const sizes = vals.map((v) => (v && typeof v.byteLength === 'number' ? v.byteLength : -1));
          d.close();
          resolve({ meta, keys, types, sizes });
        };
        tx.onabort = () => {
          d.close();
          reject(tx.error);
        };
      };
    });
  window.corruptFirstIdbEntry = () =>
    new Promise((resolve, reject) => {
      const req = indexedDB.open('h5box-arm64-cache-v1', 1);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const d = req.result;
        const tx = d.transaction(['data'], 'readwrite');
        const s = tx.objectStore('data');
        const kReq = s.getAllKeys();
        let corruptedKey = null;
        kReq.onsuccess = () => {
          const keys = kReq.result ?? [];
          if (keys.length === 0) return;
          corruptedKey = keys[0];
          const gReq = s.get(corruptedKey);
          gReq.onsuccess = () => {
            const ab = gReq.result;
            const copy = new Uint8Array(ab.slice(0));
            copy[copy.byteLength - 4] ^= 0xff;
            s.put(copy.buffer, corruptedKey);
          };
        };
        tx.oncomplete = () => {
          d.close();
          resolve(corruptedKey);
        };
        tx.onabort = () => {
          d.close();
          reject(tx.error);
        };
      };
    });
}

export default async function ({ page, step, skip, assert, root }) {
  const browserType = page.context().browser().browserType();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-arm64-cache-e2e-'));
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  const bigElf = multiRecordElf(40, 7);
  let context = null;
  let ephemeral = null;
  const errors = [];

  try {
    context = await browserType.launchPersistentContext(profile, { viewport: { width: 1280, height: 800 } });
    const p = context.pages()[0] ?? (await context.newPage());
    p.on('console', (msg) => msg.type() === 'error' && errors.push(msg.text()));
    p.on('pageerror', (err) => errors.push(String(err)));

    const openPage = async () => {
      await p.goto(pages.pageAt());
      await p.evaluate(setup);
    };
    await openPage();

    const cacheScriptHits = () => pages.requested.filter((u) => u.split('?')[0].endsWith('/arm64.cache.js')).length;

    await step('arm64 cache: default off does not fetch arm64.cache.js or write IndexedDB', async () => {
      assert.equal(cacheScriptHits(), 0);
      const r = await p.evaluate(async (elf) => {
        const box = await window.boot({ arm64: true });
        try {
          await box.writeFile('/tmp/prog', new Uint8Array(elf), { mode: 0o755 });
          const code = await box.run('/tmp/prog', []);
          return { code };
        } finally {
          await box.shutdown();
        }
      }, bigElf);
      assert.equal(r.code, 7);
      assert.equal(cacheScriptHits(), 0, 'arm64: true must not request arm64.cache.js');
      const idb = await p.evaluate(() => window.inspectIdb());
      assert.equal(idb.meta.length, 0);
      assert.equal(idb.keys.length, 0);
    });

    await step('arm64 cache: persists to IndexedDB, hits across full page reload, and recovers from corruption', async () => {
      // Session 1: write to IDB on shutdown.
      const s1 = await p.evaluate(async (elf) => {
        const box = await window.boot({ arm64: { cache: true } });
        try {
          await box.writeFile('/tmp/prog', new Uint8Array(elf), { mode: 0o755 });
          const code = await box.run('/tmp/prog', []);
          return { code };
        } finally {
          await box.shutdown();
        }
      }, bigElf);
      assert.equal(s1.code, 7);
      assert.ok(cacheScriptHits() >= 1, 'arm64.cache.js loaded on demand');
      const idb1 = await p.evaluate(() => window.inspectIdb());
      assert.equal(idb1.meta.length, 1);
      assert.ok(idb1.meta[0].recordCount >= 40, `recordCount=${idb1.meta[0].recordCount}`);
      assert.equal(idb1.types[0], 'ArrayBuffer', 'stores ArrayBuffer, never Blob');
      assert.ok(idb1.sizes[0] > 48);

      // Session 2: full page reload -> reads cached entry cleanly.
      await p.reload();
      await p.evaluate(setup);
      const s2 = await p.evaluate(async (elf) => {
        const logs = [];
        const box = await window.boot({ arm64: { cache: true } });
        box.onLog((level, message) => logs.push(`[${level}] ${message}`));
        try {
          await box.writeFile('/tmp/prog', new Uint8Array(elf), { mode: 0o755 });
          const code = await box.run('/tmp/prog', []);
          return { code, logs };
        } finally {
          await box.shutdown();
        }
      }, bigElf);
      assert.equal(s2.code, 7);
      assert.ok(!s2.logs.some((l) => l.includes('corrupt')), `unexpected corrupt warning: ${s2.logs.join('\n')}`);

      // Corrupt the IDB payload, reload, and verify auto-recovery & re-persistence.
      const corruptedKey = await p.evaluate(() => window.corruptFirstIdbEntry());
      assert.equal(corruptedKey, idb1.meta[0].key);
      await p.reload();
      await p.evaluate(setup);
      const s3 = await p.evaluate(async (elf) => {
        const logs = [];
        const box = await window.boot({ arm64: { cache: true } });
        box.onLog((level, message) => logs.push(`[${level}] ${message}`));
        try {
          await box.writeFile('/tmp/prog', new Uint8Array(elf), { mode: 0o755 });
          const code = await box.run('/tmp/prog', []);
          return { code, logs };
        } finally {
          await box.shutdown();
        }
      }, bigElf);
      assert.equal(s3.code, 7);
      assert.ok(s3.logs.some((l) => l.includes('corrupt or mismatched')), `expected corruption warning, got:\n${s3.logs.join('\n')}`);

      // Session 4: healed entry restores cleanly with zero warnings.
      await p.reload();
      await p.evaluate(setup);
      const s4 = await p.evaluate(async (elf) => {
        const logs = [];
        const box = await window.boot({ arm64: { cache: true } });
        box.onLog((level, message) => logs.push(`[${level}] ${message}`));
        try {
          await box.writeFile('/tmp/prog', new Uint8Array(elf), { mode: 0o755 });
          const code = await box.run('/tmp/prog', []);
          return { code, logs };
        } finally {
          await box.shutdown();
        }
      }, bigElf);
      assert.equal(s4.code, 7);
      assert.ok(!s4.logs.some((l) => l.includes('corrupt')), `entry should be healed, got:\n${s4.logs.join('\n')}`);
    });

    await step('arm64 cache: two concurrent same-origin tabs writing the same IDB key succeed without corruption', async () => {
      const p2 = await context.newPage();
      p2.on('console', (msg) => msg.type() === 'error' && errors.push(msg.text()));
      p2.on('pageerror', (err) => errors.push(String(err)));
      try {
        await p2.goto(pages.pageAt());
        await p2.evaluate(setup);
        const runTab = (tab) =>
          tab.evaluate(async (elf) => {
            const box = await window.boot({ arm64: { cache: true } });
            try {
              await box.writeFile('/tmp/prog2', new Uint8Array(elf), { mode: 0o755 });
              return await box.run('/tmp/prog2', []);
            } finally {
              await box.shutdown();
            }
          }, multiRecordElf(42, 9));
        const codes = await Promise.all([runTab(p), runTab(p2)]);
        assert.deepEqual(codes, [9, 9]);
        await p.reload();
        await p.evaluate(setup);
        const check = await p.evaluate(async (elf) => {
          const logs = [];
          const box = await window.boot({ arm64: { cache: true } });
          box.onLog((level, message) => logs.push(`[${level}] ${message}`));
          try {
            await box.writeFile('/tmp/prog2', new Uint8Array(elf), { mode: 0o755 });
            return { code: await box.run('/tmp/prog2', []), logs };
          } finally {
            await box.shutdown();
          }
        }, multiRecordElf(42, 9));
        assert.equal(check.code, 9);
        assert.ok(!check.logs.some((l) => l.includes('corrupt')), check.logs.join('\n'));
      } finally {
        await p2.close().catch(() => {});
      }
    });

    await step('arm64 cache: works inside an isolated frame (frame CSP allows arm64.cache.js)', async () => {
      const r = await p.evaluate(
        async ([frameUrl, elf]) => {
          const box = await window.boot({ frame: frameUrl, arm64: { cache: true } });
          try {
            await box.writeFile('/tmp/prog', new Uint8Array(elf), { mode: 0o755 });
            const code = await box.run('/tmp/prog', []);
            return { code };
          } finally {
            await box.shutdown();
          }
        },
        [frameUrl, bigElf],
      );
      assert.equal(r.code, 7);
    });

    await step('arm64 cache: degrades cleanly in an ephemeral / non-persistent browser context', async () => {
      ephemeral = await page.context().browser().newContext({ viewport: { width: 1280, height: 800 } });
      const ep = await ephemeral.newPage();
      const epErrors = [];
      ep.on('console', (msg) => msg.type() === 'error' && epErrors.push(msg.text()));
      ep.on('pageerror', (err) => epErrors.push(String(err)));
      await ep.goto(pages.pageAt());
      await ep.evaluate(setup);
      const r = await ep.evaluate(async (elf) => {
        const runOnce = async () => {
          const box = await window.boot({ arm64: { cache: true } });
          try {
            await box.writeFile('/tmp/prog', new Uint8Array(elf), { mode: 0o755 });
            return await box.run('/tmp/prog', []);
          } finally {
            await box.shutdown();
          }
        };
        return [await runOnce(), await runOnce()];
      }, bigElf);
      assert.deepEqual(r, [7, 7]);
      assert.deepEqual(epErrors, []);
    });

    const ALPINE_STEP = 'arm64 cache: Alpine bash loop persists to IndexedDB and hits cleanly after reload';
    if (!fs.existsSync(path.join(root, 'demo', 'apps', 'arm64', 'alpine', 'bin', 'bash'))) {
      skip(ALPINE_STEP, 'demo/apps/arm64/alpine is not fetched');
    } else {
      await step(ALPINE_STEP, async () => {
        const runBash = () =>
          p.evaluate(async () => {
            const box = await window.boot({ arm64: { cache: true } });
            const logs = [];
            box.onLog((level, message) => logs.push(`[${level}] ${message}`));
            try {
              const get = async (rel) => new Uint8Array(await (await fetch(`/demo/apps/arm64/alpine/${rel}`)).arrayBuffer());
              await box.createDirectory('/lib', { recursive: true });
              await box.createDirectory('/usr/lib', { recursive: true });
              await box.writeFile('/lib/ld-musl-aarch64.so.1', await get('lib/ld-musl-aarch64.so.1'), { mode: 0o755 });
              // Copy readline + ncurses libs bash links against.
              for (const lib of ['libncursesw.so.6', 'libreadline.so.8']) {
                const res = await fetch(`/demo/apps/arm64/alpine/usr/lib/${lib}`);
                if (res.ok) await box.writeFile(`/usr/lib/${lib}`, new Uint8Array(await res.arrayBuffer()), { mode: 0o755 });
              }
              await box.writeFile('/tmp/bash', await get('bin/bash'), { mode: 0o755 });
              await box.writeFile('/tmp/busybox', await get('bin/busybox'), { mode: 0o755 });
              // Warm up core.wasm and worker pool before timing bash.
              await box.run('/tmp/busybox', ['true']);
              let out = '';
              const t0 = performance.now();
              const code = await box.run('/tmp/bash', ['-c', 's=0; for ((i=0;i<1000;i++)); do s=$((s+i)); done; echo $s'], {
                onStdout: (d) => (out += new TextDecoder().decode(d)),
              });
              const ms = performance.now() - t0;
              return { code, out, ms, logs };
            } finally {
              await box.shutdown();
            }
          });

        const cold = await runBash();
        assert.deepEqual({ code: cold.code, out: cold.out }, { code: 0, out: '499500\n' });
        const idbAfterCold = await p.evaluate(() => window.inspectIdb());
        const bashMeta = idbAfterCold.meta.find((m) => m.recordCount >= 100);
        assert.ok(bashMeta, `expected bash entry (>= 100 records) in IDB, got ${JSON.stringify(idbAfterCold.meta)}`);

        await p.reload();
        await p.evaluate(setup);
        const cached = await runBash();
        assert.deepEqual({ code: cached.code, out: cached.out }, { code: 0, out: '499500\n' });
        assert.ok(!cached.logs.some((l) => l.includes('corrupt')), cached.logs.join('\n'));
        console.log(`  Alpine bash loop (reload IDB): cold=${cold.ms.toFixed(1)} ms -> cached=${cached.ms.toFixed(1)} ms (${bashMeta.recordCount} records, ${(bashMeta.bytes / 1024).toFixed(0)} KiB)`);
      });
    }

    assert.deepEqual(errors, [], `browser console/page errors:\n${errors.join('\n')}`);
  } finally {
    await ephemeral?.close().catch(() => {});
    await context?.close().catch(() => {});
    await pages.close().catch(() => {});
    fs.rmSync(profile, { recursive: true, force: true });
  }
}
