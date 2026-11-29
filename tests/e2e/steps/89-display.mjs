// The display in the browser (docs/display.md): a box of its own in the demo page, and one in a frame on another
// origin, whose kernel's worker loads display.js when the page enables the display. The Python client of
// tests/integration/display-cases.ts maps a window; the page decodes a picture of the output and checks its size
// and pixels, then sends input, which the client prints, and closes the window, which ends the client. Then, in the
// same box, the SDL3 example (tools/toolchain/build-wayland.sh: SDL's Wayland driver and software renderer, keys
// through libxkbcommon) shows its frame, gets a click and Shift+A back as text, and is closed. Only what every
// engine has: a picture is decoded with createImageBitmap and read back from a 2D OffscreenCanvas. Without Python
// in demo/apps there is nothing to run; without sdl3-demo, only the Python client.
import { WAYLAND_CLIENT_PY, quadrant } from '../../integration/display-cases.ts';

const W = 120;
const H = 80;
/** The SDL example's window, and its fourth quadrant. */
const SDL = { w: 160, h: 120, rgb: '00ffff' };

const corners = (w, h) => [[w / 4, h / 4], [(3 * w) / 4, h / 4], [w / 4, (3 * h) / 4], [(3 * w) / 4, (3 * h) / 4]];

export default async function ({ page, url, step, assert, has, requested }) {
  if (!(await has('/usr/bin/python3'))) return;
  const sdl = await has('/usr/bin/sdl3-demo');
  const seen = requested.length;
  const frameUrl = `http://localhost:${new URL(url).port}/dist/frame.html`;
  try {
    for (const where of ['page', 'frame']) {
      await step(`display (${where}): a Python client's window, its picture decoded in the page, input there and back, close${sdl ? '; the same for SDL3' : ''}`, async () => {
        const before = requested.length;
        const r = await page.evaluate(run, { frameUrl: where === 'frame' ? frameUrl : null, client: WAYLAND_CLIENT_PY, w: W, h: H, sdl: sdl ? SDL : null });
        // No program connected to the session bus: its script is not fetched (89-display-portal.mjs: once when one does).
        assert.equal(requested.slice(before).filter((u) => u.endsWith('/display.bus.js')).length, 0);
        assert.equal(r.error, undefined, `${r.error}\n${r.out}\n${r.sdl?.out ?? ''}`);
        assert.deepEqual(r.env, { XDG_RUNTIME_DIR: '/run/user/0', WAYLAND_DISPLAY: 'wayland-0', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/0/bus' });
        assert.deepEqual(r.windows.map((w) => [w.title, w.appId, w.x, w.y, w.width, w.height, w.focused]), [['web', 'org.example.web', 0, 0, W, H, true]]);
        assert.deepEqual(r.size, [1280, 800]);
        for (const [x, y] of corners(W, H)) assert.deepEqual(r.pixels[`${x},${y}`], [...quadrant(x, y, W, H, 'ffff00'), 255], `pixel ${x}, ${y}`);
        assert.deepEqual(r.pixels.outside, [0x20, 0x20, 0x20, 255]);
        assert.match(r.out, /pointer motion 30\.0 20\.0\nbutton 272 1\nbutton 272 0\nkey 30 1\n/);
        assert.match(r.out, /close\n$/);
        assert.equal(r.code, 0);
        console.log(`  ${where}: enable ${r.enableMs} ms (loads display.js), a picture of the 1280x800 output ${r.shotMs} ms (${r.pngBytes} bytes)`);
        if (!sdl) return;
        const s = r.sdl;
        assert.deepEqual([s.window.title, s.window.appId, s.window.width, s.window.height], ['sdl3-demo', 'org.h5box.sdl3-demo', SDL.w, SDL.h]);
        for (const [x, y] of corners(SDL.w, SDL.h)) assert.deepEqual(s.pixels[`${x},${y}`], [...quadrant(x, y, SDL.w, SDL.h, SDL.rgb), 255], `SDL pixel ${x}, ${y}`);
        assert.match(s.out, /button 1 1 20\.0 10\.0\nbutton 1 0 20\.0 10\.0\n/);
        assert.match(s.out, /key down A A 0001\ntext A\n/);
        assert.match(s.out, /quit\n$/);
        assert.equal(s.code, 0);
        console.log(`  ${where}: sdl3-demo's first frame ${s.firstFrameMs} ms after it was started`);
      });
    }
  } finally {
    // Boxes of their own: run.mjs counts worker-script downloads per load of the page (as 87-host-commands.mjs).
    for (let i = requested.length - 1; i >= seen; i--) if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
  }
}

/** In the page: a box (in a frame for `frameUrl`) with the display on, a client's window, a picture, input; then SDL's. */
async function run({ frameUrl, client, w, h, sdl }) {
  const box = await window.boot(frameUrl ? { frame: frameUrl, rootfs: `${new URL(frameUrl).origin}/rootfs.h5img` } : { rootfs: 'rootfs.h5img' });
  const r = { out: '' };
  const decoder = new TextDecoder();
  const until = async (out, pattern) => {
    for (const end = performance.now() + 60000; !pattern.test(out()); ) {
      if (performance.now() > end) throw new Error(`timed out waiting for ${pattern}`);
      await new Promise((res) => setTimeout(res, 20));
    }
  };
  /** The pixels at the points of a PNG. */
  const pixelsOf = async (png, points) => {
    const bitmap = await createImageBitmap(new Blob([png], { type: 'image/png' }));
    const g = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d', { willReadFrequently: true });
    g.drawImage(bitmap, 0, 0);
    const out = { size: [bitmap.width, bitmap.height] };
    for (const [x, y] of points) out[`${x},${y}`] = Array.from(g.getImageData(x, y, 1, 1).data);
    return out;
  };
  const corners = (cw, ch) => [[cw / 4, ch / 4], [(3 * cw) / 4, ch / 4], [cw / 4, (3 * ch) / 4], [(3 * cw) / 4, (3 * ch) / 4]];
  try {
    let t0 = performance.now();
    await box.display.enable();
    r.enableMs = Math.round(performance.now() - t0);
    r.env = { XDG_RUNTIME_DIR: box.env.XDG_RUNTIME_DIR, WAYLAND_DISPLAY: box.env.WAYLAND_DISPLAY, DBUS_SESSION_BUS_ADDRESS: box.env.DBUS_SESSION_BUS_ADDRESS };
    await box.writeFile('/tmp/wl.py', client);
    const proc = box.run('/usr/bin/python3', ['/tmp/wl.py', 'web', 'org.example.web', String(w), String(h), 'ffff00'], {
      onStdout: (d) => (r.out += decoder.decode(d)),
      onStderr: (d) => (r.out += decoder.decode(d)),
    });
    await until(() => r.out, /^mapped$/m);
    r.windows = await box.display.windows();
    t0 = performance.now();
    const png = await box.display.screenshot();
    r.shotMs = Math.round(performance.now() - t0);
    r.pngBytes = png.byteLength;
    const { size, ...pixels } = await pixelsOf(png, [[300, 300], ...corners(w, h)]);
    r.size = size;
    r.pixels = { outside: pixels['300,300'], ...pixels };
    await box.display.input([
      { type: 'pointer', x: 30, y: 20 },
      { type: 'button', pressed: true },
      { type: 'button', pressed: false },
      { type: 'key', key: 'KeyA', pressed: true },
    ]);
    await until(() => r.out, /key 30 1\n/);
    await box.display.close(r.windows[0].id);
    r.code = await proc;
    if (sdl) {
      // KeyA is still down (above): released first, so that Shift+A is a press of its own.
      await box.display.input([{ type: 'key', key: 'KeyA', pressed: false }]);
      const s = (r.sdl = { out: '' });
      t0 = performance.now();
      const sp = box.run('/usr/bin/sdl3-demo', [String(sdl.w), String(sdl.h), sdl.rgb], {
        onStdout: (d) => (s.out += decoder.decode(d)),
        onStderr: (d) => (s.out += decoder.decode(d)),
      });
      await until(() => s.out, new RegExp(`^presented ${sdl.w} ${sdl.h}$`, 'm'));
      s.firstFrameMs = Math.round(performance.now() - t0);
      // SDL prints "presented" before libwayland sends the commit (on its next pump): the window may come a moment later.
      for (const end = performance.now() + 30000; !(s.window = (await box.display.windows()).find((x) => x.title === 'sdl3-demo')); ) {
        if (performance.now() > end) throw new Error('no window of sdl3-demo 30 s after it presented');
        await new Promise((res) => setTimeout(res, 20));
      }
      s.pixels = await pixelsOf(await box.display.screenshot({ window: s.window.id }), corners(sdl.w, sdl.h));
      await box.display.input([
        { type: 'pointer', x: s.window.x + 20, y: s.window.y + 10 },
        { type: 'button', pressed: true },
        { type: 'button', pressed: false },
        { type: 'key', key: 'ShiftLeft', pressed: true },
        { type: 'key', key: 'KeyA', pressed: true },
        { type: 'key', key: 'KeyA', pressed: false },
        { type: 'key', key: 'ShiftLeft', pressed: false },
      ]);
      await until(() => s.out, /text A\n/);
      await box.display.close(s.window.id);
      s.code = await sp;
    }
  } catch (err) {
    r.error = String(err?.stack ?? err);
  } finally {
    await box.shutdown();
  }
  return r;
}
