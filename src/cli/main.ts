// h5box's command line (bin/h5box.mjs runs it; the npm package has it built into node/cli.js): a command in a box of
// bootH5Box(), with this process's terminal, or with its stdin, stdout and stderr as they are (pipes, files: no echo,
// no \r\n, stderr apart, end of file when stdin ends). args.ts reads the options. On every way out the terminal is
// put back as it was (the command's end, SIGINT, SIGTERM, SIGHUP, an error: 'exit') and the box is shut down
// (box.shutdown(): its volumes written, its workers gone) before what the command wrote is flushed.

import { openAsBlob, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { H5Box } from '../api/h5box.ts';
import type { Kernel } from '../kernel/kernel.ts';
import { bootH5Box, hostDirVolumeStore, installFile, installTree, mountImage } from '../node/index.ts';
import type { NodePlatform } from '../node/platform.ts';
import * as A from '../shared/abi.ts';
import { E } from '../shared/errno.ts';
import { parseArgs, USAGE, UsageError, type CliOptions } from './args.ts';

declare const H5BOX_BUNDLED_NODE: boolean;
/** A file that comes with h5box: beside node/ in the npm package (node/cli.js), from src/cli/ in a checkout. */
const packaged = (built: string, source: string): string =>
  fileURLToPath(new URL(typeof H5BOX_BUNDLED_NODE === 'boolean' && H5BOX_BUNDLED_NODE ? built : source, import.meta.url));

const PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

/** Set once this one's stderr cannot be written (its reader gone): nothing more is said there. */
let stderrGone = false;
const say = (message: string): void => {
  if (!stderrGone) process.stderr.write(`h5box: ${message}\n`);
};

/** A wait status as a shell's $?: the exit code, or 128 + the signal that ended the process. */
export const exitStatus = (status: number): number => ((status & 0x7f) === 0 ? (status >> 8) & 0xff : 128 + (status & 0x7f));

/** What is undone on the way out, last first. */
type Undo = (() => void)[];

/** Runs h5box with `argv` (process.argv after the script) and exits with its status once stdout and stderr are written. */
export async function run(argv: string[]): Promise<never> {
  const status = await main(argv);
  await Promise.all([process.stdout, process.stderr].map((s) => (s.destroyed || s.writableEnded ? undefined : new Promise((resolve) => s.write('', resolve)))));
  process.exit(status);
}

async function main(argv: string[]): Promise<number> {
  let o: CliOptions;
  try {
    o = parseArgs(argv);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    say(`${err.message} (h5box --help says how)`);
    return 2;
  }
  if (o.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (o.version) {
    process.stdout.write(`h5box ${JSON.parse(readFileSync(packaged('../package.json', '../../package.json'), 'utf8')).version}\n`);
    return 0;
  }
  const { box, kernel } = bootH5Box({
    trace: o.trace,
    network: o.network,
    jsExecutables: o.jsExecutables,
    arm64: o.arm64,
    log: (level, message) => (o.trace || level !== 'debug') && level !== 'info' && say(`[${level}] ${message}`),
  });
  const undo: Undo = [];
  let status = 1;
  try {
    status = await start(box, kernel, o, undo);
  } finally {
    for (const u of undo.reverse()) u();
    try {
      await box.shutdown();
    } catch (err) {
      say(`the box did not shut down cleanly: ${(err as Error).message}`);
      if (status === 0) status = 1;
    }
    await Promise.race([(kernel.platform as NodePlatform).workersExited(), new Promise((resolve) => setTimeout(resolve, 2000).unref())]);
  }
  return status;
}

/** Mounts and installs what the options say, then runs the command: its exit status. */
async function start(box: H5Box, kernel: Kernel, o: CliOptions, undo: Undo): Promise<number> {
  try {
    await prepare(box, kernel, o);
  } catch (err) {
    say((err as Error).message);
    return 2;
  }
  const inode = (file: string) => {
    try {
      return kernel.vfs.resolveInode(kernel.hostCtx, kernel.vfs.root, file, true, null);
    } catch {
      return null;
    }
  };
  // The image's login shell reads /etc/profile; the toolbox shell takes no options.
  const command = o.command.length ? o.command : o.rootfs && inode('/bin/busybox') ? ['sh', '-l'] : ['sh'];
  const tty = o.tty ?? (!!process.stdin.isTTY && !!process.stdout.isTTY);
  const env = new Map([
    ['PATH', PATH],
    ['HOME', '/root'],
    ['USER', 'root'],
  ]);
  if (tty) env.set('TERM', process.env.TERM || 'xterm-256color');
  for (const [name, value] of o.env) env.set(name, value);
  const cwd = o.cwd ?? (inode('/root')?.isDir ? '/root' : '/');
  if (!inode(cwd)?.isDir) {
    say(`--cwd ${cwd}: no such directory in the box`);
    return 2;
  }
  const file = command[0].includes('/') ? command[0] : (env.get('PATH') ?? '').split(':').filter(Boolean).map((dir) => `${dir}/${command[0]}`).find(inode);
  if (!file) {
    say(`${command[0]}: command not found`);
    return 127;
  }
  const spec = { file, command, env: [...env].map(([k, v]) => `${k}=${v}`), cwd };
  return tty ? inTerminal(kernel, spec, undo) : withPipes(box, kernel, spec, undo);
}

/** The images, programs, copies, mounts and volumes of the options; an Error says what failed. */
async function prepare(box: H5Box, kernel: Kernel, o: CliOptions): Promise<void> {
  /** fn's result, or an Error that says `what` failed and why (whether fn throws or rejects). */
  const attempt = async <T>(what: string, fn: () => T | Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      throw new Error(`${what}: ${(err as Error).message}`);
    }
  };
  // Read where they are, as the box reads them: a large image is not read into memory. (openAsBlob() says only that
  // it could not open a file it cannot; stat says why.)
  const image = async (file: string) => {
    const blob = await attempt(`cannot read ${file}`, () => {
      if (!statSync(file).isFile()) throw new Error('not a file');
      return openAsBlob(path.resolve(file));
    });
    await attempt(`cannot mount ${file}`, () => mountImage(kernel, blob));
  };
  if (o.rootfs) await image(o.rootfs);
  else {
    installFile(kernel, packaged('../userland/bin/toolbox.wasm', '../../userland/bin/toolbox.wasm'), '/bin/toolbox');
    const applets = JSON.parse(readFileSync(packaged('../userland/applets.json', '../../userland/applets.json'), 'utf8')) as string[];
    for (const name of applets) kernel.symlink('toolbox', `/bin/${name}`);
  }
  for (const file of o.images) await image(file);
  for (const file of o.adds) {
    await attempt(`cannot add ${file}`, () => installFile(kernel, path.resolve(file), `/usr/bin/${path.basename(file).replace(/\.wasm$/, '')}`));
  }
  for (const { host, guest } of o.copies) await attempt(`cannot copy ${host}`, () => installTree(kernel, path.resolve(host), guest));
  for (const { host, guest, readOnly } of o.mounts) {
    await attempt(`cannot mount ${host}`, () => box.mount(guest, { type: 'host', directory: path.resolve(host) }, { readOnly }));
  }
  for (const { host, guest } of o.volumes) {
    // One volume in each directory (its files are the store's names): the directory is its key too.
    const dir = path.resolve(host);
    await attempt(`cannot mount the volume in ${host}`, () => box.mount(guest, { type: 'volume', store: hostDirVolumeStore(dir), key: dir }));
  }
}

interface Spawn {
  file: string;
  command: string[];
  env: string[];
  cwd: string;
}

const NOT_STARTED: Record<number, string> = {
  [E.NOENT]: 'no such file',
  [E.ACCES]: 'permission denied',
  [E.NOEXEC]: 'not a program the box runs (no #! line?)',
};

/** Why the command did not start, as a shell says it: 127 when it is not there, 126 when it cannot run. */
function notStarted(command: string, err: unknown): number {
  const errno = (err as { errno?: number }).errno ?? 0;
  say(`${command}: ${NOT_STARTED[errno] ?? (err as Error).message}`);
  return errno === E.NOENT ? 127 : 126;
}

/**
 * The command's exit status, or what a signal to h5box makes it: `forward` passes each into the box. A second
 * SIGINT, or a SIGTERM or SIGHUP after which the command has not ended within a second, ends h5box with 128 + it.
 */
function untilExit(exited: Promise<number>, forward: (signal: number) => void, undo: Undo): Promise<number> {
  return new Promise((resolve, reject) => {
    exited.then(resolve, reject);
    let interrupts = 0;
    for (const [name, signal] of [['SIGINT', A.SIG.INT], ['SIGTERM', A.SIG.TERM], ['SIGHUP', A.SIG.HUP]] as const) {
      const handler = () => {
        if (signal === A.SIG.INT && ++interrupts > 1) return resolve(128 + signal);
        forward(signal);
        if (signal !== A.SIG.INT) setTimeout(() => resolve(128 + signal), 1000).unref();
      };
      process.on(name, handler);
      undo.push(() => process.off(name, handler));
    }
  });
}

/**
 * The command on a terminal of the box's, which this one feeds raw: the box's line discipline echoes, edits lines
 * and turns ^C into SIGINT for its foreground; its size follows this one's (SIGWINCH).
 */
async function inTerminal(kernel: Kernel, s: Spawn, undo: Undo): Promise<number> {
  const { stdin, stdout } = process;
  const tty = kernel.createTty();
  tty.onOutput = (data) => void stdout.write(data);
  const resize = () => tty.resize(stdout.columns || 80, stdout.rows || 24);
  resize();
  stdout.on('resize', resize);
  undo.push(() => stdout.off('resize', resize));
  if (stdin.isTTY && !stdin.isRaw) {
    stdin.setRawMode(true);
    // 'exit' comes after an uncaught error too: the terminal is not left raw then either.
    const restore = () => {
      if (stdin.isRaw) stdin.setRawMode(false);
    };
    process.on('exit', restore);
    undo.push(() => {
      process.off('exit', restore);
      restore();
    });
  }
  const input = (chunk: Buffer) => tty.input(new Uint8Array(chunk));
  const end = () => tty.input(Uint8Array.of(tty.termios.cc[A.VEOF]));
  stdin.on('data', input);
  stdin.on('end', end);
  undo.push(() => {
    stdin.off('data', input);
    stdin.off('end', end);
    stdin.pause();
  });
  let proc;
  try {
    proc = await kernel.spawn({ path: s.file, argv: s.command, env: s.env, cwd: s.cwd, tty });
  } catch (err) {
    return notStarted(s.command[0], err);
  }
  const pid = proc.pid;
  return untilExit(kernel.waitExit(proc).then(exitStatus), (signal) => {
    // ^C's way for SIGINT: the foreground's. SIGTERM, SIGHUP: the command's too (after a hangup, as a terminal's).
    const fg = tty.fgPgid || pid;
    if (signal === A.SIG.HUP) tty.hangup();
    for (const pgid of new Set(signal === A.SIG.INT ? [fg] : [fg, pid])) kernel.signalProcessGroup(pgid, signal);
  }, undo);
}

/**
 * The command with pipes of the box's for its stdio: stdin fed from this one as the command reads (no more is read
 * while the box's pipe is full) and closed at its end; stdout and stderr each to this one's, as they are.
 */
async function withPipes(box: H5Box, kernel: Kernel, s: Spawn, undo: Undo): Promise<number> {
  const { stdin, stdout, stderr } = process;
  // stdout's or stderr's reader gone (EPIPE): the command gets SIGPIPE, as a program writing to a closed pipe does, and
  // nothing more goes there. Another error writing (ENOSPC, EIO) ends the command the same way, is said, and makes
  // h5box's status 2. Either way h5box goes on to shut the box down (a --volume's files are kept).
  let pid = 0;
  let stdoutGone = false;
  let failed = false;
  const lost = (name: 'stdout' | 'stderr', err: NodeJS.ErrnoException) => {
    if (name === 'stdout' ? stdoutGone : stderrGone) return;
    if (name === 'stdout') stdoutGone = true;
    else stderrGone = true;
    if (err.code !== 'EPIPE') {
      failed = true;
      say(`cannot write to ${name}: ${err.code ?? err.message}`);
    }
    if (pid) kernel.signalProcessGroup(pid, A.SIG.PIPE);
  };
  const onStdoutError = (err: NodeJS.ErrnoException) => lost('stdout', err);
  const onStderrError = (err: NodeJS.ErrnoException) => lost('stderr', err);
  // A file's stream writes synchronously and throws.
  const put = (stream: NodeJS.WriteStream, data: Uint8Array, onError: (err: NodeJS.ErrnoException) => void) => {
    try {
      stream.write(data);
    } catch (err) {
      onError(err as NodeJS.ErrnoException);
    }
  };
  stdout.on('error', onStdoutError);
  stderr.on('error', onStderrError);
  undo.push(() => {
    stdout.off('error', onStdoutError);
    stderr.off('error', onStderrError);
    // What is still written after the command (h5box's last words, the flush before exit) fails quietly.
    stdout.on('error', () => {});
    stderr.on('error', () => (stderrGone = true));
  });
  // The environment is the command line's alone, as on a terminal (not run()'s defaults besides).
  box.env = {};
  const proc = box.run(s.file, s.command.slice(1), {
    env: s.env,
    cwd: s.cwd,
    openStdin: true,
    onStdout: (data) => void (stdoutGone || put(stdout, data, onStdoutError)),
    onStderr: (data) => void (stderrGone || put(stderr, data, onStderrError)),
  });
  try {
    pid = await proc.started;
  } catch (err) {
    return notStarted(s.command[0], err);
  }
  if (stdoutGone || stderrGone) kernel.signalProcessGroup(pid, A.SIG.PIPE);
  void (async () => {
    try {
      for await (const chunk of stdin) await proc.writeStdin(chunk as Buffer);
      await proc.closeStdin();
    } catch {
      // The command has ended (its stdin is closed), or this one failed: there is nothing more to give it.
    }
  })();
  undo.push(() => stdin.destroy());
  const status = await untilExit(proc.exited.then((e) => e.code ?? 128 + (e.signal ?? 0)), (signal) => kernel.signalProcessGroup(pid, signal), undo);
  return failed ? 2 : status;
}
