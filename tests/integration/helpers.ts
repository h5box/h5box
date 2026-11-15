// Shared helpers for integration tests: boot a kernel under Node with the
// test programs installed in /bin.

import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createKernel, installFile, run, type Kernel, type RunResult } from '../../src/node/index.ts';

const here = dirname(fileURLToPath(import.meta.url));
export const PROGRAMS_DIR = join(here, '..', 'programs', 'bin');

export const DEFAULT_ENV = { HOME: '/root', PATH: '/bin:/usr/bin', TERM: 'xterm-256color' };

export interface TestKernel {
  kernel: Kernel;
  logs: string[];
  exec(argv: string[], opts?: { stdin?: string; env?: Record<string, string>; cwd?: string }): Promise<RunResult>;
  stop(): void;
}

export function boot(opts: { trace?: boolean } = {}): TestKernel {
  if (!existsSync(PROGRAMS_DIR)) {
    throw new Error('test programs are not built: run `npm run build:programs`');
  }
  const logs: string[] = [];
  const kernel = createKernel({
    trace: opts.trace ?? !!process.env.LINUXKIT_TRACE,
    log: (level, message) => {
      logs.push(`[${level}] ${message}`);
      if (process.env.LINUXKIT_TRACE || level === 'error') process.stderr.write(`[${level}] ${message}\n`);
    },
  });
  for (const file of readdirSync(PROGRAMS_DIR)) {
    if (file.endsWith('.wasm')) installFile(kernel, join(PROGRAMS_DIR, file), `/bin/${file.replace(/\.wasm$/, '')}`);
  }
  return {
    kernel,
    logs,
    exec: (argv, o = {}) =>
      run(kernel, {
        path: argv[0].includes('/') ? argv[0] : `/bin/${argv[0]}`,
        argv,
        env: { ...DEFAULT_ENV, ...(o.env ?? {}) },
        cwd: o.cwd,
        stdin: o.stdin,
        timeoutMs: 20000,
      }),
    stop: () => kernel.stop(),
  };
}
