#!/usr/bin/env node
// PhotoCraft scoped-thread-cap isolation benchmark (Section 3.B.5):
// Compares tuned vs nothreadcap binaries inside h5box (Node host) on 10 MP PNG encode,
// 10 MP PSD save, and 10 MP Gaussian blur (radius 12).
import fs from 'node:fs';
import path from 'node:path';
import { bootH5Box } from '../../../src/node/index.ts';
import { buildRootfs } from '../../../tools/mkrootfs.mjs';

const args = process.argv.slice(2);
const flag = (k, def = null) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : def;
};

const outDir = flag('--out-dir', path.resolve('out'));
const samplePath = flag('--sample', path.join(outDir, 'samples/great-wave.jpg'));
const tunedWasm = flag('--tuned', path.join(outDir, 'photocraft.wasm'));
const noCapWasm = flag('--nothreadcap', path.join(outDir, 'photocraft-nothreadcap.wasm'));
const outPath = flag('--out', path.join(outDir, 'bench-cli-caps.json'));
const tmpDir = flag('--tmp', '/tmp/pc-cli-bench');
const rounds = Number(flag('--rounds', '2'));

fs.mkdirSync(tmpDir, { recursive: true });
const sampleBytes = fs.readFileSync(samplePath);

async function makeImg(label, wasmPath) {
  const apps = path.join(tmpDir, `apps-${label}`);
  fs.rmSync(apps, { recursive: true, force: true });
  fs.mkdirSync(apps, { recursive: true });
  fs.copyFileSync(wasmPath, path.join(apps, 'photocraft.wasm'));
  const img = path.join(tmpDir, `${label}.h5img`);
  await buildRootfs(img, { appsDir: apps, programs: ['photocraft'] });
  return img;
}

async function runOp(box, name, argv) {
  let peakMem = 0;
  let peakTasks = 0;
  const sample = async () => {
    try {
      const u = await box.usage();
      if (u.box.memoryBytes > peakMem) peakMem = u.box.memoryBytes;
      if (u.box.tasks > peakTasks) peakTasks = u.box.tasks;
    } catch {}
  };
  const poll = setInterval(sample, 40);
  const t0 = performance.now();
  const r = await box.exec(argv, { env: { HOME: '/root', LANG: 'C.UTF-8' }, timeoutMs: 120000 });
  const elapsedMs = Math.round((performance.now() - t0) * 10) / 10;
  clearInterval(poll);
  await sample();
  if (r.exitCode !== 0) {
    throw new Error(`${name} failed (rc=${r.exitCode}): ${r.stderr.slice(0, 300)}`);
  }
  return {
    name,
    elapsedMs,
    peakMemMiB: Math.round((peakMem / 1048576) * 10) / 10,
    peakTasks,
  };
}

async function benchVariant(label, imgPath) {
  const ops = [
    { name: 'png_encode_10mp', argv: ['/usr/bin/photocraft', 'convert', '/tmp/in.jpg', '/tmp/out.png'] },
    { name: 'psd_save_10mp', argv: ['/usr/bin/photocraft', 'convert', '/tmp/in.jpg', '/tmp/out.psd'] },
    {
      name: 'gaussian_blur_r12_10mp',
      argv: ['/usr/bin/photocraft', 'run', '/tmp/in.jpg', '--cmd', 'filter.blur.gaussianBlur', '--params', '{"radius":12}', '--out', '/tmp/blur.png'],
    },
  ];
  const imgBytes = fs.readFileSync(imgPath);
  const runs = [];
  for (let round = 1; round <= rounds; round++) {
    for (const op of ops) {
      const { box } = bootH5Box({ limits: { memoryBytes: 2 * 1024 ** 3, tasks: 128 } });
      try {
        await box.mountImage(imgBytes);
        await box.writeFile('/tmp/in.jpg', sampleBytes);
        const res = await runOp(box, op.name, op.argv);
        runs.push({ label, round, ...res });
        console.log(JSON.stringify({ label, round, ...res }));
      } finally {
        await box.shutdown();
      }
    }
  }
  return runs;
}

const tunedImg = await makeImg('tuned', tunedWasm);
const noCapImg = await makeImg('nothreadcap', noCapWasm);

const results = [
  ...(await benchVariant('tuned', tunedImg)),
  ...(await benchVariant('nothreadcap', noCapImg)),
];

fs.writeFileSync(outPath, JSON.stringify({ samplePath, rounds, results }, null, 2) + '\n');
console.log('Wrote CLI thread-cap benchmark to', outPath);
