// Rewriting a program's source in place, and where that moves its columns.
//
// The runtime compiles a program's code rewritten: dynamic import() and
// import.meta and an ES module's imports and exports (bindings/esm.ts), each
// await (bindings/awaits.ts), the CommonJS wrapper and an ES module's
// prologue in front of the first line. Line numbers must stay the program's,
// so a rewrite never adds or removes a line break (a removed span keeps its
// line breaks). Columns move where text is put in or taken out; each
// rewritten file notes, per line, where its copied stretches and the text put
// in start, so that stack traces give the program's own columns
// (originalColumn, used by stack.ts for both kinds of engine); text put in
// stands for the place it went (or the text it replaced).

export interface Edit {
  start: number;
  end: number;
  text: string;
  /** Optional tie-breaker for insertions at the same `start`: negative closes inner-first, 0 default, positive opens. */
  order?: number;
}

const mapGet = Function.prototype.call.bind(Map.prototype.get) as <K, V>(m: Map<K, V>, k: K) => V | undefined;
const mapSet = Function.prototype.call.bind(Map.prototype.set) as <K, V>(m: Map<K, V>, k: K, v: V) => Map<K, V>;
const mapDelete = Function.prototype.call.bind(Map.prototype.delete) as <K, V>(m: Map<K, V>, k: K) => boolean;
const mapSize = Function.prototype.call.bind(Object.getOwnPropertyDescriptor(Map.prototype, 'size')!.get!) as (m: Map<unknown, unknown>) => number;

/**
 * Per file (its sourceURL), per line (from 1): [generated column, original column, copied] triples (columns from
 * 0) where a stretch starts, in order: copied (1) moves along with the source, put in (0) stands for one column.
 * A line without triples, or a column before its first, is unmoved.
 */
const moved = new Map<string, Map<number, number[]>>();

/** Sorts non-overlapping edits into application order (insertions before replacements at the same offset, then by order). */
export function sortEdits(edits: Edit[]): void {
  edits.sort((a, b) => a.start - b.start || Number(a.end > a.start) - Number(b.end > b.start) || (a.order ?? 0) - (b.order ?? 0));
}

/**
 * `src` with non-overlapping `edits` applied (an insertion before a replacement at the same place; insertions
 * at one place in their order), after `prefix` (no line breaks); notes for `file` where columns moved.
 */
export function applyEdits(src: string, edits: Edit[], prefix = '', file?: string, preSorted = false): string {
  if (edits.length === 0 && !prefix) {
    if (file !== undefined) mapDelete(moved, file);
    return src;
  }
  // Stable: at one place, insertions keep their order, before a replacement there.
  if (!preSorted && edits.length > 1) sortEdits(edits);
  if (file === undefined) {
    let out = prefix;
    let at = 0;
    for (let i = 0; i < edits.length; i++) {
      const e = edits[i];
      if (e.start > at) out += src.slice(at, e.start);
      if (e.text) out += e.text;
      if (e.end > e.start) {
        const nl = src.indexOf('\n', e.start);
        if (nl >= 0 && nl < e.end) out += src.slice(e.start, e.end).replace(/[^\n]+/g, '');
      }
      if (e.end > at) at = e.end;
    }
    if (at < src.length) out += src.slice(at);
    return out;
  }
  const lines = new Map<number, number[]>();
  let out = prefix;
  let col = prefix.length;
  let line = 1;
  let lineStart = 0;
  let at = 0;
  /** Advances the source position to `to`, counting lines; returns the source column there. */
  const seek = (to: number): number => {
    if (to > at) {
      for (let i = src.indexOf('\n', at); i >= 0 && i < to; i = src.indexOf('\n', i + 1)) {
        line++;
        lineStart = i + 1;
      }
      at = to;
    }
    return to - lineStart;
  };
  const note = (origCol: number, copied: number): void => {
    const triples = mapGet(lines, line);
    if (triples) triples.push(col, origCol, copied);
    else if (!copied || col !== origCol) mapSet(lines, line, [col, origCol, copied]);
  };
  const append = (text: string): void => {
    const nl = text.lastIndexOf('\n');
    out += text;
    col = nl < 0 ? col + text.length : text.length - nl - 1;
  };
  const copy = (to: number): void => {
    if (to <= at) return;
    const from = at;
    note(from - lineStart, 1);
    out += src.slice(from, to);
    const prevLine = line;
    seek(to);
    col = line === prevLine ? col + (to - from) : to - lineStart;
  };
  for (let i = 0; i < edits.length; i++) {
    const e = edits[i];
    copy(e.start);
    if (e.text) {
      note(seek(e.start), 0);
      append(e.text);
    }
    if (e.end > e.start) {
      const nl = src.indexOf('\n', e.start);
      seek(e.end);
      if (nl >= 0 && nl < e.end) append(src.slice(e.start, e.end).replace(/[^\n]+/g, ''));
    }
  }
  if (at < src.length) {
    note(at - lineStart, 1);
    out += src.slice(at);
  }
  if (mapSize(lines)) mapSet(moved, file, lines);
  else mapDelete(moved, file);
  return out;
}

/** Notes that `file` was compiled with `length` more characters in front of its first line (a wrapper). */
export function shiftFirstLine(file: string, length: number): void {
  if (length === 0) return;
  const lines = mapGet(moved, file) ?? new Map<number, number[]>();
  const triples = mapGet(lines, 1);
  if (triples) for (let i = 0; i < triples.length; i += 3) triples[i] += length;
  else mapSet(lines, 1, [length, 0, 1]);
  mapSet(moved, file, lines);
}

/** Whether any file's columns moved (stack traces then look each frame up). */
export function anyMoved(): boolean {
  return mapSize(moved) > 0;
}

/** The program's own column (from 1) of what is at `column` (from 1) of `line` in compiled `file`. */
export function originalColumn(file: string | null | undefined, line: number | null, column: number | null): number | null {
  if (!file || line === null || column === null) return column;
  const lines = mapGet(moved, file);
  const triples = lines ? mapGet(lines, line) : undefined;
  if (!triples) return column;
  const c = column - 1;
  let i = triples.length - 3;
  while (i >= 0 && triples[i] > c) i -= 3;
  if (i < 0) return column;
  return triples[i + 1] + (triples[i + 2] ? c - triples[i] : 0) + 1;
}
