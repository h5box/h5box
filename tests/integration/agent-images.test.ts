// The read tools on images in a box under Node (src/agent/image.ts): no
// canvas here, so an image within the limits is given as it is, a larger one
// gets a note on how to make one that can be shown (and, with ffmpeg in
// demo/apps, that command works), and the embedder's resize is used when
// given. Every adapter gives the same here and across a connection (in
// memory, and a WebSocket on this machine); a page that gives no images
// (older) makes the read a binary file's error, saying why.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { WebSocketServer } from 'ws';
import { bootH5Box, mountImage, type H5Box } from '../../src/node/index.ts';
import { imageInfo, type Resizer } from '../../src/agent/image.ts';
import { AgentToolkit, type Toolkit, type ToolkitOptions } from '../../src/agent/toolkit.ts';
import { runClaudeTools } from '../../src/agent/claude.ts';
import { runOpenAIToolCalls } from '../../src/agent/openai.ts';
import { runTool, toolImagesMessage } from '../../src/agent/generic.ts';
import { createMcpServer } from '../../src/agent/mcp.ts';
import { ToolkitHub } from '../../src/agent/remote/client.ts';
import { serveToolkit } from '../../src/agent/remote/serve.ts';
import { memoryTransports, webSocketTransport, type Transport, type WebSocketLike } from '../../src/agent/remote/transport.ts';
import { hasApp, rootfsImage } from './helpers.ts';

const FFMPEG = hasApp('ffmpeg');
const read = (url: URL) => new Uint8Array(readFileSync(url));
const IMAGES = {
  'shot.png': read(new URL('../images/png-pillow-rgba.png', import.meta.url)),
  'photo.jpg': read(new URL('../images/jpeg-pillow-baseline.jpg', import.meta.url)),
  'lossy.webp': read(new URL('../images/webp-pillow-lossy.webp', import.meta.url)),
  'alpha.webp': read(new URL('../images/webp-pillow-alpha.webp', import.meta.url)),
  'anim.gif': read(new URL('../images/gif-ffmpeg-anim.gif', import.meta.url)),
  'anim.webp': read(new URL('../images/webp-ffmpeg-anim.webp', import.meta.url)),
  'lossless.jpg': read(new URL('../images/jpeg-ffmpeg-lossless.jpg', import.meta.url)),
};
const SMALL = read(new URL('../images/png-ffmpeg-rgb.png', import.meta.url));
const OPTIONS: ToolkitOptions = { cwd: '/root/img' };

async function bootBox(): Promise<H5Box> {
  const { box, kernel } = bootH5Box();
  await mountImage(kernel, await rootfsImage(FFMPEG));
  for (const [name, bytes] of Object.entries(IMAGES)) await box.writeFile(`/root/img/${name}`, bytes);
  await box.writeFile('/root/img/cut.png', IMAGES['shot.png'].slice(0, 200));
  await box.writeFile('/root/img/notes.txt', 'a note\n');
  return box;
}

/** `kit` served to a hub over `connect` (memory transports by default); the server's toolkit has `server`. */
async function serve(kit: AgentToolkit, server: ToolkitOptions = OPTIONS, connect?: (hub: ToolkitHub) => Transport | Promise<Transport>) {
  const hub = new ToolkitHub({ authenticate: () => 'run', toolkit: server });
  const page = serveToolkit(
    kit,
    connect
      ? () => connect(hub)
      : () => {
          const [a, b] = memoryTransports();
          void hub.accept(b).catch(() => {});
          return a;
        },
  );
  await page.ready;
  return { hub, page, remote: await hub.toolkit('run') };
}

/** What every adapter gives for the reads of one turn. */
async function adapters(k: Toolkit): Promise<unknown[]> {
  const reads = ['shot.png', 'photo.jpg', 'lossy.webp', 'alpha.webp', 'anim.gif', 'anim.webp', 'lossless.jpg', 'cut.png', 'notes.txt'];
  const outputs = [];
  for (const path of reads) outputs.push(await runTool(k, 'read_file', { path }));
  const claude = await runClaudeTools(k, [
    { type: 'tool_use', id: 'c1', name: 'str_replace_based_edit_tool', input: { command: 'view', path: 'shot.png' } },
    { type: 'tool_use', id: 'c2', name: 'str_replace_based_edit_tool', input: { command: 'view', path: 'anim.gif', view_range: [1, 3] } },
  ] as never);
  const openai = await runOpenAIToolCalls(k, [{ type: 'function_call', call_id: 'o1', name: 'read_file', arguments: '{"path":"photo.jpg"}' }] as never);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer(k).connect(a);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(b);
  const mcp = await client.callTool({ name: 'read_file', arguments: { path: 'alpha.webp' } });
  await client.close();
  return [outputs, toolImagesMessage(outputs.map((output, i) => ({ id: `call_${i}`, output }))), claude.results, openai.items, mcp.content];
}

describe('reading images under Node', () => {
  let box: H5Box;
  let kit: AgentToolkit;
  before(async () => {
    box = await bootBox();
    kit = new AgentToolkit(box, OPTIONS);
  });
  after(async () => {
    await kit.close();
    await box.shutdown();
  });

  it('gives an image within the limits as it is, and the first frame of an animated GIF', async () => {
    for (const [name, what] of [
      ['shot.png', 'a PNG image, 37x23 pixels, 421 bytes'],
      ['photo.jpg', 'a JPEG image, 45x27 pixels, 1339 bytes'],
      ['lossy.webp', 'a WebP image, 47x29 pixels, 474 bytes'],
      ['alpha.webp', 'a WebP image, 39x25 pixels, 530 bytes'],
    ] as const) {
      const info = imageInfo(IMAGES[name])!;
      assert.deepEqual(await kit.readFile(name), {
        content: `/root/img/${name}: ${what}. The image is attached.`,
        isError: false,
        images: [{ mimeType: info.mimeType, data: IMAGES[name], width: info.width, height: info.height }],
      });
    }
    const gif = await kit.readFile('anim.gif');
    assert.match(gif.content, /^\/root\/img\/anim\.gif: a GIF image, 26x14 pixels, 1122 bytes, animated \(3 frames\)\. Its first frame is attached \(GIF, \d+ bytes\)\.$/);
    assert.equal(imageInfo(gif.images![0].data)?.frames, 1);
  });

  it('tells how to make one that can be shown when it is too large, and that works', { skip: !FFMPEG && 'needs ffmpeg in demo/apps' }, async () => {
    const small = new AgentToolkit(box, { ...OPTIONS, images: { maxSide: 30 } });
    const r = await small.readFile('shot.png');
    assert.equal(r.isError, true);
    const command = /\(such as: (ffmpeg .*)\), and read that\.$/.exec(r.content)?.[1];
    assert.equal(command, "ffmpeg -i '/root/img/shot.png' -frames:v 1 -vf scale=30:19 '/tmp/shot-view.png'");
    // What the model would run: the words without their quotes.
    const argv = command!.split(' ').map((w) => w.replace(/^'(.*)'$/, '$1'));
    const made = await box.exec([...argv.slice(0, 1), '-loglevel', 'error', ...argv.slice(1)], { timeoutMs: 120000 });
    assert.equal(made.exitCode, 0, made.stderr);
    const again = await small.readFile('/tmp/shot-view.png');
    assert.match(again.content, /^\/tmp\/shot-view\.png: a PNG image, 30x19 pixels, \d+ bytes\. The image is attached\.$/);
    await small.close();
  });

  it("uses the embedder's resize for an image too large or to convert, reading what it gave from its bytes", async () => {
    const calls: number[] = [];
    const resize: Resizer = async (bytes) => (calls.push(bytes.length), { data: SMALL, mimeType: 'image/png', width: 40, height: 18 });
    const scaled = new AgentToolkit(box, { ...OPTIONS, images: { maxSide: 40, resize } });
    const r = await scaled.readFile('photo.jpg');
    assert.deepEqual(r, {
      content: `/root/img/photo.jpg: a JPEG image, 45x27 pixels, 1339 bytes. It is attached scaled down to 40x18 pixels (PNG, ${SMALL.length} bytes), to fit within 40 pixels a side and 3750000 bytes.`,
      isError: false,
      images: [{ mimeType: 'image/png', data: SMALL, width: 40, height: 18 }],
    });
    assert.match((await scaled.readFile('anim.webp')).content, /^\/root\/img\/anim\.webp: a WebP image, 30x16 pixels, 620 bytes, animated \(2 frames\)\. Its first frame is attached as a 40x18 PNG of \d+ bytes\.$/);
    assert.deepEqual(calls, [1339, 620]);
    await scaled.close();
  });

  it('reads as before with images: false', async () => {
    const off = new AgentToolkit(box, { ...OPTIONS, images: false });
    assert.deepEqual(await off.readFile('shot.png'), { content: 'Error: /root/img/shot.png is a binary file (421 bytes); inspect it with a command such as od or file', isError: true });
    await off.close();
  });
});

describe('images across a connection', () => {
  let box: H5Box;
  before(async () => {
    box = await bootBox();
  });
  after(() => box.shutdown());

  it('gives every adapter the same here and across a connection in memory', async () => {
    const local = new AgentToolkit(box, OPTIONS);
    const { hub, page, remote } = await serve(new AgentToolkit(box, OPTIONS));
    try {
      const here = await adapters(local);
      assert.deepEqual(await adapters(remote), here);
      const message = here[1] as { content: { type: string }[] };
      assert.equal(message.content.filter((c) => c.type === 'image_url').length, 5);
    } finally {
      await page.close();
      hub.close();
      await local.close();
    }
  });

  it('gives the same over a WebSocket on this machine, with an image larger than the stream credit', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: 1 << 20 });
    await new Promise((r) => wss.once('listening', r));
    const url = `ws://127.0.0.1:${(wss.address() as { port: number }).port}/`;
    let hubOf: ToolkitHub | null = null;
    wss.on('connection', async (ws) => hubOf?.accept(await webSocketTransport(ws as unknown as WebSocketLike)).catch(() => {}));
    // The page's resize gives a 37x23 picture with a text chunk of 3 MiB: more than 32 frames of 64 KiB.
    const resize: Resizer = async () => ({ data: padded(IMAGES['shot.png'], 3 << 20), mimeType: 'image/png', width: 37, height: 23 });
    const pageKit = new AgentToolkit(box, { ...OPTIONS, images: { resize } });
    const local = new AgentToolkit(box, { ...OPTIONS, images: { maxSide: 40, resize } });
    const { hub, page, remote } = await serve(pageKit, { ...OPTIONS, images: { maxSide: 40 } }, (h) => ((hubOf = h), webSocketTransport(url)));
    try {
      for (const path of ['shot.png', 'photo.jpg', 'anim.gif', 'notes.txt']) assert.deepEqual(await runTool(remote, 'read_file', { path }), await runTool(local, 'read_file', { path }), path);
      const r = await runTool(remote, 'read_file', { path: 'photo.jpg' });
      assert.equal(r.images?.[0].data.length, (3 << 20) + 421 + 12);
    } finally {
      await page.close();
      hub.close();
      await local.close();
      await new Promise((r) => wss.close(r));
    }
  });

  it('falls back to the binary file error, saying why, with an older page', async () => {
    const older = await serve(new AgentToolkit(box, OPTIONS), OPTIONS, (hub) => {
      const [a, b] = memoryTransports();
      void hub.accept(stripImages(b)).catch(() => {});
      return a;
    });
    try {
      assert.equal(older.remote.images, false);
      assert.deepEqual(await runTool(older.remote, 'read_file', { path: 'shot.png' }), {
        content:
          'Error: /root/img/shot.png is a binary file (421 bytes); inspect it with a command such as od or file. ' +
          'The page serving this sandbox does not give images (an older version, or images turned off there): if this is an image, it cannot be shown to you.',
        isError: true,
      });
      assert.deepEqual(await runTool(older.remote, 'read_file', { path: 'notes.txt' }), { content: '     1\ta note', isError: false });
    } finally {
      await older.page.close();
      older.hub.close();
    }
  });
});

/** A PNG with a text chunk of `extra` bytes after its header: the same picture, a larger file. */
function padded(png: Uint8Array, extra: number): Uint8Array {
  const data = new Uint8Array(4 + extra).fill(65);
  data.set([0x74, 0x45, 0x58, 0x74]); // tEXt
  const len = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0, extra);
  let c = 0xffffffff;
  for (const byte of data) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  const crc = new Uint8Array(4);
  new DataView(crc.buffer).setUint32(0, (c ^ 0xffffffff) >>> 0);
  const out = new Uint8Array(png.length + 12 + extra);
  out.set(png.subarray(0, 33));
  out.set([...len, ...data, ...crc], 33);
  out.set(png.subarray(33), 45 + extra);
  return out;
}

/** The server's end of a transport, the page's hello said without `images`, as an older page sends it. */
function stripImages(t: Transport): Transport {
  return {
    send: (d) => t.send(d),
    close: (c, r) => t.close(c, r),
    bufferedAmount: () => t.bufferedAmount(),
    listen: (h) => t.listen({ close: (c, r) => h.close(c, r), message: (d) => h.message(typeof d === 'string' ? d.replace(/,"images":true/g, '') : d) }),
  };
}
