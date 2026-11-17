// The sqlite binding (node_sqlite.cc): node:sqlite's Database, Statement,
// Session, SQLTagStore and backup() over SQLite in the native library
// (tools/toolchain/node-native/sqlite.c).
//
// This is a port of node_sqlite.cc, kept close to it: argument checks and
// their order (options are read with getters that may run user code), error
// codes and messages, the guards that keep callbacks from re-entering what
// SQLite is running, and the objects as V8's templates make them (methods on
// the prototype, accessors and the sqlite-type symbol on each instance). The
// C side only turns SQLite's callbacks into calls of the runtime's imports
// (sqcb_*) with the id of the registration; SQLite's API is called directly.
//
// Exceptions never unwind through the library: a callback catches what user
// code throws and leaves it pending, as V8 does with a C++ caller, and the
// binding's entry point (entry()) throws it when it returns. SQLite then sees
// an error, which Node ignores in favour of the pending exception
// (SetIgnoreNextSQLiteError); sqliteError() makes the same choice.
//
// Node frees statements, sessions and connections in the destructors V8's
// garbage collector runs; here FinalizationRegistry does, from a task of its
// own. Node runs backup() steps in its thread pool; here they run in the
// loop's poll phase, where the pool's completions arrive. Each thread of a
// process has its own library, and SQLite (SQLITE_THREADSAFE=0) in it.

import type { AnyObject, Binding, Runtime } from '../runtime.ts';
import { encodeString, utf8Decode, utf8Encode } from './buffer.ts';
import type { DiagnosticsChannels, NativeChannel } from './diagnostics.ts';
import { type Lib, native, setCallbacks } from './native.ts';

// sqlite3.h
const OK = 0;
const ERROR = 1;
const CANTOPEN = 14;
const ABORT = 4;
const BUSY = 5;
const LOCKED = 6;
const NOMEM = 7;
const ROW = 100;
const DONE = 101;
const DENY = 1;
const IGNORE = 2;
const INTEGER = 1;
const FLOAT = 2;
const TEXT = 3;
const BLOB = 4;
const OPEN_READONLY = 0x1;
const OPEN_READWRITE = 0x2;
const OPEN_CREATE = 0x4;
const OPEN_URI = 0x40;
const PREPARE_PERSISTENT = 0x1;
const UTF8 = 1;
const DETERMINISTIC = 0x800;
const DIRECTONLY = 0x80000;
const DBCONFIG_ENABLE_FKEY = 1002;
const DBCONFIG_ENABLE_LOAD_EXTENSION = 1005;
const DBCONFIG_DEFENSIVE = 1010;
const DBCONFIG_DQS_DML = 1013;
const DBCONFIG_DQS_DDL = 1014;
const STMTSTATUS_REPREPARE = 5;
const STMTSTATUS_MEMUSED = 99;
const DESERIALIZE_FREEONCLOSE = 1;
const DESERIALIZE_RESIZEABLE = 2;
const CHANGESET_ABORT = 2;

/** node_sqlite.h's kLimitMapping: the JavaScript names of SQLite's limits, by limit id. */
const LIMITS = [
  'length',
  'sqlLength',
  'column',
  'exprDepth',
  'compoundSelect',
  'vdbeOp',
  'functionArg',
  'attach',
  'likePatternLength',
  'variableNumber',
  'triggerDepth',
];
/** kStatusMapping: statement counters by name. */
const STATUS: Record<string, number> = {
  fullscanStep: 1,
  sort: 2,
  autoindex: 3,
  vmStep: 4,
  reprepare: 5,
  run: 6,
  filterMiss: 7,
  filterHit: 8,
  memused: 99,
};

/** DefineConstants(). */
const CONSTANTS = {
  SQLITE_CHANGESET_OMIT: 0,
  SQLITE_CHANGESET_REPLACE: 1,
  SQLITE_CHANGESET_ABORT: 2,
  SQLITE_CHANGESET_DATA: 1,
  SQLITE_CHANGESET_NOTFOUND: 2,
  SQLITE_CHANGESET_CONFLICT: 3,
  SQLITE_CHANGESET_CONSTRAINT: 4,
  SQLITE_CHANGESET_FOREIGN_KEY: 5,
  SQLITE_OK: 0,
  SQLITE_DENY: 1,
  SQLITE_IGNORE: 2,
  SQLITE_CREATE_INDEX: 1,
  SQLITE_CREATE_TABLE: 2,
  SQLITE_CREATE_TEMP_INDEX: 3,
  SQLITE_CREATE_TEMP_TABLE: 4,
  SQLITE_CREATE_TEMP_TRIGGER: 5,
  SQLITE_CREATE_TEMP_VIEW: 6,
  SQLITE_CREATE_TRIGGER: 7,
  SQLITE_CREATE_VIEW: 8,
  SQLITE_DELETE: 9,
  SQLITE_DROP_INDEX: 10,
  SQLITE_DROP_TABLE: 11,
  SQLITE_DROP_TEMP_INDEX: 12,
  SQLITE_DROP_TEMP_TABLE: 13,
  SQLITE_DROP_TEMP_TRIGGER: 14,
  SQLITE_DROP_TEMP_VIEW: 15,
  SQLITE_DROP_TRIGGER: 16,
  SQLITE_DROP_VIEW: 17,
  SQLITE_INSERT: 18,
  SQLITE_PRAGMA: 19,
  SQLITE_READ: 20,
  SQLITE_SELECT: 21,
  SQLITE_TRANSACTION: 22,
  SQLITE_UPDATE: 23,
  SQLITE_ATTACH: 24,
  SQLITE_DETACH: 25,
  SQLITE_ALTER_TABLE: 26,
  SQLITE_REINDEX: 27,
  SQLITE_ANALYZE: 28,
  SQLITE_CREATE_VTABLE: 29,
  SQLITE_DROP_VTABLE: 30,
  SQLITE_FUNCTION: 31,
  SQLITE_SAVEPOINT: 32,
  SQLITE_COPY: 0,
  SQLITE_RECURSIVE: 33,
};

/** V8's String::kMaxLength. */
const STRING_MAX = 0x1fffffe8;
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

type Ptr = number;
/** The part of SQLite's API the binding calls (build-node-native.sh), and sqlite.c's helpers. */
interface Sq {
  sqlite3_open_v2(name: Ptr, out: Ptr, flags: number, vfs: Ptr): number;
  sqlite3_close_v2(db: Ptr): number;
  sqlite3_exec(db: Ptr, sql: Ptr, cb: Ptr, arg: Ptr, err: Ptr): number;
  sqlite3_prepare_v3(db: Ptr, sql: Ptr, len: number, flags: number, out: Ptr, tail: Ptr): number;
  sqlite3_step(s: Ptr): number;
  sqlite3_reset(s: Ptr): number;
  sqlite3_finalize(s: Ptr): number;
  sqlite3_clear_bindings(s: Ptr): number;
  sqlite3_bind_double(s: Ptr, i: number, v: number): number;
  sqlite3_bind_int64(s: Ptr, i: number, v: bigint): number;
  sqlite3_bind_null(s: Ptr, i: number): number;
  sqlite3_bind_parameter_count(s: Ptr): number;
  sqlite3_bind_parameter_index(s: Ptr, name: Ptr): number;
  sqlite3_bind_parameter_name(s: Ptr, i: number): Ptr;
  sqlite3_column_count(s: Ptr): number;
  sqlite3_column_name(s: Ptr, i: number): Ptr;
  sqlite3_column_type(s: Ptr, i: number): number;
  sqlite3_column_int64(s: Ptr, i: number): bigint;
  sqlite3_column_double(s: Ptr, i: number): number;
  sqlite3_column_text(s: Ptr, i: number): Ptr;
  sqlite3_column_blob(s: Ptr, i: number): Ptr;
  sqlite3_column_bytes(s: Ptr, i: number): number;
  sqlite3_column_decltype(s: Ptr, i: number): Ptr;
  sqlite3_column_database_name(s: Ptr, i: number): Ptr;
  sqlite3_column_table_name(s: Ptr, i: number): Ptr;
  sqlite3_column_origin_name(s: Ptr, i: number): Ptr;
  sqlite3_changes64(db: Ptr): bigint;
  sqlite3_last_insert_rowid(db: Ptr): bigint;
  sqlite3_extended_errcode(db: Ptr): number;
  sqlite3_errmsg(db: Ptr): Ptr;
  sqlite3_errstr(code: number): Ptr;
  sqlite3_busy_timeout(db: Ptr, ms: number): number;
  sqlite3_get_autocommit(db: Ptr): number;
  sqlite3_db_filename(db: Ptr, name: Ptr): Ptr;
  sqlite3_limit(db: Ptr, id: number, value: number): number;
  sqlite3_sql(s: Ptr): Ptr;
  sqlite3_expanded_sql(s: Ptr): Ptr;
  sqlite3_stmt_busy(s: Ptr): number;
  sqlite3_stmt_readonly(s: Ptr): number;
  sqlite3_total_changes64(db: Ptr): bigint;
  sqlite3_stmt_status(s: Ptr, op: number, reset: number): number;
  sqlite3_aggregate_context(ctx: Ptr, n: number): Ptr;
  sqlite3_result_null(ctx: Ptr): void;
  sqlite3_result_double(ctx: Ptr, v: number): void;
  sqlite3_result_int64(ctx: Ptr, v: bigint): void;
  sqlite3_result_error(ctx: Ptr, msg: Ptr, n: number): void;
  sqlite3_value_type(v: Ptr): number;
  sqlite3_value_int64(v: Ptr): bigint;
  sqlite3_value_double(v: Ptr): number;
  sqlite3_value_text(v: Ptr): Ptr;
  sqlite3_value_blob(v: Ptr): Ptr;
  sqlite3_value_bytes(v: Ptr): number;
  sqlite3_serialize(db: Ptr, schema: Ptr, size: Ptr, flags: number): Ptr;
  sqlite3_deserialize(db: Ptr, schema: Ptr, data: Ptr, size: bigint, cap: bigint, flags: number): number;
  sqlite3_malloc64(n: bigint): Ptr;
  sqlite3_free(p: Ptr): void;
  sqlite3_backup_init(dest: Ptr, destName: Ptr, src: Ptr, srcName: Ptr): Ptr;
  sqlite3_backup_step(b: Ptr, pages: number): number;
  sqlite3_backup_remaining(b: Ptr): number;
  sqlite3_backup_pagecount(b: Ptr): number;
  sqlite3_backup_finish(b: Ptr): number;
  sqlite3_errcode(db: Ptr): number;
  sqlite3session_create(db: Ptr, name: Ptr, out: Ptr): number;
  sqlite3session_attach(s: Ptr, table: Ptr): number;
  sqlite3session_changeset(s: Ptr, n: Ptr, p: Ptr): number;
  sqlite3session_patchset(s: Ptr, n: Ptr, p: Ptr): number;
  sqlite3session_delete(s: Ptr): void;
  sq_db_config(db: Ptr, op: number, value: number, out: Ptr): number;
  sq_wal_file(db: Ptr): number;
  sq_set_authorizer(db: Ptr, id: number): number;
  sq_trace(db: Ptr, id: number): number;
  sq_bind_text(s: Ptr, i: number, p: Ptr, n: number): number;
  sq_bind_blob(s: Ptr, i: number, p: Ptr, n: number): number;
  sq_result_text(ctx: Ptr, p: Ptr, n: number): void;
  sq_result_blob(ctx: Ptr, p: Ptr, n: number): void;
  sq_create_function(db: Ptr, name: Ptr, argc: number, flags: number, id: number): number;
  sq_create_aggregate(db: Ptr, name: Ptr, argc: number, flags: number, id: number, window: number): number;
  sq_changeset_apply(db: Ptr, n: number, p: Ptr, id: number, filtered: number): number;
  sq_create_module(db: Ptr, name: Ptr, id: number, schema: Ptr, columns: number, hidden: Ptr, nhidden: number, directOnly: number): number;
  sq_vt_error(cursor: Ptr, msg: Ptr): void;
}

// --- values -----------------------------------------------------------------------------------

const toTag = Object.prototype.toString;
const typedArrayTag = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag)!
  .get as (this: unknown) => string | undefined;
const abByteLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;
const sabByteLength = Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength')!.get!;
const brand = (getter: () => unknown) => (v: unknown): boolean => {
  try {
    getter.call(v);
    return true;
  } catch {
    return false;
  }
};
const isArrayBuffer = brand(abByteLength as () => unknown);
const isSharedArrayBuffer = brand(sabByteLength as () => unknown);
const isUint8Array = (v: unknown): v is Uint8Array => ArrayBuffer.isView(v) && typedArrayTag.call(v) === 'Uint8Array';
/** V8's IsArrayBufferView() || IsArrayBuffer() || IsSharedArrayBuffer(). */
const isBytes = (v: unknown): boolean => ArrayBuffer.isView(v) || isArrayBuffer(v) || isSharedArrayBuffer(v);
/** What ArrayBufferViewContents reads: the bytes, or null for an empty ArrayBuffer (no backing store). */
function contents(v: unknown): Uint8Array | null {
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  const b = v as ArrayBuffer;
  return b.byteLength === 0 ? null : new Uint8Array(b);
}
const isObject = (v: unknown): v is AnyObject => (typeof v === 'object' && v !== null) || typeof v === 'function';
const isInt32 = (v: unknown): v is number => typeof v === 'number' && (v | 0) === v && !Object.is(v, -0);
const isPromise = (v: unknown): boolean => toTag.call(v) === '[object Promise]' && typeof (v as AnyObject).then === 'function';

/** %IteratorPrototype%: StatementIterator's prototype inherits from it (the global Iterator's, where there is one). */
const ITERATOR_PROTOTYPE: object =
  (globalThis as AnyObject).Iterator?.prototype ?? Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]()));

// --- errors -----------------------------------------------------------------------------------

/** A C++ binding's error: the engine's constructor and a `code` (node_errors.h). */
function err(Ctor: new (m: string) => Error, code: string, message: string): Error {
  const e = new Ctor(message) as Error & { code: string };
  e.code = code;
  return e;
}
const argType = (m: string): Error => err(TypeError, 'ERR_INVALID_ARG_TYPE', m);
const argValue = (m: string): Error => err(TypeError, 'ERR_INVALID_ARG_VALUE', m);
const badState = (m: string): Error => err(Error, 'ERR_INVALID_STATE', m);
const outOfRange = (m: string): Error => err(RangeError, 'ERR_OUT_OF_RANGE', m);
const noMemory = (): Error => err(RangeError, 'ERR_MEMORY_ALLOCATION_FAILED', 'Failed to allocate memory');
const tooLong = (): Error =>
  err(Error, 'ERR_STRING_TOO_LONG', `Cannot create a string longer than 0x${STRING_MAX.toString(16)} characters`);
const NOT_OPEN = 'database is not open';
const IN_AUTHORIZER = 'database cannot be accessed from an authorizer callback';
const FINALIZED = 'statement has been finalized';
const WAL_READ_ONLY =
  'unable to open a database in WAL mode read-only: there is no memory shared between processes in the box, so ' +
  'SQLite reads it only with an exclusive lock, which a read-only connection cannot take; open it without ' +
  'readOnly (it then has the file to itself while open), or convert it with PRAGMA journal_mode=DELETE';

/** CreateSQLiteErrorImpl(): code ERR_SQLITE_ERROR, and SQLite's code and its text when there is one. */
function sqliteErr(message: string, errstr: string | null, errcode: number): Error {
  const e = err(Error, 'ERR_SQLITE_ERROR', message) as Error & AnyObject;
  if (errstr !== null) {
    e.errcode = errcode;
    e.errstr = errstr;
  }
  return e;
}

// --- objects as V8's templates make them ----------------------------------------------------------

/** A prototype method (SetProtoMethod): enumerable, with the given name, length 0. */
function method(proto: object, name: string | symbol, fn: (this: any, ...args: any[]) => unknown): void {
  Object.defineProperty(fn, 'name', { value: typeof name === 'string' ? name : `[${name.description}]` });
  Object.defineProperty(fn, 'length', { value: 0 });
  Object.defineProperty(proto, name, { value: fn, writable: true, enumerable: true, configurable: true });
}

/** Instance accessors (SetAccessorProperty with DontDelete), shared by every instance of a class. */
function accessors(getters: Record<string, (this: any) => unknown>): PropertyDescriptorMap {
  const out: PropertyDescriptorMap = {};
  for (const [name, get] of Object.entries(getters)) {
    Object.defineProperty(get, 'name', { value: `get ${name}` });
    out[name] = { get, set: undefined, enumerable: true, configurable: false };
  }
  return out;
}

/** A constructor that cannot be called (IllegalConstructor) with a class name. */
function illegalConstructor(name: string): { (): never; prototype: AnyObject } {
  const C = function () {
    throw err(Error, 'ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor');
  } as unknown as { (): never; prototype: AnyObject };
  Object.defineProperty(C, 'name', { value: name });
  Object.defineProperty(C, 'length', { value: 0 });
  return C;
}

// --- the binding ---------------------------------------------------------------------------------

interface OpenConfig {
  location: string;
  readOnly: boolean;
  enableForeignKeys: boolean;
  enableDqs: boolean;
  timeout: number;
  useBigInts: boolean;
  returnArrays: boolean;
  allowBareNamedParams: boolean;
  allowUnknownNamedParams: boolean;
  defensive: boolean;
  limits: (number | undefined)[];
}

interface DbState {
  readonly id: number;
  readonly self: WeakRef<object>;
  readonly config: OpenConfig;
  conn: Ptr;
  allowLoadExtension: boolean;
  enableLoadExtension: boolean;
  ignoreNext: boolean;
  callbackDepth: number;
  destructorDepth: number;
  authorizerDepth: number;
  traceSuppression: number;
  readonly stepping: Ptr[];
  readonly statements: Set<StmtState>;
  readonly sessions: Set<SessionState>;
  readonly backups: Set<BackupJob>;
  /** The kAuthorizerCallback internal field: it outlives the connection. */
  authorizer: ((...args: unknown[]) => unknown) | null;
  limits: object | undefined;
  tracing: boolean;
}

interface StmtState {
  readonly db: DbState;
  stmt: Ptr;
  returnArrays: boolean;
  useBigInts: boolean;
  allowBare: boolean;
  allowUnknown: boolean;
  resetGeneration: number;
  bareNames: Map<string, string> | null;
  columnNames: string[] | null;
  columnNamesReprepare: number;
}

interface SessionState {
  readonly db: DbState;
  session: Ptr;
  generating: boolean;
}

interface BackupJob {
  cleanup(): void;
}

/** What SQLite calls back for an id (sqlite.c's sqcb_* imports). */
type Registration =
  | { kind: 'function'; db: DbState; fn: (...a: unknown[]) => unknown; bigint: boolean }
  | {
      kind: 'aggregate';
      db: DbState;
      bigint: boolean;
      start: unknown;
      step: (...a: unknown[]) => unknown;
      inverse: ((...a: unknown[]) => unknown) | null;
      result: ((...a: unknown[]) => unknown) | null;
    }
  | { kind: 'module'; db: DbState; rows: (...a: unknown[]) => unknown; hidden: number; bigint: boolean }
  | { kind: 'changeset'; filter: ((t: string) => boolean) | null; conflict: ((type: number) => number) | null };

export function createSqliteBinding(rt: Runtime, channels: DiagnosticsChannels): Binding {
  let lib: Lib | null = null;
  let sq: Sq;
  /** Scratch words for SQLite's out-parameters, read right after each call. */
  let out: Ptr;
  let empty: Ptr;

  const registrations = new Map<number, Registration>();
  const databases = new Map<number, DbState>();
  let nextId = 1;
  /** An exception user code threw in a callback, which the binding's entry point throws (entry()). */
  let pending: { error: unknown } | null = null;

  const traceChannel: NativeChannel = channels.channel('sqlite.db.query', (active) => {
    for (const db of databases.values()) {
      if (active) enableTracing(db);
      else disableTracing(db);
    }
  });

  const library = (): Lib => {
    if (lib) return lib;
    lib = native(rt);
    sq = lib.x as unknown as Sq;
    out = lib.alloc(16);
    empty = lib.put('');
    return lib;
  };

  // --- memory ------------------------------------------------------------------------------

  const u8 = (): Uint8Array => lib!.u8();
  const i32 = (p: Ptr): number => {
    const m = u8();
    return m[p] | (m[p + 1] << 8) | (m[p + 2] << 16) | (m[p + 3] << 24);
  };
  const setI32 = (p: Ptr, v: number): void => {
    const m = u8();
    m[p] = v;
    m[p + 1] = v >> 8;
    m[p + 2] = v >> 16;
    m[p + 3] = v >> 24;
  };
  /** UTF-8 text in the library's memory (Utf8StringMaybeOneByte). */
  const text = (p: Ptr, n: number): string => {
    if (n > STRING_MAX) throw tooLong();
    const m = u8();
    if (n <= 64) {
      let ascii = true;
      for (let i = 0; i < n; i++) {
        if (m[p + i] > 0x7f) {
          ascii = false;
          break;
        }
      }
      if (ascii) return String.fromCharCode.apply(null, m.subarray(p, p + n) as unknown as number[]);
    }
    return utf8Decode(m.slice(p, p + n));
  };
  /** A NUL-terminated string; null for a null pointer. */
  const cstring = (p: Ptr): string | null => {
    if (!p) return null;
    const m = u8();
    let end = p;
    while (m[end]) end++;
    return text(p, end - p);
  };
  /** Calls `fn` with `strings` in the library's memory (NUL-terminated UTF-8; null stays 0). */
  const withStrings = <T>(strings: (string | null)[], fn: (...ptrs: Ptr[]) => T): T => {
    const l = library();
    const ptrs = strings.map((s) => (s === null ? 0 : l.put(encodeString(`${s}\0`, 1))));
    try {
      return fn(...ptrs);
    } finally {
      l.free(...ptrs);
    }
  };
  /** Copies bytes into memory SQLite will own and free (sq_bind_text, sq_bind_blob). */
  const owned = (bytes: Uint8Array): Ptr => {
    const p = lib!.alloc(bytes.length || 1);
    u8().set(bytes, p);
    return p;
  };
  const withBytes = <T>(bytes: Uint8Array | null, fn: (p: Ptr, n: number) => T): T => {
    if (!bytes) return fn(0, 0);
    const p = owned(bytes);
    try {
      return fn(p, bytes.length);
    } finally {
      lib!.free(p);
    }
  };

  // --- exceptions --------------------------------------------------------------------------

  /** A call from JavaScript into the binding: an exception a callback left pending is thrown on return. */
  function entry<T>(fn: () => T): T {
    const outer = pending;
    pending = null;
    let r: T;
    try {
      r = fn();
    } catch (e) {
      pending = outer;
      throw e;
    }
    // (fn may have called back here: TypeScript cannot see that pending changed.)
    const p = pending as { error: unknown } | null;
    pending = outer;
    if (p) throw p.error;
    return r;
  }

  /** A call from SQLite into the binding: nothing is thrown back into the library. */
  const caught = (e: unknown): void => {
    pending = { error: e };
  };

  /** CreateSQLiteError(isolate, db). */
  const connectionError = (conn: Ptr): Error => {
    const code = sq.sqlite3_extended_errcode(conn);
    return sqliteErr(cstring(sq.sqlite3_errmsg(conn)) ?? '', cstring(sq.sqlite3_errstr(code)), code);
  };
  /** CreateSQLiteError(isolate, errcode). */
  const codeError = (code: number): Error => {
    const s = cstring(sq.sqlite3_errstr(code)) ?? '';
    return sqliteErr(s, s, code);
  };
  /** THROW_ERR_SQLITE_ERROR(isolate, db): the pending exception instead, when Node would ignore SQLite's error. */
  const sqliteError = (db: DbState): unknown => {
    if (db.ignoreNext) {
      db.ignoreNext = false;
      if (pending) {
        const e = pending.error;
        pending = null;
        return e;
      }
    }
    pending = null;
    return connectionError(db.conn);
  };
  /** THROW_ERR_SQLITE_ERROR(isolate, errcode): SQLite's text and errcode, without errstr. */
  const errcodeError = (code: number): Error => {
    const e = sqliteErr(cstring(sq.sqlite3_errstr(code)) ?? '', null, 0) as Error & AnyObject;
    e.errcode = code;
    return e;
  };
  const check = (db: DbState, r: number, expected = OK): void => {
    if (r !== expected) throw sqliteError(db);
  };

  // --- values between SQLite and JavaScript --------------------------------------------------

  /** IntegerToValue(). */
  const integer = (v: bigint, bigints: boolean): number | bigint => {
    if (bigints) return v;
    if (v < -9007199254740991n || v > 9007199254740991n) {
      throw outOfRange(`Value is too large to be represented as a JavaScript number: ${v}`);
    }
    return Number(v);
  };

  /** SQLITE_VALUE_TO_JS for a column. */
  const column = (s: Ptr, i: number, bigints: boolean): unknown => {
    switch (sq.sqlite3_column_type(s, i)) {
      case INTEGER:
        return integer(sq.sqlite3_column_int64(s, i), bigints);
      case FLOAT:
        return sq.sqlite3_column_double(s, i);
      case TEXT: {
        const p = sq.sqlite3_column_text(s, i);
        if (!p) throw noMemory();
        return text(p, sq.sqlite3_column_bytes(s, i));
      }
      case BLOB: {
        const n = sq.sqlite3_column_bytes(s, i);
        const p = sq.sqlite3_column_blob(s, i);
        return p ? u8().slice(p, p + n) : new Uint8Array(n);
      }
      default:
        return null;
    }
  };

  /** SQLITE_VALUE_TO_JS for a function's argument. */
  const value = (v: Ptr, bigints: boolean): unknown => {
    switch (sq.sqlite3_value_type(v)) {
      case INTEGER:
        return integer(sq.sqlite3_value_int64(v), bigints);
      case FLOAT:
        return sq.sqlite3_value_double(v);
      case TEXT: {
        const p = sq.sqlite3_value_text(v);
        if (!p) throw noMemory();
        return text(p, sq.sqlite3_value_bytes(v));
      }
      case BLOB: {
        const n = sq.sqlite3_value_bytes(v);
        const p = sq.sqlite3_value_blob(v);
        return p ? u8().slice(p, p + n) : new Uint8Array(n);
      }
      default:
        return null;
    }
  };

  const resultError = (ctx: Ptr, message: string): void =>
    withStrings([message], (m) => sq.sqlite3_result_error(ctx, m, -1));

  /** JSValueToSQLiteResult(). */
  const result = (ctx: Ptr, v: unknown): void => {
    if (v === null || v === undefined) sq.sqlite3_result_null(ctx);
    else if (typeof v === 'number') sq.sqlite3_result_double(ctx, v);
    else if (typeof v === 'string') withBytes(utf8Encode(v), (p, n) => sq.sq_result_text(ctx, p, n));
    else if (isBytes(v)) withBytes(contents(v), (p, n) => sq.sq_result_blob(ctx, p, n));
    else if (typeof v === 'bigint') {
      if (v < INT64_MIN || v > INT64_MAX) resultError(ctx, 'BigInt value is too large for SQLite');
      else sq.sqlite3_result_int64(ctx, v);
    } else if (isPromise(v)) resultError(ctx, 'Asynchronous user-defined functions are not supported');
    else resultError(ctx, 'Returned JavaScript value cannot be converted to a SQLite value');
  };

  /** The arguments SQLite passes a function, as JavaScript values. */
  const args = (argc: number, argv: Ptr, bigints: boolean): unknown[] => {
    const a: unknown[] = new Array(argc);
    for (let i = 0; i < argc; i++) a[i] = value(i32(argv + 4 * i), bigints);
    return a;
  };

  // --- callbacks from SQLite -------------------------------------------------------------------

  /** A callback's failure, reported to SQLite while the exception stays pending (sqlite3_result_error(ctx, "", 0)). */
  const failed = (db: DbState, ctx: Ptr, e: unknown): void => {
    caught(e);
    db.ignoreNext = true;
    sq.sqlite3_result_error(ctx, empty, 0);
  };

  const callback = <T>(db: DbState, fn: () => T): T => {
    db.callbackDepth++;
    try {
      return fn();
    } finally {
      db.callbackDepth--;
    }
  };

  /** UserDefinedFunction::xFunc. */
  const onFunction = (id: number, ctx: Ptr, argc: number, argv: Ptr): void => {
    const r = registrations.get(id) as Extract<Registration, { kind: 'function' }>;
    const db = r.db;
    callback(db, () => {
      let a: unknown[];
      try {
        a = args(argc, argv, r.bigint);
      } catch (e) {
        return failed(db, ctx, e);
      }
      let ret: unknown;
      let threw: { e: unknown } | null = null;
      try {
        ret = r.fn.apply(undefined, a);
      } catch (e) {
        threw = { e };
      }
      if (!db.conn) return caught(badState(NOT_OPEN));
      if (threw) return failed(db, ctx, threw.e);
      try {
        result(ctx, ret);
      } catch (e) {
        caught(e);
      }
    });
  };

  // CustomAggregate: the aggregate's value for a group lives in `groups`, under the id that
  // sqlite3_aggregate_context's memory (zeroed for a new group) holds.
  interface Group {
    value: unknown;
    window: boolean;
  }
  const groups = new Map<number, Group>();
  let nextGroup = 1;

  /** CustomAggregate::GetAggregate(): the group, started with `start` on first use; null after an error. */
  const group = (r: Extract<Registration, { kind: 'aggregate' }>, ctx: Ptr): Group | null => {
    const p = sq.sqlite3_aggregate_context(ctx, 8);
    let id = i32(p);
    let g = id ? groups.get(id) : undefined;
    if (!g) {
      let start = r.start;
      if (typeof start === 'function') {
        let threw: { e: unknown } | null = null;
        try {
          start = start.call(null);
        } catch (e) {
          threw = { e };
        }
        if (!r.db.conn) {
          caught(badState(NOT_OPEN));
          return null;
        }
        if (threw) {
          failed(r.db, ctx, threw.e);
          return null;
        }
      }
      id = nextGroup++;
      setI32(p, id);
      groups.set(id, (g = { value: start, window: false }));
    }
    return g;
  };

  /** CustomAggregate::xStep and xInverse. */
  const onStep = (id: number, ctx: Ptr, argc: number, argv: Ptr, inverse: number): void => {
    const r = registrations.get(id) as Extract<Registration, { kind: 'aggregate' }>;
    const db = r.db;
    callback(db, () => {
      const g = group(r, ctx);
      if (!g) return;
      let a: unknown[];
      try {
        a = args(argc, argv, r.bigint);
      } catch (e) {
        return failed(db, ctx, e);
      }
      let ret: unknown;
      try {
        ret = (inverse ? r.inverse! : r.step).call(undefined, g.value, ...a);
      } catch (e) {
        return failed(db, ctx, e);
      }
      if (!db.conn) return caught(badState(NOT_OPEN));
      g.value = ret;
    });
  };

  /** CustomAggregate::xFinal (final) and xValue. */
  const onFinal = (id: number, ctx: Ptr, final: number): void => {
    const r = registrations.get(id) as Extract<Registration, { kind: 'aggregate' }>;
    const db = r.db;
    callback(db, () => {
      const g = group(r, ctx);
      if (!g) return;
      const release = (): void => {
        groups.delete(i32(sq.sqlite3_aggregate_context(ctx, 8)));
      };
      if (!final) g.window = true;
      else if (g.window) return release();
      let value: unknown = g.value;
      let ok = true;
      if (r.result) {
        try {
          value = r.result.call(null, g.value);
        } catch (e) {
          failed(db, ctx, e);
          ok = false;
        }
        if (ok && !db.conn) return caught(badState(NOT_OPEN));
      }
      if (ok) {
        try {
          result(ctx, value);
        } catch (e) {
          caught(e);
        }
      }
      if (final) release();
    });
  };

  const onDestroy = (id: number): void => {
    registrations.delete(id);
  };

  /** Database::AuthorizerCallback. */
  const onAuthorize = (id: number, action: number, p1: Ptr, p2: Ptr, p3: Ptr, p4: Ptr): number => {
    const db = databases.get(id)!;
    return callback(db, () => {
      db.authorizerDepth++;
      try {
        const a: unknown[] = [action];
        for (const p of [p1, p2, p3, p4]) a.push(cstring(p));
        const ret = db.authorizer!.apply(undefined, a);
        if (!isInt32(ret)) throw new TypeError('Authorizer callback must return an integer authorization code');
        if (ret !== OK && ret !== DENY && ret !== IGNORE) {
          throw new RangeError('Authorizer callback returned a invalid authorization code');
        }
        return ret;
      } catch (e) {
        caught(e);
        db.ignoreNext = true;
        return DENY;
      } finally {
        db.authorizerDepth--;
      }
    });
  };

  /** Database::TraceCallback (SQLITE_TRACE_PROFILE). */
  const onTrace = (id: number, stmt: Ptr, ns: number): void => {
    const db = databases.get(id);
    if (!db || !traceChannel.hasSubscribers() || db.traceSuppression > 0) return;
    callback(db, () => {
      try {
        const expanded = sq.sqlite3_expanded_sql(stmt);
        let sql: string | null;
        if (expanded) {
          sql = cstring(expanded);
          sq.sqlite3_free(expanded);
        } else {
          sql = cstring(sq.sqlite3_sql(stmt));
          if (sql === null) return;
        }
        const payload = Object.create(null);
        payload.sql = sql;
        payload.database = db.self.deref();
        payload.duration = ns;
        traceChannel.publish(payload);
      } catch (e) {
        caught(e);
      }
    });
  };

  const enableTracing = (db: DbState): void => {
    if (!db.conn) return;
    sq.sq_trace(db.conn, db.id);
    db.tracing = true;
  };
  const disableTracing = (db: DbState): void => {
    if (!db.conn) return;
    sq.sq_trace(db.conn, 0);
    db.tracing = false;
  };

  /** The changeset filter of Database::ApplyChangeset. */
  const onFilter = (id: number, table: Ptr): number => {
    const r = registrations.get(id) as Extract<Registration, { kind: 'changeset' }>;
    try {
      return r.filter!(cstring(table) ?? '') ? 1 : 0;
    } catch (e) {
      caught(e);
      return 0;
    }
  };
  const onConflict = (id: number, type: number): number => {
    const r = registrations.get(id) as Extract<Registration, { kind: 'changeset' }>;
    if (!r.conflict) return CHANGESET_ABORT;
    try {
      return r.conflict(type);
    } catch (e) {
      caught(e);
      return CHANGESET_ABORT;
    }
  };

  // VirtualTableModule: rows() runs in xFilter; each cursor's iterator and current row live here.
  interface Cursor {
    iterator: AnyObject | null;
    row: unknown;
  }
  const cursors = new Map<Ptr, Cursor>();
  const cursorOf = (c: Ptr): Cursor => {
    let s = cursors.get(c);
    if (!s) cursors.set(c, (s = { iterator: null, row: undefined }));
    return s;
  };
  const moduleOf = (id: number) => registrations.get(id) as Extract<Registration, { kind: 'module' }>;
  /** False while the garbage collector tears the database down (Node's destructors cannot run JavaScript). */
  const canCallIntoJS = (db: DbState): boolean => db.destructorDepth === 0;
  /** PropagateJSError(). */
  const propagate = (db: DbState, e: unknown): number => {
    caught(e);
    db.ignoreNext = true;
    return ERROR;
  };
  const protocolError = (cursor: Ptr, message: string): number => {
    withStrings([message], (m) => sq.sq_vt_error(cursor, m));
    return ERROR;
  };
  /** CloseIterator(): runs return() of an abandoned iterator; true if it threw (left pending). */
  const closeIterator = (db: DbState, cursor: Cursor): boolean => {
    const it = cursor.iterator;
    if (!it || !canCallIntoJS(db) || pending) return false;
    return callback(db, () => {
      try {
        const ret = it.return;
        if (typeof ret === 'function') ret.call(it);
        return false;
      } catch (e) {
        caught(e);
        return true;
      }
    });
  };

  const onVtFilter = (id: number, c: Ptr, argc: number, argv: Ptr, params: Ptr): number => {
    const m = moduleOf(id);
    const db = m.db;
    if (!canCallIntoJS(db)) return ERROR;
    const cursor = cursorOf(c);
    return callback(db, () => {
      if (closeIterator(db, cursor)) return propagate(db, pending!.error);
      cursor.iterator = null;
      cursor.row = undefined;
      const a: unknown[] = new Array(m.hidden).fill(null);
      let res: unknown;
      try {
        for (let i = 0; i < argc; i++) a[i32(params + 4 * i)] = value(i32(argv + 4 * i), m.bigint);
        res = m.rows.apply(undefined, a);
      } catch (e) {
        return propagate(db, e);
      }
      if (!isObject(res)) return protocolError(c, 'The "options.rows" function must return an iterable object');
      let iterator: unknown = res;
      try {
        const iter = res[Symbol.iterator];
        if (typeof iter === 'function') iterator = iter.call(res);
      } catch (e) {
        return propagate(db, e);
      }
      if (!isObject(iterator)) {
        return protocolError(c, 'The "options.rows" iterable\'s Symbol.iterator method must return an object');
      }
      cursor.iterator = iterator;
      return OK;
    });
  };

  const onVtNext = (id: number, c: Ptr): number => {
    const db = moduleOf(id).db;
    if (!canCallIntoJS(db)) return ERROR;
    const cursor = cursorOf(c);
    return callback(db, () => {
      const it = cursor.iterator!;
      let res: unknown;
      try {
        const next = it.next;
        if (typeof next !== 'function') return protocolError(c, 'The "options.rows" iterator must have a next() method');
        res = next.call(it);
      } catch (e) {
        return propagate(db, e);
      }
      if (!isObject(res)) return protocolError(c, 'The "options.rows" iterator\'s next() method must return an object');
      try {
        if (res.done) {
          cursor.row = undefined;
          return -1;
        }
        cursor.row = res.value;
        return OK;
      } catch (e) {
        return propagate(db, e);
      }
    });
  };

  const onVtColumn = (id: number, c: Ptr, ctx: Ptr, index: number): number => {
    const db = moduleOf(id).db;
    if (!canCallIntoJS(db)) return ERROR;
    const row = cursorOf(c).row;
    return callback(db, () => {
      if (!isObject(row)) {
        sq.sqlite3_result_null(ctx);
        return OK;
      }
      let v: unknown;
      try {
        v = row[index];
      } catch (e) {
        sq.sqlite3_result_error(ctx, empty, 0);
        return propagate(db, e);
      }
      try {
        result(ctx, v);
      } catch (e) {
        caught(e);
      }
      return OK;
    });
  };

  const onVtClose = (id: number, c: Ptr): void => {
    const cursor = cursors.get(c);
    cursors.delete(c);
    if (cursor) closeIterator(moduleOf(id).db, cursor);
  };

  setCallbacks({
    sqcb_func: onFunction as never,
    sqcb_step: onStep as never,
    sqcb_final: onFinal as never,
    sqcb_destroy: onDestroy as never,
    sqcb_authorize: onAuthorize,
    sqcb_trace: onTrace as never,
    sqcb_filter: onFilter,
    sqcb_conflict: onConflict,
    sqcb_vt_filter: onVtFilter,
    sqcb_vt_next: onVtNext,
    sqcb_vt_column: onVtColumn,
    sqcb_vt_close: onVtClose as never,
  });

  // --- Database -------------------------------------------------------------------------------

  const dbs = new WeakMap<object, DbState>();
  const unwrapDb = (self: unknown): DbState => {
    const db = dbs.get(self as object);
    if (!db) throw new TypeError('Illegal invocation');
    return db;
  };
  /** The garbage collector took a database object: Node's ~Database. */
  const dbRegistry = new FinalizationRegistry<DbState>((db) => {
    db.destructorDepth++;
    try {
      for (const job of db.backups) job.cleanup();
      db.backups.clear();
      if (db.conn) {
        finalizeStatements(db);
        deleteSessions(db);
        closeConnection(db);
      }
    } finally {
      db.destructorDepth--;
    }
    databases.delete(db.id);
  });

  const finalizeStatements = (db: DbState): void => {
    for (const st of db.statements) finalize(st);
    db.statements.clear();
  };
  const deleteSessions = (db: DbState): void => {
    for (const s of [...db.sessions]) deleteSession(s);
  };
  const closeConnection = (db: DbState): number => {
    const r = sq.sqlite3_close_v2(db.conn);
    return r;
  };

  /** Database::Open(). */
  const open = (db: DbState): void => {
    if (db.conn) throw badState('database is already open');
    library();
    const c = db.config;
    const flags = (c.readOnly ? OPEN_READONLY : OPEN_READWRITE | OPEN_CREATE) | OPEN_URI;
    let conn = 0;
    try {
      let r = withStrings([c.location], (name) => sq.sqlite3_open_v2(name, out, flags, 0));
      conn = i32(out);
      db.conn = conn;
      check(db, r);
      r = sq.sq_db_config(conn, DBCONFIG_DQS_DML, +c.enableDqs, 0);
      check(db, r);
      r = sq.sq_db_config(conn, DBCONFIG_DQS_DDL, +c.enableDqs, 0);
      check(db, r);
      r = sq.sq_db_config(conn, DBCONFIG_ENABLE_FKEY, +c.enableForeignKeys, out);
      check(db, r);
      r = sq.sq_db_config(conn, DBCONFIG_DEFENSIVE, +c.defensive, out);
      check(db, r);
      sq.sqlite3_busy_timeout(conn, c.timeout);
      c.limits.forEach((v, id) => {
        if (v !== undefined) sq.sqlite3_limit(conn, id, v);
      });
      // Without shared memory SQLite opens a database already in WAL mode only in exclusive locking mode
      // (sqlite.c): this connection then has the file to itself while it is open, others get SQLITE_BUSY.
      // That takes a write lock, which a read-only connection cannot.
      if (sq.sq_wal_file(conn)) {
        if (c.readOnly) throw sqliteErr(WAL_READ_ONLY, cstring(sq.sqlite3_errstr(CANTOPEN)), CANTOPEN);
        check(db, withStrings(['PRAGMA main.locking_mode=EXCLUSIVE'], (p) => sq.sqlite3_exec(conn, p, 0, 0, 0)));
      }
      if (db.enableLoadExtension) {
        r = sq.sq_db_config(conn, DBCONFIG_ENABLE_LOAD_EXTENSION, 1, 0);
        check(db, r);
      }
      databases.set(db.id, db);
      if (traceChannel.hasSubscribers()) enableTracing(db);
      if (typeof db.authorizer === 'function') check(db, sq.sq_set_authorizer(conn, db.id));
      conn = 0;
    } finally {
      // A failed open leaves no connection behind.
      if (conn) {
        sq.sqlite3_close_v2(conn);
        db.conn = 0;
        databases.delete(db.id);
      }
    }
  };

  /** ValidateDatabasePath(). */
  const databasePath = (path: unknown, field: string): string => {
    if (typeof path === 'string') {
      if (!path.includes('\0')) return path;
    } else if (isUint8Array(path)) {
      if (!path.includes(0)) return utf8Decode(path.slice());
    } else if (isObject(path)) {
      const href = path.href;
      if (typeof href === 'string' && !href.includes('\0')) {
        if (!URL.canParse(href)) throw err(TypeError, 'ERR_INVALID_URL', 'Invalid URL');
        if (!href.startsWith('file:')) throw err(TypeError, 'ERR_INVALID_URL_SCHEME', 'The URL must be of scheme file:');
        return href;
      }
    }
    throw argType(`The "${field}" argument must be a string, Uint8Array, or URL without null bytes.`);
  };

  /** An optional boolean option (undefined: unset). */
  const boolOption = (options: AnyObject, key: string, name = `options.${key}`): boolean | undefined => {
    const v = options[key];
    if (v === undefined) return undefined;
    if (typeof v !== 'boolean') throw argType(`The "${name}" argument must be a boolean.`);
    return v;
  };

  const Database = function Database(this: object, path: unknown, options?: unknown) {
    if (!new.target) throw err(TypeError, 'ERR_CONSTRUCT_CALL_REQUIRED', 'Cannot call constructor without `new`');
    return entry(() => {
      const location = databasePath(path, 'path');
      const config: OpenConfig = {
        location,
        readOnly: false,
        enableForeignKeys: true,
        enableDqs: false,
        timeout: 0,
        useBigInts: false,
        returnArrays: false,
        allowBareNamedParams: true,
        allowUnknownNamedParams: false,
        defensive: true,
        limits: [],
      };
      let openNow = true;
      let allowExtension = false;
      if (arguments.length > 1) {
        if (!isObject(options)) throw argType('The "options" argument must be an object.');
        openNow = boolOption(options, 'open') ?? true;
        config.readOnly = boolOption(options, 'readOnly') ?? false;
        config.enableForeignKeys = boolOption(options, 'enableForeignKeyConstraints') ?? true;
        config.enableDqs = boolOption(options, 'enableDoubleQuotedStringLiterals') ?? false;
        allowExtension = boolOption(options, 'allowExtension') ?? false;
        const timeout = options.timeout;
        if (timeout !== undefined) {
          if (!isInt32(timeout)) throw argType('The "options.timeout" argument must be an integer.');
          config.timeout = timeout;
        }
        config.useBigInts = boolOption(options, 'readBigInts') ?? false;
        config.returnArrays = boolOption(options, 'returnArrays') ?? false;
        config.allowBareNamedParams = boolOption(options, 'allowBareNamedParameters') ?? true;
        config.allowUnknownNamedParams = boolOption(options, 'allowUnknownNamedParameters') ?? false;
        config.defensive = boolOption(options, 'defensive') ?? true;
        const limits = options.limits;
        if (limits !== undefined) {
          if (!isObject(limits)) throw argType('The "options.limits" argument must be an object.');
          LIMITS.forEach((name, id) => {
            const v = limits[name];
            if (v === undefined) return;
            if (!isInt32(v)) throw argType(`The "options.limits.${name}" argument must be an integer.`);
            if (v < 0) throw outOfRange(`The "options.limits.${name}" argument must be non-negative.`);
            config.limits[id] = v;
          });
        }
      }
      const db: DbState = {
        id: nextId++,
        self: new WeakRef(this),
        config,
        conn: 0,
        allowLoadExtension: allowExtension,
        enableLoadExtension: allowExtension,
        ignoreNext: false,
        callbackDepth: 0,
        destructorDepth: 0,
        authorizerDepth: 0,
        traceSuppression: 0,
        stepping: [],
        statements: new Set(),
        sessions: new Set(),
        backups: new Set(),
        authorizer: null,
        limits: undefined,
        tracing: false,
      };
      dbs.set(this, db);
      Object.defineProperties(this, DB_ACCESSORS);
      (this as AnyObject)[Symbol.for('sqlite-type')] = 'node:sqlite';
      dbRegistry.register(this, db);
      if (openNow) open(db);
    });
  } as unknown as { new (path: unknown, options?: unknown): object; prototype: AnyObject };

  const openDb = (self: unknown): DbState => {
    const db = unwrapDb(self);
    if (!db.conn) throw badState(NOT_OPEN);
    return db;
  };
  /** THROW_AND_RETURN_IF_IN_AUTHORIZER. */
  const notInAuthorizer = (db: DbState): void => {
    if (db.authorizerDepth > 0) throw badState(IN_AUTHORIZER);
  };
  const usable = (self: unknown): DbState => {
    const db = openDb(self);
    notInAuthorizer(db);
    return db;
  };
  const stringArg = (v: unknown, name: string): string => {
    if (typeof v !== 'string') throw argType(`The "${name}" argument must be a string.`);
    return v;
  };

  const DB_ACCESSORS = accessors({
    isOpen(this: object) {
      return unwrapDb(this).conn !== 0;
    },
    isTransaction(this: object) {
      return entry(() => sq.sqlite3_get_autocommit(openDb(this).conn) === 0);
    },
    limits(this: object) {
      const db = unwrapDb(this);
      return (db.limits ??= limitsObject(db));
    },
  });

  /** DatabaseLimits: SQLite's limits as properties (V8's named interceptor). */
  const limitsObject = (db: DbState): object => {
    const id = (p: string | symbol): number => (typeof p === 'string' ? LIMITS.indexOf(p) : -1);
    const current = (i: number): number => {
      if (!db.conn) throw badState(NOT_OPEN);
      return sq.sqlite3_limit(db.conn, i, -1);
    };
    return new Proxy(
      {},
      {
        get: (t, p, r) => (id(p) < 0 ? Reflect.get(t, p, r) : entry(() => current(id(p)))),
        set: (t, p, v, r) => {
          const i = id(p);
          if (i < 0) return Reflect.set(t, p, v, r);
          return entry(() => {
            if (!db.conn) throw badState(NOT_OPEN);
            if (db.authorizerDepth > 0) throw badState(IN_AUTHORIZER);
            if (typeof v !== 'number') throw argType('Limit value must be a non-negative integer or Infinity.');
            let n: number;
            if (v === Infinity) n = 0x7fffffff;
            else if (!isInt32(v)) throw argType('Limit value must be a non-negative integer or Infinity.');
            else if (v < 0) throw outOfRange('Limit value must be non-negative.');
            else n = v;
            sq.sqlite3_limit(db.conn, i, n);
            db.config.limits[i] = n;
            return true;
          });
        },
        has: (t, p) => id(p) >= 0 || Reflect.has(t, p),
        deleteProperty: (t, p) => (id(p) >= 0 ? false : Reflect.deleteProperty(t, p)),
        ownKeys: (t) => [...LIMITS, ...Reflect.ownKeys(t)],
        getOwnPropertyDescriptor: (t, p) => {
          const i = id(p);
          if (i < 0) return Reflect.getOwnPropertyDescriptor(t, p);
          return { value: db.conn ? sq.sqlite3_limit(db.conn, i, -1) : undefined, writable: true, enumerable: true, configurable: true };
        },
      },
    );
  };

  const DbProto = Database.prototype;
  method(DbProto, 'open', function (this: object) {
    return entry(() => {
      open(unwrapDb(this));
    });
  });
  const close = (self: object): void => {
    const db = openDb(self);
    if (db.callbackDepth > 0) throw badState('database cannot be closed while in a callback');
    finalizeStatements(db);
    deleteSessions(db);
    const r = closeConnection(db);
    check(db, r);
    db.conn = 0;
    db.tracing = false;
    databases.delete(db.id);
  };
  method(DbProto, 'close', function (this: object) {
    return entry(() => close(this));
  });
  method(DbProto, Symbol.dispose, function (this: object) {
    try {
      entry(() => close(this));
    } catch {
      // Database::Dispose's TryCatch: disposal does not throw.
    }
  });

  method(DbProto, 'prepare', function (this: object, sql: unknown, options?: unknown) {
    return entry(() => {
      const db = usable(this);
      const source = stringArg(sql, 'sql');
      let returnArrays: boolean | undefined;
      let useBigInts: boolean | undefined;
      let allowBare: boolean | undefined;
      let allowUnknown: boolean | undefined;
      let persistent: boolean | undefined;
      if (arguments.length > 1 && options !== undefined) {
        if (!isObject(options)) throw argType('The "options" argument must be an object.');
        returnArrays = boolOption(options, 'returnArrays');
        useBigInts = boolOption(options, 'readBigInts');
        allowBare = boolOption(options, 'allowBareNamedParameters');
        allowUnknown = boolOption(options, 'allowUnknownNamedParameters');
        persistent = boolOption(options, 'persistent');
      }
      if (!db.conn) throw badState(NOT_OPEN);
      const s = prepareStatement(db, source, persistent ? PREPARE_PERSISTENT : 0);
      const st = statement(db, s);
      if (returnArrays !== undefined) st.state.returnArrays = returnArrays;
      if (useBigInts !== undefined) st.state.useBigInts = useBigInts;
      if (allowBare !== undefined) st.state.allowBare = allowBare;
      if (allowUnknown !== undefined) st.state.allowUnknown = allowUnknown;
      return st.object;
    });
  });

  /** sqlite3_prepare_v3; an input without SQL is an error. */
  const prepareStatement = (db: DbState, sql: string, flags: number): Ptr => {
    setI32(out, 0);
    const r = withStrings([sql], (p) => sq.sqlite3_prepare_v3(db.conn, p, -1, flags, out, 0));
    const s = i32(out);
    if (r !== OK) {
      if (s) sq.sqlite3_finalize(s);
      throw sqliteError(db);
    }
    if (!s) throw argValue('The SQL query contains no statements.');
    return s;
  };

  method(DbProto, 'exec', function (this: object, sql: unknown) {
    return entry(() => {
      const db = usable(this);
      const source = stringArg(sql, 'sql');
      check(db, withStrings([source], (p) => sq.sqlite3_exec(db.conn, p, 0, 0, 0)));
    });
  });

  method(DbProto, 'function', function (this: object, name: unknown, ...rest: unknown[]) {
    return entry(() => {
      const db = usable(this);
      const fname = stringArg(name, 'name');
      const fnIndex = rest.length < 2 ? 0 : 1;
      let bigint = false;
      let varargs = false;
      let deterministic = false;
      let directOnly = false;
      if (fnIndex > 0) {
        const options = rest[0];
        if (!isObject(options)) throw argType('The "options" argument must be an object.');
        bigint = boolOption(options, 'useBigIntArguments') ?? false;
        varargs = boolOption(options, 'varargs') ?? false;
        deterministic = boolOption(options, 'deterministic') ?? false;
        directOnly = boolOption(options, 'directOnly') ?? false;
      }
      const fn = rest[fnIndex];
      if (typeof fn !== 'function') throw argType('The "function" argument must be a function.');
      let argc = -1;
      if (!varargs) {
        const len = fn.length;
        if (!isInt32(len)) throw argType('The "function.length" property must be an integer.');
        argc = len;
      }
      if (!db.conn) throw badState(NOT_OPEN);
      const id = nextId++;
      registrations.set(id, { kind: 'function', db, fn: fn as (...a: unknown[]) => unknown, bigint });
      const flags = UTF8 | (deterministic ? DETERMINISTIC : 0) | (directOnly ? DIRECTONLY : 0);
      check(db, withStrings([fname], (p) => sq.sq_create_function(db.conn, p, argc, flags, id)));
    });
  });

  method(DbProto, 'createTagStore', function (this: object, maxSize?: unknown) {
    return entry(() => {
      const db = usable(this);
      let capacity = 1000;
      if (arguments.length > 0 && maxSize !== undefined) {
        if (typeof maxSize !== 'number') throw argType('The "maxSize" argument must be a positive integer.');
        if (Math.floor(maxSize) !== maxSize || maxSize <= 0 || maxSize > 0x7fffffff) {
          throw outOfRange('The "maxSize" argument must be a positive integer.');
        }
        capacity = maxSize;
      }
      return tagStore(db, this, capacity);
    });
  });

  method(DbProto, 'location', function (this: object, dbName?: unknown) {
    return entry(() => {
      const db = openDb(this);
      const name = dbName === undefined ? 'main' : stringArg(dbName, 'dbName');
      const file = withStrings([name], (p) => cstring(sq.sqlite3_db_filename(db.conn, p)));
      return file ? file : null;
    });
  });

  method(DbProto, 'aggregate', function (this: object, name: unknown, options: unknown) {
    return entry(() => {
      const db = usable(this);
      const fname = stringArg(name, 'name');
      if (!isObject(options)) throw argType('The "options" argument must be an object.');
      const start = options.start;
      if (start === undefined) throw argType('The "options.start" argument must be a function or a primitive value.');
      const step = options.step;
      if (typeof step !== 'function') throw argType('The "options.step" argument must be a function.');
      const resultFn = options.result;
      const bigint = boolOption(options, 'useBigIntArguments') ?? false;
      const varargs = boolOption(options, 'varargs') ?? false;
      const directOnly = boolOption(options, 'directOnly') ?? false;
      const inverse = options.inverse;
      if (inverse !== undefined && typeof inverse !== 'function') throw argType('The "options.inverse" argument must be a function.');
      let argc = -1;
      if (!varargs) {
        let len = step.length;
        if (!isInt32(len)) throw argType('The "options.step.length" property must be an integer.');
        argc = len - 1;
        if (inverse) {
          len = inverse.length;
          if (!isInt32(len)) throw argType('The "options.inverse.length" property must be an integer.');
        }
        argc = Math.max(argc, len - 1, 0);
      }
      if (!db.conn) throw badState(NOT_OPEN);
      const id = nextId++;
      registrations.set(id, {
        kind: 'aggregate',
        db,
        bigint,
        start,
        step: step as (...a: unknown[]) => unknown,
        inverse: (inverse as (...a: unknown[]) => unknown) ?? null,
        result: typeof resultFn === 'function' ? (resultFn as (...a: unknown[]) => unknown) : null,
      });
      const flags = UTF8 | (directOnly ? DIRECTONLY : 0);
      check(db, withStrings([fname], (p) => sq.sq_create_aggregate(db.conn, p, argc, flags, id, inverse ? 1 : 0)));
    });
  });

  method(DbProto, 'createSession', function (this: object, options?: unknown) {
    return entry(() => {
      const db = usable(this);
      let table = '';
      let dbName = 'main';
      if (arguments.length > 0) {
        if (!isObject(options)) throw argType('The "options" argument must be an object.');
        if (Object.prototype.hasOwnProperty.call(options, 'table')) {
          const t = options.table;
          if (typeof t !== 'string') throw argType('The "options.table" argument must be a string.');
          table = t;
        }
        if (Object.prototype.hasOwnProperty.call(options, 'db')) {
          const d = options.db;
          if (typeof d !== 'string') throw argType('The "options.db" argument must be a string.');
          dbName = d;
        }
      }
      if (!db.conn) throw badState(NOT_OPEN);
      check(db, withStrings([dbName], (p) => sq.sqlite3session_create(db.conn, p, out)));
      const s = i32(out);
      const r = withStrings([table === '' ? null : table], (p) => sq.sqlite3session_attach(s, p));
      if (r !== OK) {
        sq.sqlite3session_delete(s);
        throw sqliteError(db);
      }
      return session(db, this, s);
    });
  });

  method(DbProto, 'applyChangeset', function (this: object, changeset: unknown, options?: unknown) {
    return entry(() => {
      const db = usable(this);
      if (!isUint8Array(changeset)) throw argType('The "changeset" argument must be a Uint8Array.');
      const reg: Extract<Registration, { kind: 'changeset' }> = { kind: 'changeset', filter: null, conflict: null };
      if (arguments.length > 1 && options !== undefined) {
        if (!isObject(options)) throw argType('The "options" argument must be an object.');
        const onConflict = options.onConflict;
        if (onConflict !== undefined) {
          if (typeof onConflict !== 'function') throw argType('The "options.onConflict" argument must be a function.');
          reg.conflict = (type) => {
            const r = onConflict.call(null, type);
            return isInt32(r) ? r : -1;
          };
        }
        if (Object.prototype.hasOwnProperty.call(options, 'filter')) {
          const filter = options.filter;
          if (typeof filter !== 'function') throw argType('The "options.filter" argument must be a function.');
          let failedBefore = false;
          reg.filter = (table) => {
            if (failedBefore) return false;
            try {
              return Boolean(filter.call(null, table));
            } catch (e) {
              failedBefore = true;
              throw e;
            }
          };
        }
      }
      if (!db.conn) throw badState(NOT_OPEN);
      if (changeset.byteLength > 0x7fffffff) throw outOfRange('The changeset is too large.');
      const id = nextId++;
      registrations.set(id, reg);
      let r: number;
      try {
        r = callback(db, () =>
          withBytes(changeset.slice(), (p, n) => sq.sq_changeset_apply(db.conn, n, p, id, reg.filter ? 1 : 0)),
        );
      } finally {
        registrations.delete(id);
      }
      if (r === OK) return true;
      if (r === ABORT) return false;
      throw errcodeError(r);
    });
  });

  method(DbProto, 'enableLoadExtension', function (this: object, allow: unknown) {
    return entry(() => {
      const db = usable(this);
      if (typeof allow !== 'boolean') throw argType('The "allow" argument must be a boolean.');
      if (!db.allowLoadExtension && allow) {
        throw badState('Cannot enable extension loading because it was disabled at database creation.');
      }
      db.enableLoadExtension = allow;
      check(db, sq.sq_db_config(db.conn, DBCONFIG_ENABLE_LOAD_EXTENSION, +allow, 0));
    });
  });

  method(DbProto, 'enableDefensive', function (this: object, active: unknown) {
    return entry(() => {
      const db = usable(this);
      if (typeof active !== 'boolean') throw argType('The "active" argument must be a boolean.');
      check(db, sq.sq_db_config(db.conn, DBCONFIG_DEFENSIVE, +active, out));
      db.config.defensive = active;
    });
  });

  method(DbProto, 'loadExtension', function (this: object, path: unknown) {
    return entry(() => {
      const db = unwrapDb(this);
      if (!db.conn) throw badState(NOT_OPEN);
      if (!db.allowLoadExtension || !db.enableLoadExtension) throw badState('extension loading is not allowed');
      notInAuthorizer(db);
      stringArg(path, 'path');
      // The box runs no machine code: SQLite is built without extension loading (SQLITE_OMIT_LOAD_EXTENSION).
      throw err(Error, 'ERR_LOAD_SQLITE_EXTENSION', 'Loading SQLite extensions is not supported in this runtime: they are machine code');
    });
  });

  method(DbProto, 'serialize', function (this: object, dbName?: unknown) {
    return entry(() => {
      const db = usable(this);
      const name = dbName === undefined ? 'main' : stringArg(dbName, 'dbName');
      const view = new DataView(u8().buffer);
      view.setBigInt64(out, 0n, true);
      const data = withStrings([name], (p) => sq.sqlite3_serialize(db.conn, p, out, 0));
      const size = Number(new DataView(u8().buffer).getBigInt64(out, true));
      if (!data) {
        if (size === 0) return new Uint8Array(0);
        throw sqliteError(db);
      }
      const bytes = u8().slice(data, data + size);
      sq.sqlite3_free(data);
      return bytes;
    });
  });

  method(DbProto, 'deserialize', function (this: object, buffer: unknown, options?: unknown) {
    return entry(() => {
      const db = openDb(this);
      if (db.callbackDepth > 0) throw badState('database cannot be deserialized while in a callback');
      if (!isUint8Array(buffer)) throw argType('The "buffer" argument must be a Uint8Array.');
      const length = buffer.byteLength;
      if (length === 0) throw argValue('The "buffer" argument must not be empty.');
      let name = 'main';
      if (arguments.length > 1 && options !== undefined) {
        if (!isObject(options)) throw argType('The "options" argument must be an object.');
        const v = options.dbName;
        if (v !== undefined) {
          if (typeof v !== 'string') throw argType('The "options.dbName" argument must be a string.');
          name = v;
        }
      }
      if (!db.conn) throw badState(NOT_OPEN);
      const p = sq.sqlite3_malloc64(BigInt(length));
      if (!p) throw noMemory();
      if (buffer.byteLength !== length) {
        sq.sqlite3_free(p);
        throw badState('The "buffer" argument was resized while reading "options"');
      }
      u8().set(buffer, p);
      finalizeStatements(db);
      const r = withStrings([name], (n) =>
        sq.sqlite3_deserialize(db.conn, n, p, BigInt(length), BigInt(length), DESERIALIZE_FREEONCLOSE | DESERIALIZE_RESIZEABLE),
      );
      if (r !== OK) throw sqliteError(db);
    });
  });

  method(DbProto, 'setAuthorizer', function (this: object, cb: unknown) {
    return entry(() => {
      const db = usable(this);
      if (cb === null) {
        sq.sq_set_authorizer(db.conn, 0);
        db.authorizer = null;
        return;
      }
      if (typeof cb !== 'function') throw argType('The "callback" argument must be a function or null.');
      db.authorizer = cb as (...args: unknown[]) => unknown;
      check(db, sq.sq_set_authorizer(db.conn, db.id));
    });
  });

  method(DbProto, 'createModule', function (this: object, name: unknown, options: unknown) {
    return entry(() => {
      const db = usable(this);
      const mname = stringArg(name, 'name');
      if (!isObject(options)) throw argType('The "options" argument must be an object.');
      const columns = options.columns;
      if (!Array.isArray(columns)) throw argType('The "options.columns" argument must be an array.');
      const count = columns.length;
      if (count === 0) throw argValue('The "options.columns" array must not be empty.');
      const rows = options.rows;
      if (typeof rows !== 'function') throw argType('The "options.rows" argument must be a function.');
      const directOnly = boolOption(options, 'directOnly') ?? false;
      const bigint = boolOption(options, 'useBigIntArguments') ?? false;
      let schema = 'CREATE TABLE x(';
      const hidden: number[] = [];
      for (let i = 0; i < count; i++) {
        const col = columns[i];
        if (!isObject(col)) throw argType('Each column in "options.columns" must be an object.');
        const cname = col.name;
        if (typeof cname !== 'string') throw argType('The column "name" property must be a string.');
        const ctype = col.type;
        if (typeof ctype !== 'string') throw argType('The column "type" property must be a string.');
        const h = col.hidden;
        if (h !== undefined && typeof h !== 'boolean') throw argType('The column "hidden" property must be a boolean.');
        if (h) hidden.push(i);
        if (i > 0) schema += ', ';
        if (!['INTEGER', 'TEXT', 'REAL', 'BLOB', 'ANY'].includes(ctype)) {
          throw argValue("The column \"type\" property must be one of 'INTEGER', 'TEXT', 'REAL', 'BLOB', or 'ANY'.");
        }
        schema += `"${cname.replaceAll('"', '""')}" ${ctype}${h ? ' HIDDEN' : ''}`;
      }
      schema += ')';
      if (!db.conn) throw badState(NOT_OPEN);
      const id = nextId++;
      registrations.set(id, { kind: 'module', db, rows: rows as (...a: unknown[]) => unknown, hidden: hidden.length, bigint });
      const list = new Uint8Array(new Int32Array(hidden).buffer);
      const r = withBytes(list, (p) =>
        withStrings([mname, schema], (n, s) => sq.sq_create_module(db.conn, n, id, s, count, p, hidden.length, +directOnly)),
      );
      check(db, r);
    });
  });

  // --- Statement ------------------------------------------------------------------------------

  const Statement = illegalConstructor('Statement');
  const StmtProto = Statement.prototype;
  const stmts = new WeakMap<object, StmtState>();
  /** The statement object keeps its database's object alive (Statement's BaseObjectPtr<Database>). */
  const stmtDbObjects = new WeakMap<object, object | undefined>();
  /** The garbage collector took a statement object: Node's ~Statement. */
  const stmtRegistry = new FinalizationRegistry<StmtState>((st) => {
    st.db.destructorDepth++;
    try {
      st.db.statements.delete(st);
      if (st.stmt) finalize(st);
    } finally {
      st.db.destructorDepth--;
    }
  });

  const finalize = (st: StmtState): void => {
    if (!st.stmt) return;
    st.db.traceSuppression++;
    try {
      sq.sqlite3_finalize(st.stmt);
    } finally {
      st.db.traceSuppression--;
    }
    st.stmt = 0;
    st.columnNames = null;
    st.columnNamesReprepare = -1;
  };

  /** Statement::Create(). */
  const statement = (db: DbState, s: Ptr): { object: object; state: StmtState } => {
    const object = Object.create(StmtProto);
    Object.defineProperties(object, STMT_ACCESSORS);
    const state: StmtState = {
      db,
      stmt: s,
      returnArrays: db.config.returnArrays,
      useBigInts: db.config.useBigInts,
      allowBare: db.config.allowBareNamedParams,
      allowUnknown: db.config.allowUnknownNamedParams,
      resetGeneration: 0,
      bareNames: null,
      columnNames: null,
      columnNamesReprepare: -1,
    };
    stmts.set(object, state);
    stmtDbObjects.set(object, db.self.deref());
    db.statements.add(state);
    stmtRegistry.register(object, state, state);
    return { object, state };
  };

  const unwrapStmt = (self: unknown): StmtState => {
    const st = stmts.get(self as object);
    if (!st) throw new TypeError('Illegal invocation');
    return st;
  };
  const liveStmt = (self: unknown): StmtState => {
    const st = unwrapStmt(self);
    if (!st.stmt) throw badState(FINALIZED);
    return st;
  };
  /** THROW_AND_RETURN_IF_STEPPING. */
  const notStepping = (st: StmtState): void => {
    if (st.db.stepping.includes(st.stmt)) throw badState('statement is already being executed');
  };
  /** THROW_AND_RETURN_IF_BUSY_IN_AUTHORIZER. */
  const notBusyInAuthorizer = (st: StmtState): void => {
    if (st.db.authorizerDepth > 0 && sq.sqlite3_stmt_busy(st.stmt)) throw badState(IN_AUTHORIZER);
  };
  /** SteppingStatementGuard. */
  const stepping = <T>(st: StmtState, fn: () => T): T => {
    const s = st.stmt;
    st.db.stepping.push(s);
    try {
      return fn();
    } finally {
      st.db.stepping.pop();
    }
  };
  const resetStatement = (st: StmtState): number => {
    st.resetGeneration++;
    return sq.sqlite3_reset(st.stmt);
  };

  /** Statement::BindValue(). */
  const bindValue = (st: StmtState, v: unknown, index: number): void => {
    const s = st.stmt;
    let r: number;
    if (typeof v === 'number') r = sq.sqlite3_bind_double(s, index, v);
    else if (typeof v === 'string') {
      const bytes = utf8Encode(v);
      r = sq.sq_bind_text(s, index, owned(bytes), bytes.length);
    } else if (v === null || v === undefined) r = sq.sqlite3_bind_null(s, index);
    else if (isBytes(v)) {
      const bytes = contents(v);
      r = bytes ? sq.sq_bind_blob(s, index, owned(bytes), bytes.length) : sq.sqlite3_bind_null(s, index);
    } else if (typeof v === 'boolean') r = sq.sqlite3_bind_int64(s, index, v ? 1n : 0n);
    else if (typeof v === 'bigint') {
      if (v < INT64_MIN || v > INT64_MAX) throw argValue('BigInt value is too large to bind.');
      r = sq.sqlite3_bind_int64(s, index, v);
    } else throw argType(`Provided value cannot be bound to SQLite parameter ${index}.`);
    check(st.db, r);
  };

  /** Statement::BindParams(): named parameters from a leading object, then the anonymous ones. */
  const bindParams = (st: StmtState, params: unknown[]): void => {
    const s = st.stmt;
    check(st.db, sq.sqlite3_clear_bindings(s));
    let anon = 1;
    let start = 0;
    const first = params[0];
    if (isObject(first) && !isBytes(first)) {
      const keys = Object.keys(first);
      if (st.allowBare && !st.bareNames) {
        const names = (st.bareNames = new Map());
        const count = sq.sqlite3_bind_parameter_count(s);
        for (let i = 1; i <= count; i++) {
          const full = cstring(sq.sqlite3_bind_parameter_name(s, i));
          if (full === null) continue;
          const bare = full.slice(1);
          const existing = names.get(bare);
          if (existing === undefined) names.set(bare, full);
          else if (existing !== full) {
            throw badState(`Cannot create bare named parameter '${bare}' because of conflicting names '${existing}' and '${full}'.`);
          }
        }
      }
      for (const key of keys) {
        let r = withStrings([key], (p) => sq.sqlite3_bind_parameter_index(s, p));
        if (r === 0) {
          if (st.allowBare) {
            const full = st.bareNames!.get(key);
            if (full !== undefined) r = withStrings([full], (p) => sq.sqlite3_bind_parameter_index(s, p));
          }
          if (r === 0) {
            if (st.allowUnknown) continue;
            throw badState(`Unknown named parameter '${key}'`);
          }
        }
        bindValue(st, first[key], r);
      }
      start++;
    }
    for (let i = start; i < params.length; i++) {
      for (;;) {
        const name = sq.sqlite3_bind_parameter_name(s, anon);
        if (!name || u8()[name] === 0x3f /* ? */) break;
        anon++;
      }
      bindValue(st, params[i], anon);
      anon++;
    }
  };

  /** Statement::GetCachedColumnNames(). */
  const columnNames = (st: StmtState): string[] => {
    const reprepare = sq.sqlite3_stmt_status(st.stmt, STMTSTATUS_REPREPARE, 0);
    if (reprepare !== st.columnNamesReprepare || !st.columnNames) {
      const n = sq.sqlite3_column_count(st.stmt);
      const names: string[] = [];
      for (let i = 0; i < n; i++) names.push(columnName(st, i));
      st.columnNames = names;
      st.columnNamesReprepare = reprepare;
    }
    return st.columnNames;
  };
  const columnName = (st: StmtState, i: number): string => {
    const name = cstring(sq.sqlite3_column_name(st.stmt, i));
    if (name === null) throw badState(`Cannot get name of column ${i}`);
    return name;
  };

  /** The current row: an array, or an object without prototype. */
  const row = (st: StmtState, n: number): unknown => {
    const s = st.stmt;
    const big = st.useBigInts;
    const values = new Array(n);
    for (let i = 0; i < n; i++) values[i] = column(s, i, big);
    if (st.returnArrays) return values;
    const names = columnNames(st);
    const o = Object.create(null);
    for (let i = 0; i < n; i++) o[names[i]] = values[i];
    return o;
  };

  /** Resets the statement when `fn` leaves early (the helpers' OnScopeLeave). */
  const resetting = <T>(st: StmtState, fn: (done: () => void) => T): T => {
    let needsReset = true;
    try {
      return fn(() => {
        needsReset = false;
        check(st.db, sq.sqlite3_reset(st.stmt));
      });
    } finally {
      if (needsReset && st.stmt) sq.sqlite3_reset(st.stmt);
    }
  };

  /** StatementExecutionHelper::All(). */
  const all = (st: StmtState): unknown[] =>
    stepping(st, () => {
      const rows: unknown[] = [];
      const s = st.stmt;
      let n = 0;
      let r: number;
      while ((r = sq.sqlite3_step(s)) === ROW) {
        if (n === 0) n = sq.sqlite3_column_count(s);
        rows.push(row(st, n));
      }
      check(st.db, r, DONE);
      return rows;
    });

  /** StatementExecutionHelper::Run(). */
  const run = (st: StmtState): AnyObject =>
    stepping(st, () =>
      resetting(st, (done) => {
        const db = st.db;
        const r = sq.sqlite3_step(st.stmt);
        if (r !== DONE && r !== ROW) throw sqliteError(db);
        done();
        const lastInsertRowid = integer(sq.sqlite3_last_insert_rowid(db.conn), st.useBigInts);
        const changes = integer(sq.sqlite3_changes64(db.conn), st.useBigInts);
        return { changes, lastInsertRowid };
      }),
    );

  /** StatementExecutionHelper::Get(). */
  const get = (st: StmtState): unknown =>
    stepping(st, () =>
      resetting(st, (done) => {
        const r = sq.sqlite3_step(st.stmt);
        if (r === DONE) {
          done();
          return undefined;
        }
        if (r !== ROW) throw sqliteError(st.db);
        const n = sq.sqlite3_column_count(st.stmt);
        if (n === 0) {
          done();
          return undefined;
        }
        const value = row(st, n);
        done();
        return value;
      }),
    );

  /** What every execution method checks and does first: reset, then bind. */
  const prepareRun = (self: unknown): StmtState => {
    const st = liveStmt(self);
    notInAuthorizer(st.db);
    notStepping(st);
    return st;
  };

  method(StmtProto, 'iterate', function (this: object, ...params: unknown[]) {
    return entry(() => {
      const st = prepareRun(this);
      stepping(st, () => {
        check(st.db, resetStatement(st));
        bindParams(st, params);
      });
      return iterator(this, st);
    });
  });
  method(StmtProto, 'all', function (this: object, ...params: unknown[]) {
    return entry(() => {
      const st = prepareRun(this);
      return stepping(st, () => {
        check(st.db, resetStatement(st));
        bindParams(st, params);
        return resetting(st, (done) => {
          const rows = all(st);
          done();
          return rows;
        });
      });
    });
  });
  method(StmtProto, 'get', function (this: object, ...params: unknown[]) {
    return entry(() => {
      const st = prepareRun(this);
      return stepping(st, () => {
        check(st.db, resetStatement(st));
        bindParams(st, params);
        return get(st);
      });
    });
  });
  method(StmtProto, 'run', function (this: object, ...params: unknown[]) {
    return entry(() => {
      const st = prepareRun(this);
      return stepping(st, () => {
        check(st.db, resetStatement(st));
        bindParams(st, params);
        return run(st);
      });
    });
  });
  const nullable = (p: Ptr): string | null => cstring(p);
  method(StmtProto, 'columns', function (this: object) {
    return entry(() => {
      const st = liveStmt(this);
      const s = st.stmt;
      const n = sq.sqlite3_column_count(s);
      const cols: AnyObject[] = [];
      for (let i = 0; i < n; i++) {
        const c = Object.create(null);
        c.column = nullable(sq.sqlite3_column_origin_name(s, i));
        c.database = nullable(sq.sqlite3_column_database_name(s, i));
        c.name = columnName(st, i);
        c.table = nullable(sq.sqlite3_column_table_name(s, i));
        c.type = nullable(sq.sqlite3_column_decltype(s, i));
        cols.push(c);
      }
      return cols;
    });
  });
  const STMT_ACCESSORS = accessors({
    sourceSQL(this: object) {
      return entry(() => cstring(sq.sqlite3_sql(liveStmt(this).stmt)));
    },
    expandedSQL(this: object) {
      return entry(() => {
        const p = sq.sqlite3_expanded_sql(liveStmt(this).stmt);
        if (!p) throw sqliteErr('Expanded SQL text would exceed configured limits', null, 0);
        const s = cstring(p);
        sq.sqlite3_free(p);
        return s;
      });
    },
  });
  method(StmtProto, 'stat', function (this: object, counter: unknown) {
    return entry(() => {
      const st = liveStmt(this);
      if (typeof counter !== 'string') throw argType('The "counter" argument must be a string.');
      const op = Object.prototype.hasOwnProperty.call(STATUS, counter) ? STATUS[counter] : undefined;
      if (op === undefined) throw argValue('The "counter" argument is not a valid statistic name.');
      return sq.sqlite3_stmt_status(st.stmt, op, 0);
    });
  });
  method(StmtProto, 'resetStats', function (this: object) {
    return entry(() => {
      const st = liveStmt(this);
      for (const op of Object.values(STATUS)) if (op !== STMTSTATUS_MEMUSED) sq.sqlite3_stmt_status(st.stmt, op, 1);
      st.columnNames = null;
      st.columnNamesReprepare = -1;
    });
  });
  const setter = (name: string, arg: string, field: 'allowBare' | 'allowUnknown' | 'useBigInts' | 'returnArrays'): void =>
    method(StmtProto, name, function (this: object, v: unknown) {
      return entry(() => {
        const st = liveStmt(this);
        if (typeof v !== 'boolean') throw argType(`The "${arg}" argument must be a boolean.`);
        st[field] = v;
      });
    });
  setter('setAllowBareNamedParameters', 'allowBareNamedParameters', 'allowBare');
  setter('setAllowUnknownNamedParameters', 'enabled', 'allowUnknown');
  setter('setReadBigInts', 'readBigInts', 'useBigInts');
  setter('setReturnArrays', 'returnArrays', 'returnArrays');
  const closeStatement = (st: StmtState): void => {
    st.db.statements.delete(st);
    stmtRegistry.unregister(st);
    finalize(st);
  };
  method(StmtProto, 'close', function (this: object) {
    return entry(() => {
      const st = liveStmt(this);
      notStepping(st);
      notBusyInAuthorizer(st);
      closeStatement(st);
    });
  });
  method(StmtProto, Symbol.dispose, function (this: object) {
    return entry(() => {
      const st = unwrapStmt(this);
      if (!st.stmt) return;
      notStepping(st);
      notBusyInAuthorizer(st);
      closeStatement(st);
    });
  });

  // What node:sqlite does not expose and the better-sqlite3 stand-in needs (src/nodejs/standins.cjs): a
  // statement's parameter names and sqlite3_stmt_readonly(), a connection's sqlite3_total_changes64().
  const INTERNALS = Symbol.for('h5box.sqlite.internals');
  Object.defineProperty(StmtProto, INTERNALS, {
    value(this: object) {
      return entry(() => {
        const s = liveStmt(this).stmt;
        const parameters: (string | null)[] = [];
        const n = sq.sqlite3_bind_parameter_count(s);
        for (let i = 1; i <= n; i++) parameters.push(cstring(sq.sqlite3_bind_parameter_name(s, i)));
        return { readonly: sq.sqlite3_stmt_readonly(s) !== 0, parameters };
      });
    },
  });
  // And for its Backup, which steps synchronously: a backup of `attached` into a new connection to `file`, as
  // better-sqlite3 makes one (node:sqlite's backup() is asynchronous).
  Object.defineProperty(DbProto, INTERNALS, {
    value(this: object, what: string, file?: string, attached?: string) {
      return entry(() => {
        const db = openDb(this);
        if (what === 'totalChanges') return Number(sq.sqlite3_total_changes64(db.conn));
        library();
        let r = withStrings([file!], (p) => sq.sqlite3_open_v2(p, out, OPEN_READWRITE | OPEN_CREATE, 0));
        let dest = i32(out);
        let job = r === OK ? withStrings(['main', attached!], (d, s) => sq.sqlite3_backup_init(dest, d, db.conn, s)) : 0;
        if (!job) {
          const e = connectionError(dest);
          sq.sqlite3_close_v2(dest);
          throw e;
        }
        const cleanup = (): void => {
          if (job) sq.sqlite3_backup_finish(job);
          if (dest) sq.sqlite3_close_v2(dest);
          job = dest = 0;
          db.backups.delete(handle);
        };
        const handle = { cleanup };
        db.backups.add(handle);
        return {
          step(pages: number) {
            r = sq.sqlite3_backup_step(job, pages) & 0xff;
            const errstr = r === OK || r === DONE || r === BUSY || r === LOCKED ? null : cstring(sq.sqlite3_errstr(r));
            return { status: r, errstr, totalPages: sq.sqlite3_backup_pagecount(job), remainingPages: sq.sqlite3_backup_remaining(job) };
          },
          close: cleanup,
        };
      });
    },
  });

  // --- StatementIterator ----------------------------------------------------------------------

  interface IterState {
    readonly statement: object;
    readonly st: StmtState;
    done: boolean;
    readonly generation: number;
  }
  const iters = new WeakMap<object, IterState>();
  const StatementIterator = illegalConstructor('StatementIterator');
  const IterProto = StatementIterator.prototype;
  Object.setPrototypeOf(IterProto, ITERATOR_PROTOTYPE);
  const iterResult = (done: boolean, value: unknown): AnyObject => {
    const r = Object.create(null);
    r.done = done;
    r.value = value;
    return r;
  };
  const iterator = (statement: object, st: StmtState): object => {
    const it = Object.create(IterProto);
    iters.set(it, { statement, st, done: false, generation: st.resetGeneration });
    return it;
  };
  const unwrapIter = (self: unknown): IterState => {
    const it = iters.get(self as object);
    if (!it) throw new TypeError('Illegal invocation');
    return it;
  };
  method(IterProto, 'next', function (this: object) {
    return entry(() => {
      const it = unwrapIter(this);
      const st = it.st;
      if (!st.stmt) throw badState(FINALIZED);
      if (it.done) return iterResult(true, null);
      notInAuthorizer(st.db);
      notStepping(st);
      if (it.generation !== st.resetGeneration) throw badState('iterator was invalidated');
      return stepping(st, () => {
        const r = sq.sqlite3_step(st.stmt);
        if (r !== ROW) {
          check(st.db, r, DONE);
          it.done = true;
          check(st.db, sq.sqlite3_reset(st.stmt));
          return iterResult(true, null);
        }
        return iterResult(false, row(st, sq.sqlite3_column_count(st.stmt)));
      });
    });
  });
  method(IterProto, 'return', function (this: object) {
    return entry(() => {
      const it = unwrapIter(this);
      const st = it.st;
      if (!st.stmt) throw badState(FINALIZED);
      if (!it.done) {
        notInAuthorizer(st.db);
        notStepping(st);
        sq.sqlite3_reset(st.stmt);
      }
      it.done = true;
      return iterResult(true, null);
    });
  });

  // --- Session --------------------------------------------------------------------------------

  const Session = illegalConstructor('Session');
  const SessionProto = Session.prototype;
  const sessions = new WeakMap<object, SessionState>();
  const sessionDbObjects = new WeakMap<object, object | undefined>();
  const sessionRegistry = new FinalizationRegistry<SessionState>((s) => deleteSession(s));
  const deleteSession = (s: SessionState): void => {
    if (!s.session) return;
    sq.sqlite3session_delete(s.session);
    s.session = 0;
    s.db.sessions.delete(s);
  };
  const session = (db: DbState, dbObject: object, p: Ptr): object => {
    const object = Object.create(SessionProto);
    const state: SessionState = { db, session: p, generating: false };
    sessions.set(object, state);
    sessionDbObjects.set(object, dbObject);
    db.sessions.add(state);
    sessionRegistry.register(object, state, state);
    return object;
  };
  const unwrapSession = (self: unknown): SessionState => {
    const s = sessions.get(self as object);
    if (!s) throw new TypeError('Illegal invocation');
    return s;
  };
  const changeset = (name: string, generate: (s: Ptr, n: Ptr, p: Ptr) => number): void =>
    method(SessionProto, name, function (this: object) {
      return entry(() => {
        const s = unwrapSession(this);
        if (!s.db.conn) throw badState(NOT_OPEN);
        if (!s.session) throw badState('session is not open');
        notInAuthorizer(s.db);
        s.generating = true;
        try {
          check(s.db, generate(s.session, out, out + 4));
        } finally {
          s.generating = false;
        }
        const n = i32(out);
        const p = i32(out + 4);
        const bytes = n > 0 ? u8().slice(p, p + n) : new Uint8Array(0);
        sq.sqlite3_free(p);
        return bytes;
      });
    });
  changeset('changeset', (s, n, p) => sq.sqlite3session_changeset(s, n, p));
  changeset('patchset', (s, n, p) => sq.sqlite3session_patchset(s, n, p));
  const closeSession = (self: object, dispose: boolean): void => {
    const s = unwrapSession(self);
    if (dispose && !s.session) return;
    if (!dispose && !s.db.conn) throw badState(NOT_OPEN);
    if (!s.session) throw badState('session is not open');
    if (s.generating) throw badState('session is currently in use');
    if (s.db.callbackDepth > 0) throw badState('session cannot be closed while in a callback');
    sessionRegistry.unregister(s);
    deleteSession(s);
  };
  method(SessionProto, 'close', function (this: object) {
    return entry(() => closeSession(this, false));
  });
  method(SessionProto, Symbol.dispose, function (this: object) {
    return entry(() => closeSession(this, true));
  });

  // --- SQLTagStore ----------------------------------------------------------------------------

  interface TagStore {
    readonly db: DbState;
    readonly dbObject: object;
    readonly capacity: number;
    /** An LRU cache: the most recently used statement last. */
    readonly cache: Map<string, object>;
  }
  const SQLTagStore = illegalConstructor('SQLTagStore');
  const TagProto = SQLTagStore.prototype;
  const tagStores = new WeakMap<object, TagStore>();
  const tagStore = (db: DbState, dbObject: object, capacity: number): object => {
    const object = Object.create(TagProto);
    Object.defineProperties(object, TAG_ACCESSORS);
    tagStores.set(object, { db, dbObject, capacity, cache: new Map() });
    return object;
  };
  const unwrapTagStore = (self: unknown): TagStore => {
    const t = tagStores.get(self as object);
    if (!t) throw argType('This method can only be called on SQLTagStore instances.');
    return t;
  };
  const TAG_ACCESSORS = accessors({
    capacity(this: object) {
      return unwrapTagStore(this).capacity;
    },
    db(this: object) {
      return unwrapTagStore(this).dbObject;
    },
    size(this: object) {
      return unwrapTagStore(this).cache.size;
    },
  });
  /** SQLTagStore::PrepareStatement(): the cached statement for the template's SQL, or a new one. */
  const tagStatement = (store: TagStore, args: unknown[]): { object: object; st: StmtState } => {
    const strings = args[0];
    if (args.length < 1 || !Array.isArray(strings)) {
      throw argType('First argument must be an array of strings (template literal).');
    }
    const params = args.length - 1;
    let sql = '';
    for (let i = 0; i < strings.length; i++) {
      const part = strings[i];
      if (typeof part !== 'string') throw argType('Template literal parts must be strings.');
      sql += part;
      if (i < params) sql += '?';
    }
    const cache = store.cache;
    let object = cache.get(sql);
    if (object) {
      cache.delete(sql);
      if (stmts.get(object)!.stmt) cache.set(sql, object);
      else object = undefined;
    }
    if (!object) {
      const db = store.db;
      setI32(out, 0);
      const bytes = utf8Encode(sql);
      const r = withBytes(bytes, (p, n) => sq.sqlite3_prepare_v3(db.conn, p, n, PREPARE_PERSISTENT, out, 0));
      const s = i32(out);
      if (r !== OK) {
        if (s) sq.sqlite3_finalize(s);
        throw sqliteError(db);
      }
      if (!s) throw argValue('The SQL query contains no statements.');
      object = statement(db, s).object;
      cache.set(sql, object);
      if (cache.size > store.capacity) cache.delete(cache.keys().next().value!);
    }
    return { object, st: stmts.get(object)! };
  };
  /** SQLTagStore::ResetAndBindStatement(): parameters are the template's values, in order. */
  const tagBind = (st: StmtState, args: unknown[]): void => {
    check(st.db, resetStatement(st));
    check(st.db, sq.sqlite3_clear_bindings(st.stmt));
    const n = args.length - 1;
    const count = sq.sqlite3_bind_parameter_count(st.stmt);
    if (count !== n) throw argValue('SQLite parameters must be bound using template literal placeholders.');
    for (let i = 0; i < count; i++) bindValue(st, args[i + 1], i + 1);
  };
  const tagMethod = (name: string, run: (st: StmtState, object: object) => unknown): void =>
    method(TagProto, name, function (this: object, ...args: unknown[]) {
      return entry(() => {
        const store = unwrapTagStore(this);
        if (!store.db.conn) throw badState(NOT_OPEN);
        notInAuthorizer(store.db);
        const { object, st } = tagStatement(store, args);
        notStepping(st);
        tagBind(st, args);
        return run(st, object);
      });
    });
  tagMethod('get', (st) => get(st));
  tagMethod('all', (st) =>
    resetting(st, (done) => {
      const rows = all(st);
      done();
      return rows;
    }),
  );
  tagMethod('iterate', (st, object) => iterator(object, st));
  tagMethod('run', (st) => run(st));
  method(TagProto, 'clear', function (this: object) {
    unwrapTagStore(this).cache.clear();
  });

  // --- backup() ---------------------------------------------------------------------------------

  /** backup(): BackupJob, its steps in the poll phase where the thread pool's work completes. */
  const backup = function backup(sourceDb: unknown, path: unknown, options?: unknown): unknown {
    return entry(() => {
      if (arguments.length < 1 || !isObject(sourceDb)) throw argType('The "sourceDb" argument must be an object.');
      const db = dbs.get(sourceDb);
      if (!db) return undefined;
      if (!db.conn) throw badState(NOT_OPEN);
      const destPath = databasePath(path, 'path');
      let rate = 100;
      let sourceName = 'main';
      let destName = 'main';
      let progress: ((info: AnyObject) => unknown) | null = null;
      if (arguments.length > 2) {
        if (!isObject(options)) throw argType('The "options" argument must be an object.');
        const r = options.rate;
        if (r !== undefined) {
          if (!isInt32(r)) throw argType('The "options.rate" argument must be an integer.');
          if (r <= 0) throw outOfRange('The "options.rate" argument must be a positive integer.');
          rate = r;
        }
        const source = options.source;
        if (source !== undefined) sourceName = stringArg(source, 'options.source');
        const target = options.target;
        if (target !== undefined) destName = stringArg(target, 'options.target');
        const p = options.progress;
        if (p !== undefined) {
          if (typeof p !== 'function') throw argType('The "options.progress" argument must be a function.');
          progress = p as (info: AnyObject) => unknown;
        }
      }
      if (!db.conn) throw badState(NOT_OPEN);
      return new Promise((resolve, reject) => {
        let dest = 0;
        let job = 0;
        let status = OK;
        const cleanup = (): void => {
          if (job) {
            sq.sqlite3_backup_finish(job);
            job = 0;
          }
          if (dest) {
            status = sq.sqlite3_errcode(dest);
            sq.sqlite3_close_v2(dest);
            dest = 0;
          }
        };
        const entryJob: BackupJob = { cleanup };
        const finish = (): void => {
          cleanup();
          db.backups.delete(entryJob);
        };
        const fail = (e: unknown): void => {
          finish();
          reject(e);
        };
        const step = (): void => {
          if (!job) return;
          status = sq.sqlite3_backup_step(job, rate);
          if (!(status === OK || status === DONE || status === BUSY || status === LOCKED)) return fail(codeError(status));
          const total = sq.sqlite3_backup_pagecount(job);
          const remaining = sq.sqlite3_backup_remaining(job);
          if (remaining !== 0) {
            if (progress) {
              try {
                progress.call(null, { totalPages: total, remainingPages: remaining });
              } catch (e) {
                return fail(e);
              }
            }
            rt.loop.afterPool(step);
            return;
          }
          if (status !== DONE) return fail(connectionError(dest));
          finish();
          resolve(total);
        };
        db.backups.add(entryJob);
        status = withStrings([destPath], (p) => sq.sqlite3_open_v2(p, out, OPEN_READWRITE | OPEN_CREATE | OPEN_URI, 0));
        dest = i32(out);
        if (status !== OK) return fail(connectionError(dest));
        job = withStrings([destName, sourceName], (d, s) => sq.sqlite3_backup_init(dest, d, db.conn, s));
        if (!job) return fail(connectionError(dest));
        rt.loop.afterPool(step);
      });
    });
  };
  Object.defineProperty(backup, 'length', { value: 2 });
  Object.defineProperty(backup, 'name', { value: 'backup' });

  Object.defineProperty(Database, 'name', { value: 'Database' });
  Object.defineProperty(Database, 'length', { value: 0 });
  return { Database, Statement, Session, constants: { ...CONSTANTS }, backup };
}
