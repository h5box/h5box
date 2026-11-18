// What a lite box's shell does where just-bash, as patched for h5box
// (just-bash-patch.ts), asks: a redirection whose file cannot be opened, and
// a script file to run, whose `#!` line may name an interpreter other than
// the shell. Imported for its effect by the worker's service (service.ts).

import * as justBash from 'just-bash/browser';
import type { ExecResult } from 'just-bash/browser';
import type { ScriptCall } from './just-bash-patch.ts';

/**
 * strerror's words (Linux's, as toolbox.c has them) for the errors of opening a file and of running one, by
 * name: every errno the file systems here give, a mounted directory's too (dirfs.ts, shared/dir-access.ts).
 */
const STRERROR: Record<string, string> = {
  EPERM: 'Operation not permitted',
  ENOENT: 'No such file or directory',
  EIO: 'Input/output error',
  EBADF: 'Bad file descriptor',
  EACCES: 'Permission denied',
  EBUSY: 'Device or resource busy',
  EEXIST: 'File exists',
  EXDEV: 'Invalid cross-device link',
  ENOTDIR: 'Not a directory',
  EISDIR: 'Is a directory',
  EINVAL: 'Invalid argument',
  EFBIG: 'File too large',
  ENOSPC: 'No space left on device',
  EROFS: 'Read-only file system',
  ENAMETOOLONG: 'File name too long',
  ENOSYS: 'Function not implemented',
  ENOTEMPTY: 'Directory not empty',
  ELOOP: 'Too many levels of symbolic links',
  EOPNOTSUPP: 'Operation not supported',
  ETIMEDOUT: 'Connection timed out',
};

/** The errno name a file system's error starts with (just-bash's own say "ENOENT: no such file ..."). */
export function errorName(err: unknown): string | undefined {
  return /^(E[A-Z]+):/.exec(String((err as Error)?.message))?.[1];
}

/** Interpreters that are the shell itself: the script runs as just-bash runs any (`#!/bin/sh -e` keeps no option). */
const SHELLS = new Set(['sh', 'bash']);
/** Scripts one run goes through at most, the first one too (Linux: "4 levels of binfmt rewrites", fs/exec.c). */
const MAX_SCRIPTS = 4;

/** A script's first line, `#!INTERPRETER [ARGUMENT]`, as Linux reads it: the rest of the line after the interpreter is one argument. */
export function shebang(text: string): { interpreter: string; arg?: string } | null {
  if (!text.startsWith('#!')) return null;
  const end = text.indexOf('\n');
  const line = text.slice(2, end < 0 ? undefined : end).replace(/^[ \t]+|[ \t\r]+$/g, '');
  if (!line) return null;
  const at = line.search(/[ \t]/);
  return at < 0 ? { interpreter: line } : { interpreter: line.slice(0, at), arg: line.slice(at).replace(/^[ \t]+/, '') };
}

/** bash's words for a script whose interpreter cannot run, and its status (126). */
function badInterpreter(path: string, interpreter: string, error: string): ExecResult {
  return { stdout: '', stderr: `bash: ${path}: ${interpreter}: bad interpreter: ${STRERROR[error]}\n`, exitCode: 126 };
}

/**
 * Runs a script file as Linux and bash do: `#!INTERPRETER [ARGUMENT]` runs
 * `INTERPRETER [ARGUMENT] SCRIPT ARGS...`. There are no programs here, so the
 * interpreter is a command found by its last name (a host command, one of
 * just-bash's), or by NAME for `#!/usr/bin/env NAME [ARGS]`; or else a script
 * of the file system, itself run so. sh and bash, a file without `#!`, and one
 * whose interpreter is a file without it (bash runs that as a shell script on
 * the kernel's ENOEXEC) run as just-bash runs them.
 */
async function runScript(call: ScriptCall): Promise<ExecResult> {
  let text: string;
  try {
    text = await call.fs.readFile(call.path);
  } catch {
    return call.shell(); // which says what is wrong with it
  }
  const line = shebang(text);
  if (!line) return call.shell();
  let name = line.interpreter.slice(line.interpreter.lastIndexOf('/') + 1);
  const env = name === 'env';
  let extra = line.arg === undefined ? [] : [line.arg];
  let shown = line.interpreter;
  if (env) {
    // As `env -S`: the name, then its arguments.
    const words = (line.arg ?? '').split(/[ \t]+/).filter((w) => w && w !== '-S');
    if (!words.length) return badInterpreter(call.path, shown, 'ENOENT');
    [name, ...extra] = words;
    shown = `${line.interpreter} ${name}`;
  }
  if (SHELLS.has(name)) return call.shell();
  if (call.commands.has(name)) {
    // By its stub's path, as a program is run: not a builtin or function of that name (`wait`, say).
    const stub = `/usr/bin/${name}`;
    return call.run((await call.fs.exists(stub)) ? stub : name, [...extra, call.path, ...call.args]);
  }
  if (env) return badInterpreter(call.path, shown, 'ENOENT');
  // An interpreter that is a script of the file system.
  const path = call.fs.resolvePath(call.cwd, line.interpreter);
  const st = await call.fs.stat(path).catch(() => null);
  if (!st) return badInterpreter(call.path, shown, 'ENOENT');
  if (st.isDirectory || !(st.mode & 0o111)) return badInterpreter(call.path, shown, 'EACCES');
  if (!shebang(await call.fs.readFile(path).catch(() => ''))) return call.shell();
  if (call.depth + 1 >= MAX_SCRIPTS) return badInterpreter(call.path, shown, 'ELOOP');
  return call.script(path, [...extra, call.path, ...call.args]);
}

const hooks = justBash.h5boxHooks;
if (!hooks) {
  throw new Error(
    'just-bash/browser is not patched for h5box (src/lite/just-bash-patch.ts): bundle it with scripts/build.mjs, ' +
      'or run Node with --import ./src/lite/just-bash-register.ts',
  );
}

// An error of the file system, as a status: other errors (a bug) still end the command line.
hooks.openFailure = (err) => STRERROR[errorName(err) ?? ''];
hooks.script = runScript;
