// The box's applications (docs/desktop.md): what freedesktop's desktop entries in the box say, as the embedder, an agent
// and the desktop shell list, draw and start them through box.display (apps(), icon(), launch(), onApps()).
//
// The registry (Apps) reads the box's files through the display's host (DisplayHost.files): the entries in the
// applications directories by desktop file ID, the first in precedence of an ID winning (a Hidden one hides it), the
// launchers in ~/Desktop, and the hicolor icon theme's directories. Nothing is read until asked; while someone watches
// (onApps, a desktop on a page), the host's watch says when to read again, and a change is told once it settles.
// A new home (no ~/Desktop) gets the image's /etc/skel/Desktop: the defaults stay where a volume covers /root, and a
// launcher the user deletes stays deleted. Launchers in a folder on the desktop (one down) are launchers too.

import { EINVAL, ENOENT, expandExec, failure, list, localized, locales, parseEntry, splitExec, truth, unescape, type Keys } from './desktop-entry.ts';
import { DESKTOP, HOME } from './home.ts';
import type { BoxFiles, DisplayHost } from './host.ts';

/** An application of the box: a desktop entry (freedesktop's Desktop Entry Specification), as the box has it now. */
export interface AppInfo {
  /**
   * Its desktop file ID (the entry's path below an `applications` directory, `/` as `-`: 'foot.desktop'); for a
   * launcher on the desktop (a `.desktop` file in ~/Desktop) its path in the box ('/root/Desktop/foot.desktop').
   */
  id: string;
  /**
   * What it is: a program in the box ('Application'); or a link to a URL ('Link'): launch() opens a page of the box's
   * own server in a web window (docs/desktop.md 网页窗口), and no other address. Code that tells them apart goes by this.
   */
  type: 'Application' | 'Link';
  /** Its name (Name), in the language asked for where the entry has one (Name[zh_CN]), else as it is. */
  name: string;
  /** What kind of program it is (GenericName: 'Terminal'), and a line about it (Comment): localized likewise. */
  genericName?: string;
  comment?: string;
  /** Its icon (Icon): a name in the icon theme, or an absolute path; box.display.icon() gives the picture. */
  icon?: string;
  /** An Application's command line (Exec, with its field codes) and working directory (Path). */
  exec?: string;
  path?: string;
  /** An Application that runs in a terminal (Terminal=true): launch() starts it in foot. */
  terminal?: true;
  /** A Link's URL. */
  url?: string;
  /** Categories and MIME types it says it is of and handles (Categories, MimeType). */
  categories: string[];
  mimeTypes: string[];
  /** What its windows' app_id may be (StartupWMClass), besides its desktop file ID without `.desktop`. */
  startupWMClass?: string;
  /** Not to be shown in menus (NoDisplay=true; OnlyShowIn or NotShowIn that leave this desktop out): launch() starts it all the same. */
  noDisplay?: true;
  /** A launcher on the desktop: a `.desktop` file in ~/Desktop. */
  desktop?: true;
  /**
   * It should have one window (SingleMainWindow=true): the desktop raises the window it has instead of starting
   * another. launch() starts another all the same.
   */
  singleMainWindow?: true;
  /** Where its desktop entry is in the box. */
  file: string;
}

/** What apps() and onApps() take. */
export interface AppsOptions {
  /**
   * The language of the names, generic names and comments: a BCP 47 tag ('zh-CN') or a POSIX locale ('zh_CN.UTF-8');
   * none: the entries' own (unlocalized) ones.
   */
  lang?: string;
}

/** What icon() takes. */
export interface IconOptions {
  /** The size wanted, in pixels (CSS pixels times devicePixelRatio, for a sharp picture): 48 by default, 1 to 1024. */
  size?: number;
}

/** An icon's picture, to be shown as an image (an <img>'s data: URL), never as markup. */
export interface AppIcon {
  type: 'image/png' | 'image/svg+xml';
  data: Uint8Array;
  /** A PNG's width in pixels; null for SVG, which scales. */
  width: number | null;
}

/** What launch() takes. */
export interface LaunchOptions {
  /** Files in the box to open (paths), for the entry's %f or %F. */
  files?: string[];
  /** URIs to open, for %u or %U (file:// ones for %f and %F too). */
  uris?: string[];
  /** More environment for the program, over the box's defaults (PATH, HOME, USER, LANG) and the display's variables (including the desktop's LANG while attached). */
  env?: Record<string, string>;
  /**
   * 'agent': an agent starts it (docs/display.md 输入的来源与仲裁): while the user operates, its new windows take
   * neither the keyboard nor the top of the stack. None: the embedder's, or the user's (the desktop's launcher).
   */
  source?: 'agent';
}

/** A launched program that quit before it showed a window: its application, process, exit code or signal, last line on stderr. */
export interface LaunchFailure {
  app: string;
  pid: number;
  code: number | null;
  signal: number | null;
  stderr: string;
  /** The program it executed last could not be loaded for want of its bytes: they could not be fetched (kernel/fs/image.ts). */
  unfetched?: boolean;
}

/** What the registry tells the display. */
export interface AppsEvents {
  /** The applications changed (while watched). */
  changed(): void;
  /** The first scan completed (appOf() now knows desktop entries). */
  ready?(): void;
  /** The launches that wait for their first window changed (launching()). */
  launches(): void;
  /** A launched program quit before it showed a window. */
  failed(f: LaunchFailure): void;
  log(message: string): void;
}

export { DESKTOP, HOME };
/** $XDG_DATA_HOME and $XDG_DATA_DIRS as the specification has them by default, in precedence. */
const DATA = [`${HOME}/.local/share`, '/usr/local/share', '/usr/share'];
/** What a new home's desktop starts with (as useradd copies /etc/skel). */
export const SKEL = '/etc/skel/Desktop';
const PATH = ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'];
/** The icon theme's base directories (Icon Theme Specification), and the place of icons of no theme. */
const ICONS = [`${HOME}/.icons`, ...DATA.map((d) => `${d}/icons`)];
const PIXMAPS = '/usr/share/pixmaps';
/** The environment programs are launched with, under the display's variables and the launch's own. */
const ENV = { PATH: PATH.join(':'), HOME, USER: 'root', LANG: 'C.UTF-8' };
/** This desktop's name, as OnlyShowIn and NotShowIn would list it (XDG_CURRENT_DESKTOP). */
const DESKTOP_NAME = 'h5box';
const EOPNOTSUPP = 95;

/** The characters of a Link's address that opens in a web window, at most. */
export const MAX_ADDRESS = 2048;

/**
 * A host that is the box itself, as the box's network has them (kernel/net/addr.ts isLocalAddress, dns.ts): localhost
 * and its names, 127.0.0.0/8, 0.0.0.0, the box's address, [::1], [::].
 */
const BOX_HOST = /^(localhost|.+\.localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|10\.0\.2\.15|\[::1?\])$/;

/**
 * The page of the box's own server that a Link's address is (docs/desktop.md 网页窗口): http: on one of the box's hosts,
 * its port and path (with the query and fragment). An address that is none, one with a user name or password, or of
 * more than MAX_ADDRESS characters is EINVAL; another scheme (https: too: the Portal speaks HTTP to the box's servers)
 * or host is EOPNOTSUPP: web windows show the box's own pages only.
 */
export function boxPage(url: string): { port: number; path: string } {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw failure(EINVAL, `not an address: ${String(url).slice(0, 80)}`);
  }
  if (url.length > MAX_ADDRESS) throw failure(EINVAL, `an address of more than ${MAX_ADDRESS} characters: ${url.slice(0, 80)}…`);
  if (u.username || u.password) throw failure(EINVAL, `${u.protocol}//…@${u.host}: an address with a user name or password`);
  if (u.protocol !== 'http:' || !BOX_HOST.test(u.hostname)) {
    throw failure(EOPNOTSUPP, `${url.slice(0, 80)}: web windows show pages of the box's own servers only (http://localhost:<port>/…)`);
  }
  return { port: Number(u.port || 80), path: u.pathname + u.search + u.hash };
}

/** Desktop entries read in all (the applications directories and the desktop), and the bytes of one. */
export const MAX_ENTRIES = 512;
export const MAX_ENTRY = 64 << 10;
/** The bytes of an icon's picture. */
export const MAX_ICON = 512 << 10;
/** Directories below an applications directory that are read (their entries' IDs have their names). */
const MAX_DEPTH = 3;
/** Characters of a name, generic name or comment. */
const MAX_TEXT = 256;
/**
 * How long a launch waits for its first window while its program runs, in all (the page shows it starting meanwhile;
 * while the program it starts, or executes in its place, loads, downloaded on a slow network maybe, this time stands).
 */
export const LAUNCH_MS = 30_000;
/** How long changes are to be quiet before the registry is read again, and how long it waits at most while they go on. */
const SETTLE_MS = 100;
const MAX_SETTLE_MS = 1000;
/** Changes that come again at once after reads that found nothing new are read less often, up to once in this long. */
const MAX_QUIET_MS = 10_000;

interface Entry {
  id: string;
  file: string;
  keys: Keys;
  type: 'Application' | 'Link';
  /** An Application's Exec as arguments (splitExec()). */
  argv: string[];
  desktop: boolean;
  /**
   * The application its windows are of (WindowInfo.app): itself; for a launcher on the desktop that is an application's
   * own entry (a link to it, as /etc/skel/Desktop has them, or a copy), that application.
   */
  app: string;
}

interface Scan {
  entries: Map<string, Entry>;
  /** The icon theme's directories with their size in pixels (0: scalable). */
  themes: { dir: string; px: number }[];
  /** The directories it read entries from (or would have): what is watched. */
  dirs: string[];
  /** What it found, as text: a change is a different one. */
  sig: string;
  /** Applications by the app_id their windows have: their ID without .desktop, StartupWMClass; and lower case. */
  byAppId: Map<string, string>;
  byLower: Map<string, string>;
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * A launch waiting for its first window: what was launched (`app`: a launcher on the desktop is its own) and whose
 * windows it waits for (`of`); its process (0 until spawn() answers); the time it has left of LAUNCH_MS, and while its
 * program runs, since when (performance.now()) and the timer; whether the program it loaded last could not be fetched;
 * what stops the host telling it of loads (spawn()'s off()).
 */
interface Pending {
  pid: number;
  app: string;
  of: string;
  left: number;
  at?: number;
  timer?: ReturnType<typeof setTimeout>;
  unfetched?: boolean;
  off?(): void;
}

/** The box's applications (the module's comment says how). */
export class Apps {
  private readonly files: BoxFiles;
  private readonly start: NonNullable<DisplayHost['spawn']>;
  private readonly env: () => Record<string, string>;
  private readonly events: AppsEvents;
  /** The latest scan (what app_id lookups use: one begun before another ended is not); the read begun last, current while watched. */
  private last: Scan | null = null;
  private fresh: Promise<Scan> | null = null;
  /** Who watches (the embedder, the page); the host's watch while anyone does; a read again due. */
  private readonly watchers = new Set<string>();
  private unwatch: (() => void) | null = null;
  /** The directories the host's watch has. */
  private watched: string[] = [];
  private settling: ReturnType<typeof setTimeout> | null = null;
  /** When the first of the changes not read yet came, when the last read ended (performance.now()); how long changes are to be quiet. */
  private since = 0;
  private readAt = 0;
  private quiet = SETTLE_MS;
  /** Launched processes, alive, by pid: the application their windows are of (Entry.app); the launches waiting for their first window, oldest first. */
  private readonly byPid = new Map<number, string>();
  private readonly pending = new Set<Pending>();
  /** What was logged (each once). */
  private readonly told = new Set<string>();

  constructor(files: BoxFiles, spawn: NonNullable<DisplayHost['spawn']>, env: () => Record<string, string>, events: AppsEvents) {
    this.files = files;
    this.start = spawn;
    this.env = env;
    this.events = events;
  }

  private tell(message: string): void {
    if (this.told.size >= MAX_ENTRIES || this.told.has(message)) return;
    this.told.add(message);
    this.events.log(`display: ${message}`);
  }

  /** `who` watches the applications, or no longer: the host's watch runs while anyone does. */
  watch(who: string, on: boolean): void {
    const had = this.watchers.size > 0;
    if (on) this.watchers.add(who);
    else this.watchers.delete(who);
    if (!had && this.watchers.size) this.reread(false);
    else if (had && !this.watchers.size) {
      this.unwatch?.();
      this.unwatch = null;
      this.watched = [];
      this.fresh = null;
      clearTimeout(this.settling ?? undefined);
      this.settling = null;
    }
  }

  /**
   * Reads again (`settle`: once changes have been quiet for SETTLE_MS, or MAX_SETTLE_MS after the first of them), watches
   * what it read, and says so if what it found changed.
   */
  private reread(settle: boolean): void {
    const go = (): void => {
      this.settling = null;
      const before = this.last?.sig;
      // Reuse an in-flight or just-completed scan on first watch (e.g. desktop's initial apps() before attach).
      const scan = !settle && this.fresh && performance.now() - this.readAt < SETTLE_MS ? this.fresh : this.scan();
      void scan.then(
        (s) => {
          if (!this.watchers.size || this.fresh !== scan) return;
          this.unwatch?.();
          this.unwatch = this.files.watch(s.dirs, () => this.reread(true));
          // What changed in a directory watched only from now on (an entry written in a new applications directory after it was read) went unseen.
          const grew = s.dirs.some((d) => !this.watched.includes(d));
          this.watched = s.dirs;
          // Nothing new: a change told again at once (a directory whose storage is never read tells one each time it is watched) waits longer.
          this.quiet = settle && s.sig === before ? Math.min(this.quiet * 2, MAX_QUIET_MS) : (settle && this.events.changed(), SETTLE_MS);
          if (grew) this.reread(true);
        },
        () => {},
      );
    };
    if (!settle) return go();
    const now = performance.now();
    if (this.settling) clearTimeout(this.settling);
    else {
      this.since = now;
      if (now - this.readAt > this.quiet) this.quiet = SETTLE_MS;
    }
    this.settling = setTimeout(go, Math.min(this.quiet, this.since + Math.max(MAX_SETTLE_MS, this.quiet) - now));
  }

  /** The applications now: the watched scan, or a new one. */
  private current(): Promise<Scan> {
    return (this.watchers.size && this.fresh) || this.scan();
  }

  async list(options: AppsOptions = {}): Promise<AppInfo[]> {
    const lang = options?.lang;
    if (lang !== undefined && typeof lang !== 'string') throw failure(EINVAL, 'apps: lang is not a string');
    const tries = locales(lang);
    const s = await this.current();
    return [...s.entries.values()].map((e) => this.info(e, tries));
  }

  /**
   * What launch(id) opens in a web window: a Link entry's page of the box's own server (boxPage(), which refuses other
   * addresses), the application its window is of and its name; null for an Application (or none: launch() says so).
   * EINVAL for files or uris (a web window takes none).
   */
  async webLaunch(id: string, options: LaunchOptions = {}): Promise<{ app: string; name: string; url: string; port: number; path: string } | null> {
    const s = typeof id === 'string' && id ? await this.current() : undefined;
    const e = s?.entries.get(id);
    if (e?.type !== 'Link') return null;
    if (options?.files?.length || options?.uris?.length) throw failure(EINVAL, `launch: ${id} opens in a web window, which takes no files or uris`);
    const url = unescape(e.keys.get('URL')!);
    return { app: e.app, name: unescape(e.keys.get('Name')!).slice(0, MAX_TEXT), url, ...boxPage(url) };
  }

  private info(e: Entry, tries: string[]): AppInfo {
    const k = e.keys;
    const text = (key: string): string | undefined => localized(k, key, tries)?.slice(0, MAX_TEXT) || undefined;
    const raw = (key: string): string | undefined => (k.has(key) && unescape(k.get(key)!)) || undefined;
    const flag = (key: string): true | undefined => truth(k.get(key)) || undefined;
    const hidden = truth(k.get('NoDisplay')) || (k.has('OnlyShowIn') && !list(k.get('OnlyShowIn')).includes(DESKTOP_NAME)) || list(k.get('NotShowIn')).includes(DESKTOP_NAME);
    const app = e.type === 'Application';
    return Object.fromEntries(
      Object.entries({
        id: e.id,
        type: e.type,
        name: text('Name')!,
        genericName: text('GenericName'),
        comment: text('Comment'),
        icon: text('Icon'),
        ...(app ? { exec: raw('Exec'), path: raw('Path'), terminal: flag('Terminal') } : { url: raw('URL') }),
        categories: list(k.get('Categories')),
        mimeTypes: list(k.get('MimeType')),
        startupWMClass: raw('StartupWMClass'),
        noDisplay: hidden || undefined,
        desktop: e.desktop || undefined,
        singleMainWindow: flag('SingleMainWindow'),
        file: e.file,
      }).filter(([, v]) => v !== undefined),
    ) as unknown as AppInfo;
  }

  /** The program `name` is: an absolute path to an executable file, or one found on PATH; null if there is none. */
  private async which(name: string): Promise<string | null> {
    const ok = async (p: string): Promise<boolean> => {
      const st = await this.files.stat(p);
      return !!st && !st.dir && (st.mode & 0o111) !== 0;
    };
    if (name.startsWith('/')) return (await ok(name)) ? name : null;
    if (!name || name.includes('/')) return null;
    for (const dir of PATH) if (await ok(`${dir}/${name}`)) return `${dir}/${name}`;
    return null;
  }

  /** A new home (no ~/Desktop) gets the image's default launchers. */
  private async seed(): Promise<void> {
    const f = this.files;
    if ((await f.stat(DESKTOP)) || !(await f.stat(HOME))?.dir || !(await f.stat(SKEL))?.dir) return;
    try {
      await f.copyDir(SKEL, DESKTOP);
    } catch (err) {
      this.tell(`the desktop's default launchers (${SKEL}) could not go to ${DESKTOP}: ${(err as Error)?.message ?? err}`);
    }
  }

  /** The bytes of file `path`, as BoxFiles.read(); none of one of size 0 are read (a device or a pipe would not end). */
  private async read(path: string, max: number): Promise<Uint8Array | null> {
    return (await this.files.stat(path))?.size === 0 ? new Uint8Array(0) : this.files.read(path, max);
  }

  /** The entry in `file`: null if Hidden (it hides others of its ID); undefined if it is none the registry takes (logged). */
  private async load(file: string, id: string, desktop: boolean): Promise<Entry | null | undefined> {
    const bytes = await this.read(file, MAX_ENTRY);
    if (!bytes) {
      if (((await this.files.stat(file))?.size ?? 0) > MAX_ENTRY) this.tell(`${file} is left out: more than ${MAX_ENTRY} bytes`);
      return undefined;
    }
    let keys: Keys;
    try {
      keys = parseEntry(new TextDecoder().decode(bytes));
    } catch (err) {
      this.tell(`${file} is no desktop entry: ${(err as Error).message}`);
      return undefined;
    }
    if (truth(keys.get('Hidden'))) return null;
    const type = keys.get('Type');
    // Directory entries are for menus; other types are none of the specification's.
    if (type !== 'Application' && type !== 'Link') {
      if (type !== 'Directory') this.tell(`${file} is left out: its Type is ${type ?? 'missing'}`);
      return undefined;
    }
    if (!keys.get('Name')) return this.tell(`${file} is left out: it has no Name`), undefined;
    let argv: string[] = [];
    if (type === 'Application') {
      const exec = keys.get('Exec');
      if (!exec) return this.tell(`${file} is left out: it has no Exec (D-Bus activation is not supported)`), undefined;
      try {
        argv = splitExec(exec);
      } catch (err) {
        return this.tell(`${file} is left out: ${(err as Error).message}`), undefined;
      }
      // Not installed: as if it were not there (GLib does the same).
      const tryExec = keys.get('TryExec');
      if (tryExec && !(await this.which(unescape(tryExec)))) return undefined;
    } else if (!keys.get('URL')) return this.tell(`${file} is left out: a Link with no URL`), undefined;
    return { id, file, keys, type, argv, desktop, app: id };
  }

  /** A read of the applications, the latest begun (this.fresh, watched or not): what it finds is the last unless a later one began. */
  private scan(): Promise<Scan> {
    this.readAt = Infinity;
    const s: Promise<Scan> = (this.fresh = this.gather().then(
      (x) => {
        if (s === this.fresh) {
          const first = !this.last;
          this.last = x;
          this.readAt = performance.now();
          if (first) this.events.ready?.();
        }
        return x;
      },
      (err) => {
        if (s === this.fresh) {
          this.fresh = null;
          this.readAt = 0;
        }
        throw err;
      },
    ));
    return s;
  }

  /** What the applications are now: the entries, the icon theme, the directories read. */
  private async gather(): Promise<Scan> {
    await this.seed();
    const f = this.files;
    const entries = new Map<string, Entry>();
    const taken = new Set<string>();
    const dirs: string[] = [];
    let budget = MAX_ENTRIES;
    const read = async (file: string, id: string, desktop: boolean): Promise<void> => {
      if (budget-- <= 0) return this.tell(`more than ${MAX_ENTRIES} desktop entries: those past that are left out`);
      const e = await this.load(file, id, desktop);
      if (e !== undefined) taken.add(id);
      if (e) entries.set(id, e);
    };
    const names = async (dir: string): Promise<{ name: string; dir: boolean }[]> => ((await f.list(dir)) ?? []).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const walk = async (dir: string, prefix: string, depth: number): Promise<void> => {
      dirs.push(dir);
      for (const n of await names(dir)) {
        if (n.dir) {
          if (depth < MAX_DEPTH) await walk(`${dir}/${n.name}`, `${prefix}${n.name}-`, depth + 1);
        } else if (n.name.endsWith('.desktop') && !taken.has(prefix + n.name)) await read(`${dir}/${n.name}`, prefix + n.name, false);
      }
    };
    for (const d of DATA) await walk(`${d}/applications`, '', 0);
    // The desktop's launchers, and those in its folders (one down: a folder of them is opened as a file window).
    const launchers = async (dir: string, depth: number): Promise<void> => {
      dirs.push(dir);
      for (const n of await names(dir)) {
        const file = `${dir}/${n.name}`;
        if (n.dir) {
          if (depth < 1) await launchers(file, depth + 1);
        } else if (n.name.endsWith('.desktop')) await read(file, file, true);
      }
    };
    await launchers(DESKTOP, 0);
    // A launcher on the desktop named as an application and with its keys is that application's: one program, one id.
    for (const e of entries.values()) {
      const of = e.desktop ? entries.get(e.id.slice(e.id.lastIndexOf('/') + 1)) : undefined;
      if (of && !of.desktop && of.keys.size === e.keys.size && [...of.keys].every(([k, v]) => e.keys.get(k) === v)) e.app = of.id;
    }
    // The hicolor theme's directories: NxN (and NxN@S), scalable; each with its contexts (apps, …). No index.theme is read.
    const themes: Scan['themes'] = [];
    for (const base of ICONS) {
      for (const n of await names(`${base}/hicolor`)) {
        const m = /^(\d+)x\1(?:@(\d+))?$/.exec(n.name);
        if (!n.dir || (!m && n.name !== 'scalable')) continue;
        const px = m ? Number(m[1]) * Number(m[2] ?? 1) : 0;
        for (const c of await names(`${base}/hicolor/${n.name}`)) if (c.dir) themes.push({ dir: `${base}/hicolor/${n.name}/${c.name}`, px });
      }
    }
    const byAppId = new Map<string, string>();
    const byLower = new Map<string, string>();
    for (const e of entries.values()) {
      if (e.desktop || e.type !== 'Application') continue;
      for (const key of [e.id.slice(0, -8), e.keys.has('StartupWMClass') ? unescape(e.keys.get('StartupWMClass')!) : '']) {
        if (!key) continue;
        if (!byAppId.has(key)) byAppId.set(key, e.id);
        const low = key.toLowerCase();
        if (!byLower.has(low)) byLower.set(low, e.id);
      }
    }
    const sig = JSON.stringify([...entries.values()].map((e) => [e.id, e.file, [...e.keys]]));
    return { entries, themes, dirs, sig, byAppId, byLower };
  }

  /** The application a window of process `pid` with `appId` belongs to: what launch() started it as, else by its app_id. */
  appOf(pid: number, appId: string): string | undefined {
    const s = this.last;
    return this.byPid.get(pid) ?? (appId && s ? (s.byAppId.get(appId) ?? s.byLower.get(appId.toLowerCase())) : undefined);
  }

  /** A window of process `pid` with `appId` is shown: the launch that waited for it is done. */
  mapped(pid: number, appId: string): void {
    const all = [...this.pending];
    this.done_(all.find((p) => p.pid === pid) ?? all.find((p) => p.of === this.appOf(pid, appId)));
  }

  /** The launch no longer waits: true if it did. */
  private done_(p?: Pending): true | void {
    if (p && this.pending.delete(p)) return clearTimeout(p.timer), p.off?.(), this.events.launches(), true;
  }

  /** The launch's program begins to load (`on`: its time stands), or is done (`unfetched`: could not be fetched; its time goes on). */
  private loaded(p: Pending, on: boolean, unfetched?: boolean): void {
    const now = performance.now();
    clearTimeout(p.timer);
    p.left -= now - (p.at ?? now);
    p.at = on ? undefined : now;
    p.timer = on ? undefined : setTimeout(() => this.done_(p), p.left);
    (p.timer as { unref?(): void } | undefined)?.unref?.();
    p.unfetched = unfetched;
  }

  /** The launches that wait for their first window (LAUNCH_MS at most while their program runs), oldest first; pid 0: not started yet. */
  launching(): { pid: number; app: string }[] {
    return [...this.pending].map((p) => ({ pid: p.pid, app: p.app }));
  }

  /** `check` throws when the launch may no longer start (the caller's state changed while it looked): just before the spawn. */
  async launch(id: string, options: LaunchOptions = {}, check?: () => void): Promise<number> {
    if (typeof id !== 'string' || !id) throw failure(EINVAL, 'launch: the id is not a string');
    const o = options ?? {};
    const strings = (v: unknown, name: string): string[] => {
      if (v === undefined) return [];
      if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x)) throw failure(EINVAL, `launch: ${name} is not a list of strings`);
      return v as string[];
    };
    const files = strings(o.files, 'files');
    const uris = strings(o.uris, 'uris');
    if (files.some((p) => !p.startsWith('/'))) throw failure(EINVAL, 'launch: files are absolute paths in the box');
    const env = o.env ?? {};
    if (typeof env !== 'object' || Array.isArray(env) || Object.entries(env).some(([k, v]) => typeof v !== 'string' || !/^[^=\0]+$/.test(k))) {
      throw failure(EINVAL, 'launch: env is not an object of strings');
    }
    const e = (await this.current()).entries.get(id);
    if (!e) throw failure(ENOENT, `no application ${id}`);
    const k = e.keys;
    if (e.type === 'Link') throw failure(EOPNOTSUPP, `${id} is a link (${unescape(k.get('URL')!)}): it opens in a web window, not as a process`);
    const launchEnv = { ...ENV, ...this.env(), ...env };
    const name = localized(k, 'Name', locales(launchEnv.LANG))!;
    let argv = expandExec(e.argv, { files, uris, icon: k.has('Icon') ? unescape(k.get('Icon')!) : undefined, name, file: e.file });
    let path = await this.which(argv[0]);
    if (!path) throw failure(ENOENT, `${id}: the box has no program ${argv[0]} (its Exec)`);
    if (truth(k.get('Terminal'))) {
      path = await this.which('foot');
      if (!path) throw failure(ENOENT, `${id} runs in a terminal (Terminal=true), and the box has no foot`);
      argv = ['foot', '--', ...argv];
    }
    const dir = k.has('Path') ? unescape(k.get('Path')!) : HOME;
    const isDir = (await this.files.stat(dir))?.dir;
    if (!isDir && k.has('Path')) throw failure(ENOENT, `${id}: no directory ${dir} (its Path)`);
    const cwd = isDir ? dir : '/';
    check?.();
    // Starting from now: its program loads first (one download may take minutes on a slow network).
    const p: Pending = { pid: 0, app: id, of: e.app, left: LAUNCH_MS };
    this.pending.add(p);
    this.events.launches();
    const { pid, exited, off } = await this.start(path, argv, launchEnv, cwd, (on, unfetched) => this.loaded(p, on, unfetched)).catch((err) => {
      this.done_(p);
      throw err;
    });
    p.pid = pid;
    p.off = off;
    this.byPid.set(pid, e.app);
    // (Done already: a window of its application came first.)
    if (this.pending.has(p)) this.loaded(p, false);
    else off();
    void exited.then(({ status, stderr }) => {
      this.byPid.delete(pid);
      if (!this.done_(p)) return;
      const signal = status & 0x7f;
      const last = stderr.split('\n').map((l) => l.trim()).filter(Boolean).pop() ?? '';
      this.events.failed({ app: id, pid, code: signal ? null : (status >> 8) & 0xff, signal: signal || null, stderr: last.slice(-300), unfetched: p.unfetched });
    });
    return pid;
  }

  async icon(name: string, options: IconOptions = {}): Promise<AppIcon | null> {
    const size = options?.size ?? 48;
    if (!Number.isInteger(size) || size < 1 || size > 1024) throw failure(EINVAL, `icon: size is not a whole number from 1 to 1024: ${String(size)}`);
    if (typeof name !== 'string' || !name) throw failure(EINVAL, 'icon: the name is not a string');
    const s = await this.current();
    let icon: string | undefined = name;
    if (name.endsWith('.desktop')) {
      const e = s.entries.get(name);
      icon = e && localized(e.keys, 'Icon', []);
    }
    if (!icon) return null;
    if (icon.startsWith('/')) return this.image(icon);
    if (icon.includes('/') || icon === '.' || icon === '..' || icon.length > 255) return null;
    const stem = icon.replace(/\.(png|svg|xpm)$/, '');
    const f = this.files;
    const has = async (p: string): Promise<boolean> => (await f.stat(p))?.dir === false;
    // A PNG of the size; else an SVG (it scales); else the PNG nearest the size, the larger of two as near.
    let best: { path: string; d: number } | null = null;
    let svg: string | null = null;
    for (const t of s.themes) {
      if (!svg && (await has(`${t.dir}/${stem}.svg`))) svg = `${t.dir}/${stem}.svg`;
      if (!t.px || !(await has(`${t.dir}/${stem}.png`))) continue;
      const d = t.px === size ? -1 : Math.abs(t.px - size) * 2 - (t.px > size ? 1 : 0);
      if (!best || d < best.d) best = { path: `${t.dir}/${stem}.png`, d };
    }
    let found = best?.d === -1 ? best.path : (svg ?? best?.path);
    for (const p of [`${PIXMAPS}/${stem}.svg`, `${PIXMAPS}/${stem}.png`]) if (!found && (await has(p))) found = p;
    return found ? this.image(found) : null;
  }

  /** The picture in `path`: a PNG (by its signature) or an SVG (by its name and an <svg> in it); null if it is neither or too large. */
  private async image(path: string): Promise<AppIcon | null> {
    const data = await this.read(path, MAX_ICON);
    if (!data) {
      if (((await this.files.stat(path))?.size ?? 0) > MAX_ICON) this.tell(`the icon ${path} is not shown: more than ${MAX_ICON} bytes`);
      return null;
    }
    if (data.byteLength > 24 && PNG.every((b, i) => data[i] === b)) {
      return { type: 'image/png', data, width: new DataView(data.buffer, data.byteOffset).getUint32(16) };
    }
    if (path.endsWith('.svg') && /<svg[\s>]/.test(new TextDecoder().decode(data.subarray(0, 4096)))) return { type: 'image/svg+xml', data, width: null };
    return null;
  }
}
