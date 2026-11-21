// Where a volume (kernel/fs/volume.ts, docs/volumes.md) is kept: four calls on
// named Blobs, which the embedder gives (or one of h5box's: Node's is
// node/volume-store.ts). The page and the kernel share this interface.

export interface VolumeStore {
  /** All the names stored. */
  list(): Promise<string[]>;
  /** What is stored under this name, or null. Read only in slices (Blob.slice), never whole. */
  get(name: string): Promise<Blob | null>;
  /** Stores `data` under this name, replacing what was there: all of it, or nothing changes. */
  put(name: string, data: Blob): Promise<void>;
  /** Removes these names; one that is not there is no error. */
  delete(names: string[]): Promise<void>;
}
