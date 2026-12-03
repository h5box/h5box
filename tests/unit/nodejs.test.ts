// Pure parts of the experimental Node.js runtime (src/nodejs): the command
// line, string encodings and the string decoder, URL components, CommonJS
// export detection, libuv error names, V8's serialization format.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import v8 from 'node:v8';
import { Worker } from 'node:worker_threads';
import { createBufferBinding, createStringDecoderBinding, decodeBytes, encodeString } from '../../src/nodejs/bindings/buffer.ts';
import { ipv6Bytes } from '../../src/nodejs/bindings/cares.ts';
import { parseEnv } from '../../src/nodejs/bindings/core.ts';
import { createRewriteCache, mayContainCodeEval } from '../../src/nodejs/bindings/esm.ts';
import { decodeCachedEdits, DYNAMIC_EVAL_TAIL, DYNAMIC_IMPORT_HEAD, encodeCachedEdits, hashSource, type CachedEdit } from '../../src/nodejs/bindings/awaitcache.ts';
import { applyEdits, originalColumn } from '../../src/nodejs/edits.ts';
import { cjsExports } from '../../src/nodejs/bindings/modules.ts';
import { ValueDeserializer, ValueSerializer } from '../../src/nodejs/bindings/serdes.ts';
import { createUrlBinding } from '../../src/nodejs/bindings/url.ts';
import { normalizePath } from '../../src/nodejs/bindings/wasi.ts';
import { parseCommandLine } from '../../src/nodejs/cli.ts';
import type { Runtime } from '../../src/nodejs/runtime.ts';
import { SharedEnv } from '../../src/nodejs/shared-env.ts';
import { errmessage, errname } from '../../src/nodejs/uv.ts';
import { NATIVE_ENTRY, haveNative, libNative, libSources, loadLib } from '../../src/nodejs/lib.ts';
import { nativeEntry } from '../../tools/nodejs/build.mjs';

const UTF8 = 1;
const BASE64 = 2;
const UCS2 = 3;
const HEX = 5;
const BASE64URL = 7;

describe('Node.js runtime: the data after the program', () => {
  it('holds the builtins and, last, the native library, which is not a builtin', () => {
    const bytes = Buffer.from(Array.from({ length: 70000 }, (_, i) => (i * 131) & 255));
    assert.equal(haveNative(), false);
    loadLib(`fs 23\nmodule.exports = 'fs';\n${nativeEntry(bytes)}`);
    assert.equal(libSources.fs, "module.exports = 'fs';\n");
    assert.equal(NATIVE_ENTRY in libSources, false);
    assert.equal(haveNative(), true);
    assert.deepEqual(Buffer.from(encodeString(libNative!, 2)), bytes);
  });
});

describe('Node.js runtime: command line', () => {
  it('picks the main script and keeps options apart from the program', () => {
    const run = parseCommandLine(['node', '--no-warnings', '-r', 'x', 'app.js', '--flag', 'a'], []);
    assert.equal(run.main, 'internal/main/run_main_module');
    assert.deepEqual(run.argv, ['node', 'app.js', '--flag', 'a']);
    assert.deepEqual(run.execArgv, ['--no-warnings', '-r', 'x']);
    assert.equal(run.options['--warnings'], false);
    assert.deepEqual(run.options['--require'], ['x']);
    assert.equal(run.options['--frozen-intrinsics'], false);
    assert.equal(run.options['--some-flag-nobody-set'], undefined);
  });

  it('handles -e, -p, --version, - and NODE_OPTIONS', () => {
    const e = parseCommandLine(['node', '-p', '1+1', 'x'], ['NODE_OPTIONS=--input-type=module']);
    assert.equal(e.main, 'internal/main/eval_string');
    assert.equal(e.options['--eval'], '1+1');
    assert.equal(e.options['--print'], true);
    assert.equal(e.options['--input-type'], 'module');
    assert.deepEqual(e.execArgv, ['-p', '1+1']);
    assert.equal(parseCommandLine(['node', '-pe', '2'], []).options['--eval'], '2');
    assert.equal(parseCommandLine(['node', '-v'], []).main, 'version');
    assert.equal(parseCommandLine(['node'], []).main, 'stdin-or-repl');
    assert.deepEqual(parseCommandLine(['node', '-', 'a'], []).argv, ['node', 'a']);
  });
});

describe('Node.js runtime: encodings', () => {
  it('encodes and decodes like Buffer', () => {
    const bytes = encodeString('héllo €', UTF8);
    assert.equal(decodeBytes(bytes, UTF8), 'héllo €');
    assert.equal(decodeBytes(bytes, BASE64), Buffer.from('héllo €').toString('base64'));
    assert.equal(decodeBytes(bytes, BASE64URL), Buffer.from('héllo €').toString('base64url'));
    assert.equal(decodeBytes(encodeString('aÿz', UCS2), HEX), '6100ff007a00');
    assert.deepEqual([...encodeString(' aGk=\n', BASE64)], [104, 105]);
    assert.deepEqual([...encodeString('0aZZ', HEX)], [10]);
  });

  it('searches, compares and measures as node_buffer.cc does', () => {
    const b = createBufferBinding();
    const hay = encodeString('abcabc', UTF8);
    assert.equal(b.indexOfString(hay, 'bc', 0, UTF8, true), 1);
    assert.equal(b.indexOfString(hay, 'bc', -1, UTF8, false), 4);
    assert.equal(b.indexOfNumber(hay, 99, 3, true), 5);
    assert.equal(b.compare(encodeString('a', UTF8), encodeString('b', UTF8)), -1);
    assert.equal(b.byteLengthUtf8('€\ud800'), 6);
    assert.equal(b.atob('aGk='), 'hi');
    assert.equal(b.atob('a'), -1);
    assert.equal(b.btoa('Ā'), -1);
  });

  it('keeps an incomplete character for the next chunk (string_decoder)', () => {
    const sd = createStringDecoderBinding();
    const state = new Uint8Array(sd.kSize);
    state[sd.kEncodingField] = UTF8;
    const euro = encodeString('€', UTF8);
    assert.equal(sd.decode(state, euro.subarray(0, 2)), '');
    assert.equal(state[sd.kBufferedBytes], 2);
    assert.equal(sd.decode(state, euro.subarray(2)), '€');
    state[sd.kEncodingField] = BASE64;
    assert.equal(sd.decode(state, encodeString('abcd', UTF8)) + sd.flush(state), 'YWJjZA==');
  });
});

describe('Node.js runtime: URL components and module metadata', () => {
  const url = createUrlBinding({ host: { URL } } as unknown as Runtime);
  const parts = (href: string): Record<string, string> => {
    const out = url.parse(href, undefined, false) as string;
    const c = url.urlComponents as Uint32Array;
    const hostStart = out[c[2]] === '@' ? c[2] + 1 : c[2];
    return {
      protocol: out.slice(0, c[0]),
      username: out.slice(c[0] + 2, c[1]),
      hostname: out.slice(hostStart, c[3]),
      port: c[4] === 0xffffffff ? '' : String(c[4]),
      pathname: out.slice(c[5], c[6] !== 0xffffffff ? c[6] : c[7] !== 0xffffffff ? c[7] : undefined),
      hash: c[7] === 0xffffffff ? '' : out.slice(c[7]),
    };
  };

  it('splits a URL as ada does', () => {
    assert.deepEqual(parts('https://u:p@Example.com:8080/a/b?x=1#h'), {
      protocol: 'https:',
      username: 'u',
      hostname: 'example.com',
      port: '8080',
      pathname: '/a/b',
      hash: '#h',
    });
    assert.deepEqual(parts('file:///tmp/x y'), { protocol: 'file:', username: '', hostname: '', port: '', pathname: '/tmp/x%20y', hash: '' });
    assert.equal(url.parse('nope', undefined, false), undefined);
    assert.equal(url.pathToFileURL('/a%b#c', false), 'file:///a%25b%23c');
  });

  it('finds the exports of CommonJS modules', () => {
    const [names, reexports] = cjsExports(
      "exports.a = 1; module.exports.b = 2; exports['c-d'] = 3; Object.defineProperty(exports, 'e', {});\n" +
        "__exportStar(require('./star'), exports); if (exports.a === 1) {}",
    );
    assert.deepEqual([...names].sort(), ['a', 'b', 'c-d', 'e']);
    assert.deepEqual(reexports, ['./star']);
    assert.deepEqual([...cjsExports('module.exports = { x, y: 1, ...require("z") };')[0]], ['x', 'y']);
    assert.deepEqual(
      [...cjsExports('module.exports = { a, /* comment */ get b() { if (1) { return 2; } }, c() { return {}; }, "d": 4 };')[0]],
      ['a', 'b', 'c', 'd'],
    );
    // Earlier string literal `module.exports = {};` must not shadow a later multi-line export object (test/common/watch.js).
    assert.deepEqual(
      [...cjsExports("writeFileSync(p, 'module.exports = {};');\nmodule.exports = {\n  skipIfNoWatch,\n  testRunnerWatch,\n};\n")[0]],
      ['skipIfNoWatch', 'testRunnerWatch'],
    );
    // `export *` as Rollup (Vue) and Babel write it.
    const star = cjsExports(
      "var runtimeDom = require('@vue/runtime-dom');\nvar $x = _interopRequireWildcard(require(\"./x\"));\nvar unused = require('u');\n" +
        "Object.keys(runtimeDom).forEach(function (k) {\n  if (k !== 'default' && !Object.prototype.hasOwnProperty.call(exports, k)) exports[k] = runtimeDom[k];\n});\n" +
        'Object.keys($x).forEach((key) => { if (key === "default") return; Object.defineProperty(exports, key, { get: () => $x[key] }); });\n' +
        'Object.keys(unused).forEach(function (k) { console.log(k); });',
    );
    assert.deepEqual(star[1], ['@vue/runtime-dom', './x']);
  });

  it('reads dotenv files and names libuv errors', () => {
    assert.deepEqual(
      parseEnv('# c\nA=1\nexport B="two\\nlines"\nC = \'3\' # x\n'),
      Object.assign(Object.create(null), { A: '1', B: 'two\nlines', C: '3' }),
    );
    assert.equal(errname(-2), 'ENOENT');
    assert.equal(errname(-4095), 'EOF');
    assert.equal(errmessage(-98), 'address already in use');
  });
});

describe('Node.js runtime: V8 serialization format', () => {
  const plain = {
    isHostObject: () => false,
    writeHostObject: () => assert.fail('no host objects'),
    sharedArrayBufferId: () => assert.fail('no shared buffers'),
    cloneError: (message: string) => new Error(message),
  };
  const ours = (value: unknown): Buffer => {
    const ser = new ValueSerializer(plain);
    ser.writeHeader();
    ser.writeValue(value);
    return Buffer.from(ser.release());
  };
  const host = (value: unknown): Buffer => {
    const ser = new v8.Serializer();
    ser.writeHeader();
    ser.writeValue(value);
    return ser.releaseBuffer();
  };
  const read = (bytes: Uint8Array): unknown => {
    const des = new ValueDeserializer(bytes, { readHostObject: () => assert.fail('no host objects') });
    des.readHeader();
    return des.readValue();
  };

  it('writes what V8 writes', () => {
    const shared = { s: 'x' };
    const sparse: unknown[] = [1, , 3];
    const values = [
      undefined, null, true, false, 0, -1, 2 ** 31, -0, 1.5, NaN, 2n ** 70n, -(2n ** 64n), 0n, 'latin1 ÿ', 'two-byte ☃',
      [1, 'a', [2]], sparse, Object.assign([1, 2], { extra: true }), { a: 1, b: { c: [shared, shared] }, 7: 'index' },
      new Date(0), /a+b/giu, new Map<unknown, unknown>([[1, 'one'], ['k', { v: 2 }]]), new Set([1, 'x']),
      Object(1), Object('s'), Object(true), Object(5n), new Uint8Array([1, 2, 3]), new DataView(new ArrayBuffer(4), 1, 2),
      new Float64Array([1.5, -2]), new ArrayBuffer(3),
    ];
    for (const v of values) assert.deepEqual(ours(v), host(v), String(v));
  });

  it('reads what V8 writes', () => {
    const cyclic: Record<string, unknown> = { name: 'loop' };
    cyclic.self = cyclic;
    const views = new Uint8Array([5, 6, 7, 8]);
    const values = [
      { a: [1, 2n, 'é☃'], m: new Map([[1, new Set([2])]]), d: new Date(5), r: /x/y }, cyclic,
      { buf: views, half: views.subarray(2), wide: new Int16Array(views.buffer, 0, 1) }, [1, , 'hole'],
    ];
    for (const v of values) {
      assert.deepEqual(read(host(v)), v);
      assert.deepEqual(read(ours(v)), v);
    }
    const back = read(host({ buf: views, half: views.subarray(2) })) as { buf: Uint8Array; half: Uint8Array };
    assert.equal(back.buf.buffer, back.half.buffer);
  });

  it('carries errors and refuses what cannot be cloned', () => {
    const err = Object.assign(new RangeError('out', { cause: 'why' }), { code: 'X' });
    const copy = read(ours(err)) as RangeError;
    assert.ok(copy instanceof RangeError);
    assert.deepEqual([copy.message, copy.cause, copy.stack], ['out', 'why', err.stack]);
    assert.deepEqual(read(host(err)), copy);
    assert.throws(() => ours(() => 1), /could not be cloned/);
    assert.throws(() => ours(Symbol('s')), /Symbol\(s\) could not be cloned/);
    assert.throws(() => ours(Promise.resolve()), /#<Promise> could not be cloned/);
  });
});

describe('Node.js runtime: WASI paths and IPv6 addresses', () => {
  it('normalizes paths as uvwasi does (".." of a relative path stays)', () => {
    const cases: [string, string][] = [
      ['/sandbox/../outside.txt', '/outside.txt'],
      ['/sandbox/./a//b/', '/sandbox/a/b/'],
      ['/sandbox/subdir/..', '/sandbox'],
      ['/..', '/'],
      ['/', '/'],
      ['', '.'],
      ['.', '.'],
      ['a/./b/../c', 'a/c'],
      ['a/../..', '..'],
      ['../../x', '../../x'],
      ['../a/../b/', '../b/'],
    ];
    for (const [path, want] of cases) assert.equal(normalizePath(path), want, path);
  });

  it('reads IPv6 addresses as inet_pton does (convertIpv6StringToBuffer)', () => {
    // The URL parser canonicalizes IPv6 hosts: compare the groups it gives.
    const groups = (bytes: Uint8Array) => Array.from({ length: 8 }, (_, i) => ((bytes[2 * i] << 8) | bytes[2 * i + 1]).toString(16));
    for (const ip of ['::1', '::', 'fe80::1', '2001:db8::8a2e:370:7334', '1:2:3:4:5:6:7:8', '::ffff:127.0.0.1', '64:ff9b::192.0.2.33', '1::']) {
      const bytes = ipv6Bytes(ip);
      assert.ok(bytes, ip);
      assert.equal(new URL(`http://[${groups(bytes).join(':')}]/`).hostname, new URL(`http://[${ip}]/`).hostname, ip);
    }
    for (const bad of ['1:2:3:4:5:6:7:8:9', '1::2::3', ':::', 'g::1', '1.2.3.4', '1.2.3.4::', '12345::1', '1:2:3:4:5:6:7']) assert.equal(ipv6Bytes(bad), null, bad);
  });

  it('gives --eval a string default: util.parseArgs() tells -e from a script by its length', () => {
    assert.equal(parseCommandLine(['node', 'app.js'], []).options['--eval'], '');
  });
});

describe('Node.js runtime: lexical eval pre-filter and bounded rewrite cache', () => {
  it('skips eval in comments, strings, templates, regexes, and property accesses without false negatives', () => {
    const skipCases = [
      '// eval\nvar x = 1;',
      '/* eval */ var x = 1;',
      'const s = "eval"; const t = \'eval\';',
      'const t = `hello eval world`;',
      'const t = `hello ${1 + 2} eval world`;',
      'const t = `hello ${{ a: 1 }} eval world`;',
      'const r = /eval/g;',
      'obj.eval(1); obj?.eval; obj\n  .eval;',
      '#!/usr/bin/env node\n// eval\nconst y = (a + b) / 2;\n',
      'const x = (a + b) / c / d;\n/* eval */',
    ];
    for (const src of skipCases) assert.equal(mayContainCodeEval(src), false, src);

    const hitCases = [
      'eval("1")',
      '(0, eval)("1")',
      'eval ||= 0',
      'const t = `hello ${eval}`;',
      'const t = `hello ${{ a: `${(0, eval)("1")}` }}`;',
      'const r = /\'/; (0, eval)("1");',
      'if (x) /\'/.test(y); (0, eval)("1");',
      'if (x) /foo/*/; \n(0, eval)("1");',
      'a /* c */ /\'/; (0, eval)("1");',
      'function f() { return /\'/; }\n(0, eval)("1");',
      'const a = [...eval];',
    ];
    for (const src of hitCases) assert.equal(mayContainCodeEval(src), true, src);
  });

  it('finds every eval reference acorn finds: keyword-named properties and yield/of before /, templates, \\u escapes', () => {
    // Each source references the identifier eval (as acorn parses it); the pre-filter may over-report, never miss.
    const refs = [
      "eval",
      "\\u{65}val(\"x\")",
      "\\u0065val",
      "ev\\u0061l",
      "eval?.(\"1\")",
      "(0, eval)(\"1\")",
      "[eval][0](\"1\")",
      "({eval})",
      "var {a = eval} = {}",
      "f(...eval)",
      "tag`x` ; eval",
      "`${ {a: \"}\"} }` + eval",
      "`${ `${ \"}\" }` }`; eval",
      "`a${/}/.source}b`; eval",
      "`${ '`' }`; eval",
      "x = a / 2 / eval",
      "f() / eval",
      "({}) / eval",
      "a[0] / eval",
      "o.in / (0, eval)(\"1\")",
      "o.of / eval",
      "o.return / eval",
      "o.typeof / eval",
      "o.do / 2; eval",
      "var yield = 4; yield / (0,eval)(\"1\")",
      "x = y\n/eval/g",
      "if (a) /'/.test(s); eval",
      "if (a) /\"/.test(s)\neval",
      "<!-- c\neval",
      "--> c\neval",
      "#!/usr/bin/env node\neval",
      "// c\reval",
      "// c eval",
      "// c eval",
      "class A { #eval = 1; m(){ return eval } }",
      "x = a++ / eval",
      "x = b ? /a/ : eval",
      "a = 1 //*\neval",
      "export default /'/; (0,eval)(\"1\")",
      "x = y.default / eval",
      "x = a.new / (0,eval)(\"1\")",
      "x = a.case / eval",
      "x = a.else / eval",
      "x = a.void / eval",
      "x = a.delete / eval",
      "x = a.await / eval",
      "x = a.yield / eval",
      "x = a.instanceof / eval",
      "x = a.throw / eval",
      "x = this / eval",
      "x = a.this / (0, eval)(\"1\")",
      "x = `${a.in / 1}`; eval",
      "x = `${a}`/eval",
      "x = (a) /*a*/ / eval",
      "x = a / /`/; eval",
      "(0, ev\\u0061l)(\"1\")",
      "var of = 2; of / (0, eval)(\"1\")",
      "class A { delete() { return 1 } }\nx = a.delete / (0, eval)(\"1\")",
      "({}) / (0, eval)(\"1\") / 1",
      "x = a.typeof/(0,eval)(\"1\")",
      "x = `${`${a.in / 1}`}`; (0, eval)(\"1\")",
      "x = a . in / (0, eval)(\"1\")",
      "x = a.in / (0, eval)(\"1\")",
    ];
    assert.deepEqual(refs.filter((src) => !mayContainCodeEval(src)), []);
  });

  it('finds eval after a keyword spread or private name before /, after extends, and past HTML-like comments', () => {
    const refs = [
      "function* g() { return [...yield /'/, (0, eval)('Math=1;2')] }",
      "async function f() { return [...await /'/, (0, eval)('Math=1;2')] }",
      "x = [...typeof /'/, (0, eval)('Math=1;2')]",
      "x = [...void /'/, (0, eval)('Math=1;2')]",
      "class C { #in = 1; m() { return this.#in / (0, eval)('Math=1;2') / 1 } }",
      "class C { #new = 1; m() { return this.#new / (0, eval)('Math=1;2') / 1 } }",
      "class C { #delete = 1; m() { return this.#delete/(0, eval)('Math=1;2')/1 } }",
      "class A extends /'/ { m() { return (0, eval)('Math=1;2') } }",
      "x <!-- `\n(0, eval)('Math=1;2'); var t = `a`;",
      "x = 1\n--> `\n(0, eval)('Math=1;2'); var t = `a`;",
    ];
    assert.deepEqual(refs.filter((src) => !mayContainCodeEval(src)), []);
  });

  it('caches rewrites with LRU eviction and caps entry and total bytes', () => {
    const cache = createRewriteCache(3, 100, 40);
    const k = (inVm: boolean) => ({ inVm, awaits: false, opt: 0, referrer: 'a.js' });

    cache.set('s1', { ...k(true), edits: [], out: 's1' });
    cache.set('s2', { ...k(true), edits: [], out: 's2' });
    cache.set('s3', { ...k(true), edits: [], out: 's3' });
    // Touch s1 so s2 becomes the LRU entry.
    assert.ok(cache.get('s1', true, false, 0, 'a.js'));
    assert.equal(cache.get('s1', false, false, 0, 'a.js'), null);
    cache.set('s4', { ...k(true), edits: [], out: 's4' });
    assert.equal(cache.get('s2', true, false, 0, 'a.js'), null);
    assert.ok(cache.get('s1', true, false, 0, 'a.js'));
    assert.ok(cache.get('s3', true, false, 0, 'a.js'));
    assert.ok(cache.get('s4', true, false, 0, 'a.js'));

    // Single entry exceeding maxEntryBytes is skipped without evicting existing entries.
    const big = 'x'.repeat(50);
    cache.set(big, { ...k(true), edits: [], out: big });
    assert.equal(cache.get(big, true, false, 0, 'a.js'), null);
    assert.ok(cache.get('s4', true, false, 0, 'a.js'));

    // Total byte budget evicts older entries even before maxEntries is hit.
    const cache2 = createRewriteCache(10, 50, 40);
    const a = 'a'.repeat(30);
    const b = 'b'.repeat(30);
    cache2.set(a, { ...k(true), edits: [], out: a });
    cache2.set(b, { ...k(true), edits: [], out: b });
    assert.equal(cache2.get(a, true, false, 0, 'a.js'), null);
    assert.ok(cache2.get(b, true, false, 0, 'a.js'));
  });

  it('encodes and decodes binary cached rewrite edits including dynamic import/eval markers and rejects corrupt data', () => {
    const src = 'async function f(){ eval(await import("./x")); }';
    const edits: CachedEdit[] = [
      { start: 19, end: 19, text: 'let __h5box_t, __h5box_a;' },
      { start: 25, end: 25, text: '__h5box_eval(' },
      { start: 25, end: 30, text: '__h5box_ac.r(await (__h5box_t =' },
      { start: 31, end: 38, text: '', dynamic: DYNAMIC_IMPORT_HEAD },
      { start: 44, end: 44, text: ', __h5box_a = __h5box_ac.c(), __h5box_t), __h5box_a, __h5box_a = __h5box_t = void 0)' },
      { start: 44, end: 44, text: '', dynamic: DYNAMIC_EVAL_TAIL },
    ];
    const encoded = encodeCachedEdits(edits);
    const decoded = decodeCachedEdits(encoded, src.length);
    assert.deepEqual(decoded, edits);

    // Empty edit list round-trips in 12 bytes.
    const empty = encodeCachedEdits([]);
    assert.equal(empty.byteLength, 12);
    assert.deepEqual(decodeCachedEdits(empty, 0), []);

    // Bad magic, truncation, out-of-range offsets, and bad string index all safely return null.
    const badMagic = encoded.slice();
    badMagic[0] ^= 0xff;
    assert.equal(decodeCachedEdits(badMagic, src.length), null);
    assert.equal(decodeCachedEdits(encoded.subarray(0, encoded.length - 4), src.length), null);
    assert.equal(decodeCachedEdits(encoded, 10), null);
    const badCode = encoded.slice();
    new DataView(badCode.buffer).setInt32(badCode.length - 4, 999, true);
    assert.equal(decodeCachedEdits(badCode, src.length), null);
    for (const fieldOffset of [4, 8]) {
      const huge = new Uint8Array(12);
      const dv = new DataView(huge.buffer);
      dv.setUint32(0, 0x32453548, true);
      dv.setUint32(fieldOffset, 0xffffffff, true);
      assert.equal(decodeCachedEdits(huge, src.length), null);
    }

    // hashSource distinguishes content, length, and rewrite mode flags.
    assert.equal(hashSource(src, 3), hashSource(src, 3));
    assert.notEqual(hashSource(src, 1), hashSource(src, 3));
    assert.notEqual(hashSource(src, 3), hashSource(src + ' ', 3));
    assert.notEqual(hashSource('abcde', 1), hashSource('abxde', 1));
  });

  it('applies pre-sorted edits identically with and without column tracking across multiple lines', () => {
    const src = 'line1();\nconst x = await foo(\n  bar\n);\nconst y = await baz();\ntail();\n';
    const edits = [
      { start: 19, end: 24, text: '__h5box_ac.r(await (__h5box_t =' },
      { start: 38, end: 38, text: '))' },
      { start: 50, end: 55, text: '__h5box_ac.r(await (__h5box_t =' },
      { start: 61, end: 61, text: '))' },
    ];
    const tracked = applyEdits(src, edits, '', '/edits-test.js', true);
    const untracked = applyEdits(src, edits, '', undefined, true);
    assert.equal(untracked, tracked);
    // Line 2: "const x = " (col 1..10) unchanged; "foo(" starts at orig col 17, shifted right by 26 chars to col 43.
    assert.equal(originalColumn('/edits-test.js', 2, 1), 1);
    assert.equal(originalColumn('/edits-test.js', 2, 43), 17);
    // Line 5: "baz()" starts at orig col 17, shifted right by 26 chars to col 43.
    assert.equal(originalColumn('/edits-test.js', 5, 43), 17);
    // Line 6 (after last edit): unmoved.
    assert.equal(originalColumn('/edits-test.js', 6, 3), 3);
  });
});

describe('Node.js runtime: SharedEnv killed-thread recovery', () => {
  it('releases H_LOCK via CAS so a stale owner cannot clear another thread lock', () => {
    const env = SharedEnv.create({ A: '1' }, () => true, 10);
    const hdr = new Int32Array(env.sab, 0, 8);
    // Simulate tid 20 owning H_LOCK while stale tid 10 runs unlock().
    Atomics.store(hdr, 0, 20);
    (env as unknown as { unlock(): void }).unlock();
    assert.equal(Atomics.load(hdr, 0), 20, 'stale owner must not clear H_LOCK held by another tid');
    // The real owner releasing via CAS clears H_LOCK to 0.
    const env20 = new SharedEnv(env.sab, () => true, 20);
    (env20 as unknown as { unlock(): void }).unlock();
    assert.equal(Atomics.load(hdr, 0), 0);
  });

  it('recovers when a killed writer leaves H_SEQ odd with H_LOCK === 0 instead of spinning forever', async () => {
    const env = SharedEnv.create({ A: '1', B: 'two' }, () => true, 10);
    const hdr = new Int32Array(env.sab, 0, 8);
    // Leave H_LOCK unlocked (0) while H_SEQ is odd (simulating a zombie writer after lock reclamation).
    Atomics.store(hdr, 0, 0);
    Atomics.store(hdr, 1, Atomics.load(hdr, 1) | 1);

    const sharedEnvUrl = new URL('../../src/nodejs/shared-env.ts', import.meta.url).href;
    const result = await new Promise<{ ok: boolean; store?: Record<string, string>; seq?: number; lock?: number }>((resolve, reject) => {
      const w = new Worker(
        `import { parentPort, workerData } from 'node:worker_threads';
         const { SharedEnv } = await import(workerData.url);
         const reader = new SharedEnv(workerData.sab, () => true, 20);
         const store = Object.create(null);
         reader.sync(store);
         const hdr = new Int32Array(workerData.sab, 0, 8);
         parentPort.postMessage({ ok: true, store: { ...store }, seq: Atomics.load(hdr, 1), lock: Atomics.load(hdr, 0) });`,
        { eval: true, workerData: { sab: env.sab, url: sharedEnvUrl } },
      );
      const timer = setTimeout(() => {
        void w.terminate();
        resolve({ ok: false });
      }, 1500);
      w.once('message', (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      w.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    assert.equal(result.ok, true, 'sync() spun forever on odd H_SEQ with H_LOCK === 0');
    assert.deepEqual(result.store, { A: '1', B: 'two' });
    assert.equal((result.seq! & 1), 0, 'H_SEQ should be restored to even');
    assert.equal(result.lock, 0, 'H_LOCK should be released');
  });
});

