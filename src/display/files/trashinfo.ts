// The trash's own files (docs/desktop.md 回收站): an info file of each thing in it, as the freedesktop.org Trash
// specification 1.0 writes one (files/trash.ts, in desktop.js, writes them), and what the trash holds as a file window
// shows it (window.ts, in desktop.files.js, reads it): each of these scripts has what it uses of this module.

import { BIN, TRASH, plainPath } from '../home.ts';
import { codeOf, isDir, join, nameOf, within, type FileEntry, type Files } from './client.ts';
import type { Item, Trashed } from './model.ts';

/** Where each thing in the trash (BIN) says where it was: its info file, named as it is with SUFFIX. */
export const INFO = `${TRASH}/info`;
export const SUFFIX = '.trashinfo';
/** The most bytes of a name in the trash: with " (100)" (Ops.fresh's last) and SUFFIX, its info file's name is one too (NAME_MAX 255). */
const NAME_BYTES = 255 - ' (100)'.length - SUFFIX.length;
/** How old an info file of nothing is before it is taken for one cut short (and not one whose thing is going in). */
const ORPHAN_MS = 60_000;

const enc = new TextEncoder();
const two = (n: number): string => String(n).padStart(2, '0');

/** An info file: where `path` was (each name percent-encoded, as a URL's), and `when` it went, in local time. */
export function infoText(path: string, when: Date): string {
  const at = `${when.getFullYear()}-${two(when.getMonth() + 1)}-${two(when.getDate())}T${two(when.getHours())}:${two(when.getMinutes())}:${two(when.getSeconds())}`;
  return `[Trash Info]\nPath=${path.split('/').map(encodeURIComponent).join('/')}\nDeletionDate=${at}\n`;
}

/**
 * Where a Path says a thing was: an absolute path as its names say (plainPath: no ".", "..", doubled or trailing
 * slash), no name decoding to a slash or NUL, not in the trash; else null (not known, nowhere to restore to).
 */
function originOf(raw: string): string | null {
  let names: string[];
  try {
    names = raw.split('/').map(decodeURIComponent);
  } catch {
    return null;
  }
  const path = names.join('/');
  if (names.some((n) => n.includes('/') || n.includes('\0')) || path !== plainPath(path) || path === '/' || within(path, TRASH)) return null;
  return path;
}

/** What an info file says: where it was (an absolute path, else not known) and when it went (local time). */
export function parseInfo(text: string): Trashed {
  const out: Trashed = { origin: null, date: null };
  let group = false;
  let path = false;
  for (const line of text.split('\n')) {
    const l = line.trim();
    if (l.startsWith('[')) group = l === '[Trash Info]';
    else if (group && l.startsWith('Path=') && !path) {
      path = true;
      out.origin = originOf(l.slice(5));
    } else if (group && l.startsWith('DeletionDate=') && out.date === null) {
      const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)/.exec(l.slice(13));
      if (m) out.date = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
    }
  }
  return out;
}

/** `name`, cut to so many bytes that its info file's name is one (by whole characters; the extension kept where it can be). */
export function binName(name: string): string {
  if (enc.encode(name).byteLength <= NAME_BYTES) return name;
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : '';
  const chars = Array.from(name.slice(0, name.length - ext.length));
  while (enc.encode(chars.join('') + ext).byteLength > NAME_BYTES) chars.pop();
  return chars.join('') + ext;
}

/** What each info file said, by its name: read again where its size or its time changed. */
export type InfoCache = Map<string, { key: string; said: Trashed }>;

/**
 * What is in the trash, as items: the name each had (its own, where its info does not say), where it was and when it
 * went. An info is a regular file (anything else there is left alone, and says nothing); one of nothing (a put or a
 * removal cut short) is unlinked once it is ORPHAN_MS old: the info directory is listed before the files are, and one
 * that is newer, or of `putting` (the page's own puts under way), may be of a thing going in (written, not in yet), by
 * this page or by another, or by a tool of the box.
 */
export async function readBin(files: Files, putting: ReadonlySet<string>, cache: InfoCache): Promise<Item[]> {
  const all = async (dir: string): Promise<FileEntry[]> => {
    const out: FileEntry[] = [];
    for (let after: string | undefined; ; ) {
      const page = await files.list(dir, after).catch((err) => (codeOf(err) === 'ENOENT' || dir === INFO ? [] : Promise.reject(err)));
      out.push(...page);
      if (page.length < files.page) return out;
      after = page[page.length - 1].name;
    }
  };
  const infos = new Map((await all(INFO)).filter((e) => e.type === 'file' && e.name.endsWith(SUFFIX)).map((e) => [e.name.slice(0, -SUFFIX.length), e]));
  const there = await all(BIN);
  const names = new Set(there.map((e) => e.name));
  const old = Date.now() - ORPHAN_MS; // wall clock: compared with a file's time
  for (const [name, e] of infos) {
    if (names.has(name)) continue;
    infos.delete(name);
    cache.delete(name);
    if (!putting.has(name) && e.mtimeMs < old) await files.unlink(join(INFO, e.name)).catch(() => {});
  }
  const out: Item[] = [];
  for (const e of there.slice(0, files.page)) {
    const info = infos.get(e.name);
    let said: Trashed = { origin: null, date: null };
    if (info) {
      const key = `${info.size} ${info.mtimeMs}`;
      const known = cache.get(e.name);
      if (known?.key === key) said = known.said;
      else {
        said = parseInfo(await files.read(join(INFO, info.name), 0, 64 << 10).then((b) => new TextDecoder('utf-8', { fatal: true }).decode(b)).catch(() => ''));
        cache.set(e.name, { key, said });
      }
    }
    out.push({ path: join(BIN, e.name), name: said.origin ? nameOf(said.origin) : e.name, dir: isDir(e), entry: e, trashed: said });
  }
  return out;
}
