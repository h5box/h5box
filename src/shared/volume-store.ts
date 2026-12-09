// Where a volume (kernel/fs/volume.ts, docs/volumes.md) is kept: four calls on
// named Blobs, which the embedder gives (or one of h5box's: IndexedDB's is
// api/volume-store.ts, Node's node/volume-store.ts). The page and the kernel
// share this interface; in a browser the page serves its store to the kernel's
// worker over a MessagePort (serveStore, portStore).

import { handedIfBlob } from './handoff.ts';

export interface VolumeStore {
  /** All the names stored. */
  list(): Promise<string[]>;
  /** What is stored under this name, or null. Read only in slices (Blob.slice), never whole. */
  get(name: string): Promise<Blob | null>;
  /** Stores `data` under this name, replacing what was there: all of it, or nothing changes. */
  put(name: string, data: Blob): Promise<void>;
  /**
   * Conditional write (compare-and-swap): stores `data` under `name` only if what is currently stored under
   * `name` equals `expected` byte-for-byte (or does not exist when `expected` is null), atomically. Resolves
   * true if stored, false if the current value differed (nothing changes).
   */
  putIf?(name: string, data: Blob, expected: Blob | null): Promise<boolean>;
  /** Removes these names; one that is not there is no error. */
  delete(names: string[]): Promise<void>;
}

/** Whether `store` has the calls of a VolumeStore (`putIf`, if given, must be a function). */
export function isVolumeStore(store: unknown): store is VolumeStore {
  const s = store as Record<string, unknown> | null;
  return ['list', 'get', 'put', 'delete'].every((m) => typeof s?.[m] === 'function') && (s!.putIf === undefined || typeof s!.putIf === 'function');
}

/** A directory mount's `localVolume`: the volume its `local` subdirectories are kept in (docs/volumes.md). */
export interface LocalVolume<Store = VolumeStore> {
  store: Store;
  key: string;
  compress?: boolean;
}

/**
 * What is wrong with a directory mount's `localVolume`, given its `local`; null if nothing. Its store is one
 * `isStore` takes: a VolumeStore, or in the kernel, the port the page serves one on.
 */
export function localVolumeError(lv: unknown, local: unknown, isStore: (store: unknown) => boolean): string | null {
  const v = lv as Partial<LocalVolume<unknown>> | null;
  const other = v && typeof v === 'object' ? Object.keys(v).find((k) => k !== 'store' && k !== 'key' && k !== 'compress') : undefined;
  if (!Array.isArray(local) || local.length === 0) return 'localVolume keeps the subdirectories that local names, and it names none';
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'localVolume is { store, key, compress? }';
  if (other !== undefined) return `localVolume has no ${other}: it is { store, key, compress? }`;
  if (!isStore(v.store)) return 'localVolume.store: not a VolumeStore (list, get, put and delete)';
  if (typeof v.key !== 'string' || v.key === '') return 'localVolume.key: a volume needs a key';
  if (v.compress !== undefined && typeof v.compress !== 'boolean') return 'localVolume.compress: true or false';
  return null;
}

// --- across a MessagePort (the page's store, the kernel in a worker) ----------------------

interface StoreRequest {
  id: number;
  op: string;
  args: unknown[];
}

interface StoreReply {
  id: number;
  result?: unknown;
  /** What the store threw. */
  error?: { name: string; message: string };
}

const name = (n: unknown): string => {
  if (typeof n !== 'string') throw new TypeError(`not a name: ${typeof n}`);
  return n;
};

/**
 * Does the calls that come in on `port` (from portStore() in the box's kernel)
 * on `store`, until the kernel is done with it (the volume went): then `end`.
 * What comes in is not trusted: names must be strings, data a Blob, which goes
 * on as it is (a Blob is passed by reference, not copied). What get() gives goes
 * out handed over (shared/handoff.ts): never the store's own Blob, which may be
 * IndexedDB's.
 */
export function serveStore(store: VolumeStore, port: MessagePort, end: () => void): void {
  const ops: Record<string, (args: unknown[]) => Promise<unknown>> = {
    list: () => store.list(),
    get: ([n]) => store.get(name(n)).then(handedIfBlob),
    put: ([n, data]) => {
      if (!(data instanceof Blob)) throw new TypeError('not a Blob');
      return store.put(name(n), data);
    },
    ...(typeof store.putIf === 'function' && {
      putIf: ([n, data, expected]) => {
        if (!(data instanceof Blob)) throw new TypeError('not a Blob');
        if (expected !== null && !(expected instanceof Blob)) throw new TypeError('not a Blob or null');
        return store.putIf!(name(n), data, expected);
      },
    }),
    delete: ([names]) => {
      if (!Array.isArray(names)) throw new TypeError('not a list of names');
      return store.delete(names.map(name));
    },
  };
  port.onmessage = (ev: MessageEvent) => {
    const { id, op, args } = (ev.data ?? {}) as StoreRequest;
    if (op === 'end') return end();
    const fail = (err: unknown): void => {
      const e = err as { name?: unknown; message?: unknown } | null;
      port.postMessage({ id, error: { name: String(e?.name ?? 'Error'), message: String(e?.message ?? err) } } satisfies StoreReply);
    };
    Promise.resolve()
      .then(() => {
        const fn = Object.hasOwn(ops, op) ? ops[op] : null;
        if (!fn || !Array.isArray(args)) throw new TypeError(`no store call ${String(op)}`);
        return fn(args);
      })
      .then((result) => {
        try {
          port.postMessage({ id, result } satisfies StoreReply);
        } catch (err) {
          // What the store gave does not clone (a get() that is no Blob): an error, not a call that never ends.
          fail(err);
        }
      }, fail);
  };
}

/** The other end of serveStore(): the page's store, in the kernel. close() once the volume is done with it. */
export function portStore(port: MessagePort): VolumeStore & { close(): void } {
  let nextId = 1;
  const pending = new Map<number, PromiseWithResolvers<any>>();
  port.onmessage = (ev: MessageEvent) => {
    const { id, result, error } = ev.data as StoreReply;
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    if (error) p.reject(Object.assign(new Error(String(error.message)), { name: String(error.name) }));
    else p.resolve(result);
  };
  const call = <T>(op: string, ...args: unknown[]): Promise<T> => {
    const p = Promise.withResolvers<T>();
    const id = nextId++;
    pending.set(id, p);
    port.postMessage({ id, op, args } satisfies StoreRequest);
    return p.promise;
  };
  return {
    list: () => call('list'),
    get: (n) => call('get', n),
    put: (n, data) => call('put', n, data),
    putIf: (n, data, expected) => call('putIf', n, data, expected),
    delete: (names) => call('delete', names),
    close() {
      port.postMessage({ id: 0, op: 'end', args: [] } satisfies StoreRequest);
      port.close();
      for (const p of pending.values()) p.reject(new Error('the volume was unmounted'));
      pending.clear();
    },
  };
}
