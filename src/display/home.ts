// Where the box's user lives, and how a directory's path is written: what the display (display.ts, apps.ts) and the
// desktop on a page (desktop.ts, files/) both go by.

/** The home directory of the box's user (root). */
export const HOME = '/root';
/** The desktop: the launchers and files the desktop shows. */
export const DESKTOP = `${HOME}/Desktop`;
/** The home directory's trash (the freedesktop.org Trash specification 1.0): what is deleted, in `files`, and of each, where it was and when, in `info`. */
export const TRASH = `${HOME}/.local/share/Trash`;
/** The trash's things: a file window there shows the Recycle Bin. */
export const BIN = `${TRASH}/files`;
/** This PC (docs/desktop.md 此电脑): what a file window shows of the box's storage, no directory: its path ''. */
export const COMPUTER = '';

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

/** A path in the box as a file:// URI (RFC 8089), each segment percent-encoded. */
export const fileUri = (path: string): string => `file://${path.split('/').map(encodeURIComponent).join('/')}`;
/** Files and directories one drop may bring into the box (more: the drop is not taken, dnd.ts). */
export const MAX_DROP = 4096;
/** Longest path taken by a drop (Linux PATH_MAX, including NUL: byteLength must be < PATH_MAX). */
export const PATH_MAX = 4096;

/**
 * A POSIX UTF-8 locale (`ll[_CC].UTF-8`, or `C.UTF-8`, never with `@modifier`) for language `tag` (BCP 47, as
 * `navigator.language`, or POSIX):
 * 1. Empty, `C`, `POSIX`, `und`, or a tag `Intl.Locale` rejects gives `C.UTF-8`.
 * 2. A POSIX locale (`ll_CC[.codeset][@mod]`) keeps `ll_CC`, sets codeset to `UTF-8`, and drops `@mod`.
 * 3. BCP 47 uses `new Intl.Locale(tag).maximize()` for language and region; a non-2-letter region (such as `419`) is
 *    replaced with `new Intl.Locale(language).maximize().region` (extensions and script subtags do not appear in the
 *    result and only influence the region via `maximize()`).
 * 4. Anything not matching `^[a-z]{2,3}(_[A-Z]{2})?\.UTF-8$` falls back to `C.UTF-8`.
 */
export function posixLocale(tag: string | undefined): string {
  const t = tag?.trim();
  if (!t || /^(C|POSIX)(?:\.[^@]*)?(?:@.*)?$/.test(t)) return 'C.UTF-8';
  const posix = /^([a-z]{2,3}_[A-Z]{2})(?:\.[^@]*)?(?:@.*)?$/.exec(t);
  if (posix) return `${posix[1]}.UTF-8`;
  try {
    const parsed = new Intl.Locale(t);
    if (!parsed.language || parsed.language === 'und') return 'C.UTF-8';
    const max = parsed.maximize();
    const lang = max.language;
    let region = max.region;
    if (!region || !/^[A-Z]{2}$/.test(region)) {
      const r = new Intl.Locale(lang).maximize().region;
      region = r && /^[A-Z]{2}$/.test(r) ? r : undefined;
    }
    const out = region ? `${lang}_${region}.UTF-8` : `${lang}.UTF-8`;
    return /^[a-z]{2,3}(_[A-Z]{2})?\.UTF-8$/.test(out) ? out : 'C.UTF-8';
  } catch {
    return 'C.UTF-8';
  }
}
