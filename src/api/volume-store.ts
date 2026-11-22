// A volume's store (shared/volume-store.ts, docs/volumes.md) in IndexedDB,
// for a page: a database of the given name with one object store, the Blobs
// by their names. A put or a delete is one transaction: all of it, or nothing
// if it aborts (the call then rejects with the transaction's error). A get
// gives the Blob stored, which the box reads in slices.

import type { VolumeStore } from '../shared/volume-store.ts';

const TABLE = 'blobs';

/** A store in the IndexedDB database `name` of this page's origin (made when first used). */
export function indexedDbVolumeStore(name: string): VolumeStore {
  let db: Promise<IDBDatabase> | null = null;
  const open = (): Promise<IDBDatabase> =>
    (db ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(name, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(TABLE);
      req.onsuccess = () => {
        const d = req.result;
        // Another page deletes the database, or the browser closes the connection: opened again when next used.
        d.onversionchange = () => {
          d.close();
          db = null;
        };
        d.onclose = () => (db = null);
        resolve(d);
      };
      req.onerror = () => reject(req.error);
    }).catch((err) => {
      db = null;
      throw err;
    }));
  /** Does `fn` in a transaction: resolves with its request's result once the transaction is done, rejects if it aborts. */
  const run = async <T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T> => {
    const tx = (await open()).transaction(TABLE, mode, { durability: 'strict' });
    const req = fn(tx.objectStore(TABLE));
    return new Promise<T>((resolve, reject) => {
      tx.oncomplete = () => resolve(req?.result as T);
      tx.onabort = () => reject(tx.error ?? new DOMException('the transaction was aborted', 'AbortError'));
    });
  };
  /** Set once the browser has not stored a Blob (WebKit's private sessions do not): the Blobs' bytes are stored from then on. */
  let asBytes = false;
  const put = (key: string, value: Blob | ArrayBuffer): Promise<void> => run<void>('readwrite', (s) => void s.put(value, key));
  return {
    list: () => run('readonly', (s) => s.getAllKeys()).then((keys) => keys.map(String)),
    get: (key) =>
      run<Blob | ArrayBuffer | undefined>('readonly', (s) => s.get(key)).then((v) => (v === undefined ? null : v instanceof Blob ? v : new Blob([v]))),
    put: async (key, data) => {
      if (!asBytes) {
        try {
          return await put(key, data);
        } catch (err) {
          if ((err as { name?: string } | null)?.name !== 'UnknownError') throw err;
        }
      }
      await put(key, await data.arrayBuffer());
      asBytes = true;
    },
    delete: (keys) => run<void>('readwrite', (s) => keys.forEach((key) => s.delete(key))),
  };
}
