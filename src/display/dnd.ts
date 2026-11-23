// Drags into the box (docs/display.md, 拖入): files or text the user drags from the system onto the screen (the page's
// drag events), or the embedder drops (input()'s drop), offered to the client under the pointer as Wayland's drag and
// drop: wl_data_device's enter, motion, leave and drop with a wl_data_offer of the types, whose client says what it
// takes (accept), and which actions (set_actions; version 3: the source only copies), asks for the bytes after the drop
// (receive) and says it is done (finish). The page's dropEffect follows what the client takes.
//
// Dropped files go into the box read-only, each drop a Blob mount of its own (fs/blobs.ts: read in place, a piece at
// a time, never whole) at DROP_DIR/N, kept until KEEP later drops have come and then taken out (one in use stays until
// the next drop finds it free); the client is given their file:// URIs (text/uri-list). Text is offered as the text
// types. Files alone are offered with files: a client that takes text too would read the URIs as text (SDL3 does).

import { give, TEXT_TYPES } from './clipboard.ts';
import type { Client, Resource } from './client.ts';
import type { DisplayHost, FileHandle } from './host.ts';
import { ERR } from './protocol.ts';
import { MAX_DROP } from './screen.ts';
import { INTERFACES } from './wire.ts';

/** Where drops' files go: a directory each, numbered. */
export const DROP_DIR = '/run/user/0/drop';
/** Drops whose files are kept; the oldest beyond them go (when nothing uses them). */
export const KEEP = 16;
/** How long a drop of the embedder's (input()) waits for the client to say whether it takes it. */
export const DECIDE_MS = 1000;
const URI_LIST = 'text/uri-list';
/** wl_data_device_manager.dnd_action: copy, and all there are. */
const COPY = 1;
const ACTIONS = 7;

/** A file or directory of a drop: its path below the drop's directory ("a.txt", "folder/b.txt"); a directory has no Blob. */
export interface DropFile {
  path: string;
  blob: Blob | null;
}

/** What a drop brings: files (none: text), or text. */
export interface DropData {
  files: DropFile[];
  text: string | null;
}

/** What is dragged, as known before the drop: files, or text. */
export type DragKind = 'files' | 'text';

/** The surface a drag is over, and where on it (units). */
export interface DragAt {
  surface: Resource;
  x: number;
  y: number;
}

/** The client entered: its device and the offer of this enter; what it takes, the action; dropped, its bytes. */
interface Target {
  surface: Resource;
  device: Resource | null;
  offer: Resource | null;
  accepted: string | null;
  action: number;
  /** What of its answer to this enter has come: accept, set_actions (a version 2 offer has no actions). */
  sawAccept: boolean;
  sawActions: boolean;
  /** It answered this enter (both): a drop of the embedder's need not wait longer. */
  answered: boolean;
  dropped: { uris: Uint8Array; text: Uint8Array } | null;
}

/** A drop's data checked: EINVAL (an Error with errno 22) for what is not one. Paths are unique, names at most 255 bytes. */
export function dropData(files: unknown, text: unknown): DropData {
  const bad = (why: string): never => {
    throw Object.assign(new Error(`drop: ${why}`), { errno: 22 });
  };
  if (files !== undefined && !Array.isArray(files)) bad('files is not a list');
  if (text !== undefined && text !== null && typeof text !== 'string') bad('text is not a string');
  const list = (files ?? []) as unknown[];
  if (list.length > MAX_DROP) bad(`more than ${MAX_DROP} files and directories`);
  const seen = new Set<string>();
  const out: DropFile[] = [];
  for (const f of list) {
    // A File (its name), or { path, blob }.
    const path = f instanceof Blob ? (f as File).name : (f as DropFile)?.path;
    const blob = f instanceof Blob ? f : (f as DropFile)?.blob;
    if (typeof path !== 'string') bad('a file has no path');
    const names = path.split('/');
    if (names.some((n) => n === '' || n === '.' || n === '..' || n.includes('\0') || new TextEncoder().encode(n).byteLength > 255)) bad(`not a path below the drop: ${JSON.stringify(path)}`);
    if (blob !== null && !(blob instanceof Blob)) bad(`${path} is neither a Blob nor a directory (null)`);
    if (seen.has(path)) bad(`${path} twice`);
    seen.add(path);
    out.push({ path, blob });
  }
  if (!out.length && typeof text !== 'string') bad('neither files nor text');
  return { files: out, text: out.length ? null : (text as string) };
}

/** `file://` URIs (RFC 8089) of the drop's top-level files and directories in `dir`, as text/uri-list has them (CRLF). */
export function uriList(dir: string, files: DropFile[]): string {
  const tops = [...new Set(files.map((f) => f.path.split('/')[0]))];
  const at = dir.split('/').map(encodeURIComponent).join('/');
  return tops.map((n) => `file://${at}/${encodeURIComponent(n)}\r\n`).join('');
}

export class Drags {
  private readonly host: DisplayHost;
  /** The data device of a client that drags are offered to. */
  private readonly deviceOf: (c: Client) => Resource | undefined;
  private readonly serial: () => number;
  /** What the page's dropEffect should be now, told when it changes. */
  private readonly tell: (effect: 'copy' | 'none') => void;
  private readonly log: (message: string) => void;
  /** The drag going on (what it carries, the client it is over), or none. */
  private kind: DragKind | null = null;
  private target: Target | null = null;
  private told: 'copy' | 'none' = 'none';
  /** A drop being put into the box (its files mounted): the drag is not over yet. */
  private dropping = false;
  /** Waits for the target's answer (decided()). */
  private waiting: (() => void) | null = null;
  /** Drops' directories, oldest first, and the number of the next. */
  private readonly mounts: string[] = [];
  private next = 1;

  constructor(host: DisplayHost, deviceOf: (c: Client) => Resource | undefined, serial: () => number, tell: (effect: 'copy' | 'none') => void, log: (message: string) => void) {
    this.host = host;
    this.deviceOf = deviceOf;
    this.serial = serial;
    this.tell = tell;
    this.log = log;
  }

  /** A drag is going on: the pointer is no client's meanwhile. */
  get active(): boolean {
    return this.kind !== null || this.dropping;
  }

  /** A drag of `kind` begins (one going on ends first). */
  begin(kind: DragKind): void {
    if (this.kind) this.leave();
    this.kind = kind;
    this.update();
  }

  /** The drag is over `at` (none: no client's surface): enter, or motion on the same surface, leave for the one left. */
  over(at: DragAt | null): void {
    if (!this.kind) return;
    const t = this.target;
    if (t && at && t.surface === at.surface) {
      t.device?.post('motion', performance.now() >>> 0, at.x, at.y);
      return;
    }
    this.away();
    if (at) this.enter(at);
    this.update();
  }

  /** The drag left the windows, or ended without a drop. */
  leave(): void {
    this.away();
    this.kind = null;
    this.update();
  }

  /** Resolves once the client the drag is over has answered its enter, or there is none, or after `ms`. */
  decided(ms: number): Promise<void> {
    if (!this.target?.offer || this.target.answered) return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        if (this.waiting === done) this.waiting = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.waiting = done;
    });
  }

  /**
   * The drop: where the client takes it (an accepted type and a copy), its files go into the box (mounted) and the
   * client gets wl_data_device.drop, then receives them; else it gets leave. Whether it was taken.
   */
  async drop(data: DropData): Promise<boolean> {
    const t = this.target;
    if (!this.kind || !t?.offer || this.effect() !== 'copy') {
      this.leave();
      return false;
    }
    this.kind = null;
    this.dropping = true;
    try {
      let uris = '';
      if (data.files.length) {
        const dir = await this.mount(data.files);
        if (dir === null) {
          // Nothing taken: the client hears the drag left.
          if (this.target === t) this.away();
          return false;
        }
        uris = uriList(dir, data.files);
      }
      // The client may have gone, or destroyed the offer, meanwhile: the drag is over for it all the same.
      if (this.target !== t || !t.offer || t.offer.destroyed || !t.device || t.device.destroyed) {
        if (this.target === t) this.away();
        return false;
      }
      t.dropped = { uris: new TextEncoder().encode(uris), text: new TextEncoder().encode(data.text ?? '') };
      t.device.post('drop');
      // The offer stays the client's (receive, finish) until it destroys it; the drag is over.
      this.target = null;
      return true;
    } finally {
      this.dropping = false;
      this.update();
    }
  }

  /** What the page's dropEffect is: copy where the client takes a type and the copy. */
  private effect(): 'copy' | 'none' {
    const t = this.target;
    return t?.offer && t.accepted !== null && t.action === COPY ? 'copy' : 'none';
  }

  private update(): void {
    const e = this.kind ? this.effect() : 'none';
    if (e !== this.told) this.tell((this.told = e));
  }

  /** A new offer of the drag to the client of `at`'s surface, at its data device, and enter. */
  private enter(at: DragAt): void {
    const device = this.deviceOf(at.surface.client) ?? null;
    const t: Target = { surface: at.surface, device, offer: null, accepted: null, action: 0, sawAccept: false, sawActions: false, answered: false, dropped: null };
    this.target = t;
    if (!device) return;
    const offer = at.surface.client.createServer(INTERFACES.get('wl_data_offer')!, device.version);
    t.offer = offer;
    // Version 2 and older know no actions: a copy.
    if (offer.version < 3) [t.action, t.sawActions] = [COPY, true];
    const answered = (): void => {
      if (this.target === t) this.update();
      // A client may send accept and set_actions in two writes, which come here in tasks of their own: the embedder's
      // drop goes on only once both are in (in the task after the second: the rest of that write first).
      if (!t.sawAccept || !t.sawActions) return;
      t.answered = true;
      const waiting = this.waiting;
      if (this.target === t && waiting) setTimeout(waiting);
    };
    offer.impl = {
      accept: (_serial: number, type: string | null) => {
        if (t.dropped || this.target !== t) return;
        t.accepted = type;
        t.sawAccept = true;
        answered();
      },
      set_actions: (actions: number, preferred: number) => {
        if (actions & ~ACTIONS) offer.fail(ERR.dataOffer.invalidActionMask, `invalid drag-and-drop actions ${actions}`);
        if (preferred && (!(preferred & actions) || preferred & (preferred - 1))) offer.fail(ERR.dataOffer.invalidAction, `invalid preferred action ${preferred}`);
        if (t.dropped || this.target !== t) return;
        // The source (the system's files and text) copies, nothing else.
        const action = actions & COPY;
        if (action !== t.action) offer.post('action', (t.action = action));
        t.sawActions = true;
        answered();
      },
      receive: (type: string, fd: FileHandle) => {
        const d = t.dropped;
        void give(this.host, !d ? undefined : type === URI_LIST ? d.uris : TEXT_TYPES.includes(type) ? d.text : undefined, fd);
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
      // Gone (destroyed, or its client with it): a drop of the embedder's waits no longer.
      this.waiting?.();
    };
    device.post('data_offer', offer.id);
    for (const type of this.kind === 'files' ? [URI_LIST] : TEXT_TYPES) offer.post('offer', type);
    offer.post('source_actions', COPY);
    device.post('enter', this.serial(), at.surface.id, at.x, at.y, offer.id);
  }

  /** The client the drag is over hears it left (its offer is done with); none is entered. */
  private away(): void {
    const t = this.target;
    this.target = null;
    this.waiting?.();
    if (t?.device && !t.device.destroyed && !t.surface.destroyed) t.device.post('leave');
  }

  /**
   * A drop's files into the box (a Blob mount of their own); its directory, or null where they could not go in (the
   * host has no mounts, or the mount failed: the log says why). Drops beyond KEEP go, the oldest first, unless in use.
   */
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
