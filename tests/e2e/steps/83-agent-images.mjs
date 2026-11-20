// Images for a model in the page (src/agent/image.ts through dist/agent.js):
// read_file on an image the page drew (OffscreenCanvas) and wrote into the
// demo's box. A large screenshot-like PNG is scaled by the browser's decoder
// and an OffscreenCanvas to fit 1600 pixels a side, staying a PNG; a PNG
// with a transparent half and noise, over its bytes even when scaled, turns
// into a JPEG on white; an animated GIF gives its first frame, an animated
// WebP a still copy; a lossless JPEG (SOF3) is converted where the browser
// decodes it, and refused with a reason where it does not. The same with
// the box in a frame on another origin (the tools run in the embedding page).
// toolImage() does the same to bytes that are no file of the box.
// The times are printed for docs/agent.md. Needs no program in the box.

import fs from 'node:fs';
import path from 'node:path';

export default async function ({ page, step, assert, root, url, requested }) {
  const samples = {
    gif: fs.readFileSync(path.join(root, 'tests/images/gif-ffmpeg-anim.gif')).toString('base64'),
    webp: fs.readFileSync(path.join(root, 'tests/images/webp-ffmpeg-anim.webp')).toString('base64'),
    lossless: fs.readFileSync(path.join(root, 'tests/images/jpeg-ffmpeg-lossless.jpg')).toString('base64'),
  };

  /** In the page: draws and writes the images, reads each with the agent's tools, and decodes what they gave. */
  const scenario = async ({ samples }) => {
    const agent = await import(new URL('dist/agent.js', location.href).href);
    const box = window.h5box;
    const dir = '/tmp/agent-images';
    const bytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const encode = async (w, h, draw) => {
      const canvas = new OffscreenCanvas(w, h);
      draw(canvas.getContext('2d'), w, h);
      return new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer());
    };
    // Like a screenshot: flat colours, boxes and text. Its PNG is small.
    const screen = await encode(3200, 2000, (x, w, h) => {
      const g = x.createLinearGradient(0, 0, w, h);
      g.addColorStop(0, '#e8eef8');
      g.addColorStop(1, '#ffffff');
      x.fillStyle = g;
      x.fillRect(0, 0, w, h);
      x.fillStyle = '#1d4ed8';
      for (let i = 0; i < 20; i++) x.fillRect(100 + i * 150, 200, 120, 80 + i * 40);
      x.font = '64px sans-serif';
      x.fillStyle = '#111';
      for (let i = 0; i < 20; i++) x.fillText(`Row ${i}: the quick brown fox jumps over the lazy dog`, 100, 1100 + i * 44);
    });
    // The left half noise (much for a PNG, little for a JPEG), the right half see-through.
    const alpha = await encode(2400, 1600, (x, w, h) => {
      const img = x.createImageData(w / 2, h);
      let seed = 1;
      for (let i = 0; i < img.data.length; i += 4) {
        const p = i / 4;
        for (let c = 0; c < 3; c++) {
          seed = (seed * 1103515245 + 12345) & 0x7fffffff;
          img.data[i + c] = Math.max(0, Math.min(255, ((p % (w / 2)) * 255) / (w / 2) - 40 + (seed % 81)));
        }
        img.data[i + 3] = 255;
      }
      x.putImageData(img, 0, 0);
    });
    await box.writeFile(`${dir}/screen.png`, screen);
    await box.writeFile(`${dir}/alpha.png`, alpha);
    await box.writeFile(`${dir}/anim.gif`, bytes(samples.gif));
    await box.writeFile(`${dir}/anim.webp`, bytes(samples.webp));
    await box.writeFile(`${dir}/lossless.jpg`, bytes(samples.lossless));

    /** What a read gave: the text, and the image as the browser decodes it (its size, pixels at two points). */
    const read = async (kit, name) => {
      const t0 = performance.now();
      const r = await agent.runTool(kit, 'read_file', { path: name });
      const ms = Math.round(performance.now() - t0);
      const image = r.images?.[0];
      if (!image) return { content: r.content, isError: r.isError, ms };
      const info = agent.imageInfo(image.data);
      const bitmap = await createImageBitmap(new Blob([image.data], { type: image.mimeType }));
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bitmap, 0, 0);
      const at = (fx, fy) => [...ctx.getImageData(Math.floor(bitmap.width * fx), Math.floor(bitmap.height * fy), 1, 1).data];
      return {
        content: r.content,
        isError: r.isError,
        ms,
        image: { mimeType: image.mimeType, width: image.width, height: image.height, bytes: image.data.byteLength, frames: info.frames },
        decoded: { width: bitmap.width, height: bitmap.height, left: at(0.25, 0.5), right: at(0.75, 0.5) },
      };
    };
    const kit = new agent.AgentToolkit(box, { cwd: dir });
    const tight = new agent.AgentToolkit(box, { cwd: dir, images: { maxBytes: 1_000_000 } });
    // Bytes that are no file of the box (a page a PDF viewer rendered): scaled by the same canvas; small ones as they are.
    const page3 = await agent.toolImage(screen, { maxSide: 800, maxBytes: 3_000_000, name: 'page 3' });
    const small = await encode(64, 40, (x, w, h) => x.fillRect(0, 0, w / 2, h));
    const asIs = await agent.toolImage(small);
    try {
      return {
        bytesOnly: {
          scaled: { mimeType: page3.mimeType, width: page3.width, height: page3.height, bytes: page3.data.byteLength, read: agent.imageInfo(page3.data) },
          asIs: { mimeType: asIs.mimeType, width: asIs.width, height: asIs.height, same: asIs.data.byteLength === small.byteLength && asIs.data.every((b, i) => b === small[i]) },
        },
        sizes: { screen: screen.byteLength, alpha: alpha.byteLength },
        screen: await read(kit, 'screen.png'),
        alpha: await read(tight, 'alpha.png'),
        gif: await read(kit, 'anim.gif'),
        webp: await read(kit, 'anim.webp'),
        lossless: await read(kit, 'lossless.jpg'),
      };
    } finally {
      await box.remove(dir, { recursive: true }).catch(() => {});
    }
  };

  const check = (r, where) => {
    const line = (what, rest) => `${what} ${r[rest].ms} ms`;
    // The screenshot: scaled to 1600 a side, still a PNG, within the bytes.
    assert.deepEqual(r.screen.image && [r.screen.image.mimeType, r.screen.image.width, r.screen.image.height, r.screen.image.frames], ['image/png', 1600, 1000, 1], `${where}: ${r.screen.content}`);
    assert.ok(r.screen.image.bytes <= 3_750_000);
    assert.deepEqual([r.screen.decoded.width, r.screen.decoded.height], [1600, 1000]);
    assert.equal(
      r.screen.content,
      `/tmp/agent-images/screen.png: a PNG image, 3200x2000 pixels, ${r.sizes.screen} bytes. It is attached scaled down to 1600x1000 pixels (PNG, ${r.screen.image.bytes} bytes), to fit within 1600 pixels a side and 3750000 bytes.`,
    );
    // toolImage(): the same screenshot as bytes, to fit 800 a side; a small image is given as it is.
    const { scaled, asIs } = r.bytesOnly;
    assert.deepEqual([scaled.mimeType, scaled.width, scaled.height, scaled.read.width, scaled.read.height, scaled.read.frames], ['image/png', 800, 500, 800, 500, 1], where);
    assert.ok(scaled.bytes <= 3_000_000, String(scaled.bytes));
    assert.deepEqual(asIs, { mimeType: 'image/png', width: 64, height: 40, same: true }, where);
    // The transparent PNG over 1 MB as a PNG even scaled: a JPEG, white where it was see-through.
    assert.deepEqual([r.alpha.image.mimeType, r.alpha.image.width, r.alpha.image.height], ['image/jpeg', 1600, 1067], `${where}: ${r.alpha.content}`);
    assert.ok(r.alpha.image.bytes <= 1_000_000, String(r.alpha.image.bytes));
    assert.ok(r.alpha.decoded.right.slice(0, 3).every((v) => v >= 250), `${where}: white where it was transparent: ${r.alpha.decoded.right}`);
    assert.ok(r.alpha.decoded.left.slice(0, 3).some((v) => v < 250), `${where}: the noise is still there: ${r.alpha.decoded.left}`);
    assert.match(r.alpha.content, /^\/tmp\/agent-images\/alpha\.png: a PNG image, 2400x1600 pixels, \d+ bytes\. It is attached scaled down to 1600x1067 pixels \(JPEG, \d+ bytes\), to fit within 1600 pixels a side and 1000000 bytes\.$/);
    // The animated GIF: its first frame, a GIF the browser decodes.
    assert.deepEqual([r.gif.image.mimeType, r.gif.image.width, r.gif.image.height, r.gif.image.frames, r.gif.decoded.width], ['image/gif', 26, 14, 1, 26]);
    assert.match(r.gif.content, /animated \(3 frames\)\. Its first frame is attached \(GIF, \d+ bytes\)\.$/);
    // The animated WebP: a still copy of the same size (a WebP where the browser encodes them, else a PNG).
    assert.deepEqual([r.webp.image.width, r.webp.image.height, r.webp.image.frames, r.webp.decoded.width], [30, 16, 1, 30], `${where}: ${r.webp.content}`);
    assert.ok(['image/webp', 'image/png'].includes(r.webp.image.mimeType));
    // A lossless JPEG: converted where the browser decodes one, else refused with the reason.
    if (r.lossless.isError) assert.match(r.lossless.content, /^Error: \/tmp\/agent-images\/lossless\.jpg: a JPEG image \(lossless\), 24x16 pixels, 1287 bytes, but it could not be converted here: the browser could not decode it /);
    else assert.deepEqual([r.lossless.image.width, r.lossless.image.height, r.lossless.image.frames], [24, 16, 1]);
    console.log(
      `  agent images (${where}): ${line(`screen 3200x2000 PNG ${r.sizes.screen} B -> 1600x1000 PNG ${r.screen.image.bytes} B in`, 'screen')}; ` +
        `${line(`alpha 2400x1600 PNG ${r.sizes.alpha} B -> 1600x1067 JPEG ${r.alpha.image.bytes} B in`, 'alpha')}; ` +
        `gif first frame ${r.gif.ms} ms; webp still (${r.webp.image.mimeType}) ${r.webp.ms} ms; lossless JPEG: ${r.lossless.isError ? 'refused' : `converted to ${r.lossless.image.mimeType}`}`,
    );
  };

  await step('agent images: the page scales a large image to fit, and a transparent PNG over its bytes becomes a JPEG on white', async () => {
    check(await page.evaluate(scenario, { samples }), 'page');
  });

  await step('agent images: the same with the box in a frame on another origin', async () => {
    // As 81-agent-remote opens it: the demo here, its box in frame.html on the localhost origin.
    const frameUrl = `http://localhost:${new URL(url).port}/dist/frame.html`;
    const context = await page.context().browser().newContext();
    const seen = requested.length;
    try {
      const framed = await context.newPage();
      await framed.goto(`${url}?frame=${encodeURIComponent(frameUrl)}`);
      await framed.waitForSelector('#status[data-state="ready"]', { timeout: 30000 });
      check(await framed.evaluate(scenario, { samples }), 'frame');
    } finally {
      await context.close();
      // The runner checks one worker-script download per load of its own page: these are not.
      for (let i = requested.length - 1; i >= seen; i--) if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
    }
  });
}
