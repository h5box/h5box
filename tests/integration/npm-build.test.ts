// What the npm package has besides dist/ (scripts/build-npm.mjs): node/ is JavaScript without source maps, types/ the
// declarations of the entries, THIRD-PARTY-LICENSES.txt the licences of what dist/ and node/ bundle; dist/ is as the
// build left it. Those files, copied out of the tree (where no source is), boot a box under Node and run bin/h5box.mjs
// (tests/integration/cli.test.ts tries the command line itself, from the sources). Built in a copy of the
// tree, as tests/integration/pack-dist.test.ts does: a build rewrites dist/, which browser tests beside it may be serving.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { copyTree } from '../../scripts/tree.ts';

describe('the npm package (scripts/build-npm.mjs)', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'h5box-npm-'));
  after(() => rmSync(tmp, { recursive: true, force: true }));
  const repo = join(tmp, 'tree');
  copyTree(join(import.meta.dirname, '../..'), repo);
  const node = (args: string[], options: { cwd?: string; input?: string } = {}) =>
    spawnSync(process.execPath, args, { cwd: repo, encoding: 'utf8', timeout: 120_000, ...options });
  const under = (dir: string): string[] => readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort();

  // The package's files, out of the tree: nothing there to fall back on.
  const pkg = join(tmp, 'package');
  const stage = () => {
    for (const p of ['bin/h5box.mjs', 'dist', 'node', 'types', 'userland/bin/toolbox.wasm', 'userland/applets.json', 'package.json', 'THIRD-PARTY-LICENSES.txt']) {
      cpSync(join(repo, p), join(pkg, p), { recursive: true });
    }
  };

  it('builds node/, types/ and the licences, and leaves dist/ as the build wrote it', () => {
    const build = node(['scripts/build.mjs']);
    assert.equal(build.status, 0, build.stderr);
    const dist = under(join(repo, 'dist'));
    const r = node(['scripts/build-npm.mjs']);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(under(join(repo, 'dist')), dist, 'dist/ unchanged');
    assert.ok(!dist.some((f) => f.endsWith('.d.ts')));

    const built = under(join(repo, 'node'));
    for (const f of ['index.js', 'worker.js', 'cli.js', 'agent.mcp.js']) assert.ok(built.includes(f), f);
    assert.deepEqual(built.filter((f) => !f.endsWith('.js')), [], 'node/ has JavaScript alone (no source maps)');
    // Started on Node 22.0 too: nothing of what came later, the sources' way of starting process workers (build-npm.mjs
    // fails on a source file that is still named there).
    for (const f of built) assert.ok(!/stripTypeScriptTypes|registerHooks/.test(readFileSync(join(repo, 'node', f), 'utf8')), f);
    const types = under(join(repo, 'types'));
    for (const f of ['index.d.ts', 'node/index.d.ts', 'agent/index.d.ts', 'agent/mcp.d.ts']) assert.ok(types.includes(f), f);

    const licences = readFileSync(join(repo, 'THIRD-PARTY-LICENSES.txt'), 'utf8');
    for (const [name, files] of [['just-bash', 'dist/lite.worker.js'], ['ignore', 'dist/agent.js, node/agent.mcp.js']]) {
      assert.match(licences, new RegExp(`\\n${name} \\S+ \\([^)]+\\), in ${files}\\n`), name);
    }
    mkdirSync(pkg);
    stage();
  });

  it('boots a box under Node from those files, and its workers are gone after shutdown()', () => {
    const script = `
      const { bootH5Box, installFile, run } = await import(${JSON.stringify(pathToFileURL(join(pkg, 'node/index.js')).href)});
      const { box, kernel } = bootH5Box();
      installFile(kernel, ${JSON.stringify(join(pkg, 'userland/bin/toolbox.wasm'))}, '/bin/toolbox');
      const r = await run(kernel, { path: '/bin/toolbox', argv: ['echo', 'from-the-package'] });
      await box.shutdown();
      await kernel.platform.workersExited();
      console.log(JSON.stringify(r));`;
    assert.ok(existsSync(join(pkg, 'node/index.js')), 'the package was staged');
    const r = node(['--input-type=module', '-e', script], { cwd: tmp });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { status: 0, code: 0, signal: null, stdout: 'from-the-package\n', stderr: '' });
  });

  it("runs h5box's command line from node/cli.js", () => {
    const h5box = join(pkg, 'bin/h5box.mjs');
    const r = node([h5box, 'sh'], { cwd: tmp, input: 'echo hi; uname -s\n' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'hi\nLinux\n');
    assert.equal(node([h5box, '--version'], { cwd: tmp }).stdout, `h5box ${JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')).version}\n`);
    assert.equal(node([h5box, 'sh', '-c', 'exit 7'], { cwd: tmp }).status, 7);
  });

  it('its declarations type-check where they are used (moduleResolution bundler and nodenext)', () => {
    // In the tree's copy, where node_modules has @types/node and the MCP server's SDK; h5box itself from the package.
    const app = join(repo, 'npm-app');
    cpSync(pkg, join(app, 'node_modules/h5box'), { recursive: true });
    // The entries as the package is to give them (package.json's exports go with the release, not this test).
    const meta = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'));
    const exports = {
      '.': { types: './types/index.d.ts', default: './dist/h5box.js' },
      './node': { types: './types/node/index.d.ts', default: './node/index.js' },
      './agent': { types: './types/agent/index.d.ts', default: './dist/agent.js' },
      './agent/mcp': { types: './types/agent/mcp.d.ts', default: './node/agent.mcp.js' },
    };
    writeFileSync(join(app, 'node_modules/h5box/package.json'), JSON.stringify({ ...meta, exports }));
    writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'app', type: 'module', private: true }));
    const source = [
      "import { boot } from 'h5box';",
      "import { bootH5Box, type H5Box } from 'h5box/node';",
      "import { AgentToolkit } from 'h5box/agent';",
      "import { createMcpServer } from 'h5box/agent/mcp';",
      'export const used: unknown[] = [boot, bootH5Box, AgentToolkit, createMcpServer];',
      'export type Box = H5Box;',
    ];
    writeFileSync(join(app, 'main.ts'), `${source.join('\n')}\n`);
    for (const [moduleResolution, module] of [['bundler', 'esnext'], ['nodenext', 'nodenext']]) {
      const config = { compilerOptions: { module, moduleResolution, target: 'es2022', strict: true, noEmit: true, types: ['node'], lib: ['es2024', 'dom'] }, files: ['main.ts'] };
      writeFileSync(join(app, 'tsconfig.json'), JSON.stringify(config));
      const tsc = node([join(repo, 'node_modules/typescript/bin/tsc'), '-p', join(app, 'tsconfig.json')], { cwd: app });
      assert.equal(tsc.status, 0, `${moduleResolution}: ${tsc.stdout}${tsc.stderr}`);
    }
  });
});
