// Node.js projects in a box booted from the demo's image, as the front-end and
// native-addon tests run them: the project in APP, a registry in the box that
// serves the packages the image's stand-ins install (fixtures of
// tools/nodejs/fetch-fixtures.mjs, through packedFixture), shell commands,
// servers and requests in the project.

import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { bootH5Box, installTree, mountImage, type H5Box, type Kernel } from '../../src/node/index.ts';
import { REGISTRY, packedFixture } from '../../tools/nodejs/fetch-fixtures.mjs';
import { rootfsImage } from './helpers.ts';

export const APP = '/root/app';
export const REGISTRY_PORT = 4873;
export const ENV = { HOME: '/root', PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', TERM: 'dumb', npm_config_registry: `http://localhost:${REGISTRY_PORT}/` };
const decoder = new TextDecoder();

/** The files under `dir` on this machine, by path relative to it, base64. */
export function hostTree(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (e.isFile()) out.set(relative(dir, join(e.parentPath, e.name)), readFileSync(join(e.parentPath, e.name)).toString('base64'));
  }
  return out;
}

/** A copy of `fixture` on this machine with the packages `links` names replaced by links to other directories. */
export function nativeCopy(fixture: string, links: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'h5box-fe-'));
  cpSync(fixture, dir, { recursive: true, verbatimSymlinks: true });
  for (const [name, target] of Object.entries(links)) {
    rmSync(join(dir, 'node_modules', name), { recursive: true });
    symlinkSync(target, join(dir, 'node_modules', name));
  }
  return dir;
}

/**
 * A box booted from the demo's image with `fixture` (a directory on this machine) in APP, and a registry in the
 * box that serves the packages of fixtures `packages`, which the stand-ins install (none without them).
 */
export async function bootApp(fixture: string, ...packages: string[]): Promise<{ box: H5Box; kernel: Kernel }> {
  const { box, kernel } = bootH5Box({ jsExecutables: true });
  await mountImage(kernel, await rootfsImage());
  installTree(kernel, fixture, APP);
  if (packages.length === 0) return { box, kernel };
  kernel.mkdirp('/srv/registry');
  for (const p of packages.flatMap((name) => packedFixture(name)!)) {
    const base = `/srv/registry/${basename(p.tgz, '.tgz')}`;
    kernel.writeFile(`${base}.tgz`, new Uint8Array(readFileSync(p.tgz)), 0o644);
    kernel.writeFile(`${base}.json`, new Uint8Array(readFileSync(p.json)), 0o644);
  }
  kernel.writeFile('/srv/registry.cjs', REGISTRY, 0o644);
  await kernel.spawn({ path: '/usr/bin/node', argv: ['node', '/srv/registry.cjs', '/srv/registry', String(REGISTRY_PORT)], env: ENV, cwd: '/srv' });
  for (let i = 0; i < 400 && !(await box.exists('/srv/registry/ready')); i++) await new Promise((r) => setTimeout(r, 25));
  return { box, kernel };
}

/** Commands, servers and requests in the app of the box that `current` gives. */
export function appTools(current: () => { box: H5Box; kernel: Kernel }) {
  /** Runs a shell script in the app; resolves with its exit code and output. */
  const sh = async (script: string, env: Record<string, string> = {}) => {
    const { kernel } = current();
    let out = '';
    const proc = await kernel.spawn({
      path: '/bin/sh',
      argv: ['sh', '-c', script],
      env: { ...ENV, ...env },
      cwd: APP,
      stdout: (d) => (out += decoder.decode(d)),
      stderr: (d) => (out += decoder.decode(d)),
    });
    const status = await kernel.waitExit(proc);
    return { code: status >> 8, out };
  };
  /** Starts a server in the app; resolves once its output matches `ready`. */
  const serve = async (script: string, ready: RegExp) => {
    const { kernel } = current();
    let out = '';
    let exited: number | null = null;
    const proc = await kernel.spawn({
      path: '/bin/sh',
      argv: ['sh', '-c', `exec ${script}`],
      env: ENV,
      cwd: APP,
      stdout: (d) => (out += decoder.decode(d)),
      stderr: (d) => (out += decoder.decode(d)),
    });
    const exit = kernel.waitExit(proc).then((s) => (exited = s));
    const t0 = performance.now();
    while (!ready.test(out) && exited === null && performance.now() - t0 < 90000) await new Promise((r) => setTimeout(r, 25));
    assert.match(out, ready, out);
    return {
      ms: performance.now() - t0,
      output: () => out,
      stop: async () => {
        if (exited === null) kernel.sendSignal(proc, 15);
        await exit;
      },
    };
  };
  const get = async (port: number, path: string) => {
    const r = await current().box.fetch(port, { path });
    return { status: r.status, text: decoder.decode(r.body) };
  };
  /** The files under `dir` in the box, by path relative to it, base64. */
  const boxTree = async (dir: string): Promise<Map<string, string>> => {
    const { box, kernel } = current();
    const out = new Map<string, string>();
    const walk = async (d: string) => {
      for (const entry of await box.readDirectory(d)) {
        const p = `${d}/${entry.name}`;
        if (entry.type === 'directory') await walk(p);
        else out.set(relative(dir, p), Buffer.from(await kernel.readFile(p)).toString('base64'));
      }
    };
    await walk(dir);
    return out;
  };
  return { sh, serve, get, boxTree };
}
