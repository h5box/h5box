// A shell that lives across commands, as an agent's bash tool expects: the
// working directory, variables, functions and background jobs of one command
// are there for the next.
//
// The shell is an interactive bash (or BusyBox ash) reading commands from a
// pipe. Each command goes into a file the shell sources with stdin from
// /dev/null (a program that reads stdin gets end-of-file instead of the
// commands that follow); then the shell prints a mark with the command's
// status on stdout and on stderr. Output goes by the marks, never by time:
// the first mark to arrive ends the command (the box delivers writes in the
// order they are made, so all of the command's output came before it); what
// arrives between commands goes to the next one, except while the session
// stops a command (below), when it is that command's until the next mark.
//
// What a command started is its group in the box (box.startCommand): every
// process the shell starts while the command runs, and what those start, stay
// in it whatever becomes of them (background jobs, setsid, a double fork that
// leaves them to init, nohup); other commands, other sessions and box.exec()
// have groups of their own. A command run with `writable` may change those
// mounts (whose changes need a grant): it and the shell itself while it runs,
// until its run() resolves, by which time what it wrote is written back. A
// command that runs too long is interrupted as ^C
// would at a terminal: SIGINT to the shell's process group (an interactive
// shell drops the rest of the command and goes on; background jobs ignore it,
// as asynchronous commands do without job control, and keep running), then,
// only if the shell does not come back, SIGTERM and SIGKILL to the command's
// group. An abort (the caller's signal) does the same but always ends the whole
// group, background jobs included, and keeps the shell: its directory,
// variables, functions and the jobs of earlier commands. A shell that still
// does not answer, or that exits, is replaced by a new one in the same
// directory with the same exported variables, and the result says so.

import { DEFAULT_MAX_OUTPUT, endProcesses, terminateTree } from '../api/exec.ts';
import type { CommandLimits, H5Box, Process } from '../api/h5box.ts';
import type { LimitHit } from '../kernel/limits.ts';
import { H5BoxError } from '../api/link.ts';
import { OutputBuffer } from '../api/output.ts';
import { MarkerScanner, type Piece } from './marker.ts';
import { shq } from './text.ts';

const SIGINT = 2;
const SIGKILL = 9;

export interface ShellOptions {
  /** The shell and its arguments. Default: bash (`--norc --noprofile --noediting -i`), else BusyBox ash (`sh -i`). */
  shell?: string[];
  cwd?: string;
  /** More environment variables, over H5Box.env and TERM=dumb, PAGER=cat, GIT_PAGER=cat. */
  env?: Record<string, string>;
  /** Milliseconds a command may run unless run() says otherwise. Default 120000. */
  timeoutMs?: number;
  /** Milliseconds to wait at each step of interrupting a command. Default 1000. */
  killGraceMs?: number;
  /** Bytes of output kept per command and stream (start and end). Default 1 MiB. */
  maxOutputBytes?: number;
  /** Directory for the session's files (each session uses a directory below it). Default /tmp/.h5box-agent. */
  stateDir?: string;
  /**
   * Limits for each command: the processes it starts and what they start
   * (box.startCommand). What runs in the shell itself (builtins) is held by
   * the timeout instead.
   */
  limits?: CommandLimits;
}

export interface ShellRunOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** Output as it arrives. */
  onOutput?: (data: Uint8Array, stream: 'stdout' | 'stderr') => void;
  /** Aborting interrupts the command and ends everything it started, background jobs included; the shell stays. */
  signal?: AbortSignal;
  /** Limits for this command, instead of the session's. */
  limits?: CommandLimits;
  /**
   * Mount points of mounts whose changes need a grant (box.mount's writable:
   * 'granted'): this command, what it starts and the shell's own builtins and
   * redirections may change them until run() resolves; what it leaves running
   * may not after that (docs/local-dir.md). The embedder decides, never a model.
   */
  writable?: string[];
}

export interface ShellResult {
  /** stdout and stderr as they arrived, as `2>&1` would give them. */
  output: string;
  stdout: string;
  stderr: string;
  /** The command's status ($?), or null if it is unknown (the shell went away). */
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  truncated: boolean;
  /** When the shell had to be replaced during the command: why, and what the new one kept. */
  restarted: string | null;
  durationMs: number;
  /** Limits that took effect while the command ran: its own, and the box's. */
  limitsHit: LimitHit[];
  /** What it wrote under its grants (`writable`) and could not be written back ("path: error"); only there if something could not. */
  writeBackErrors?: string[];
  /** The command's id in the box (box.startCommand(); `cmd` in the audit record). */
  cmd?: number;
  /**
   * Processes the command had started that stopping it (a timeout or an abort)
   * ended. An abort ends them all; a timeout leaves the background ones
   * running. Empty when it was not stopped; missing from a remote page of an
   * older version.
   */
  ended?: EndedProcess[];
}

export interface EndedProcess {
  pid: number;
  comm: string;
}

const SHELL_ENV: Record<string, string> = { TERM: 'dumb', PAGER: 'cat', GIT_PAGER: 'cat' };
/** Prompts would land on stderr; ENV would make ash read a startup file. */
const PROTOCOL_ENV: Record<string, string> = { PS1: '', PS2: '', ENV: '' };

class Command {
  readonly out: OutputBuffer;
  readonly err: OutputBuffer;
  readonly all: OutputBuffer;
  rc: number | null = null;
  done = false;
  private readonly waiters: (() => void)[] = [];

  readonly id: number;
  readonly onOutput?: ShellRunOptions['onOutput'];

  constructor(id: number, limit: number, onOutput?: ShellRunOptions['onOutput']) {
    this.id = id;
    this.onOutput = onOutput;
    this.out = new OutputBuffer(limit);
    this.err = new OutputBuffer(limit);
    this.all = new OutputBuffer(limit * 2);
  }

  push(data: Uint8Array, stream: 'stdout' | 'stderr'): void {
    (stream === 'stdout' ? this.out : this.err).push(data);
    this.all.push(data);
    this.onOutput?.(data, stream);
  }

  /**
   * The shell printed its mark, on stdout or on stderr: the command is done. The box delivers what each of
   * the shell's processes writes in the order it is written, so all that the command wrote came before
   * either mark; the other one (if that stream still goes to the session) comes after, and is dropped.
   */
  mark(rc: number): void {
    this.rc = rc;
    this.finish();
  }

  finish(): void {
    this.done = true;
    for (const w of this.waiters.splice(0)) w();
  }

  /** Resolves true once the command is done, false after `ms`. */
  doneWithin(ms: number): Promise<boolean> {
    if (this.done) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = ms === Infinity ? null : setTimeout(() => resolve(this.done), ms);
      this.waiters.push(() => {
        if (timer) clearTimeout(timer);
        resolve(true);
      });
    });
  }
}

/** Descendants of `pid` in a process list. */
function descendants(list: { pid: number; ppid: number }[], pid: number): number[] {
  const out = new Set<number>([pid]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of list) if (!out.has(p.pid) && out.has(p.ppid)) (out.add(p.pid), (grew = true));
  }
  out.delete(pid);
  return [...out];
}

export class ShellSession {
  readonly box: H5Box;
  private readonly opts: ShellOptions;
  private readonly root: string;
  private argv: string[] = [];
  private proc: Process | null = null;
  private shellPid = 0;
  /** Bumped for each shell, so that a replaced shell's output and exit are ignored. */
  private generation = 0;
  private prefix = '';
  private scanners: Record<'stdout' | 'stderr', MarkerScanner> | null = null;
  private seq = 0;
  private current: Command | null = null;
  /** Output that arrived between commands (background jobs): it goes to the next command. */
  private pending = new Command(-1, 64 * 1024);
  /**
   * A command the session is stopping (interrupt()): what comes out once its mark is in and until settle()
   * asks for the next one (or the session is done stopping it) is its own, not the next command's: its jobs'
   * last words, what they write as the mark comes, what the shell says as they end (ash, waiting for a line,
   * writes a newline to stdout when a signal interrupts it), and the newline bash's forks write on the ^C.
   */
  private stopping: Command | null = null;
  /** Why the last shell went away, when it went away by itself. */
  private lost: string | null = null;
  /** The groups of this shell's commands (box.startCommand): ending the shell ends what is left in them. */
  private groups: number[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  /** Whether close() was called. */
  closed = false;

  private constructor(box: H5Box, opts: ShellOptions) {
    this.box = box;
    this.opts = opts;
    this.root = `${opts.stateDir ?? '/tmp/.h5box-agent'}/${Math.random().toString(36).slice(2, 10)}`;
  }

  /** Starts a session; fails if the box has no shell that can hold one. */
  static async start(box: H5Box, options: ShellOptions = {}): Promise<ShellSession> {
    const s = new ShellSession(box, options);
    await s.box.createDirectory(s.root, { recursive: true });
    s.argv = options.shell ?? (await defaultShell(box));
    await s.spawn(options.cwd, null);
    return s;
  }

  /** The shell's process id. */
  get pid(): number {
    return this.shellPid;
  }

  /** The shell's current directory as of the last command. */
  async cwd(): Promise<string> {
    return this.box.readFile(`${this.root}/cwd`, 'utf-8').catch(() => this.opts.cwd ?? '/');
  }

  /** Runs a command in the shell (one at a time: calls queue up). */
  run(command: string, options: ShellRunOptions = {}): Promise<ShellResult> {
    return this.serial(() => this.runNow(command, options));
  }

  /** Ends the shell and everything it started, and starts a clean one in the first directory. */
  restart(): Promise<void> {
    return this.serial(async () => {
      await this.kill();
      await this.spawn(this.opts.cwd, null);
    });
  }

  /** Ends the shell and everything it started. */
  close(): Promise<void> {
    return this.serial(async () => {
      this.closed = true;
      await this.kill();
      await this.box.remove(this.root, { recursive: true }).catch(() => {});
    });
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(() => {
      if (this.closed) throw new H5BoxError('the shell session is closed');
      return fn();
    });
    this.queue = next.catch(() => {});
    return next;
  }

  // --- the shell ---------------------------------------------------------------------

  private async spawn(cwd: string | undefined, restoreFrom: string | null): Promise<void> {
    const gen = ++this.generation;
    const nonce = Math.random().toString(36).slice(2, 12);
    this.prefix = `<<h5box:${nonce}:`;
    this.scanners = { stdout: new MarkerScanner(this.prefix), stderr: new MarkerScanner(this.prefix) };
    this.lost = null;
    const route = (stream: 'stdout' | 'stderr') => (data: Uint8Array) => {
      if (gen === this.generation) this.feed(stream, data);
    };
    const [path, ...args] = this.argv;
    const proc = this.box.run(path, args, {
      cwd,
      env: { ...SHELL_ENV, ...this.opts.env, ...PROTOCOL_ENV },
      openStdin: true,
      onStdout: route('stdout'),
      onStderr: route('stderr'),
    });
    this.proc = proc;
    this.shellPid = await proc.started;
    void proc.exited.then((status) => {
      if (gen !== this.generation) return;
      this.lost = status.code !== null ? `the shell exited with code ${status.code}` : `the shell was killed by signal ${status.signal}`;
      this.proc = null;
      this.current?.finish();
    });

    // Quiet the interactive shell, define the mark, and wait for it once.
    const dir = shq(this.root);
    const lines = [
      'set +H 2>/dev/null; set +o history 2>/dev/null; unset PROMPT_COMMAND 2>/dev/null',
      `__h5box_mark() { export -p >${dir}/env 2>/dev/null; printf '%s' "$PWD" >${dir}/cwd 2>/dev/null; ` +
        `printf '${this.prefix}%s:%s>>' "$1" "$2"; printf '${this.prefix}%s:%s>>' "$1" "$2" >&2; return "$2"; }`,
    ];
    if (restoreFrom) lines.push(`. ${shq(restoreFrom)} >/dev/null 2>&1`);
    const init = this.begin(0, 64 * 1024);
    await this.send(`${lines.join('\n')}\n__h5box_mark 0 0\n`);
    if (!(await init.doneWithin(10000)) || this.lost) {
      const why = this.lost ?? 'it did not answer';
      await this.kill();
      throw new H5BoxError(`${this.argv.join(' ')} cannot hold a session (${why}): ${init.all.text().trim()}`);
    }
    this.current = null;
  }

  private begin(id: number, limit: number, onOutput?: ShellRunOptions['onOutput']): Command {
    const cmd = new Command(id, limit, onOutput);
    this.current = cmd;
    return cmd;
  }

  private async send(text: string): Promise<void> {
    await this.proc?.writeStdin(text);
  }

  private feed(stream: 'stdout' | 'stderr', data: Uint8Array): void {
    for (const piece of this.scanners![stream].feed(data) as Piece[]) {
      const cmd = this.current;
      if ('data' in piece) (cmd && !cmd.done ? cmd : (this.stopping ?? this.pending)).push(piece.data, stream);
      else if (cmd && piece.id === cmd.id) cmd.mark(piece.rc);
      // Marks of earlier commands (the second of each, or printed again after an interrupt) are dropped.
    }
  }

  /** Ends the shell and everything in its process group, below it, or in the groups of its commands. */
  private async kill(): Promise<void> {
    const pid = this.shellPid;
    this.generation++;
    this.proc = null;
    this.current?.finish();
    if (!pid) return;
    const [list, usage] = await Promise.all([this.box.processes(), this.box.usage()]);
    const groups = new Set(this.groups.splice(0));
    const group = list.filter((p) => p.pgid === pid).map((p) => p.pid);
    const started = usage.processes.filter((p) => p.group !== null && groups.has(p.group)).map((p) => p.pid);
    const tree = [...new Set([pid, ...group, ...descendants(list, pid), ...started])];
    // An interactive shell ignores SIGTERM.
    await this.box.kill(pid, SIGKILL).catch(() => {});
    await endProcesses(this.box, tree, this.opts.killGraceMs ?? 1000);
    this.shellPid = 0;
  }

  /** Replaces a shell that went away or does not answer; says what was kept. */
  private async replace(reason: string): Promise<string> {
    const saved = await this.box.readFile(`${this.root}/cwd`, 'utf-8').catch(() => this.opts.cwd ?? '');
    const cwd = saved && (await this.box.exists(saved)) ? saved : this.opts.cwd;
    const env = `${this.root}/env.restore`;
    const hasEnv = await this.box.rename(`${this.root}/env`, env).then(
      () => true,
      () => false,
    );
    await this.kill();
    await this.spawn(cwd, hasEnv ? env : null);
    return (
      `${reason}; a new shell was started in ${cwd ?? 'the first directory'}` +
      `${hasEnv ? ' with the exported variables of the old one' : ''}. ` +
      'Unexported variables, functions, aliases and background jobs of the old shell are gone.'
    );
  }

  // --- commands ----------------------------------------------------------------------

  private async runNow(command: string, options: ShellRunOptions): Promise<ShellResult> {
    const t0 = performance.now();
    let restarted: string | null = null;
    if (!this.proc) restarted = await this.replace(this.lost ?? 'the shell went away');

    const id = ++this.seq;
    const limit = options.maxOutputBytes ?? this.opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
    if (!(await this.box.processes()).some((p) => p.pid === this.shellPid && p.state !== 'zombie')) {
      // Ended (killed, a snapshot restored) before its exit was heard of: the command would wait for nothing.
      restarted = await this.replace(this.lost ?? 'the shell was ended');
    }
    // First, so that what it is refused (writable that names no such mount: EINVAL) leaves the session as it was.
    const shellPid = this.shellPid;
    const group = await this.box.startCommand(shellPid, options.limits ?? this.opts.limits ?? {}, options.writable);
    this.groups.push(group);
    try {
      return await this.runIn(group, shellPid, id, command, limit, options, t0, restarted);
    } catch (err) {
      // Not run to its end by this session: its grants do not stay with the shell, which nothing would take them from
      // before the next command (a handler an earlier command left in the shell would change the mounts meanwhile).
      await this.box.endCommand(shellPid).catch(() => {});
      throw err;
    }
  }

  /** The command, in the group startCommand() opened for it; ends the group (endCommand) once it has run. */
  private async runIn(
    group: number,
    shellPid: number,
    id: number,
    command: string,
    limit: number,
    options: ShellRunOptions,
    t0: number,
    restarted: string | null,
  ): Promise<ShellResult> {
    await this.box.writeFile(`${this.root}/cmd.sh`, command.endsWith('\n') ? command : `${command}\n`);
    const cmd = this.begin(id, limit, options.onOutput);
    // Output of background jobs since the last command comes first.
    for (const stream of ['stdout', 'stderr'] as const) {
      const b = (stream === 'stdout' ? this.pending.out : this.pending.err).bytes();
      if (b.byteLength) cmd.push(b, stream);
    }
    this.pending = new Command(-1, 64 * 1024);
    await this.send(`. ${shq(`${this.root}/cmd.sh`)} </dev/null; __h5box_mark ${id} $?\n`);

    let timedOut = false;
    let aborted = false;
    const timeoutMs = options.timeoutMs ?? this.opts.timeoutMs ?? 120000;
    const stop = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        timedOut = true;
        resolve();
      }, timeoutMs);
      const onAbort = (): void => {
        aborted = true;
        resolve();
      };
      if (options.signal?.aborted) onAbort();
      options.signal?.addEventListener('abort', onAbort, { once: true });
      void cmd.doneWithin(Infinity).then(() => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
      });
    });
    await Promise.race([cmd.doneWithin(Infinity), stop]);
    let ended: EndedProcess[] = [];
    if (!cmd.done) {
      const stopped = await this.interrupt(cmd, group, aborted);
      restarted = stopped.restarted ?? restarted;
      ended = stopped.ended;
    } else if (this.lost) restarted = await this.replace(`${this.lost} (the command ended it)`);

    const flush = (stream: 'stdout' | 'stderr'): void => {
      const rest = this.scanners?.[stream].flush();
      if (rest?.byteLength && !this.proc) cmd.push(rest, stream);
    };
    flush('stdout');
    flush('stderr');
    if (this.current === cmd) this.current = null;
    // Its grants end here: once this resolves, what it wrote is with the storage, and what it left running may change it no more.
    const { limitsHit, writeBackErrors } = await this.box.endCommand(shellPid).catch(() => ({ limitsHit: [], writeBackErrors: undefined }));
    return {
      output: cmd.all.text(),
      stdout: cmd.out.text(),
      stderr: cmd.err.text(),
      exitCode: cmd.rc,
      timedOut,
      aborted,
      truncated: cmd.out.truncated || cmd.err.truncated || cmd.all.truncated,
      restarted,
      durationMs: Math.round(performance.now() - t0),
      limitsHit,
      ...(writeBackErrors ? { writeBackErrors } : {}),
      cmd: group,
      ended,
    };
  }

  /** The running processes of a command's group. */
  private async members(group: number): Promise<EndedProcess[]> {
    return (await this.box.usage()).processes.filter((p) => p.group === group).map(({ pid, comm }) => ({ pid, comm }));
  }

  /**
   * Stops a command (a timeout, or an abort when `all`): ^C; then SIGTERM and
   * SIGKILL to its group, if the shell does not come back or `all`; then a
   * new shell, if it still does not. Returns which of the command's processes
   * were ended, and what replacing the shell kept if it had to.
   */
  private async interrupt(cmd: Command, group: number, all: boolean): Promise<{ restarted: string | null; ended: EndedProcess[] }> {
    const grace = this.opts.killGraceMs ?? 1000;
    const members = await this.members(group);
    let restarted: string | null = null;
    if (this.proc) {
      let back = false;
      // From the ^C on, not from when the session hears of the mark: the box serves the calls of several processes
      // in one go, so the mark and what a job writes right after it come before any of this code runs again.
      this.stopping = cmd;
      try {
        await this.box.kill(-this.shellPid, SIGINT).catch(() => {});
        // The interrupted line's own mark is lost with it: ask for another.
        await this.send(`__h5box_mark ${cmd.id} $?\n`).catch(() => {});
        if (all) {
          // A process between fork and exec misses ^C (it still has the shell's handler): an abort repeats it.
          const deadline = performance.now() + grace;
          while (!(back = await cmd.doneWithin(Math.min(50, deadline - performance.now()))) && performance.now() < deadline) {
            await this.box.signalTree(group, SIGINT);
          }
        } else back = await cmd.doneWithin(grace);
        if (!back || all) {
          await terminateTree(this.box, group, grace);
          back = (back || (await cmd.doneWithin(grace))) && (await this.settle(cmd));
        }
      } finally {
        this.stopping = null;
      }
      if (!back || this.lost) restarted = await this.replace(this.lost ?? `the shell did not come back after the command was ${all ? 'cancelled' : 'interrupted'}`);
    } else restarted = await this.replace(this.lost ?? 'the shell went away');
    const left = new Set((await this.members(group)).map((p) => p.pid));
    return { restarted, ended: members.filter((p) => !left.has(p.pid)) };
  }

  /**
   * After the session ended processes of the shell's jobs: has the shell reap
   * them and drop them from its job table (or ash's `jobs` would list them as
   * Terminated in a later command), and gives what came out meanwhile (their
   * last words, the shell's notes on them) to `cmd`, not to the next command.
   * Resolves false if the shell does not answer.
   */
  private async settle(cmd: Command): Promise<boolean> {
    const drain = this.begin(++this.seq, 64 * 1024, (data, stream) => cmd.push(data, stream));
    // What comes out until its mark is the stopped command's by way of the drain; after it, the next command's.
    this.stopping = null;
    // Two lines: shells note finished jobs before they read a line. The mark keeps $? as the command left it.
    await this.send(`jobs >/dev/null 2>&1\n__h5box_mark ${drain.id} ${cmd.rc ?? 130}\n`).catch(() => {});
    const done = await drain.doneWithin(this.opts.killGraceMs ?? 1000);
    if (this.current === drain) this.current = null;
    return done;
  }
}

/** bash if the box has it, else BusyBox's ash. */
async function defaultShell(box: H5Box): Promise<string[]> {
  for (const bash of ['/bin/bash', '/usr/bin/bash']) {
    if (await box.exists(bash)) return [bash, '--norc', '--noprofile', '--noediting', '-i'];
  }
  for (const busybox of ['/bin/busybox', '/usr/bin/busybox']) {
    if (await box.exists(busybox)) return [busybox, 'sh', '-i'];
  }
  throw new H5BoxError('a shell session needs bash or BusyBox in the box (the toolbox shell cannot hold one)');
}

