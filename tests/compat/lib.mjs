// What run.mjs and profile.mjs share: the fixture on this machine and in a
// box, the normalised environment both sides run with, the HTTP server the
// network commands talk to, and a runner for each side.

import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeFixture } from './fixture.mjs';

const here = dirname(fileURLToPath(import.meta.url));
export const REPO = join(here, '..', '..');
export const APPS_DIR = join(REPO, 'demo', 'apps');
/** Where the fixture lives, at the same path on this machine and in the box. */
export const ROOT = process.env.COMPAT_ROOT ?? '/tmp/h5compat';
export const FX = `${ROOT}/fx`;
export const WORK = `${ROOT}/w`;
/**
 * Resets the working copy: run before every command, on each side with its own rm and cp. Then
 * the directories get their times back (dirtimes.sh): BusyBox's cp -a and tar leave them at now.
 */
export const RESET = `rm -rf ${WORK} && cp -a ${FX} ${WORK} && cd ${WORK} && sh ${ROOT}/dirtimes.sh`;
/** In the box, this machine's loopback (src/node/net.ts). */
const BOX_LOOPBACK = '10.0.2.2';

/** Environment both sides run with; `srv` is the HTTP server as that side reaches it. */
export function environment(side, srv) {
  const url = new URL(srv);
  const env = {
    LC_ALL: 'C',
    LANG: 'C',
    TZ: 'UTC',
    HOME: `${WORK}/home`,
    USER: 'root',
    LOGNAME: 'root',
    SHELL: '/bin/bash',
    TERM: 'dumb',
    PAGER: 'cat',
    GIT_PAGER: 'cat',
    SRV: srv,
    SRVHOST: url.hostname,
    SRVPORT: url.port,
    npm_config_update_notifier: 'false',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
  };
  if (side === 'box') return { ...env, PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin' };
  // This machine: its own PATH, and where tools installed per user keep their state (HOME is the fixture's).
  const host = { ...env, PATH: process.env.PATH.split(':').filter((p) => !p.startsWith('/nix/')).join(':') };
  const home = process.env.HOME ?? '/root';
  if (existsSync(`${home}/.local`)) host.PYTHONUSERBASE = `${home}/.local`;
  if (existsSync(`${home}/.rustup`)) host.RUSTUP_HOME = `${home}/.rustup`;
  if (existsSync(`${home}/.cargo`)) host.CARGO_HOME = `${home}/.cargo`;
  return host;
}

/** Builds the fixture under ROOT, plus the npm package the registry serves. */
export function prepareFixture() {
  makeFixture(FX);
  const pkg = join(ROOT, 'npm', 'src', 'package');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), '{ "name": "tiny-pad", "version": "1.0.0", "main": "index.js" }\n');
  writeFileSync(join(pkg, 'index.js'), "module.exports = (s, n) => String(s).padStart(n, '0');\n");
  execFileSync('sh', ['-c', 'tar --owner=0 --group=0 --mtime=@0 -C src -cf - package | gzip -n > tiny-pad-1.0.0.tgz'], { cwd: join(ROOT, 'npm') });
  execFileSync('tar', ['--owner=0', '--group=0', '--numeric-owner', '-cf', join(ROOT, 'fx.tar'), '-C', ROOT, 'fx']);
  writeFileSync(join(ROOT, 'dirtimes.sh'), dirTimes(FX));
}

/** A script that gives every directory under `dir` (and itself) its time, as `touch -t` (UTC) in groups. */
function dirTimes(dir) {
  const byTime = new Map();
  const walk = (abs, rel) => {
    const t = new Date(statSync(abs).mtimeMs).toISOString();
    const stamp = `${t.slice(0, 4)}${t.slice(5, 7)}${t.slice(8, 10)}${t.slice(11, 13)}${t.slice(14, 16)}.${t.slice(17, 19)}`;
    (byTime.get(stamp) ?? byTime.set(stamp, []).get(stamp)).push(`'${rel}'`);
    for (const e of readdirSync(abs, { withFileTypes: true })) if (e.isDirectory()) walk(join(abs, e.name), `${rel}/${e.name}`);
  };
  walk(dir, '.');
  return [...byTime].map(([stamp, dirs]) => `TZ=UTC touch -m -t ${stamp} ${dirs.join(' ')}\n`).join('');
}

/**
 * The HTTP server of the `net` fixture; `url(side)` is its address from that side. Given a
 * `registry` (a directory of npm tarballs, as profile.mjs packs them, and their index.json), it
 * also serves those under /npm2/ as a registry would.
 */
export async function startServer({ registry } = {}) {
  const tgz = readFileSync(join(ROOT, 'npm', 'tiny-pad-1.0.0.tgz'));
  const index = registry ? JSON.parse(readFileSync(join(registry, 'index.json'), 'utf8')) : {};
  const server = createServer((req, res) => {
    res.sendDate = false;
    const path = new URL(req.url, 'http://x').pathname;
    const send = (code, body, type = 'text/plain') => res.writeHead(code, { 'Content-Type': type }).end(body);
    const json = (o) => send(200, JSON.stringify(o) + '\n', 'application/json');
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      if (path === '/') return send(200, 'hello from the compat server\n');
      if (path === '/json') return json({ name: 'demo', items: [1, 2, 3] });
      if (path === '/redirect') return res.writeHead(302, { Location: '/' }).end();
      if (path.startsWith('/status/')) return send(Number(path.slice(8)), `status ${path.slice(8)}\n`);
      if (path === '/echo') return json({ method: req.method, type: req.headers['content-type'] ?? null, length: body.length, body: body.length < 200 ? body : null });
      if (path === '/headers') return json({ authorization: req.headers.authorization ?? null, accept: req.headers.accept ?? null });
      if (path === '/slow') return setTimeout(() => send(200, 'slow\n'), 3000);
      if (path === '/file.txt') return send(200, 'file contents\n'.repeat(3));
      if (path === '/npm/tiny-pad') {
        const dist = {
          tarball: `http://${req.headers.host}/npm/tiny-pad/-/tiny-pad-1.0.0.tgz`,
          shasum: createHash('sha1').update(tgz).digest('hex'),
          integrity: 'sha512-' + createHash('sha512').update(tgz).digest('base64'),
        };
        return json({ name: 'tiny-pad', 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': { name: 'tiny-pad', version: '1.0.0', main: 'index.js', dist } } });
      }
      if (path === '/npm/tiny-pad/-/tiny-pad-1.0.0.tgz') return send(200, tgz, 'application/octet-stream');
      if (registry && path.startsWith('/npm2/')) {
        const name = decodeURIComponent(path.slice(6));
        if (name.includes('/-/')) return send(200, readFileSync(join(registry, name.slice(name.lastIndexOf('/') + 1))), 'application/octet-stream');
        const doc = index[name];
        if (!doc) return send(404, '{}', 'application/json');
        const base = `http://${req.headers.host}/npm2/${name}/-/`;
        const versions = Object.fromEntries(Object.entries(doc.versions).map(([v, m]) => [v, { ...m, dist: { ...m.dist, tarball: base + m.dist.file } }]));
        return json({ name, 'dist-tags': doc['dist-tags'], versions });
      }
      send(404, 'not found\n');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    url: (side) => `http://${side === 'box' ? BOX_LOOPBACK : '127.0.0.1'}:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** Runs `cmd` with bash on this machine. */
export function runHost(cmd, { cwd, env, timeoutMs }) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const child = spawn('/bin/bash', ['-c', cmd], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const out = [];
    const err = [];
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {}
    }, timeoutMs);
    let done = false;
    const finish = (code, signal) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code: timedOut ? null : code, signal, timedOut, ms: performance.now() - t0, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    };
    // A background job may hold stdout open after bash exits: give the pipes a moment, then go on.
    child.on('exit', (code, signal) => setTimeout(() => finish(code, signal), 300));
    child.on('close', (code, signal) => finish(code, signal));
  });
}

let rootfs = null;

/**
 * A box booted from the demo's root filesystem with the fixture extracted at
 * FX, Node.js allowed, this machine's network reachable, statistics on;
 * `opts` are further kernel options, `opts.platform` overrides the Node platform's members.
 */
export async function bootBox({ platform, ...opts } = {}) {
  const { DirectBackend, Kernel, createNodePlatform, mountImage, run } = await import('../../src/node/index.ts');
  const { rootfsEntries } = await import('../../tools/mkrootfs.mjs');
  const { buildImage } = await import('../../tools/mkimage.mjs');
  const logs = [];
  const log = (level, message) => logs.push(`[${level}] ${message}`);
  // As createKernel() makes it, but `platform` may override what the Node platform has (idleSpinMs, say).
  const kernel = new Kernel({
    jsExecutables: true,
    stats: true,
    network: new DirectBackend({ allowPrivate: true }),
    log,
    ...opts,
    platform: { ...createNodePlatform({ log }), ...platform },
  });
  kernel.start();
  rootfs ??= rootfsEntries({ appsDir: APPS_DIR }).then((entries) => buildImage({ entries }).image);
  await mountImage(kernel, await rootfs);
  for (const f of ['fx.tar', 'dirtimes.sh']) kernel.writeFile(`${ROOT}/${f}`, new Uint8Array(readFileSync(join(ROOT, f))), 0o644);
  const env = { PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', HOME: '/root' };
  const r = await run(kernel, { path: '/bin/sh', argv: ['sh', '-c', `tar -xf ${ROOT}/fx.tar -C ${ROOT} && rm ${ROOT}/fx.tar && cd ${FX} && sh ${ROOT}/dirtimes.sh`], env, timeoutMs: 120000 });
  if (r.code !== 0) throw new Error(`could not extract the fixture in the box: ${r.stderr}`);
  /**
   * Runs `cmd` with the box's bash, standard input /dev/null as on this machine (stdio 'ignore') and in
   * the agent's shell (src/agent/shell.ts), not an empty pipe: `rg PATTERN` searches a pipe on stdin
   * instead of the current directory. On the command's own line, so bash's line numbers stay.
   */
  const exec = async (cmd, { cwd, env, timeoutMs, shell = '/usr/bin/bash' }) => {
    const t0 = performance.now();
    const argv = [shell.slice(shell.lastIndexOf('/') + 1), '-c', `exec </dev/null; ${cmd}`];
    const res = await run(kernel, { path: shell, argv, env, cwd, timeoutMs });
    const timedOut = res.signal === 9 && performance.now() - t0 >= timeoutMs - 50;
    return { code: timedOut ? null : res.code, signal: res.signal, timedOut, ms: performance.now() - t0, stdout: res.stdout, stderr: res.stderr };
  };
  /** Copies the host directory `dir` into the box at `to` (as a tar, so times and modes stay). */
  const load = async (dir, to) => {
    const tar = execFileSync('tar', ['--owner=0', '--group=0', '--numeric-owner', '-cf', '-', '-C', dir, '.'], { maxBuffer: 1 << 30 });
    kernel.writeFile('/tmp/load.tar', new Uint8Array(tar), 0o644);
    const r = await run(kernel, { path: '/bin/sh', argv: ['sh', '-c', `mkdir -p ${to} && tar -xf /tmp/load.tar -C ${to} && rm /tmp/load.tar`], env, timeoutMs: 300000 });
    if (r.code !== 0) throw new Error(`could not copy ${dir} into the box: ${r.stderr}`);
  };
  return { kernel, logs, exec, load, hostname: 'h5box' };
}

export const hostName = () => hostname();
