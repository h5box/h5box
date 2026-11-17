// V4A patches, the format of OpenAI's apply_patch tool: a file's new text
// ("+" lines) or its changes as sections of context (" "), removed ("-") and
// added ("+") lines, each section optionally after "@@ <a line to find
// first>". A whole patch wraps such diffs in "*** Begin Patch" / "*** End
// Patch" with "*** Add File: <path>", "*** Update File: <path>" (optionally
// followed by "*** Move to: <path>") and "*** Delete File: <path>".
//
// Written from the published format; where the two public implementations
// differ, it follows the one named (their tests are what tests/unit/agent.test.ts
// checks against, see the comments there):
// - context is looked for after the previous section: exactly, then ignoring
//   trailing whitespace, then surrounding whitespace, then with Unicode
//   punctuation read as ASCII (Codex);
// - "*** End of File" looks for the context at the end of the file first;
// - one "@@ <line>" that is not in the file is passed over (it may be a
//   unified-diff header such as "@@ -1,2 +1,2 @@"); in a stack of several,
//   each must be found, the first may be one already passed (Agents SDK);
// - lines added with no context and no anchor go to the end of the file (Codex);
// - each line keeps its own line ending; added lines take the file's most
//   common one; whether the file ends with a newline is kept (both).

import { ToolError } from './text.ts';

export interface PatchOperation {
  type: 'create_file' | 'update_file' | 'delete_file';
  path: string;
  /** The V4A diff (none for delete_file). */
  diff?: string;
  /** update_file: the path the file moves to. */
  moveTo?: string;
}

interface Line {
  text: string;
  eol: string;
}

interface Chunk {
  /** Index of the first old line the change replaces. */
  at: number;
  del: string[];
  ins: string[];
}

const END_OF_FILE = '*** End of File';

function diffLines(diff: string): string[] {
  const lines = diff.split(/\r?\n/);
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** A text's lines with their endings, and whether it ends with one. */
function linesOf(text: string): { lines: Line[]; finalNewline: boolean } {
  if (text === '') return { lines: [], finalNewline: true };
  const parts = text.split(/(\r\n|\n|\r)/);
  const lines: Line[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) lines.push({ text: parts[i], eol: parts[i + 1] });
  const last = parts[parts.length - 1];
  if (last !== '') lines.push({ text: last, eol: '' });
  return { lines, finalNewline: last === '' };
}

/** The most common line ending ("\n" when tied or none). */
function commonEnding(lines: Line[]): string {
  const count = new Map<string, number>([['\n', 0]]);
  for (const l of lines) if (l.eol) count.set(l.eol, (count.get(l.eol) ?? 0) + 1);
  let best = '\n';
  for (const [eol, n] of count) if (n > count.get(best)!) best = eol;
  return best;
}

/** The text of a new file from a create_file diff (every line starts with "+"). */
export function createFromDiff(diff: string, path = 'the file'): string {
  const lines = diffLines(diff);
  const bad = lines.find((l) => !l.startsWith('+'));
  if (bad !== undefined) throw new ToolError(`Invalid Add File line for ${path} (every line must start with "+"): ${bad}`);
  return lines.length ? lines.map((l) => l.slice(1)).join('\n') + '\n' : '';
}

const PUNCTUATION: [RegExp, string][] = [
  [/[‐-―−]/g, '-'],
  [/[‘’‚‛]/g, "'"],
  [/[“”„‟]/g, '"'],
  [/[  -   　]/g, ' '],
];
/** Ways to compare a line with the patch's, strictest first. */
const NORMS: ((s: string) => string)[] = [
  (s) => s,
  (s) => s.trimEnd(),
  (s) => s.trim(),
  (s) => PUNCTUATION.reduce((t, [re, ascii]) => t.replace(re, ascii), s).trim(),
];

function findLine(lines: string[], target: string, from: number, to = lines.length): number {
  for (const norm of NORMS) {
    const t = norm(target);
    for (let i = from; i < to; i++) if (norm(lines[i]) === t) return i;
  }
  return -1;
}

/** Where `context` occurs at or after `from`; with `eof`, at the end of the file first. */
function findContext(lines: string[], context: string[], from: number, eof: boolean): number {
  const at = (i: number, norm: (s: string) => string) => context.every((c, k) => norm(lines[i + k]) === norm(c));
  if (eof && lines.length >= context.length) {
    for (const norm of NORMS) if (at(lines.length - context.length, norm)) return lines.length - context.length;
  }
  for (const norm of NORMS) {
    for (let i = from; i + context.length <= lines.length; i++) if (at(i, norm)) return i;
  }
  return -1;
}

const isAnchor = (l: string): boolean => l.trim() === '@@' || l.startsWith('@@ ');

/** Applies an update_file diff to a file's text. */
export function applyUpdate(text: string, diff: string, path = 'the file'): string {
  const { lines, finalNewline } = linesOf(text);
  const old = lines.map((l) => l.text);
  const dl = diffLines(diff);
  if (!dl.some((l) => l.trim() !== '')) throw new ToolError(`The diff for ${path} is empty`);
  const chunks: Chunk[] = [];
  let cursor = 0;
  let i = 0;
  for (let n = 0; i < dl.length; n++) {
    // Anchors: "@@ <line>" moves past that line; a bare "@@" only starts a section.
    let count = 0;
    let anchored = false;
    const named: string[] = [];
    for (; i < dl.length && isAnchor(dl[i]); i++, count++) if (dl[i].trim() !== '@@') named.push(dl[i].slice(3));
    if (count === 0 && n > 0) throw new ToolError(`Invalid line in the diff for ${path}: ${dl[i]}`);
    named.forEach((anchor, k) => {
      if (k === 0 && findLine(old, anchor, 0, cursor) >= 0) return (anchored = true);
      const found = findLine(old, anchor, cursor);
      if (found >= 0) {
        cursor = found + 1;
        anchored = true;
      } else if (count > 1) throw new ToolError(`Invalid Anchor in ${path}: no line "${anchor}" after line ${cursor}`);
    });
    // The section: what must be there now (context and removed lines), and the changes.
    const context: string[] = [];
    const changes: Chunk[] = [];
    let del: string[] = [];
    let ins: string[] = [];
    let eof = false;
    const flush = (): void => {
      if (del.length || ins.length) changes.push({ at: context.length - del.length, del, ins });
      del = [];
      ins = [];
    };
    const start = i;
    for (; i < dl.length; i++) {
      const raw = dl[i];
      if (raw.trim() === END_OF_FILE) {
        eof = true;
        i++;
        break;
      }
      if (isAnchor(raw)) break;
      if (raw.startsWith('***')) throw new ToolError(`Invalid line in the diff for ${path}: ${raw}`);
      const line = raw === '' ? ' ' : raw;
      const body = line.slice(1);
      if (line[0] === '+') ins.push(body);
      else if (line[0] === '-') {
        del.push(body);
        context.push(body);
      } else if (line[0] === ' ') {
        flush();
        context.push(body);
      } else throw new ToolError(`Invalid line in the diff for ${path} (it must start with " ", "-" or "+"): ${raw}`);
    }
    flush();
    if (i === start && !eof) throw new ToolError(`Empty section in the diff for ${path}`);
    let at: number;
    if (context.length === 0) at = eof || !anchored ? old.length : cursor;
    else {
      at = findContext(old, context, cursor, eof);
      if (at < 0) throw new ToolError(`Invalid Context in ${path} (after line ${cursor}): these lines are not in the file:\n${context.join('\n')}`);
    }
    for (const c of changes) chunks.push({ ...c, at: c.at + at });
    cursor = at + context.length;
  }

  const eol = commonEnding(lines);
  const out: Line[] = [];
  let pos = 0;
  for (const c of chunks) {
    if (c.at < pos) throw new ToolError(`Overlapping changes in the diff for ${path} at line ${c.at + 1}`);
    out.push(...lines.slice(pos, c.at), ...c.ins.map((t) => ({ text: t, eol })));
    pos = c.at + c.del.length;
  }
  out.push(...lines.slice(pos));
  // A line that was last and is no longer gets an ending; the last keeps the file's way of ending.
  for (let k = 0; k < out.length - 1; k++) if (!out[k].eol) out[k] = { ...out[k], eol };
  if (out.length) out[out.length - 1] = { ...out[out.length - 1], eol: finalNewline ? out[out.length - 1].eol || eol : '' };
  return out.map((l) => l.text + l.eol).join('');
}

/**
 * The operations of a whole patch ("*** Begin Patch" ... "*** End Patch").
 * Markers may have whitespace around them, and the patch may come wrapped in
 * a shell heredoc (<<'EOF' ... EOF).
 */
export function parsePatch(patch: string): PatchOperation[] {
  let lines = patch.trim().split(/\r?\n/);
  if (/^<<\s*(['"]?)EOF\1$/.test(lines[0]?.trim() ?? '') && lines[lines.length - 1]?.trim() === 'EOF') lines = lines.slice(1, -1);
  if (lines[0]?.trim() !== '*** Begin Patch') throw new ToolError('A patch must start with "*** Begin Patch"');
  if (lines[lines.length - 1]?.trim() !== '*** End Patch') throw new ToolError('A patch must end with "*** End Patch"');
  const ops: PatchOperation[] = [];
  let i = 1;
  if (lines[i]?.trim().startsWith('*** Environment ID:')) i++;
  const header = (l: string | undefined) => /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(l?.trim() ?? '');
  while (i < lines.length - 1) {
    const h = header(lines[i]);
    if (!h) throw new ToolError(`Invalid patch line ${i + 1}: ${lines[i]}`);
    const [, kind, path] = h;
    i++;
    const op: PatchOperation = { type: kind === 'Add' ? 'create_file' : kind === 'Update' ? 'update_file' : 'delete_file', path: path.trim() };
    if (kind === 'Update' && lines[i]?.trim().startsWith('*** Move to: ')) op.moveTo = lines[i++].trim().slice(13).trim();
    const body: string[] = [];
    while (i < lines.length - 1 && !header(lines[i])) body.push(lines[i++]);
    if (kind === 'Delete') {
      if (body.some((l) => l.trim() !== '')) throw new ToolError(`A Delete File section takes no lines (${path})`);
    } else {
      op.diff = body.join('\n');
      if (kind === 'Update' && !op.moveTo && !body.some((l) => l.trim() !== '')) throw new ToolError(`The Update File section for ${path} is empty`);
    }
    ops.push(op);
  }
  if (ops.length === 0) throw new ToolError('The patch has no files in it');
  return ops;
}
