// What the fetch network costs a real install (docs/fetch-network.md): npm in
// a box booted from the demo's image installs a project from a registry on
// this machine, over HTTPS, once through the fetch network (a browser-like
// fetch(), cors-fetch.ts; TLS ended by the kernel's tlsproxy helpers) and
// once through a Wisp gateway (the box does TLS itself), and reports the
// time, the requests, and the helper processes alive at once and in all.
// The registry serves every package of a fixture's installed tree
// (tools/nodejs/fetch-fixtures.mjs), each repacked.
//
//   node tools/nodejs/fetch-fixtures.mjs grpc
//   node tests/integration/fetchnet-bench.ts [fixture=grpc] [runs=3]
//
// Then 35 hosts at once (the terminators' count and memory), and what a new
// HTTPS connection costs (20 requests that each close theirs).

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startGateway } from '../../gateway/server.ts';
import { CertAuthority } from '../../src/kernel/net/certs.ts';
import { run, type Kernel } from '../../src/node/index.ts';
import { fixtureDir } from '../../tools/nodejs/fetch-fixtures.mjs';
import { browserFetch } from './cors-fetch.ts';
import { bootRootfs } from './helpers.ts';

const fixture = process.argv[2] ?? 'grpc';
const runs = Number(process.argv[3] ?? 3);
const dir = fixtureDir(fixture);
if (!dir) throw new Error(`no fixture ${fixture}: node tools/nodejs/fetch-fixtures.mjs ${fixture}`);

// --- the registry: every installed package, repacked -------------------------------------------
const docs = new Map<string, { name: string; 'dist-tags': Record<string, string>; versions: Record<string, unknown> }>();
const files = new Map<string, Buffer>();
const work = mkdtempSync(join(tmpdir(), 'h5box-bench-'));
function walk(modules: string): void {
  if (!existsSync(modules)) return;
  for (const entry of readdirSync(modules)) {
    if (entry.startsWith('.')) continue;
    const names = entry.startsWith('@') ? readdirSync(join(modules, entry)).map((n) => `${entry}/${n}`) : [entry];
    for (const name of names) {
      const pkgDir = join(modules, name);
      const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
      const base = `${name.split('/').pop()}-${pkg.version}.tgz`;
      const tgz = join(work, `${name.replace('/', '__')}-${pkg.version}.tgz`);
      // npm strips the first path component, whatever its name: the package's own directory.
      if (!existsSync(tgz)) execFileSync('tar', ['-czf', tgz, '--exclude=node_modules', '-C', join(pkgDir, '..'), name.split('/').pop() as string]);
      const data = readFileSync(tgz);
      const doc = docs.get(name) ?? { name, 'dist-tags': {}, versions: {} };
      doc.versions[pkg.version] = {
        ...pkg,
        dist: {
          tarball: `/${name}/-/${base}`,
          integrity: 'sha512-' + createHash('sha512').update(data).digest('base64'),
        },
      };
      doc['dist-tags'].latest ??= pkg.version;
      docs.set(name, doc);
      files.set(`/${name}/-/${base}`, data);
      walk(join(pkgDir, 'node_modules'));
    }
  }
}
walk(join(dir, 'node_modules'));
rmSync(work, { recursive: true, force: true });
const bytes = [...files.values()].reduce((n, b) => n + b.length, 0);
console.log(`${fixture}: ${docs.size} packages, ${files.size} tarballs, ${(bytes / 1024).toFixed(0)} KiB`);

let requests = 0;
const methods = new Map<string, number>();
/** Answers as the registry at `base` (the tarballs' URLs are under it). */
const answer = (base: () => string) => (req: http.IncomingMessage, res: http.ServerResponse): void => {
  requests++;
  methods.set(req.method ?? '', (methods.get(req.method ?? '') ?? 0) + 1);
  res.setHeader('Access-Control-Allow-Origin', '*');
  const path = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
  const doc = docs.get(path.slice(1));
  if (doc) {
    const versions = Object.fromEntries(
      Object.entries(doc.versions).map(([v, m]) => {
        const meta = m as { dist: { tarball: string } };
        return [v, { ...meta, dist: { ...meta.dist, tarball: base() + meta.dist.tarball } }];
      }),
    );
    return void res.end(JSON.stringify({ ...doc, versions }));
  }
  const data = files.get(path);
  if (data) return void res.end(data);
  res.writeHead(404).end('{}');
};
const plain = http.createServer(answer(() => 'https://registry.test'));
const ca = await CertAuthority.create();
const tls = await ca.issue('registry.test');
const secure: http.Server = https.createServer({ cert: tls.cert, key: tls.key }, answer(() => `https://registry.test:${port(secure)}`));
for (const s of [plain, secure]) await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
const port = (s: http.Server): number => (s.address() as AddressInfo).port;

const gateway = await startGateway({
  port: 0,
  token: randomBytes(12).toString('hex'),
  origins: [],
  allowPrivate: true,
  lookup: async () => '127.0.0.1',
});

const ENV = { HOME: '/root', PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', TERM: 'dumb' };
const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
const MiB = 1024 * 1024;

/** What a kernel runs meanwhile, sampled every 5 ms: tlsproxy helpers (count, memory now and declared) and processes (each a worker). */
function sample(kernel: Kernel) {
  const seen = new Set<number>();
  const peak = { helpers: 0, used: 0, declared: 0, processes: 0 };
  const timer = setInterval(() => {
    let helpers = 0;
    let used = 0;
    let declared = 0;
    let processes = 0;
    for (const p of kernel.procs.values()) {
      if (p.state === 'zombie' || p.pid === 1) continue;
      processes++;
      if (p.comm !== '[tlsproxy]') continue;
      helpers++;
      seen.add(p.pid);
      used += p.memory?.buffer.byteLength ?? 0;
      declared += (p.mm?.maxBytes ?? 0);
    }
    peak.helpers = Math.max(peak.helpers, helpers);
    peak.used = Math.max(peak.used, used);
    peak.declared = Math.max(peak.declared, declared);
    peak.processes = Math.max(peak.processes, processes);
  }, 5);
  return {
    stop: () => {
      clearInterval(timer);
      return `tlsproxy ${peak.helpers} at once (${seen.size} in all; ${(peak.used / MiB).toFixed(0)} MiB used, ${(peak.declared / MiB).toFixed(0)} MiB declared), ${peak.processes} processes at most`;
    },
  };
}

async function sh(kernel: Kernel, script: string, extraEnv: Record<string, string> = {}): Promise<string> {
  const r = await run(kernel, { path: '/bin/sh', argv: ['sh', '-c', script], env: { ...ENV, ...extraEnv }, timeoutMs: 900000 });
  if (r.code !== 0) throw new Error(`${script}: ${r.stdout}${r.stderr}`);
  return r.stdout;
}

let installs = 0;
async function install(kernel: Kernel, registry: string, extraEnv: Record<string, string>): Promise<{ ms: number; seen: string }> {
  const app = `/root/app${installs++}`;
  kernel.writeFile(`${app}/package.json`, JSON.stringify({ name: 'app', version: '1.0.0', dependencies: pkg.dependencies, devDependencies: pkg.devDependencies }));
  const s = sample(kernel);
  const t0 = performance.now();
  await sh(kernel, `cd ${app} && npm install --cache ${app}/.npm --registry ${registry} --no-audit --no-fund --loglevel=error 2>&1`, extraEnv);
  return { ms: performance.now() - t0, seen: s.stop() };
}

const route = (u: URL): string => `http://127.0.0.1:${port(plain)}${u.pathname}${u.search}`;
const viaFetch = await bootRootfs({ kernel: { jsExecutables: true, network: { fetch: { fetch: browserFetch('https://app.example', route) } } } });
const viaGateway = await bootRootfs({ kernel: { jsExecutables: true, network: { wisp: gateway.url } } });
viaGateway.kernel.writeFile('/root/ca.crt', ca.cert);
const timed = async (script: string): Promise<number> => {
  const t0 = performance.now();
  await sh(viaFetch.kernel, script);
  return performance.now() - t0;
};
try {
  for (let i = 0; i < runs; i++) {
    requests = 0;
    methods.clear();
    const f = await install(viaFetch.kernel, 'https://registry.test/', {});
    const fr = `${requests} requests (${[...methods].map(([m, n]) => `${m} ${n}`).join(', ')})`;
    requests = 0;
    const g = await install(viaGateway.kernel, `https://registry.test:${port(secure)}/`, { NODE_EXTRA_CA_CERTS: '/root/ca.crt' });
    console.log(`npm install, run ${i}: fetch network ${f.ms.toFixed(0)} ms, ${fr}, ${f.seen} | gateway ${g.ms.toFixed(0)} ms, ${requests} requests`);
  }
  // 35 hosts at once: a terminator for each name (at most 32 kept), a connection each.
  const s = sample(viaFetch.kernel);
  const hostsMs = await timed('for i in $(seq 1 35); do curl -sS -o /dev/null https://h$i.test/x & done; wait');
  console.log(`35 hosts at once: ${hostsMs.toFixed(0)} ms, ${s.stop()}`);
  // What a new connection costs: 20 requests that each close their connection, against keep-alive and plain HTTP.
  const urls = (scheme: string) => `'${scheme}://registry.test/x?[1-20]'`;
  const close = await timed(`curl -sS -o /dev/null -H 'Connection: close' ${urls('https')}`);
  const keep = await timed(`curl -sS -o /dev/null ${urls('https')}`);
  const plainClose = await timed(`curl -sS -o /dev/null -H 'Connection: close' ${urls('http')}`);
  console.log(
    `20 requests: HTTPS a connection each ${close.toFixed(0)} ms, HTTPS one connection ${keep.toFixed(0)} ms, HTTP a connection each ${plainClose.toFixed(0)} ms` +
      ` → a new HTTPS connection costs ${((close - keep) / 20).toFixed(1)} ms more than reusing one, ${((close - plainClose) / 20).toFixed(1)} ms more than plain HTTP`,
  );
} finally {
  viaFetch.stop();
  viaGateway.stop();
  await gateway.close();
  for (const s of [plain, secure]) s.close();
}
