// What a lite box's shell does where just-bash, as patched for h5box
// (just-bash-patch.ts), asks: a redirection whose file cannot be opened.
// Imported for its effect by the worker's service (service.ts).

import * as justBash from 'just-bash/browser';

/** What strerror says of the errors opening a file gives, by name: bash's words for a redirection that fails. */
const OPEN_FAILURES: Record<string, string> = {
  EACCES: 'Permission denied',
  EPERM: 'Operation not permitted',
  EROFS: 'Read-only file system',
  ENOENT: 'No such file or directory',
  ENOTDIR: 'Not a directory',
  EISDIR: 'Is a directory',
  EEXIST: 'File exists',
  ENOSPC: 'No space left on device',
  ELOOP: 'Too many levels of symbolic links',
  ENAMETOOLONG: 'File name too long',
  EIO: 'Input/output error',
};

/** The errno name a file system's error starts with (just-bash's own say "ENOENT: no such file ..."). */
export function errorName(err: unknown): string | undefined {
  return /^(E[A-Z]+):/.exec(String((err as Error)?.message))?.[1];
}

const hooks = justBash.h5boxHooks;
if (!hooks) {
  throw new Error(
    'just-bash/browser is not patched for h5box (src/lite/just-bash-patch.ts): bundle it with scripts/build.mjs, ' +
      'or run Node with --import ./src/lite/just-bash-register.ts',
  );
}

// An error of the file system, as a status: other errors (a bug) still end the command line.
hooks.openFailure = (err) => OPEN_FAILURES[errorName(err) ?? ''];
