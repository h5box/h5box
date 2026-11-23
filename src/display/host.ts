// What the display needs of whoever hosts it: the connections of its clients, with the bytes and descriptors
// they carry, and the bytes of the files clients share with it. The kernel hosts it (kernel/display.ts), also
// when it is attached to a page, whose painter it lends those bytes (screen.ts); nothing here is a type of the
// kernel's.

/** A descriptor a client sent, or a file the host made: a number that names the open file to the host. */
export type FileHandle = number;

export interface ClientConnection {
  /** The process that connected. */
  readonly pid: number;
  /** The bytes that came next, with the descriptors that came with them (the display's to release); no bytes at the end. */
  receive(): Promise<{ data: Uint8Array; files: FileHandle[] }>;
  /** Sends `data` and `files` (the handles stay the display's); resolves once the client's side took it all, rejects once it is gone. */
  send(data: Uint8Array, files: FileHandle[]): Promise<void>;
  /** Ends the connection. */
  close(): void;
}

export interface DisplayHost {
  /** Listens at `path` in the box (missing directories are made, the last one only its owner may enter). */
  listen(path: string): void;
  /** The next client that connects. */
  accept(): Promise<ClientConnection>;
  /**
   * `length` bytes from `offset` of `file`, as the client sees them: where a process maps that range writable and
   * shared, a view of that process's memory (the file has them only once it writes back), else the file's
   * contents; null where it has no such bytes. A view must not be kept: the process may go, its memory grow.
   */
  read(file: FileHandle, offset: number, length: number): Uint8Array | null;
  /**
   * read(), for another thread to read later (the page's painter, screen.ts): a view of the process's memory, which
   * is not given to another process until done() (the process may still unmap the range or go meanwhile), or a copy
   * of the file's contents.
   */
  lend(file: FileHandle, offset: number, length: number): { bytes: Uint8Array; done(): void } | null;
  /** A new file holding `data`, sealed against change (a keymap). */
  createFile(data: Uint8Array): FileHandle;
  /** A new pipe: its reading end and its writing end (the clipboard's text from a client). */
  pipe(): { read: FileHandle; write: FileHandle };
  /** The next bytes of `file` (a pipe's reading end), at most `max`: none at its end; null if none came within `ms`. */
  readSome(file: FileHandle, max: number, ms: number): Promise<Uint8Array | null>;
  /** Writes all of `data` to `file` (a pipe a client gave): false if its reader went, or it did not take it all within `ms`. */
  writeAll(file: FileHandle, data: Uint8Array, ms: number): Promise<boolean>;
  /** Lets go of a handle. */
  release(file: FileHandle): void;
  /**
   * Puts dropped files into the box at `path` (made), read-only and read in place from their Blobs (a Blob mount);
   * `path` of each is below it, a directory's Blob is null. A host without it takes no dropped files (dnd.ts).
   */
  mountFiles?(path: string, files: { path: string; blob: Blob | null }[]): Promise<void>;
  /** Takes what mountFiles() put at `path` out of the box (and the directory made for it): false while something uses it. */
  unmountFiles?(path: string): Promise<boolean>;
  /**
   * The GPU worker of process `pid` (src/gpu), if it has one; a host that has none at all (Node) leaves this out,
   * and the display offers no h5box_gpu_v1.
   */
  gpu?(pid: number): GpuLink | null;
}

/** A process's GPU worker, as the display talks to it about the windows the process draws with EGL. */
export interface GpuLink {
  /** Window surface `key`'s canvas on the page, which goes to the worker (null: none, no page shows the display). */
  canvas(key: number, canvas: OffscreenCanvas | null): void;
  /** Window surface `key`'s next frame: RGBA as its drawing buffer holds it (premultiplied), rows top to bottom; null if none comes within `ms`. */
  capture(key: number, ms: number): Promise<{ width: number; height: number; rgba: Uint8Array } | null>;
}
