// Uploads into the box. react-file-manager uploads each file with an XMLHttpRequest that POSTs it, as form data, to the
// URL it is given (its `fileUploadConfig`); the build puts this class where it says XMLHttpRequest (esbuild's inject,
// scripts/build.mjs), and it writes the form's `file` into the box through window.h5box.files instead, a piece at a
// time, telling the progress as XMLHttpRequest does. Its `path` field is the folder (what main.tsx's onFileUploading
// gives). Nothing else in the page makes such requests: any other URL fails.

import { FILE_CHUNK } from '../../../src/shared/app-api.ts';
import type { PageFiles } from '../../../src/portal/app.ts';
import { boxPath, freeName, join } from './box.ts';

/** The URL main.tsx gives react-file-manager to upload to. */
export const UPLOAD_URL = 'h5box:upload';

/** Where an upload writes, set by main.tsx (the page's window.h5box.files). */
export const uploads: { files: PageFiles | null; done: (path: string) => void } = { files: null, done: () => {} };

type Listener = ((ev: ProgressEvent) => void) | null;

/**
 * Writes `file` to `path` in pieces, calling `progress` with the bytes written; stops (false) once `stopped()`. With
 * `exclusive`, the first piece makes the file, EEXIST where anything is there already.
 */
export async function writeInPieces(files: PageFiles, path: string, file: Blob, progress: (bytes: number) => void, stopped: () => boolean, exclusive = false): Promise<boolean> {
  if (file.size === 0) {
    await files.write(path, new Uint8Array(0), { exclusive });
    return true;
  }
  for (let at = 0; at < file.size; at += FILE_CHUNK) {
    if (stopped()) return false;
    await files.write(path, file.slice(at, at + FILE_CHUNK), at > 0 ? { append: true } : { exclusive });
    progress(Math.min(file.size, at + FILE_CHUNK));
  }
  return true;
}

/** How many names a new file tries before it gives up (EEXIST). */
const TRIES = 20;

/**
 * Writes `file` as a new file of directory `dir`, never over one there: `name`, else a free name ("a (2).txt", by what
 * the directory has, `taken` at first), each made exclusively; returns its path, or null once `stopped()` (what was
 * made of it removed).
 */
export async function writeNew(files: PageFiles, dir: string, name: string, file: Blob, progress: (bytes: number) => void, stopped: () => boolean, taken = new Set<string>()): Promise<string | null> {
  for (let tries = 1; ; tries++) {
    const path = join(dir, freeName(name, taken, false));
    let made = false;
    const told = (bytes: number): void => {
      made = true;
      progress(bytes);
    };
    try {
      if (await writeInPieces(files, path, file, told, stopped, true)) return path;
      // Stopped: what it made goes, and only that.
      if (made) await files.remove(path).catch(() => {});
      return null;
    } catch (err) {
      if ((err as { code?: string }).code !== 'EEXIST' || tries >= TRIES) throw err;
      taken = new Set([...taken, path.slice(path.lastIndexOf('/') + 1), ...(await files.list(boxPath(dir))).map((e) => e.name)]);
    }
  }
}

/** What react-file-manager uses of an XMLHttpRequest. */
export class BoxUpload {
  readonly upload: { onprogress: Listener } = { onprogress: null };
  onload: Listener = null;
  onerror: Listener = null;
  status = 0;
  statusText = '';
  response: unknown = null;
  withCredentials = false;
  private url = '';
  private aborted = false;

  open(_method: string, url: string, _async = true): void {
    this.url = url;
  }

  setRequestHeader(): void {}

  abort(): void {
    this.aborted = true;
  }

  send(body: FormData): void {
    const fire = (l: Listener, loaded = 0, total = 0): void => l?.({ lengthComputable: total > 0, loaded, total } as ProgressEvent);
    const fail = (message: string): void => {
      this.status = 0;
      this.statusText = message;
      this.response = { error: message };
      fire(this.onerror);
    };
    const file = body.get('file');
    const dir = body.get('path');
    const files = uploads.files;
    if (this.url !== UPLOAD_URL || !files || !(file instanceof File) || typeof dir !== 'string') {
      queueMicrotask(() => fail(`EINVAL: no upload to ${this.url}`));
      return;
    }
    // A new file, never over one: by a free name if the folder has one by its name meanwhile.
    const path = join(dir, file.name);
    writeNew(files, dir, file.name, file, (bytes) => fire(this.upload.onprogress, bytes, file.size), () => this.aborted).then(
      (made) => {
        if (made === null) {
          // Cancelled: not half a file (writeNew removed it).
          uploads.done(path);
          return;
        }
        this.status = 200;
        this.statusText = 'OK';
        this.response = { path: made };
        uploads.done(made);
        fire(this.onload);
      },
      (err) => {
        if (!this.aborted) fail(String((err as Error).message ?? err));
        // What was written of it stays: the box has it as it is, and the list shows it.
        uploads.done(path);
      },
    );
  }
}

export { BoxUpload as XMLHttpRequest };
