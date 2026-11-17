// What the adapters share: one box, a shell session, background jobs and
// file operations, with every result turned into text for a model (exit
// code, what was cut, why something failed).

import type { H5Box } from '../api/h5box.ts';
import { isH5BoxError } from '../api/link.ts';
import { Files, type SearchOptions } from './files.ts';
import { Jobs } from './jobs.ts';
import { applyUpdate, createFromDiff, parsePatch, type PatchOperation } from './patch.ts';
import { ShellSession, type ShellOptions, type ShellResult } from './shell.ts';
import { ToolError, clip, numberLines, plainText, splitLines } from './text.ts';

/** A tool call's result for the model: its text, and whether the call failed. */
export interface ToolOutput {
  content: string;
  isError: boolean;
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
  /** Where the environment notes for the model are. Default /etc/h5box/agent.md. */
  notesPath?: string;
}

/** Where a box's image keeps notes on its environment for a model. */
export const AGENT_NOTES = '/etc/h5box/agent.md';

/** The box's notes for a model (`/etc/h5box/agent.md`), or '' if it has none. */
export async function readAgentNotes(box: H5Box, path = AGENT_NOTES): Promise<string> {
  try {
    return (await box.readFile(path, 'utf-8')).trim();
  } catch {
    return '';
  }
}

/** `systemPrompt` followed by the box's notes for a model, if it has any. */
export async function withAgentNotes(box: H5Box, systemPrompt: string, path = AGENT_NOTES): Promise<string> {
  const notes = await readAgentNotes(box, path);
  return notes ? `${systemPrompt.trimEnd()}\n\n${notes}\n` : systemPrompt;
}

/** Runs a tool body; a ToolError (or a box error) becomes a failed result with its message. */
export async function guard(fn: () => Promise<string | ToolOutput>): Promise<ToolOutput> {
  try {
    const r = await fn();
    return typeof r === 'string' ? { content: r, isError: false } : r;
  } catch (err) {
    if (err instanceof ToolError) return { content: `Error: ${err.message}`, isError: true };
    if (isH5BoxError(err)) return { content: `Error: ${err.message} (${err.code})`, isError: true };
    throw err;
  }
}

/** How a model gets output that was cut. */
const TO_FILE = "to see all of it, run the command again with its output sent to a file (such as `cmd > /tmp/out.txt 2>&1`) and read that in parts (such as `sed -n '1,200p' /tmp/out.txt`)";

function seconds(ms: number): string {
  return `${Math.round(ms / 100) / 10} s`;
}

export class AgentToolkit {
  readonly box: H5Box;
  readonly files: Files;
  readonly jobs: Jobs;
  readonly options: ToolkitOptions;
  private session: Promise<ShellSession> | null = null;

  constructor(box: H5Box, options: ToolkitOptions = {}) {
    this.box = box;
    this.options = { cwd: '/root', ...options };
    this.files = new Files(box, { cwd: () => (this.session ? this.session.then((s) => s.cwd()) : (this.options.cwd ?? '/')) });
    this.jobs = new Jobs(box, { cwd: this.options.cwd, env: this.options.env });
  }

  /** The shell session, started on first use. */
  shell(): Promise<ShellSession> {
    this.session ??= ShellSession.start(this.box, {
      // Per stream: stdout and stderr together stay within maxOutputChars.
      maxOutputBytes: Math.ceil(this.maxChars / 2),
      ...this.options,
    }).catch((err) => {
      this.session = null;
      throw err;
    });
    return this.session;
  }

  private get maxChars(): number {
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

  /** Runs a command in the shell session, as a bash tool does. */
  bash(command: string, options: { timeoutMs?: number; restart?: boolean; signal?: AbortSignal } = {}): Promise<ToolOutput> {
    return guard(async () => {
      const shell = await this.shell();
      if (options.restart) {
        await shell.restart();
        return 'The shell was restarted: a new one in the first working directory, with nothing of the old one.';
      }
      if (typeof command !== 'string' || command.trim() === '') throw new ToolError('a command is required');
      return this.describe(await shell.run(command, { timeoutMs: options.timeoutMs, signal: options.signal }), options.timeoutMs);
    });
  }

  /** A shell result as text: output (stdout and stderr in order), then what else the model should know. */
  describe(r: ShellResult, timeoutMs?: number): ToolOutput {
    const notes: string[] = [];
    if (r.timedOut) notes.push(`The command did not finish within ${seconds(timeoutMs ?? this.options.timeoutMs ?? 120000)} and was interrupted.`);
    if (r.aborted) notes.push('The command was cancelled.');
    if (r.exitCode !== null && r.exitCode !== 0) notes.push(`Exit code ${r.exitCode}.`);
    if (r.restarted) notes.push(`Note: ${r.restarted}`);
    if (r.truncated) notes.push(`The output was cut to its start and end; ${TO_FILE}.`);
    const out = this.modelText(r.output).replace(/\n$/, '');
    const parts = out !== '' ? [out, ...notes] : notes.length ? notes : ['(no output)'];
    return { content: parts.join('\n'), isError: r.timedOut || r.aborted || r.exitCode === null };
  }

  // --- files -------------------------------------------------------------------------

  /** Lines of a file numbered as `cat -n` does; `offset` is 1-based. */
  readFile(path: string, offset?: number, limit?: number): Promise<ToolOutput> {
    return guard(async () => {
      const max = this.options.maxReadLines ?? 2000;
      const r = await this.files.read(path, { offset, limit: limit ?? max });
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
      if (r.paths.length === 0) return `No files match ${pattern}.`;
      return clip(r.paths.join('\n') + (r.truncated ? `\n[stopped at ${r.paths.length} paths; narrow the pattern]` : ''), this.maxChars, 'narrow the pattern');
    });
  }

  grep(pattern: string, options: SearchOptions & { path?: string; glob?: string; ignoreCase?: boolean; context?: number; filesOnly?: boolean } = {}): Promise<ToolOutput> {
    return guard(async () => {
      const r = await this.files.grep(pattern, options);
      if (r.matches.length === 0) return `No matches in ${r.filesSearched} file(s).`;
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
      const notes = [r.truncated ? `[stopped at ${r.matches.length} matches; narrow the search]` : '', r.skipped ? `[${r.skipped} binary or large file(s) skipped]` : ''];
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
          if (to !== path) await this.box.remove(path);
          return `Updated ${path} and moved it to ${to}`;
        }
        await this.files.write(path, out);
        return `Updated ${path}`;
      }
      case 'delete_file': {
        const st = await this.files.info(path);
        if (st.type === 'directory') throw new ToolError(`${path} is a directory`);
        await this.box.remove(path);
        return `Deleted ${path}`;
      }
      default:
        throw new ToolError(`unknown patch operation ${(op as { type: string }).type}`);
    }
  }

  /** Ends the shell session and the background jobs. */
  async close(): Promise<void> {
    const s = this.session;
    this.session = null;
    await Promise.all([s?.then((sh) => sh.close()).catch(() => {}), this.jobs.killAll()]);
  }
}
