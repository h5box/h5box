// node.jsexe, node-amaro.js and npm.tar.gz for a regression run (docs/testing.md): tools/nodejs/build.mjs makes
// them from the tree, anew whenever what they are made of changes. npm run regress builds them into the tree's
// demo/apps and regress:docker into its cache, by the same key and the same command. It imports only Node's own
// modules: regress:docker runs before any npm ci.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * What node.jsexe is made of in the tree: tools/nodejs/build.mjs and the edits it imports (src/nodejs), the bundle
 * of src/nodejs/main.ts with what it reaches in src/shared and src/runtime, the npm packages bundled with it, and
 * the tsconfig esbuild reads (tests/unit/regress-docker.test.ts checks the bundle's inputs against these).
 */
export const NODE_INPUTS = ['package-lock.json', 'src/nodejs', 'src/runtime/mem.ts', 'src/runtime/wali', 'src/shared', 'tools/nodejs/build.mjs', 'tsconfig.json'];
/** A changed path is one of NODE_INPUTS, or under one. */
export const isNodeInput = (p: string): boolean => NODE_INPUTS.some((i) => p === i || p.startsWith(`${i}/`));
/** The program package's files the build makes: never taken from a package. */
export const NODE_OUTPUTS = ['node.jsexe', 'node-amaro.js', 'npm.tar.gz'];
/** The runtime's native library in the program package, which the build embeds (tools/nodejs/build.mjs NATIVE_LIB). */
const NATIVE = 'node-native.wasmlib';
/** The build, in the tree, with demo/apps where it writes: the compiled builtins are kept per Node.js release, not per build script, so they are compiled anew with it. */
export const NODE_BUILD = ['sh', '-c', 'rm -f node_modules/.cache/h5box-nodejs/node-v*/.builtins*.json && node tools/nodejs/build.mjs'];

/** A short digest of named parts: a cache key. */
export function digest(parts: [string, string | Buffer][]): string {
  const h = createHash('sha256');
  for (const [name, data] of parts) h.update(`${name}\0${Buffer.byteLength(data)}\0`).update(data);
  return h.digest('hex').slice(0, 16);
}

/** The files under `paths` of `tree` (relative, sorted), with their contents: for digest(). */
export function filesUnder(tree: string, paths: string[]): [string, Buffer][] {
  const out: [string, Buffer][] = [];
  const walk = (rel: string) => {
    const st = fs.lstatSync(path.join(tree, rel), { throwIfNoEntry: false });
    if (!st) return;
    if (st.isDirectory()) for (const e of fs.readdirSync(path.join(tree, rel)).sort()) walk(path.posix.join(rel, e));
    else if (st.isFile()) out.push([rel, fs.readFileSync(path.join(tree, rel))]);
  };
  for (const p of paths) walk(p);
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

/** The key of a build: its inputs in `tree`, the native library of the program package `apps`, and the Node.js that builds (its constants go in). */
export function nodeKey(tree: string, apps: string, node: string): string {
  const native = path.join(apps, NATIVE);
  return digest([...filesUnder(tree, NODE_INPUTS), ['native', fs.existsSync(native) ? fs.readFileSync(native) : ''], ['node', node]]);
}
