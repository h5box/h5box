// The desktop's notepad (docs/desktop.md 记事本, src/display/notepad.ts): how a file's bytes are its text and back (the
// encodings it edits and those it only shows), its line endings, the words in both languages, and what its script
// (dist/desktop.notepad.js) holds.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fileWords, notepadWindowWords, notepadWords, windowWords } from '../../src/display/files/words.ts';
import { decode, encode, endingOf, endingsOf } from '../../src/display/notepad.ts';

const bytes = (...parts: (number[] | string)[]): Uint8Array => new Uint8Array(parts.flatMap((p) => (typeof p === 'string' ? [...new TextEncoder().encode(p)] : p)));
/** Through a textarea and back unchanged: every ending LF, saved with the ending it had. */
const again = (b: Uint8Array, lang = 'en'): Uint8Array => {
  const d = decode(b, lang);
  return encode(d.text.replace(/\r\n?/g, '\n'), endingOf(endingsOf(d.text)).eol, d.encoding, d.bom);
};

describe("the desktop's notepad (notepad.ts)", () => {
  it('UTF-8 (with its mark or without) and UTF-16 with its mark are edited, and saved back to the same bytes', () => {
    for (const b of [bytes('héllo\n世界\n'), bytes([0xef, 0xbb, 0xbf], 'a\r\nb\r\n'), bytes(''), bytes([0xff, 0xfe, 0x61, 0, 0x0d, 0, 0x0a, 0, 0x3d, 0xd8, 0x00, 0xde]), bytes([0xfe, 0xff, 0, 0x61, 0, 0x0a])]) {
      const d = decode(b, 'en');
      assert.equal(d.editable, true, JSON.stringify(d));
      assert.deepEqual(again(b), b);
    }
    assert.deepEqual([decode(bytes([0xef, 0xbb, 0xbf], 'x'), 'en').bom, decode(bytes('x'), 'en').bom], [true, false]);
    assert.equal(decode(bytes([0xff, 0xfe, 0x61, 0]), 'en').text, 'a');
  });

  it('what is not UTF-8 is read as the language\'s older encoding and only shown; what has a NUL, or is bad UTF-16, is no text', () => {
    const gbk = bytes([0xc4, 0xe3, 0xba, 0xc3]);
    assert.deepEqual([decode(gbk, 'zh-CN').text, decode(gbk, 'zh-CN').encoding, decode(gbk, 'zh-CN').editable, decode(gbk, 'zh-CN').why], ['你好', 'gb18030', false, 'legacy']);
    assert.deepEqual([decode(bytes([0xe9]), 'en').text, decode(bytes([0xe9]), 'en').encoding, decode(bytes([0xe9]), 'en').editable], ['é', 'windows-1252', false]);
    assert.deepEqual([decode(bytes('a', [0], 'b'), 'en').editable, decode(bytes('a', [0], 'b'), 'en').why], [false, 'notText']);
    // An odd byte, or half a surrogate pair.
    for (const b of [bytes([0xff, 0xfe, 0x61]), bytes([0xff, 0xfe, 0x3d, 0xd8, 0x61, 0])]) assert.deepEqual([decode(b, 'en').editable, decode(b, 'en').why], [false, 'notText']);
    assert.throws(() => encode('x', '\n', 'gb18030', false));
  });

  it('line endings: all CRLF saved CRLF, all LF saved LF; mixed (or a CR alone) said so, saved as the most of them', () => {
    assert.deepEqual(endingsOf('a\r\nb\nc\rd\r\n'), { crlf: 2, lf: 1, cr: 1 });
    assert.deepEqual(endingOf(endingsOf('a\r\nb\r\n')), { eol: '\r\n', mixed: false, onlyCr: false });
    assert.deepEqual(endingOf(endingsOf('a\nb\n')), { eol: '\n', mixed: false, onlyCr: false });
    assert.deepEqual(endingOf(endingsOf('no ending')), { eol: '\n', mixed: false, onlyCr: false });
    assert.deepEqual(endingOf(endingsOf('a\r\nb\r\nc\n')), { eol: '\r\n', mixed: true, onlyCr: false });
    assert.deepEqual(endingOf(endingsOf('a\r\nb\nc\n')), { eol: '\n', mixed: true, onlyCr: false });
    // CR alone, all of them: the old endings, said so (not "mixed"); saved as LF all the same.
    assert.deepEqual(endingOf(endingsOf('a\rb\r')), { eol: '\n', mixed: true, onlyCr: true });
    assert.deepEqual(endingOf(endingsOf('a\rb\n')), { eol: '\n', mixed: true, onlyCr: false });
    assert.deepEqual(encode('a\nb\n', '\r\n', 'utf-8', false), bytes('a\r\nb\r\n'));
  });

  it('has every word in both languages: each Chinese one in Chinese, not left in English', () => {
    for (const words of [notepadWords, notepadWindowWords]) {
      const [zh, en] = [words('zh-CN'), words('en')];
      assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
      for (const [key, v] of Object.entries(en)) {
        assert.ok(v.length > 0, key);
        assert.match(zh[key as keyof typeof zh], /[\u4e00-\u9fff]/, `zh ${key}`);
      }
    }
    assert.deepEqual([notepadWords('zh-TW').title, notepadWords('fr').title], ['{name} - 记事本', '{name} - Notepad']);
  });

  // Bundled as the build bundles it (scripts/build.mjs): the file layer is the desktop's, handed over.
  it("desktop.notepad.js is the window and its words, with small parts of the file layer: not the layer, its view, its engine; the window's words are not in desktop.js", async () => {
    const { build } = await import('esbuild');
    const at = new URL('../..', import.meta.url).pathname;
    const r = await build({ entryPoints: ['src/display/notepad.ts'], absWorkingDir: at, bundle: true, minify: true, format: 'esm', target: 'es2022', write: false, metafile: true, outfile: 'desktop.notepad.js', logLevel: 'silent' });
    const inputs = Object.entries(Object.values(r.metafile.outputs)[0].inputs).filter(([, v]) => v.bytesInOutput > 0);
    assert.deepEqual(inputs.map(([file]) => file).sort(), ['src/display/files/client.ts', 'src/display/files/open.ts', 'src/display/files/words.ts', 'src/display/notepad.ts']);
    for (const word of [fileWords('zh').newFileName, fileWords('en').deleteNote, windowWords('en').hidden]) assert.ok(!r.outputFiles[0].text.includes(word), word);
    const desk = await build({ entryPoints: ['src/display/desktop.ts'], absWorkingDir: at, bundle: true, minify: true, format: 'esm', target: 'es2022', write: false, logLevel: 'silent' });
    for (const word of [notepadWindowWords('en').staleDetail, notepadWindowWords('en').closingDetail]) {
      assert.ok(r.outputFiles[0].text.includes(word), word);
      assert.ok(!desk.outputFiles[0].text.includes(word), word);
    }
  });
});
