// What the adapters share: a shell session, background jobs and file
// operations, with every result turned into text for a model (exit code,
// what was cut, why something failed). Toolkit holds the text; AgentToolkit
// runs the tools in a box here, RemoteToolkit (remote/client.ts) in a box
// across a connection.

import type { ExecOptions, ExecResult } from '../api/exec.ts';
import type { CommandLimits, H5Box } from '../api/h5box.ts';
import type { LiteBox } from '../lite/box.ts';
import { isH5BoxError } from '../api/link.ts';
import type { LimitHit } from '../kernel/limits.ts';
import type { RestoreInfo, RestoreOptions, SnapshotInfo } from '../kernel/snapshot.ts';
import type { Desktop, DesktopOptions } from './desktop.ts';
import { boxDisplay, type DisplayOps } from './display-ops.ts';
import { Files, type ImageRead, type ReadResult, type SearchOptions } from './files.ts';
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_SIDE, describeImage, typeName, type ImageLimits, type Resizer, type ToolImage } from './image.ts';
import { Jobs, type JobInfo, type JobOutput } from './jobs.ts';
import { isRemoteError } from './remote/protocol.ts';
import { applyUpdate, createFromDiff, parsePatch, type PatchOperation } from './patch.ts';
import { ShellSession, type ShellOptions, type ShellResult } from './shell.ts';
import { clip, isToolError, numberLines, plainText, splitLines, ToolError } from './text.ts';

/** A tool call's result for the model: its text, and whether the call failed. */
export interface ToolOutput {
  content: string;
  isError: boolean;
  /** Images that go with the text (reading an image file): each adapter gives them in its API's shape. */
  images?: ToolImage[];
}

/** What reading an image gives a model (ToolkitOptions.images). */
export interface ImageOptions {
  /** Pixels of the longer side given, at most. Default 1600. */
  maxSide?: number;
  /** Bytes of an image given, at most (a larger one is given as a JPEG). Default 3750000: base64 of at most 5 MB. */
  maxBytes?: number;
  /**
   * Makes an image larger than these fit, where the browser cannot (no
   * OffscreenCanvas: under Node). Not used by a RemoteToolkit: the page's
   * toolkit reads and scales the image.
   */
  resize?: Resizer;
}

export interface ToolkitOptions extends ShellOptions {
  /**
   * Characters of one tool result given to the model, at most (start and end
   * kept, with a note on how to get the rest). Default 30000. The public API
   * keeps far more (box.exec: 1 MiB a stream); this is what fits a model's turn.
   */
  maxOutputChars?: number;
  /** Lines read_file gives without a limit. Default 2000. */
  maxReadLines?: number;
  /**
   * How long glob and grep may walk and match, in ms, before they stop and
   * give what they found, saying it is incomplete. Default 10000. For a
   * RemoteToolkit the page's toolkit's applies (the search runs there).
   */
  searchTimeMs?: number;
  /** Where the environment notes for the model are. Default /etc/h5box/agent.md. */
  notesPath?: string;
  /**
   * Gives the model checkpoints of the box's files (the tools checkpoint and
   * restore_checkpoint; docs/snapshots.md). Off by default. `max`: how many
   * the model keeps (default 10); taking one more drops its oldest.
   */
  checkpoints?: boolean | { max?: number };
  /**
   * Reading a PNG, JPEG, WebP or GIF file (read_file, Claude's view) gives the
   * model the image, scaled to fit if need be. false: such a file is a
   * binary file, as any other. Default: on, with ImageOptions' defaults.
   */
  images?: false | ImageOptions;
  /**
   * Gives the model the box's desktop (docs/agent.md 桌面工具): its windows, screenshots, pointer and keys, window
   * operations, the clipboard's text (the tools desktop_look, desktop_input, desktop_manage). Off by default; with
   * options, screenshots' limits (DesktopOptions). The box's side must have a display: not a lite box; a remote page
   * must allow the `display` group.
   */
  desktop?: boolean | DesktopOptions;
}

/** What the model is told when the box's side gives no images and it read a binary file. */
const NO_IMAGES = 'The page serving this sandbox does not give images (an older version, or images turned off there): if this is an image, it cannot be shown to you.';

/** Where a box's image keeps notes on its environment for a model. */
export const AGENT_NOTES = '/etc/h5box/agent.md';

/**
 * The box's notes for a model (`/etc/h5box/agent.md`) followed by its host
 * commands that have a description (box.registerCommand); '' if there is
 * neither. From a box, or a toolkit (its own notes).
 */
export async function readAgentNotes(from: H5Box | LiteBox | Toolkit, path = AGENT_NOTES): Promise<string> {
  if ('notes' in from) return from.notes();
  let notes = '';
  try {
    notes = (await from.readFile(path, 'utf-8')).trim();
  } catch {
    // No notes in the image.
  }
  return [notes, hostCommandNotes(from)].filter(Boolean).join('\n\n');
}

/** What a model is told of the box's host commands: those registered with a description. */
function hostCommandNotes(box: H5Box | LiteBox): string {
  const described = box.commands().filter((c) => c.description);
  if (described.length === 0) return '';
  return [
    '## Commands of the host application',
    '',
    'These run in the application around this sandbox, not in it; use them as any other command (arguments, pipes, redirections).',
    '',
    ...described.map((c) => `- \`${c.name}\`: ${c.description}`),
  ].join('\n');
}

/** `systemPrompt` followed by the box's notes for a model, if it has any. */
export async function withAgentNotes(from: H5Box | LiteBox | Toolkit, systemPrompt: string, path = AGENT_NOTES): Promise<string> {
  const notes = await readAgentNotes(from, path);
  return notes ? `${systemPrompt.trimEnd()}\n\n${notes}\n` : systemPrompt;
}

/**
 * What the model is told when the connection to a remote box failed: a call
 * whose outcome is unknown (the connection dropped, or no answer in time:
 * check before repeating it), or a box that is gone (the environment was
 * reset). The messages (remote/client.ts) say which and what is left. Null
 * for any other error.
 */
export function connectionFailure(err: unknown): string | null {
  if (isRemoteError(err, 'box_lost')) return `Error: the sandbox was reset. ${err.message}`;
  if (isRemoteError(err, 'disconnected') || isRemoteError(err, 'timeout')) return `Error: the outcome of this call is unknown. ${err.message}`;
  return null;
}

/**
 * Runs a tool body; a ToolError (or a box error, or a failed connection to a
 * remote box) becomes a failed result saying what happened.
 */
export async function guard(fn: () => Promise<string | ToolOutput>): Promise<ToolOutput> {
  try {
    const r = await fn();
    return typeof r === 'string' ? { content: r, isError: false } : r;
  } catch (err) {
    if (isToolError(err)) return { content: `Error: ${err.message}`, isError: true };
    if (isH5BoxError(err)) return { content: `Error: ${err.message} (${err.code})`, isError: true };
    const failure = connectionFailure(err);
    if (failure) return { content: failure, isError: true };
    throw err;
  }
}

/** The note on a search that stopped at its time limit (FilesOptions.searchTimeMs), or '' if it did not. */
function stoppedNote(ms: number | undefined, what: string): string {
  return ms === undefined ? '' : `[stopped after ${ms / 1000} s, so ${what}]`;
}

/** Characters of a tool call's arguments and result kept in the audit record. */
const AUDIT_SUMMARY = 1024;

function summary(value: unknown): string {
  const s = typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
  return s.length > AUDIT_SUMMARY ? `${s.slice(0, AUDIT_SUMMARY)}…` : s;
}

/** How a model gets output that was cut. */
const TO_FILE = "to see all of it, run the command again with its output sent to a file (such as `cmd > /tmp/out.txt 2>&1`) and read that in parts (such as `sed -n '1,200p' /tmp/out.txt`)";

function seconds(ms: number): string {
  return `${Math.round(ms / 100) / 10} s`;
}

function size(bytes: number): string {
  return bytes >= 1 << 30 ? `${Math.round((bytes / (1 << 30)) * 10) / 10} GiB` : `${Math.round(bytes / (1 << 20))} MiB`;
}

/** What a limit that took effect did, for the model, so it can adjust the command. */
export function limitNote(hit: LimitHit): string {
  const whose = hit.scope === 'command' ? 'its' : "the box's";
  const times = hit.count > 1 ? ` (${hit.count} times)` : '';
  switch (hit.kind) {
    case 'cpu':
      return `The command was killed: it used more CPU time than ${whose} limit of ${seconds(hit.limit)}.`;
    case 'memory':
      return `The command reached ${whose} memory limit of ${size(hit.limit)}: memory allocations failed with ENOMEM${times}.`;
    case 'processes':
      return `The command reached the box's limit of ${hit.limit} processes: fork failed with EAGAIN${times}.`;
    case 'tasks':
      return `The command reached ${whose} limit of ${hit.limit} processes and threads: starting more failed with EAGAIN${times}.`;
    case 'fs':
      return `The box's file system limit of ${size(hit.limit)} was reached: writes failed with ENOSPC (no space left on device)${times}.`;
    case 'files':
      return `The box's file system limit of ${hit.limit} files and directories was reached: creating more failed with ENOSPC (no space left on device)${times}.`;
  }
}

/** What cancelling a command did, for the model: everything it started was ended (ShellResult.ended). */
export function cancelNote(r: Pick<ShellResult, 'ended'>): string {
  const n = r.ended?.length ?? 0;
  return n ? `The command was cancelled. Everything it started was ended (${n} process${n === 1 ? '' : 'es'}), background jobs included.` : 'The command was cancelled.';
}

/** The file operations the tools use (Files, or its remote counterpart). */
export type FileOps = Pick<Files, 'resolve' | 'readText' | 'read' | 'write' | 'replace' | 'insert' | 'list' | 'info' | 'glob' | 'grep' | 'remove'>;

/** A shell session the tools use (ShellSession, or its remote counterpart). */
export type ShellOps = Pick<ShellSession, 'run' | 'restart' | 'cwd' | 'close'>;

/** Background jobs (Jobs, whose reads are immediate, or its remote counterpart, whose are not). */
export interface JobOps {
  /** `source: 'agent'`: the job's windows are an agent's (Jobs.start). */
  start(command: string, options?: { cwd?: string; env?: Record<string, string>; limits?: CommandLimits; source?: 'agent' }): Promise<JobInfo>;
  read(id: number): JobOutput | Promise<JobOutput>;
  wait(id: number, timeoutMs?: number): Promise<JobOutput>;
  kill(id: number, graceMs?: number): Promise<JobOutput>;
  list(): JobInfo[] | Promise<JobInfo[]>;
  forget(id: number): void | Promise<void>;
  killAll(graceMs?: number): Promise<void>;
}

/**
 * The tools of an agent and their results as text for a model; the
 * adapters (Claude, OpenAI, the generic tools, MCP) take any Toolkit.
 */
export abstract class Toolkit {
  abstract readonly files: FileOps;
  abstract readonly jobs: JobOps;
  /** The box's display, if it has one the tools may use (null: none here, a lite box, or a remote page that does not allow it). */
  readonly display: DisplayOps | null = null;
  private desktopTools: Promise<Desktop> | null = null;
  readonly options: ToolkitOptions;
  /** Names this toolkit's calls in the audit record (`call`: `<id>-<n>`). */
  private readonly callPrefix = Math.random().toString(36).slice(2, 8);
  private calls = 0;
  /** The commands (box command ids) a result came from (describe()). */
  private readonly commandsOf = new WeakMap<object, number[]>();

  constructor(options: ToolkitOptions = {}) {
    this.options = { cwd: '/root', ...options };
  }

  /** The box's kind: 'lite' (docs/lite.md) has no checkpoints and no background processes. */
  get mode(): 'full' | 'lite' {
    return 'full';
  }

  /**
   * Whether the model gets the checkpoint tools: options.checkpoints, and a
   * box that can take them. The adapters offer them and run them only then.
   */
  get offersCheckpoints(): boolean {
    return !!this.options.checkpoints && this.mode !== 'lite';
  }

  /**
   * Adds an event of the agent's own to the box's audit record (a model's
   * turn, say; not one of the kernel's types): directly (AgentToolkit,
   * `source: 'page'`) or across the connection (RemoteToolkit, `source:
   * 'remote'`, at most 50 a second). Resolves with its seq; 0 and nothing
   * recorded if the box keeps no record.
   */
  abstract auditNote(event: { type: string; [field: string]: unknown }): Promise<number>;
  /** Whether the box keeps an audit record. */
  protected abstract get audited(): boolean;

  /**
   * Runs a model's tool call `name` with `args` (the adapters do), recorded in
   * the box's audit record if it keeps one: a `tool` event before, a
   * `tool-end` after with how long it took, whether it failed, the start of
   * its result and the commands it ran (`cmds`, the `cmd` of the box's own
   * events). Arguments and result are cut to 1 KiB.
   */
  async recordCall<T extends object>(name: string, args: unknown, run: () => Promise<T>, outcome: (r: T) => { ok: boolean; result: string; cmds?: number[] } = (r) => this.outcomeOf(r)): Promise<T> {
    if (!this.audited) return run();
    const call = `${this.callPrefix}-${++this.calls}`;
    const note = (event: { type: string; [field: string]: unknown }): void => void this.auditNote(event).catch(() => {});
    note({ type: 'tool', call, name, args: summary(args) });
    const t0 = performance.now();
    try {
      const r = await run();
      const o = outcome(r);
      note({ type: 'tool-end', call, ms: Math.round(performance.now() - t0), ok: o.ok, result: summary(o.result), ...(o.cmds?.length ? { cmds: o.cmds } : {}) });
      return r;
    } catch (err) {
      note({ type: 'tool-end', call, ms: Math.round(performance.now() - t0), ok: false, result: summary(String((err as Error)?.message ?? err)) });
      throw err;
    }
  }

  private outcomeOf(r: object): { ok: boolean; result: string; cmds?: number[] } {
    const out = r as Partial<ToolOutput>;
    return { ok: out.isError !== true, result: String(out.content ?? ''), cmds: this.commandsOf.get(r) };
  }

  /** Notes that `result` came from the commands `cmds` (for recordCall()). */
  protected ranCommands(result: object, cmds: (number | undefined)[]): void {
    const ids = cmds.filter((c): c is number => c !== undefined);
    if (ids.length) this.commandsOf.set(result, ids);
  }

  /** The shell session, started on first use. */
  abstract shell(): Promise<ShellOps>;
  /** Runs a command to completion, as H5Box.exec does. */
  abstract exec(command: string | string[], options: ExecOptions & { encoding: 'buffer' }): Promise<ExecResult<Uint8Array>>;
  abstract exec(command: string | string[], options?: ExecOptions): Promise<ExecResult<string>>;
  /** Ends the shell session and the background jobs. */
  abstract close(): Promise<void>;

  /** Records the box's files as they are now (H5Box.snapshot()), to go back to with rollback(). */
  abstract checkpoint(): Promise<SnapshotInfo>;
  /** Puts the box's files back as checkpoint `id` has them (H5Box.restoreSnapshot()); by default ends every process first. */
  abstract rollback(id: number, options?: RestoreOptions): Promise<RestoreInfo>;
  abstract dropCheckpoint(id: number): Promise<void>;
  abstract checkpoints(): Promise<SnapshotInfo[]>;

  /** The checkpoints the model took, oldest first, with what it called them. */
  private readonly modelCheckpoints = new Map<number, string>();

  private checkpointList(): string {
    const list = [...this.modelCheckpoints].map(([id, label]) => (label ? `${id} (${label})` : `${id}`));
    return list.length ? list.join(', ') : 'none';
  }

  /** The checkpoint tool: records the files for restore_checkpoint, dropping the model's oldest beyond the most it keeps. */
  checkpointTool(label = ''): Promise<ToolOutput> {
    return guard(async () => {
      const info = await this.checkpoint();
      this.modelCheckpoints.set(info.id, label.trim().slice(0, 200));
      const max = Math.max(1, (typeof this.options.checkpoints === 'object' ? this.options.checkpoints.max : undefined) ?? 10);
      const dropped: number[] = [];
      for (const id of this.modelCheckpoints.keys()) {
        if (this.modelCheckpoints.size <= max) break;
        this.modelCheckpoints.delete(id);
        dropped.push(id);
        await this.dropCheckpoint(id).catch(() => {});
      }
      return [
        `Checkpoint ${info.id} saved: the files of the sandbox as they are now (${info.inodes} files and directories; /tmp, /run and mounted directories are not in it, nor running processes).`,
        `restore_checkpoint with id ${info.id} puts them back; it also ends every process in the sandbox.`,
        `Your checkpoints: ${this.checkpointList()}.`,
        ...(dropped.length ? [`Dropped, as at most ${max} are kept: ${dropped.join(', ')}.`] : []),
      ].join('\n');
    });
  }

  /** The restore_checkpoint tool: the model's own checkpoints only. */
  restoreCheckpointTool(id: number): Promise<ToolOutput> {
    return guard(async () => {
      if (!this.modelCheckpoints.has(id)) throw new ToolError(`there is no checkpoint ${id}; yours are: ${this.checkpointList()}`);
      const r = await this.rollback(id);
      const label = this.modelCheckpoints.get(id);
      return [
        r.changed
          ? `The files of the sandbox are back as they were at checkpoint ${id}${label ? ` (${label})` : ''}: ${r.changed} change(s) undone.`
          : `Nothing had changed since checkpoint ${id}${label ? ` (${label})` : ''}.`,
        r.killed.length
          ? `Every process in the sandbox was ended (${r.killed.length}), servers and background jobs included: start again those you need. The shell starts again in its directory, with its exported variables.`
          : 'No process was running.',
        `/tmp, /run and mounted directories were not changed. Your checkpoints are kept: ${this.checkpointList()}.`,
      ].join('\n');
    });
  }

  /** Whether the model gets the desktop tools: options.desktop, and a display to use (Toolkit.display). */
  get offersDesktop(): boolean {
    return !!this.options.desktop && this.display !== null;
  }

  /**
   * The desktop tools' state and text: what the model last saw, which its positions are in. Their code (desktop.ts)
   * is loaded at the first call: dist/agent.desktop.js, next to agent.js (scripts/build.mjs).
   */
  desktop(): Promise<Desktop> {
    const display = this.display;
    if (!display) return Promise.reject(new ToolError('this sandbox has no desktop the tools may use'));
    const kit = this;
    const load = (): Promise<Desktop> =>
      import('./desktop.ts').then(
        ({ Desktop }) =>
          new Desktop(
            {
              display,
              jobs: this.jobs,
              get imageLimits() {
                return kit.readsImages ? kit.imageLimits : null;
              },
              get noImages() {
                return kit.imageLimits ? NO_IMAGES.replace(/: if this is an image.*/, ': screenshots cannot be shown to you. List the windows instead.') : 'This toolkit gives no images (images: false): screenshots cannot be shown to you. List the windows instead.';
              },
              maxChars: this.maxChars,
            },
            typeof this.options.desktop === 'object' ? this.options.desktop : {},
          ),
        (err: unknown) => {
          // The next call tries again.
          this.desktopTools = null;
          throw new Error(`cannot load the desktop tools (${(err as Error)?.message ?? err}): agent.desktop.js goes next to agent.js`);
        },
      );
    this.desktopTools ??= load();
    return this.desktopTools;
  }

  /** What an image given to the model may be at most (options.images), or null if the model is given none. */
  get imageLimits(): ImageLimits | null {
    const o = this.options.images;
    return o === false ? null : { maxSide: o?.maxSide ?? DEFAULT_MAX_SIDE, maxBytes: o?.maxBytes ?? DEFAULT_MAX_BYTES };
  }

  /** Whether the box's side reads images for a model (a remote page may not: an older one, or one with images off). */
  protected get readsImages(): boolean {
    return true;
  }

  /**
   * A file as the read tools give it: its lines (Files.read), or with images
   * on, an image (ImageRead). Where the box's side gives no images, the error
   * on a binary file says an image cannot be shown.
   */
  async readForModel(path: string, options: { offset?: number; limit?: number } = {}): Promise<ReadResult | ImageRead> {
    const image = this.imageLimits;
    if (image && this.readsImages) return this.files.read(path, { ...options, image });
    try {
      return await this.files.read(path, options);
    } catch (err) {
      if (image && isToolError(err) && / is a binary file \(\d+ bytes\)/.test(err.message)) throw new ToolError(`${err.message}. ${NO_IMAGES}`);
      throw err;
    }
  }

  /** An image read as a tool's result: a line on what it is and what of it is attached (and `ignored`), and the image. */
  imageOutput(r: ImageRead, ignored = ''): ToolOutput {
    const { image: file, given } = r;
    const limits = this.imageLimits ?? { maxSide: DEFAULT_MAX_SIDE, maxBytes: DEFAULT_MAX_BYTES };
    const same = given.width === file.width && given.height === file.height && given.mimeType === file.mimeType;
    const type = typeName(given.mimeType);
    let shown: string;
    if (same && file.frames > 1) shown = `Its first frame is attached (${type}, ${given.data.byteLength} bytes).`;
    else if (same && given.data.byteLength === file.bytes) shown = 'The image is attached.';
    else {
      const smaller = given.width <= file.width && given.height <= file.height && given.width * given.height < file.width * file.height;
      const how = smaller ? `scaled down to ${given.width}x${given.height} pixels (${type}, ${given.data.byteLength} bytes)` : `as a ${given.width}x${given.height} ${type} of ${given.data.byteLength} bytes`;
      const over = Math.max(file.width, file.height) > limits.maxSide || file.bytes > limits.maxBytes;
      shown = `${file.frames > 1 ? 'Its first frame is' : 'It is'} attached ${how}${over ? `, to fit within ${limits.maxSide} pixels a side and ${limits.maxBytes} bytes` : ''}.`;
    }
    return { content: [`${r.path}: ${describeImage(file, file.bytes)}.`, shown, ignored].filter(Boolean).join(' '), isError: false, images: [given] };
  }

  /** The box's notes for a model (options.notesPath, default /etc/h5box/agent.md), or ''. */
  notes(): Promise<string> {
    return this.files.readText(this.options.notesPath ?? AGENT_NOTES).then(
      (r) => r.text.trim(),
      () => '',
    );
  }

  protected get maxChars(): number {
    return this.options.maxOutputChars ?? 30000;
  }

  /** Output text for a model: no terminal escapes, binary data named not shown, at most maxOutputChars. */
  modelText(text: string, max = this.maxChars): string {
    const bad = (text.match(/[\u0000\ufffd]/g) ?? []).length;
    if (text.includes('\u0000') || bad > 16 || (text.length > 0 && bad / text.length > 0.05)) {
      return `[binary output, ${text.length} characters, not shown: redirect it to a file and look at it with od -c or xxd]`;
    }
    return clip(plainText(text), max, TO_FILE);
  }

  /**
   * Runs a command in the shell session, as a bash tool does. `writable`: mount points of mounts whose changes
   * need a grant that this command gets (ShellRunOptions.writable): the embedder's to give, never the model's.
   */
  bash(command: string, options: { timeoutMs?: number; restart?: boolean; signal?: AbortSignal; writable?: string[] } = {}): Promise<ToolOutput> {
    return guard(async () => {
      const shell = await this.shell();
      if (options.restart) {
        await shell.restart();
        return 'The shell was restarted: a new one in the first working directory, with nothing of the old one.';
      }
      if (typeof command !== 'string' || command.trim() === '') throw new ToolError('a command is required');
      return this.describe(await shell.run(command, { timeoutMs: options.timeoutMs, signal: options.signal, writable: options.writable }), options.timeoutMs);
    });
  }

  /** A shell result as text: output (stdout and stderr in order), then what else the model should know. */
  describe(r: ShellResult, timeoutMs?: number): ToolOutput {
    const notes: string[] = [];
    if (r.timedOut) notes.push(`The command did not finish within ${seconds(timeoutMs ?? this.options.timeoutMs ?? 120000)} and was interrupted.`);
    if (r.aborted) notes.push(cancelNote(r));
    if (r.exitCode !== null && r.exitCode !== 0) notes.push(`Exit code ${r.exitCode}.`);
    if (r.restarted) notes.push(`Note: ${r.restarted}`);
    if (r.truncated) notes.push(`The output was cut to its start and end; ${TO_FILE}.`);
    // (A remote shell of an older page may not say.)
    const hits = r.limitsHit ?? [];
    for (const hit of hits) notes.push(limitNote(hit));
    for (const failed of r.writeBackErrors ?? []) notes.push(`What the command wrote to ${failed.replace(/: .*/s, '')} could not be saved: ${failed.replace(/^[^:]*: /, '')}`);
    const text = this.modelText(r.output).replace(/\n$/, '');
    const parts = text !== '' ? [text, ...notes] : notes.length ? notes : ['(no output)'];
    const killed = hits.some((h) => h.kind === 'cpu' && h.scope === 'command');
    const out = { content: parts.join('\n'), isError: r.timedOut || r.aborted || r.exitCode === null || killed || !!r.writeBackErrors?.length };
    this.ranCommands(out, [r.cmd]);
    return out;
  }

  // --- files -------------------------------------------------------------------------

  /** Lines of a file numbered as `cat -n` does; `offset` is 1-based. An image (options.images): the image, and a line on it. */
  readFile(path: string, offset?: number, limit?: number): Promise<ToolOutput> {
    return guard(async () => {
      const max = this.options.maxReadLines ?? 2000;
      const r = await this.readForModel(path, { offset, limit: limit ?? max });
      if ('given' in r) return this.imageOutput(r, offset !== undefined || limit !== undefined ? 'offset and limit do not apply to images and were ignored.' : '');
      if (r.totalLines === 0) return `${r.path} is empty.`;
      const end = r.startLine + r.lines.length - 1;
      const body = numberLines(r.lines.map((l) => (l.length > 2000 ? `${l.slice(0, 2000)}... [line cut at 2000 characters]` : l)), r.startLine);
      const more = end < r.totalLines ? `\n[lines ${r.startLine}-${end} of ${r.totalLines}; read on with offset ${end + 1}]` : '';
      return clip(body, this.maxChars, 'read fewer lines at a time (offset and limit)') + more;
    });
  }

  writeFile(path: string, content: string): Promise<ToolOutput> {
    return guard(async () => {
      if (typeof content !== 'string') throw new ToolError('content must be a string');
      const r = await this.files.write(path, content);
      return `${r.created ? 'Created' : 'Wrote'} ${r.path} (${splitLines(content).length} lines, ${r.bytes} bytes).`;
    });
  }

  /** Lines around line `line` of `text`, numbered: what an edit left. */
  private snippet(text: string, line: number, count = 1): string {
    const lines = splitLines(text);
    const from = Math.max(1, line - 4);
    const to = Math.min(lines.length, line + count + 3);
    return numberLines(lines.slice(from - 1, to), from);
  }

  editFile(path: string, oldStr: string, newStr: string, replaceAll = false): Promise<ToolOutput> {
    return guard(async () => {
      if (typeof oldStr !== 'string' || typeof newStr !== 'string') throw new ToolError('old and new strings are required');
      const r = await this.files.replace(path, oldStr, newStr, { replaceAll });
      const what = r.count === 1 ? 'Replaced 1 occurrence' : `Replaced ${r.count} occurrences`;
      return `${what} in ${r.path}. The edited part now reads:\n${this.snippet(r.text, r.line, splitLines(newStr).length)}`;
    });
  }

  insertLines(path: string, after: number, text: string): Promise<ToolOutput> {
    return guard(async () => {
      if (typeof text !== 'string') throw new ToolError('the text to insert is required');
      const r = await this.files.insert(path, after, text);
      return `Inserted ${splitLines(text).length || 1} line(s) after line ${after} of ${r.path}. That part now reads:\n${this.snippet(r.text, after + 1, splitLines(text).length)}`;
    });
  }

  listDir(path = '.', depth = 1, hidden = true): Promise<ToolOutput> {
    return guard(async () => {
      const root = await this.files.resolve(path);
      const entries = await this.files.list(root, { depth, hidden });
      if (entries.length === 0) return `${root} is empty.`;
      const rel = (p: string) => (p.startsWith(`${root}/`) ? p.slice(root.length + 1) : root === '/' ? p.slice(1) : p);
      const lines = entries.map((e) => (e.type === 'directory' ? `${rel(e.path)}/` : e.type === 'file' ? `${rel(e.path)}  (${e.size} bytes)` : `${rel(e.path)}  (${e.type})`));
      return clip(`${root}:\n${lines.join('\n')}`, this.maxChars, 'list a subdirectory, or fewer levels');
    });
  }

  glob(pattern: string, path?: string, options: SearchOptions = {}): Promise<ToolOutput> {
    return guard(async () => {
      const r = await this.files.glob(pattern, { path, ...options });
      const late = stoppedNote(r.stoppedAfterMs, 'the list is incomplete; narrow the pattern or the path');
      if (r.paths.length === 0) return late ? `No files matched ${pattern} before the search stopped.\n${late}` : `No files match ${pattern}.`;
      const notes = [r.truncated ? `[stopped at ${r.paths.length} paths; narrow the pattern]` : '', late];
      return clip([r.paths.join('\n'), ...notes].filter(Boolean).join('\n'), this.maxChars, 'narrow the pattern');
    });
  }

  grep(pattern: string, options: SearchOptions & { path?: string; glob?: string; ignoreCase?: boolean; context?: number; filesOnly?: boolean } = {}): Promise<ToolOutput> {
    return guard(async () => {
      const r = await this.files.grep(pattern, options);
      const late = stoppedNote(r.stoppedAfterMs, 'the results are incomplete; narrow the search (path, glob)');
      if (r.matches.length === 0) return late ? `No matches in the ${r.filesSearched} file(s) searched before the search stopped.\n${late}` : `No matches in ${r.filesSearched} file(s).`;
      let body: string;
      if (options.filesOnly) body = r.files.join('\n');
      else {
        const lines: string[] = [];
        for (const m of r.matches) {
          const cut = (s: string) => (s.length > 500 ? `${s.slice(0, 500)}...` : s);
          m.before?.forEach((t, k) => lines.push(`${m.path}-${m.line - m.before!.length + k}-${cut(t)}`));
          lines.push(`${m.path}:${m.line}:${cut(m.text)}`);
          m.after?.forEach((t, k) => lines.push(`${m.path}-${m.line + 1 + k}-${cut(t)}`));
          if (options.context) lines.push('--');
        }
        body = lines.join('\n');
      }
      const notes = [r.truncated ? `[stopped at ${r.matches.length} matches; narrow the search]` : '', r.skipped ? `[${r.skipped} binary or large file(s) skipped]` : '', late];
      return clip([body, ...notes].filter(Boolean).join('\n'), this.maxChars, 'narrow the search (path, glob) or list only the files');
    });
  }

  /** Applies V4A patch operations, one after another (each one whole or not at all). */
  async applyPatch(ops: PatchOperation[]): Promise<ToolOutput[]> {
    const results: ToolOutput[] = [];
    for (const op of ops) results.push(await guard(() => this.applyOne(op)));
    return results;
  }

  /** Applies a whole V4A patch ("*** Begin Patch" ... "*** End Patch"). */
  applyPatchText(patch: string): Promise<ToolOutput> {
    return guard(async () => {
      const results = await this.applyPatch(parsePatch(patch));
      return { content: results.map((r) => r.content).join('\n'), isError: results.some((r) => r.isError) };
    });
  }

  private async applyOne(op: PatchOperation): Promise<string> {
    const path = await this.files.resolve(op.path);
    switch (op.type) {
      case 'create_file': {
        // As Codex does: a file that is there already is overwritten.
        const r = await this.files.write(path, createFromDiff(op.diff ?? '', path));
        return `${r.created ? 'Created' : 'Overwrote'} ${path}`;
      }
      case 'update_file': {
        const { text } = await this.files.readText(path);
        // A move without changes is a rename.
        const out = op.moveTo && !(op.diff ?? '').trim() ? text : applyUpdate(text, op.diff ?? '', path);
        if (op.moveTo) {
          const to = await this.files.resolve(op.moveTo);
          await this.files.write(to, out);
          if (to !== path) await this.files.remove(path);
          return `Updated ${path} and moved it to ${to}`;
        }
        await this.files.write(path, out);
        return `Updated ${path}`;
      }
      case 'delete_file': {
        const st = await this.files.info(path);
        if (st.type === 'directory') throw new ToolError(`${path} is a directory`);
        await this.files.remove(path);
        return `Deleted ${path}`;
      }
      default:
        throw new ToolError(`unknown patch operation ${(op as { type: string }).type}`);
    }
  }

}

/**
 * The tools, run in a box in this thread's reach (a page's, or one under
 * Node): a full box, or a lite one (docs/lite.md), whose shell is its own
 * (LiteShell) and which has no background jobs or checkpoints.
 */
export class AgentToolkit extends Toolkit {
  readonly box: H5Box | LiteBox;
  readonly files: Files;
  readonly jobs: Jobs;
  override readonly display: DisplayOps | null;
  private session: Promise<ShellOps & { readonly closed: boolean }> | null = null;

  constructor(box: H5Box | LiteBox, options: ToolkitOptions = {}) {
    super(options);
    this.box = box;
    this.files = new Files(box, {
      cwd: () => (this.session ? this.session.then((s) => s.cwd()) : (this.options.cwd ?? '/')),
      searchTimeMs: this.options.searchTimeMs,
      resize: this.options.images ? this.options.images.resize : undefined,
    });
    this.jobs = new Jobs(box, { cwd: this.options.cwd, env: this.options.env, limits: this.options.limits });
    this.display = box.mode === 'lite' ? null : boxDisplay(box, this.options.images ? this.options.images.resize : undefined);
  }

  override get mode(): 'full' | 'lite' {
    return this.box.mode;
  }

  /** The image's notes for a model and the box's host commands that have a description (readAgentNotes). */
  notes(): Promise<string> {
    return readAgentNotes(this.box, this.options.notesPath);
  }

  /** A new shell session in the box, with `options` (ShellSession, or a lite box's LiteShell). */
  openShell(options: ShellOptions): Promise<ShellOps & { readonly closed: boolean }> {
    const box = this.box;
    return box.mode === 'lite' ? Promise.resolve(box.openShell(options)) : ShellSession.start(box, options);
  }

  /** The shell session, started on first use (and again after it was closed). */
  shell(): Promise<ShellOps> {
    // Per stream: stdout and stderr together stay within maxOutputChars.
    const session = (this.session ??= this.openShell({ maxOutputBytes: Math.ceil(this.maxChars / 2), ...this.options }).catch((err) => {
      if (this.session === session) this.session = null;
      throw err;
    }));
    return session.then((s) => {
      if (!s.closed) return s;
      if (this.session === session) this.session = null;
      return this.shell();
    });
  }

  exec(command: string | string[], options: ExecOptions & { encoding: 'buffer' }): Promise<ExecResult<Uint8Array>>;
  exec(command: string | string[], options?: ExecOptions): Promise<ExecResult<string>>;
  exec(command: string | string[], options: ExecOptions = {}): Promise<ExecResult<string | Uint8Array>> {
    return this.box.exec(command, options);
  }

  protected get audited(): boolean {
    return this.box.audit?.enabled === true;
  }

  auditNote(event: { type: string; [field: string]: unknown }): Promise<number> {
    return this.box.audit.note(event);
  }

  async close(): Promise<void> {
    const s = this.session;
    this.session = null;
    await Promise.all([s?.then((sh) => sh.close()).catch(() => {}), this.jobs.killAll()]);
  }

  checkpoint(): Promise<SnapshotInfo> {
    return this.box.snapshot();
  }

  rollback(id: number, options: RestoreOptions = {}): Promise<RestoreInfo> {
    return this.box.restoreSnapshot(id, options);
  }

  dropCheckpoint(id: number): Promise<void> {
    return this.box.dropSnapshot(id);
  }

  checkpoints(): Promise<SnapshotInfo[]> {
    return this.box.listSnapshots();
  }
}
