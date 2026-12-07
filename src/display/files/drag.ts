// A drag of items from one of the desktop's views (docs/desktop.md 文件窗口, 拖), in the file windows' script
// (desktop.files.js), which the desktop loads once it is drawn (FileShell.drag waits for it otherwise):
// what is dragged under the pointer, where it would go said beside it, and what is done when it is let go there —
// onto the desktop, folders and file windows (move/copy/place), onto a notepad (open one text file), onto an
// application's launcher (desktop icon or launcher menu: launch with the files), onto a Wayland program's surface
// (text/uri-list of in-box paths via dnd.ts), or hovering a taskbar button to raise that window.

import type { AppInfo } from '../apps.ts';
import { execFileLimit } from '../desktop-entry.ts';
import { BIN, MAX_DROP, PATH_MAX } from '../home.ts';
import { dirOf, nameOf } from './client.ts';
import { sourceOf, type Item } from './model.ts';
import { NOTEPAD_MAX } from './open.ts';
import type { Source } from './ops.ts';
import type { FileShell, FileShellHost, Held } from './shell.ts';
import { fill, notepadWords, windowWords } from './words.ts';

/** How long a drag rests on a taskbar button (or launcher button) before raising its window (or opening the menu). */
export const HOVER_MS = 500;
const enc = new TextEncoder();

/**
 * How many files `app` accepts through launch({ files }) according to its Exec field codes (desktop-entry.ts):
 * 0 (no %f/%F/%u/%U, or not an Application), 1 (%f or %u), or Infinity (%F or %U).
 */
export const appTakes = (app: Pick<AppInfo, 'type' | 'exec'> | undefined): number => (app?.type === 'Application' && app.exec ? execFileLimit(app.exec) : 0);

/** What the file layer (shell.ts) lends a drag: where it is drawn, where it would go and how that is shown, what is known of file systems, the drag under way. */
export interface DragHost {
  shell: FileShell;
  host: Pick<FileShellHost, 'screen' | 'call' | 'apps' | 'launch' | 'send' | 'where'>;
  layer: HTMLElement;
  destOf(z: unknown, sources?: Source[]): { zone: HTMLElement; dir: string } | null;
  dropOver(zone: HTMLElement | null): void;
  devs: Map<string, number>;
  closeMenu(): void;
  set(d: { from: HTMLElement; end: () => void; effect?: (e: 'copy' | 'none', window?: number) => void } | null): void;
}

type Target =
  | { kind: 'put'; dir: string; zone: HTMLElement }
  | { kind: 'dir'; dir: string; how: 'move' | 'copy'; zone: HTMLElement }
  | { kind: 'app'; app: AppInfo; zone: HTMLElement; menu: boolean }
  | { kind: 'notepad'; path: string; zone: HTMLElement }
  | { kind: 'wayland'; window: number | null };

/** Drags `items` from the view whose element `from` holds the pointer, until it is let go; `held` goes under the pointer. */
export function drag(h: DragHost, ev: PointerEvent, from: HTMLElement, items: Item[], held: Held): void {
  const { shell, host, layer, destOf, dropOver, devs } = h;
  const { screen } = host;
  const { dirs, files, trash, ops, views } = shell;
  const own = windowWords(shell.lang);
  const notes = notepadWords(shell.lang);
  const doc = from.ownerDocument;
  const el = (tag: string, cls = '', text = ''): HTMLElement => Object.assign(doc.createElement(tag), { className: cls, textContent: text });
  // What goes elsewhere: the files (the desktop's other icons are only put elsewhere on it).
  const boxed = items.filter((i) => i.entry);
  // Items in the Recycle Bin can be restored to folders, but not opened in apps, Notepad or launchers.
  const openable = boxed.every((i) => !i.trashed) ? boxed : [];
  // Paths eligible for Wayland DnD (must fit MAX_DROP, PATH_MAX and well-formed UTF-16).
  const waylandPaths =
    openable.length > 0 && openable.length <= MAX_DROP && openable.every((i) => i.path.isWellFormed() && enc.encode(i.path).byteLength < PATH_MAX)
      ? openable.map((i) => i.path)
      : [];
  const sources: Source[] = boxed.map(sourceOf);
  const dev = boxed[0]?.entry!.dev;
  // Under the pointer, held where it was pressed (the file managers of Windows and macOS do so); several: their count at its corner, where it goes below it.
  const r0 = held.el.getBoundingClientRect();
  const [hx, hy] = [held.x - r0.left, held.y - r0.top];
  // It as it is drawn where it is, standing alone: its style and its parts' written on them (classes draw it only there).
  const copy = held.el.cloneNode(true) as HTMLElement;
  const write = (a: Element, b: HTMLElement): void => {
    const cs = getComputedStyle(a);
    for (const p of cs) b.style.setProperty(p, cs.getPropertyValue(p));
    // Nothing of it is under the pointer: where it goes is what is under the copy.
    b.style.pointerEvents = 'none';
    // Nor anything to a screen reader or the keyboard (the item is in its list still): no role, tab stop, title of it.
    for (const n of ['role', 'tabindex', 'title']) b.removeAttribute(n);
    [...a.children].forEach((c, i) => write(c, b.children[i] as HTMLElement));
  };
  write(held.el, copy);
  // Its picture and its name only: not the ground and edge of one chosen or under the pointer, nor the ring of the one the keyboard is at (as Windows drags one).
  Object.assign(copy.style, {
    position: 'static',
    transform: 'none',
    opacity: '.75',
    background: 'none',
    borderColor: 'transparent',
    outline: 'none',
    ...(held.width && { width: `${held.width}px` }),
  });
  const ghost = el('div', 'f-ghost');
  ghost.setAttribute('aria-hidden', 'true');
  ghost.inert = true;
  const tip = el('span');
  ghost.append(copy, el('b', '', items.length > 1 ? String(items.length) : ''), tip);
  layer.append(ghost);
  screen.classList.add('f-dragging');

  let target: Target | null = null;
  /** The file system of where the pointer is is being asked: until it is known, nothing is said of a move or a copy there. */
  let asking: Promise<unknown> | null = null;
  let let_go = false;
  let [ctrl, shift, x, y] = [ev.ctrlKey || ev.metaKey, ev.shiftKey, ev.clientX, ev.clientY];
  /** State of an active Wayland DnD offer (when dragging boxed files over a client surface). */
  let wayland = false;
  let waylandEffect: 'copy' | 'none' = 'none';
  let waylandWin: number | null = null;
  let lastAt = '';
  /** Taskbar window button or launcher button currently hovered, and its timer. */
  let hoverEl: HTMLElement | null = null;
  let hoverTimer: ReturnType<typeof setTimeout> | null = null;
  /** Whether this drag opened the launcher menu (or dropped onto a menu item): closed on end. */
  let openedMenu = false;

  const clearHover = (): void => {
    if (hoverTimer !== null) clearTimeout(hoverTimer);
    hoverTimer = null;
    hoverEl?.classList.remove('hover');
    hoverEl = null;
  };
  const setHover = (btn: HTMLElement | null, action?: () => void): void => {
    if (btn === hoverEl) return;
    clearHover();
    if (!btn || !action) return;
    hoverEl = btn;
    btn.classList.add('hover');
    hoverTimer = setTimeout(() => {
      hoverTimer = null;
      if (ghost.isConnected && hoverEl === btn) action();
    }, HOVER_MS);
  };

  /** Leaves any Wayland surface while the shell drag stays active: pointer stays off clients (`leave` before `dragleave`). */
  const leaveWayland = (): void => {
    if (!wayland) return;
    wayland = false;
    waylandEffect = 'none';
    waylandWin = null;
    lastAt = '';
    host.send({ type: 'leave' });
    host.send({ type: 'dragleave' });
  };

  /** The display name of Wayland window `id` (from the compositor's entered target), for the ghost tip. */
  const winName = (id: number | null): string => {
    if (id === null) return '';
    return shell.root.querySelector(`.panel .tasks button[data-window="${id}"]`)?.textContent ?? shell.root.querySelector(`.frame[data-window="${id}"]`)?.getAttribute('aria-label') ?? '';
  };

  const update = (): void => {
    const r = layer.getBoundingClientRect();
    ghost.style.transform = `translate(${x - r.left - hx}px, ${y - r.top - hy}px)`;
    const hit = shell.root.elementFromPoint(x, y);
    target = asking = null;
    let sameDir = false;

    // Hovering a taskbar button (~500 ms) raises that window; hovering the launcher button opens its menu.
    const taskBtn = hit instanceof Element ? hit.closest<HTMLElement>('.panel .tasks button[data-window]') : null;
    const launcherBtn = !taskBtn && openable.length && hit instanceof Element ? hit.closest<HTMLElement>('.panel button.launcher') : null;
    if (taskBtn) {
      const id = Number(taskBtn.dataset.window);
      setHover(taskBtn, Number.isInteger(id) ? () => void host.call('update', id, { focused: true }).catch(() => {}) : undefined);
    } else if (launcherBtn && launcherBtn.getAttribute('aria-expanded') !== 'true') {
      setHover(launcherBtn, () => {
        openedMenu = true;
        launcherBtn.click();
      });
    } else setHover(null);

    // 1. Launcher target (desktop app icon, file-window shortcut, or launcher menu item): checked before destOf so desktop launchers do not fall through to the desktop.
    const appEl = boxed.length && hit instanceof Element ? hit.closest<HTMLElement>('[data-app]') : null;
    const selfApp = appEl !== null && (appEl === held.el || boxed.some((i) => i.app?.id === appEl.dataset.app));
    if (appEl && !selfApp) {
      leaveWayland();
      const app = openable.length ? host.apps().find((a) => a.id === appEl.dataset.app) : undefined;
      if (app && openable.length <= appTakes(app)) {
        target = { kind: 'app', app, zone: appEl, menu: !!appEl.closest('.f-menu') };
      }
    } else {
      // 2. Desktop / folder / file window / trash / side places / breadcrumbs (existing move/copy/place behavior).
      const d = destOf(hit, sources);
      if (d?.zone === from && held.put) {
        leaveWayland();
        target = { kind: 'put', dir: d.dir, zone: d.zone };
      } else if (d && boxed.length) {
        leaveWayland();
        // On one file system a move, onto another a copy; Ctrl copies, Shift moves. Which it is where the directory's file
        // system is not known yet is not guessed (a move said, and a copy made, or the other way round): it is asked.
        const there = dirs.devOf(d.dir) ?? devs.get(d.dir);
        // Into the trash, whatever the file system: deleted (Shift: for good, asked first).
        const how = d.dir === BIN ? 'move' : ctrl ? 'copy' : shift || there === dev ? 'move' : there === undefined ? null : 'copy';
        if (how === null) {
          asking = files.stat(d.dir).then(
            (e) => (devs.set(d.dir, e.dev), ghost.isConnected && update()),
            () => {},
          );
        } else if (how === 'copy' || !sources.every((s) => dirOf(s.path) === d.dir)) {
          target = { kind: 'dir', dir: d.dir, how, zone: d.zone };
        } else {
          sameDir = true;
        }
      } else {
        // 3. Page-owned Notepad window: one text file at a time (<= NOTEPAD_MAX; folders, multiple files, trashed, known non-text rejected).
        const np = openable.length && hit instanceof Element ? hit.closest<HTMLElement>('.np') : null;
        const npWin = np?.closest<HTMLElement>('.window') ?? null;
        if (np && npWin && !npWin.inert) {
          leaveWayland();
          const one = openable.length === 1 && !openable[0].dir && openable[0].entry!.size <= NOTEPAD_MAX ? openable[0] : null;
          const pk = one ? shell.previewOf(nameOf(one.path)) : null;
          if (one && (pk === 'text' || pk === 'sniff')) {
            target = { kind: 'notepad', path: one.path, zone: np };
          }
        } else {
          // 4. Wayland client surface (<canvas> directly inside a non-inert .window): offer text/uri-list via dnd.ts.
          const canvas = waylandPaths.length && hit instanceof HTMLCanvasElement && hit.parentElement?.classList.contains('window') ? hit : null;
          const box = canvas ? (canvas.parentElement as HTMLElement) : null;
          if (canvas && box && !box.inert) {
            const at = host.where({ clientX: x, clientY: y });
            const key = `${at.x} ${at.y}`;
            if (!wayland || key !== lastAt) {
              const first = !wayland;
              wayland = true;
              lastAt = key;
              host.send(first ? { type: 'drag', ...at, files: true, shell: true, paths: waylandPaths } : { type: 'drag', ...at, files: true, shell: true });
            }
            if (waylandEffect === 'copy') target = { kind: 'wayland', window: waylandWin };
          } else {
            leaveWayland();
          }
        }
      }
    }

    dropOver(target && 'zone' in target ? target.zone : null);
    const noDrop = !target && !asking && !sameDir;
    ghost.classList.toggle('no-drop', noDrop);
    ghost.classList.toggle('drop-ok', target !== null && (target.kind === 'wayland' || target.kind === 'notepad' || target.kind === 'app'));
    from.style.cursor = noDrop ? 'no-drop' : !target || target.kind === 'put' || (target.kind === 'dir' && target.how === 'move') ? '' : 'copy';

    if (!target || target.kind === 'put') tip.textContent = '';
    else if (target.kind === 'dir') {
      // Onto the trash with Shift: for good (asked first), as said.
      tip.textContent = target.dir === BIN && shift ? own.erase : fill(target.how === 'move' ? own.moveTo : own.copyTo, { dir: shell.name(target.dir) });
    } else if (target.kind === 'app') tip.textContent = fill(shell.words.openWith, { name: target.app.name });
    else if (target.kind === 'notepad') tip.textContent = notes.openInNotepad;
    else {
      const name = winName(target.window);
      tip.textContent = name ? fill(own.dropOn, { name }) : own.dropHere;
    }
  };

  const end = (): void => {
    h.set(null);
    clearHover();
    if (wayland) {
      wayland = false;
      host.send({ type: 'dragleave' });
    }
    if (openedMenu) {
      openedMenu = false;
      h.closeMenu();
    }
    screen.classList.remove('f-dragging');
    from.style.cursor = '';
    ghost.remove();
    dropOver(null);
    from.removeEventListener('pointermove', move);
    from.removeEventListener('pointerup', up);
    from.removeEventListener('pointercancel', end);
    from.removeEventListener('lostpointercapture', lost);
    doc.removeEventListener('keydown', key, true);
    doc.removeEventListener('keyup', key, true);
    if (from.hasPointerCapture(ev.pointerId)) from.releasePointerCapture(ev.pointerId);
  };
  const move = (e: PointerEvent): void => {
    if (let_go) return;
    [ctrl, shift, x, y] = [e.ctrlKey || e.metaKey, e.shiftKey, e.clientX, e.clientY];
    update();
  };
  const up = (): void => {
    // Let go while the place's file system is asked: it goes there once that is known, as it would have been said.
    if (!let_go && asking) return void ((let_go = true), asking.then(up));
    const t = target;
    if (t?.kind === 'wayland') {
      const at = host.where({ clientX: x, clientY: y });
      wayland = false;
      end();
      host.send({ type: 'drop', ...at, files: [], text: null, paths: waylandPaths });
      return;
    }
    if (t?.kind === 'app' && t.menu) openedMenu = true;
    end();
    if (!t) return;
    if (t.kind === 'put') return held.put!(x, y);
    if (t.kind === 'app') return host.launch(t.app.id, openable.map((i) => i.path));
    if (t.kind === 'notepad') return void t.zone.dispatchEvent(new CustomEvent('h5box-drop', { detail: t.path }));
    if (t.dir === BIN) return void trash.remove(boxed, shift).catch(shell.fail);
    const task = ops.transfer(sources, t.dir, t.how);
    void task.over.then(() => {
      for (const v of views) if (v.host.dir() === t.dir && task.made.length) v.select(task.made);
    });
  };
  // The pointer taken from it on the way (not by its letting go, which waits for where it goes): the drag ends.
  const lost = (e: PointerEvent): void => {
    if (e.pointerId === ev.pointerId && !let_go) end();
  };
  const key = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      return end();
    }
    if (let_go) return;
    [ctrl, shift] = [e.ctrlKey || e.metaKey, e.shiftKey];
    update();
  };
  from.addEventListener('pointermove', move);
  from.addEventListener('pointerup', up);
  from.addEventListener('pointercancel', end);
  from.addEventListener('lostpointercapture', lost);
  doc.addEventListener('keydown', key, true);
  doc.addEventListener('keyup', key, true);
  h.set({
    from,
    end,
    effect: (e, w) => {
      const nextWin = e === 'copy' && w && w > 0 ? w : null;
      if (!wayland || (e === waylandEffect && nextWin === waylandWin)) return;
      waylandEffect = e;
      waylandWin = nextWin;
      update();
    },
  });
  update();
}
