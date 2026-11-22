// The display in the browser (docs/display.md): a box of its own in the demo page, and one in a frame on another
// origin, whose kernel's worker loads display.js when the page enables the display. The Python client of
// tests/integration/display-cases.ts maps a window; the page decodes a picture of the output and checks its size
// and pixels, then sends input, which the client prints, and closes the window, which ends the client. Only what
// every engine has: the picture is decoded with createImageBitmap and read back from a 2D OffscreenCanvas.
// Without Python in demo/apps there is nothing to run.
import { WAYLAND_CLIENT_PY, quadrant } from '../../integration/display-cases.ts';

const W = 120;
const H = 80;

export default async function ({ page, url, step, assert, has, requested }) {
  if (!(await has('/usr/bin/python3'))) return;
  const seen = requested.length;
  const frameUrl = `http://localhost:${new URL(url).port}/dist/frame.html`;
  try {
    for (const where of ['page', 'frame']) {
      await step(`display (${where}): a Python client's window, its picture decoded in the page, input there and back, close`, async () => {
        const r = await page.evaluate(run, { frameUrl: where === 'frame' ? frameUrl : null, client: WAYLAND_CLIENT_PY, w: W, h: H });
        assert.equal(r.error, undefined, `${r.error}\n${r.out}`);
        assert.deepEqual(r.env, { XDG_RUNTIME_DIR: '/run/user/0', WAYLAND_DISPLAY: 'wayland-0' });
        assert.deepEqual(r.windows.map((w) => [w.title, w.appId, w.x, w.y, w.width, w.height, w.focused]), [['web', 'org.example.web', 0, 0, W, H, true]]);
        assert.deepEqual(r.size, [1280, 800]);
        for (const [x, y] of [[W / 4, H / 4], [(3 * W) / 4, H / 4], [W / 4, (3 * H) / 4], [(3 * W) / 4, (3 * H) / 4]]) {
          assert.deepEqual(r.pixels[`${x},${y}`], [...quadrant(x, y, W, H, 'ffff00'), 255], `pixel ${x}, ${y}`);
        }
        assert.deepEqual(r.pixels.outside, [0x20, 0x20, 0x20, 255]);
        assert.match(r.out, /pointer motion 30\.0 20\.0\nbutton 272 1\nbutton 272 0\nkey 30 1\n/);
        assert.match(r.out, /close\n$/);
        assert.equal(r.code, 0);
        console.log(`  ${where}: enable ${r.enableMs} ms (loads display.js), a picture of the 1280x800 output ${r.shotMs} ms (${r.pngBytes} bytes)`);
      });
    }
  } finally {
    // Boxes of their own: run.mjs counts worker-script downloads per load of the page (as 87-host-commands.mjs).
    for (let i = requested.length - 1; i >= seen; i--) if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
  }
}

/** In the page: a box (in a frame for `frameUrl`) with the display on, a client's window, a picture, input. */
async function run({ frameUrl, client, w, h }) {
  const box = await window.boot(frameUrl ? { frame: frameUrl, rootfs: `${new URL(frameUrl).origin}/rootfs.h5img` } : { rootfs: 'rootfs.h5img' });
  const r = { out: '' };
  try {
    const decoder = new TextDecoder();
    let t0 = performance.now();
    await box.display.enable();
    r.enableMs = Math.round(performance.now() - t0);
    r.env = { XDG_RUNTIME_DIR: box.env.XDG_RUNTIME_DIR, WAYLAND_DISPLAY: box.env.WAYLAND_DISPLAY };
    await box.writeFile('/tmp/wl.py', client);
    const proc = box.run('/usr/bin/python3', ['/tmp/wl.py', 'web', 'org.example.web', String(w), String(h), 'ffff00'], {
      onStdout: (d) => (r.out += decoder.decode(d)),
      onStderr: (d) => (r.out += decoder.decode(d)),
    });
    const until = async (pattern) => {
      for (const end = performance.now() + 60000; !pattern.test(r.out); ) {
        if (performance.now() > end) throw new Error(`timed out waiting for ${pattern}`);
        await new Promise((res) => setTimeout(res, 20));
      }
    };
    await until(/^mapped$/m);
    r.windows = await box.display.windows();
    t0 = performance.now();
    const png = await box.display.screenshot();
    r.shotMs = Math.round(performance.now() - t0);
    r.pngBytes = png.byteLength;
    const bitmap = await createImageBitmap(new Blob([png], { type: 'image/png' }));
    r.size = [bitmap.width, bitmap.height];
    const g = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d', { willReadFrequently: true });
    g.drawImage(bitmap, 0, 0);
    const at = (x, y) => Array.from(g.getImageData(x, y, 1, 1).data);
    r.pixels = { outside: at(300, 300) };
    for (const [x, y] of [[w / 4, h / 4], [(3 * w) / 4, h / 4], [w / 4, (3 * h) / 4], [(3 * w) / 4, (3 * h) / 4]]) r.pixels[`${x},${y}`] = at(x, y);
    await box.display.input([
      { type: 'pointer', x: 30, y: 20 },
      { type: 'button', pressed: true },
      { type: 'button', pressed: false },
      { type: 'key', key: 'KeyA', pressed: true },
    ]);
    await until(/key 30 1\n/);
    await box.display.close(r.windows[0].id);
    r.code = await proc;
  } catch (err) {
    r.error = String(err?.stack ?? err);
  } finally {
    await box.shutdown();
  }
  return r;
}
