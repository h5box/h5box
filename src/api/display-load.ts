// The page's side of the display (screen.js, shell.js, desktop.js, next to h5box.js) asked for all at once.

import type { ScreenOptions } from '../display/page.ts';
import { E } from '../shared/errno.ts';

export type PageModule = typeof import('../display/page.ts');

/** What BootOptions.preload names, of the page's side: the modules to ask for beside screen.js. */
export function preloadModules(preload: 'display' | 'desktop' | undefined): string[] {
  return preload === 'desktop' ? ['shell.js', 'desktop.js'] : [];
}

/** Which of screen.js's own modules an attach with `options` loads (src/display/page.ts attachScreen). */
export function screenModules(options: Pick<ScreenOptions, 'shell' | 'desktop'> = {}): string[] {
  const shell = options.shell !== false;
  return [...(shell ? ['shell.js'] : []), ...(shell && options.desktop ? ['desktop.js'] : [])];
}

/**
 * screen.js from the directory `base` (a URL ending in "/"), and with it `modules`, the ones screen.js asks for next
 * (screenModules(), preloadModules()): they are requested together, so that screen.js's own imports of them (which
 * name the same URLs) find them in the module map. A module that cannot be loaded fails where screen.js imports it,
 * as it would have without this.
 */
export function loadScreen(base: string | URL, modules: string[]): Promise<PageModule> {
  const load = (name: string): Promise<unknown> => {
    const url = new URL(name, base).href;
    // Not every browser says which module did not come (WebKit: "Importing a module script failed.").
    return import(/* @vite-ignore */ url).catch((err: unknown) => {
      if (err instanceof TypeError && !err.message.includes(url)) err.message += ` (${url})`;
      throw err;
    });
  };
  for (const name of modules) load(name).catch(() => {});
  return load('screen.js') as Promise<PageModule>;
}

/** What an attach needs, asked for ahead of it: the page's modules and the painter's worker (display.worker.js). */
export class ScreenLoad {
  readonly module: Promise<PageModule>;
  private worker: Worker | null;
  private failure: string | null = null;

  constructor(base: URL, modules: string[]) {
    this.module = loadScreen(base, modules);
    // Whoever attaches hears of it; no one else need.
    this.module.catch(() => {});
    const worker = (this.worker = new Worker(new URL('display.worker.js', base), { name: 'h5box-display' }));
    // A script that did not load says so once: before the screen listens, it is kept for it.
    worker.addEventListener('error', (ev) => (this.failure = ev.message || 'it could not be loaded'), { once: true });
  }

  /** The painter's worker, once: it is the screen's from here. Throws what went wrong with it before. */
  takeWorker(): Worker {
    const worker = this.worker;
    if (!worker) throw new Error('the painter was taken');
    this.worker = null;
    if (this.failure !== null) {
      worker.terminate();
      throw Object.assign(new Error(`EIO: the display's worker (display.worker.js) did not start: ${this.failure}`), { errno: E.IO });
    }
    return worker;
  }

  /** The painter is not needed (the attach failed, or the box is gone). */
  discard(): void {
    this.worker?.terminate();
    this.worker = null;
  }
}
