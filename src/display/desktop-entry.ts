// Desktop entries, as freedesktop's Desktop Entry Specification 1.5 has them (docs/desktop.md lists the keys read):
// the [Desktop Entry] group of a file, its values unescaped, localized keys looked up by language, and the Exec key
// split into arguments and its field codes filled in. Pure: no files, no processes.

import { fileUri } from './home.ts';

/** A failure with its errno, as the display's (DisplayError, which this module does not load). */
export const failure = (errno: number, message: string): Error => Object.assign(new Error(message), { errno });
export const ENOENT = 2;
export const EINVAL = 22;

/** The keys of an entry's [Desktop Entry] group, as written ("Name", "Name[zh_CN]"), values not yet unescaped. */
export type Keys = Map<string, string>;

const KEY = /^([A-Za-z0-9-]+)(\[[^\]=]+\])?$/;

/**
 * The [Desktop Entry] group of a desktop entry's text: it must be the first group (comments and blank lines may come
 * before it); later groups (actions) are not read. Throws, saying why, where the text is no desktop entry.
 */
export function parseEntry(text: string): Keys {
  const keys: Keys = new Map();
  let group: string | null = null;
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const t = line.trimStart();
    if (t === '' || t.startsWith('#')) continue;
    if (t.startsWith('[')) {
      if (group !== null) break;
      if (!/^\[[^[\]\x00-\x1f]+\]\s*$/.test(t)) throw new Error(`a bad group header: ${t.slice(0, 60)}`);
      group = t.slice(1, t.lastIndexOf(']'));
      if (group !== 'Desktop Entry') throw new Error(`the first group is [${group.slice(0, 60)}], not [Desktop Entry]`);
      continue;
    }
    if (group === null) throw new Error('a key before any group');
    const eq = t.indexOf('=');
    const key = eq < 0 ? '' : t.slice(0, eq).trimEnd();
    if (!KEY.test(key)) throw new Error(`not a key = value line: ${t.slice(0, 60)}`);
    // As GLib's key files: a later key of the same name wins.
    keys.set(key, t.slice(eq + 1).trimStart());
  }
  if (group === null) throw new Error('no [Desktop Entry] group');
  return keys;
}

/** A value of type string or localestring, its escapes undone (\s \n \t \r \\; another backslash stays). */
export function unescape(v: string): string {
  return v.replace(/\\([sntr\\])/g, (_, c: string) => ({ s: ' ', n: '\n', t: '\t', r: '\r', '\\': '\\' })[c]!);
}

/** A list value (`a;b;c;`): split at the semicolons not escaped (`\;`), each element unescaped; no empty last one. */
export function list(v: string | undefined): string[] {
  if (!v) return [];
  const out: string[] = [];
  let cur = '';
  for (let i = 0; i < v.length; i++) {
    if (v[i] === '\\' && v[i + 1] === ';') {
      cur += ';';
      i++;
    } else if (v[i] === ';') {
      out.push(unescape(cur));
      cur = '';
    } else if (v[i] === '\\' && i + 1 < v.length) {
      cur += v[i] + v[++i];
    } else cur += v[i];
  }
  if (cur !== '') out.push(unescape(cur));
  return out;
}

/** A boolean value: true, or 1 (as GLib reads it). */
export const truth = (v: string | undefined): boolean => v === 'true' || v === '1';

/**
 * The suffixes of localized keys to try for language `lang` (BCP 47 'zh-Hans-CN', or POSIX 'zh_CN.UTF-8@mod'), most
 * specific first, as the specification orders them: lang_COUNTRY@MODIFIER, lang_COUNTRY, lang@MODIFIER, lang. A
 * script subtag is left out (the specification has none). None for no language, C or POSIX.
 */
export function locales(lang: string | undefined): string[] {
  if (!lang) return [];
  const at = lang.indexOf('@');
  const mod = at >= 0 ? lang.slice(at + 1) : '';
  const parts = (at >= 0 ? lang.slice(0, at) : lang).split('.')[0].split(/[-_]/);
  const l = parts[0].toLowerCase();
  if (!/^[a-z]{2,8}$/.test(l) || l === 'posix') return [];
  const country = parts.slice(1).find((p) => /^([A-Za-z]{2}|\d{3})$/.test(p))?.toUpperCase();
  const out: string[] = [];
  if (country && mod) out.push(`${l}_${country}@${mod}`);
  if (country) out.push(`${l}_${country}`);
  if (mod) out.push(`${l}@${mod}`);
  out.push(l);
  return out;
}

/**
 * A POSIX UTF-8 locale (`ll[_CC].UTF-8`, or `C.UTF-8`, never with `@modifier`) for language `tag` (BCP 47, as
 * `navigator.language`, or POSIX):
 * 1. Empty, `C`, `POSIX`, `und`, or a tag `Intl.Locale` rejects gives `C.UTF-8`.
 * 2. A POSIX locale (`ll_CC[.codeset][@mod]`) keeps `ll_CC`, sets codeset to `UTF-8`, and drops `@mod`.
 * 3. BCP 47 uses `new Intl.Locale(tag).maximize()` for language and region; a non-2-letter region (such as `419`) is
 *    replaced with `new Intl.Locale(language).maximize().region` (extensions and script subtags do not appear in the
 *    result and only influence the region via `maximize()`).
 * 4. Anything not matching `^[a-z]{2,3}(_[A-Z]{2})?\.UTF-8$` falls back to `C.UTF-8`.
 */
export function posixLocale(tag: string | undefined): string {
  const t = tag?.trim();
  if (!t || /^(C|POSIX)(?:\.[^@]*)?(?:@.*)?$/.test(t)) return 'C.UTF-8';
  const posix = /^([a-z]{2,3}_[A-Z]{2})(?:\.[^@]*)?(?:@.*)?$/.exec(t);
  if (posix) return `${posix[1]}.UTF-8`;
  try {
    const parsed = new Intl.Locale(t);
    if (!parsed.language || parsed.language === 'und') return 'C.UTF-8';
    const max = parsed.maximize();
    const lang = max.language;
    let region = max.region;
    if (!region || !/^[A-Z]{2}$/.test(region)) {
      const r = new Intl.Locale(lang).maximize().region;
      region = r && /^[A-Z]{2}$/.test(r) ? r : undefined;
    }
    const out = region ? `${lang}_${region}.UTF-8` : `${lang}.UTF-8`;
    return /^[a-z]{2,3}(_[A-Z]{2})?\.UTF-8$/.test(out) ? out : 'C.UTF-8';
  } catch {
    return 'C.UTF-8';
  }
}

/** The value of `key` in the language whose suffixes `tries` gives (locales()), else the plain one; unescaped. */
export function localized(keys: Keys, key: string, tries: string[]): string | undefined {
  for (const l of tries) {
    const v = keys.get(`${key}[${l}]`);
    if (v !== undefined) return unescape(v);
  }
  const v = keys.get(key);
  return v === undefined ? undefined : unescape(v);
}

/** The field codes of the Exec key: those it fills in, and the deprecated ones it drops. */
const CODES = /* @__PURE__ */ new Set(['f', 'F', 'u', 'U', 'i', 'c', 'k', '%']);
const DEPRECATED = /* @__PURE__ */ new Set(['d', 'D', 'n', 'N', 'v', 'm']);

/**
 * The Exec key's value (unescaped as a string first) as arguments: split at unquoted spaces and tabs; an argument may be
 * quoted in double quotes, in which \" \` \$ \\ stand for those characters; nothing else is special (no shell runs it).
 * Throws on an unclosed quote, an unknown field code, %F, %U or %i not standing alone, or no arguments.
 */
export function splitExec(value: string): string[] {
  const s = unescape(value);
  const args: string[] = [];
  let cur: string | null = null;
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '\\' && '"`$\\'.includes(s[i + 1] ?? '')) cur += s[++i];
      else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === ' ' || c === '\t' || c === '\n') {
      if (cur !== null) args.push(cur);
      cur = null;
    } else if (c === '"') {
      quoted = true;
      cur ??= '';
    } else cur = (cur ?? '') + c;
  }
  if (quoted) throw new Error('Exec has a quote that does not end');
  if (cur !== null) args.push(cur);
  if (!args.length) throw new Error('Exec is empty');
  for (const a of args) {
    for (const code of codesOf(a)) {
      if (!CODES.has(code) && !DEPRECATED.has(code)) throw new Error(`Exec has an unknown field code %${code}`);
      if ('FUi'.includes(code) && a !== `%${code}`) throw new Error(`Exec's %${code} is not an argument of its own`);
    }
  }
  return args;
}

/** The field codes in an argument, left to right (%% is one: '%'). */
function codesOf(a: string): string[] {
  const out: string[] = [];
  for (let i = a.indexOf('%'); i >= 0; i = a.indexOf('%', i + 2)) out.push(a[i + 1] ?? '');
  return out;
}

/** What fills in the field codes of an Exec. */
export interface ExecFill {
  files: string[];
  uris: string[];
  /** The entry's Icon (%i), its name in the language of the launch (%c), where its file is (%k). */
  icon?: string;
  name: string;
  file: string;
}

/** How many files or URIs `exec` (an Exec string or splitExec() argv) accepts: 0 (no %f/%F/%u/%U), 1 (%f or %u), or Infinity (%F or %U). */
export function execFileLimit(exec: string | readonly string[]): number {
  const s = (typeof exec === 'string' ? codesOf(exec) : exec.flatMap(codesOf)).join('');
  return /[FU]/.test(s) ? Infinity : /[fu]/.test(s) ? 1 : 0;
}

/** The arguments of `argv` (splitExec()'s) with the field codes filled in. EINVAL where the files or URIs do not fit them. */
export function expandExec(argv: string[], fill: ExecFill): string[] {
  const limit = execFileLimit(argv);
  const items = fill.files.length + fill.uris.length;
  if (items && !limit) throw failure(EINVAL, `${fill.name} opens no files or URIs (its Exec has no %f, %F, %u or %U)`);
  if (items > limit) throw failure(EINVAL, `${fill.name} opens one file or URI at a time (its Exec has %f or %u)`);
  const paths = (): string[] => [
    ...fill.files,
    ...fill.uris.map((u) => {
      if (!u.startsWith('file://')) throw failure(EINVAL, `${fill.name} opens files, not ${u.slice(0, 80)} (its Exec has %f or %F)`);
      return decodeURIComponent(new URL(u).pathname);
    }),
  ];
  const uris = (): string[] => [...fill.files.map((f) => fileUri(f)), ...fill.uris];
  const out: string[] = [];
  for (const a of argv) {
    if (a === '%F') out.push(...paths());
    else if (a === '%U') out.push(...uris());
    else if (a === '%i') {
      if (fill.icon) out.push('--icon', fill.icon);
    } else if ((a === '%f' || a === '%u') && !items) continue;
    else {
      const v = a.replace(/%(.)/g, (_, c: string) => {
        if (c === '%') return '%';
        if (c === 'f') return paths()[0] ?? '';
        if (c === 'u') return uris()[0] ?? '';
        if (c === 'c') return fill.name;
        if (c === 'k') return fill.file;
        return '';
      });
      // A deprecated code alone stands for nothing (no empty argument).
      if (v !== '' || !/^(%[dDnNvm])+$/.test(a)) out.push(v);
    }
  }
  return out;
}
