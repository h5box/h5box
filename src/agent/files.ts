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
import { ToolError, insertAfterLine, looksBinary, replaceExact, splitLines } from './text.ts';
import { DEFAULT_SKIP, VIRTUAL, ordered, walk, type WalkOptions } from './walk.ts';

export interface FilesOptions {
  /** What relative paths are relative to: a directory, or a function giving it (a shell's current one). Default /. */
  cwd?: string | (() => string | Promise<string>);
  /** Largest file read whole, in bytes. Default 16 MiB. */
  maxReadBytes?: number;
}

export interface ReadResult {
  path: string;
  lines: string[];
  /** 1-based number of the first line in `lines`. */
  startLine: number;
  totalLines: number;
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

/** A model's glob pattern for picomatch (GLOB_OPTIONS), or a ToolError if too long. */
function globPattern(pattern: string): string {
  if (pattern.length > MAX_GLOB_LENGTH) throw new ToolError(`the glob pattern is too long: ${pattern.length} characters, at most ${MAX_GLOB_LENGTH}`);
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

  /** Reads a text file whole. */
  async readText(path: string): Promise<{ path: string; text: string }> {
    const abs = await this.resolve(path);
    const st = await this.stat(abs);
    if (st.type === 'directory') throw new ToolError(`${abs} is a directory`);
    const max = this.opts.maxReadBytes ?? 16 << 20;
    if (st.size > max) throw new ToolError(`${abs} is too large to read whole (${st.size} bytes); read parts of it with a command such as sed -n or head`);
    let bytes: Uint8Array;
    try {
      bytes = await this.box.readFile(abs);
    } catch (err) {
      throw fsError(err, abs);
    }
    if (looksBinary(bytes)) throw new ToolError(`${abs} is a binary file (${bytes.byteLength} bytes); inspect it with a command such as od or file`);
    return { path: abs, text: decoder.decode(bytes) };
  }

  /** Lines `offset`..`offset + limit - 1` (1-based) of a text file. */
  async read(path: string, options: { offset?: number; limit?: number } = {}): Promise<ReadResult> {
    const { path: abs, text } = await this.readText(path);
    const all = splitLines(text);
    const start = Math.max(1, Math.floor(options.offset ?? 1));
    if (start > Math.max(1, all.length)) throw new ToolError(`${abs} has ${all.length} lines; line ${start} is past its end`);
    const end = options.limit === undefined ? all.length : Math.min(all.length, start - 1 + Math.max(0, Math.floor(options.limit)));
    return { path: abs, lines: all.slice(start - 1, end), startLine: start, totalLines: all.length };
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
  async glob(pattern: string, options: SearchOptions & { path?: string; limit?: number } = {}): Promise<{ paths: string[]; truncated: boolean }> {
    if (!pattern) throw new ToolError('a glob pattern is required');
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
        if (!isMatch(p)) return true;
        if (paths.length >= limit) return (truncated = true) && false;
        paths.push(p);
        return true;
      },
    );
    return { paths: paths.sort(), truncated };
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
    const root = await this.resolve(options.path ?? '.');
    const top = await this.stat(root);
    const maxMatches = options.maxMatches ?? 200;
    const maxFileBytes = options.maxFileBytes ?? 4 << 20;
    const context = Math.max(0, options.context ?? 0);
    const result: GrepResult = { matches: [], files: [], filesSearched: 0, truncated: false, skipped: 0 };

    const files: string[] = [];
    if (top.type === 'directory') {
      await walk(this.box, root, { hidden: options.hidden, noIgnore: options.noIgnore }, (p, type) => {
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
      if (bytes === null) return true;
      if (bytes === 'skip' || looksBinary(bytes)) {
        result.skipped++;
        if (bytes !== 'skip') result.filesSearched++;
        return true;
      }
      result.filesSearched++;
      const lines = splitLines(decoder.decode(bytes));
      for (let i = 0; i < lines.length; i++) {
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
    return result;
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
