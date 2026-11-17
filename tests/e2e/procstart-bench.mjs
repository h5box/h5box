#!/usr/bin/env node
// Where the time of starting processes goes in a browser (docs/process-start.md), for a box on the
// page and a box in a frame (boot({ frame })): the same workloads as tests/compat/procstart.mjs
// (a shell loop, pipelines, git status, Python's fork, processes started from the page one after
// another and after a pause), wall time measured on the page. Also how long a new process worker
// takes from `new Worker` to taking messages, and the kernel's worker pool after each workload when
// the kernel reports it (KernelService.workerPool).
//
// With --agent, instead what an agent's commands feel, in a box with the fetch network and Node:
// curl over HTTPS 50 times in a row to a server on this machine (each connection forks tlsproxy's
// child in the box), npm scripts, typical git commands, each after a second of idle.
//
// Usage: npm run build && [BROWSER=firefox|webkit] node tests/e2e/procstart-bench.mjs [--reps N] [--only <regex>]
//          [--modes page,frame] [--stats] [--agent] [--reuse <JSON: BootOptions.workerReuse, e.g. false>]
//   --stats also reports the start-up phases (KernelOptions.stats) from a build whose kernel worker turns
//   statistics on for the host name h5stats and answers KernelService.kstats (docs/process-start.md has
//   the patch; the boot options have no such switch).

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createServer } from '../../scripts/serve.mjs';

const { values: opts } = parseArgs({
  options: {
    reps: { type: 'string', default: '3' },
    only: { type: 'string' },
    modes: { type: 'string', default: 'page,frame' },
    stats: { type: 'boolean' },
    agent: { type: 'boolean' },
    reuse: { type: 'string' },
  },
});
const playwright = createRequire(import.meta.url)('playwright');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const server = createServer(path.join(root, 'demo'));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const url = `http://127.0.0.1:${port}/`;
const frameUrl = `http://localhost:${port}/dist/frame.html`;

const forkLoop = (gap) => `python3 -c 'import os, time\nfor i in range(20):\n    time.sleep(${gap})\n    pid = os.fork()\n    if pid == 0: os._exit(0)\n    os.waitpid(pid, 0)'`;
const PIPE5 = 'cat README.md | tr a-z A-Z | sort | uniq -c | wc -l';
const WORKLOADS = [
  { name: 'host-true-burst', host: { n: 50, gap: 0 } },
  { name: 'host-true-idle', host: { n: 10, gap: 250 } },
  { name: 'true-200', cmd: 'for i in $(seq 200); do /bin/true; done' },
  { name: 'pipe5', cmd: PIPE5 },
  { name: 'pipe5-x20', cmd: `for i in $(seq 20); do ${PIPE5} > /dev/null; done` },
  { name: 'git-status-30', cmd: 'for i in $(seq 30); do git status --short > /dev/null; done', cwd: '/tmp/ps/repo' },
  { name: 'fork-burst', cmd: forkLoop(0) },
  { name: 'fork-idle', cmd: forkLoop(0.2), sleepMs: 4000 },
].filter((w) => !opts.only || new RegExp(opts.only).test(w.name));

const workerReuse = opts.reuse === undefined ? undefined : JSON.parse(opts.reuse);
const browser = await playwright[process.env.BROWSER ?? 'chromium'].launch();
// The agent workloads' HTTPS server has a certificate the browser does not know.
const page = await (await browser.newContext({ ignoreHTTPSErrors: true })).newPage();
page.on('console', (m) => m.type() === 'error' && console.log(`  [console] ${m.text()}`));
await page.goto(url);
await page.waitForFunction(() => window.h5box && window.boot, null, { timeout: 120000 });

// A new worker of the process script: from `new Worker` until it has loaded and handled a message
// (an empty module without _start, which it reports as a trap), or said it is ready.
const workerStart = await page.evaluate(async () => {
  const src = new URL('dist/process.worker.js', location.href).href;
  const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
  const image = { module, abi: 'wali', globalExports: [], tableExport: null, asyncify: false, memoryImport: { module: 'env', name: 'memory' }, funcImports: [] };
  const times = [];
  for (let i = 0; i < 10; i++) {
    const t0 = performance.now();
    const w = new Worker(src, { name: 'probe' });
    await new Promise((resolve) => {
      w.onmessage = resolve;
      const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
      w.postMessage({ type: 'start', pid: 1, tid: 1, channel: new SharedArrayBuffer(1 << 16), doorbell: new SharedArrayBuffer(8), image, memory, argv: [], env: [], envFile: '', bootTime: 0 });
    });
    times.push(performance.now() - t0);
    w.terminate();
    await new Promise((r) => setTimeout(r, 50));
  }
  return times;
});
console.log(`process worker, new Worker → first message: ${workerStart.map((t) => t.toFixed(1)).join(' ')} ms`);

if (opts.agent) {
  await agent();
  await browser.close();
  server.close();
  process.exit(0);
}

const rows = [];
for (const mode of opts.modes.split(',')) {
  const r = await page.evaluate(
    async ({ workloads, reps, frame, stats, workerReuse }) => {
      const hostname = stats ? 'h5stats' : undefined;
      const box = await window.boot(frame ? { rootfs: new URL('../rootfs.h5img', frame).href, frame, hostname, workerReuse } : { rootfs: new URL('rootfs.h5img', location.href).href, hostname, workerReuse });
      const kstats = (reset) => (stats ? box.link.call('kstats', reset).catch(() => null) : null);
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
      const sh = async (cmd, cwd = '/tmp/ps') => {
        const res = await box.exec(cmd, { cwd, shell: '/usr/bin/bash', timeoutMs: 300000 });
        if (res.exitCode !== 0) throw new Error(`${cmd}: ${JSON.stringify(res).slice(0, 400)}`);
        return res;
      };
      try {
        // The fixture: a README and a repository of 400 files with 5 commits.
        await box.createDirectory('/tmp/ps/repo', { recursive: true });
        await box.writeFile('/tmp/ps/README.md', Array.from({ length: 200 }, (_, i) => `line ${i % 37} of the readme\n`).join(''));
        for (let d = 0; d < 20; d++) {
          await box.createDirectory(`/tmp/ps/repo/pkg${d}`, { recursive: true });
          await Promise.all(Array.from({ length: 20 }, (_, f) => box.writeFile(`/tmp/ps/repo/pkg${d}/m${f}.js`, `export const v = ${d * 31 + f};\n`)));
        }
        const git = 'export HOME=/tmp/ps GIT_AUTHOR_NAME=Dev GIT_AUTHOR_EMAIL=d@example.com GIT_COMMITTER_NAME=Dev GIT_COMMITTER_EMAIL=d@example.com;';
        await sh(`${git} git init -q -b main && git add -A && git commit -q -m c0 && for c in 1 2 3 4; do for d in $(seq 0 19); do echo "// $c" >> pkg$d/m$c.js; done; git add -A; git commit -q -m c$c; done; echo edit > pkg3/m1.js`, '/tmp/ps/repo');
        const pool = async () => (typeof box.link?.call === 'function' ? box.link.call('workerPool').catch(() => null) : null);
        const once = async (w) => {
          await sleep(250);
          await kstats(true);
          if (w.host) {
            let ms = 0;
            for (let i = 0; i < w.host.n; i++) {
              if (w.host.gap) await sleep(w.host.gap);
              const t0 = performance.now();
              const code = await box.run('/bin/true', []);
              ms += performance.now() - t0;
              if (code !== 0) throw new Error(`/bin/true: ${code}`);
            }
            return ms;
          }
          const t0 = performance.now();
          await sh(w.cmd, w.cwd);
          return performance.now() - t0 - (w.sleepMs ?? 0);
        };
        // Start-up phases per start (avg ms) over the measured runs.
        const phases = (snaps) => {
          const sum = {};
          for (const s of snaps) for (const [k, p] of Object.entries(s?.phases ?? {})) (sum[k] ??= { n: 0, ms: 0 }), (sum[k].n += p.n), (sum[k].ms += p.ms);
          for (const s of snaps) for (const k of ['fork', 'execve']) if (s?.calls[k]) (sum[`kernel.${k}`] ??= { n: 0, ms: 0 }), (sum[`kernel.${k}`].n += s.calls[k].n), (sum[`kernel.${k}`].ms += s.calls[k].wall);
          return Object.fromEntries(Object.entries(sum).sort().map(([k, p]) => [k, +(p.ms / p.n).toFixed(2)]));
        };
        const out = [];
        for (const w of workloads) {
          await once(w);
          const ms = [];
          const snaps = [];
          for (let i = 0; i < reps; i++) {
            ms.push(await once(w));
            snaps.push(await kstats(false));
          }
          out.push({ name: w.name, ms: +median(ms).toFixed(1), all: ms.map((x) => Math.round(x)), pool: await pool(), phases: stats ? phases(snaps) : undefined });
        }
        return out;
      } finally {
        await box.shutdown();
      }
    },
    { workloads: WORKLOADS, reps: Number(opts.reps), frame: mode === 'frame' ? frameUrl : null, stats: !!opts.stats, workerReuse },
  );
  for (const w of r) console.log(`${mode} ${w.name}: ${w.ms} ms (${w.all.join(' ')})${w.pool ? ` pool ${JSON.stringify(w.pool)}` : ''}${w.phases ? `\n    ${JSON.stringify(w.phases)}` : ''}`);
  rows.push({ mode, workloads: r });
}
await browser.close();
server.close();
console.log(JSON.stringify({ workerStart, rows }));

/** The --agent workloads, on the page, each after 1 s of idle (5 runs, the median). */
async function agent() {
  const { CertAuthority } = await import(new URL('../../src/kernel/net/certs.ts', import.meta.url).href);
  const https = await import('node:https');
  const ca = await CertAuthority.create();
  const { cert, key } = await ca.issue('127.0.0.1');
  const tls = https.createServer({ cert, key }, (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.end('hello\n');
  });
  await new Promise((resolve) => tls.listen(0, '127.0.0.1', resolve));
  const loads = [
    { name: 'curl-https-50', cmd: `for i in $(seq 50); do curl -sS https://10.0.2.2:${tls.address().port}/ > /dev/null; done` },
    { name: 'npm-run', cmd: 'npm run -s hello', cwd: '/tmp/ag/proj' },
    { name: 'npm-test', cmd: 'npm test --silent', cwd: '/tmp/ag/proj' },
    { name: 'git-status', cmd: 'git status --short', cwd: '/tmp/ag/repo' },
    { name: 'git-log', cmd: 'git log --oneline -5', cwd: '/tmp/ag/repo' },
    { name: 'git-diff', cmd: 'git diff --stat HEAD~1', cwd: '/tmp/ag/repo' },
    { name: 'git-commit', cmd: 'git add -A && git commit -qm wip && git reset -q --soft HEAD~1', cwd: '/tmp/ag/repo' },
    { name: 'git-grep', cmd: 'git grep -n "v =" | wc -l', cwd: '/tmp/ag/repo' },
  ].filter((w) => !opts.only || new RegExp(opts.only).test(w.name));
  const r = await page.evaluate(
    async ({ loads, workerReuse }) => {
      const box = await window.boot({ rootfs: new URL('rootfs.h5img', location.href).href, network: { fetch: true }, jsExecutables: true, workerReuse });
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
      const env = { HOME: '/tmp/ag', GIT_AUTHOR_NAME: 'Dev', GIT_AUTHOR_EMAIL: 'd@example.com', GIT_COMMITTER_NAME: 'Dev', GIT_COMMITTER_EMAIL: 'd@example.com' };
      const sh = async (cmd, cwd = '/tmp/ag') => {
        const res = await box.exec(cmd, { cwd, env, shell: '/usr/bin/bash', timeoutMs: 300000 });
        if (res.exitCode !== 0) throw new Error(`${cmd}: ${JSON.stringify(res).slice(0, 400)}`);
        return res;
      };
      try {
        await box.createDirectory('/tmp/ag/proj', { recursive: true });
        await box.writeFile('/tmp/ag/proj/package.json', JSON.stringify({ name: 'p', version: '1.0.0', scripts: { hello: 'echo hello', test: 'node -e "process.exit(0)"' } }));
        await box.createDirectory('/tmp/ag/repo', { recursive: true });
        for (let d = 0; d < 10; d++) {
          await box.createDirectory(`/tmp/ag/repo/pkg${d}`, { recursive: true });
          await Promise.all(Array.from({ length: 10 }, (_, f) => box.writeFile(`/tmp/ag/repo/pkg${d}/m${f}.js`, `export const v = ${d * 31 + f};\n`)));
        }
        await sh('git init -q -b main && git add -A && git commit -q -m c0 && echo x >> pkg1/m1.js && git commit -qam c1 && echo y >> pkg2/m2.js', '/tmp/ag/repo');
        const out = [];
        for (const w of loads) {
          await sh(w.cmd, w.cwd);
          const ms = [];
          for (let i = 0; i < 5; i++) {
            await sleep(1000);
            const t0 = performance.now();
            await sh(w.cmd, w.cwd);
            ms.push(performance.now() - t0);
          }
          out.push({ name: w.name, ms: +median(ms).toFixed(1), all: ms.map((x) => Math.round(x)) });
        }
        return out;
      } finally {
        await box.shutdown();
      }
    },
    { loads, workerReuse },
  );
  for (const w of r) console.log(`agent ${w.name}: ${w.ms} ms (${w.all.join(' ')})`);
  tls.close();
}
