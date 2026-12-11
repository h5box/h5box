#!/usr/bin/env node
// Builds what the npm package has besides dist/ (which `npm run build` writes first; `npm run build:npm` does both):
//
//   node/                     the Node host as JavaScript, for Node 22 and later (node_modules is no place for .ts):
//                             index.js (h5box/node), worker.js (a process worker, which index.js starts), cli.js
//                             (what bin/h5box.mjs runs), agent.mcp.js (h5box/agent/mcp), and chunk-*.js: what they
//                             share, and what they load when it is first used (the display, AArch64 programs, ...).
//                             No source maps: the npm package has none (the release's maps package has dist/'s).
//   types/                    the declarations of the package's entries (tsconfig.types.json)
//   THIRD-PARTY-LICENSES.txt  the licences of the npm packages bundled in dist/ and node/ (scripts/licenses.mjs)
//
// Usage: node scripts/build-npm.mjs

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { mapSources, metafileSources, packagesIn, thirdPartyLicenses } from './licenses.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** node/'s esbuild options: ESM split into chunks, so that the entries share the kernel and load the rest on demand. */
export const nodeBuild = {
  absWorkingDir: root,
  entryPoints: {
    index: 'src/node/index.ts',
    worker: 'src/runtime/worker.node.ts',
    cli: 'src/cli/main.ts',
    'agent.mcp': 'src/agent/mcp.ts',
  },
  outdir: 'node',
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  minify: true,
  // The MCP server's SDK is the embedder's to install (with h5box/agent/mcp only).
  external: ['@modelcontextprotocol/server'],
  // src/node/platform.ts: start node/worker.js, read dist/arm64.core.wasm.
  define: { H5BOX_BUNDLED_NODE: 'true' },
  metafile: true,
  logLevel: 'warning',
};

function build() {
  const dist = path.join(root, 'dist');
  if (!fs.existsSync(path.join(dist, 'h5box.js'))) throw new Error('dist/ has no build in it: run npm run build (npm run build:npm does)');
  const distFiles = fs.readdirSync(dist).sort();
  if (!distFiles.some((f) => f.endsWith('.map'))) throw new Error('dist/ has no source maps: the licence scan reads them');
  for (const dir of ['node', 'types']) fs.rmSync(path.join(root, dir), { recursive: true, force: true });

  const { metafile } = esbuild.buildSync(nodeBuild);
  // What would load sources at run time (an import or a URL of a source file that the bundler did not follow) fails here.
  for (const f of fs.readdirSync(path.join(root, 'node'))) {
    const code = fs.readFileSync(path.join(root, 'node', f), 'utf8');
    const left = /(?:\bimport\(|\bURL\()\s*(['"`])[^'"`\n]*\.ts\1/.exec(code);
    if (left) throw new Error(`node/${f} still names a source file: ${left[0]}`);
  }

  const tsc = spawnSync(process.execPath, [path.join(root, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.types.json'], { cwd: root, stdio: 'inherit' });
  if (tsc.status !== 0) throw new Error(`the declarations did not build (tsc status ${tsc.status})`);

  const sources = [...mapSources(dist, distFiles, 'dist/'), ...metafileSources(metafile)];
  const licences = thirdPartyLicenses(packagesIn(sources), 'The files of this package bundle the following npm packages (NOTICE says how each is used).');
  fs.writeFileSync(path.join(root, 'THIRD-PARTY-LICENSES.txt'), licences);
  return metafile;
}

if (import.meta.main) {
  try {
    const metafile = build();
    const outputs = Object.values(metafile.outputs);
    const types = fs.readdirSync(path.join(root, 'types'), { recursive: true }).filter((f) => String(f).endsWith('.d.ts')).length;
    console.log(`node/: ${outputs.length} files, ${outputs.reduce((sum, o) => sum + o.bytes, 0)} bytes`);
    console.log(`types/: ${types} declaration files`);
    console.log('THIRD-PARTY-LICENSES.txt: the licences of the npm packages dist/ and node/ bundle');
  } catch (err) {
    console.error(`build-npm: ${err.message}`);
    process.exit(1);
  }
}
