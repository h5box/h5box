// The embedder's side of host commands (docs/host-commands.md): commands of
// the box that functions of the embedding page (or Node.js process) carry
// out. The kernel (kernel/hostcmd.ts) tells of each call with an event; this
// runs the command's handler with the call's context and answers with
// service calls, one piece of output or stdin at a time.

import type { HostCommandEvent } from '../kernel/hostcmd.ts';
import { E } from '../shared/errno.ts';
import { HOST_COMMAND_NAME, HOST_COMMAND_PIECE } from '../shared/hostcmd.ts';
import type { H5Box } from './h5box.ts';
import type { LiteBox } from '../lite/box.ts';
import { H5BoxError, isH5BoxError, type KernelLink } from './link.ts';

const encoder = new TextEncoder();

/** A call's stdin: nothing is read from it until the handler asks. */
export interface HostCommandInput {
  /** Whether it is a terminal. */
  readonly isTTY: boolean;
  /** What one read of stdin gives (at most 64 KiB); null at its end. */
  read(): Promise<Uint8Array | null>;
  /** All of it, to its end, as text (UTF-8). */
  text(): Promise<string>;
  /** All of it, to its end. */
  bytes(): Promise<Uint8Array>;
  /** The same as a stream, read as it is pulled. */
  readonly readable: ReadableStream<Uint8Array>;
}

/** A call's stdout or stderr. */
export interface HostCommandOutput {
  /** Whether it is a terminal. */
  readonly isTTY: boolean;
  /** Writes text (UTF-8) or bytes; resolves once the box has room for more. Rejects once the call has ended. */
  write(data: string | Uint8Array): Promise<void>;
  /** The same as a stream: `response.body.pipeTo(ctx.stdout.writable)`. */
  readonly writable: WritableStream<Uint8Array>;
}

export interface HostCommandContext {
  /** The command's name, as registered. */
  readonly name: string;
  /** Its arguments; argv[0] is the name. */
  readonly argv: string[];
  readonly env: Record<string, string>;
  /** Its working directory in the box. */
  readonly cwd: string;
  readonly pid: number;
  /**
   * The command it is part of, as the audit record's `cmd` has it: the pid
   * box.exec() or box.run() returned, or (negative) a command of a shell
   * session; null for none.
   */
  readonly cmd: number | null;
  readonly stdin: HostCommandInput;
  readonly stdout: HostCommandOutput;
  readonly stderr: HostCommandOutput;
  /**
   * Aborts when the process ends before the handler does: Ctrl-C, kill, a
   * timeout, its command ended, a limit, a rollback, the box shut down. Its
   * reason (an H5BoxError, ECANCELED) says how; from then on writes and
   * reads are refused and what the handler returns is ignored.
   */
  readonly signal: AbortSignal;
  /** The box, to run commands in or read and write its files while the call goes on (a lite box's too: docs/lite.md). */
  readonly box: H5Box | LiteBox;
}

/**
 * What a handler returns: an exit code (nothing: 0); text or bytes for
 * stdout, as they are (no newline is added), exit code 0; or all three.
 */
export type HostCommandResult =
  | void
  | number
  | string
  | Uint8Array
  | { exitCode?: number; stdout?: string | Uint8Array; stderr?: string | Uint8Array };

/** Carries out a call; a throw writes "<name>: <message>" to stderr and exits 1. */
export type HostCommandHandler = (ctx: HostCommandContext) => HostCommandResult | Promise<HostCommandResult>;

export interface HostCommand {
  run: HostCommandHandler;
  /** One line on what it does: agents' notes list the commands that have one (readAgentNotes in h5box/agent). */
  description?: string;
}

export interface HostCommandInfo {
  name: string;
  description?: string;
}

/** Host commands by name (BootOptions.commands). */
export type HostCommands = Record<string, HostCommandHandler | HostCommand>;

function asCommand(command: HostCommandHandler | HostCommand): HostCommand {
  const c = typeof command === 'function' ? { run: command } : command;
  if (typeof c?.run !== 'function') throw new H5BoxError('a host command needs a function to run', E.INVAL);
  return c;
}

function checkName(name: string): void {
  if (!HOST_COMMAND_NAME.test(name)) throw new H5BoxError(`not a valid command name: ${JSON.stringify(name)}`, E.INVAL);
}

function bytesOf(data: string | Uint8Array): Uint8Array {
  return typeof data === 'string' ? encoder.encode(data) : data;
}

/** The box's environment, by name: any name is the variable itself (no prototype, nothing of Object's shadowed). */
function envRecord(env: string[]): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  for (const entry of env) {
    const eq = entry.indexOf('=');
    if (eq > 0) out[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  let size = 0;
  for (const p of parts) size += p.byteLength;
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

type CallEvent = Extract<HostCommandEvent, { type: 'hostcmd' }>;

/** One call while its handler runs. */
class Call {
  readonly abort = new AbortController();
  /** Output in order, stdout and stderr alike, one piece at a time. */
  private writes: Promise<void> = Promise.resolve();
  private reads: Promise<unknown> = Promise.resolve();
  private stdinEnded = false;
  /** The handler is done and the exit is sent: nothing more is taken. */
  private finished = false;
  readonly ctx: HostCommandContext;
  private readonly link: KernelLink;
  readonly ev: CallEvent;

  constructor(link: KernelLink, ev: CallEvent, box: H5Box | LiteBox) {
    this.link = link;
    this.ev = ev;
    const out = (fd: 1 | 2, isTTY: boolean): HostCommandOutput => {
      let writable: WritableStream<Uint8Array> | null = null;
      return {
        isTTY,
        write: (data) => this.write(fd, bytesOf(data)),
        get writable() {
          return (writable ??= new WritableStream<Uint8Array>({ write: (chunk) => this.write(chunk) }));
        },
      };
    };
    let readable: ReadableStream<Uint8Array> | null = null;
    const stdin: HostCommandInput = {
      isTTY: ev.tty.stdin,
      read: () => this.read(),
      text: async () => new TextDecoder().decode(await stdin.bytes()),
      bytes: async () => {
        const parts: Uint8Array[] = [];
        for (let d = await this.read(); d; d = await this.read()) parts.push(d);
        return concat(parts);
      },
      get readable() {
        return (readable ??= new ReadableStream<Uint8Array>(
          {
            pull: async (controller) => {
              const d = await stdin.read();
              if (d) controller.enqueue(d);
              else controller.close();
            },
          },
          { highWaterMark: 0 },
        ));
      },
    };
    this.ctx = {
      name: ev.name,
      argv: ev.argv,
      env: envRecord(ev.env),
      cwd: ev.cwd,
      pid: ev.pid,
      cmd: ev.cmd,
      stdin,
      stdout: out(1, ev.tty.stdout),
      stderr: out(2, ev.tty.stderr),
      signal: this.abort.signal,
      box,
    };
  }

  private refused(): Error {
    if (this.abort.signal.aborted) return this.abort.signal.reason as Error;
    return new H5BoxError(`${this.ev.name}: the call has ended`, E.CANCELED);
  }

  /** The kernel's refusal is the call's end: the reason the signal gives, once it does. */
  private ended(err: unknown): Error {
    if (isH5BoxError(err, 'ECANCELED')) return this.abort.signal.aborted ? (this.abort.signal.reason as Error) : (err as Error);
    return err as Error;
  }

  write(fd: 1 | 2, data: Uint8Array): Promise<void> {
    if (this.finished || this.abort.signal.aborted) return Promise.reject(this.refused());
    const pieces: Uint8Array[] = [];
    for (let at = 0; at < data.byteLength; at += HOST_COMMAND_PIECE) {
      // A copy of just these bytes: a view would carry its whole buffer to the kernel's worker.
      pieces.push(data.slice(at, at + HOST_COMMAND_PIECE));
    }
    const done = this.writes.then(async () => {
      for (const piece of pieces) {
        if (this.abort.signal.aborted) throw this.refused();
        await this.link.call('hostCommandWrite', this.ev.id, fd, piece).catch((err) => {
          throw this.ended(err);
        });
      }
    });
    this.writes = done.catch(() => {});
    return done;
  }

  read(): Promise<Uint8Array | null> {
    if (this.finished || this.abort.signal.aborted) return Promise.reject(this.refused());
    const got = this.reads.then(async () => {
      if (this.stdinEnded) return null;
      if (this.abort.signal.aborted) throw this.refused();
      const data = await this.link.call<Uint8Array>('hostCommandRead', this.ev.id, HOST_COMMAND_PIECE).catch((err) => {
        throw this.ended(err);
      });
      if (data.byteLength > 0) return data;
      this.stdinEnded = true;
      return null;
    });
    this.reads = got.catch(() => {});
    return got;
  }

  /** Output the exit waits for (this.writes); a refusal means the call has ended, which run() sees. */
  private queue(fd: 1 | 2, data: string | Uint8Array): void {
    this.write(fd, bytesOf(data)).catch(() => {});
  }

  /** Runs the handler and answers with what it gives. */
  async run(command: HostCommand | undefined): Promise<void> {
    const name = this.ev.name;
    let code = 0;
    try {
      if (!command) throw Object.assign(new Error('the application has no handler for it (any more)'), { exitCode: 127 });
      const result = await command.run(this.ctx);
      if (this.abort.signal.aborted) return;
      if (typeof result === 'number') code = Number.isInteger(result) ? result & 0xff : 1;
      else if (typeof result === 'string' || result instanceof Uint8Array) this.queue(1, result);
      else if (result && typeof result === 'object') {
        if (result.stdout !== undefined) this.queue(1, result.stdout);
        if (result.stderr !== undefined) this.queue(2, result.stderr);
        if (result.exitCode !== undefined) code = Number.isInteger(result.exitCode) ? result.exitCode & 0xff : 1;
      }
    } catch (err) {
      if (this.abort.signal.aborted) return;
      const message = err instanceof Error ? err.message : String(err);
      this.queue(2, `${name}: ${message}\n`);
      const exitCode = (err as { exitCode?: unknown })?.exitCode;
      code = typeof exitCode === 'number' && Number.isInteger(exitCode) && exitCode !== 0 ? exitCode & 0xff : 1;
    }
    // Everything written before the handler finished goes out first.
    await this.writes;
    if (this.abort.signal.aborted) return;
    this.finished = true;
    await this.link.call('hostCommandExit', this.ev.id, code).catch(() => {});
  }
}

/** The handlers of a box's host commands and the calls they are running. */
export class HostCommandHost {
  private readonly handlers = new Map<string, HostCommand>();
  private readonly calls = new Map<number, Call>();
  private readonly link: KernelLink;
  private readonly box: H5Box | LiteBox;

  constructor(link: KernelLink, box: H5Box | LiteBox) {
    this.link = link;
    this.box = box;
  }

  /** Registers `command` as `name` (again: replaces its handler and description). `atBoot`: see BootOptions.commands. */
  async register(name: string, command: HostCommandHandler | HostCommand, atBoot = false): Promise<boolean> {
    checkName(name);
    const c = asCommand(command);
    // Known before the box can run it.
    const before = this.handlers.get(name);
    this.handlers.set(name, c);
    let ok = false;
    try {
      ok = await this.link.call<boolean>('hostCommandRegister', name, c.description, atBoot);
      return ok;
    } finally {
      if (!ok) {
        if (before) this.handlers.set(name, before);
        else this.handlers.delete(name);
      }
    }
  }

  /** Registers the commands a box boots with: names that are taken by a file of the box are skipped (logged). */
  boot(commands: HostCommands | undefined): Promise<unknown> {
    const all = Object.entries(commands ?? {});
    for (const [name, command] of all) {
      checkName(name);
      asCommand(command);
    }
    return Promise.all(all.map(([name, command]) => this.register(name, command, true)));
  }

  async unregister(name: string): Promise<boolean> {
    const had = this.handlers.delete(name);
    const was = await this.link.call<boolean>('hostCommandUnregister', name);
    return had || was;
  }

  list(): HostCommandInfo[] {
    return [...this.handlers].map(([name, c]) => (c.description ? { name, description: c.description } : { name }));
  }

  /** A kernel event about a call. Handled in a task of its own: never within the kernel call that sent it (Node). */
  event(ev: HostCommandEvent): void {
    queueMicrotask(() => {
      if (ev.type === 'hostcmd-end') {
        const call = this.calls.get(ev.id);
        this.calls.delete(ev.id);
        call?.abort.abort(new H5BoxError(ev.reason, E.CANCELED));
        return;
      }
      const call = new Call(this.link, ev, this.box);
      this.calls.set(ev.id, call);
      void call.run(this.handlers.get(ev.name)).finally(() => {
        if (this.calls.get(ev.id) === call) this.calls.delete(ev.id);
      });
    });
  }

  /** The box is shutting down: every call in progress is aborted. */
  close(): void {
    for (const call of this.calls.values()) call.abort.abort(new H5BoxError('the box was shut down', E.CANCELED));
    this.calls.clear();
  }
}
