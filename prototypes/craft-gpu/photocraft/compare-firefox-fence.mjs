#!/usr/bin/env node
// Repeatable 2-shard Firefox WebGL 2 comparison for wgpu-hal-30-wali-fence-wait.patch.
// Runs two concurrent Firefox shards of tests/e2e/steps/99-display-photocraft.mjs inside
// h5box-playwright with isolated HOME / Mesa shader caches, bind-mounting an instrumented
// copy of the step file and the target photocraft.wasm (before vs after, or single-side).
//
// Usage:
//   node prototypes/craft-gpu/photocraft/compare-firefox-fence.mjs \
//     --after out-4/photocraft.wasm [--before out-3/photocraft-nofencefix.wasm] \
//     [--rounds 10] [--cpus 8-9] [--image h5box-playwright:1.63-all] \
//     [--rust-log warn,photocraft*=info] [--out compare-ff.json]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const flag = (k, def = null) => {
  const i = argv.indexOf(k);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : def;
};

const defaultRepo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const repoRoot = path.resolve(flag('--repo', defaultRepo));
const beforeWasm = flag('--before') ? path.resolve(flag('--before')) : null;
const afterWasm = flag('--after') ? path.resolve(flag('--after')) : path.join(repoRoot, 'demo/apps/photocraft.wasm');
const rounds = Number(flag('--rounds', '10'));
const cpus = flag('--cpus', '8-9');
const dockerImage = flag('--image', 'h5box-playwright:1.63-all');
const rustLog = flag('--rust-log', '');
const outPath = path.resolve(flag('--out', 'compare-firefox-fence.json'));

if (!Number.isInteger(rounds) || rounds < 1) {
  console.error('--rounds must be a positive integer');
  process.exit(2);
}
for (const [label, p] of [['before', beforeWasm], ['after', afterWasm]]) {
  if (p && !fs.existsSync(p)) {
    console.error(`missing --${label} wasm: ${p}`);
    process.exit(2);
  }
}

function makeInstrumentedStep(srcPath, destPath) {
  let src = fs.readFileSync(srcPath, 'utf8');

  const oldEnv = "env: { LANG: 'zh_CN.UTF-8', PHOTOCRAFT_FORCE_GPU: '1' },";
  const newEnv = "env: { LANG: 'zh_CN.UTF-8', PHOTOCRAFT_FORCE_GPU: '1', ...(rustLog ? { RUST_LOG: rustLog } : {}) },";
  if (!src.includes(oldEnv)) throw new Error('expected launch 2 env line in 99-display-photocraft.mjs');
  src = src
    .replace('([file]) =>\n                window.box.display.launch(', '([file, rustLog]) =>\n                window.box.display.launch(')
    .replace(oldEnv, newEnv)
    .replace('              [E2E_IMG],\n            );', "              [E2E_IMG, process.env.COMPARE_RUST_LOG || ''],\n            );");

  const startMark = '            // Camera Raw GPU develop: confirm compositor is ready';
  const endMark = "            assert.equal(crState.developBackend, 'gpu', JSON.stringify(crState));";
  const sIdx = src.indexOf(startMark);
  const eIdx = src.indexOf(endMark);
  if (sIdx < 0 || eIdx < 0) throw new Error('expected Camera Raw block in 99-display-photocraft.mjs');

  const instrumented = `            const compT0 = performance.now();
            let compFirstKind = null;
            const preCr = await waitFor(
              () => inspectApp(p, pid),
              (st) => {
                if (!st) return false;
                const kind = st.perf?.renderPath?.current?.kind ?? null;
                if (compFirstKind === null) compFirstKind = kind;
                return kind !== 'compositorBuilding';
              },
              'GPU compositor ready before Camera Raw',
              30000,
              500,
            );
            const compWaitMs = Math.round(performance.now() - compT0);
            const bgLayer = preCr.document?.layers?.find((l) => l.id === baseLayer.id);
            assert.ok(bgLayer, \`expected base layer #\${baseLayer.id} in \${JSON.stringify(preCr.document?.layers)}\`);
            assert.equal((await runCtl(p, ['--pid', String(pid), 'layer.select', JSON.stringify({ layer: bgLayer.id })])).exitCode, 0);
            assert.equal((await runCtl(p, ['--pid', String(pid), 'app.save', '{"path":"/tmp/e2e-cr-before.png"}'])).exitCode, 0);
            const beforeCrImg = decodePng(await readBoxBytes(p, '/tmp/e2e-cr-before.png'));
            const beforePx = pixelAt(beforeCrImg, 40, 40);

            const readLog = () =>
              p.evaluate(async () => {
                const r = await window.box.exec([
                  '/bin/sh',
                  '-c',
                  'grep -v "slow frame:" /root/.config/photocraft/logs/photocraft.log 2>/dev/null || true',
                ]);
                return r.stdout;
              }).catch(() => '');

            const crT0 = performance.now();
            const crOpen = await runCtl(p, ['--pid', String(pid), 'ui.menu.invoke', '{"id":"filter.cameraRaw"}']);
            assert.equal(crOpen.exitCode, 0, JSON.stringify(crOpen));
            assert.equal(JSON.parse(crOpen.stdout).ok, true, crOpen.stdout);
            await runCtl(p, [
              '--pid',
              String(pid),
              'ui.menu.invoke',
              JSON.stringify({ id: 'filter.cameraRaw', params: { ui: { set: { exposure: 1.5, contrast: 30, shadows: 40 } } } }),
            ]);
            let nudged = 0;
            let cpuPollsAfterFallback = 0;
            let detectedFallback = false;
            let crState = null;
            let crErr = null;
            try {
              crState = await waitFor(
                async () => {
                  const st = await inspectApp(p, pid);
                  const cr = st?.cameraRaw ?? null;
                  if (cr?.developBackend === 'gpu') return cr;
                  if (cr?.developBackend === 'cpu' && !cr.previewPending) {
                    const logNow = await readLog();
                    if (logNow.includes('RAW Develop develops on the CPU')) {
                      detectedFallback = true;
                      cpuPollsAfterFallback++;
                      if (cpuPollsAfterFallback >= 2) throw new Error('CONFIRMED_CPU_FALLBACK');
                    }
                  }
                  if (cr && !cr.previewPending) {
                    nudged++;
                    const exposure = nudged % 2 === 1 ? 1.55 : 1.5;
                    await runCtl(p, [
                      '--pid',
                      String(pid),
                      'ui.menu.invoke',
                      JSON.stringify({ id: 'filter.cameraRaw', params: { ui: { set: { exposure, contrast: 30, shadows: 40 } } } }),
                    ]);
                  }
                  return cr;
                },
                (st) => st?.developBackend === 'gpu',
                \`Camera Raw GPU develop in \${browserName} (\${expectedGpuBackend})\`,
                60000,
                2000,
              );
            } catch (err) {
              crErr = err;
            }
            const crElapsedMs = Math.round(performance.now() - crT0);
            const diag = await readLog();
            const logLines = diag.split('\\n').filter(Boolean);
            const warnPendingLines = logLines.filter((l) => l.includes('wgpu-hal gles fence wait still pending'));
            const warnFinishedLines = logLines.filter((l) => l.includes('wgpu-hal gles fence wait finished'));
            const pollLines = logLines.filter((l) => l.includes('wgpu poll:'));
            const fallbackLines = logLines.filter((l) => l.includes('RAW Develop develops on the CPU'));
            console.log(
              'COMPARE_METRIC_JSON ' +
                JSON.stringify({
                  mode: frame ? 'frame' : 'page',
                  compFirstKind,
                  compWaitMs,
                  crElapsedMs,
                  nudged,
                  ok: crErr === null && crState?.developBackend === 'gpu',
                  fellBackCpu: detectedFallback || fallbackLines.length > 0,
                  developBackend: crState?.developBackend ?? (await inspectApp(p, pid).catch(() => null))?.cameraRaw?.developBackend ?? null,
                  warnPendingLines,
                  warnFinishedLines,
                  pollLines,
                  fallbackLines,
                  tailLog: logLines.slice(-30),
                }),
            );
            if (crErr) {
              throw new Error(\`Camera Raw GPU develop failed (nudged=\${nudged}, elapsed=\${crElapsedMs}ms, fallback=\${detectedFallback}): \${crErr.message}\\n\${diag}\`);
            }
`;

  fs.writeFileSync(destPath, src.slice(0, sIdx) + instrumented + src.slice(eIdx));
}

const innerScript = `
set -u
export BROWSER=firefox
mkdir -p /tmp/s1/.cache /tmp/s2/.cache
(
  export HOME=/tmp/s2 XDG_CACHE_HOME=/tmp/s2/.cache
  STEP_FILES=99-display-photocraft.mjs node tests/e2e/run.mjs >/tmp/s2.out 2>&1
  echo "SHARD2_EXIT=$?" >>/tmp/s2.out
) &
S2=$!
trap 'kill -TERM "$S2" 2>/dev/null || true; wait "$S2" 2>/dev/null || true; rm -f /work/demo/e2e-*.h5img' EXIT
sleep 0.5
HOME=/tmp/s1 XDG_CACHE_HOME=/tmp/s1/.cache STEP_FILES=99-display-photocraft.mjs node tests/e2e/run.mjs
CODE=$?
wait "$S2" 2>/dev/null || true
grep '^COMPARE_METRIC_JSON ' /tmp/s2.out | sed 's/^COMPARE_METRIC_JSON /SHARD2_METRIC_JSON /' || true
grep '^SHARD2_EXIT=' /tmp/s2.out || true
rm -f /work/demo/e2e-*.h5img
exit $CODE
`;

function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'photocraft-ff-cmp-'));
const stepFile = path.join(tmpDir, 'compare-step.mjs');
try {
  makeInstrumentedStep(path.join(repoRoot, 'tests/e2e/steps/99-display-photocraft.mjs'), stepFile);

  const schedule = [];
  for (let i = 1; i <= rounds; i++) {
    if (beforeWasm) schedule.push(['before', beforeWasm, i]);
    if (afterWasm) schedule.push(['after', afterWasm, i]);
  }

  const uid = process.getuid ? `${process.getuid()}:${process.getgid()}` : '1000:115';
  const results = {
    cpus,
    rounds,
    dockerImage,
    rustLog: rustLog || '(default: warn,photocraft*=info)',
    load: `2 concurrent Firefox shards of 99-display-photocraft.mjs on --cpuset-cpus ${cpus} (--shm-size 3g, --tmpfs /tmp, isolated HOME/cache)`,
    runs: [],
  };

  for (const [label, wasmPath, roundIdx] of schedule) {
    console.log(`=== [${label}] round ${roundIdx}/${rounds} (cpus=${cpus}) ===`);
    const t0 = performance.now();
    const args = [
      'run', '--rm',
      '--name', `h5box-pc-ff-cmp-${label}-r${roundIdx}-${process.pid}`,
      '--cpuset-cpus', cpus,
      '--shm-size', '3g',
      '--tmpfs', '/tmp:rw,exec,nosuid,nodev,mode=1777',
      '-u', uid,
      ...(rustLog ? ['-e', `COMPARE_RUST_LOG=${rustLog}`] : []),
      '-v', `${repoRoot}:/work`,
      '-v', `${stepFile}:/work/tests/e2e/steps/99-display-photocraft.mjs:ro`,
      '-v', `${wasmPath}:/work/demo/apps/photocraft.wasm:ro`,
      '-w', '/work',
      dockerImage,
      'bash', '-c', innerScript,
    ];
    const r = spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 600_000 });
    const wallSec = Math.round((performance.now() - t0) / 100) / 10;
    const metrics = [];
    const shard2Metrics = [];
    let shard2Exit = null;
    for (const line of (r.stdout || '').split('\n')) {
      if (line.startsWith('COMPARE_METRIC_JSON ')) metrics.push(JSON.parse(line.slice('COMPARE_METRIC_JSON '.length)));
      else if (line.startsWith('SHARD2_METRIC_JSON ')) shard2Metrics.push(JSON.parse(line.slice('SHARD2_METRIC_JSON '.length)));
      else if (line.startsWith('SHARD2_EXIT=')) shard2Exit = Number(line.split('=')[1]);
    }
    const entry = {
      label,
      round: roundIdx,
      cpus,
      exit: r.status,
      shard2Exit,
      wallSec,
      metrics,
      shard2Metrics,
      stdoutTail: (r.stdout || '').split('\n').slice(-15),
      stderrTail: (r.stderr || '').split('\n').slice(-10),
    };
    results.runs.push(entry);
    fs.writeFileSync(outPath, JSON.stringify(results, null, 2) + '\n');

    for (const [tag, list] of [['S1', metrics], ['S2', shard2Metrics]]) {
      for (const m of list) {
        console.log(
          `  ${tag} mode=${m.mode} ok=${m.ok} crMs=${m.crElapsedMs} nudged=${m.nudged} compMs=${m.compWaitMs}(${m.compFirstKind}) cpuFb=${m.fellBackCpu} pending=${m.warnPendingLines.length} finished=${m.warnFinishedLines.length} polls=${m.pollLines.length}`,
        );
        for (const l of [...m.warnPendingLines.slice(0, 2), ...m.warnFinishedLines.slice(0, 2), ...m.pollLines.slice(0, 2), ...m.fallbackLines.slice(0, 2)]) {
          console.log(`    LOG: ${l}`);
        }
      }
    }
  }

  console.log('\n=== SUMMARY ===');
  for (const label of ['before', 'after']) {
    for (const tag of ['S1', 'ALL']) {
      for (const mode of ['page', 'frame']) {
        const ms = [];
        for (const run of results.runs) {
          if (run.label !== label) continue;
          const src = tag === 'S1' ? run.metrics : [...run.metrics, ...run.shard2Metrics];
          ms.push(...src.filter((m) => m.mode === mode));
        }
        if (!ms.length) continue;
        const oks = ms.filter((m) => m.ok).length;
        const fbs = ms.filter((m) => m.fellBackCpu).length;
        const pends = ms.filter((m) => m.warnPendingLines.length > 0).length;
        const fins = ms.filter((m) => m.warnFinishedLines.length > 0).length;
        const allTimes = ms.map((m) => m.crElapsedMs);
        const okTimes = ms.filter((m) => m.ok).map((m) => m.crElapsedMs);
        const okStr = okTimes.length ? `min=${Math.min(...okTimes)} med=${median(okTimes)} max=${Math.max(...okTimes)}` : 'none';
        const allStr = `min=${Math.min(...allTimes)} med=${median(allTimes)} max=${Math.max(...allTimes)}`;
        console.log(`${label.padEnd(6)} ${tag.padEnd(3)} ${mode.padEnd(5)}: n=${ms.length} ok=${oks} cpuFb=${fbs} pending=${pends} finished=${fins} okMs(${okStr}) allMs(${allStr})`);
      }
    }
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
