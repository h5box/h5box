// The builtins of Node's lib/, by id. They follow the runtime's program in
// its file as data that is never parsed as JavaScript (ScriptContext.data,
// written by tools/nodejs/build.mjs): entries of "<id> <length>[ <tail
// calls>]\n" and then <length> characters of source. Each source is a slice
// of that one string, compiled when it is first required. A public builtin
// lists where its tail calls are, for engines that drop their frames
// (stack.ts).

export const libSources: Record<string, string> = Object.create(null);
export const libTailCalls: Record<string, string> = Object.create(null);

/** The id of the entry that is not a builtin, the last: the native library, base64 (bindings/native.ts). */
export const NATIVE_ENTRY = 'h5box:native';
/** The native library (base64) when the runtime was built with it; null otherwise. */
export let libNative: string | null = null;

export function loadLib(data: string): void {
  for (let at = 0; at < data.length; ) {
    const nl = data.indexOf('\n', at);
    const [id, length, tailCalls] = data.slice(at, nl).split(' ');
    const start = nl + 1;
    const end = start + Number(length);
    if (id === NATIVE_ENTRY) libNative = data.slice(start, end);
    else libSources[id] = data.slice(start, end);
    if (tailCalls) libTailCalls[id] = tailCalls;
    at = end;
  }
}
