// The desktop's keys for windows and its "show desktop" (docs/desktop.md 切换窗口与显示桌面), in desktop.files.js: the
// desktop (desktop.ts) only looks, as a key goes down, whether Alt or Meta is held, and hands the key here once this
// script is there (before: the keys do nothing of the desktop's). Alt+PageDown, Alt+PageUp (Alt+Tab, Alt+Shift+Tab where
// the browser gives them to the page) go through the windows in a panel, most recently used first; Meta+D, and the
// taskbar's narrow button at its end, minimize every window shown and give the desktop the keyboard, and bring them back
// as they were if nothing was opened or raised meanwhile; Meta+arrows tile, maximize, restore or minimize the window with
// the keyboard (the display refuses what cannot be: update() of a tiled state, EOPNOTSUPP). All through update(), as
// the taskbar does.

import type { WindowChange } from './display.ts';
import { windowWords } from './files/words.ts';
import type { DisplayCall } from './page.ts';
import type { ScreenWindow } from './screen.ts';
import type { Shell } from './shell.ts';

export const SWITCH_STYLE = `
.switch { position: absolute; inset: 0; margin: auto; width: fit-content; height: fit-content; z-index: 3; display: flex; flex-wrap: wrap; justify-content: center; gap: 6px;
  box-sizing: border-box; max-width: min(720px, 90%); max-height: 86%; overflow-y: auto; outline: none; padding: 12px; border-radius: 10px; background: var(--h5box-taskbar-background, rgb(18 22 32 / 88%)); color: var(--h5box-taskbar-color, #e8e8e8);
  box-shadow: 0 10px 34px rgb(0 0 0 / 50%); -webkit-backdrop-filter: blur(22px); backdrop-filter: blur(22px); font: 13px/1.3 var(--h5box-font, system-ui, sans-serif); }
.switch button { all: unset; box-sizing: border-box; width: 128px; height: 92px; padding: 10px 8px 6px; display: flex; flex-direction: column; align-items: center; gap: 8px;
  border: 2px solid transparent; border-radius: 7px; cursor: default; }
.switch button:hover { background: rgb(255 255 255 / 8%); }
.switch button[aria-selected="true"] { border-color: var(--h5box-accent, #6aa8ff); background: rgb(255 255 255 / 12%); }
.switch img { width: 40px; height: 40px; flex: none; }
.switch span { max-width: 100%; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
`;

/** What the desktop gives the keys. */
export interface WinKeysHost {
  root: ShadowRoot;
  lang: string;
  /** The taskbar's: it draws a window's button (its picture and name), here a cell of the panel. */
  shell: Shell;
  call: DisplayCall;
  /** The windows of the last layout, bottom to top. */
  windows(): ScreenWindow[];
  /** The screen takes the keyboard (a window raised has it from then on), as after a taskbar button. */
  focus(): void;
  /** The desktop's view takes the keyboard (no window has it). */
  desk(): void;
  /** The display is told no window has the keyboard (the one that had it hears leave): the panel's, while it is up. */
  hold(): void;
  /** The display's last layout is older than that word (DesktopHost.behind()). */
  behind(): boolean;
}

export interface WinKeys {
  /** A key down with Alt or Meta held (the desktop's look, in the capture phase): taken if it is one of these. */
  key(ev: KeyboardEvent): void;
  /** The windows changed (the screen's layout). */
  layout(windows: ScreenWindow[]): void;
  /** The taskbar's button, Meta+D. */
  showDesktop(): void;
  remove(): void;
}

/** Meta+arrows: the change to the window with the keyboard (its state now, for down). */
const META: Record<string, (state: string) => WindowChange['state']> = {
  ArrowLeft: () => 'tiled-left',
  ArrowRight: () => 'tiled-right',
  ArrowUp: () => 'maximized',
  ArrowDown: (s) => (s === 'normal' ? 'minimized' : 'normal'),
};

export function createWinKeys(h: WinKeysHost): WinKeys {
  const doc = h.root.ownerDocument;
  const label = windowWords(h.lang).switchWindows;
  const update = (id: number, change: WindowChange): void => void (h.call('update', id, change) as Promise<void>).catch(() => {});
  /** The window given the keyboard here (null: the desktop), until a layout has it there: the layouts on their way say otherwise. */
  let gave: number | null | undefined;
  /**
   * The window chosen before the display heard the panel's hold(): given the keyboard once a layout says it has. The hold
   * goes on the screen's port, update() as a call: another way, which may get there first (Firefox, loaded), and the
   * hold would then take the keyboard from the one chosen, none having it after.
   */
  let due: number | null = null;
  const activate = (id: number): void => {
    gave = id;
    if (h.behind()) due = id;
    else update(id, { focused: true });
    h.focus();
  };

  // --- switching: the panel, its windows (top to bottom, those with a taskbar button), the one chosen ---
  let panel: HTMLElement | null = null;
  let list: ScreenWindow[] = [];
  let at = 0;
  /** The window that had the keyboard as the panel came up (null: the desktop, or none): Esc gives it back. */
  let was: number | null = null;
  /** The one last chosen and the top it was chosen over, until a layout's top is another: a press quicker than the layouts goes on from it. */
  let first: [number, number | undefined] | null = null;
  const top = (ws: ScreenWindow[]): number | undefined => ws.filter((w) => w.modal?.owner == null).at(-1)?.id;
  const choose = (i: number): void => {
    at = (i + list.length) % list.length;
    [...panel!.children].forEach((b, j) => b.setAttribute('aria-selected', String(j === at)));
    // The one chosen in sight (the panel scrolls when there are many); not by scrollIntoView(), which may scroll the page.
    const b = panel!.children[at] as HTMLElement;
    panel!.setAttribute('aria-activedescendant', b.id);
    panel!.scrollTop = Math.min(Math.max(panel!.scrollTop, b.offsetTop + b.offsetHeight + 12 - panel!.clientHeight), b.offsetTop - 12);
  };
  const close = (): void => {
    const p = panel;
    panel = null;
    p?.remove();
    h.root.removeEventListener('keyup', onUp, true);
  };
  const pick = (i: number): void => {
    const w = list[i];
    close();
    if (!w) return;
    const t = top(h.windows());
    first = w.id === t ? null : [w.id, t];
    activate(w.id);
  };
  /** Esc, or a window of the panel's gone: the keyboard back where it was (the desktop where that window is gone too). */
  const cancel = (): void => {
    close();
    if (was !== null && h.windows().some((w) => w.id === was)) activate(was);
    else {
      gave = null;
      h.desk();
    }
  };
  // Alt let go: the one chosen. Other keys' ups are the screen's to ignore (it had none of their downs).
  function onUp(ev: Event): void {
    if ((ev as KeyboardEvent).key === 'Alt') pick(at);
  }
  const step = (back: boolean): void => {
    if (panel) return choose(at + (back ? -1 : 1));
    const ws = h.windows();
    list = ws.filter((w) => w.modal?.owner == null).reverse();
    const i = list.findIndex((w) => w.id === first?.[0]);
    if (i > 0) list.unshift(...list.splice(i, 1));
    if (!list.length) return;
    was = gave !== undefined ? gave : (ws.find((w) => w.info.focused)?.id ?? null);
    panel = doc.createElement('div');
    panel.className = 'switch';
    panel.tabIndex = -1;
    panel.setAttribute('role', 'listbox');
    panel.setAttribute('aria-label', label);
    list.forEach((w, i) => {
      const b = doc.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'option');
      b.id = `h5box-switch-${i}`;
      h.shell.decorate?.(b, w);
      // The window's own title (the taskbar's is its application's name).
      const title = w.info.title || w.info.appId || b.textContent || `window ${w.id}`;
      if (b.lastElementChild) b.lastElementChild.textContent = title;
      else b.textContent = title;
      b.title = title;
      b.addEventListener('pointerdown', (ev) => ev.preventDefault());
      b.addEventListener('click', () => pick(i));
      panel!.append(b);
    });
    h.root.append(panel);
    // The keyboard is the panel's: the display first (the window that had it hears leave), then the page's focus.
    h.hold();
    panel.focus({ preventScroll: true });
    // The focus gone elsewhere: to something of the screen's (a press there), that decides; else (another window of the
    // browser, the embedder's page) the display gives it back.
    panel.addEventListener('focusout', (ev) => {
      if (!panel) return;
      close();
      if (!h.root.contains(ev.relatedTarget as Node | null) && was !== null) update(was, { focused: true });
    });
    h.root.addEventListener('keyup', onUp, true);
    choose(back ? -1 : 1);
  };

  // --- show desktop: the windows it minimized (bottom to top) and the one with the keyboard, until one is shown again ---
  let saved: { ids: number[]; focused: number | null } | null = null;
  let armed = false;
  const showDesktop = (): void => {
    const ws = h.windows();
    const was = saved;
    saved = null;
    // Back (once all are down, or on their way: a second press before the layouts came).
    if (was) {
      for (const id of was.ids) update(id, { focused: true });
      gave = was.focused;
      return was.focused === null ? h.desk() : h.focus();
    }
    const shown = ws.filter((w) => !w.hidden && w.modal?.owner == null);
    gave = null;
    h.desk();
    if (!shown.length) return;
    saved = { ids: shown.map((w) => w.id), focused: ws.find((w) => w.info.focused)?.id ?? null };
    armed = false;
    for (const w of shown) update(w.id, { state: 'minimized' });
  };

  return {
    key(ev) {
      if (ev.isComposing || ev.keyCode === 229) return;
      const { code } = ev;
      const go = code === 'PageDown' || code === 'PageUp' || code === 'Tab';
      // While the panel is up every key is its (Ctrl, Meta with Alt too): none goes to the program.
      if (panel) {
        if (code === 'Escape') cancel();
        else if (go) step(code === 'PageUp' || ev.shiftKey);
      } else if (ev.ctrlKey) return;
      else if (ev.altKey && !ev.metaKey) {
        if (!go) return;
        step(code === 'PageUp' || ev.shiftKey);
      } else if (ev.metaKey && !ev.altKey && (code === 'KeyD' || Object.hasOwn(META, code))) {
        // The window with the keyboard as given here (none: the desktop's), until a layout has it: the layouts on their way say otherwise.
        const id = gave !== undefined ? gave : h.windows().find((x) => x.info.focused)?.id;
        const w = h.windows().find((x) => x.id === id);
        if (code === 'KeyD') showDesktop();
        else if (w) update(w.id, { state: META[code](w.info.state) });
      } else return;
      ev.preventDefault();
      ev.stopPropagation();
    },
    layout(ws) {
      if (due !== null && !h.behind()) {
        update(due, { focused: true });
        due = null;
      }
      // Shown again (opened, raised, restored) once all were down: the next press minimizes again.
      if (saved && !armed) armed = saved.ids.every((id) => ws.find((w) => w.id === id)?.hidden !== false);
      else if (saved && ws.some((w) => !w.hidden)) saved = null;
      if (first && top(ws) !== first[1]) first = null;
      if (gave === null ? !ws.some((w) => w.info.focused) : !ws.some((w) => w.id === gave && !w.info.focused)) gave = undefined;
      if (panel && list.some((w) => !ws.some((x) => x.id === w.id))) cancel();
    },
    showDesktop,
    remove: close,
  };
}
