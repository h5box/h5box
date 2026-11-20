// File operations for agent tools, on the public API: read a range of lines,
// write, replace a string exactly, insert lines, list, stat, glob, grep.
//
// glob and grep walk the tree here (walk.ts), on the embedder's thread, in
// readdir, stat and readFile calls. The kernel has one thread: a search done
// inside it would hold up every process's system calls for its whole length,
// while each of these calls is short and processes' calls are served in
// between. It also does not depend on what grep or find the box's image has,
// and patterns are JavaScript regular expressions (ripgrep's syntax, near
// enough). What it costs is measured in docs/agent.md.

import type { FileStat, H5Box } from '../api/h5box.ts';
import type { LiteBox } from '../lite/box.ts';
import { isH5BoxError } from '../api/link.ts';
import picomatch from 'picomatch/posix.js';
import { canvasResizer, fitImage, imageInfo, type ImageInfo, type ImageLimits, type ImageType, type Resizer, type ToolImage } from './image.ts';
import { ToolError, insertAfterLine, looksBinary, replaceExact, splitLines } from './text.ts';
import { DEFAULT_SKIP, VIRTUAL, ordered, walk, type WalkOptions } from './walk.ts';

export interface FilesOptions {
  /** What relative paths are relative to: a directory, or a function giving it (a shell's current one). Default /. */
  cwd?: string | (() => string | Promise<string>);
  /** Largest file read whole, in bytes. Default 16 MiB. */
  maxReadBytes?: number;
  /** How long a glob or a grep may walk and match, in ms, before it stops with what it found. Default 10000. */
  searchTimeMs?: number;
  /** Makes an image too large for a model fit (read() with `image`). Default: the browser's (canvasResizer), where there is one. */
  resize?: Resizer;
}

export interface ReadResult {
  path: string;
  lines: string[];
  /** 1-based number of the first line in `lines`. */
  startLine: number;
  totalLines: number;
}

/** What read() gives for an image when asked for one (`image`). */
export interface ImageRead {
  path: string;
  /** The file: its type, size in pixels and bytes, frames (1: still), and `odd`, a JPEG of a kind models may not take. */
  image: Pick<ImageInfo, 'width' | 'height' | 'frames' | 'odd'> & { mimeType: ImageType; bytes: number };
  /** What a model is given of it: the file as it is (an animated GIF's first frame), or a copy made to fit. */
  given: ToolImage;
}

export interface Entry {
  path: string;
  type: FileStat['type'];
  size: number;
}

/** What a search leaves out: see WalkOptions (hidden entries, .gitignore, node_modules). */
export type SearchOptions = Pick<WalkOptions, 'hidden' | 'noIgnore'>;

export interface GrepOptions extends SearchOptions {
  /** File or directory to search. Default: the current directory. */
  path?: string;
  /** Only files whose name (or, with a slash, path below `path`) matches this glob. */
  glob?: string;
  ignoreCase?: boolean;
  /** Lines around each match. */
  context?: number;
  /** Matching lines reported, at most. Default 200. */
  maxMatches?: number;
  /** Larger files are skipped. Default 4 MiB. */
  maxFileBytes?: number;
}

export interface GrepMatch {
  path: string;
  line: number;
  text: string;
  /** Lines before and after, when `context` was asked for. */
  before?: string[];
  after?: string[];
}

export interface GrepResult {
  matches: GrepMatch[];
  /** Files with a match. */
  files: string[];
  filesSearched: number;
  /** Whether the search stopped at maxMatches. */
  truncated: boolean;
  /** Files skipped for being binary or too large. */
  skipped: number;
  /** Set when the search stopped at its time limit (FilesOptions.searchTimeMs, in ms): the results are partial. */
  stoppedAfterMs?: number;
}

export interface GlobResult {
  paths: string[];
  /** Whether the search stopped at its limit of paths. */
  truncated: boolean;
  /** As GrepResult's. */
  stoppedAfterMs?: number;
}

const decoder = new TextDecoder();

/** Longest glob pattern taken, in characters: far past any path a model types (a name is at most 255). */
const MAX_GLOB_LENGTH = 1024;

/**
 * picomatch's options for a model's glob, read as ripgrep reads one (*, **,
 * ?, [...], [!...], {a,b}, backslash escapes). The matching runs on the
 * embedder's thread, and these would backtrack for seconds on a crafted
 * name: extglobs (+(a)+(a)...: GHSA-fc5q-39xc-vjpf), and "+" as a quantifier
 * on a group or a class ({{a,aa}+,c}+b), so "+" is a plain character. ( ) |
 * and " are escaped (globPattern): not a regular expression's group, nor quotes.
 */
const GLOB_OPTIONS = { dot: true, noextglob: true, regex: false, posix: true } as const;

/**
 * What a glob may have, so that one match takes at most about 20 ms on any
 * path a box's programs can make (names of 255 characters, paths of 4096;
 * measured in docs/agent.md): repeating wildcards, and the ways braces
 * before a wildcard can match the same text, times 4 for each repeating one.
 */
const MAX_GLOB_REPEATS = 2;
const MAX_GLOB_WAYS = 16;

/**
 * The shape of a glob that makes picomatch's regular expression backtrack:
 * `repeats`, each run of two or more "*" and each "*" after the first in a
 * path segment (one "*" in a segment matches one way); `ways`, how many ways
 * the braces with a wildcard after them can match the same text and go on
 * (each such way tries the rest again): {a,aa}* two, {*.ts,x*} two, but
 * {test,tests}/ one, as the "/" after the braces tells the two apart.
 */
export function globShape(pattern: string): { repeats: number; ways: number } {
  let repeats = 0;
  let stars = 0;
  let lastWildcard = -1;
  const open: number[][] = [];
  const groups: number[][] = [];
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '\\') i++;
    else if (c === '[') {
      const end = classEnd(pattern, i);
      if (end > 0) [lastWildcard, i] = [i, end];
    } else if (c === '?') lastWildcard = i;
    else if (c === '*') {
      let end = i;
      while (pattern[end + 1] === '*') end++;
      if (end > i || ++stars > 1) repeats++;
      lastWildcard = i = end;
    } else if (c === '/') stars = 0;
    else if (c === '{') open.push([i]);
    else if (c === ',' && open.length) open[open.length - 1].push(i);
    else if (c === '}' && open.length) {
      const cuts = open.pop()!;
      if (cuts.length > 1) groups.push([...cuts, i]);
    }
  }
  let ways = 1;
  for (const cuts of groups) if (cuts[cuts.length - 1] < lastWildcard) ways *= overlap(pattern, cuts);
  return { repeats, ways };
}

/** The index of the "]" ending a class that starts at `i`, or -1 if none does (the "[" is then a plain one). */
function classEnd(p: string, i: number): number {
  let j = i + 1;
  if (p[j] === '!' || p[j] === '^') j++;
  if (p[j] === ']') j++;
  for (; j < p.length; j++) {
    if (p[j] === '\\') j++;
    else if (p[j] === ']') return j;
  }
  return -1;
}

/** Of a brace group's alternatives (between the cuts: "{", the commas, "}"), the most that match at one place. */
function overlap(p: string, cuts: number[]): number {
  const branches = cuts.slice(1).map((end, k) => p.slice(cuts[k] + 1, end));
  if (branches.some((b) => /[*?[{]/.test(b.replace(/\\[\s\S]/g, '')))) return branches.length;
  const plain = branches.map((b) => b.replace(/\\([\s\S])/g, '$1'));
  // A character right after the group (not a wildcard, nor braces): where a shorter alternative
  // is followed by it, a longer one goes on alike only if it has that character there ({a,ab}/ do not).
  const end = cuts[cuts.length - 1];
  const next = p[end + 1] === '\\' ? p[end + 2] : /^[^*?[{},]$/.test(p[end + 1] ?? '') ? p[end + 1] : undefined;
  return Math.max(...plain.map((b) => plain.filter((c) => b.startsWith(c) && (next === undefined || c.length === b.length || b[c.length] === next)).length));
}

/** A model's glob pattern for picomatch (GLOB_OPTIONS), or a ToolError if it is too long or too costly to match. */
function globPattern(pattern: string): string {
  if (pattern.length > MAX_GLOB_LENGTH) throw new ToolError(`the glob pattern is too long: ${pattern.length} characters, at most ${MAX_GLOB_LENGTH}`);
  const { repeats, ways } = globShape(pattern);
  if (repeats > MAX_GLOB_REPEATS) {
    throw new ToolError(
      `the glob pattern has ${repeats} repeating wildcards, at most ${MAX_GLOB_REPEATS} are taken (each **, and each * after ` +
        'the first in a path segment, counts one): split it into simpler patterns, or search a narrower path',
    );
  }
  if (ways * 4 ** repeats > MAX_GLOB_WAYS) {
    throw new ToolError(
      `the glob pattern's braces can match the same text ${ways} ways before a wildcard (alternatives that fit the same ` +
        'text and are followed alike, as {a,aa}* or {*.ts,x*}; {test,tests}/ is fine, the "/" tells them apart), and with ' +
        `${repeats} repeating wildcard(s) at most ${MAX_GLOB_WAYS / 4 ** repeats} can: drop the overlapping alternatives, or split the pattern`,
    );
  }
  return pattern.replace(/\\[\s\S]|[()|"]/g, (m) => (m.length > 1 ? m : `\\${m}`));
}

/**
 * A glob pattern relative to `base` made absolute, and where walking it
 * starts: the longest leading part without wildcards (the whole path when
 * it has none, isGlob false). `base` is a path, all of it taken literally.
 */
export function absoluteGlob(pattern: string, base: string): { glob: string; root: string; isGlob: boolean } {
  const rel = globPattern(pattern);
  const glob = rel.startsWith('/') ? rel : `${base === '/' ? '' : base.replace(/[\\*?[\]{}()|"]/g, '\\$&')}/${rel}`;
  const scan = picomatch.scan(glob, { unescape: true });
  return { glob, root: resolvePath('/', scan.base || '/'), isGlob: scan.isGlob };
}

/** Joins and normalizes a path against `cwd` (no symlinks resolved). */
export function resolvePath(cwd: string, path: string): string {
  const parts: string[] = [];
  for (const p of (path.startsWith('/') ? path : `${cwd}/${path}`).split('/')) {
    if (p === '' || p === '.') continue;
    if (p === '..') parts.pop();
    else parts.push(p);
  }
  return `/${parts.join('/')}`;
}

export class Files {
  readonly box: H5Box | LiteBox;
  private readonly opts: FilesOptions;

  constructor(box: H5Box | LiteBox, options: FilesOptions = {}) {
    this.box = box;
    this.opts = options;
  }

  async cwd(): Promise<string> {
    const c = this.opts.cwd;
    return typeof c === 'function' ? await c() : (c ?? '/');
  }

  async resolve(path: string): Promise<string> {
    if (typeof path !== 'string' || path === '') throw new ToolError('a path is required');
    return resolvePath(await this.cwd(), path);
  }

  private async stat(path: string): Promise<FileStat> {
    try {
      return await this.box.stat(path);
    } catch (err) {
      throw fsError(err, path);
    }
  }

  /** A file's bytes, whole: not a directory, nor larger than maxReadBytes. */
  private async bytes(path: string): Promise<{ path: string; bytes: Uint8Array }> {
    const abs = await this.resolve(path);
    const st = await this.stat(abs);
    if (st.type === 'directory') throw new ToolError(`${abs} is a directory`);
    const max = this.opts.maxReadBytes ?? 16 << 20;
    if (st.size > max) throw new ToolError(`${abs} is too large to read whole (${st.size} bytes); read parts of it with a command such as sed -n or head`);
    try {
      return { path: abs, bytes: await this.box.readFile(abs) };
    } catch (err) {
      throw fsError(err, abs);
    }
  }

  private text(abs: string, bytes: Uint8Array): string {
    if (looksBinary(bytes)) throw new ToolError(`${abs} is a binary file (${bytes.byteLength} bytes); inspect it with a command such as od or file`);
    return decoder.decode(bytes);
  }

  /** Reads a text file whole. */
  async readText(path: string): Promise<{ path: string; text: string }> {
    const { path: abs, bytes } = await this.bytes(path);
    return { path: abs, text: this.text(abs, bytes) };
  }

  /**
   * Lines `offset`..`offset + limit - 1` (1-based) of a text file. With
   * `image`, a PNG, JPEG, WebP or GIF image (told by its first bytes) is read
   * as one for a model instead, made to fit those limits (ImageRead).
   */
  read(path: string, options?: { offset?: number; limit?: number }): Promise<ReadResult>;
  read(path: string, options: { offset?: number; limit?: number; image?: ImageLimits }): Promise<ReadResult | ImageRead>;
  async read(path: string, options: { offset?: number; limit?: number; image?: ImageLimits } = {}): Promise<ReadResult | ImageRead> {
    const { path: abs, bytes } = await this.bytes(path);
    const image = options.image ? await this.image(abs, bytes, options.image) : null;
    if (image) return image;
    const all = splitLines(this.text(abs, bytes));
    const start = Math.max(1, Math.floor(options.offset ?? 1));
    if (start > Math.max(1, all.length)) throw new ToolError(`${abs} has ${all.length} lines; line ${start} is past its end`);
    const end = options.limit === undefined ? all.length : Math.min(all.length, start - 1 + Math.max(0, Math.floor(options.limit)));
    return { path: abs, lines: all.slice(start - 1, end), startLine: start, totalLines: all.length };
  }

  /** The image in `bytes`, made to fit `limits`; null if they are not one. */
  private async image(abs: string, bytes: Uint8Array, limits: ImageLimits): Promise<ImageRead | null> {
    let info: ImageInfo | null;
    try {
      info = imageInfo(bytes);
    } catch (err) {
      // Text may start as a GIF or a WebP does ("GIF89a is ..."): it is read as text, as it was.
      if (!looksBinary(bytes)) return null;
      throw new ToolError(`${abs} ${(err as Error).message}; check it with a command such as file`);
    }
    if (!info) return null;
    const given = await fitImage(abs, bytes, info, limits, this.opts.resize ?? canvasResizer());
    const { mimeType, width, height, frames, odd } = info;
    return { path: abs, image: { mimeType, width, height, bytes: bytes.byteLength, frames, ...(odd ? { odd } : {}) }, given };
  }

  /** Writes a file whole, creating missing directories. */
  async write(path: string, content: string): Promise<{ path: string; created: boolean; bytes: number }> {
    const abs = await this.resolve(path);
    const existed = await this.box.exists(abs);
    if (existed && (await this.stat(abs)).type === 'directory') throw new ToolError(`${abs} is a directory`);
    const bytes = new TextEncoder().encode(content);
    try {
      await this.box.writeFile(abs, bytes);
    } catch (err) {
      throw fsError(err, abs);
    }
    return { path: abs, created: !existed, bytes: bytes.byteLength };
  }

  /** Replaces `oldStr` by `newStr` (exactly once, unless replaceAll). */
  async replace(path: string, oldStr: string, newStr: string, options: { replaceAll?: boolean } = {}): Promise<{ path: string; count: number; line: number; text: string }> {
    const { path: abs, text } = await this.readText(path);
    if (oldStr === newStr) throw new ToolError('old_str and new_str are the same: nothing to change');
    const r = replaceExact(text, oldStr, newStr, { replaceAll: options.replaceAll, path: abs });
    await this.write(abs, r.text);
    return { path: abs, count: r.count, line: r.line, text: r.text };
  }

  /** Inserts text after line `after` (0: at the start). */
  async insert(path: string, after: number, text: string): Promise<{ path: string; text: string }> {
    const { path: abs, text: old } = await this.readText(path);
    const out = insertAfterLine(old, after, text, abs);
    await this.write(abs, out);
    return { path: abs, text: out };
  }

  /** Entries of a directory, `depth` levels down (1: its own). */
  async list(path: string, options: { depth?: number; hidden?: boolean } = {}): Promise<Entry[]> {
    const abs = await this.resolve(path);
    const st = await this.stat(abs);
    if (st.type !== 'directory') return [{ path: abs, type: st.type, size: st.size }];
    const out: Entry[] = [];
    const depth = Math.max(1, options.depth ?? 1);
    const descend = async (dir: string, level: number): Promise<void> => {
      const entries = await this.entries(dir);
      for (const e of entries) {
        if (!options.hidden && e.name.startsWith('.')) continue;
        const p = dir === '/' ? `/${e.name}` : `${dir}/${e.name}`;
        const size = e.type === 'file' ? await this.box.stat(p).then((s) => s.size, () => 0) : 0;
        out.push({ path: p, type: e.type, size });
        if (e.type === 'directory' && level < depth && !VIRTUAL.has(p)) await descend(p, level + 1);
      }
    };
    await descend(abs, 1);
    return out;
  }

  /** Removes a file, or a directory (with what is in it if `recursive`). */
  async remove(path: string, options: { recursive?: boolean } = {}): Promise<{ path: string }> {
    const abs = await this.resolve(path);
    try {
      await this.box.remove(abs, options);
    } catch (err) {
      throw fsError(err, abs);
    }
    return { path: abs };
  }

  /** Stat of a path (symbolic links followed). */
  async info(path: string): Promise<FileStat & { path: string }> {
    const abs = await this.resolve(path);
    return { path: abs, ...(await this.stat(abs)) };
  }

  private async entries(dir: string): Promise<{ name: string; type: FileStat['type'] }[]> {
    try {
      return (await this.box.readDirectory(dir)).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    } catch (err) {
      throw fsError(err, dir);
    }
  }

  /**
   * Paths matching a glob pattern (relative ones against `path`, else the
   * current directory), sorted. A pattern that names hidden entries or
   * node_modules (".github/**", "node_modules/x/**") walks into them.
   */
  async glob(pattern: string, options: SearchOptions & { path?: string; limit?: number } = {}): Promise<GlobResult> {
    if (!pattern) throw new ToolError('a glob pattern is required');
    const time = this.searchTime();
    const { glob, root, isGlob } = absoluteGlob(pattern, await this.resolve(options.path ?? '.'));
    const paths: string[] = [];
    if (!isGlob) {
      if (await this.box.exists(root)) paths.push(root);
      return { paths, truncated: false };
    }
    if (!(await this.box.exists(root))) return { paths, truncated: false };
    const isMatch = picomatch(glob, GLOB_OPTIONS);
    const limit = options.limit ?? 1000;
    let truncated = false;
    const named = (name: string) => new RegExp(`(^|/)${name.replace('.', '\\.')}(/|$)`).test(pattern);
    await walk(
      this.box,
      root,
      {
        hidden: options.hidden || /(^|\/)\.[^./]/.test(pattern),
        noIgnore: options.noIgnore,
        skip: new Set([...(options.noIgnore ? ['.git'] : DEFAULT_SKIP)].filter((n) => !named(n))),
      },
      (p) => {
        if (time.up()) return false;
        if (!isMatch(p)) return true;
        if (paths.length >= limit) return (truncated = true) && false;
        paths.push(p);
        return true;
      },
    );
    return { paths: paths.sort(), truncated, ...time.stopped() };
  }

  /** A search's time limit (FilesOptions.searchTimeMs), on the monotonic clock: up() once it is past. */
  private searchTime(): { up: () => boolean; stopped: () => { stoppedAfterMs?: number } } {
    const ms = this.opts.searchTimeMs ?? 10000;
    const end = performance.now() + ms;
    let late = false;
    return { up: () => late || (late = performance.now() >= end), stopped: () => (late ? { stoppedAfterMs: ms } : {}) };
  }

  /** Lines matching a regular expression in a file or below a directory. */
  async grep(pattern: string, options: GrepOptions = {}): Promise<GrepResult> {
    let re: RegExp;
    try {
      re = new RegExp(pattern, options.ignoreCase ? 'i' : '');
    } catch (err) {
      throw new ToolError(`invalid regular expression: ${(err as Error).message}`);
    }
    const filter = options.glob ? picomatch(globPattern(options.glob), { ...GLOB_OPTIONS, basename: !options.glob.includes('/') }) : null;
    const time = this.searchTime();
    const root = await this.resolve(options.path ?? '.');
    const top = await this.stat(root);
    const maxMatches = options.maxMatches ?? 200;
    const maxFileBytes = options.maxFileBytes ?? 4 << 20;
    const context = Math.max(0, options.context ?? 0);
    const result: GrepResult = { matches: [], files: [], filesSearched: 0, truncated: false, skipped: 0 };

    const files: string[] = [];
    if (top.type === 'directory') {
      await walk(this.box, root, { hidden: options.hidden, noIgnore: options.noIgnore }, (p, type) => {
        if (time.up()) return false;
        if (type === 'file' && (!filter || filter(p.slice(root === '/' ? 1 : root.length + 1)))) files.push(p);
      });
    } else files.push(root);

    // Several files are read at once; their matches are taken in order.
    const load = async (path: string): Promise<Uint8Array | 'skip' | null> => {
      const st = await this.box.stat(path).catch(() => null);
      if (!st || st.type !== 'file') return null;
      if (st.size > maxFileBytes) return 'skip';
      return this.box.readFile(path).catch(() => null);
    };
    await ordered(files, 16, load, (bytes, path) => {
      if (time.up()) return false;
      if (bytes === null) return true;
      if (bytes === 'skip' || looksBinary(bytes)) {
        result.skipped++;
        if (bytes !== 'skip') result.filesSearched++;
        return true;
      }
      result.filesSearched++;
      const lines = splitLines(decoder.decode(bytes));
      for (let i = 0; i < lines.length; i++) {
        if ((i & 255) === 255 && time.up()) return false;
        if (!re.test(lines[i])) continue;
        if (result.matches.length >= maxMatches) {
          result.truncated = true;
          return false;
        }
        if (result.files[result.files.length - 1] !== path) result.files.push(path);
        const m: GrepMatch = { path, line: i + 1, text: lines[i] };
        if (context) {
          m.before = lines.slice(Math.max(0, i - context), i);
          m.after = lines.slice(i + 1, i + 1 + context);
        }
        result.matches.push(m);
      }
      return true;
    });
    return { ...result, ...time.stopped() };
  }
}

/** A filesystem error, worded for a model. */
function fsError(err: unknown, path: string): Error {
  if (err instanceof ToolError) return err;
  if (isH5BoxError(err)) {
    const what: Record<string, string> = {
      ENOENT: 'no such file or directory',
      EACCES: 'permission denied',
      EISDIR: 'is a directory',
      ENOTDIR: 'a part of the path is not a directory',
      EROFS: 'read-only filesystem',
    };
    return new ToolError(`${path}: ${what[err.code] ?? err.message}`);
  }
  return err instanceof Error ? err : new Error(String(err));
}
