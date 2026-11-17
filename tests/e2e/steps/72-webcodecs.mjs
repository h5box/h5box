// /dev/webcodecs with the browser's own WebCodecs: tests/programs/codec.c
// (the protocol, a synthetic 720p picture encoded and decoded back with
// each codec the browser has, a tone through Opus), and what the device
// costs: frames per second through it against the same work done by
// WebCodecs directly in a worker of the page, and the syscall latency of
// another process meanwhile. Codecs the browser lacks are skipped and
// named; so is the whole file without WebCodecs (then the box has no device).

const CODEC = '/opt/tests/codec';
const VIDEO = [
  ['VP8', 'vp8'],
  ['VP9', 'vp09.00.40.08'],
  ['AV1', 'av01.0.08M.08'],
  ['H.264', 'avc1.640028'],
];
const BENCH = [
  [1280, 720, 120],
  [1920, 1080, 60],
];

/**
 * The device's work done with WebCodecs directly, in a worker of the page:
 * the same pictures, configuration and queue depth, frames built from a
 * buffer and decoded frames copied out, so the difference is the device.
 * With `measure`, also the PSNR of every 10th picture (luma; computed back
 * from RGB for browsers that decode to RGB), outside the timing.
 */
function direct([codec, w, h, n, measure]) {
  const source = `
    const tri = (v, p) => { v %= p; if (v < 0) v += p; return v < p / 2 ? v : p - 1 - v; };
    function picture(w, h, t) {
      const cw = (w + 1) >> 1, ch = (h + 1) >> 1, b = new Uint8Array(w * h + 2 * cw * ch);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) b[y * w + x] = 16 + tri(x + 2 * y + 3 * t, 440);
      for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
        b[w * h + y * cw + x] = 96 + (tri(x + t, 128) >> 1);
        b[w * h + cw * ch + y * cw + x] = 96 + (tri(y + 2 * t, 128) >> 1);
      }
      return b;
    }
    const room = (c, q) => new Promise((resolve) => {
      const ok = () => (c.encodeQueueSize ?? c.decodeQueueSize) < q;
      if (ok()) return resolve();
      const t = setInterval(() => ok() && (clearInterval(t), resolve()), 1);
    });
    function mse(f, lay, buf, src, w, h) {
      let se = 0;
      const rgb = !/^(I4|NV12)/.test(f.format);
      const m = f.colorSpace?.matrix, bt601 = m === 'bt470bg' || m === 'smpte170m', full = f.colorSpace?.fullRange;
      const kr = bt601 ? 0.299 : 0.2126, kb = bt601 ? 0.114 : 0.0722, kg = 1 - kr - kb;
      const bgr = /^BGR/.test(f.format);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const o = lay[0].offset + y * lay[0].stride;
        let v;
        if (!rgb) v = buf[o + x];
        else {
          const p = o + 4 * x, r = buf[p + (bgr ? 2 : 0)], g = buf[p + 1], b = buf[p + (bgr ? 0 : 2)];
          v = Math.round((full ? 0 : 16) + (full ? 1 : 219 / 255) * (kr * r + kg * g + kb * b));
        }
        const d = v - src[y * w + x];
        se += d * d;
      }
      return se / (w * h);
    }
    onmessage = async ({ data: [codec, w, h, n, bitrate, measure] }) => {
      try {
        const src = Array.from({ length: 8 }, (_, i) => picture(w, h, i * 4));
        const chunks = [];
        let meta = null;
        const enc = new VideoEncoder({ output: (c, m) => (chunks.push(c), m?.decoderConfig && !meta && (meta = m.decoderConfig)), error: (e) => postMessage({ error: e.message }) });
        enc.configure({ codec, width: w, height: h, bitrate, framerate: 30, latencyMode: 'realtime' });
        let t0 = performance.now();
        for (let i = 0; i < n; i++) {
          await room(enc, 8);
          const f = new VideoFrame(src[i % 8], { format: 'I420', codedWidth: w, codedHeight: h, timestamp: i * 33333 });
          enc.encode(f, { keyFrame: i % 60 === 0 });
          f.close();
        }
        await enc.flush();
        const encode = n / ((performance.now() - t0) / 1000);
        enc.close();
        const out = new Uint8Array(w * h * 4);
        const copies = [];
        let k = 0, se = 0, measured = 0;
        const dec = new VideoDecoder({
          output: (f) => {
            const i = k++;
            const buf = measure && i % 10 === 0 ? new Uint8Array(f.allocationSize()) : out;
            copies.push(f.copyTo(buf).then((lay) => {
              if (buf !== out) se += mse(f, lay, buf, src[i % 8], w, h), measured++;
              f.close();
            }));
          },
          error: (e) => postMessage({ error: e.message }),
        });
        dec.configure({ codec: meta.codec, codedWidth: w, codedHeight: h, description: meta.description });
        t0 = performance.now();
        for (const c of chunks) { await room(dec, 8); dec.decode(c); }
        await dec.flush();
        await Promise.all(copies);
        postMessage({ encode, decode: copies.length / ((performance.now() - t0) / 1000), psnr: measured ? 10 * Math.log10((255 * 255) / Math.max(se / measured, 1e-9)) : null });
      } catch (e) { postMessage({ error: String(e) }); }
    };`;
  return new Promise((resolve) => {
    const worker = new Worker(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
    worker.onmessage = ({ data }) => {
      worker.terminate();
      resolve(data);
    };
    worker.postMessage([codec, w, h, n, w * h >= 1920 * 1080 ? 4000000 : 2000000, measure]);
  });
}

/**
 * Whether the browser's own encoder and decoder get through a short clip
 * without taking the page down (WebKit's AV1 encoder does not:
 * browser-quirks.mjs). Tried in a page of its own, so that a crash costs
 * that page only.
 */
export async function survives(page, url, codec) {
  const probe = await page.context().browser().newPage();
  try {
    await probe.goto(new URL('webcodecs-crash-check', url).href);
    const clip = probe.evaluate(async (codec) => {
      const chunks = [];
      let meta = null;
      const enc = new VideoEncoder({ output: (c, m) => (chunks.push(c), m?.decoderConfig && (meta = m.decoderConfig)), error: () => {} });
      enc.configure({ codec, width: 320, height: 240, bitrate: 1000000 });
      for (let i = 0; i < 16; i++) {
        const f = new VideoFrame(new Uint8Array(320 * 240 * 1.5).fill(i * 8), { format: 'I420', codedWidth: 320, codedHeight: 240, timestamp: i });
        enc.encode(f, { keyFrame: i === 0 });
        f.close();
      }
      await enc.flush();
      let frames = 0;
      const dec = new VideoDecoder({ output: (f) => (frames++, f.close()), error: () => {} });
      dec.configure({ codec: meta?.codec ?? codec, description: meta?.description });
      for (const c of chunks) dec.decode(c);
      await dec.flush();
      return frames > 0;
    }, codec);
    return await Promise.race([clip.catch(() => false), new Promise((resolve) => setTimeout(() => resolve(false), 30000))]);
  } finally {
    await probe.close().catch(() => {});
  }
}

export default async function ({ page, step, assert, has, capture, url, requested }) {
  if (!(await has(CODEC))) return;
  const hasWebCodecs = await page.evaluate(() => typeof VideoEncoder === 'function');
  await step('webcodecs: /dev/webcodecs exists exactly when the browser has WebCodecs', async () => {
    assert.equal(await has('/dev/webcodecs'), hasWebCodecs);
  });
  await step('webcodecs: boot({ webcodecs: false }) leaves the device out', async () => {
    const seen = requested.length;
    const there = await page.evaluate(async () => {
      const box = await window.boot({ webcodecs: false });
      try {
        return await box.exists('/dev/webcodecs');
      } finally {
        await box.shutdown();
      }
    });
    // The runner checks one worker-script download per page load: the second box's is not one of those.
    for (let i = requested.length - 1; i >= seen; i--) if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
    assert.equal(there, false);
  });
  if (!hasWebCodecs) {
    console.log('  no WebCodecs in this browser: the device is absent, the rest of this file is skipped');
    return;
  }
  const supported = async (kind, config) => (await capture(CODEC, ['query', String(kind), config])).code === 0;
  const available = [];
  for (const [name, codec] of VIDEO) {
    const enc = await supported(1, `codec=${codec} width=1280 height=720`);
    const dec = await supported(2, `codec=${codec}`);
    if (!enc || !dec) console.log(`  ${name}: encoder ${enc ? 'yes' : 'no'}, decoder ${dec ? 'yes' : 'no'}: skipped`);
    else if (!(await survives(page, url, codec))) console.log(`  ${name}: the browser's own encoder and decoder do not get through 16 frames (crash or error): skipped`);
    else available.push([name, codec]);
  }
  if (!available.length) {
    console.log('  no video codec with both an encoder and a decoder here: video steps skipped');
  } else {
    await step(`webcodecs: the protocol, with ${available[0][0]} (errors, poll, back-pressure, timestamps, drain, reset, key frames)`, async () => {
      assert.deepEqual(await capture(CODEC, ['protocol', available[0][1]]), { code: 0, out: 'protocol ok\n' });
    });
  }
  /** Codecs whose pictures come back right: the frames per second below are measured with one of them. */
  const good = [];
  for (const [name, codec] of available) {
    await step(`webcodecs: ${name} 720p, a moving picture encoded and decoded back`, async () => {
      const r = await capture(CODEC, ['video', codec, '1280', '720', '30', 'latencyMode=realtime']);
      assert.equal(r.code, 0, r.out);
      const m = /: 30 packets, 30 frames, (\d+) bytes, encode ([\d.]+) fps, decode ([\d.]+) fps, psnr ([\d.]+) dB/.exec(r.out);
      assert.ok(m, r.out);
      console.log(`  ${r.out.trim()}`);
      // Lossy, and not the same bytes from one browser or run to the next: a floor, not a hash.
      if (Number(m[4]) >= 30) return void good.push([name, codec]);
      // Below it: is the device to blame, or the browser's own codec? The same work without the device says.
      const d = await page.evaluate(direct, [codec, 1280, 720, 30, true]);
      console.log(`  directly in the page: PSNR ${d.psnr?.toFixed(1)} dB${d.error ? `, error ${d.error}` : ''}`);
      assert.ok(!(d.psnr >= 30), `PSNR ${m[4]} dB through the device, ${d.psnr?.toFixed(1)} dB directly`);
      console.log(`  the browser's own ${name} round trip is broken here too: not the device's (browser-quirks.mjs)`);
    });
  }
  if (await supported(3, 'codec=opus sampleRate=48000 numberOfChannels=2')) {
    await step('webcodecs: Opus, a tone encoded and decoded back', async () => {
      const r = await capture(CODEC, ['audio', 'opus', '48000', '2', '2']);
      assert.equal(r.code, 0, r.out);
      const m = /: (\d+) packets, \d+ bytes, 96000 samples in, (\d+) out, .* level (\d+)%/.exec(r.out);
      assert.ok(m, r.out);
      // Opus adds its pre-skip and pads the end; the level shows the tone came back.
      assert.ok(Number(m[2]) >= 96000 && Number(m[3]) >= 70 && Number(m[3]) <= 130, r.out);
      console.log(`  ${r.out.trim()}`);
    });
  } else console.log('  Opus: no encoder here: skipped');
  const vp9 = good.find(([name]) => name === 'VP9') ?? good[0];
  if (!vp9) return;
  await step(`webcodecs: through the device and directly, ${vp9[0]} frames per second`, async () => {
    for (const [w, h, n] of BENCH) {
      const r = await capture(CODEC, ['video', vp9[1], String(w), String(h), String(n), 'latencyMode=realtime']);
      assert.equal(r.code, 0, r.out);
      const d = await page.evaluate(direct, [vp9[1], w, h, n]);
      assert.ok(!d.error, d.error);
      console.log(`  device: ${r.out.trim()}\n  direct: encode ${d.encode.toFixed(1)} fps, decode ${d.decode.toFixed(1)} fps`);
    }
    const lat = await capture(CODEC, ['latency', vp9[1], '1920', '1080', '60']);
    assert.equal(lat.code, 0, lat.out);
    console.log(`  ${lat.out.trim()}`);
  });
}
