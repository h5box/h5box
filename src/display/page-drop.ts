// The page's side of drags into the box (docs/display.md, 拖放; the display's side is dnd.ts): the screen's drag events
// for files or text dragged from the system (or another page) onto it. Over the screen, where the drag is goes to the
// display (FromPage drag), whose answer is the dropEffect (copy where the program under it takes it; none: the
// browser does not drop it there); left, dragleave; dropped, its files (a folder read through its entries,
// webkitGetAsEntry) or else its text (drop). A drag that carries neither is left to the page. What is dropped on the
// screen is the screen's: it is never left for the browser to open. Over the desktop's own views (its icons, a file
// window: `shell`) the drag is not the display's: files dropped there go into the directory shown, through the desktop's
// file layer (files/shell.ts), and nothing else is taken there.

import { MAX_DROP } from './home.ts';
import type { FromPage } from './screen.ts';

/** A file or directory of a drop, below the drop's directory; a directory has no Blob. */
type DropFile = { path: string; blob: Blob | null };

/** The desktop's part of the drags (desktop.ts): which of its elements takes files at an event, and what it does with them. */
export interface ShellDrops {
  /** null: the event is on nothing of the desktop's own; else the element that takes files dropped there (null: none). */
  dropAt(ev: Event): { zone: HTMLElement | null } | null;
  /** Shows `zone` as where the drop goes (null: nowhere). */
  dropOver(zone: HTMLElement | null): void;
  /** What was dropped on `zone`: read off `data` while the event lasts. */
  dropInto(zone: HTMLElement, data: DataTransfer): void;
}

export interface PageDrops {
  /** What the display says a drop would do now (ToPage drag). */
  effect: 'copy' | 'none';
  /**
   * The pointer is on the page again (no pointer event comes while a drag goes on): a drag whose end never came (the
   * element under it went) is over. Not one that was dropped: its files are being read, the drop follows.
   */
  ended(): void;
  off(): void;
}

/** Whether a drag carries files or text: what the box takes. */
const carried = (dt: DataTransfer | null): 'files' | 'text' | null => {
  const types = Array.from(dt?.types ?? []);
  return types.includes('Files') ? 'files' : types.includes('text/plain') ? 'text' : null;
};

/** `name`, or one not in `taken` made of it ("a (2).txt"); then taken. */
function unique(name: string, taken: Set<string>): string {
  let n = name || 'file';
  const dot = n.lastIndexOf('.');
  for (let i = 2; taken.has(n); i++) n = dot > 0 ? `${name.slice(0, dot)} (${i})${name.slice(dot)}` : `${name} (${i})`;
  taken.add(n);
  return n;
}

/** A directory's entries, all of them (readEntries gives them a batch at a time). */
export async function entriesOf(dir: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> {
  const reader = dir.createReader();
  const out: FileSystemEntry[] = [];
  for (;;) {
    const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
    if (!batch.length) return out;
    out.push(...batch);
  }
}

/** Directory `dir` at `path` and what is in it, into `out` (stopping past MAX_DROP: the display then refuses the drop). */
async function walk(dir: FileSystemDirectoryEntry, path: string, out: DropFile[]): Promise<void> {
  out.push({ path, blob: null });
  for (const e of await entriesOf(dir)) {
    if (out.length > MAX_DROP) return;
    const at = `${path}/${e.name}`;
    if (e.isDirectory) await walk(e as FileSystemDirectoryEntry, at, out);
    else out.push({ path: at, blob: await new Promise<File>((resolve, reject) => (e as FileSystemFileEntry).file(resolve, reject)) });
  }
}

/** The files of a drop: each under its name (made unique), a folder with all it holds. */
async function filesOf(files: File[], entries: (FileSystemEntry | null)[]): Promise<DropFile[]> {
  const out: DropFile[] = [];
  const taken = new Set<string>();
  for (let i = 0; i < files.length && out.length <= MAX_DROP; i++) {
    const e = entries[i];
    const name = unique(e?.name ?? files[i].name, taken);
    if (e?.isDirectory) await walk(e as FileSystemDirectoryEntry, name, out);
    else out.push({ path: name, blob: files[i] });
  }
  return out;
}

/** How long a drag rests on a taskbar button before that window is raised (and restored if minimized). */
export const HOVER_RAISE_MS = 500;

/**
 * Listens for drags on the screen's element `root`, and on `around` (the shadow root it is in, with the shell's panel
 * beside it); `place` turns an event's place into the output's pixels, `send` tells the display, `raise` brings a
 * window whose taskbar button is hovered to the front.
 */
export function listenDrops(
  root: HTMLElement,
  around: EventTarget,
  place: (ev: DragEvent) => { x: number; y: number },
  send: (m: FromPage) => void,
  shell?: ShellDrops,
  raise?: (window: number) => void,
): PageDrops {
  let depth = 0;
  let last = '';
  /** The display was told of the drag (it is over the screen itself, not the desktop's own). */
  let told = false;
  /** The taskbar button a drag is resting on, its enter/leave depth (so child moves with null relatedTarget in Firefox do not reset it), and its timer. */
  let hoverBtn: HTMLElement | null = null;
  let hoverDepth = 0;
  let hoverTimer: ReturnType<typeof setTimeout> | null = null;
  const hover = (btn: HTMLElement | null): void => {
    if (btn === hoverBtn) return;
    if (hoverTimer !== null) clearTimeout(hoverTimer);
    hoverTimer = null;
    hoverBtn = btn;
    hoverDepth = btn ? 1 : 0;
    const id = btn ? Number(btn.dataset.window) : Number.NaN;
    if (raise && Number.isInteger(id)) hoverTimer = setTimeout(() => ((hoverTimer = null), raise(id)), HOVER_RAISE_MS);
  };
  const untold = (): void => {
    drops.effect = 'none';
    last = '';
    if (told) send({ type: 'dragleave' });
    told = false;
  };
  const left = (): void => {
    depth = 0;
    hover(null);
    shell?.dropOver(null);
    untold();
  };
  const drops: PageDrops = { effect: 'none', ended: () => void (hover(null), depth > 0 && left()), off: () => {} };
  const over = (ev: DragEvent): void => {
    const kind = carried(ev.dataTransfer);
    if (!kind) return;
    ev.preventDefault();
    hover(null);
    // On the desktop's own: files where one of its elements takes them (a copy, said at once), nothing else; the display's part is over.
    const own = shell?.dropAt(ev) ?? null;
    const zone = kind === 'files' ? (own?.zone ?? null) : null;
    shell?.dropOver(zone);
    if (own) {
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = zone ? 'copy' : 'none';
      return untold();
    }
    told = true;
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = drops.effect;
    const at = place(ev);
    // The same place again (dragover comes every few hundred milliseconds): nothing new to tell.
    if (`${at.x} ${at.y}` === last) return;
    last = `${at.x} ${at.y}`;
    send({ type: 'drag', ...at, files: kind === 'files' });
  };
  const handlers: [string, (ev: DragEvent) => void][] = [
    [
      'dragenter',
      (ev) => {
        if (!carried(ev.dataTransfer)) return;
        // Entering one element of the screen after another: still the same drag.
        if (depth++ === 0) {
          drops.effect = 'none';
          last = '';
        }
        over(ev);
      },
    ],
    ['dragover', over],
    [
      'dragleave',
      (ev) => {
        if (carried(ev.dataTransfer) && --depth <= 0) left();
      },
    ],
    [
      'drop',
      (ev) => {
        const dt = ev.dataTransfer;
        const kind = carried(dt);
        if (!kind || !dt) return;
        ev.preventDefault();
        depth = 0;
        hover(null);
        const own = shell?.dropAt(ev) ?? null;
        shell?.dropOver(null);
        if (own) {
          untold();
          if (own.zone && kind === 'files') shell!.dropInto(own.zone, dt);
          return;
        }
        told = false;
        const at = place(ev);
        // Only now are the files there, and their entries only while the event lasts: taken now, read after.
        const files = kind === 'files' ? Array.from(dt.files) : [];
        const entries = Array.from(dt.items).filter((i) => i.kind === 'file').map((i) => i.webkitGetAsEntry?.() ?? null);
        const text = kind === 'text' ? dt.getData('text/plain') : null;
        filesOf(files, entries).then(
          (list) => send({ type: 'drop', ...at, files: list, text }),
          (err: Error) => send({ type: 'drop', ...at, files: [], text: null, error: `${err?.name}: ${err?.message}` }),
        );
      },
    ],
  ];
  // Over the screen's own things outside the windows' element (the shell's panel): nothing is dropped there, and
  // nothing is left to the browser to open; resting on a taskbar button raises that window (restoring it if minimized).
  const taskButton = (ev: Event): HTMLElement | null => {
    for (const n of ev.composedPath()) {
      const b = n as HTMLElement;
      if (b.localName === 'button' && b.dataset?.window !== undefined && b.parentElement?.classList?.contains('tasks')) return b;
    }
    return null;
  };
  const guard = (ev: DragEvent): void => {
    if (!carried(ev.dataTransfer) || ev.composedPath().includes(root)) return;
    if (ev.type === 'dragleave') {
      if (!hoverBtn) return;
      if (taskButton(ev) === hoverBtn && hoverDepth > 1) {
        hoverDepth--;
        return;
      }
      try {
        if (!ev.relatedTarget || !hoverBtn.contains(ev.relatedTarget as Node)) hover(null);
      } catch {
        hover(null);
      }
      return;
    }
    ev.preventDefault();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'none';
    if (ev.type === 'drop') return hover(null);
    const btn = taskButton(ev);
    if (ev.type === 'dragenter' && btn && btn === hoverBtn) hoverDepth++;
    else hover(btn);
  };
  for (const [type, h] of handlers) root.addEventListener(type, h as EventListener);
  for (const type of ['dragenter', 'dragover', 'dragleave', 'drop']) around.addEventListener(type, guard as EventListener);
  drops.off = () => {
    hover(null);
    for (const [type, h] of handlers) root.removeEventListener(type, h as EventListener);
    for (const type of ['dragenter', 'dragover', 'dragleave', 'drop']) around.removeEventListener(type, guard as EventListener);
  };
  return drops;
}
