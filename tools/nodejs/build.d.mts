/** The pinned Node.js release the runtime is built from. */
export const NODE_VERSION: string;
export const DEFAULT_OUT: string;
/** The runtime's native library (demo/apps/node-native.wasmlib), embedded when it is there. */
export const NATIVE_LIB: string;
/** The line of the runtime's header that says it embeds the native library. */
export const NATIVE_NOTE: string;
/** The data's entry of the native library (src/nodejs/lib.ts): its bytes, base64. */
export function nativeEntry(bytes: Uint8Array): string;
/** The release's source tree with `part` ('lib', 'tests', 'npm', 'wasi') unpacked; downloads the tarball if needed. */
export function sourceTree(tarball?: string, part?: 'lib' | 'tests' | 'npm' | 'wasi'): Promise<string>;
/** Where a builtin's tail calls are (src/nodejs/stack.ts's withoutTailCalls takes them out), by Node's acorn and acorn-walk. */
export function tailCallEdits(source: string, acorn: { parse: Function }, walk: { ancestor: Function }): string;
export function buildNode(opts?: { out?: string; tarball?: string; minify?: boolean }): Promise<{ out: string; bytes: number; builtins: number }>;
/** Packs the release's npm (deps/npm) as npm.tar.gz next to the runtime, for tools/mkrootfs.mjs. */
export function packNpm(opts?: { out?: string; tarball?: string }): Promise<{ out: string; bytes: number }>;
