/** Where the fixtures are installed: node_modules/.cache/h5box-fixtures. */
export const FIXTURES_DIR: string;
/** The installed fixture's directory (tests/fixtures/<name>, installed for wasm32), or null when it is missing or stale. */
export function fixtureDir(name: string): string | null;
/** Installs fixture `name` unless it is there already (needs the npm registry); returns its directory. */
export function fetchFixture(name: string): string;
/** npm's cache holding what the vite-react-ts fixture's lockfile names: node_modules/.cache/h5box-localdir-npm. */
export const NPM_CACHE_DIR: string;
/** NPM_CACHE_DIR when it holds the fixture's lockfile as it is now, else null. */
export function npmCacheDir(): string | null;
/** Fills NPM_CACHE_DIR (afresh when the lockfile changed) unless it is there already (needs the npm registry); returns it. */
export function fetchNpmCache(): string;
/** The packages fixture `name` installed, as npm tarballs (host paths) for REGISTRY; null when the fixture is missing. */
export function packedFixture(name: string): { name: string; version: string; tgz: string; json: string }[] | null;
/** An npm registry to run in a box: node registry.cjs <dir of tarballs> <port>; touches <dir>/ready when it listens. */
export const REGISTRY: string;
