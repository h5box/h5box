// The webstorage binding (node_webstorage.cc): HTML WebStorage (Storage,
// sessionStorage, localStorage) backed by an in-memory Map for ':memory:' and
// by the runtime's SQLite binding (nodejs_webstorage / nodejs_webstorage_state
// tables with UTF-16LE BLOB keys/values, 10 MiB quota, and strict malformed-DB
// validation without leaking descriptors) for --localstorage-file paths.

import type { AnyObject, Binding, Runtime } from '../runtime.ts';

const NativeProxy = Proxy;
const MAX_STORAGE_SIZE = 10 * 1024 * 1024;
const SCHEMA_VERSION = 1;

function malformedError(detail: string): Error {
  const err = new Error(`localStorage database is malformed: ${detail}`) as Error & { code: string };
  err.code = 'ERR_INVALID_STATE';
  return err;
}

function encodeUtf16LE(str: string): Uint8Array {
  const len = str.length;
  const buf = new Uint8Array(len * 2);
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i);
    buf[i * 2] = c & 0xff;
    buf[i * 2 + 1] = c >>> 8;
  }
  return buf;
}

function decodeUtf16LE(val: unknown, what: 'key' | 'value'): string {
  if (!(val instanceof Uint8Array)) throw malformedError(`expected ${what} to be a blob`);
  if ((val.byteLength & 1) !== 0) throw malformedError(`expected ${what} to have an even byte length`);
  const count = val.byteLength >>> 1;
  // Build in chunks to avoid call-stack limits on multi-megabyte values.
  const chunks: string[] = [];
  const CHUNK = 8192;
  for (let i = 0; i < count; i += CHUNK) {
    const end = Math.min(i + CHUNK, count);
    const codes = new Array<number>(end - i);
    for (let j = i; j < end; j++) {
      codes[j - i] = val[j * 2] | (val[j * 2 + 1] << 8);
    }
    chunks.push(String.fromCharCode(...codes));
  }
  return chunks.join('');
}

interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...params: unknown[]): AnyObject | undefined;
    all(...params: unknown[]): AnyObject[];
    run(...params: unknown[]): AnyObject;
  };
  close(): void;
}

class StorageImpl {
  private readonly rt: Runtime;
  private readonly location: string;
  private readonly inMemory: boolean;
  private readonly mem = new Map<string, string>();
  private memBytes = 0;
  private db: SqliteDb | null = null;
  private maxSize = MAX_STORAGE_SIZE;

  constructor(rt: Runtime, location: string) {
    this.rt = rt;
    this.location = location;
    this.inMemory = location === ':memory:';
  }

  private quotaError(key: string): Error {
    const Q = this.rt.binding('messaging').QuotaExceededError as new (msg: string) => Error;
    return new Q(`Setting the value of '${key}' exceeded the quota.`);
  }

  /** Lazily opens and validates the SQLite backing store; closes on any error so descriptors never leak. */
  private openDb(): SqliteDb {
    if (this.db) return this.db;
    const { Database } = this.rt.binding('sqlite') as { Database: new (loc: string) => SqliteDb };
    const db = new Database(this.location);
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS nodejs_webstorage(
          key BLOB NOT NULL,
          value BLOB NOT NULL,
          PRIMARY KEY(key)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS nodejs_webstorage_state(
          max_size INTEGER NOT NULL DEFAULT ${MAX_STORAGE_SIZE},
          total_size INTEGER NOT NULL,
          schema_version INTEGER NOT NULL DEFAULT ${SCHEMA_VERSION},
          single_row_ INTEGER NOT NULL DEFAULT 1 CHECK(single_row_ = 1),
          PRIMARY KEY(single_row_)
        ) STRICT;
        INSERT OR IGNORE INTO nodejs_webstorage_state (total_size) VALUES (0);
      `);
      const row = db.prepare(
        'SELECT max_size, total_size, schema_version FROM nodejs_webstorage_state WHERE single_row_ = 1',
      ).get();
      if (!row) throw malformedError('missing state row');
      if (typeof row.schema_version !== 'number' || !Number.isInteger(row.schema_version)) {
        throw malformedError('expected schema_version to be an integer');
      }
      if (row.schema_version !== SCHEMA_VERSION) {
        throw malformedError(`unsupported schema_version ${row.schema_version}`);
      }
      if (typeof row.max_size !== 'number' || !Number.isInteger(row.max_size)) {
        throw malformedError('expected max_size to be an integer');
      }
      if (typeof row.total_size !== 'number' || !Number.isInteger(row.total_size)) {
        throw malformedError('expected total_size to be an integer');
      }
      this.maxSize = row.max_size;
      this.db = db;
      return db;
    } catch (err) {
      try {
        db.close();
      } catch {
        // Ignore secondary errors while cleaning up a failed open.
      }
      throw err;
    }
  }

  length(): number {
    if (this.inMemory) return this.mem.size;
    const db = this.openDb();
    const row = db.prepare('SELECT count(*) AS cnt FROM nodejs_webstorage').get();
    return Number(row?.cnt ?? 0);
  }

  key(index: number): string | null {
    const idx = index >>> 0;
    if (this.inMemory) {
      if (idx >= this.mem.size) return null;
      let i = 0;
      for (const k of this.mem.keys()) {
        if (i++ === idx) return k;
      }
      return null;
    }
    const db = this.openDb();
    const row = db.prepare('SELECT key FROM nodejs_webstorage ORDER BY rowid LIMIT 1 OFFSET ?').get(idx);
    if (!row) return null;
    return decodeUtf16LE(row.key, 'key');
  }

  keys(): string[] {
    if (this.inMemory) return [...this.mem.keys()];
    const db = this.openDb();
    const rows = db.prepare('SELECT key FROM nodejs_webstorage ORDER BY rowid').all();
    const out: string[] = [];
    for (let i = 0; i < rows.length; i++) out.push(decodeUtf16LE(rows[i].key, 'key'));
    return out;
  }

  getItem(key: string): string | null {
    if (this.inMemory) {
      const v = this.mem.get(key);
      return v === undefined ? null : v;
    }
    const db = this.openDb();
    const row = db.prepare('SELECT value FROM nodejs_webstorage WHERE key = ?').get(encodeUtf16LE(key));
    if (!row) return null;
    return decodeUtf16LE(row.value, 'value');
  }

  setItem(key: string, value: string): void {
    const entryBytes = (key.length + value.length) * 2;
    if (this.inMemory) {
      const prev = this.mem.get(key);
      const prevBytes = prev === undefined ? 0 : (key.length + prev.length) * 2;
      const nextBytes = this.memBytes - prevBytes + entryBytes;
      if (nextBytes > this.maxSize) throw this.quotaError(key);
      this.mem.set(key, value);
      this.memBytes = nextBytes;
      return;
    }
    const db = this.openDb();
    const kBuf = encodeUtf16LE(key);
    const vBuf = encodeUtf16LE(value);
    const state = db.prepare('SELECT max_size, total_size FROM nodejs_webstorage_state WHERE single_row_ = 1').get();
    const curTotal = Number(state?.total_size ?? 0);
    const max = Number(state?.max_size ?? this.maxSize);
    const prev = db.prepare('SELECT value FROM nodejs_webstorage WHERE key = ?').get(kBuf);
    let prevBytes = 0;
    if (prev) {
      if (!(prev.value instanceof Uint8Array)) throw malformedError('expected value to be a blob');
      prevBytes = kBuf.byteLength + prev.value.byteLength;
    }
    const nextTotal = curTotal - prevBytes + entryBytes;
    if (nextTotal > max) throw this.quotaError(key);
    db.prepare('INSERT OR REPLACE INTO nodejs_webstorage (key, value) VALUES (?, ?)').run(kBuf, vBuf);
    db.prepare('UPDATE nodejs_webstorage_state SET total_size = ? WHERE single_row_ = 1').run(nextTotal);
  }

  removeItem(key: string): void {
    if (this.inMemory) {
      const prev = this.mem.get(key);
      if (prev === undefined) return;
      this.memBytes -= (key.length + prev.length) * 2;
      this.mem.delete(key);
      return;
    }
    const db = this.openDb();
    const kBuf = encodeUtf16LE(key);
    const prev = db.prepare('SELECT value FROM nodejs_webstorage WHERE key = ?').get(kBuf);
    if (!prev) return;
    if (!(prev.value instanceof Uint8Array)) throw malformedError('expected value to be a blob');
    const removedBytes = kBuf.byteLength + prev.value.byteLength;
    db.prepare('DELETE FROM nodejs_webstorage WHERE key = ?').run(kBuf);
    db.prepare('UPDATE nodejs_webstorage_state SET total_size = MAX(0, total_size - ?) WHERE single_row_ = 1').run(removedBytes);
  }

  clear(): void {
    if (this.inMemory) {
      this.mem.clear();
      this.memBytes = 0;
      return;
    }
    const db = this.openDb();
    db.prepare('DELETE FROM nodejs_webstorage').run();
    db.prepare('UPDATE nodejs_webstorage_state SET total_size = 0 WHERE single_row_ = 1').run();
  }
}

export function createWebStorageBinding(rt: Runtime): Binding {
  const kConstructorKey = Symbol('kConstructorKey');
  const states = new WeakMap<object, StorageImpl>();

  const getState = (self: unknown): StorageImpl => {
    const st = typeof self === 'object' && self !== null ? states.get(self) : undefined;
    if (!st) throw new TypeError('Illegal invocation');
    return st;
  };

  class Storage {
    constructor(key?: unknown, location?: string) {
      if (key !== kConstructorKey) throw new TypeError('Illegal constructor');
      const impl = new StorageImpl(rt, String(location ?? ':memory:'));
      states.set(this, impl);
      const proxy = new NativeProxy(this, {
        get(target, prop, receiver) {
          if (typeof prop === 'symbol' || prop in target) return Reflect.get(target, prop, receiver);
          const v = impl.getItem(prop);
          return v === null ? undefined : v;
        },
        set(target, prop, value, receiver) {
          if (typeof prop === 'symbol') return Reflect.set(target, prop, value, receiver);
          impl.setItem(prop, String(value));
          return true;
        },
        deleteProperty(target, prop) {
          if (typeof prop === 'symbol') return Reflect.deleteProperty(target, prop);
          impl.removeItem(prop);
          return true;
        },
        has(target, prop) {
          if (typeof prop === 'symbol' || prop in target) return true;
          return impl.getItem(prop) !== null;
        },
        ownKeys() {
          return impl.keys();
        },
        getOwnPropertyDescriptor(_target, prop) {
          if (typeof prop !== 'string') return undefined;
          const v = impl.getItem(prop);
          if (v === null) return undefined;
          return { value: v, writable: true, enumerable: true, configurable: true };
        },
        defineProperty(target, prop, desc) {
          if (typeof prop === 'string' && 'value' in desc) {
            impl.setItem(prop, String(desc.value));
            return true;
          }
          return Reflect.defineProperty(target, prop, desc);
        },
      });
      states.set(proxy, impl);
      return proxy;
    }

    get length(): number {
      return getState(this).length();
    }

    clear(): void {
      getState(this).clear();
    }

    getItem(key: unknown): string | null {
      const st = getState(this);
      if (arguments.length < 1) throw new TypeError("Failed to execute 'getItem' on 'Storage': 1 argument required, but only 0 present.");
      return st.getItem(String(key));
    }

    key(index: unknown): string | null {
      const st = getState(this);
      if (arguments.length < 1) throw new TypeError("Failed to execute 'key' on 'Storage': 1 argument required, but only 0 present.");
      return st.key(Number(index));
    }

    removeItem(key: unknown): void {
      const st = getState(this);
      if (arguments.length < 1) throw new TypeError("Failed to execute 'removeItem' on 'Storage': 1 argument required, but only 0 present.");
      st.removeItem(String(key));
    }

    setItem(key: unknown, value: unknown): void {
      const st = getState(this);
      if (arguments.length < 2) {
        throw new TypeError(`Failed to execute 'setItem' on 'Storage': 2 arguments required, but only ${arguments.length} present.`);
      }
      st.setItem(String(key), String(value));
    }
  }
  Object.defineProperty(Storage, 'name', { value: 'Storage', configurable: true });
  Object.defineProperty(Storage.prototype, Symbol.toStringTag, { value: 'Storage', configurable: true });

  return { kConstructorKey, Storage };
}
