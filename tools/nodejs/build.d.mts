/** The pinned Node.js release the runtime is built from. */
export const NODE_VERSION: string;
export const DEFAULT_OUT: string;
/** The release's source tree with `part` ('lib', 'tests', 'npm') unpacked; downloads the tarball if needed. */
export function sourceTree(tarball?: string, part?: 'lib' | 'tests' | 'npm'): Promise<string>;
export function buildNode(opts?: { out?: string; tarball?: string; minify?: boolean }): Promise<{ out: string; bytes: number; builtins: number }>;
/** Packs the release's npm (deps/npm) as npm.tar.gz next to the runtime, for tools/mkrootfs.mjs. */
export function packNpm(opts?: { out?: string; tarball?: string }): Promise<{ out: string; bytes: number }>;
