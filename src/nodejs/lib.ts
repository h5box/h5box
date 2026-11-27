// The builtins of Node's lib/, by id. They follow the runtime's program in
// its file as data that is never parsed as JavaScript (ScriptContext.data,
// written by tools/nodejs/build.mjs): entries of "<id> <length>[ <tail
// calls>]\n" and then <length> characters of source. Each source is a slice
// of that one string, compiled when it is first required. A public builtin
// lists where its tail calls are, for engines that drop their frames
// (stack.ts).

export const libSources: Record<string, string> = Object.create(null);
export const libTailCalls: Record<string, string> = Object.create(null);

/** The ids of the entries of the runtime's own modules (lazy.ts) start with this. */
export const MODULE_ENTRY = 'h5box:module/';
/** The runtime's own modules that start-up does not use (lazy.ts), by name. */
export const libModules: Record<string, string> = Object.create(null);

/** The id of the entry that is not a builtin, the last: the native library, base64 (bindings/native.ts). */
export const NATIVE_ENTRY = 'h5box:native';
/** The native library (base64) when the runtime was built with it; null otherwise. */
export let libNative: string | null = null;

/** Whether this runtime was built with the native library. */
export function haveNative(): boolean {
  return libNative !== null;
}

/** The SQLite release in the native library (build-node-native.sh): process.versions.sqlite. */
export const SQLITE_VERSION = '3.54.1';

/**
 * Builtins kept out of the runtime's file, each in a file of its own in the runtime's data directory
 * ($PREFIX/lib/h5box, off require()'s paths; tools/nodejs/build.mjs writes them next to node.jsexe, tools/mkrootfs.mjs
 * installs them): read the first time they are wanted, so that a process that never wants one, and a box that never
 * runs one, does not read or download it. amaro (3.7 MB, TypeScript's type stripping) is wanted for .ts files only.
 */
export const AMARO_FILE = 'node-amaro.js';
export const LIB_FILES: Record<string, string> = { 'internal/deps/amaro/dist/index': AMARO_FILE };
let libFiles: { dir: string; read: (path: string) => string | null } | null = null;

/** Where LIB_FILES are and how to read one (null: it is not there); bootstrap.ts. */
export function setLibFiles(dir: string, read: (path: string) => string | null): void {
  libFiles = { dir, read };
}

/** Every builtin's id, those in files of their own too. */
export function libIds(): string[] {
  return [...Object.keys(libSources), ...Object.keys(LIB_FILES)];
}

/**
 * A builtin's source: the data's slice, or for one in a file of its own what that file has. Without the file, amaro's
 * source throws what Node built without TypeScript support throws (ERR_NO_TYPESCRIPT), the file it misses as the cause.
 */
export function libSource(id: string): string | undefined {
  const source = libSources[id];
  if (source !== undefined || !(id in LIB_FILES) || !libFiles) return source;
  const path = `${libFiles.dir}/${LIB_FILES[id]}`;
  const text = libFiles.read(path);
  if (text !== null) return (libSources[id] = text);
  const cause = JSON.stringify(`cannot read ${path}`);
  return `module.exports=(function(exports,require){const e=new(require('internal/errors').codes.ERR_NO_TYPESCRIPT)();Object.defineProperty(e,'cause',{value:new Error(${cause}),writable:true,configurable:true});throw e});`;
}

export function loadLib(data: string): void {
  for (let at = 0; at < data.length; ) {
    const nl = data.indexOf('\n', at);
    const [id, length, tailCalls] = data.slice(at, nl).split(' ');
    const start = nl + 1;
    const end = start + Number(length);
    if (id === NATIVE_ENTRY) libNative = data.slice(start, end);
    else if (id.startsWith(MODULE_ENTRY)) libModules[id.slice(MODULE_ENTRY.length)] = data.slice(start, end);
    else libSources[id] = data.slice(start, end);
    if (tailCalls) libTailCalls[id] = tailCalls;
    at = end;
  }
}
