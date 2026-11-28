// Where the box's user lives, and how a directory's path is written: what the display (display.ts, apps.ts) and the
// desktop on a page (desktop.ts, files/) both go by.

/** The home directory of the box's user (root). */
export const HOME = '/root';
/** The desktop: the launchers and files the desktop shows. */
export const DESKTOP = `${HOME}/Desktop`;

/**
 * An absolute path as its names say: without ".", "..", doubled or trailing slashes ("/root/../etc/" is "/etc"). What a
 * file window is shown by, and the display keeps for it: a directory's names, not how someone came to write them.
 */
export function plainPath(path: string): string {
  const names: string[] = [];
  for (const name of path.split('/')) {
    if (name === '..') names.pop();
    else if (name !== '' && name !== '.') names.push(name);
  }
  return `/${names.join('/')}`;
}
