// Pure text helpers of the agent tools: quoting for the shell, numbered
// lines, exact replacement and insertion, and making output fit for a model.

/** An error whose message is meant for the model (the tool call failed, and why). */
export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolError';
  }
}

/** Whether `err` is a ToolError, also one made by another copy of this code (dist/agent.js and the sources). */
export function isToolError(err: unknown): err is ToolError {
  return err instanceof ToolError || (err instanceof Error && err.name === 'ToolError');
}

/** Quotes `s` as one word for a POSIX shell. */
export function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Lines of a text; a final newline does not start another line. */
export function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Lines numbered as `cat -n` numbers them, the first being `first`. */
export function numberLines(lines: string[], first = 1): string {
  return lines.map((line, i) => `${String(first + i).padStart(6)}\t${line}`).join('\n');
}

/** 1-based line of the character at `index`. */
export function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = text.indexOf('\n'); i >= 0 && i < index; i = text.indexOf('\n', i + 1)) line++;
  return line;
}

/** Offsets of every occurrence of `needle` (not overlapping). */
export function occurrences(text: string, needle: string): number[] {
  const at: number[] = [];
  if (needle === '') return at;
  for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + needle.length)) at.push(i);
  return at;
}

/**
 * Replaces `oldStr` with `newStr`: it must occur exactly once unless
 * `replaceAll`. The error says whether it was missing or where it occurs.
 */
export function replaceExact(
  text: string,
  oldStr: string,
  newStr: string,
  options: { replaceAll?: boolean; path?: string } = {},
): { text: string; count: number; line: number } {
  const where = options.path ? ` in ${options.path}` : '';
  if (oldStr === '') throw new ToolError(`old_str must not be empty${where}`);
  const at = occurrences(text, oldStr);
  if (at.length === 0) {
    const hint = text.includes(oldStr.trim()) ? ' (it does with different leading or trailing whitespace)' : '';
    throw new ToolError(`No match: old_str does not occur${where}${hint}. It must match exactly, whitespace and indentation included.`);
  }
  if (at.length > 1 && !options.replaceAll) {
    const lines = at.slice(0, 20).map((i) => lineAt(text, i));
    throw new ToolError(
      `Found ${at.length} matches of old_str${where} (at lines ${lines.join(', ')}${at.length > 20 ? ', ...' : ''}). ` +
        'Include more surrounding text to make it unique, or replace all of them.',
    );
  }
  let out = '';
  let last = 0;
  for (const i of at) {
    out += text.slice(last, i) + newStr;
    last = i + oldStr.length;
  }
  return { text: out + text.slice(last), count: at.length, line: lineAt(text, at[0]) };
}

/** Inserts `insert` after line `after` (0: at the start). */
export function insertAfterLine(text: string, after: number, insert: string, path?: string): string {
  const lines = splitLines(text);
  if (!Number.isInteger(after) || after < 0 || after > lines.length) {
    throw new ToolError(`insert_line ${after} is out of range${path ? ` for ${path}` : ''}: it has ${lines.length} lines (0 inserts at the start).`);
  }
  const added = splitLines(insert);
  if (insert !== '' && added.length === 0) added.push('');
  lines.splice(after, 0, ...added);
  const finalNewline = text === '' || text.endsWith('\n');
  return lines.join('\n') + (finalNewline && lines.length ? '\n' : '');
}

/** Whether bytes look like binary data rather than text. */
export function looksBinary(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.byteLength, 8192);
  let odd = 0;
  for (let i = 0; i < n; i++) {
    const c = bytes[i];
    if (c === 0) return true;
    if (c < 9 || (c > 13 && c < 32 && c !== 27)) odd++;
  }
  return n > 0 && odd / n > 0.1;
}

// CSI and OSC sequences, and lone escapes: colors and cursor movement mean nothing to a model.
const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

/** Text without terminal escape sequences, with \r\n as \n and a lone \r (progress bars) keeping only what it last drew. */
export function plainText(text: string): string {
  return text
    .replace(ANSI, '')
    .replace(/\r+\n/g, '\n')
    .split('\n')
    .map((line) => {
      const l = line.replace(/\r+$/, '');
      return l.slice(l.lastIndexOf('\r') + 1);
    })
    .join('\n');
}

/** At most `max` characters of `text`: its start and end, with a line saying what was left out (and `hint`: how to get it). */
export function clip(text: string, max: number, hint?: string): string {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  const head = text.slice(0, half);
  const tail = text.slice(text.length - half);
  return `${head}\n[... ${text.length - 2 * half} characters omitted${hint ? `; ${hint}` : ''} ...]\n${tail}`;
}
