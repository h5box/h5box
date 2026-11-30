// A directory of the user's disk that the page picked, as external storage
// (fs/extfs.ts), through the asynchronous interface of the File System API
// (shared/dir-access.ts). Others change it too (the user's editor, tools on
// the host), so the tree is read as the box uses it and checked again
// (ExtFs, `shared`).
//
// Writing: the API only replaces a file whole (createWritable(): a swap file
// that takes the file's place when it closes). A file's handle keeps the
// box's writes in memory, over a snapshot of the file (getFile()), and
// writes them back when the file is last closed or synced, before it moves,
// and when it holds more than HOLD bytes: then into a writer that stays open
// until the file is closed, so that a large file written in order is written
// once. Writing back starts from the file's contents (keepExistingData, which
// copies the file) unless the box's writes replace all of them: a new or
// truncated file written whole costs nothing extra; appending to or changing
// a file in place costs a copy of it each time it is written back.

import { E, KError } from '../../shared/errno.ts';
import { fsError, type DirAccess, type DirWriter } from '../../shared/dir-access.ts';
import { ChunkCache, type BlobReader } from './blobs.ts';
import type { ExtDriver, ExtHandle } from './extfs.ts';

/** Bytes of writes a file keeps in memory before it hands them to the storage, and all files of a mount together. */
export const HOLD = 8 << 20;
const MOUNT_HOLD = 64 << 20;
/** How large a file removed while open can be (and grow), kept in memory until its last close. */
export const KEEP_REMOVED = 64 << 20;
/** The mode files show: the disk keeps none the API can read; any file may be executed all the same (SuperBlock.execAll). */
const FILE_MODE = 0o644;
const EMPTY = new Uint8Array(0);
/**
 * What the read of a snapshot fails with while the file is there: it changed outside since the snapshot was taken
 * (NotReadableError), or another writer's createWritable() is replacing it right then (NotFoundError: Chromium, 9 in
 * 100 reads of a file the page writes over and over). The snapshot is taken again then, at most RETAKES times a read.
 */
const UNREADABLE: ReadonlySet<string | undefined> = new Set(['NotReadableError', 'NotFoundError']);
const RETAKES = 3;

/** Ranges of bytes written, in order and apart (ranges that meet are merged). */
export class Extents {
  private items: { pos: number; buf: Uint8Array; len: number }[] = [];
  /** Bytes held. */
  bytes = 0;

  /** The first item that ends at or after `pos`. */
  private find(pos: number): number {
    let lo = 0;
    let hi = this.items.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const it = this.items[mid];
      if (it.pos + it.len < pos) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  put(pos: number, data: Uint8Array): void {
    const n = data.byteLength;
    if (n === 0) return;
    const end = pos + n;
    const items = this.items;
    const i = this.find(pos);
    let j = i;
    while (j < items.length && items[j].pos <= end) j++;
    if (i === j) {
      items.splice(i, 0, { pos, buf: data.slice(), len: n });
      this.bytes += n;
      return;
    }
    const first = items[i];
    const lastItem = items[j - 1];
    const start = Math.min(pos, first.pos);
    const stop = Math.max(end, lastItem.pos + lastItem.len);
    let buf = first.buf;
    if (first.pos !== start || buf.byteLength < stop - start) {
      // Room to grow into: appending in small writes then copies each byte a few times, not each time.
      buf = new Uint8Array(Math.max(stop - start, first.pos === start ? 2 * first.buf.byteLength : 0));
      buf.set(first.buf.subarray(0, first.len), first.pos - start);
    }
    let had = first.len;
    for (let k = i + 1; k < j; k++) {
      buf.set(items[k].buf.subarray(0, items[k].len), items[k].pos - start);
      had += items[k].len;
    }
    buf.set(data, pos - start);
    items.splice(i, j - i, { pos: start, buf, len: stop - start });
    this.bytes += stop - start - had;
  }

  /** Forgets what lies at or after `size`. */
  cut(size: number): void {
    const items = this.items;
    while (items.length > 0 && items[items.length - 1].pos >= size) this.bytes -= items.pop()!.len;
    const last = items[items.length - 1];
    if (last && last.pos + last.len > size) {
      this.bytes -= last.pos + last.len - size;
      last.len = size - last.pos;
    }
  }

  /** Whether [pos, end) is all written. */
  covers(pos: number, end: number): boolean {
    if (end <= pos) return true;
    const it = this.items[this.find(pos)];
    return !!it && it.pos <= pos && it.pos + it.len >= end;
  }

  /** Puts what is written of [at, at + out.length) into `out`. */
  copyTo(out: Uint8Array, at: number): void {
    const end = at + out.byteLength;
    for (let k = this.find(at); k < this.items.length && this.items[k].pos < end; k++) {
      const it = this.items[k];
      const from = Math.max(at, it.pos);
      const to = Math.min(end, it.pos + it.len);
      if (to > from) out.set(it.buf.subarray(from - it.pos, to - it.pos), from - at);
    }
  }

  list(): { pos: number; data: Uint8Array }[] {
    return this.items.map((it) => ({ pos: it.pos, data: it.buf.subarray(0, it.len) }));
  }
}

/** What the files of a mount share. */
interface Mount {
  access: DirAccess;
  cache: ChunkCache;
  /** Bytes all its files hold in memory. */
  held: number;
}

/** An open file: the storage's file as of a snapshot, under the box's writes not written back yet. */
class WriteBack implements ExtHandle {
  readonly asyncReads = true;
  private base!: File;
  private reader!: BlobReader;
  /** How many bytes at the start of the storage's file (the snapshot, or the writer's) are still the file's. */
  private valid = 0;
  private len = 0;
  /** Writes not with the storage yet, newest first; while some are handed over, those are the second. */
  private layers = [new Extents()];
  private writer: DirWriter | null = null;
  /** How long the writer's file is. */
  private written = 0;
  /** The shortest truncation since writes were last handed over. */
  private cut = Infinity;
  /** The snapshot is out of date (the file changed outside). */
  private old = false;
  /** Removed while open: all of it is in memory, nothing goes back to the storage. */
  private detached = false;
  private chain: Promise<unknown> = Promise.resolve();

  private readonly mount: Mount;
  private readonly path: string[];

  constructor(mount: Mount, path: string[], base: File) {
    this.mount = mount;
    this.path = path;
    this.take(base);
  }

  private take(base: File): void {
    this.reader?.drop();
    this.base = base;
    this.reader = this.mount.cache.reader(base);
    this.valid = this.len = base.size;
    this.old = false;
  }

  /** Runs `fn` after the handle's other work with the storage. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(fn);
    this.chain = p.catch(() => {});
    return p;
  }

  size(): number {
    return this.len;
  }

  mtime(): number {
    return this.base.lastModified;
  }

  busy(): boolean {
    return this.detached || this.writer !== null || this.layers.some((l) => l.bytes > 0) || this.len !== this.base.size || this.valid !== this.base.size;
  }

  changed(): void {
    if (!this.busy()) this.old = true;
  }

  read(pos: number, len: number): Uint8Array | Promise<Uint8Array> {
    const end = Math.min(this.len, pos + len);
    if (end <= pos) return EMPTY;
    // What no write covers comes from the storage's file.
    if (pos >= this.valid || this.layers.some((l) => l.covers(pos, Math.min(end, this.valid)))) {
      if (!this.old) return this.assemble(pos, end, null);
    }
    return this.serial(async () => {
      // What was handed over can be read once it is written back.
      if (this.writer) await this.finish();
      if (this.old && !this.busy()) this.take(await this.mount.access.file(this.path));
      const stop = Math.min(this.len, pos + len);
      if (stop <= pos) return EMPTY;
      return this.assemble(pos, stop, pos < this.valid ? await this.readFile(pos, Math.min(stop, this.valid)) : null);
    });
  }

  private async readFile(pos: number, end: number): Promise<Uint8Array> {
    for (let taken = 0; ; taken++) {
      try {
        return await this.reader.read(pos, Math.max(0, Math.min(end, this.valid) - pos));
      } catch (err) {
        if (taken === RETAKES || !UNREADABLE.has((err as Error)?.name)) throw fsError(err);
      }
      // Read as it is now. A file that is gone fails here, at its snapshot (ENOENT).
      const fresh = await this.mount.access.file(this.path);
      if (this.busy()) {
        this.reader.drop();
        this.base = fresh;
        this.reader = this.mount.cache.reader(fresh);
        this.valid = Math.min(this.valid, fresh.size);
      } else this.take(fresh);
    }
  }

  private assemble(pos: number, end: number, file: Uint8Array | null): Uint8Array {
    const out = new Uint8Array(end - pos);
    if (file) out.set(file.subarray(0, out.byteLength));
    for (let i = this.layers.length - 1; i >= 0; i--) this.layers[i].copyTo(out, pos);
    return out;
  }

  write(pos: number, data: Uint8Array): void | Promise<void> {
    if (this.detached) {
      if (pos + data.byteLength > KEEP_REMOVED) throw new KError(E.NOSPC, `a removed file is kept in memory up to ${KEEP_REMOVED >> 20} MiB`);
      this.layers[0].put(pos, data);
      this.len = Math.max(this.len, pos + data.byteLength);
      return;
    }
    const top = this.layers[0];
    const before = top.bytes;
    top.put(pos, data);
    this.mount.held += top.bytes - before;
    this.len = Math.max(this.len, pos + data.byteLength);
    if (top.bytes > HOLD || this.mount.held > MOUNT_HOLD) return this.serial(() => this.handOver());
  }

  truncate(size: number): void {
    for (const l of this.layers) {
      const before = l.bytes;
      l.cut(size);
      if (!this.detached) this.mount.held -= before - l.bytes;
    }
    this.len = size;
    this.valid = Math.min(this.valid, size);
    this.cut = Math.min(this.cut, size);
  }

  /** Hands the writes so far to the storage, through a writer that stays open (serial). */
  private async handOver(): Promise<void> {
    const batch = this.layers[0];
    // Writes from now on go above, while these are handed over.
    this.layers.unshift(new Extents());
    try {
      if (!this.writer) {
        // From the file's contents, unless these writes replace all of them.
        const keep = this.valid > 0 && !batch.covers(0, this.valid);
        this.writer = await this.mount.access.writer(this.path, keep);
        this.written = keep ? this.base.size : 0;
      }
      if (this.written > this.valid) {
        await this.writer.truncate(this.valid);
        this.written = this.valid;
      }
      this.cut = Infinity;
      for (const { pos, data } of batch.list()) {
        await this.writer.write(pos, data);
        this.written = Math.max(this.written, pos + data.byteLength);
      }
      this.valid = Math.min(this.written, this.cut);
    } catch (err) {
      await this.fail();
      throw fsError(err);
    }
    this.layers.splice(this.layers.indexOf(batch), 1);
    this.mount.held -= batch.bytes;
  }

  /** Writes all back: the storage's file is the box's when this resolves (serial). */
  private async finish(): Promise<void> {
    if (this.detached || !this.busy()) return;
    if (this.layers[0].bytes > 0 || !this.writer) await this.handOver();
    const w = this.writer!;
    try {
      // Truncated, then made longer: what lay past the truncation reads as zeros.
      if (this.written > this.valid) await w.truncate((this.written = this.valid));
      if (this.written !== this.len) await w.truncate(this.len);
      this.writer = null;
      await w.close();
    } catch (err) {
      this.writer = w;
      await this.fail();
      throw fsError(err);
    }
    this.take(await this.mount.access.file(this.path));
  }

  /** Writing back failed: the writes are lost, the file is what the storage has (as after a write-back error on Linux). */
  private async fail(): Promise<void> {
    await this.writer?.abort().catch(() => {});
    this.writer = null;
    for (const l of this.layers) this.mount.held -= l.bytes;
    this.layers = [new Extents()];
    this.cut = Infinity;
    try {
      this.take(await this.mount.access.file(this.path));
    } catch {
      this.old = true;
    }
  }

  flush(): Promise<void> {
    return this.serial(() => this.finish());
  }

  detach(): Promise<void> {
    return this.serial(async () => {
      // What was handed over is read back once written; then what no write covers comes in.
      if (this.writer) await this.finish();
      const under = new Extents();
      if (this.valid > 0) under.put(0, await this.readFile(0, this.valid));
      this.layers.push(under);
      for (const l of this.layers) if (l !== under) this.mount.held -= l.bytes;
      this.valid = 0;
      this.detached = true;
      this.reader.drop();
    });
  }

  close(): Promise<void> {
    return this.serial(() => this.finish()).finally(() => this.reader.drop());
  }
}

/** Opens `access` (a directory the page picked) as external storage. */
export async function localDirDriver(access: DirAccess, readOnly: boolean): Promise<ExtDriver> {
  const foldsCase = await access.foldsCase();
  const mount: Mount = { access, cache: new ChunkCache(), held: 0 };
  return {
    fstype: 'localdir',
    readOnly,
    movesDirectories: false,
    shared: true,
    foldsCase,
    caseOf: (path) => access.foldsCase(path),
    fileMode: FILE_MODE,
    keepRemoved: KEEP_REMOVED,
    list: (path) => access.list(path),
    stat: (path) => access.stat(path),
    watch: (changed) => access.watch(changed),
    open: async (path) => new WriteBack(mount, path, await access.file(path)),
    // The writer's swap file takes the file's place as it closes, or is dropped.
    async replace(path, data) {
      const w = await access.writer(path, false);
      try {
        await w.write(0, data);
        await w.close();
      } catch (err) {
        await w.abort().catch(() => {});
        throw fsError(err);
      }
    },
    create: (path) => access.create(path, false),
    mkdir: (path) => access.create(path, true),
    remove: (path, recursive) => access.remove(path, recursive),
    move: (from, to) => access.move(from, to),
    // The API does not tell how much the disk holds.
    usage: async () => ({ total: 0, free: 0 }),
    blob: (path) => access.file(path),
    close() {
      mount.cache.clear();
      access.close();
    },
  };
}
