#!/usr/bin/env node
// HTTP/2, WebCodecs and FFmpeg codec timing benchmarks moved out of the browser
// regression gate (docs/testing.md).
//
// Usage: npm run build && [BROWSER=chromium|firefox|webkit] node tests/e2e/net-bench.mjs [--only <regex>]
//
// Benchmarks:
//   h2                20 small requests & 32 MiB downloads (HTTP/2 vs HTTP/1.1) over Wisp
//   webcodecs         /dev/webcodecs vs direct WebCodecs VP9 fps (360p/720p/1080p) & 1080p latency
//   ffmpeg-webcodecs  720p encode/decode timings: WebCodecs vs software codecs (VP9/VP8/H.264/AV1)

import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from '../../scripts/serve.mjs';
import { GIT_LAYOUT } from '../integration/git-cases.ts';
import { H2_CA, H2_CA_PEM, h2Bench, h2Vars, startH2Servers } from '../integration/h2-cases.ts';
import { httpAppsReady, outsideServers } from '../integration/http-box.ts';
import { GIT_HTTP_LAYOUT, NET_DIR, netSetup, netVars } from '../integration/http-cases.ts';

const playwright = createRequire(import.meta.url)('playwright');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const onlyIdx = process.argv.indexOf('--only');
const only = onlyIdx >= 0 ? new RegExp(process.argv[onlyIdx + 1], 'i') : null;
const browserName = process.env.BROWSER ?? 'chromium';

const WEBCODECS_BENCH = [
  [1280, 720, 120],
  [1920, 1080, 60],
];

const FFMPEG_VIDEO = [
  ['VP9', 'vp9', 'vp09.00.31.08', 'libvpx-vp9', 'libvpx-vp9'],
  ['VP8', 'vp8', 'vp8', 'libvpx', 'libvpx'],
  ['H.264', 'h264', 'avc1.42E01F', 'libopenh264', 'h264'],
  ['AV1', 'av1', 'av01.0.04M.08', null, 'av1'],
];

/** Same direct-WebCodecs benchmark helper previously in 72-webcodecs.mjs. */
async function directWebCodecs([codec, width, height, frames]) {
  const step = Math.round(1e6 / 30);
  const ySize = width * height;
  const uvSize = ySize >> 2;
  const yuv = new Uint8Array(ySize + uvSize * 2);
  let error = null;
  const packets = [];
  const t0 = performance.now();
  const enc = new VideoEncoder({
    output: (chunk, meta) => {
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      packets.push({ data, key: chunk.type === 'key', timestamp: chunk.timestamp, config: meta?.decoderConfig });
    },
    error: (e) => (error ??= String(e)),
  });
  enc.configure({ codec, width, height, bitrate: 2_000_000, framerate: 30, latencyMode: 'realtime' });
  for (let i = 0; i < frames; i++) {
    for (let y = 0; y < height; y++) yuv.fill(16 + ((y + i * 7) % 219), y * width, (y + 1) * width);
    yuv.fill(128, ySize);
    const f = new VideoFrame(yuv, { format: 'I420', codedWidth: width, codedHeight: height, timestamp: i * step, duration: step });
    enc.encode(f, { keyFrame: i === 0 });
    f.close();
  }
  await enc.flush();
  const encMs = performance.now() - t0;
  enc.close();
  let decoded = 0;
  const t1 = performance.now();
  const dec = new VideoDecoder({
    output: (f) => {
      decoded++;
      f.close();
    },
    error: (e) => (error ??= String(e)),
  });
  dec.configure(packets.find((p) => p.config)?.config ?? { codec });
  for (const p of packets) dec.decode(new EncodedVideoChunk({ type: p.key ? 'key' : 'delta', timestamp: p.timestamp, data: p.data }));
  await dec.flush();
  const decMs = performance.now() - t1;
  dec.close();
  return { error, encode: (frames * 1000) / encMs, decode: (decoded * 1000) / decMs };
}

async function runAll() {
  const server = createServer(path.join(root, 'demo'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const browser = await playwright[browserName].launch();
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(url);
  await page.waitForFunction(() => !!window.h5box, null, { timeout: 60000 });

  const capture = (prog, argv) =>
    page.evaluate(async ([p, a]) => {
      const r = await window.h5box.exec([p, ...a]);
      return { code: r.exitCode, out: r.stdout + r.stderr };
    }, [prog, argv]);
  const has = (p) => page.evaluate((p) => window.h5box.exists(p), p);
  const runBench = async (name, fn) => {
    if (only && !only.test(name)) return;
    console.log(`\n=== ${name} (${browserName}) ===`);
    await fn();
  };

  try {
    await runBench('h2', async () => {
      if (!httpAppsReady(true) || !/^Features:.* HTTP2\b/m.test((await capture('/usr/bin/curl', ['-V'])).out)) {
        return console.log('  skipped: needs curl (HTTP/2), git, busybox');
      }
      const { startGateway } = await import(pathToFileURL(path.join(root, 'gateway/server.ts')).href);
      const servers = await outsideServers({ git: true });
      const h2 = await startH2Servers({ upstream: servers.target.http.replace('10.0.2.2', '127.0.0.1') });
      const gateway = await startGateway({ port: 0, token: randomBytes(12).toString('hex'), origins: [new URL(url).origin], allowPrivate: true, lookup: servers.resolve });
      try {
        await page.evaluate(async ([wisp, files]) => {
          window.outbox = await window.boot({ rootfs: new URL('rootfs.h5img', location.href).href, network: { wisp } });
          for (const [file, text] of files) await window.outbox.writeFile(file, text);
        }, [gateway.url, [[`${NET_DIR}/ca.crt`, servers.target.ca], [H2_CA, H2_CA_PEM]]]);
        const sh = (script) =>
          page.evaluate(async (s) => {
            const r = await window.outbox.exec(['/bin/sh', '-c', s], { cwd: '/root' });
            if (r.exitCode !== 0) throw new Error(r.stdout + r.stderr);
          }, `set -e\n${netVars(servers.target)}${h2Vars(h2)}${script}`);
        await sh(GIT_LAYOUT + GIT_HTTP_LAYOUT + netSetup(servers.target, { git: true }));
        console.log(`  ${browserName}: ${await h2Bench(sh)}`);
      } finally {
        await page.evaluate(async () => { await window.outbox?.shutdown(); delete window.outbox; }).catch(() => {});
        await gateway.close();
        await h2.close();
        await servers.stop();
      }
    });

    await runBench('webcodecs', async () => {
      if (!(await has('/opt/tests/codec')) || !(await page.evaluate(() => typeof VideoEncoder === 'function'))) {
        return console.log('  skipped: needs /opt/tests/codec and VideoEncoder');
      }
      const codec = 'vp09.00.40.08';
      for (const [w, h, n] of WEBCODECS_BENCH) {
        const r = await capture('/opt/tests/codec', ['video', codec, String(w), String(h), String(n), 'latencyMode=realtime']);
        const d = await page.evaluate(directWebCodecs, [codec, w, h, n]);
        console.log(`  device: ${r.out.trim()}\n  direct: encode ${d.encode.toFixed(1)} fps, decode ${d.decode.toFixed(1)} fps${d.error ? ` (error: ${d.error})` : ''}`);
      }
      const lat = await capture('/opt/tests/codec', ['latency', codec, '1920', '1080', '60']);
      console.log(`  ${lat.out.trim()}`);
    });

    await runBench('ffmpeg-webcodecs', async () => {
      if (!(await has('/usr/bin/ffmpeg')) || !(await has('/bin/busybox')) || !(await page.evaluate(() => typeof VideoEncoder === 'function'))) {
        return console.log('  skipped: needs ffmpeg, busybox, VideoEncoder');
      }
      const VARS = `set -eu\nmkdir -p /tmp/fwb && cd /tmp/fwb\nSRC='testsrc2=size=1280x720:rate=30:duration=2'\nff() { /usr/bin/ffmpeg -hide_banner -loglevel error -nostdin -y "$@"; }\n`;
      const timed = async (cmd) => {
        const t0 = performance.now();
        const r = await capture('/bin/busybox', ['sh', '-c', VARS + cmd]);
        if (r.code !== 0) throw new Error(r.out);
        return Math.round(performance.now() - t0);
      };
      const encoders = (await capture('/usr/bin/ffmpeg', ['-hide_banner', '-encoders'])).out;
      const source = await timed('ff -f lavfi -i "$SRC" -f null -');
      console.log(`  source alone (60f 720p): ${source} ms`);
      for (const [name, codec, string, swEnc, swDec] of FFMPEG_VIDEO) {
        if (!(await page.evaluate(async (c) => (await VideoEncoder.isConfigSupported({ codec: c, width: 1280, height: 720 })).supported, string))) continue;
        const encMs = await timed(`ff -f lavfi -i "$SRC" -c:v ${codec}_webcodecs -b:v 4M -g 30 w-${codec}.mkv`);
        const swEncMs = swEnc && new RegExp(`\\s${swEnc}\\s`).test(encoders) ? await timed(`ff -f lavfi -i "$SRC" -c:v ${swEnc} -b:v 4M -g 30 s-${codec}.mkv`) : null;
        const decMs = await timed(`ff -c:v ${codec}_webcodecs -i w-${codec}.mkv -f null -`);
        const swDecMs = await timed(`ff -c:v ${swDec} -i w-${codec}.mkv -f null -`);
        const fps = (ms) => (ms ? `${((60 * 1000) / ms).toFixed(0)} fps` : '-');
        console.log(`  ${name}: encode ${encMs} ms (${fps(encMs - source)}), ${swEnc ?? 'none'} ${swEncMs ?? '-'} ms (${fps(swEncMs && swEncMs - source)}); decode ${decMs} ms (${fps(decMs)}), ${swDec} ${swDecMs} ms (${fps(swDecMs)})`);
      }
      await capture('/bin/busybox', ['rm', '-rf', '/tmp/fwb']);
    });
  } finally {
    await context.close();
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

if (import.meta.main) await runAll();
