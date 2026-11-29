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
.switch { position: absolute; left: 50%; top: 45%; transform: translate(-50%, -50%); z-index: 3; display: flex; flex-wrap: wrap; justify-content: center; gap: 6px;
  max-width: min(720px, 90%); padding: 12px; border-radius: 10px; background: var(--h5box-taskbar-background, rgb(18 22 32 / 88%)); color: var(--h5box-taskbar-color, #e8e8e8);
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
  const activate = (id: number): void => {
    update(id, { focused: true });
    h.focus();
  };

  // --- switching: the panel, its windows (top to bottom, those with a taskbar button), the one chosen ---
  let panel: HTMLElement | null = null;
  let list: ScreenWindow[] = [];
  let at = 0;
  const choose = (i: number): void => {
    at = (i + list.length) % list.length;
    [...panel!.children].forEach((b, j) => b.setAttribute('aria-selected', String(j === at)));
  };
  const close = (): void => {
    panel?.remove();
    panel = null;
    h.root.removeEventListener('keyup', onUp, true);
    doc.defaultView?.removeEventListener('blur', close);
  };
  const pick = (i: number): void => {
    const w = list[i];
    close();
    if (w) activate(w.id);
  };
  // Alt let go: the one chosen. Other keys' ups are the screen's to ignore (it had none of their downs).
  function onUp(ev: Event): void {
    if ((ev as KeyboardEvent).key === 'Alt') pick(at);
  }
  const step = (back: boolean): void => {
    if (panel) return choose(at + (back ? -1 : 1));
    list = h.windows().filter((w) => w.modal?.owner == null).reverse();
    if (list.length < 2) return void (list[0] && activate(list[0].id));
    panel = doc.createElement('div');
    panel.className = 'switch';
    panel.setAttribute('role', 'listbox');
    panel.setAttribute('aria-label', label);
    list.forEach((w, i) => {
      const b = doc.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'option');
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
    h.root.addEventListener('keyup', onUp, true);
    doc.defaultView?.addEventListener('blur', close);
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
      return was.focused === null ? h.desk() : h.focus();
    }
    const shown = ws.filter((w) => !w.hidden && w.modal?.owner == null);
    h.desk();
    if (!shown.length) return;
    saved = { ids: shown.map((w) => w.id), focused: ws.find((w) => w.info.focused)?.id ?? null };
    armed = false;
    for (const w of shown) update(w.id, { state: 'minimized' });
  };

  return {
    key(ev) {
      if (ev.isComposing || ev.keyCode === 229 || ev.ctrlKey) return;
      const { code } = ev;
      if (ev.altKey && !ev.metaKey) {
        // While the panel is up every key is its: none goes to the program.
        if (code === 'PageDown' || code === 'PageUp' || code === 'Tab') step(code === 'PageUp' || (code === 'Tab' && ev.shiftKey));
        else if (code === 'Escape' && panel) close();
        else if (!panel) return;
      } else if (ev.metaKey && !ev.altKey && (code === 'KeyD' || Object.hasOwn(META, code))) {
        const w = h.windows().find((x) => x.info.focused);
        if (code === 'KeyD') showDesktop();
        else if (w) update(w.id, { state: META[code](w.info.state) });
      } else return;
      ev.preventDefault();
      ev.stopPropagation();
    },
    layout(ws) {
      // Shown again (opened, raised, restored) once all were down: the next press minimizes again.
      if (saved && !armed) armed = saved.ids.every((id) => ws.find((w) => w.id === id)?.hidden !== false);
      else if (saved && ws.some((w) => !w.hidden)) saved = null;
      if (panel && list.some((w) => !ws.some((x) => x.id === w.id))) close();
    },
    showDesktop,
    remove: close,
  };
}
