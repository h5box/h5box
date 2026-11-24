// Application packages (docs/app-packages.md): a directory with a manifest.json and the files of a web page, in
// ~/.local/share/h5box/apps/<id>/ or /usr/share/h5box/apps/<id>/, opened in a web window. Here: the manifest and its
// checks, the packages of the two directories as the registry (apps.ts) has them, and a package's files as the Portal
// gives them at /__portal__/<box>/app/<id>/<path> (the box's page asks the display: portal/client.ts). Nothing but the
// box's files (BoxFiles): no processes. What a package's manifest or files say is input any program of the box can
// write: a bad manifest is left out and logged, a bad path refused; nothing here throws for it.

import type { AppInfo, LaunchOptions } from './apps.ts';
import { EINVAL, failure, fileUri, locales } from './desktop-entry.ts';
import type { BoxFiles } from './host.ts';

/** Where packages are, in precedence: the user's over the system's (as the applications directories). */
export const PACKAGE_DIRS = ['/root/.local/share/h5box/apps', '/usr/share/h5box/apps'];
export const MANIFEST = 'manifest.json';
/** The bytes of a manifest; the package directories read in all (the two directories together). */
export const MAX_MANIFEST = 16 << 10;
export const MAX_PACKAGES = 256;
/** A file of a package of at most this many bytes goes to the Portal whole; a larger one as a stream. */
export const INLINE_MAX = 1 << 20;
const ID = /^[a-z0-9.-]{1,128}$/;
const MAX_TEXT = 256;
const MAX_PATH = 1024;
const KNOWN = new Set(['id', 'name', 'entry', 'icon', 'version', 'comment']);

/** A package as its manifest has it, checked. */
export interface Package {
  id: string;
  /** Its directory and its manifest in the box. */
  dir: string;
  file: string;
  name: string;
  /** Its localized names (name@<lang>) by the suffix locales() gives first for the tag ('zh_CN' for zh-CN). */
  names: Record<string, string>;
  /** Its entry page and its icon: paths in it (packagePath()). */
  entry: string;
  icon?: string;
  version?: string;
  comment?: string;
}

/** The segments of `path`, a relative path within a package (a manifest's entry or icon); null if it is none. */
export function packagePath(path: string): string[] | null {
  const segments = path.split('/');
  return path.length <= MAX_PATH && !path.includes('\0') && segments.every((s) => s !== '' && s !== '.' && s !== '..') ? segments : null;
}

/**
 * The manifest in `bytes`, of the package in directory `dir` (named `name`), checked; and the keys it has that are no
 * manifest's (ignored). Throws, saying why, where it is none.
 */
export function parseManifest(bytes: Uint8Array, dir: string, name: string): { pkg: Package; ignored: string[] } {
  let m: unknown;
  try {
    m = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (err) {
    throw new Error(`it is no JSON in UTF-8 (${(err as Error).message.slice(0, 80)})`);
  }
  if (typeof m !== 'object' || m === null || Array.isArray(m)) throw new Error('it is no JSON object');
  const o = m as Record<string, unknown>;
  const text = (key: string, needed = false): string | undefined => {
    const v = o[key];
    if (v === undefined && !needed) return undefined;
    if (typeof v !== 'string' || !v) throw new Error(`${key} ${v === undefined ? 'is missing' : 'is not a string of one character or more'}`);
    return v;
  };
  const path = (key: string): string | undefined => {
    const v = text(key, key === 'entry');
    if (v !== undefined && !packagePath(v)) throw new Error(`${key} ${JSON.stringify(v.slice(0, 80))} is no path within the package`);
    return v;
  };
  const id = text('id', true)!;
  if (!ID.test(id)) throw new Error(`id ${JSON.stringify(id.slice(0, 140))} is not 1 to 128 of a-z, 0-9, "." and "-"`);
  if (id !== name) throw new Error(`its id is ${id}, not the name of its directory`);
  const names: Record<string, string> = {};
  const ignored: string[] = [];
  for (const key of Object.keys(o)) {
    const lang = /^name@(.+)$/.exec(key)?.[1];
    const at = lang === undefined ? undefined : locales(lang)[0];
    if (lang !== undefined && !at) throw new Error(`${key.slice(0, 80)}: ${lang.slice(0, 40)} is no language tag`);
    if (at) names[at] ??= text(key, true)!;
    else if (!KNOWN.has(key)) ignored.push(key);
  }
  const icon = path('icon');
  const pkg: Package = { id, dir, file: `${dir}/${MANIFEST}`, name: text('name', true)!, names, entry: path('entry')!, ...(icon && { icon }) };
  const version = text('version');
  const comment = text('comment');
  return { pkg: { ...pkg, ...(version && { version }), ...(comment && { comment }) }, ignored };
}

/** The package in directory `dir` (named `name`), or null where it has none the registry takes (logged by `tell`). */
async function readPackage(files: BoxFiles, dir: string, name: string, tell: (message: string) => void): Promise<Package | null> {
  const file = `${dir}/${MANIFEST}`;
  const st = files.stat(file);
  const left = (why: string): null => (tell(`${dir} is left out: ${why}`), null);
  if (!st) return left(`it has no ${MANIFEST}`);
  // Size 0: nothing to read (a device or a pipe has no more).
  if (st.dir || st.size === 0) return left(`its ${MANIFEST} is ${st.dir ? 'a directory' : 'empty'}`);
  if (st.size > MAX_MANIFEST) return left(`its ${MANIFEST} has more than ${MAX_MANIFEST} bytes`);
  const bytes = await files.read(file, MAX_MANIFEST);
  if (!bytes) return left(`its ${MANIFEST} could not be read`);
  try {
    const { pkg, ignored } = parseManifest(bytes, dir, name);
    for (const key of ignored) tell(`${file}: ${key.slice(0, 80)} is no key of a manifest's: it is ignored`);
    return pkg;
  } catch (err) {
    return left(`${MANIFEST}: ${(err as Error).message}`);
  }
}

/**
 * The packages of the two directories by id, the user's over the system's (one whose manifest is bad hides none), at
 * most MAX_PACKAGES directories read; one whose id is `taken` (a desktop file ID: the desktop entry wins) is left out.
 * `dirs`: the directories read (the two, and each package's), which are watched for changes.
 */
export async function scanPackages(files: BoxFiles, tell: (message: string) => void, taken: (id: string) => boolean): Promise<{ packages: Map<string, Package>; dirs: string[] }> {
  const packages = new Map<string, Package>();
  const dirs: string[] = [];
  let budget = MAX_PACKAGES;
  for (const base of PACKAGE_DIRS) {
    dirs.push(base);
    const names = (files.list(base) ?? []).filter((n) => n.dir).map((n) => n.name).sort();
    for (const name of names) {
      if (budget-- <= 0) {
        tell(`more than ${MAX_PACKAGES} package directories: those past that are left out`);
        break;
      }
      const dir = `${base}/${name}`;
      dirs.push(dir);
      if (packages.has(name)) continue;
      const pkg = await readPackage(files, dir, name, tell);
      if (pkg && taken(pkg.id)) tell(`${dir} is left out: a desktop entry has the ID ${pkg.id}, and it wins`);
      else if (pkg) packages.set(pkg.id, pkg);
    }
  }
  return { packages, dirs };
}

/** The application package `p` is, as apps() lists it: names in the language whose suffixes `tries` gives (locales()). */
export function packageInfo(p: Package, tries: string[]): AppInfo {
  const name = tries.map((t) => p.names[t]).find((n) => n !== undefined) ?? p.name;
  return {
    id: p.id,
    type: 'Package',
    name: name.slice(0, MAX_TEXT),
    ...(p.comment && { comment: p.comment.slice(0, MAX_TEXT) }),
    // Absolute: icon() takes it as the picture's file.
    ...(p.icon && { icon: `${p.dir}/${p.icon}` }),
    entry: p.entry,
    categories: [],
    mimeTypes: [],
    file: p.file,
  };
}

/**
 * What launch() opens of package `p` in a web window: its entry page, which the Portal has at `path` below the package's
 * address; `url` is where it is in the box (a file: URL). EINVAL for files or uris (a web window takes none).
 */
export function packageLaunch(p: Package, options: LaunchOptions): { app: string; name: string; url: string; path: string } {
  if (options?.files?.length || options?.uris?.length) throw failure(EINVAL, `launch: ${p.id} is a package, which opens in a web window and takes no files or uris`);
  return { app: p.id, name: p.name.slice(0, MAX_TEXT), url: fileUri(`${p.dir}/${p.entry}`), path: `/${p.entry.split('/').map(encodeURIComponent).join('/')}` };
}

/** Content types by extension (lower case); any other file is application/octet-stream. */
const TYPES: Record<string, string> = {
  html: 'text/html', htm: 'text/html', js: 'text/javascript', mjs: 'text/javascript', cjs: 'text/javascript', css: 'text/css',
  json: 'application/json', map: 'application/json', webmanifest: 'application/manifest+json', wasm: 'application/wasm',
  txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', xml: 'application/xml', pdf: 'application/pdf',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', ico: 'image/x-icon', bmp: 'image/bmp',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac',
  m4a: 'audio/mp4', aac: 'audio/aac', mp4: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', mov: 'video/quicktime',
};

/** The Content-Type of file `path` by its extension; text as UTF-8 (what a package written today is). */
export function contentType(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  const type = dot > 0 ? TYPES[name.slice(dot + 1).toLowerCase()] : undefined;
  if (!type) return 'application/octet-stream';
  return /^text\/|[+/](json|xml)$/.test(type) ? `${type}; charset=utf-8` : type;
}

/**
 * A response of the Portal's for a file of a package (FetchReply's head): with the file's bytes (`body`), or, for one of
 * more than INLINE_MAX bytes, where it is (`file`), which the box's page reads as a stream.
 */
export interface PackageFile {
  status: number;
  statusText: string;
  headers: [string, string][];
  body: Uint8Array | null;
  file?: string;
}

/**
 * The file of a request's `path` (a URL's path and query) in a package: its segments, the path percent-decoded; `dir`
 * where it ends in "/". Null where it is no path within the package: an empty, "." or ".." segment, a NUL, or what does
 * not decode.
 */
export function requestPath(path: string): { segments: string[]; dir: boolean } | null {
  const q = path.indexOf('?');
  let decoded: string;
  try {
    decoded = decodeURIComponent(q < 0 ? path : path.slice(0, q));
  } catch {
    return null;
  }
  if (!decoded.startsWith('/') || decoded.includes('\0')) return null;
  const segments = decoded.slice(1).split('/');
  const dir = segments.at(-1) === '';
  if (dir) segments.pop();
  return segments.every((s) => s !== '' && s !== '.' && s !== '..') ? { segments, dir } : null;
}

const encoder = new TextEncoder();

/**
 * What the Portal answers `method` on `path` (a URL's path and query) of package `id`, registered as `p` (undefined: it
 * is not): GET and HEAD of a file give it (200), with its Content-Type and no caching (its files change in place);
 * a package not registered, a file that is not there and a directory are 404; a path that is none within the package
 * 400; another method 405. Symbolic links are followed as the box's programs follow them (a package can do what they
 * can). Range requests are not taken: the whole file.
 */
export async function packageFile(files: BoxFiles, p: Package | undefined, id: string, method: string, path: string): Promise<PackageFile> {
  const say = (status: number, statusText: string, message: string, more: [string, string][] = []): PackageFile => ({
    status,
    statusText,
    headers: [['Content-Type', 'text/plain; charset=utf-8'], ['Cache-Control', 'no-store'], ...more],
    body: encoder.encode(`${message}\n`),
  });
  const where = `${path.slice(0, 200)} of package ${id.slice(0, 140)}`;
  if (method !== 'GET' && method !== 'HEAD') return say(405, 'Method Not Allowed', `${method.slice(0, 20)}: a package's files take GET and HEAD`, [['Allow', 'GET, HEAD']]);
  if (!p) return say(404, 'Not Found', `no package ${id.slice(0, 140)} is registered`);
  const at = requestPath(path);
  if (!at) return say(400, 'Bad Request', `${where}: no path within the package`);
  const file = [p.dir, ...at.segments].join('/');
  const st = files.stat(file);
  if (!st) return say(404, 'Not Found', `${where}: no such file`);
  if (st.dir || at.dir) return say(404, 'Not Found', `${where}: ${st.dir ? 'a directory (give its file: there are no index pages)' : 'not a directory'}`);
  const headers: [string, string][] = [['Content-Type', contentType(file)], ['Cache-Control', 'no-store']];
  const whole = (body: Uint8Array | null): PackageFile => ({ status: 200, statusText: 'OK', headers: [...headers, ['Content-Length', String(body?.byteLength ?? st.size)]], body });
  if (method === 'HEAD') return whole(null);
  // Size 0: nothing to read (a device or a pipe has no more).
  if (st.size === 0) return whole(new Uint8Array(0));
  const body = st.size <= INLINE_MAX ? await files.read(file, INLINE_MAX) : null;
  return body ? whole(body) : { status: 200, statusText: 'OK', headers, body: null, file };
}
