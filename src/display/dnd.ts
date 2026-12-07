// Drags into and inside the box (docs/display.md, 拖放): files or text dragged from the system onto the screen (the
// page's drag events), files or directories dragged from the desktop shell (file windows and desktop icons), or what
// the embedder drops (input()'s drop), offered to the client under the pointer as Wayland's drag and drop:
// wl_data_device's enter, motion, leave and drop with a wl_data_offer of the types, whose client says what it takes
// (accept, only among the offered types), and which actions (set_actions; version 3: the source only copies), asks for
// the bytes (receive) and says it is done (finish). The page's dropEffect / ghost follows what the client takes.
//
// External files go into the box read-only on drop, each drop a Blob mount of its own (fs/blobs.ts: read in place, a
// piece at a time, never whole) at DROP_DIR/N, kept until KEEP later drops have come and then taken out (one in use
// stays until the next drop finds it free); the client is given their file:// URIs (text/uri-list) after drop (pre-drop
// receive closes empty because browsers withhold filenames until drop). In-box shell drags already know their paths:
// their file:// URIs are offered directly (no copy, no Blob mount) and are readable via receive both before and after
// drop. Text is offered as the text types. Files alone are offered with files: a client that takes text too would read
// the URIs as text (SDL3 does).

import { give, TEXT_TYPES } from './clipboard.ts';
import type { Client, Resource } from './client.ts';
import { fileUri, MAX_DROP, PATH_MAX } from './home.ts';
import type { DisplayHost, FileHandle } from './host.ts';
import { ERR } from './protocol.ts';
import type { FromPage, ToPage } from './screen.ts';
import { INTERFACES } from './wire.ts';

/** Where drops' files go: a directory each, numbered. */
export const DROP_DIR = '/run/user/0/drop';
/** Drops whose files are kept; the oldest beyond them go (when nothing uses them). */
export const KEEP = 16;
/** How long a drop of the embedder's (input()) waits for the client to say whether it takes it. */
export const DECIDE_MS = 1000;
const URI_LIST = 'text/uri-list';
const enc = new TextEncoder();
/** wl_data_device_manager.dnd_action: copy, and all there are. */
const COPY = 1;
const ACTIONS = 7;

/** A file or directory of a drop: its path below the drop's directory ("a.txt", "folder/b.txt"); a directory has no Blob. */
export interface DropFile {
  path: string;
  blob: Blob | null;
}

/** What a drop brings: files from outside the box, paths already in the box (a shell drag), or text. */
export interface DropData {
  files: DropFile[];
  text: string | null;
  paths?: string[];
}

/** What is dragged, as known before the drop: files, or text. */
export type DragKind = 'files' | 'text';
/** Who started the drag: the browser page (external), the desktop shell (in-box), or the embedder's input(). */
export type DragSource = 'host' | 'page' | 'shell';
export type PageDragMsg = Extract<FromPage, { type: 'drag' | 'dragleave' | 'drop' }>;

/** The surface a drag is over, its window id (if known), and where on it (units). */
export interface DragAt {
  surface: Resource;
  window?: number;
  x: number;
  y: number;
}

/** The client entered: its device and the offer of this enter; what it takes, the action; dropped, its bytes. */
interface Target {
  surface: Resource;
  window: number;
  device: Resource | null;
  offer: Resource | null;
  accepted: string | null;
  action: number;
  /** What of its answer to this enter has come: accept, set_actions (a version 2 offer has no actions). */
  sawAccept: boolean;
  sawActions: boolean;
  /** It answered this enter (both): a drop of the embedder's need not wait longer. */
  answered: boolean;
  dropped: Uint8Array | null;
}

/** A drop's data checked: EINVAL (an Error with errno 22) for what is not one. Paths are unique, well-formed, < PATH_MAX, names at most 255 bytes. */
export function dropData(files: unknown, text: unknown, paths?: unknown): DropData {
  function bad(why: string): never {
    throw Object.assign(new Error(`drop: ${why}`), { errno: 22 });
  }
  const isPaths = paths !== undefined;
  const raw = isPaths ? paths : files;
  if (isPaths ? !Array.isArray(raw) || !raw.length : raw !== undefined && !Array.isArray(raw)) {
    bad(`${isPaths ? 'paths' : 'files'} is not a list`);
  }
  if (!isPaths && text != null && typeof text !== 'string') bad('text is not a string');
  const list = (raw ?? []) as unknown[];
  if (list.length > MAX_DROP) bad(`more than ${MAX_DROP} files and directories`);
  const seen = new Set<string>();
  const out: DropFile[] = [];
  for (const f of list) {
    // A File (its name), { path, blob }, or an absolute path in the box (a shell drag).
    const isBlob = !isPaths && f instanceof Blob;
    const path = isPaths ? f : isBlob ? (f as File).name : (f as DropFile)?.path;
    const blob = isPaths ? null : isBlob ? f : (f as DropFile)?.blob;
    if (typeof path !== 'string') bad('a file has no path');
    if (
      !path.isWellFormed() ||
      enc.encode(path).byteLength >= PATH_MAX ||
      (isPaths && !path.startsWith('/')) ||
      (isPaths ? path.slice(1) : path).split('/').some((n) => !n || n === '.' || n === '..' || n.includes('\0') || enc.encode(n).byteLength > 255)
    ) {
      bad(`bad path: ${JSON.stringify(path)}`);
    }
    if (blob !== null && !(blob instanceof Blob)) bad(`${path} is neither a Blob nor a directory (null)`);
    if (seen.has(path)) bad(`${path} twice`);
    seen.add(path);
    if (!isPaths) out.push({ path, blob });
  }
  if (isPaths) return { files: out, text: null, paths: [...seen] };
  if (!out.length && typeof text !== 'string') bad('neither files nor text');
  return { files: out, text: out.length ? null : (text as string) };
}

/** `file://` URIs (RFC 8089) of box paths, UTF-8 encoded as text/uri-list (CRLF). */
const encodeUris = (paths: string[]): Uint8Array => enc.encode(paths.map((p) => `${fileUri(p)}\r\n`).join(''));

/** The compositor's drag-and-drop state machine (external page drags, in-box shell drags, and embedder input() drops). */
export class Drags {
  private readonly host: DisplayHost;
  /** The data device of a client that drags are offered to. */
  private readonly deviceOf: (c: Client) => Resource | undefined;
  private readonly serial: () => number;
  /** What the page's dropEffect or shell ghost should show now (effect, source, entered window), told when it changes. */
  private readonly tell: (m: Extract<ToPage, { type: 'drag' }>) => void;
  private readonly move: (x: number, y: number) => void;
  private readonly done: () => void;
  private readonly log: (message: string) => void;

  /** The drag going on (what it carries, who started it, pre-drop shell URIs, the client it is over), or none. */
  private kind: DragKind | null = null;
  private source: DragSource | null = null;
  private pre: Uint8Array | undefined;
  private target: Target | null = null;
  /** Last reported state (-1: none, >= 0: entered window id or 0). */
  private told = -1;
  /** A drop being put into the box (its files mounted): the drag is not over yet. */
  private dropping = false;
  /** Waits for the target's answer (dropAt()). */
  private waiting: (() => void) | null = null;
  /** Drops' directories, oldest first, and the number of the next. */
  private readonly mounts: string[] = [];
  private next = 1;

  constructor(
    host: DisplayHost,
    deviceOf: (c: Client) => Resource | undefined,
    serial: () => number,
    tell: (m: Extract<ToPage, { type: 'drag' }>) => void,
    move: (x: number, y: number) => void,
    done: () => void,
    log: (message: string) => void,
  ) {
    this.host = host;
    this.deviceOf = deviceOf;
    this.serial = serial;
    this.tell = tell;
    this.move = move;
    this.done = done;
    this.log = log;
  }

  /** A drag is going on: the pointer is no client's meanwhile. */
  get active(): boolean {
    return this.kind !== null || this.dropping;
  }

  /** The drag is over `at` (none: no client's surface): enter, or motion on the same surface, leave for the one left. */
  over(at: DragAt | null): void {
    if (!this.kind || this.dropping) return;
    if (this.target && at && this.target.surface === at.surface) {
      this.target.device?.post('motion', performance.now() >>> 0, at.x, at.y);
      return;
    }
    this.away();
    if (at) this.enter(at);
    this.update();
  }

  /** Handles a page/shell drag, dragleave or drop message; returns a Promise when a drop was started. */
  page(m: PageDragMsg, scale: number): Promise<void> | undefined {
    if (this.source === 'host' || this.dropping) {
      if (m.type === 'drop') this.refuse('a drop was under way');
      return;
    }
    if (m.type === 'drag') {
      if (!this.kind) {
        const d = m.paths !== undefined ? this.check([], null, m.paths) : undefined;
        if (d === null) return;
        this.begin(m.files ? 'files' : 'text', m.shell ? 'shell' : 'page', d?.paths);
      }
      this.move(m.x / scale, m.y / scale);
      return;
    }
    if (m.type === 'dragleave') {
      this.leave();
      this.done();
      return;
    }
    const data = m.error !== undefined ? this.refuse(m.error) : this.check(m.files, m.text, m.paths);
    if (!data) {
      this.leave();
      this.done();
      return;
    }
    this.move(m.x / scale, m.y / scale);
    return this.drop(data).finally(this.done);
  }

  /** Runs an embedder input() drop: waits up to DECIDE_MS for the client to answer, then drops. */
  async dropAt(x: number, y: number, data: DropData): Promise<void> {
    this.begin(data.files.length ? 'files' : 'text', 'host');
    try {
      this.move(x, y);
      if (this.target?.offer && !this.target.answered) {
        await new Promise<void>((resolve) => {
          const done = (): void => {
            clearTimeout(timer);
            if (this.waiting === done) this.waiting = null;
            resolve();
          };
          const timer = setTimeout(done, DECIDE_MS);
          this.waiting = done;
        });
      }
      await this.drop(data);
    } finally {
      this.leave();
    }
    this.done();
  }

  /** Ends an active page/shell drag when the page detaches (leaves host or mounting drops alone). */
  detach(): void {
    if (this.source !== 'host') this.leave();
  }

  private refuse(why: unknown): null {
    this.log(`display: what was dropped is not taken: ${String(why)}`);
    return null;
  }

  private check(files: unknown, text: unknown, paths?: unknown): DropData | null {
    try {
      return dropData(files, text, paths);
    } catch (err) {
      return this.refuse((err as Error).message);
    }
  }

  private accepted(t: Target | null): boolean {
    return !!t?.offer && t.accepted !== null && t.action === COPY;
  }

  private update(): void {
    if (this.source === 'host') return;
    const w = this.kind && this.accepted(this.target) ? this.target!.window : -1;
    if (w !== this.told) {
      this.told = w;
      this.tell({ type: 'drag', effect: w < 0 ? 'none' : 'copy', shell: this.source === 'shell', window: w });
    }
  }

  private away(post = true): void {
    const t = this.target;
    this.target = null;
    this.waiting?.();
    if (post && t?.device && !t.device.destroyed && !t.surface.destroyed) t.device.post('leave');
  }

  private leave(): void {
    if (this.dropping) return;
    this.away();
    this.kind = null;
    this.pre = undefined;
    this.update();
    this.source = null;
  }

  private begin(kind: DragKind, source: DragSource, paths?: string[]): void {
    if (this.kind) this.leave();
    this.source = source;
    this.kind = kind;
    this.pre = kind === 'files' && paths?.length ? encodeUris(paths) : undefined;
    this.update();
  }

  private enter(at: DragAt): void {
    const client = at.surface.client;
    const device = this.deviceOf(client) ?? null;
    const t: Target = {
      surface: at.surface,
      window: at.window ?? 0,
      device,
      offer: null,
      accepted: null,
      action: 0,
      sawAccept: false,
      sawActions: false,
      answered: false,
      dropped: null,
    };
    this.target = t;
    if (!device) return;
    const offer = client.createServer(INTERFACES.get('wl_data_offer')!, device.version);
    t.offer = offer;
    const offered = this.kind === 'files' ? [URI_LIST] : TEXT_TYPES;
    // Version 2 and older know no actions: a copy.
    if (offer.version < 3) [t.action, t.sawActions] = [COPY, true];
    const answered = (): void => {
      if (this.target === t) this.update();
      if (!t.sawAccept || !t.sawActions) return;
      t.answered = true;
      const waiting = this.waiting;
      if (this.target === t && waiting) setTimeout(waiting);
    };
    offer.impl = {
      accept: (_serial: number, type: string | null) => {
        if (t.dropped || this.target !== t) return;
        t.accepted = type !== null && offered.includes(type) ? type : null;
        t.sawAccept = true;
        answered();
      },
      set_actions: (actions: number, preferred: number) => {
        if (actions & ~ACTIONS) offer.fail(ERR.dataOffer.invalidActionMask, `invalid drag-and-drop actions ${actions}`);
        if (preferred && (!(preferred & actions) || preferred & (preferred - 1))) offer.fail(ERR.dataOffer.invalidAction, `invalid preferred action ${preferred}`);
        if (t.dropped || this.target !== t) return;
        const action = actions & COPY;
        if (action !== t.action) offer.post('action', (t.action = action));
        t.sawActions = true;
        answered();
      },
      receive: (type: string, fd: FileHandle) => {
        const bytes = offered.includes(type) ? (t.dropped ?? (this.target === t ? this.pre : undefined)) : undefined;
        void give(this.host, bytes, fd);
      },
      finish: () => {
        if (!t.dropped || t.accepted === null || t.action !== COPY) offer.fail(ERR.dataOffer.invalidFinish, 'finish: no drop was taken');
      },
      destroy: () => offer.destroy(),
    };
    offer.onDestroy = () => {
      if (t.offer === offer) t.offer = null;
      if (this.target !== t) return;
      this.update();
      this.waiting?.();
    };
    device.post('data_offer', offer.id);
    for (const type of offered) offer.post('offer', type);
    offer.post('source_actions', COPY);
    device.post('enter', this.serial(), at.surface.id, at.x, at.y, offer.id);
  }

  /**
   * The drop: where the client takes it (an accepted type and a copy), external files are mounted into the box (or
   * in-box shell paths encoded directly as file:// URIs without mounting) and the client gets wl_data_device.drop,
   * then receives them; else it gets leave.
   */
  private async drop(data: DropData): Promise<void> {
    const t = this.target;
    if (!this.kind || !this.accepted(t)) return this.leave();
    this.kind = null;
    this.pre = undefined;
    this.dropping = true;
    try {
      const dir = data.files.length ? await this.mount(data.files) : '';
      if (dir === null || this.target !== t || !t!.offer || t!.offer.destroyed || !t!.device || t!.device.destroyed) return;
      const uris = data.paths ?? (dir ? [...new Set(data.files.map((f) => `${dir}/${f.path.split('/')[0]}`))] : null);
      t!.dropped = uris ? encodeUris(uris) : enc.encode(data.text ?? '');
      t!.device.post('drop');
      this.away(false);
    } finally {
      if (this.target === t) this.away();
      this.dropping = false;
      this.update();
      this.source = null;
    }
  }

  /** Mounts dropped external files read-only at DROP_DIR/N, removing mounts older than KEEP once unused. */
  private async mount(files: DropFile[]): Promise<string | null> {
    if (!this.host.mountFiles) {
      this.log('display: dropped files: this host puts no files into the box');
      return null;
    }
    const dir = `${DROP_DIR}/${this.next++}`;
    try {
      await this.host.mountFiles(dir, files);
    } catch (err) {
      this.log(`display: dropped files could not go into the box at ${dir}: ${(err as Error)?.message ?? err}`);
      return null;
    }
    this.mounts.push(dir);
    for (const old of this.mounts.slice(0, -KEEP)) {
      if (await this.host.unmountFiles!(old).catch(() => false)) this.mounts.splice(this.mounts.indexOf(old), 1);
    }
    return dir;
  }
}
