#!/usr/bin/env node
// h5box: a Linux command (WebAssembly programs) in a box under Node.js, with this terminal, or with this process's
// stdin, stdout and stderr when they are not one. h5box --help says how.
//
//   h5box                                   an interactive shell (the built-in toolbox's)
//   h5box ls -l /bin                        one command
//   echo 'echo hi' | h5box sh               a script on stdin: stdout is the command's alone
//   h5box --mount ./dir:/work sh            a host directory, read and written in place (:ro, read-only)
//   h5box --rootfs demo/rootfs.h5img        boot from an image (npm run build makes this one): a login shell
//
// What runs is src/cli/main.ts in a checkout (Node 22.18+ runs TypeScript), node/cli.js in the npm package
// (scripts/build-npm.mjs). This file is plain JavaScript an older Node.js reads too, to say what it lacks.

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const [major] = process.versions.node.split('.').map(Number);
if (major < 22) {
  console.error(`h5box: needs Node.js 22 or later; this is ${process.version}`);
  process.exit(2);
}
const source = new URL('../src/cli/main.ts', import.meta.url);
const built = new URL('../node/cli.js', import.meta.url);
const cli = existsSync(fileURLToPath(source)) && process.features.typescript ? source : built;
if (!existsSync(fileURLToPath(cli))) {
  console.error(`h5box: a checkout runs its TypeScript sources, which needs Node.js 22.18 or later (this is ${process.version}), or node/cli.js: npm run build:npm`);
  process.exit(2);
}
import(cli.href).then((m) => m.run(process.argv.slice(2)));
