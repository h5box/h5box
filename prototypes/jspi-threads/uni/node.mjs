// The same-thread prototype under Node.js (24 or later: WebAssembly.Suspending).
//
//   createUniKernel(opts)   a kernel whose processes run in this thread (uni.mjs)
//   bootUni() / bootWorkers()   that kernel, or the usual one, with the test programs and the toolbox in /bin

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Kernel } from '../../../src/kernel/kernel.ts';
import { createKernel, installFile, run } from '../../../src/node/index.ts';
import { createNodePlatform } from '../../../src/node/platform.ts';
import { attachUni } from './uni.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const PROGRAMS_DIR = join(root, 'tests', 'programs', 'bin');
export const APPS_DIR = join(root, 'demo', 'apps');
const USERLAND_DIR = join(root, 'userland');

export const DEFAULT_ENV = { HOME: '/root', PATH: '/bin:/usr/bin', TERM: 'xterm-256color' };

/** A kernel whose processes and threads all run in this thread. */
export function createUniKernel(opts = {}) {
  const logs = opts.logs ?? [];
  const platform = createNodePlatform({
    log: (level, message) => {
      logs.push(`[${level}] ${message}`);
      if (opts.trace || level === 'error' || (level === 'warn' && opts.warnings !== false)) process.stderr.write(`[${level}] ${message}\n`);
    },
  });
  const kernel = new Kernel({ ...opts, platform });
  attachUni(kernel);
  kernel.start();
  return kernel;
}

/** The test programs, the toolbox and its applets, and demo/apps if there: what tests/integration/helpers.ts installs. */
export function install(kernel, transform = (bytes) => bytes) {
  const put = (file, path) => kernel.writeFile(path, transform(new Uint8Array(readFileSync(file)), path), 0o755);
  for (const file of readdirSync(PROGRAMS_DIR)) {
    if (file.endsWith('.wasm')) put(join(PROGRAMS_DIR, file), `/bin/${file.replace(/\.wasm$/, '')}`);
  }
  put(join(USERLAND_DIR, 'bin', 'toolbox.wasm'), '/bin/toolbox');
  for (const name of JSON.parse(readFileSync(join(USERLAND_DIR, 'applets.json'), 'utf8'))) kernel.symlink('toolbox', `/bin/${name}`);
  if (existsSync(APPS_DIR)) {
    for (const file of readdirSync(APPS_DIR)) {
      if (file.endsWith('.wasm')) installFile(kernel, join(APPS_DIR, file), `/usr/bin/${file.replace(/\.wasm$/, '')}`);
    }
  }
}

function box(kernel) {
  return {
    kernel,
    exec: (argv, o = {}) =>
      run(kernel, {
        path: argv[0].includes('/') ? argv[0] : `/bin/${argv[0]}`,
        argv,
        env: { ...DEFAULT_ENV, ...(o.env ?? {}) },
        cwd: o.cwd,
        stdin: o.stdin,
        timeoutMs: o.timeoutMs ?? 20000,
      }),
    stop: () => {
      kernel.stop();
      kernel.uni?.detach();
    },
  };
}

export function bootUni(opts = {}) {
  const kernel = createUniKernel(opts);
  install(kernel, opts.transform);
  return box(kernel);
}

export function bootWorkers(opts = {}) {
  const kernel = createKernel(opts);
  install(kernel);
  return box(kernel);
}
