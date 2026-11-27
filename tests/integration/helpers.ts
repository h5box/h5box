// Shared helpers for integration tests: boot a kernel under Node with the
// test programs installed in /bin, or from the demo's root filesystem image.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createKernel,
  installFile,
  mountImage,
  run,
  type Kernel,
  type NodeKernelOptions,
  type RunResult,
} from '../../src/node/index.ts';
import { AMARO_FILE } from '../../src/nodejs/lib.ts';
import { NATIVE_NOTE } from '../../tools/nodejs/build.mjs';
import { cachedRootfsImage } from './image-cache.ts';

const here = dirname(fileURLToPath(import.meta.url));
export const PROGRAMS_DIR = join(here, '..', 'programs', 'bin');
export const USERLAND_DIR = join(here, '..', '..', 'userland');
/** Third-party programs (demo/apps/*.wasm): built with tools/toolchain or fetched, never committed. */
export const APPS_DIR = join(here, '..', '..', 'demo', 'apps');

/** Whether an optional third-party program is there. Tests that need one skip themselves without it. */
export function hasApp(name: string): boolean {
  return existsSync(join(APPS_DIR, `${name}.wasm`));
}

export const DEFAULT_ENV = { HOME: '/root', PATH: '/bin:/usr/bin', TERM: 'xterm-256color' };

// --- nodejs (begin) ---
/** The experimental Node.js runtime (tools/nodejs/build.mjs): a JavaScript executable, never committed. */
export const NODE_RUNTIME = join(APPS_DIR, 'node.jsexe');

export function hasNode(): boolean {
  return existsSync(NODE_RUNTIME);
}

/** Whether the runtime was built with its native library (TLS, Brotli): its header says so. */
export function nodeHasNative(): boolean {
  return hasNode() && readFileSync(NODE_RUNTIME, 'latin1').slice(0, 1 << 16).includes(NATIVE_NOTE);
}
// --- nodejs (end) ---

/** An interactive terminal session with a program. */
export interface Session {
  /** Everything written to the terminal so far. */
  readonly output: string;
  /** Types `text` at the terminal. */
  send(text: string): void;
  /** Resizes the terminal window (the foreground process group gets SIGWINCH). */
  resize(cols: number, rows: number): void;
  /** Waits until the output (after `from`) matches; returns the matching position's end. */
  waitFor(pattern: RegExp, timeoutMs?: number): Promise<number>;
  /** Resolves with the wait status when the program exits. */
  exit: Promise<number>;
}

export interface TestKernel {
  kernel: Kernel;
  logs: string[];
  /** Starts a program on a fresh terminal. */
  session(argv: string[], opts?: { env?: Record<string, string>; cwd?: string }): Promise<Session>;
  /** Runs a program to the end; it is killed after `timeoutMs` (20 s unless given). */
  exec(argv: string[], opts?: { stdin?: string; env?: Record<string, string>; cwd?: string; timeoutMs?: number }): Promise<RunResult>;
  stop(): void;
}

export interface BootOptions {
  trace?: boolean;
  /** Further options for the kernel under test (for example its network backend). */
  kernel?: Partial<NodeKernelOptions>;
}

function newKernel(opts: BootOptions): { kernel: Kernel; logs: string[] } {
  const logs: string[] = [];
  const kernel = createKernel({
    trace: opts.trace ?? !!process.env.H5BOX_TRACE,
    log: (level, message) => {
      logs.push(`[${level}] ${message}`);
      if (process.env.H5BOX_TRACE || level === 'error') process.stderr.write(`[${level}] ${message}\n`);
    },
    ...opts.kernel,
  });
  return { kernel, logs };
}

/** A kernel with the test programs and the toolbox in /bin, and the programs of demo/apps in /usr/bin. */
export function boot(opts: BootOptions = {}): TestKernel {
  if (!existsSync(PROGRAMS_DIR)) {
    throw new Error('test programs are not built: run `npm run build:programs`');
  }
  const { kernel, logs } = newKernel(opts);
  for (const file of readdirSync(PROGRAMS_DIR)) {
    if (file.endsWith('.wasm')) installFile(kernel, join(PROGRAMS_DIR, file), `/bin/${file.replace(/\.wasm$/, '')}`);
  }
  // The default userland: one multi-call binary, one symlink per applet.
  installFile(kernel, join(USERLAND_DIR, 'bin', 'toolbox.wasm'), '/bin/toolbox');
  const applets = JSON.parse(readFileSync(join(USERLAND_DIR, 'applets.json'), 'utf8')) as string[];
  for (const name of applets) kernel.symlink('toolbox', `/bin/${name}`);
  // Optional third-party programs go to /usr/bin, as in the demo's root filesystem.
  if (existsSync(APPS_DIR)) {
    for (const file of readdirSync(APPS_DIR)) {
      if (file.endsWith('.wasm')) installFile(kernel, join(APPS_DIR, file), `/usr/bin/${file.replace(/\.wasm$/, '')}`);
    }
  }
  // --- nodejs (begin) ---
  if (hasNode()) {
    installFile(kernel, NODE_RUNTIME, '/usr/bin/node');
    // As tools/mkrootfs.mjs does: TypeScript's type stripping, which only .ts files want.
    const amaro = join(APPS_DIR, AMARO_FILE);
    if (existsSync(amaro)) {
      kernel.mkdirp('/usr/lib/h5box');
      installFile(kernel, amaro, `/usr/lib/h5box/${AMARO_FILE}`, 0o644);
    }
  }
  // --- nodejs (end) ---
  return testKernel(kernel, logs);
}

const images = new Map<string, Promise<Uint8Array>>();

/**
 * The demo's root filesystem image (tools/mkrootfs.mjs), with or without demo/apps, and with the Python
 * packages `wheels` names installed (demo/apps/wheels), matplotlib's font cache among them as mkrootfs makes
 * it; uncompressed (level 0) and shared across test processes by input digest.
 */
export function rootfsImage(apps = true, wheels: string[] = []): Promise<Uint8Array> {
  const key = `${apps} ${wheels.join(',')}`;
  let image = images.get(key);
  if (!image) {
    image = cachedRootfsImage({ label: apps ? 'rootfs' : 'rootfs-noapps', appsDir: apps ? APPS_DIR : undefined, wheels, fontCache: true });
    images.set(key, image);
  }
  return image;
}

/**
 * A kernel booted from the demo's root filesystem image, as the demo and
 * `h5box --rootfs` boot: BusyBox is the userland when demo/apps has it, the
 * toolbox otherwise (and always with `apps: false`).
 */
export async function bootRootfs(opts: BootOptions & { apps?: boolean; wheels?: string[] } = {}): Promise<TestKernel> {
  return bootImage(await rootfsImage(opts.apps ?? true, opts.wheels), opts);
}

/** A kernel booted from a root filesystem image (*.h5img). */
export async function bootImage(image: Uint8Array, opts: BootOptions = {}): Promise<TestKernel> {
  const { kernel, logs } = newKernel(opts);
  await mountImage(kernel, image);
  return testKernel(kernel, logs);
}

function testKernel(kernel: Kernel, logs: string[]): TestKernel {
  const session: TestKernel['session'] = async (argv, o = {}) => {
    const tty = kernel.createTty();
    let output = '';
    const waiters: (() => void)[] = [];
    const decoder = new TextDecoder();
    tty.onOutput = (data) => {
      output += decoder.decode(data, { stream: true });
      for (const w of waiters.splice(0)) w();
    };
    const proc = await kernel.spawn({
      path: argv[0].includes('/') ? argv[0] : `/bin/${argv[0]}`,
      argv,
      env: { ...DEFAULT_ENV, ...(o.env ?? {}) },
      cwd: o.cwd,
      tty,
    });
    let searchFrom = 0;
    return {
      get output() {
        return output;
      },
      send: (text) => tty.input(new TextEncoder().encode(text)),
      resize: (cols, rows) => tty.resize(cols, rows),
      waitFor: async (pattern, timeoutMs = 10000) => {
        const deadline = performance.now() + timeoutMs;
        for (;;) {
          const m = pattern.exec(output.slice(searchFrom));
          if (m) {
            searchFrom += m.index + m[0].length;
            return searchFrom;
          }
          const left = deadline - performance.now();
          if (left <= 0) throw new Error(`timed out waiting for ${pattern}; terminal output so far:\n${output}`);
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, left);
            waiters.push(() => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
      },
      exit: kernel.waitExit(proc),
    };
  };

  return {
    kernel,
    logs,
    session,
    exec: (argv, o = {}) =>
      run(kernel, {
        path: argv[0].includes('/') ? argv[0] : `/bin/${argv[0]}`,
        argv,
        env: { ...DEFAULT_ENV, ...(o.env ?? {}) },
        cwd: o.cwd,
        stdin: o.stdin,
        timeoutMs: o.timeoutMs ?? 20000,
      }),
    stop: () => kernel.stop(),
  };
}
