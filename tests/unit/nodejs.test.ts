// Pure parts of the experimental Node.js runtime (src/nodejs): the command
// line, string encodings and the string decoder, URL components, CommonJS
// export detection, libuv error names.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createBufferBinding, createStringDecoderBinding, decodeBytes, encodeString } from '../../src/nodejs/bindings/buffer.ts';
import { parseEnv } from '../../src/nodejs/bindings/core.ts';
import { cjsExports } from '../../src/nodejs/bindings/modules.ts';
import { createUrlBinding } from '../../src/nodejs/bindings/url.ts';
import { parseCommandLine } from '../../src/nodejs/cli.ts';
import type { Runtime } from '../../src/nodejs/runtime.ts';
import { errmessage, errname } from '../../src/nodejs/uv.ts';

const UTF8 = 1;
const BASE64 = 2;
const UCS2 = 3;
const HEX = 5;
const BASE64URL = 7;

describe('Node.js runtime: command line', () => {
  it('picks the main script and keeps options apart from the program', () => {
    const run = parseCommandLine(['node', '--no-warnings', '-r', 'x', 'app.js', '--flag', 'a'], []);
    assert.equal(run.main, 'internal/main/run_main_module');
    assert.deepEqual(run.argv, ['node', 'app.js', '--flag', 'a']);
    assert.deepEqual(run.execArgv, ['--no-warnings', '-r', 'x']);
    assert.equal(run.options['--warnings'], false);
    assert.deepEqual(run.options['--require'], ['x']);
    assert.equal(run.options['--some-flag-nobody-set'], false);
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
  });

  it('reads dotenv files and names libuv errors', () => {
    assert.deepEqual(parseEnv('# c\nA=1\nexport B="two\\nlines"\nC = \'3\' # x\n'), { A: '1', B: 'two\nlines', C: '3' });
    assert.equal(errname(-2), 'ENOENT');
    assert.equal(errname(-4095), 'EOF');
    assert.equal(errmessage(-98), 'address already in use');
  });
});
