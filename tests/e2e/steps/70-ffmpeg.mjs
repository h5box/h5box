// FFmpeg in the browser: ffmpeg.wasm (tools/toolchain/build-ffmpeg.sh) from
// demo/apps, /usr/bin/ffprobe a link to it; without it the step is skipped
// (all but the first, which runs the committed test program musl-sjlj).
// It reports the first start (time, and what the root filesystem image sends
// for it), runs the cases of tests/integration/ffmpeg-cases.ts (all but the
// HTTP one, whose server would listen on a TCP port that the demo previews),
// and has the page itself decode what ffmpeg made: a PNG frame with
// createImageBitmap, and a VP9 WebM with a <video> element where the browser
// plays VP9 (tested, not assumed from the engine).
import { FF_CASES, FF_VARS } from '../../integration/ffmpeg-cases.ts';

export default async function ({ page, step, assert, has, capture, server }) {
  // libvpx's setjmp/longjmp as WebAssembly exceptions (tests/programs/musl/sjlj.c): the engine's part of it.
  if (await has('/opt/tests/musl-sjlj')) {
    await step('setjmp/longjmp lowered to WebAssembly exceptions, in threads too (musl-sjlj)', async () => {
      assert.deepEqual(await capture('/opt/tests/musl-sjlj', []), {
        code: 0,
        out: 'longjmp(0) returns 102\nlongjmp(5) returns 502\nthreads 3145 3145\n',
      });
    });
  }
  if (!(await has('/usr/bin/ffmpeg')) || !(await has('/bin/busybox'))) return;
  const sh = (script) => capture('/bin/busybox', ['sh', '-c', script]);

  await step('ffmpeg: the first start downloads the program', async () => {
    let requests = 0;
    let bytes = 0;
    const count = (req, res) => {
      if (!req.url.split('?')[0].endsWith('.h5img')) return;
      res.on('finish', () => {
        requests++;
        bytes += Number(res.getHeader('content-length') ?? 0);
      });
    };
    server.on('request', count);
    try {
      const times = [];
      for (let i = 0; i < 2; i++) {
        const t0 = performance.now();
        const r = await capture('/usr/bin/ffprobe', ['-hide_banner', '-version']);
        times.push(performance.now() - t0);
        assert.equal(r.code, 0, r.out);
        assert.match(r.out, /^ffprobe version \d/);
      }
      const size = (await page.evaluate(() => window.h5box.stat('/usr/bin/ffmpeg'))).size;
      console.log(`  ffprobe -version: first start ${Math.round(times[0])} ms (${requests} requests, ${(bytes / 1048576).toFixed(2)} MiB), then ${Math.round(times[1])} ms`);
      assert.ok(bytes < size + 4 * 262144, `${bytes} bytes for a ${size}-byte program`);
    } finally {
      server.off('request', count);
    }
  });

  for (const c of FF_CASES.filter((c) => !c.name.startsWith('http://'))) {
    await step(`ffmpeg: ${c.name}`, async () => {
      const t0 = performance.now();
      const r = await sh(FF_VARS + c.script);
      assert.equal(r.code, 0, r.out);
      assert.equal(r.out, c.expected);
      if (process.env.VERBOSE) console.log(`  ${Math.round(performance.now() - t0)} ms`);
    });
  }

  await step('ffmpeg: the page decodes what ffmpeg made (a PNG frame; a VP9 WebM where the browser plays VP9)', async () => {
    const r = await sh(`${FF_VARS}
      ff -i src.y4m -f lavfi -i color=red:size=64x64:duration=2 -filter_complex '[0][1]overlay=10:10' -frames:v 1 page.png
      ff -i src.y4m -c:v libvpx-vp9 -b:v 800k -deadline realtime -cpu-used 8 page.webm`);
    assert.equal(r.code, 0, r.out);
    const result = await page.evaluate(async () => {
      const png = await window.h5box.readFile('/tmp/ff/page.png');
      const bitmap = await createImageBitmap(new Blob([png], { type: 'image/png' }));
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bitmap, 0, 0);
      const pixel = [...ctx.getImageData(40, 40, 1, 1).data];
      const out = { png: [bitmap.width, bitmap.height, ...pixel.slice(0, 3)] };
      const video = document.createElement('video');
      if (video.canPlayType('video/webm; codecs="vp9"')) {
        const webm = await window.h5box.readFile('/tmp/ff/page.webm');
        video.muted = true;
        video.src = URL.createObjectURL(new Blob([webm], { type: 'video/webm' }));
        await new Promise((resolve, reject) => {
          video.onloadedmetadata = resolve;
          video.onerror = () => reject(new Error(`the browser cannot play it: ${video.error?.message}`));
        });
        out.webm = [video.videoWidth, video.videoHeight, Math.round(video.duration)];
        URL.revokeObjectURL(video.src);
      }
      return out;
    });
    const [w, h, red, green, blue] = result.png;
    assert.deepEqual([w, h], [320, 240]);
    assert.ok(red > 200 && green < 40 && blue < 40, `the overlay at (40, 40) is ${result.png.slice(2)}`);
    if (result.webm) assert.deepEqual(result.webm, [320, 240, 2]);
    console.log(`  VP9 WebM ${result.webm ? 'played by the browser' : 'not checked: the browser does not play VP9'}`);
  });
}
