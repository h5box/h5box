// Running a command to completion with captured output (H5Box.exec), and
// ending a process together with everything it started (H5Box.terminate).

import { SIG, signalName } from '../shared/abi.ts';
import { E } from '../shared/errno.ts';
import type { LimitHit } from '../kernel/limits.ts';
import type { ProcessInfo } from '../kernel/service.ts';
import type { CommandLimits, H5Box, ExitStatus, RunOptions } from './h5box.ts';
import { H5BoxError, isH5BoxError } from './link.ts';
import { OutputBuffer } from './output.ts';

export interface ExecOptions {
  cwd?: string;
  /** More environment variables, over H5Box.env. */
  env?: string[] | Record<string, string>;
  /** Bytes on stdin; without them stdin is empty, so a program that reads it gets end-of-file at once. */
  stdin?: string | Uint8Array;
  /**
   * Milliseconds the command may run. Then it is ended with everything it
   * started (H5Box.terminate: SIGTERM, then SIGKILL after `killGraceMs`).
   */
  timeoutMs?: number;
  /** Milliseconds between SIGTERM and SIGKILL when the command is ended. Default 2000. */
  killGraceMs?: number;
  /**
   * Bytes of stdout and of stderr kept (each). Beyond that, the first and the
   * last half are kept and a line says how much was dropped. Default 1 MiB.
   */
  maxOutputBytes?: number;
  /** Receive all output as it arrives (not cut by maxOutputBytes). */
  onStdout?: (data: Uint8Array) => void;
  onStderr?: (data: Uint8Array) => void;
  /** Aborting ends the command as a timeout does; the result says `aborted`. */
  signal?: AbortSignal;
  /** Runs a string command with `<shell> -c`. Default /bin/sh. */
  shell?: string;
  /** 'buffer' gives stdout and stderr as bytes. Default 'utf-8'. */
  encoding?: 'utf-8' | 'buffer';
  /**
   * Limits for the command and everything it starts: memory (allocations fail
   * past it), processes and threads (fork fails), CPU time (it is killed).
   * The result's `limitsHit` says which took effect.
   */
  limits?: CommandLimits;
  /**
   * Mount points of mounts whose changes need a grant (box.mount's writable:
   * 'granted'): this command and everything it starts may change them, until
   * the command ends; then what it left running may not, and what it wrote
   * is written back before this resolves (docs/local-dir.md).
   */
  writable?: string[];
}

export interface ExecResult<T extends string | Uint8Array = string> {
  stdout: T;
  stderr: T;
  /** Exit code, or null if a signal ended the command. */
  exitCode: number | null;
  /** The signal that ended the command ("SIGKILL"), or null. */
  signal: string | null;
  timedOut: boolean;
  aborted: boolean;
  /** Whether stdout or stderr went over maxOutputBytes. */
  truncated: boolean;
  pid: number;
  durationMs: number;
  /** The limits that took effect while it ran: its own (`limits`) and the box's. Empty if none did. */
  limitsHit: LimitHit[];
  /** What it wrote under its grants (`writable`) and could not be written back as it ended ("path: error"); only there if something could not. */
  writeBackErrors?: string[];
}

export const DEFAULT_MAX_OUTPUT = 1 << 20;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** `pid`, its descendants, and (if it leads one) its process group. */
export function processTree(list: ProcessInfo[], pid: number): number[] {
  const root = list.find((p) => p.pid === pid);
  const out = new Set<number>([pid]);
  if (root && root.pgid === pid) for (const p of list) if (p.pgid === pid) out.add(p.pid);
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of list) {
      if (!out.has(p.pid) && out.has(p.ppid)) {
        out.add(p.pid);
        grew = true;
      }
    }
  }
  return [...out];
}

/** Sends `signal` to each of `pids`, ignoring those already gone. */
export async function signalAll(box: H5Box, pids: number[], signal: number): Promise<void> {
  await Promise.all(
    pids.map((pid) =>
      box.kill(pid, signal).catch((err) => {
        if (!isH5BoxError(err, 'ESRCH')) throw err;
      }),
    ),
  );
}

/** Waits until none of `pids` is alive (zombies count as gone); false if `ms` passed first. */
export async function waitGone(box: H5Box, pids: number[], ms: number): Promise<boolean> {
  const deadline = performance.now() + ms;
  for (;;) {
    const alive = new Set((await box.processes()).filter((p) => p.state !== 'zombie').map((p) => p.pid));
    if (!pids.some((p) => alive.has(p))) return true;
    if (performance.now() >= deadline) return false;
    await sleep(20);
  }
}

/**
 * Ends `pids`: SIGTERM (and SIGCONT, for the stopped ones), then SIGKILL to
 * whatever is left after `graceMs`. Resolves once they are gone.
 */
export async function endProcesses(box: H5Box, pids: number[], graceMs = 2000): Promise<void> {
  if (pids.length === 0) return;
  await signalAll(box, pids, SIG.TERM);
  await signalAll(box, pids, SIG.CONT);
  if (await waitGone(box, pids, graceMs)) return;
  await signalAll(box, pids, SIG.KILL);
  await waitGone(box, pids, 5000);
}

/**
 * Ends `pid` and everything it started (H5Box.terminate): SIGTERM and SIGCONT,
 * SIGKILL after `graceMs` to whatever is left, again until nothing is. Each
 * signal goes to the whole tree in the kernel at once, so what a fork bomb
 * starts in between is caught by the next.
 */
export async function terminateTree(box: H5Box, pid: number, graceMs = 2000): Promise<void> {
  if ((await box.signalTree(pid, SIG.TERM)) === 0) return;
  await box.signalTree(pid, SIG.CONT);
  const deadline = performance.now() + graceMs;
  while (performance.now() < deadline) {
    await sleep(20);
    if ((await box.signalTree(pid, 0)) === 0) return;
  }
  for (let tries = 0; tries < 250 && (await box.signalTree(pid, SIG.KILL)) > 0; tries++) await sleep(20);
}

/** Finds `name` on `PATH` (a name with a slash is taken as it is). */
async function which(box: H5Box, name: string, path: string): Promise<string> {
  if (name.includes('/')) return name;
  for (const dir of path.split(':')) {
    const full = `${dir || '.'}/${name}`;
    if (await box.exists(full)) return full;
  }
  throw new H5BoxError(`${name}: command not found`, E.NOENT);
}

function envValue(env: ExecOptions['env'], name: string): string | undefined {
  if (!env) return undefined;
  if (!Array.isArray(env)) return env[name];
  for (let i = env.length - 1; i >= 0; i--) if (env[i].startsWith(`${name}=`)) return env[i].slice(name.length + 1);
  return undefined;
}

export async function exec(box: H5Box, command: string | string[], options: ExecOptions = {}): Promise<ExecResult<string | Uint8Array>> {
  const t0 = performance.now();
  const limit = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
  const out = new OutputBuffer(limit);
  const err = new OutputBuffer(limit);
  const finish = (status: ExitStatus | null, pid: number, timedOut: boolean, aborted: boolean): ExecResult<string | Uint8Array> => {
    const binary = options.encoding === 'buffer';
    return {
      stdout: binary ? out.bytes() : out.text(),
      stderr: binary ? err.bytes() : err.text(),
      exitCode: status?.code ?? null,
      signal: status?.signal ? signalName(status.signal) : null,
      timedOut,
      aborted,
      truncated: out.truncated || err.truncated,
      pid,
      durationMs: Math.round(performance.now() - t0),
      limitsHit: status?.limitsHit ?? [],
      ...(status?.writeBackErrors ? { writeBackErrors: status.writeBackErrors } : {}),
    };
  };
  if (options.signal?.aborted) return finish(null, 0, false, true);

  let path: string;
  let args: string[];
  if (typeof command === 'string') {
    path = options.shell ?? '/bin/sh';
    args = ['-c', command];
  } else {
    if (command.length === 0) throw new H5BoxError('exec: empty command', E.INVAL);
    path = await which(box, command[0], envValue(options.env, 'PATH') ?? box.env.PATH ?? '/usr/bin:/bin');
    args = command.slice(1);
  }
  const run: RunOptions = {
    cwd: options.cwd,
    env: options.env,
    stdin: options.stdin,
    onStdout: (d) => {
      out.push(d);
      options.onStdout?.(d);
    },
    onStderr: (d) => {
      err.push(d);
      options.onStderr?.(d);
    },
    limits: options.limits,
    writable: options.writable,
  };
  const proc = box.run(path, args, run);
  const pid = await proc.started;

  let timedOut = false;
  let aborted = false;
  let ending: Promise<void> | null = null;
  const end = (): void => {
    ending ??= box.terminate(pid, { graceMs: options.killGraceMs ?? 2000 });
  };
  const timer =
    options.timeoutMs !== undefined
      ? setTimeout(() => {
          timedOut = true;
          end();
        }, options.timeoutMs)
      : null;
  const onAbort = (): void => {
    aborted = true;
    end();
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const status = await proc.exited;
    await ending;
    return finish(status, pid, timedOut, aborted);
  } finally {
    if (timer) clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}
