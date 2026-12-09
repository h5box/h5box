// A volume's store (shared/volume-store.ts) in a directory of the host, under
// Node: one file per name. A put writes a file of its own beside the others,
// flushes it and renames it over the name, so that the name has the old
// contents or the new ones, whole; a get is a Blob backed by the file.

import { randomBytes } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { openAsBlob } from 'node:fs';
import { join } from 'node:path';
import { E, KError } from '../shared/errno.ts';
import type { VolumeStore } from '../shared/volume-store.ts';

/** Files being written start so; they are not names of the store. */
const PARTIAL = '.put-';
/** Dotfile lock used by putIf() to compare and rename atomically across processes. */
const LOCK = '.lock-';
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 30_000;

const isMissing = (err: unknown): boolean => (err as { code?: unknown })?.code === 'ENOENT';

/** A store in `directory` (made when first written). */
export function hostDirVolumeStore(directory: string): VolumeStore {
  const path = (name: string): string => {
    if (typeof name !== 'string' || name === '' || name.startsWith('.') || /[/\\\0]/.test(name)) {
      throw new KError(E.INVAL, `not a name of a volume's store: ${JSON.stringify(name)}`);
    }
    return join(directory, name);
  };
  const writePartial = async (data: Blob): Promise<string> => {
    await mkdir(directory, { recursive: true });
    const partial = join(directory, PARTIAL + randomBytes(8).toString('hex'));
    const file = await open(partial, 'w');
    try {
      for await (const chunk of data.stream()) await file.write(chunk);
      await file.sync();
    } catch (err) {
      await file.close();
      await rm(partial, { force: true });
      throw err;
    }
    await file.close();
    return partial;
  };
  const withLock = async <T>(lockPath: string, fn: () => Promise<T>): Promise<T> => {
    const deadline = performance.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        const fh = await open(lockPath, 'wx');
        await fh.close();
        break;
      } catch (err) {
        if ((err as { code?: unknown })?.code !== 'EEXIST') throw err;
        if (performance.now() >= deadline) throw new KError(E.BUSY, `timed out waiting for store lock ${lockPath}`);
        const st = await stat(lockPath).catch(() => null);
        if (!st) continue;
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) { // wall clock: compared with the lock file's mtimeMs across processes
          await rm(lockPath, { force: true }).catch(() => {});
          continue;
        }
        await new Promise((r) => setTimeout(r, 2 + Math.floor(Math.random() * 8)));
      }
    }
    try {
      return await fn();
    } finally {
      await rm(lockPath, { force: true });
    }
  };
  return {
    async list() {
      try {
        return (await readdir(directory)).filter((n) => !n.startsWith('.'));
      } catch (err) {
        if (isMissing(err)) return [];
        throw err;
      }
    },
    async get(name) {
      const file = path(name);
      // openAsBlob does not say ENOENT.
      try {
        await stat(file);
      } catch (err) {
        if (isMissing(err)) return null;
        throw err;
      }
      return openAsBlob(file);
    },
    async put(name, data) {
      const target = path(name);
      const partial = await writePartial(data);
      try {
        await rename(partial, target);
      } catch (err) {
        await rm(partial, { force: true });
        throw err;
      }
    },
    async putIf(name, data, expected) {
      const target = path(name);
      const want = expected === null ? null : new Uint8Array(await expected.arrayBuffer());
      if (want !== null) {
        try {
          await stat(target);
        } catch (err) {
          if (isMissing(err)) return false;
          throw err;
        }
      }
      const partial = await writePartial(data);
      let moved = false;
      try {
        return await withLock(join(directory, LOCK + name), async () => {
          let matches: boolean;
          if (want === null) {
            matches = await stat(target).then(
              () => false,
              (err) => {
                if (isMissing(err)) return true;
                throw err;
              },
            );
          } else {
            let cur: Buffer | null;
            try {
              cur = await readFile(target);
            } catch (err) {
              if (!isMissing(err)) throw err;
              cur = null;
            }
            matches = cur !== null && cur.byteLength === want.byteLength && Buffer.compare(cur, want) === 0;
          }
          if (!matches) return false;
          await rename(partial, target);
          moved = true;
          return true;
        });
      } finally {
        if (!moved) await rm(partial, { force: true });
      }
    },
    async delete(names) {
      for (const name of names) await rm(path(name), { force: true });
    },
  };
}
