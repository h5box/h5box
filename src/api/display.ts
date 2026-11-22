// The box's display as the embedder drives it (docs/display.md): box.display.

import type { DisplayInfo, DisplayOptions, InputEvent, WindowInfo } from '../display/index.ts';
import { E } from '../shared/errno.ts';
import { H5BoxError, type KernelLink } from './link.ts';

export type { DisplayInfo, DisplayOptions, InputEvent as DisplayInput, WindowInfo };

export class BoxDisplay {
  /** null: a lite box, which has none. */
  private readonly link: KernelLink | null;
  /** The environment programs the embedder starts get (H5Box.env). */
  private readonly env: () => Record<string, string>;

  constructor(link: KernelLink | null, env: () => Record<string, string>) {
    this.link = link;
    this.env = env;
  }

  private call<T>(op: string, ...args: unknown[]): Promise<T> {
    if (!this.link) return Promise.reject(new H5BoxError(`EOPNOTSUPP: box.display.${op}() is not available in a lite box, which has no kernel (docs/lite.md)`, E.OPNOTSUPP));
    return this.link.call<T>('display', op, ...args);
  }

  /**
   * Starts the display (again: resolves the same, or EBUSY for other options): clients may connect to `socket`
   * from now on, and programs started from now on get XDG_RUNTIME_DIR and WAYLAND_DISPLAY (H5Box.env).
   */
  async enable(options: DisplayOptions = {}): Promise<DisplayInfo> {
    const info = await this.call<DisplayInfo>('enable', options);
    Object.assign(this.env(), info.env);
    return info;
  }

  /** The windows on the output, bottom to top. */
  windows(): Promise<WindowInfo[]> {
    return this.call('windows');
  }

  /** A PNG of the output, or of one window (`window`: its id). */
  screenshot(options: { window?: number } = {}): Promise<Uint8Array> {
    return this.call('screenshot', options);
  }

  /** Pointer, button, wheel and key events, in order, as a page's input would come. */
  input(events: InputEvent[]): Promise<void> {
    return this.call('input', events);
  }

  /** Asks a window's program to close it (xdg_toplevel.close). */
  close(window: number): Promise<void> {
    return this.call('close', window);
  }
}
