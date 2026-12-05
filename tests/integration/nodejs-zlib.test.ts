// zlib's Brotli and Zstandard in the experimental Node.js runtime
// (src/nodejs/bindings/brotli.ts and zstd.ts, over the native library)
// against this machine's Node: what one compresses the other decompresses, at
// every quality and several windows, empty and large input, one-shot, async
// and streamed in chunks cut anywhere; damaged and cut-off data fail with
// Node's errors. Skips itself without demo/apps/node.jsexe or without the
// native library in it; the Zstandard part also without a Node that has it.

import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import * as zlib from 'node:zlib';
import { boot, hasNode, nodeHasNative, type TestKernel } from './helpers.ts';

const skip = !hasNode()
  ? 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)'
  : !nodeHasNative() && 'needs the runtime built with demo/apps/node-native.wasmlib (tools/toolchain/build-node-native.sh)';

const { BROTLI_PARAM_QUALITY: QUALITY, BROTLI_PARAM_LGWIN: LGWIN, BROTLI_PARAM_MODE: MODE, BROTLI_MODE_TEXT } = zlib.constants;
const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

/** Text-like data that compresses (words from a small vocabulary) with some random bytes in it. */
function sample(size: number, seed = 1): Buffer {
  const words = ['brotli', 'box', 'kernel', 'stream', 'window', 'quality', 'zlib', 'node', '{"key": 1}', '\n'];
  let x = seed;
  const parts: string[] = [];
  let n = 0;
  while (n < size) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    const w = words[x % words.length] + (x % 7 ? ' ' : '');
    parts.push(w);
    n += w.length;
  }
  const out = Buffer.from(parts.join('')).subarray(0, size);
  randomBytes(Math.floor(size / 50)).copy(out, Math.floor(size / 3));
  return out;
}

describe('Node.js runtime: Brotli against native Node', { skip }, () => {
  let t: TestKernel;
  before(() => {
    t = boot({ kernel: { jsExecutables: true } });
    t.kernel.mkdirp('/tmp/br');
  });
  after(() => t.stop());

  /** Runs `script` with node in the box; returns its standard output. */
  const node = async (script: string): Promise<string> => {
    t.kernel.writeFile('/tmp/br/case.js', script, 0o644);
    const r = await t.exec(['/usr/bin/node', '/tmp/br/case.js'], { cwd: '/tmp/br' });
    assert.equal(r.code, 0, `exit ${r.code}\n${r.stderr}`);
    return r.stdout;
  };

  it('decompresses what native Node compresses: every quality, windows from 10 to 24, the large window, empty input', async () => {
    const plain = sample(200_000);
    const cases: [string, Buffer, zlib.BrotliOptions][] = [];
    for (let q = 0; q <= 11; q++) cases.push([`q${q}`, plain, { params: { [QUALITY]: q } }]);
    for (const w of [10, 16, 20, 24]) cases.push([`w${w}`, plain, { params: { [LGWIN]: w, [QUALITY]: 9 } }]);
    cases.push(['text', plain, { params: { [MODE]: BROTLI_MODE_TEXT } }]);
    cases.push(['empty', Buffer.alloc(0), {}]);
    cases.push(['random', randomBytes(70_000), {}]);
    const large = { params: { [zlib.constants.BROTLI_PARAM_LARGE_WINDOW]: 1, [LGWIN]: 26, [QUALITY]: 5 } };
    for (const [name, data, opts] of cases) t.kernel.writeFile(`/tmp/br/${name}.br`, zlib.brotliCompressSync(data, opts));
    t.kernel.writeFile('/tmp/br/large.br', zlib.brotliCompressSync(plain, large));
    const out = await node(`
      const zlib = require('zlib'); const fs = require('fs'); const crypto = require('crypto');
      const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
      const res = {};
      for (const name of ${JSON.stringify(cases.map(([name]) => name))}) res[name] = sha(zlib.brotliDecompressSync(fs.readFileSync(name + '.br')));
      const big = fs.readFileSync('large.br');
      try { zlib.brotliDecompressSync(big); res.largeDefault = 'no error'; } catch (e) { res.largeDefault = e.code; }
      res.large = sha(zlib.brotliDecompressSync(big, { params: { [zlib.constants.BROTLI_DECODER_PARAM_LARGE_WINDOW]: 1 } }));
      console.log(JSON.stringify(res));`);
    const res = JSON.parse(out);
    for (const [name, data] of cases) assert.equal(res[name], sha(data), name);
    assert.equal(res.large, sha(plain));
    // Native Node says the same of a large-window stream without the parameter.
    assert.throws(() => zlib.brotliDecompressSync(zlib.brotliCompressSync(plain, large)), { code: res.largeDefault });
  });

  it('more than 1 MiB: one-shot, async, and streamed in chunks cut anywhere; also with Node\'s flush operations', async () => {
    const plain = sample(3 << 20, 7);
    t.kernel.writeFile('/tmp/br/big.br', zlib.brotliCompressSync(plain, { params: { [QUALITY]: 5 } }));
    const out = await node(`
      const zlib = require('zlib'); const fs = require('fs'); const crypto = require('crypto'); const { Readable, pipeline } = require('stream');
      const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
      const br = fs.readFileSync('big.br');
      // Chunks of 1 to 3 bytes and up to 3000, cut at places that depend on nothing but this seed.
      let x = 42; const chunks = [];
      for (let at = 0; at < br.length;) { x = (x * 1103515245 + 12345) & 0x7fffffff; const n = 1 + (x % 5 === 0 ? x % 3 : x % 3000); chunks.push(br.subarray(at, at + n)); at += n; }
      const stream = (opts) => new Promise((resolve, reject) => {
        const parts = []; let events = 0;
        pipeline(Readable.from(chunks), zlib.createBrotliDecompress(opts), async function* (src) { for await (const p of src) { events++; parts.push(p); } }, (err) => err ? reject(err) : resolve([sha(Buffer.concat(parts)), events > 1]));
      });
      (async () => {
        const res = { sync: sha(zlib.brotliDecompressSync(br)), chunks: chunks.length };
        res.async = await new Promise((resolve, reject) => zlib.brotliDecompress(br, (err, out) => err ? reject(err) : resolve(sha(out))));
        res.streamed = await stream();
        // undici's settings for a Content-Encoding: br response.
        const F = zlib.constants.BROTLI_OPERATION_FLUSH;
        res.undici = await stream({ flush: F, finishFlush: F });
        res.small = await stream({ chunkSize: 64 });
        console.log(JSON.stringify(res));
      })();`);
    const res = JSON.parse(out);
    const want = sha(plain);
    assert.ok(res.chunks > 40, `${res.chunks} chunks`);
    assert.deepEqual([res.sync, res.async, res.streamed, res.undici, res.small], [want, want, [want, true], [want, true], [want, true]]);
  });

  it('compresses what native Node decompresses: qualities, windows, streams with flushes, a dictionary', async () => {
    const plain = sample(300_000, 3);
    t.kernel.writeFile('/tmp/br/plain', plain);
    const out = await node(`
      const zlib = require('zlib'); const fs = require('fs'); const C = zlib.constants;
      const plain = fs.readFileSync('plain');
      const res = {};
      for (let q = 0; q <= 11; q += q < 9 ? 3 : 1) res['q' + q] = zlib.brotliCompressSync(plain, { params: { [C.BROTLI_PARAM_QUALITY]: q } }).toString('base64');
      res.w10 = zlib.brotliCompressSync(plain, { params: { [C.BROTLI_PARAM_LGWIN]: 10, [C.BROTLI_PARAM_SIZE_HINT]: plain.length } }).toString('base64');
      res.empty = zlib.brotliCompressSync(Buffer.alloc(0)).toString('base64');
      // A stream that is flushed after each write: every piece decodes on its own.
      const enc = zlib.createBrotliCompress({ params: { [C.BROTLI_PARAM_QUALITY]: 4 } });
      const pieces = []; enc.on('data', (d) => pieces.push(d));
      // Text that the dictionary has: the stream refers to it, and decodes only with it.
      const dictionary = Buffer.from('a dictionary for the box: brotli kernel stream window quality');
      const text = Buffer.from('brotli kernel stream window quality, in the box. '.repeat(5));
      const withDict = zlib.brotliCompressSync(text, { dictionary });
      const codes = [undefined, Buffer.from('another one')].map((d) => { try { zlib.brotliDecompressSync(withDict, { dictionary: d }); return 'no error'; } catch (e) { return e.code; } });
      res.dictionary = [zlib.brotliDecompressSync(withDict, { dictionary }).equals(text), withDict.length < zlib.brotliCompressSync(text).length, ...codes];
      (async () => {
        const flushed = [];
        for (let i = 0; i < 4; i++) {
          enc.write(plain.subarray(i * 1000, (i + 1) * 1000));
          await new Promise((resolve) => enc.flush(resolve));
          flushed.push(Buffer.concat(pieces).toString('base64'));
        }
        enc.end();
        await new Promise((resolve) => enc.on('end', resolve));
        res.flushed = flushed; res.stream = Buffer.concat(pieces).toString('base64');
        res.async = (await new Promise((resolve, reject) => zlib.brotliCompress(plain, (err, out) => err ? reject(err) : resolve(out)))).toString('base64');
        console.log(JSON.stringify(res));
      })();`);
    const res = JSON.parse(out);
    const B = (s: string): Buffer => Buffer.from(s, 'base64');
    for (const name of ['q0', 'q3', 'q6', 'q9', 'q10', 'q11', 'w10', 'async']) assert.equal(sha(zlib.brotliDecompressSync(B(res[name]))), sha(plain), name);
    // The same library as native Node's at the same settings: much the same size.
    const q11 = zlib.brotliCompressSync(plain, { params: { [QUALITY]: 11 } }).length;
    assert.ok(Math.abs(B(res.q11).length - q11) < q11 / 50, `${B(res.q11).length} vs ${q11}`);
    assert.equal(zlib.brotliDecompressSync(B(res.empty)).length, 0);
    for (const [i, f] of res.flushed.entries()) {
      const d = zlib.createBrotliDecompress();
      const got = await new Promise<Buffer>((resolve) => {
        const parts: Buffer[] = [];
        d.on('data', (p: Buffer) => parts.push(p));
        d.write(B(f), () => d.flush(() => resolve(Buffer.concat(parts))));
      });
      assert.deepEqual(got, plain.subarray(0, (i + 1) * 1000), `after flush ${i}`);
      d.destroy();
    }
    assert.deepEqual(zlib.brotliDecompressSync(B(res.stream)), plain.subarray(0, 4000));
    assert.deepEqual(res.dictionary, [true, true, 'ERR__ERROR_FORMAT_DICTIONARY', 'ERR__ERROR_FORMAT_DICTIONARY']);
  });

  it('damaged, cut-off and invalid input fail as in native Node', async () => {
    const good = zlib.brotliCompressSync(sample(50_000, 5));
    const flipped = Buffer.from(good);
    flipped[Math.floor(flipped.length / 2)] ^= 0x5a;
    const inputs: Record<string, Buffer> = {
      flipped,
      garbage: Buffer.from('this is not brotli data at all'),
      cut: good.subarray(0, Math.floor(good.length / 2)),
      trailing: Buffer.concat([good, Buffer.from('junk')]),
    };
    for (const [name, data] of Object.entries(inputs)) t.kernel.writeFile(`/tmp/br/${name}`, data);
    /** What native Node makes of `data`: [code, errno, message] or the output's length. */
    const outcome = (f: () => Buffer): unknown => {
      try {
        return f().length;
      } catch (e) {
        const err = e as NodeJS.ErrnoException;
        return [err.code, err.errno, err.message];
      }
    };
    const out = await node(`
      const zlib = require('zlib'); const fs = require('fs'); const C = zlib.constants;
      const outcome = (f) => { try { return f().length; } catch (e) { return [e.code, e.errno, e.message]; } };
      const res = {};
      for (const name of ${JSON.stringify(Object.keys(inputs))}) {
        const data = fs.readFileSync(name);
        res[name] = outcome(() => zlib.brotliDecompressSync(data));
        res[name + ' flush'] = outcome(() => zlib.brotliDecompressSync(data, { finishFlush: C.BROTLI_OPERATION_FLUSH }));
      }
      res.async = new Promise((resolve) => zlib.brotliDecompress(fs.readFileSync('garbage'), (err) => resolve([err.code, err.errno, err.message])));
      res.param = outcome(() => zlib.createBrotliCompress({ params: { [C.BROTLI_PARAM_DISABLE_LITERAL_CONTEXT_MODELING]: 42 } }));
      res.decoderParam = outcome(() => zlib.createBrotliDecompress({ params: { 5: 1 } }));
      res.async.then((a) => { res.async = a; console.log(JSON.stringify(res)); });`);
    const res = JSON.parse(out);
    for (const [name, data] of Object.entries(inputs)) {
      assert.deepEqual(res[name], outcome(() => zlib.brotliDecompressSync(data)), name);
      assert.deepEqual(res[`${name} flush`], outcome(() => zlib.brotliDecompressSync(data, { finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH })), `${name} flush`);
    }
    // Brotli has no checksum: a flipped byte may well decode (to something else), as natively.
    assert.deepEqual(res.cut, ['Z_BUF_ERROR', -5, 'unexpected end of file']);
    assert.match(res.garbage[0], /^ERR__ERROR_FORMAT_/);
    assert.deepEqual(res.async, res.garbage);
    // No errno: JSON gives null.
    assert.deepEqual([res.param, res.decoderParam], Array(2).fill(['ERR_ZLIB_INITIALIZATION_FAILED', null, 'Initialization failed']));
  });

  it('speed: 16 MiB decompressed in the box and by native Node', async () => {
    const plain = sample(16 << 20, 11);
    const packed = zlib.brotliCompressSync(plain, { params: { [QUALITY]: 6 } });
    t.kernel.writeFile('/tmp/br/speed.br', packed);
    const t0 = performance.now();
    zlib.brotliDecompressSync(packed);
    const native = performance.now() - t0;
    const out = await node(`
      const zlib = require('zlib'); const fs = require('fs'); const crypto = require('crypto');
      const br = fs.readFileSync('speed.br');
      const t0 = performance.now(); const plain = zlib.brotliDecompressSync(br); const ms = performance.now() - t0;
      console.log(JSON.stringify({ ms, sha: crypto.createHash('sha256').update(plain).digest('hex') }));`);
    const res = JSON.parse(out);
    assert.equal(res.sha, sha(plain));
    const rate = (ms: number): string => `${((16 << 20) / 1e6 / (ms / 1000)).toFixed(0)} MB/s`;
    console.log(`  Brotli, 16 MiB decompressed: box ${Math.round(res.ms)} ms (${rate(res.ms)}), native Node ${Math.round(native)} ms (${rate(native)})`);
  });
});

const zstdSkip = skip || (typeof zlib.zstdCompressSync !== 'function' && 'needs a Node with zlib.zstd* to check against (22.15 or later)');

describe('Node.js runtime: Zstandard against native Node', { skip: zstdSkip }, () => {
  const C = zlib.constants;
  let t: TestKernel;
  before(() => {
    t = boot({ kernel: { jsExecutables: true } });
    t.kernel.mkdirp('/tmp/zs');
  });
  after(() => t.stop());

  const node = async (script: string): Promise<any> => {
    t.kernel.writeFile('/tmp/zs/case.js', script, 0o644);
    const r = await t.exec(['/usr/bin/node', '/tmp/zs/case.js'], { cwd: '/tmp/zs' });
    assert.equal(r.code, 0, `exit ${r.code}\n${r.stderr}`);
    return JSON.parse(r.stdout);
  };
  /** What native Node makes of `f`: [code, errno, message] or the output's length (as JSON has it). */
  const outcome = (f: () => unknown): unknown => {
    try {
      return (f() as Buffer).length;
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      return [err.code, err.errno ?? null, err.message];
    }
  };
  const OUTCOME = 'const outcome = (f) => { try { return f().length; } catch (e) { return [e.code, e.errno, e.message]; } };';

  it('decompresses what native Node compresses: levels, windows, long matching, checksums, several and skippable frames, a dictionary', async () => {
    const plain = sample(200_000, 2);
    const dictionary = Buffer.from('a dictionary for the box: zstd kernel stream window quality '.repeat(4));
    const cases: [string, Buffer, zlib.ZstdOptions][] = [];
    for (const level of [-5, 1, 3, 9, 19]) cases.push([`l${level}`, plain, { params: { [C.ZSTD_c_compressionLevel]: level } }]);
    for (const w of [10, 27]) cases.push([`w${w}`, plain, { params: { [C.ZSTD_c_windowLog]: w } }]);
    cases.push(['ldm', plain, { params: { [C.ZSTD_c_enableLongDistanceMatching]: 1 } }]);
    cases.push(['checksum', plain, { params: { [C.ZSTD_c_checksumFlag]: 1, [C.ZSTD_c_contentSizeFlag]: 0 } }]);
    cases.push(['empty', Buffer.alloc(0), {}]);
    cases.push(['random', randomBytes(70_000), {}]);
    cases.push(['dict', plain, { dictionary }]);
    for (const [name, data, opts] of cases) t.kernel.writeFile(`/tmp/zs/${name}.zst`, zlib.zstdCompressSync(data, opts));
    // Two frames back to back, and a skippable frame (magic 0x184D2A5?, length, contents) before them.
    const two = Buffer.concat([zlib.zstdCompressSync(plain.subarray(0, 1000)), zlib.zstdCompressSync(plain.subarray(1000, 5000))]);
    const skippable = Buffer.concat([Buffer.from([0x53, 0x2a, 0x4d, 0x18, 3, 0, 0, 0, 1, 2, 3]), two]);
    t.kernel.writeFile('/tmp/zs/two.zst', two);
    t.kernel.writeFile('/tmp/zs/skippable.zst', skippable);
    t.kernel.writeFile('/tmp/zs/dictionary', dictionary);
    const wide = zlib.zstdCompressSync(plain, { params: { [C.ZSTD_c_windowLog]: 28, [C.ZSTD_c_enableLongDistanceMatching]: 1 } });
    t.kernel.writeFile('/tmp/zs/wide.zst', wide);
    const res = await node(`
      const zlib = require('zlib'); const fs = require('fs'); const crypto = require('crypto'); const C = zlib.constants;
      ${OUTCOME}
      const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
      const dictionary = fs.readFileSync('dictionary');
      const res = {};
      for (const name of ${JSON.stringify(cases.map(([name]) => name))}) res[name] = sha(zlib.zstdDecompressSync(fs.readFileSync(name + '.zst'), name === 'dict' ? { dictionary } : {}));
      res.two = sha(zlib.zstdDecompressSync(fs.readFileSync('two.zst')));
      res.skippable = sha(zlib.zstdDecompressSync(fs.readFileSync('skippable.zst')));
      res.noDict = outcome(() => zlib.zstdDecompressSync(fs.readFileSync('dict.zst')));
      res.wideDefault = outcome(() => zlib.zstdDecompressSync(fs.readFileSync('wide.zst')));
      res.wide = sha(zlib.zstdDecompressSync(fs.readFileSync('wide.zst'), { params: { [C.ZSTD_d_windowLogMax]: 28 } }));
      console.log(JSON.stringify(res));`);
    for (const [name, data] of cases) assert.equal(res[name], sha(data), name);
    assert.equal(res.two, sha(plain.subarray(0, 5000)));
    assert.equal(res.skippable, sha(plain.subarray(0, 5000)));
    assert.equal(res.wide, sha(plain));
    const d = zlib.zstdCompressSync(plain, { dictionary });
    assert.deepEqual(res.noDict, outcome(() => zlib.zstdDecompressSync(d)));
    assert.deepEqual(res.wideDefault, outcome(() => zlib.zstdDecompressSync(wide)));
  });

  it('more than 1 MiB: one-shot, async, and streamed in chunks cut anywhere; also with undici\'s settings', async () => {
    const plain = sample(3 << 20, 8);
    t.kernel.writeFile('/tmp/zs/big.zst', zlib.zstdCompressSync(plain, { params: { [C.ZSTD_c_compressionLevel]: 5 } }));
    const res = await node(`
      const zlib = require('zlib'); const fs = require('fs'); const crypto = require('crypto'); const { Readable, pipeline } = require('stream');
      const C = zlib.constants;
      const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
      const zs = fs.readFileSync('big.zst');
      let x = 42; const chunks = [];
      for (let at = 0; at < zs.length;) { x = (x * 1103515245 + 12345) & 0x7fffffff; const n = 1 + (x % 5 === 0 ? x % 3 : x % 3000); chunks.push(zs.subarray(at, at + n)); at += n; }
      const stream = (opts) => new Promise((resolve, reject) => {
        const parts = []; let events = 0;
        pipeline(Readable.from(chunks), zlib.createZstdDecompress(opts), async function* (src) { for await (const p of src) { events++; parts.push(p); } }, (err) => err ? reject(err) : resolve([sha(Buffer.concat(parts)), events > 1]));
      });
      (async () => {
        const res = { sync: sha(zlib.zstdDecompressSync(zs)), chunks: chunks.length };
        res.async = await new Promise((resolve, reject) => zlib.zstdDecompress(zs, (err, out) => err ? reject(err) : resolve(sha(out))));
        res.streamed = await stream();
        // undici's settings for a Content-Encoding: zstd response.
        res.undici = await stream({ flush: C.ZSTD_e_continue, finishFlush: C.ZSTD_e_end, params: { [C.ZSTD_d_windowLogMax]: 23 } });
        res.small = await stream({ chunkSize: 64 });
        console.log(JSON.stringify(res));
      })();`);
    const want = sha(plain);
    assert.ok(res.chunks > 40, `${res.chunks} chunks`);
    assert.deepEqual([res.sync, res.async, res.streamed, res.undici, res.small], [want, want, [want, true], [want, true], [want, true]]);
  });

  it('compresses what native Node decompresses, byte for byte as native Node: levels, streams with flushes, pledged sizes, a dictionary', async () => {
    const plain = sample(300_000, 4);
    t.kernel.writeFile('/tmp/zs/plain', plain);
    const res = await node(`
      const zlib = require('zlib'); const fs = require('fs'); const C = zlib.constants;
      ${OUTCOME}
      const plain = fs.readFileSync('plain'); const b64 = (b) => b.toString('base64');
      const res = {};
      for (const level of [-5, 1, 3, 9, 19]) res['l' + level] = b64(zlib.zstdCompressSync(plain, { params: { [C.ZSTD_c_compressionLevel]: level } }));
      res.checksum = b64(zlib.zstdCompressSync(plain, { params: { [C.ZSTD_c_checksumFlag]: 1 } }));
      res.workers = b64(zlib.zstdCompressSync(plain, { params: { [C.ZSTD_c_nbWorkers]: 2 } }));
      res.empty = b64(zlib.zstdCompressSync(Buffer.alloc(0)));
      const dictionary = Buffer.from('zstd kernel stream window quality, in the box. ');
      res.dict = b64(zlib.zstdCompressSync(Buffer.from('zstd kernel stream window quality, in the box. '.repeat(5)), { dictionary }));
      res.badParam = outcome(() => zlib.createZstdCompress({ params: { [C.ZSTD_c_windowLog]: 100 } }));
      res.badPledge = outcome(() => zlib.createZstdCompress({ pledgedSrcSize: -1 }));
      res.wrongSize = outcome(() => zlib.zstdCompressSync(plain, { pledgedSrcSize: 10 }));
      const enc = zlib.createZstdCompress({ params: { [C.ZSTD_c_compressionLevel]: 4 } });
      const pieces = []; enc.on('data', (d) => pieces.push(d));
      (async () => {
        const flushed = [];
        for (let i = 0; i < 4; i++) {
          enc.write(plain.subarray(i * 1000, (i + 1) * 1000));
          await new Promise((resolve) => enc.flush(resolve));
          flushed.push(b64(Buffer.concat(pieces)));
        }
        enc.end();
        await new Promise((resolve) => enc.on('end', resolve));
        res.flushed = flushed; res.stream = b64(Buffer.concat(pieces));
        res.async = b64(await new Promise((resolve, reject) => zlib.zstdCompress(plain, (err, out) => err ? reject(err) : resolve(out))));
        res.pledged = b64(await new Promise((resolve, reject) => zlib.zstdCompress(plain, { pledgedSrcSize: plain.length }, (err, out) => err ? reject(err) : resolve(out))));
        console.log(JSON.stringify(res));
      })();`);
    const B = (s: string): Buffer => Buffer.from(s, 'base64');
    // The same zstd as native Node's, at the same settings: the same bytes.
    for (const level of [-5, 1, 3, 9, 19]) assert.ok(B(res[`l${level}`]).equals(zlib.zstdCompressSync(plain, { params: { [C.ZSTD_c_compressionLevel]: level } })), `level ${level}`);
    assert.ok(B(res.checksum).equals(zlib.zstdCompressSync(plain, { params: { [C.ZSTD_c_checksumFlag]: 1 } })));
    for (const name of ['workers', 'async', 'pledged']) assert.equal(sha(zlib.zstdDecompressSync(B(res[name]))), sha(plain), name);
    assert.equal(zlib.zstdDecompressSync(B(res.empty)).length, 0);
    const dictionary = Buffer.from('zstd kernel stream window quality, in the box. ');
    assert.equal(String(zlib.zstdDecompressSync(B(res.dict), { dictionary })), 'zstd kernel stream window quality, in the box. '.repeat(5));
    for (const [i, f] of res.flushed.entries()) {
      const d = zlib.createZstdDecompress();
      const got = await new Promise<Buffer>((resolve) => {
        const parts: Buffer[] = [];
        d.on('data', (p: Buffer) => parts.push(p));
        d.write(B(f), () => d.flush(() => resolve(Buffer.concat(parts))));
      });
      assert.deepEqual(got, plain.subarray(0, (i + 1) * 1000), `after flush ${i}`);
      d.destroy();
    }
    assert.deepEqual(zlib.zstdDecompressSync(B(res.stream)), plain.subarray(0, 4000));
    assert.deepEqual(res.badParam, outcome(() => zlib.createZstdCompress({ params: { [C.ZSTD_c_windowLog]: 100 } })));
    // Node 26's binding checks the pledged size (Node 22's lib/ did, with another message) ...
    assert.deepEqual(res.badPledge, ['ERR_OUT_OF_RANGE', null, 'pledgedSrcSize must be non-negative']);
    // And Node 26 holds a frame to its pledged size even when zstd sized it by the input (Node 22 does not).
    assert.deepEqual(res.wrongSize, ['ZSTD_error_srcSize_wrong', 72, 'Src size is incorrect']);
  });

  it('damaged, cut-off, trailing and invalid input fail as in native Node', async () => {
    const good = zlib.zstdCompressSync(sample(50_000, 6), { params: { [C.ZSTD_c_checksumFlag]: 1 } });
    const flipped = Buffer.from(good);
    flipped[Math.floor(flipped.length / 2)] ^= 0x5a;
    const inputs: Record<string, Buffer> = {
      flipped,
      garbage: Buffer.from('this is not zstd data at all'),
      cut: good.subarray(0, Math.floor(good.length / 2)),
      trailing: Buffer.concat([good, Buffer.from('junk')]),
      shortTrailing: Buffer.concat([good, Buffer.from([0x28, 0xb5])]),
      magicOnly: good.subarray(0, 4),
    };
    for (const [name, data] of Object.entries(inputs)) t.kernel.writeFile(`/tmp/zs/${name}`, data);
    const res = await node(`
      const zlib = require('zlib'); const fs = require('fs');
      ${OUTCOME}
      const res = {};
      for (const name of ${JSON.stringify(Object.keys(inputs))}) {
        const data = fs.readFileSync(name);
        res[name] = outcome(() => zlib.zstdDecompressSync(data));
        res[name + ' reject'] = outcome(() => zlib.zstdDecompressSync(data, { rejectGarbageAfterEnd: true }));
      }
      res.async = new Promise((resolve) => zlib.zstdDecompress(fs.readFileSync('garbage'), (err) => resolve([err.code, err.errno, err.message])));
      res.async.then((a) => { res.async = a; console.log(JSON.stringify(res)); });`);
    for (const name of ['flipped', 'garbage', 'trailing', 'shortTrailing']) assert.deepEqual(res[name], outcome(() => zlib.zstdDecompressSync(inputs[name])), name);
    for (const name of ['flipped', 'garbage']) assert.deepEqual(res[`${name} reject`], res[name], `${name} reject`);
    assert.deepEqual(res.async, res.garbage);
    // Node 26 (whose lib/ the runtime runs) reports a stream that stops inside a frame, and rejects
    // trailing data on request; the Node 22 that runs these tests returns what it decoded.
    const eof = ['Z_BUF_ERROR', -5, 'unexpected end of file'];
    const junk = ['ERR_TRAILING_JUNK_AFTER_STREAM_END', null, 'Trailing junk found after the end of the compressed stream'];
    assert.deepEqual([res.cut, res['cut reject'], res.magicOnly, res['magicOnly reject']], [eof, eof, eof, eof]);
    assert.deepEqual([res['trailing reject'], res['shortTrailing reject']], [junk, junk]);
  });

  it('speed: 16 MiB decompressed and compressed in the box and by native Node', async () => {
    const plain = sample(16 << 20, 12);
    const packed = zlib.zstdCompressSync(plain);
    t.kernel.writeFile('/tmp/zs/speed.zst', packed);
    let t0 = performance.now();
    zlib.zstdDecompressSync(packed);
    const native = performance.now() - t0;
    t0 = performance.now();
    zlib.zstdCompressSync(plain);
    const nativeC = performance.now() - t0;
    const res = await node(`
      const zlib = require('zlib'); const fs = require('fs'); const crypto = require('crypto');
      const zs = fs.readFileSync('speed.zst');
      let t0 = performance.now(); const plain = zlib.zstdDecompressSync(zs); const ms = performance.now() - t0;
      t0 = performance.now(); const again = zlib.zstdCompressSync(plain); const msC = performance.now() - t0;
      console.log(JSON.stringify({ ms, msC, same: again.equals(zs), sha: crypto.createHash('sha256').update(plain).digest('hex') }));`);
    assert.equal(res.sha, sha(plain));
    assert.equal(res.same, true);
    const rate = (ms: number): string => `${((16 << 20) / 1e6 / (ms / 1000)).toFixed(0)} MB/s`;
    console.log(`  Zstandard, 16 MiB: decompressed box ${rate(res.ms)}, native Node ${rate(native)}; compressed (level 3) box ${rate(res.msC)}, native Node ${rate(nativeC)}`);
  });
});

describe('Node.js runtime: zlib compatibility fixes', { skip: !hasNode() && 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)' }, () => {
  let t: TestKernel;
  before(() => {
    t = boot({ kernel: { jsExecutables: true } });
    t.kernel.mkdirp('/tmp/zl');
  });
  after(() => t.stop());

  const node = async (script: string): Promise<string> => {
    t.kernel.writeFile('/tmp/zl/case.js', `'use strict';\n(async () => {\n${script}\n})().catch((e) => { console.error(e); process.exit(1); });\n`, 0o644);
    const r = await t.exec(['/usr/bin/node', '/tmp/zl/case.js'], { cwd: '/tmp/zl' });
    assert.equal(r.code, 0, `exit ${r.code}\n${r.stderr}`);
    return r.stdout;
  };

  it('freezes zlib.constants with Z_MAX_CHUNK = Infinity and rejects spoofed buffer lengths', async () => {
    await node(`
      const assert = require('node:assert');
      const zlib = require('node:zlib');
      assert.strictEqual(zlib.constants.Z_MAX_CHUNK, Infinity);
      assert.throws(() => { zlib.constants.Z_OK = 1; }, TypeError);

      const spoofed = new Uint8Array(1).fill(0x41);
      Object.defineProperty(spoofed, 'length', { get: () => 5000 });
      Object.defineProperty(spoofed, 'byteLength', { get: () => 5000 });
      for (const fn of [zlib.deflateSync, zlib.gzipSync, zlib.inflateSync, zlib.gunzipSync]) {
        assert.throws(() => fn(spoofed), { name: 'RangeError', code: 'ERR_OUT_OF_RANGE' });
      }
    `);
  });

  it('handles multi-member gzip across chunk splits, trailing garbage, and rejectGarbageAfterEnd', async () => {
    await node(`
      const assert = require('node:assert');
      const zlib = require('node:zlib');
      const { DecompressionStream } = require('node:stream/web');

      const a = zlib.gzipSync('abc');
      const b = zlib.gzipSync('def');
      const both = Buffer.concat([a, b]);
      assert.strictEqual(zlib.gunzipSync(both).toString(), 'abcdef');
      assert.strictEqual(zlib.gunzipSync(Buffer.concat([both, Buffer.alloc(8)])).toString(), 'abcdef');
      assert.throws(() => zlib.gunzipSync(both, { rejectGarbageAfterEnd: true }), { code: 'ERR_TRAILING_JUNK_AFTER_STREAM_END' });

      // Split right between the two gzip magic bytes (0x1f | 0x8b).
      const gunzip = zlib.createGunzip();
      const chunks = [];
      gunzip.on('data', (c) => chunks.push(c));
      const done = new Promise((res, rej) => { gunzip.on('end', res); gunzip.on('error', rej); });
      gunzip.write(Buffer.concat([a, b.subarray(0, 1)]));
      gunzip.end(b.subarray(1));
      await done;
      assert.strictEqual(Buffer.concat(chunks).toString(), 'abcdef');

      // Unzip stops after a non-gzip deflate member.
      assert.strictEqual(zlib.unzipSync(Buffer.concat([zlib.deflateSync('abc'), zlib.deflateSync('def')])).toString(), 'abc');

      // DecompressionStream rejects trailing data for gzip.
      await assert.rejects(
        Array.fromAsync(new Blob([both]).stream().pipeThrough(new DecompressionStream('gzip'))),
        { name: 'TypeError' },
      );
    `);
  });

  it('reports Bad dictionary, supports params() before/during write, and guards reset()', async () => {
    await node(`
      const assert = require('node:assert');
      const zlib = require('node:zlib');
      const { finished } = require('node:stream/promises');

      // Bad dictionary message.
      const input = Buffer.from([0x78, 0xbb, 0x04, 0x09, 0x01, 0xa5]);
      await new Promise((resolve) => {
        const s = zlib.createInflate({ dictionary: Buffer.from('fail') });
        s.on('error', (err) => { assert.match(err.message, /Bad dictionary/); resolve(); });
        s.write(input);
      });

      // params() before write and mid-stream.
      const d = zlib.createDeflate({ level: 9 });
      const out = [];
      d.on('data', (c) => out.push(c));
      await new Promise((r) => d.params(0, zlib.constants.Z_DEFAULT_STRATEGY, r));
      d.write(Buffer.from('hello '));
      await new Promise((r) => d.params(6, zlib.constants.Z_DEFAULT_STRATEGY, r));
      d.end(Buffer.from('world'));
      await finished(d);
      assert.strictEqual(zlib.inflateSync(Buffer.concat(out)).toString(), 'hello world');

      // reset() during an active write throws; reset() after gzip emits incomplete output errors with ERR_ZLIB_INCOMPLETE_FRAME.
      const g1 = zlib.createGzip();
      g1.write('hello');
      assert.throws(() => g1.reset(), { message: 'Cannot reset zlib stream while a write is in progress' });
      g1.destroy();

      const g2 = zlib.createGzip();
      g2.resume();
      await new Promise((r) => g2.write('hello', r));
      g2.reset();
      g2.end('world');
      await assert.rejects(finished(g2), { code: 'ERR_ZLIB_INCOMPLETE_FRAME' });
    `);
  });

  it('params() from level 0 to 9, back to 0 and to 6 mid-stream: deflate and raw inflate natively to the input', async () => {
    const res = JSON.parse(await node(`
      const zlib = require('node:zlib');
      let x = 777;
      const rnd = (n) => { x = (x * 1103515245 + 12345) & 0x7fffffff; return x % n; };
      // Each piece repeats much of the one before it, so the next level finds matches in the window.
      const pieces = []; let prev = null;
      for (const size of [40000, 40000, 20000, 40000]) {
        const p = Buffer.alloc(size);
        for (let i = 0; i < size; i++) p[i] = prev && rnd(3) ? prev[i % prev.length] : 97 + rnd(20);
        pieces.push(p); prev = p;
      }
      const res = { plain: Buffer.concat(pieces).toString('base64') };
      for (const mode of ['deflate', 'raw']) {
        const z = mode === 'raw' ? zlib.createDeflateRaw({ level: 0 }) : zlib.createDeflate({ level: 0 });
        const chunks = []; z.on('data', (c) => chunks.push(c));
        const ended = new Promise((r) => z.on('end', r));
        for (const [i, level] of [0, 9, 0, 6].entries()) {
          await new Promise((r) => z.params(level, zlib.constants.Z_DEFAULT_STRATEGY, r));
          await new Promise((r) => z.write(pieces[i], r));
        }
        z.end();
        await ended;
        res[mode] = Buffer.concat(chunks).toString('base64');
      }
      console.log(JSON.stringify(res));`));
    const plain = Buffer.from(res.plain, 'base64');
    const same = (f: () => Buffer): boolean | string => {
      try {
        return f().equals(plain);
      } catch (e) {
        return `${(e as NodeJS.ErrnoException).code}: ${(e as Error).message}`;
      }
    };
    const got = { deflate: same(() => zlib.inflateSync(Buffer.from(res.deflate, 'base64'))), raw: same(() => zlib.inflateRawSync(Buffer.from(res.raw, 'base64'))) };
    assert.deepEqual(got, { deflate: true, raw: true });
  });

  it('a gzip member followed by garbage fails as in native Node: text, 1f 00 01 02, a lone 1f', async () => {
    const tails: Record<string, number[]> = { text: [...Buffer.from('xyz')], '1f00': [0x1f, 0x00, 1, 2], lone1f: [0x1f] };
    const outcome = (f: () => Buffer): unknown => {
      try {
        return f().toString();
      } catch (e) {
        const err = e as NodeJS.ErrnoException;
        return [err.code, err.errno, err.message];
      }
    };
    const member = zlib.gzipSync('abc');
    const want = Object.fromEntries(Object.entries(tails).map(([name, tail]) => {
      const data = Buffer.concat([member, Buffer.from(tail)]);
      return [name, [outcome(() => zlib.gunzipSync(data)), outcome(() => zlib.unzipSync(data))]];
    }));
    const res = JSON.parse(await node(`
      const zlib = require('node:zlib');
      const outcome = (f) => { try { return f().toString(); } catch (e) { return [e.code, e.errno, e.message]; } };
      const member = zlib.gzipSync('abc');
      // Written a byte at a time: the same error as in one go.
      const streamed = (data) => new Promise((resolve) => {
        const z = zlib.createGunzip(); const out = [];
        z.on('data', (c) => out.push(c));
        z.on('error', (e) => resolve([e.code, e.errno, e.message]));
        z.on('end', () => resolve(Buffer.concat(out).toString()));
        for (const b of data) z.write(Buffer.from([b]));
        z.end();
      });
      const res = {};
      for (const [name, tail] of Object.entries(${JSON.stringify(tails)})) {
        const data = Buffer.concat([member, Buffer.from(tail)]);
        res[name] = [outcome(() => zlib.gunzipSync(data)), outcome(() => zlib.unzipSync(data)), await streamed(data)];
      }
      console.log(JSON.stringify(res));`));
    for (const name of Object.keys(tails)) {
      assert.deepEqual(res[name].slice(0, 2), want[name], name);
      assert.deepEqual(res[name][2], want[name][0], `${name}, a byte at a time`);
    }
    assert.deepEqual([res.text[0][0], res['1f00'][0][0], res.lone1f[0][0]], ['Z_DATA_ERROR', 'Z_DATA_ERROR', 'Z_BUF_ERROR']);
  });
});
