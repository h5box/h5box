#!/usr/bin/env node
// Measures FFmpeg in h5box against native FFmpeg: the same commands, each run
// three times (the median counts), on this machine natively, in a box under
// Node and on the demo page in a browser, with 1 and 8 threads where the work
// is threaded. Also the peak memory of each run (ru_maxrss, as -benchmark
// reports it; in a box, the size of the program's memory, which only grows).
//
//   node tests/e2e/ffmpeg-bench.mjs --make-inputs <native ffmpeg with x264> --inputs <dir>
//   node tests/e2e/ffmpeg-bench.mjs --inputs <dir> [--native NAME=<ffmpeg>]... [--box <ffmpeg.wasm>]
//       [--browser chromium|firefox|webkit]... [--runs 3] [--threads 1,8] [--only <regexp>] [--json <file>]
//
// The browsers open the demo page (npm run build first, with ffmpeg.wasm in
// demo/apps) and take the inputs from a server of this script's. Inputs:
//   in1080.mp4  6 s of 1920x1080 at 25 fps, testsrc2 with temporal noise (so
//               that it does not compress to nothing), x264 High, CRF 23
//   in2160.mp4  the same at 3840x2160, 2 s (memory)
//   in.wav      60 s of stereo 48 kHz, a tone with noise

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../../scripts/serve.mjs';
import { createKernel, installFile, run } from '../../src/node/index.ts';
import { serveHostFiles } from './host-files.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const all = (name) => args.flatMap((a, i) => (a === name ? [args[i + 1]] : []));
const opt = (name, fallback) => all(name)[0] ?? fallback;
const inputs = opt('--inputs');
if (!inputs) throw new Error('--inputs <dir> is required');

const make = opt('--make-inputs');
if (make) {
  fs.mkdirSync(inputs, { recursive: true });
  const ff = (...a) => execFileSync(make, ['-hide_banner', '-loglevel', 'error', '-y', ...a], { cwd: inputs, stdio: 'inherit' });
  for (const [name, size, seconds] of [['in1080.mp4', '1920x1080', 6], ['in2160.mp4', '3840x2160', 2]]) {
    ff('-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=25:duration=${seconds},noise=alls=12:allf=t+u`, '-pix_fmt', 'yuv420p',
      '-c:v', 'libx264', '-preset', 'medium', '-crf', '23', name);
  }
  ff('-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=60', '-f', 'lavfi', '-i',
    'anoisesrc=color=pink:amplitude=0.05:sample_rate=48000:duration=60', '-filter_complex', 'amix=inputs=2,aformat=channel_layouts=stereo', 'in.wav');
  console.log(`inputs in ${inputs}: ${fs.readdirSync(inputs).join(', ')}`);
  process.exit(0);
}

const runs = Number(opt('--runs', '3'));
const threads = opt('--threads', '1,8').split(',');
const only = new RegExp(opt('--only', '.'));
const hw = (t) => ['-threads', t];
const JOBS = [
  { name: 'decode H.264 1080p', args: (t) => [...hw(t), '-i', 'in1080.mp4', '-f', 'null', '-'] },
  { name: 'H.264 1080p to H.264 (OpenH264)', args: (t) => [...hw(t), '-i', 'in1080.mp4', ...hw(t), '-c:v', 'libopenh264', '-b:v', '6M', '-f', 'null', '-'] },
  { name: 'H.264 1080p to VP9 720p (libvpx, realtime)', args: (t) => [...hw(t), '-i', 'in1080.mp4', ...hw(t), '-vf', 'scale=1280:720',
    '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-row-mt', '1', '-b:v', '2M', '-f', 'null', '-'] },
  { name: 'H.264 1080p to MPEG-4', args: (t) => [...hw(t), '-i', 'in1080.mp4', ...hw(t), '-c:v', 'mpeg4', '-q:v', '4', '-f', 'null', '-'] },
  { name: 'H.264 4K to VP9 1080p (memory)', memory: true, args: (t) => [...hw(t), '-i', 'in2160.mp4', ...hw(t), '-vf', 'scale=1920:1080',
    '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-row-mt', '1', '-b:v', '4M', '-f', 'null', '-'] },
  { name: 'audio 60 s to AAC', single: true, args: () => ['-i', 'in.wav', '-c:a', 'aac', '-b:a', '160k', '-f', 'null', '-'] },
  { name: 'audio 60 s to MP3 (LAME)', single: true, args: () => ['-i', 'in.wav', '-c:a', 'libmp3lame', '-b:a', '192k', '-f', 'null', '-'] },
  { name: 'audio 60 s to Opus', single: true, args: () => ['-i', 'in.wav', '-c:a', 'libopus', '-b:a', '128k', '-f', 'null', '-'] },
].filter((j) => only.test(j.name));
const cases = JOBS.flatMap((j) => (j.single ? ['1'] : threads).map((t) => ({ name: `${j.name}, ${t} thread${t === '1' ? '' : 's'}`, argv: j.args(t) })));
const FLAGS = ['-hide_banner', '-nostdin', '-benchmark'];
/** Peak memory (KiB) from -benchmark's last line. */
const maxrss = (stderr) => Number(/maxrss=(\d+)KiB/.exec(stderr)?.[1] ?? NaN);
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

/** results[case][host] = { ms, kib } */
const results = new Map(cases.map((c) => [c.name, {}]));
const record = async (host, exec) => {
  for (const c of cases) {
    const ms = [];
    let kib = 0;
    for (let i = 0; i < runs; i++) {
      const r = await exec(c.argv);
      if (r.code !== 0) throw new Error(`${host}: ${c.name}: exit ${r.code}\n${r.stderr.slice(-2000)}`);
      ms.push(r.ms);
      kib = Math.max(kib, maxrss(r.stderr));
    }
    results.get(c.name)[host] = { ms: median(ms), kib };
    console.log(`${host}: ${c.name}: ${median(ms).toFixed(0)} ms (${ms.map((m) => m.toFixed(0)).join(', ')}), ${(kib / 1024).toFixed(0)} MiB`);
  }
};

for (const spec of all('--native')) {
  const [name, bin] = spec.split('=');
  await record(name, (argv) => {
    const t0 = performance.now();
    const r = spawnSync(bin, [...FLAGS, ...argv], { cwd: inputs, encoding: 'utf8', maxBuffer: 1 << 26 });
    return { code: r.status, ms: performance.now() - t0, stderr: r.stderr };
  });
}

const files = fs.readdirSync(inputs);
const box = opt('--box');
if (box) {
  const kernel = createKernel({});
  installFile(kernel, box, '/usr/bin/ffmpeg');
  for (const f of files) installFile(kernel, path.join(inputs, f), `/tmp/in/${f}`, 0o644);
  try {
    await record('node', async (argv) => {
      const t0 = performance.now();
      const r = await run(kernel, { path: '/usr/bin/ffmpeg', argv: ['ffmpeg', ...FLAGS, ...argv], cwd: '/tmp/in', env: { PATH: '/usr/bin' } });
      return { code: r.code, ms: performance.now() - t0, stderr: r.stderr };
    });
  } finally {
    kernel.stop();
  }
}

for (const browserName of all('--browser')) {
  const pw = createRequire(import.meta.url)('playwright');
  const server = createServer(path.join(root, 'demo'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const host = await serveHostFiles((p) => (files.includes(p.slice(1)) ? path.join(inputs, p.slice(1)) : null));
  const browser = await pw[browserName].launch();
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.waitForSelector('#status[data-state="ready"]', { timeout: 60000 });
    await page.evaluate(async ([origin, files]) => {
      for (const f of files) await window.h5box.writeFile(`/tmp/in/${f}`, new Uint8Array(await (await fetch(`${origin}/${f}`)).arrayBuffer()));
    }, [host.origin, files]);
    await record(browserName, (argv) =>
      page.evaluate(async (argv) => {
        let stderr = '';
        const t0 = performance.now();
        const status = await window.h5box.run('/usr/bin/ffmpeg', argv, { cwd: '/tmp/in', onStderr: (d) => (stderr += new TextDecoder().decode(d)) }).exited;
        return { code: status.code, ms: performance.now() - t0, stderr };
      }, [...FLAGS, ...argv]),
    );
  } finally {
    await browser.close();
    await host.close();
    server.close();
  }
}

const out = opt('--json');
if (out) {
  const previous = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : {};
  for (const [name, hosts] of results) previous[name] = { ...previous[name], ...hosts };
  fs.writeFileSync(out, JSON.stringify(previous, null, 2));
}
