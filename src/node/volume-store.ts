// A volume's store (shared/volume-store.ts) in a directory of the host, under
// Node: one file per name. A put writes a file of its own beside the others,
// flushes it and renames it over the name, so that the name has the old
// contents or the new ones, whole; a get is a Blob backed by the file.

import { randomBytes } from 'node:crypto';
import { mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { openAsBlob } from 'node:fs';
import { join } from 'node:path';
import { E, KError } from '../shared/errno.ts';
import type { VolumeStore } from '../shared/volume-store.ts';

/** Files being written start so; they are not names of the store. */
const PARTIAL = '.put-';

const isMissing = (err: unknown): boolean => (err as { code?: unknown })?.code === 'ENOENT';

/** A store in `directory` (made when first written). */
export function hostDirVolumeStore(directory: string): VolumeStore {
  const path = (name: string): string => {
    if (typeof name !== 'string' || name === '' || name.startsWith('.') || /[/\\\0]/.test(name)) {
      throw new KError(E.INVAL, `not a name of a volume's store: ${JSON.stringify(name)}`);
    }
    return join(directory, name);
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
      await rename(partial, target);
    },
    async delete(names) {
      for (const name of names) await rm(path(name), { force: true });
    },
  };
}
