// window.h5box of an application package's page (docs/app-packages.md 第 5 步): its messages with the screen.
//
//   page → its parent window (the screen's document), with a MessagePort:  AppCall
//   screen → page, on that port:                                          AppReply
//
// The page's side is portal/app.ts (portal.app.js, which the shim loads when the page first uses window.h5box); the
// screen's is display/webwin.ts, which takes an AppCall only from the contentWindow of a web window's iframe, of its
// own origin, and makes it as the display's call `files` for that window; the display makes it only for a package's
// window (Display.packageOf()), the kernel checks the arguments again and does it (kernel/page-files.ts).

import { errnoName } from './errno.ts';

export const APP_CALL = 'h5box-app';
/** The script with window.h5box's calls (dist/portal.app.js), next to portal.sw.js. */
export const APP_SCRIPT = 'portal.app.js';
/** Where portal.app.js leaves what it gives (Symbol.for), and the version of it that the shim of this build takes. */
export const APP_GLOBAL = 'h5box-portal-app';
export const APP_VERSION = 1;

/** window.h5box.files's calls, as the screen passes them on. */
export const FILE_OPS = ['read', 'write', 'list', 'stat', 'mkdir', 'rename', 'remove', 'copy'] as const;
export type FileOp = (typeof FILE_OPS)[number];
/** window.h5box.files's methods (portal/app.ts): FILE_OPS and blob(), which reads as read() does. */
export const PAGE_FILE_METHODS = ['read', 'blob', 'write', 'list', 'stat', 'mkdir', 'rename', 'remove', 'copy'] as const;
/** The most bytes one read or write call moves: the page's side splits larger ones. */
export const FILE_CHUNK = 1 << 20;

export interface AppCall {
  type: typeof APP_CALL;
  op: FileOp;
  args: unknown[];
}

export type AppReply = { ok: true; value: unknown } | { ok: false; code: string; errno: number; message: string };

/** `data` if it is an AppCall (of a known op, with at most a few arguments), else null. */
export function appCall(data: unknown): AppCall | null {
  const m = data as Partial<AppCall> | null;
  if (typeof m !== 'object' || m === null || m.type !== APP_CALL) return null;
  if (typeof m.op !== 'string' || !(FILE_OPS as readonly string[]).includes(m.op)) return null;
  if (!Array.isArray(m.args) || m.args.length > 3) return null;
  return { type: APP_CALL, op: m.op as FileOp, args: m.args };
}

/** The reply for a failure: its errno and name (its code, else the errno's; EIO where it has neither). */
export function appFailure(err: unknown): Extract<AppReply, { ok: false }> {
  const e = err as { code?: unknown; errno?: unknown; message?: unknown } | null;
  const errno = typeof e?.errno === 'number' && e.errno > 0 ? e.errno : 5;
  const code = typeof e?.code === 'string' && /^E[A-Z0-9]+$/.test(e.code) ? e.code : errnoName(errno);
  return { ok: false, code, errno, message: String(e?.message ?? err) };
}
