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
 * The entry that lists the builtins kept in the file's tail (after the kernel's SCRIPT_TAIL_MARKER, which no
 * process is sent): lines of "<id> <bytes from that builtin's entry to the end of the file>".
 */
export const TAIL_ENTRY = 'h5box:tail';
/** Builtins in the file's tail, by id: where their entry starts, in bytes from the end of the file. */
export const libTail: Record<string, number> = Object.create(null);
let readTail: ((fromEnd: number) => string) | null = null;

/** How to read the file from `fromEnd` bytes before its end to the end (bootstrap.ts: /proc/self/exe). */
export function setTailReader(read: (fromEnd: number) => string): void {
  readTail = read;
}

/** Every builtin's id, those in the tail too. */
export function libIds(): string[] {
  return [...Object.keys(libSources), ...Object.keys(libTail)];
}

/** A builtin's source: the data's slice, or for one in the tail what is read from the file the first time. */
export function libSource(id: string): string | undefined {
  const source = libSources[id];
  if (source !== undefined || !(id in libTail) || !readTail) return source;
  const text = readTail(libTail[id]);
  const nl = text.indexOf('\n');
  const [found, length] = text.slice(0, nl).split(' ');
  // Another file is there now (the runtime was replaced since this process started).
  if (found !== id) throw new Error(`the runtime's file no longer has ${id}`);
  return (libSources[id] = text.slice(nl + 1, nl + 1 + Number(length)));
}

export function loadLib(data: string): void {
  for (let at = 0; at < data.length; ) {
    const nl = data.indexOf('\n', at);
    const [id, length, tailCalls] = data.slice(at, nl).split(' ');
    const start = nl + 1;
    const end = start + Number(length);
    if (id === NATIVE_ENTRY) libNative = data.slice(start, end);
    else if (id === TAIL_ENTRY) {
      for (const line of data.slice(start, end).split('\n')) {
        const space = line.indexOf(' ');
        if (space > 0) libTail[line.slice(0, space)] = Number(line.slice(space + 1));
      }
    }
    else if (id.startsWith(MODULE_ENTRY)) libModules[id.slice(MODULE_ENTRY.length)] = data.slice(start, end);
    else libSources[id] = data.slice(start, end);
    if (tailCalls) libTailCalls[id] = tailCalls;
    at = end;
  }
}
