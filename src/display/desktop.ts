// The desktop (dist/desktop.js, docs/desktop.md): the default shell's desktop mode, which box.display.attach(el,
// { desktop }) asks for: the box's launchers on the desktop (~/Desktop), a taskbar with a launcher of its
// applications, a button for each window and a clock. It lists, draws and starts applications through the display's
// public calls (apps, icon, launch), as box.display does.

/** The desktop's own words; the built-in ones are Chinese or English, by the language. `{name}`, `{status}` are filled in. */
export interface DesktopStrings {
  /** The launchers on the desktop, as a group. */
  desktop: string;
  /** The taskbar's launcher button, and its menu. */
  launcher: string;
  /** The taskbar. */
  taskbar: string;
  /** The launcher with no application in it. */
  empty: string;
  /** An application starting, until its first window shows: `{name}`. */
  starting: string;
  /** An application that quit before it showed a window: `{name}`, and `{status}` (its exit code, or the signal). */
  failed: string;
  /** The window frame's buttons. */
  minimize: string;
  maximize: string;
  restore: string;
  close: string;
}

/** box.display.attach(el, { desktop }): the desktop's options (structured-cloned into a frame: data only). */
export interface DesktopOptions {
  /** The language of the applications' names and of the desktop's own words: navigator.language by default. */
  lang?: string;
  /** The applications the launcher lists, by id, in this order: by default every one not NoDisplay, by name. */
  apps?: string[];
  /** Words of the desktop's own, in place of the built-in ones. */
  strings?: Partial<DesktopStrings>;
  /**
   * CSS custom properties of the desktop (`--h5box-…`, docs/desktop.md), set on the screen: on a page the container
   * may carry them too, which a box in a frame cannot see.
   */
  style?: Record<string, string>;
  /** More environment for the applications it starts (box.display.launch()'s `env`). */
  env?: Record<string, string>;
}
