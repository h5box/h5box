// zlib's Brotli in the experimental Node.js runtime (src/nodejs/bindings/
// brotli.ts, over the native library's Brotli) against this machine's Node:
// what one compresses the other decompresses, at every quality and several
// windows, empty and large input, one-shot, async and streamed in chunks cut
// anywhere; damaged and cut-off data fail with Node's errors. Skips itself
// without demo/apps/node.jsexe or without the native library in it.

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
