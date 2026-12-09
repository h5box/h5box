// What the display needs of whoever hosts it: the connections of its clients, with the bytes and descriptors
// they carry, and the bytes of the files clients share with it. The kernel hosts it (kernel/display.ts), also
// when it is attached to a page, whose painter it lends those bytes (screen.ts); nothing here is a type of the
// kernel's.

/** A descriptor a client sent, or a file the host made: a number that names the open file to the host. */
export type FileHandle = number;

export interface ClientConnection {
  /** The process that connected, and its user (the session bus says it; none: unknown). */
  readonly pid: number;
  readonly uid?: number;
  /** The bytes that came next, with the descriptors that came with them (the display's to release); no bytes at the end. */
  receive(): Promise<{ data: Uint8Array; files: FileHandle[] }>;
  /** Sends `data` and `files` (the handles stay the display's); resolves once the client's side took it all, rejects once it is gone. */
  send(data: Uint8Array, files: FileHandle[]): Promise<void>;
  /** Ends the connection. */
  close(): void;
  /**
   * Resolves once the client, having read all that was sent (send() resolved) so far, looks for more (a read finds
   * nothing or waits, a poll finds no input), or `ms` after it read it all without looking, or is gone; a host
   * without it: at once.
   */
  idle?(ms: number): Promise<void>;
}

/** A socket the host listens at. */
export interface Listener {
  /** The next client that connects. */
  accept(): Promise<ClientConnection>;
}

export interface DisplayHost {
  /** Listens at `path` in the box (missing directories are made, the last one only its owner may enter). */
  listen(path: string): Listener;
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
  /** The box's files as root has them, for its applications (apps.ts); a host without them has no applications. */
  boxFiles?: BoxFiles;
  /**
   * Starts `path` with `argv` (not through a shell), `env` and working directory `cwd`: its process id once started, and
   * when it ends, its wait status and the end of what it wrote to stderr (its stdout and the rest go nowhere).
   * `loading` hears when the process begins to load a program it executes in its place (`on`), and when that is done
   * (`unfetched`: its bytes could not be fetched, kernel/fs/image.ts), not of the processes under it; `off` stops that.
   */
  spawn?(
    path: string,
    argv: string[],
    env: Record<string, string>,
    cwd: string,
    loading?: (on: boolean, unfetched?: boolean) => void,
  ): Promise<{ pid: number; exited: Promise<{ status: number; stderr: string }>; off(): void }>;
  /**
   * Process `pid`, as far as whose its windows are goes (an agent's, docs/display.md 输入的来源与仲裁): its group (what
   * the host started it, or the process it came of, as: one object for all of them while any is left) and whether it
   * is on a terminal; its parent's process id and its program's name; null if there is no such process. A host without it: no window is told to be an agent's.
   */
  process?(pid: number): { group: object | null; terminal: boolean; parent?: number; name?: string } | null;
  /**
   * Loads the session bus (display.bus.js: portal.ts and what it needs), when the first process connects to it
   * (bus-gate.ts); a host that has none rejects (each connection is closed, logged).
   */
  loadBus(): Promise<typeof import('./portal.ts')>;
  /** Loads the PNG encoder (display.png.js: png.ts) on the first capture()/screenshot(). */
  loadPng(): Promise<typeof import('./png.ts')>;
  /** Loads the applications registry (display.apps.js: apps.ts) on first apps()/icon()/launch()/watchApps()/desktop attach. */
  loadApps(): Promise<typeof import('./apps.ts')>;
}

/** The box's files, paths absolute, symbolic links followed (but by copyDir()). */
export interface BoxFiles {
  /**
   * The names in directory `path`, each with whether it is a directory; null if `path` is no directory. Where the storage
   * must be asked first (a directory's handle not read yet), once it has been.
   */
  list(path: string): Promise<{ name: string; dir: boolean }[] | null>;
  /**
   * What `path` is (its links followed): a directory or not, its permission bits and size, which file it is; null if there
   * is nothing. Where the storage must be asked first (a directory's handle not read yet), once it has been.
   */
  stat(path: string): Promise<{ dir: boolean; mode: number; size: number; dev?: number; ino?: number } | null>;
  /** The bytes of file `path`; null if there is none, or it has more than `max`. */
  read(path: string, max: number): Promise<Uint8Array | null>;
  /** Makes directory `path` with a copy of each file and symbolic link in directory `from` (a new home's ~/Desktop of /etc/skel's). */
  copyDir(from: string, path: string): Promise<void>;
  /**
   * Calls `changed` when a name in one of `dirs` comes, goes or has its file written (or, of one that is not there,
   * when the nearest directory above it that is gets a name), and when the box's mounts change; returns what stops it.
   */
  watch(dirs: string[], changed: () => void): () => void;
  /**
   * Calls `changed` when a name in directory `path` comes, goes, is written or has its attributes changed; returns what
   * stops it. Nothing where `path` is no directory. A host without it: the shell's views are told of no change.
   */
  watchDir?(path: string, changed: () => void): () => void;
  /** The external storage the embedder mounted (not the drops' mounts): where, and whether the shell may change it; named as `given` says. */
  places?(given?: unknown): FilePlace[];
  /** What the file system `path` is on is stored on, and its room as the storage says now (none where it cannot say). */
  space?(path: string): Promise<PlaceSpace>;
  /** Calls `changed` when the box's mounts change; returns what stops it. */
  watchMounts?(changed: () => void): () => void;
}

/**
 * A place the shell's file views offer (docs/desktop.md 文件窗口): the home directory, the desktop, the box's own file
 * system from its root, or external storage the embedder mounted (`name`: its mount point's last name; '' for the
 * others, which the shell names in its language). `readOnly`: nothing changes there; `granted`: its changes need a
 * grant, which the shell does not hold (EROFS, docs/local-dir.md). And the room of its file system (PlaceSpace).
 */
export interface FilePlace extends PlaceSpace {
  path: string;
  name: string;
  kind: 'home' | 'desktop' | 'root' | 'mount';
  readOnly: boolean;
  granted: boolean;
}

/**
 * What a file system is stored on (docs/desktop.md 此电脑): the box's memory (gone with the page), a volume (kept),
 * the browser's storage of the origin (OPFS, kept), a folder of the user's computer, files given read-only (Blobs); none
 * for any other. `total`, `free`: its bytes in all and free, where the storage says (not for a folder of the user's
 * computer, which says nothing of its disk; in memory only where a limit is set: tmpfs size=, a volume's size, the
 * box's limits.fsBytes). `used`: the bytes it holds, where it says (in memory: always).
 */
export interface PlaceSpace {
  storage?: 'memory' | 'volume' | 'opfs' | 'local' | 'files';
  total?: number;
  free?: number;
  used?: number;
}

/** A process's GPU worker, as the display talks to it about the windows the process draws with EGL. */
export interface GpuLink {
  /** Window surface `key`'s canvas on the page, which goes to the worker (null: none, no page shows the display). */
  canvas(key: number, canvas: OffscreenCanvas | null): void;
  /**
   * Window surface `key`'s last presented frame (matching `size`, if given), or its next frame if none was presented at
   * that size yet: RGBA as its drawing buffer holds it (premultiplied), rows top to bottom; null if none comes within `ms`.
   */
  capture(key: number, ms: number, size?: { width: number; height: number }): Promise<{ width: number; height: number; rgba: Uint8Array } | null>;
}
