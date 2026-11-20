// Images for a model (src/agent/image.ts and the read tools): PNG, JPEG, WebP
// and GIF told apart by their first bytes, their size read from their
// headers (samples written by real encoders, tests/images/README.md), files
// cut short or with forged headers refused, an animated GIF cut to its first
// frame; what the read tools give under Node (no canvas): an image as it is,
// a note on one too large to show, or the embedder's resize; the shape each
// adapter gives it in (Claude, OpenAI Responses, the generic tools and their
// user message, MCP); the audit record without the image; and the same
// across a connection, with the fallback for a page that gives no images.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import type { H5Box } from '../../src/api/h5box.ts';
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_SIDE, MAX_PIXELS, firstGifFrame, imageInfo, type Resizer } from '../../src/agent/image.ts';
import { isToolError, toolImage } from '../../src/agent/index.ts';
import { AgentToolkit, type ToolkitOptions } from '../../src/agent/toolkit.ts';
import { runClaudeTool } from '../../src/agent/claude.ts';
import { runOpenAIToolCalls } from '../../src/agent/openai.ts';
import { runTool, toolImagesMessage } from '../../src/agent/generic.ts';
import { createMcpServer } from '../../src/agent/mcp.ts';
import { ToolkitHub } from '../../src/agent/remote/client.ts';
import { serveToolkit, type ServeOptions } from '../../src/agent/remote/serve.ts';
import { memoryTransports, type Transport } from '../../src/agent/remote/transport.ts';
import { toBase64 } from '../../src/agent/remote/protocol.ts';

const read = (url: URL) => new Uint8Array(readFileSync(url));
/** The samples, and what Pillow 12.3 (or, for the lossless JPEG, its SOF3 header) says they are. */
const SAMPLES = [
  { name: 'png-pillow-rgba.png', bytes: read(new URL('../images/png-pillow-rgba.png', import.meta.url)), type: 'image/png', size: [37, 23], frames: 1 },
  { name: 'png-ffmpeg-rgb.png', bytes: read(new URL('../images/png-ffmpeg-rgb.png', import.meta.url)), type: 'image/png', size: [40, 18], frames: 1 },
  { name: 'png-magick-gray16.png', bytes: read(new URL('../images/png-magick-gray16.png', import.meta.url)), type: 'image/png', size: [29, 31], frames: 1 },
  { name: 'jpeg-pillow-baseline.jpg', bytes: read(new URL('../images/jpeg-pillow-baseline.jpg', import.meta.url)), type: 'image/jpeg', size: [45, 27], frames: 1 },
  { name: 'jpeg-pillow-progressive.jpg', bytes: read(new URL('../images/jpeg-pillow-progressive.jpg', import.meta.url)), type: 'image/jpeg', size: [45, 27], frames: 1 },
  { name: 'jpeg-pillow-exif.jpg', bytes: read(new URL('../images/jpeg-pillow-exif.jpg', import.meta.url)), type: 'image/jpeg', size: [43, 26], frames: 1 },
  { name: 'jpeg-ffmpeg-mjpeg.jpg', bytes: read(new URL('../images/jpeg-ffmpeg-mjpeg.jpg', import.meta.url)), type: 'image/jpeg', size: [32, 20], frames: 1 },
  { name: 'jpeg-ffmpeg-lossless.jpg', bytes: read(new URL('../images/jpeg-ffmpeg-lossless.jpg', import.meta.url)), type: 'image/jpeg', size: [24, 16], frames: 1, odd: 'lossless' },
  { name: 'webp-pillow-lossy.webp', bytes: read(new URL('../images/webp-pillow-lossy.webp', import.meta.url)), type: 'image/webp', size: [47, 29], frames: 1 },
  { name: 'webp-pillow-lossless.webp', bytes: read(new URL('../images/webp-pillow-lossless.webp', import.meta.url)), type: 'image/webp', size: [47, 29], frames: 1 },
  { name: 'webp-pillow-alpha.webp', bytes: read(new URL('../images/webp-pillow-alpha.webp', import.meta.url)), type: 'image/webp', size: [39, 25], frames: 1 },
  { name: 'webp-ffmpeg-anim.webp', bytes: read(new URL('../images/webp-ffmpeg-anim.webp', import.meta.url)), type: 'image/webp', size: [30, 16], frames: 2 },
  { name: 'gif-pillow-still.gif', bytes: read(new URL('../images/gif-pillow-still.gif', import.meta.url)), type: 'image/gif', size: [35, 22], frames: 1 },
  { name: 'gif-pillow-anim.gif', bytes: read(new URL('../images/gif-pillow-anim.gif', import.meta.url)), type: 'image/gif', size: [35, 22], frames: 3 },
  { name: 'gif-ffmpeg-anim.gif', bytes: read(new URL('../images/gif-ffmpeg-anim.gif', import.meta.url)), type: 'image/gif', size: [26, 14], frames: 3 },
  { name: 'gif-magick-87a.gif', bytes: read(new URL('../images/gif-magick-87a.gif', import.meta.url)), type: 'image/gif', size: [30, 18], frames: 1 },
] as const;
const sample = (name: string) => SAMPLES.find((s) => s.name === name)!.bytes;
const enc = (s: string) => new TextEncoder().encode(s);
const concat = (...parts: (Uint8Array | number[])[]) => Uint8Array.from(parts.flatMap((p) => [...p]));
const dataUrl = (type: string, bytes: Uint8Array) => `data:${type};base64,${Buffer.from(bytes).toString('base64')}`;

/** A box with files in memory (bytes or text), as much of one as the file tools read; `audit`: notes recorded there. */
function memoryBox(files: Record<string, Uint8Array | string>, audit?: object[]): H5Box {
  const nodes = new Map<string, Uint8Array | null>([['/', null]]);
  for (const [path, data] of Object.entries(files)) {
    nodes.set(path, typeof data === 'string' ? enc(data) : data);
    for (let d = path.slice(0, path.lastIndexOf('/')); d; d = d.slice(0, d.lastIndexOf('/'))) nodes.set(d, null);
  }
  const missing = (path: string) => Object.assign(new Error(`${path}: no such file`), { name: 'H5BoxError', code: 'ENOENT' });
  const box = {
    mode: 'full',
    audit: { enabled: !!audit, note: async (e: object) => (audit?.push(e), audit?.length ?? 0) },
    commands: () => [],
    exists: async (path: string) => nodes.has(path),
    stat: async (path: string) => {
      const n = nodes.get(path);
      if (n === undefined) throw missing(path);
      return { type: n === null ? 'directory' : 'file', size: n?.byteLength ?? 0, mode: 0o644, mtimeMs: 0 };
    },
    readDirectory: async (dir: string) => {
      const prefix = dir === '/' ? '/' : `${dir}/`;
      return [...nodes].filter(([p]) => p.startsWith(prefix) && p !== '/' && !p.slice(prefix.length).includes('/')).map(([p, n]) => ({ name: p.slice(prefix.length), type: n === null ? 'directory' : 'file' }));
    },
    readFile: async (path: string, encoding?: string) => {
      const n = nodes.get(path);
      if (n === undefined) throw missing(path);
      if (n === null) throw Object.assign(new Error(`${path}: is a directory`), { name: 'H5BoxError', code: 'EISDIR' });
      return encoding ? new TextDecoder().decode(n) : n.slice();
    },
  };
  return box as unknown as H5Box;
}

/** Every sample in /s, and a text file. */
const files = () => ({ ...Object.fromEntries(SAMPLES.map((s) => [`/s/${s.name}`, s.bytes])), '/s/notes.txt': 'one\ntwo\n' });
const kitOn = (options: ToolkitOptions = {}, extra: Record<string, Uint8Array | string> = {}, audit?: object[]) => new AgentToolkit(memoryBox({ ...files(), ...extra }, audit), { cwd: '/s', ...options });

// --- making forged and cut images ------------------------------------------------------------------------

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}
const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const chunk = (type: string, data: number[] | Uint8Array) => {
  const body = concat(enc(type), data);
  return concat(u32(data.length), body, u32(crc32(body)));
};
/** A PNG whose header says `w`x`h`, with one IDAT chunk of `idat` (not a real picture). */
const png = (w: number, h: number, idat: number[] = [0x78, 0x9c, 3, 0, 0, 0, 0, 1]) =>
  concat([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], chunk('IHDR', [...u32(w), ...u32(h), 8, 2, 0, 0, 0]), chunk('IDAT', idat), chunk('IEND', []));
/** A JPEG with one frame header (SOFn `marker`, `precision` bits) and a scan: the headers right, the data not a picture. */
const jpeg = (marker: number, w: number, h: number, precision = 8, scan: number[] = [0x12, 0x34, 0xff, 0x00, 0x56]) =>
  concat([0xff, 0xd8], [0xff, marker, 0, 11, precision, h >> 8, h & 255, w >> 8, w & 255, 1, 1, 0x11, 0], [0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0], scan, [0xff, 0xd9]);

describe('telling images apart and reading their size from their headers', () => {
  it('reads the type, size and frames of each sample, whoever wrote it', () => {
    for (const s of SAMPLES) {
      const info = imageInfo(s.bytes);
      assert.deepEqual(
        info && { mimeType: info.mimeType, size: [info.width, info.height], frames: info.frames, odd: info.odd },
        { mimeType: s.type, size: [...s.size], frames: s.frames, odd: 'odd' in s ? s.odd : undefined },
        s.name,
      );
    }
  });

  it('reads every kind of JPEG frame header, and knows the ones a model may not take as they are', () => {
    const kinds: Record<number, string | undefined> = {
      0xc0: undefined, 0xc1: undefined, 0xc2: undefined, 0xc3: 'lossless',
      0xc5: 'hierarchical', 0xc6: 'hierarchical, progressive', 0xc7: 'hierarchical, lossless',
      0xc9: 'arithmetic-coded', 0xca: 'arithmetic-coded, progressive', 0xcb: 'arithmetic-coded, lossless',
      0xcd: 'hierarchical, arithmetic-coded', 0xce: 'hierarchical, arithmetic-coded, progressive', 0xcf: 'hierarchical, arithmetic-coded, lossless',
    };
    for (const [marker, odd] of Object.entries(kinds)) {
      const info = imageInfo(jpeg(Number(marker), 300 + Number(marker), 17));
      assert.deepEqual(info && [info.mimeType, info.width, info.height, info.odd], ['image/jpeg', 300 + Number(marker), 17, odd], `SOF ${marker}`);
    }
    assert.equal(imageInfo(jpeg(0xc1, 20, 10, 12))?.odd, '12-bit');
    // Fill bytes before a marker, and markers inside the scan (restarts, stuffed bytes) are passed over.
    const filled = concat([0xff, 0xd8, 0xff, 0xff], jpeg(0xc0, 8, 9).slice(2));
    assert.deepEqual([imageInfo(filled)?.width, imageInfo(filled)?.height], [8, 9]);
    assert.equal(imageInfo(jpeg(0xc2, 8, 9, 8, [1, 0xff, 0xd0, 2, 0xff, 0x00]))?.width, 8);
  });

  it('tells nothing else for an image: text, SVG, PDF, other binaries', () => {
    for (const text of ['plain text\n', '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>', '%PDF-1.7\n', '']) assert.equal(imageInfo(enc(text)), null, text);
    assert.equal(imageInfo(new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0])), null);
    assert.equal(imageInfo(concat(enc('RIFF'), [4, 0, 0, 0], enc('WAVE'))), null);
  });

  it('refuses files cut short, with a reason', () => {
    for (const s of SAMPLES) {
      for (const at of [12, Math.floor(s.bytes.length * 0.6), ...(s.type === 'image/gif' ? [] : [s.bytes.length - 1])]) {
        assert.throws(() => imageInfo(s.bytes.slice(0, at)), /cut short/, `${s.name} cut at ${at} of ${s.bytes.length}`);
      }
    }
    // A GIF without its last byte (the trailer) lacks nothing of its pictures: browsers show it.
    assert.equal(imageInfo(sample('gif-pillow-anim.gif').slice(0, -1))?.frames, 3);
  });

  it('refuses forged headers: a size of 0, a broken chunk, a canvas unlike its picture, data before its header', () => {
    const bad = (bytes: Uint8Array, re: RegExp) => assert.throws(() => imageInfo(bytes), re);
    bad(png(0, 10), /its size is 0x10/);
    const flipped = png(10, 10);
    flipped[45] ^= 1; // in the IDAT chunk's data
    bad(flipped, /its IDAT chunk is corrupt: its CRC does not match/);
    bad(concat([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], new Uint8Array(40).fill(7)), /it does not start with an IHDR chunk/);
    bad(concat(png(3, 3).slice(0, 33), chunk('IEND', [])), /it has no image data/);
    bad(concat([0xff, 0xd8], [0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0], [1, 2, 0xff, 0xd9]), /its image data comes before its frame header/);
    bad(jpeg(0xc0, 10, 0), /its size is 10x0/);
    // A still WebP whose canvas (VP8X) says 5000x5000 around a picture of 47x29.
    const lossy = sample('webp-pillow-lossy.webp');
    const vp8x = concat(enc('VP8X'), [10, 0, 0, 0, 0, 0, 0, 0, ...[4999 & 255, 4999 >> 8, 0], ...[4999 & 255, 4999 >> 8, 0]]);
    const body = concat(enc('WEBP'), vp8x, lossy.slice(12));
    bad(concat(enc('RIFF'), [body.length & 255, (body.length >> 8) & 255, 0, 0], body), /its canvas is 5000x5000 but its picture 47x29/);
    bad(concat(enc('GIF89a'), [10, 0, 10, 0, 0, 0, 0], [0x99, 1, 2, 3]), /an unknown block \(0x99\) at byte 13/);
  });

  it('cuts an animated GIF to its first frame: one frame, the same size, its own bytes', () => {
    for (const name of ['gif-pillow-anim.gif', 'gif-ffmpeg-anim.gif']) {
      const all = sample(name);
      const first = firstGifFrame(all);
      const info = imageInfo(first);
      assert.deepEqual([info?.frames, info?.width, info?.height], [1, imageInfo(all)?.width, imageInfo(all)?.height], name);
      assert.ok(first.length < all.length);
      assert.equal(first[first.length - 1], 0x3b, 'it ends with a trailer');
      // The header and colour table, then the first image with its graphic control, as they were.
      const head = 13 + (all[10] & 0x80 ? 3 * (2 << (all[10] & 7)) : 0);
      assert.deepEqual(first.subarray(0, head), all.subarray(0, head));
      assert.ok(Buffer.from(all).includes(Buffer.from(first.subarray(head, -1))), name);
      assert.ok(Buffer.from(all).includes(Buffer.from('NETSCAPE2.0')) && !Buffer.from(first).includes(Buffer.from('NETSCAPE2.0')), 'no looping block is left');
    }
  });
});

describe('reading an image with the file tools (under Node: no canvas)', () => {
  it('gives an image as it is, with a line saying what it is', async () => {
    const kit = kitOn();
    for (const s of SAMPLES.filter((x) => x.frames === 1 && !('odd' in x))) {
      const name = { 'image/png': 'PNG', 'image/jpeg': 'JPEG', 'image/webp': 'WebP', 'image/gif': 'GIF' }[s.type];
      assert.deepEqual(await kit.readFile(s.name), {
        content: `/s/${s.name}: a ${name} image, ${s.size[0]}x${s.size[1]} pixels, ${s.bytes.length} bytes. The image is attached.`,
        isError: false,
        images: [{ mimeType: s.type, data: s.bytes, width: s.size[0], height: s.size[1] }],
      });
    }
  });

  it('gives the first frame of an animated GIF and says so', async () => {
    const first = firstGifFrame(sample('gif-pillow-anim.gif'));
    assert.deepEqual(await kitOn().readFile('/s/gif-pillow-anim.gif'), {
      content: `/s/gif-pillow-anim.gif: a GIF image, 35x22 pixels, 4487 bytes, animated (3 frames). Its first frame is attached (GIF, ${first.length} bytes).`,
      isError: false,
      images: [{ mimeType: 'image/gif', data: first, width: 35, height: 22 }],
    });
  });

  it('says offset and limit do not apply to an image, and does not fail on them', async () => {
    const r = await kitOn().readFile('/s/png-pillow-rgba.png', 5, 10);
    assert.equal(r.content, '/s/png-pillow-rgba.png: a PNG image, 37x23 pixels, 421 bytes. The image is attached. offset and limit do not apply to images and were ignored.');
    assert.equal(r.images?.length, 1);
  });

  it('reads text as before: SVG is text, a text file that starts like a GIF is text', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="5" height="5"/></svg>\n';
    const kit = kitOn({}, { '/s/a.svg': svg, '/s/gif.txt': 'GIF89a is a format.\nIt has frames.\n' });
    assert.deepEqual(await kit.readFile('a.svg'), { content: `     1\t${svg.trimEnd()}`, isError: false });
    assert.deepEqual(await kit.readFile('gif.txt'), { content: '     1\tGIF89a is a format.\n     2\tIt has frames.', isError: false });
    assert.deepEqual(await kit.readFile('notes.txt', 2), { content: '     2\ttwo', isError: false });
  });

  it('refuses a damaged image with a reason, and a PDF as any binary file', async () => {
    const cut = sample('png-pillow-rgba.png').slice(0, 300);
    const kit = kitOn({}, { '/s/cut.png': cut, '/s/doc.pdf': concat(enc('%PDF-1.7\n'), [0, 1, 2, 3]) });
    assert.deepEqual(await kit.readFile('cut.png'), { content: 'Error: /s/cut.png starts like a PNG image but is damaged (it is cut short); check it with a command such as file', isError: true });
    assert.deepEqual(await kit.readFile('doc.pdf'), { content: 'Error: /s/doc.pdf is a binary file (13 bytes); inspect it with a command such as od or file', isError: true });
  });

  it('says what to do with an image larger than can be shown, when nothing here can scale it', async () => {
    const kit = kitOn({ images: { maxSide: 30 } });
    assert.deepEqual(await kit.readFile('png-pillow-rgba.png'), {
      content:
        'Error: /s/png-pillow-rgba.png: a PNG image, 37x23 pixels, 421 bytes: more than can be shown (at most 30 pixels a side and 3750000 bytes), and this host cannot scale images. ' +
        "To see it, make a copy that can be shown with a program in the sandbox, if it has one (such as: ffmpeg -i '/s/png-pillow-rgba.png' -frames:v 1 -vf scale=30:19 '/tmp/png-pillow-rgba-view.png'), and read that.",
      isError: true,
    });
    const bytes = await kitOn({ images: { maxBytes: 400 } }).readFile('jpeg-pillow-baseline.jpg');
    assert.match(bytes.content, /^Error: \/s\/jpeg-pillow-baseline\.jpg: a JPEG image, 45x27 pixels, 1339 bytes: more than can be shown \(at most 1600 pixels a side and 400 bytes\), and this host cannot scale images\. .*-frames:v 1 '\/tmp\/jpeg-pillow-baseline-view\.jpg'\), and read that\.$/);
    assert.match((await kitOn().readFile('webp-ffmpeg-anim.webp')).content, /^Error: \/s\/webp-ffmpeg-anim\.webp: a WebP image, 30x16 pixels, 620 bytes, animated \(2 frames\): it cannot be shown as it is, and this host cannot convert images\. To see it, make a copy that can be shown .*-frames:v 1 '\/tmp\/webp-ffmpeg-anim-view\.png'\), and read that\.$/);
    assert.match((await kitOn().readFile('jpeg-ffmpeg-lossless.jpg')).content, /^Error: \/s\/jpeg-ffmpeg-lossless\.jpg: a JPEG image \(lossless\), 24x16 pixels, 1287 bytes: it cannot be shown as it is, and this host cannot convert images\./);
  });

  it('does not decode an image of more than MAX_PIXELS pixels, whoever would scale it', async () => {
    const huge = png(20000, 20000);
    let called = false;
    const resize: Resizer = async () => ((called = true), { data: sample('png-ffmpeg-rgb.png'), mimeType: 'image/png', width: 40, height: 18 });
    const r = await kitOn({ images: { resize } }, { '/s/huge.png': huge }).readFile('huge.png');
    assert.equal(MAX_PIXELS, 1 << 26);
    assert.equal(r.content, `Error: /s/huge.png: a PNG image, 20000x20000 pixels, ${huge.length} bytes: too large to decode here (more than 67108864 pixels). To see it, make a copy that can be shown with a program in the sandbox, if it has one (such as: ffmpeg -i '/s/huge.png' -frames:v 1 -vf scale=1600:1600 '/tmp/huge-view.png'), and read that.`);
    assert.equal(called, false);
  });

  it("scales with the embedder's resize, and reads what it gave from the bytes, not from what it says", async () => {
    const calls: unknown[] = [];
    // It claims a PNG of 44x26; the bytes are ffmpeg's JPEG of 32x20.
    const resize: Resizer = async (bytes, limits) => (calls.push([bytes.length, limits]), { data: sample('jpeg-ffmpeg-mjpeg.jpg'), mimeType: 'image/png', width: 44, height: 26 });
    const kit = kitOn({ images: { maxSide: 44, resize } });
    assert.deepEqual(await kit.readFile('jpeg-pillow-baseline.jpg'), {
      content: '/s/jpeg-pillow-baseline.jpg: a JPEG image, 45x27 pixels, 1339 bytes. It is attached scaled down to 32x20 pixels (JPEG, 824 bytes), to fit within 44 pixels a side and 3750000 bytes.',
      isError: false,
      images: [{ mimeType: 'image/jpeg', data: sample('jpeg-ffmpeg-mjpeg.jpg'), width: 32, height: 20 }],
    });
    assert.deepEqual(calls, [[1339, { maxSide: 44, maxBytes: DEFAULT_MAX_BYTES }]]);
    // An image within the limits is not handed to it.
    await kit.readFile('png-pillow-rgba.png');
    assert.equal(calls.length, 1);
    // Converting (an animated WebP, a lossless JPEG): the same size, another type.
    const convert = kitOn({ images: { resize: async () => ({ data: sample('png-pillow-rgba.png'), mimeType: 'image/png', width: 37, height: 23 }) } });
    assert.equal((await convert.readFile('jpeg-ffmpeg-lossless.jpg')).content, '/s/jpeg-ffmpeg-lossless.jpg: a JPEG image (lossless), 24x16 pixels, 1287 bytes. It is attached as a 37x23 PNG of 421 bytes.');
    assert.equal((await convert.readFile('webp-ffmpeg-anim.webp')).content, '/s/webp-ffmpeg-anim.webp: a WebP image, 30x16 pixels, 620 bytes, animated (2 frames). Its first frame is attached as a 37x23 PNG of 421 bytes.');
  });

  it("refuses what the embedder's resize gave if it is still too large, or not an image", async () => {
    const giving = (data: Uint8Array) => kitOn({ images: { maxSide: 30, resize: async () => ({ data, mimeType: 'image/png', width: 1, height: 1 }) } });
    assert.deepEqual(await giving(sample('png-ffmpeg-rgb.png')).readFile('png-pillow-rgba.png'), {
      content: 'Error: /s/png-pillow-rgba.png: the image could not be made small enough to show: the copy is 40x18 pixels, 405 bytes (at most 30 pixels a side and 3750000 bytes are shown)',
      isError: true,
    });
    assert.deepEqual(await giving(enc('not an image')).readFile('png-pillow-rgba.png'), {
      content: 'Error: /s/png-pillow-rgba.png: the image could not be made small enough to show: the copy is not a PNG, JPEG, WebP or GIF image',
      isError: true,
    });
  });

  it('reads as before with images: false: an image is a binary file', async () => {
    const kit = kitOn({ images: false });
    assert.deepEqual(await kit.readFile('png-pillow-rgba.png'), { content: 'Error: /s/png-pillow-rgba.png is a binary file (421 bytes); inspect it with a command such as od or file', isError: true });
    const view = await runClaudeTool(kit, { type: 'tool_use', id: 'v', name: 'str_replace_based_edit_tool', input: { command: 'view', path: 'png-pillow-rgba.png' } });
    assert.deepEqual(view, { type: 'tool_result', tool_use_id: 'v', content: 'Error: /s/png-pillow-rgba.png is a binary file (421 bytes); inspect it with a command such as od or file', is_error: true });
    assert.deepEqual(await runTool(kit, 'read_file', { path: 'notes.txt' }), { content: '     1\tone\n     2\ttwo', isError: false });
  });

  it('defaults to 1600 pixels a side and 3750000 bytes (base64 of at most 5 MB)', () => {
    assert.deepEqual([DEFAULT_MAX_SIDE, DEFAULT_MAX_BYTES], [1600, 3750000]);
    assert.equal(toBase64(new Uint8Array(DEFAULT_MAX_BYTES)).length, 5_000_000);
  });
});

describe('an image that is not a file of the box (toolImage, under Node: no canvas)', () => {
  const refused = (message: string | RegExp) => (e: unknown) => {
    assert.ok(isToolError(e), String(e));
    if (typeof message === 'string') assert.equal((e as Error).message, message);
    else assert.match((e as Error).message, message);
    return true;
  };

  it('gives the bytes as they are when they fit, and the first frame of an animated GIF', async () => {
    const still = sample('png-pillow-rgba.png');
    assert.deepEqual(await toolImage(still), { mimeType: 'image/png', data: still, width: 37, height: 23 });
    const gif = sample('gif-pillow-anim.gif');
    assert.deepEqual(await toolImage(gif, { maxSide: 35, maxBytes: 3_000_000 }), { mimeType: 'image/gif', data: firstGifFrame(gif), width: 35, height: 22 });
  });

  it('scales with the resize given, to the limits given or the defaults, and reads what it made from its bytes', async () => {
    const calls: unknown[] = [];
    // It claims a PNG of 44x26; the bytes are ffmpeg's JPEG of 32x20.
    const resize: Resizer = async (bytes, limits) => (calls.push([bytes.length, limits]), { data: sample('jpeg-ffmpeg-mjpeg.jpg'), mimeType: 'image/png', width: 44, height: 26 });
    assert.deepEqual(await toolImage(sample('jpeg-pillow-baseline.jpg'), { maxSide: 44, maxBytes: 3_000_000, resize }), { mimeType: 'image/jpeg', data: sample('jpeg-ffmpeg-mjpeg.jpg'), width: 32, height: 20 });
    const wide = png(1601, 10);
    await toolImage(wide, { resize });
    assert.deepEqual(calls, [
      [1339, { maxSide: 44, maxBytes: 3_000_000 }],
      [wide.length, { maxSide: DEFAULT_MAX_SIDE, maxBytes: DEFAULT_MAX_BYTES }],
    ]);
    // Within the limits: not handed to it.
    await toolImage(sample('png-pillow-rgba.png'), { resize });
    assert.equal(calls.length, 2);
    await assert.rejects(
      toolImage(sample('png-pillow-rgba.png'), { maxSide: 30, resize: async () => ({ data: sample('png-ffmpeg-rgb.png'), mimeType: 'image/png', width: 1, height: 1 }) }),
      refused('the image: the image could not be made small enough to show: the copy is 40x18 pixels, 405 bytes (at most 30 pixels a side and 3750000 bytes are shown)'),
    );
  });

  it('says why when it cannot be given, by the name given, without the advice for a file of the box', async () => {
    await assert.rejects(toolImage(enc('%PDF-1.7 not an image'), { name: 'page 3' }), refused('page 3 is not a PNG, JPEG, WebP or GIF image'));
    await assert.rejects(toolImage(sample('png-pillow-rgba.png').subarray(0, 40)), refused(/^the image starts like a PNG image but is damaged \(/));
    await assert.rejects(
      toolImage(sample('png-pillow-rgba.png'), { maxSide: 30, name: 'page 3' }),
      refused('page 3: a PNG image, 37x23 pixels, 421 bytes: more than can be shown (at most 30 pixels a side and 3750000 bytes), and this host cannot scale images.'),
    );
    await assert.rejects(toolImage(sample('webp-ffmpeg-anim.webp')), refused('the image: a WebP image, 30x16 pixels, 620 bytes, animated (2 frames): it cannot be shown as it is, and this host cannot convert images.'));
    const huge = png(20000, 20000);
    await assert.rejects(
      toolImage(huge, { resize: async () => ({ data: sample('png-ffmpeg-rgb.png'), mimeType: 'image/png', width: 40, height: 18 }) }),
      refused(`the image: a PNG image, 20000x20000 pixels, ${huge.length} bytes: too large to decode here (more than 67108864 pixels).`),
    );
  });

  it('refuses limits that are not positive integers', async () => {
    for (const bad of [{ maxSide: 0 }, { maxSide: 1.5 }, { maxBytes: -1 }, { maxBytes: Number.NaN }]) {
      await assert.rejects(toolImage(sample('png-pillow-rgba.png'), bad), RangeError, JSON.stringify(bad));
    }
  });
});

describe('the adapters give the image in their own shape', () => {
  const png = sample('png-pillow-rgba.png');
  const line = '/s/png-pillow-rgba.png: a PNG image, 37x23 pixels, 421 bytes. The image is attached.';

  it("Claude: a tool_result of a text block and an image block, view's too", async () => {
    const kit = kitOn();
    const blocks = [{ type: 'text', text: line }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.from(png).toString('base64') } }];
    const view = await runClaudeTool(kit, { type: 'tool_use', id: 't1', name: 'str_replace_based_edit_tool', input: { command: 'view', path: 'png-pillow-rgba.png' } });
    assert.deepEqual(view, { type: 'tool_result', tool_use_id: 't1', content: blocks });
    const ranged = await runClaudeTool(kit, { type: 'tool_use', id: 't2', name: 'str_replace_based_edit_tool', input: { command: 'view', path: 'png-pillow-rgba.png', view_range: [1, 2] } });
    assert.equal((ranged?.content as { text: string }[])[0].text, `${line} view_range does not apply to images and was ignored.`);
    // Text stays a string.
    const text = await runClaudeTool(kit, { type: 'tool_use', id: 't3', name: 'str_replace_based_edit_tool', input: { command: 'view', path: 'notes.txt' } });
    assert.deepEqual(text, { type: 'tool_result', tool_use_id: 't3', content: '     1\tone\n     2\ttwo' });
  });

  it('OpenAI Responses: a function_call_output of input_text and input_image', async () => {
    const { items } = await runOpenAIToolCalls(kitOn(), [
      { type: 'function_call', call_id: 'c1', name: 'read_file', arguments: '{"path":"png-pillow-rgba.png"}' },
      { type: 'function_call', call_id: 'c2', name: 'read_file', arguments: '{"path":"notes.txt"}' },
    ] as never);
    assert.deepEqual(items, [
      { type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_text', text: line }, { type: 'input_image', image_url: dataUrl('image/png', png) }] },
      { type: 'function_call_output', call_id: 'c2', output: '     1\tone\n     2\ttwo' },
    ]);
  });

  it('generic tools: { content, images }, and a user message with a turn\'s images for APIs whose tool messages hold text only', async () => {
    const kit = kitOn();
    const image = await runTool(kit, 'read_file', { path: 'png-pillow-rgba.png' });
    const gif = await runTool(kit, 'read_file', { path: 'gif-pillow-still.gif' });
    const text = await runTool(kit, 'read_file', { path: 'notes.txt' });
    assert.deepEqual(image, { content: line, isError: false, images: [{ mimeType: 'image/png', data: png, width: 37, height: 23 }] });
    assert.equal(toolImagesMessage([{ id: 'call_3', output: text }]), null);
    assert.deepEqual(
      toolImagesMessage([
        { id: 'call_1', output: image },
        { id: 'call_3', output: text },
        { id: 'call_2', output: gif },
      ]),
      {
        role: 'user',
        content: [
          { type: 'text', text: 'The images the tool calls above returned (a tool message cannot hold them):' },
          { type: 'text', text: `call_1: ${line}` },
          { type: 'image_url', image_url: { url: dataUrl('image/png', png) } },
          { type: 'text', text: `call_2: ${gif.content}` },
          { type: 'image_url', image_url: { url: dataUrl('image/gif', sample('gif-pillow-still.gif')) } },
        ],
      },
    );
  });

  it('MCP: a text item and an image item', async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createMcpServer(kitOn()).connect(a);
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(b);
    try {
      const r = (await client.callTool({ name: 'read_file', arguments: { path: 'png-pillow-rgba.png' } })) as { content: unknown[]; isError?: boolean };
      assert.deepEqual([r.content, r.isError], [[{ type: 'text', text: line }, { type: 'image', data: Buffer.from(png).toString('base64'), mimeType: 'image/png' }], undefined]);
    } finally {
      await client.close();
    }
  });

  it('keeps the image out of the audit record: the line alone', async () => {
    const events: { type: string; result?: string }[] = [];
    const kit = kitOn({}, {}, events);
    await runTool(kit, 'read_file', { path: 'png-pillow-rgba.png' });
    await runClaudeTool(kit, { type: 'tool_use', id: 't', name: 'str_replace_based_edit_tool', input: { command: 'view', path: 'png-pillow-rgba.png' } });
    const ends = events.filter((e) => e.type === 'tool-end');
    assert.deepEqual(ends.map((e) => e.result), [line, line]);
  });
});

describe('images across a connection', () => {
  /** A page serving `kit` to a hub; `edit` rewrites what the page sends (as an older page would have sent it). */
  async function connect(kit: AgentToolkit, server: ToolkitOptions = {}, serve: ServeOptions = {}, edit?: (text: string) => string) {
    const hub = new ToolkitHub({ authenticate: () => 'run', toolkit: { cwd: '/s', ...server } });
    const page = serveToolkit(kit, () => {
      const [a, b] = memoryTransports();
      void hub.accept(edit ? rewrite(b, edit) : b).catch(() => {});
      return a;
    }, serve);
    await page.ready;
    return { hub, page, remote: await hub.toolkit('run') };
  }

  it('gives the same results as the box itself, the bytes carried as a stream', async () => {
    const calls = async (k: AgentToolkit | Awaited<ReturnType<typeof connect>>['remote']) => [
      await runTool(k, 'read_file', { path: 'png-pillow-rgba.png' }),
      await runTool(k, 'read_file', { path: 'gif-pillow-anim.gif', offset: 2 }),
      await runTool(k, 'read_file', { path: 'webp-ffmpeg-anim.webp' }),
      await runTool(k, 'read_file', { path: 'notes.txt' }),
      await runTool(k, 'read_file', { path: 'cut.png' }),
      (await runClaudeTool(k, { type: 'tool_use', id: 'v', name: 'str_replace_based_edit_tool', input: { command: 'view', path: 'jpeg-pillow-exif.jpg' } }))?.content,
      (await runOpenAIToolCalls(k, [{ type: 'function_call', call_id: 'o', name: 'read_file', arguments: '{"path":"webp-pillow-alpha.webp"}' }] as never)).items,
    ];
    const extra = { '/s/cut.png': sample('png-pillow-rgba.png').slice(0, 100) };
    const local = kitOn({}, extra);
    const { hub, page, remote } = await connect(kitOn({}, extra));
    try {
      const here = await calls(local);
      assert.deepEqual(await calls(remote), here);
      assert.equal((here[0] as { images?: unknown[] }).images?.length, 1);
      // An image larger than a frame of the connection (64 KiB) times its credit (32 frames), scaled by the page's resize.
      const large = concat(sample('png-pillow-rgba.png').slice(0, 33), chunk('tEXt', new Uint8Array(3 << 20).fill(65)), sample('png-pillow-rgba.png').slice(33));
      const resize: Resizer = async () => ({ data: large, mimeType: 'image/png', width: 37, height: 23 });
      const far = await connect(kitOn({ images: { resize } }), { images: { maxSide: 40 } });
      try {
        const r = await far.remote.readFile('jpeg-pillow-baseline.jpg');
        assert.equal(r.content, `/s/jpeg-pillow-baseline.jpg: a JPEG image, 45x27 pixels, 1339 bytes. It is attached scaled down to 37x23 pixels (PNG, ${large.length} bytes), to fit within 40 pixels a side and 3750000 bytes.`);
        assert.deepEqual(r.images, [{ mimeType: 'image/png', data: large, width: 37, height: 23 }]);
      } finally {
        await far.page.close();
        far.hub.close();
      }
    } finally {
      await page.close();
      hub.close();
    }
  });

  it("takes the server's limits, and checks what the page gave against them", async () => {
    const { hub, page, remote } = await connect(kitOn(), { images: { maxSide: 30 } });
    try {
      assert.match((await remote.readFile('png-pillow-rgba.png')).content, /^Error: .*at most 30 pixels a side and 3750000 bytes/);
    } finally {
      await page.close();
      hub.close();
    }
    // A page that gives more than asked for (as a forged one could).
    const liar = kitOn({}, {});
    const read = liar.files.read.bind(liar.files);
    liar.files.read = (async (path: string, options: { image?: { maxSide: number; maxBytes: number } }) => {
      const r = await read(path, { ...options, image: options.image });
      return 'given' in r ? { ...r, given: { ...r.given, data: sample('png-ffmpeg-rgb.png') } } : r;
    }) as typeof liar.files.read;
    const forged = await connect(liar, { images: { maxSide: 39 } });
    try {
      assert.deepEqual(await forged.remote.readFile('png-pillow-rgba.png'), {
        content: 'Error: /s/png-pillow-rgba.png: the page serving this sandbox gave an image of 40x18 pixels, 405 bytes, beyond what was asked for (at most 39 pixels a side and 3750000 bytes)',
        isError: true,
      });
    } finally {
      await forged.page.close();
      forged.hub.close();
    }
  });

  it('keeps the paths the page allows', async () => {
    const { hub, page, remote } = await connect(kitOn({}, { '/t/x.png': sample('png-pillow-rgba.png') }), {}, { allow: { tools: ['read'], read: ['/t'] } });
    try {
      assert.deepEqual(await remote.readFile('/s/png-pillow-rgba.png'), { content: 'Error: /s/png-pillow-rgba.png is outside what this box lets you read (/t)', isError: true });
      assert.equal((await remote.readFile('/t/x.png')).images?.length, 1);
    } finally {
      await page.close();
      hub.close();
    }
  });

  it('falls back to the binary file error, saying why, with a page that gives no images (older, or images off)', async () => {
    const note = 'Error: /s/png-pillow-rgba.png is a binary file (421 bytes); inspect it with a command such as od or file. The page serving this sandbox does not give images (an older version, or images turned off there): if this is an image, it cannot be shown to you.';
    // An older page: its hello says nothing of images.
    const older = await connect(kitOn(), {}, {}, (text) => text.replace(',"images":true', ''));
    const off = await connect(kitOn({ images: false }));
    try {
      for (const { remote } of [older, off]) {
        assert.equal(remote.images, false);
        assert.deepEqual(await remote.readFile('png-pillow-rgba.png'), { content: note, isError: true });
        const view = await runClaudeTool(remote, { type: 'tool_use', id: 'v', name: 'str_replace_based_edit_tool', input: { command: 'view', path: 'png-pillow-rgba.png' } });
        assert.deepEqual(view, { type: 'tool_result', tool_use_id: 'v', content: note, is_error: true });
        assert.deepEqual(await remote.readFile('notes.txt'), { content: '     1\tone\n     2\ttwo', isError: false });
      }
    } finally {
      for (const c of [older, off]) {
        await c.page.close();
        c.hub.close();
      }
    }
    // An older server asks for no images: the page answers as before.
    const { hub, page, remote } = await connect(kitOn());
    try {
      assert.equal(remote.images, true);
      await assert.rejects(remote.call('files.read', { path: 'png-pillow-rgba.png' }), { message: '/s/png-pillow-rgba.png is a binary file (421 bytes); inspect it with a command such as od or file' });
      // A server with images off reads as before too.
      const plain = await connect(kitOn(), { images: false });
      assert.deepEqual(await plain.remote.readFile('png-pillow-rgba.png'), { content: 'Error: /s/png-pillow-rgba.png is a binary file (421 bytes); inspect it with a command such as od or file', isError: true });
      await plain.page.close();
      plain.hub.close();
    } finally {
      await page.close();
      hub.close();
    }
  });
});

/** The server's end of a transport, the text messages it receives passed through `edit`. */
function rewrite(t: Transport, edit: (text: string) => string): Transport {
  return {
    send: (d) => t.send(d),
    close: (c, r) => t.close(c, r),
    bufferedAmount: () => t.bufferedAmount(),
    listen: (h) => t.listen({ close: (c, r) => h.close(c, r), message: (d) => h.message(typeof d === 'string' ? edit(d) : d) }),
  };
}
