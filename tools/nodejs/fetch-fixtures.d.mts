/** Where the fixtures are installed: node_modules/.cache/h5box-fixtures. */
export const FIXTURES_DIR: string;
/** The installed fixture's directory (tests/fixtures/<name>, installed for wasm32), or null when it is missing or stale. */
export function fixtureDir(name: string): string | null;
/** Installs fixture `name` unless it is there already (needs the npm registry); returns its directory. */
export function fetchFixture(name: string): string;
/** The packages fixture `name` installed, as npm tarballs (host paths) for REGISTRY; null when the fixture is missing. */
export function packedFixture(name: string): { name: string; version: string; tgz: string; json: string }[] | null;
/** An npm registry to run in a box: node registry.cjs <dir of tarballs> <port>; touches <dir>/ready when it listens. */
export const REGISTRY: string;
