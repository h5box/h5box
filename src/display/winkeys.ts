// The desktop's keys for windows and its "show desktop" (docs/desktop.md 显示桌面与窗口的按键), in desktop.files.js: the
// desktop (desktop.ts) only looks, as a key goes down, whether Meta is held, and hands the key here once this script is
// there (before: the keys do nothing of the desktop's). Meta+D, and the taskbar's narrow button at its end, minimize
// every window shown and give the desktop the keyboard, and bring them back as they were if nothing was opened or raised
// meanwhile; Meta+arrows tile, maximize, restore or minimize the window with the keyboard (the display refuses what
// cannot be: update() of a tiled state, EOPNOTSUPP). All through update(), as the taskbar does. Alt is the programs'.

import type { WindowChange } from './display.ts';
import type { DisplayCall } from './page.ts';
import type { ScreenWindow } from './screen.ts';

/** What the desktop gives the keys. */
export interface WinKeysHost {
  call: DisplayCall;
  /** The windows of the last layout, bottom to top. */
  windows(): ScreenWindow[];
  /** The screen takes the keyboard (a window raised has it from then on), as after a taskbar button. */
  focus(): void;
  /** The desktop's view takes the keyboard (no window has it). */
  desk(): void;
}

export interface WinKeys {
  /** A key down with Meta held (the desktop's look, in the capture phase): taken if it is one of these. */
  key(ev: KeyboardEvent): void;
  /** The windows changed (the screen's layout). */
  layout(windows: ScreenWindow[]): void;
  /** The taskbar's button, Meta+D. */
  showDesktop(): void;
}

/** Meta+arrows: the change to the window with the keyboard (its state now, for down). */
const META: Record<string, (state: string) => WindowChange['state']> = {
  ArrowLeft: () => 'tiled-left',
  ArrowRight: () => 'tiled-right',
  ArrowUp: () => 'maximized',
  ArrowDown: (s) => (s === 'normal' ? 'minimized' : 'normal'),
};

export function createWinKeys(h: WinKeysHost): WinKeys {
  const update = (id: number, change: WindowChange): void => void (h.call('update', id, change) as Promise<void>).catch(() => {});
  /** The window show desktop gave the keyboard (null: the desktop), until a layout has it there: the layouts on their way say otherwise. */
  let gave: number | null | undefined;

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
      const { code } = ev;
      if (!ev.metaKey || ev.isComposing || ev.keyCode === 229 || ev.ctrlKey || ev.altKey || !(code === 'KeyD' || Object.hasOwn(META, code))) return;
      if (code === 'KeyD') showDesktop();
      else {
        // The window with the keyboard as given here (none: the desktop's), until a layout has it.
        const id = gave !== undefined ? gave : h.windows().find((x) => x.info.focused)?.id;
        const w = h.windows().find((x) => x.id === id);
        if (w) update(w.id, { state: META[code](w.info.state) });
      }
      ev.preventDefault();
      ev.stopPropagation();
    },
    layout(ws) {
      // Shown again (opened, raised, restored) once all were down: the next press minimizes again.
      if (saved && !armed) armed = saved.ids.every((id) => ws.find((w) => w.id === id)?.hidden !== false);
      else if (saved && ws.some((w) => !w.hidden)) saved = null;
      if (gave === null ? !ws.some((w) => w.info.focused) : !ws.some((w) => w.id === gave && !w.info.focused)) gave = undefined;
    },
    showDesktop,
  };
}
