/** Where the fixtures are installed: node_modules/.cache/h5box-fixtures. */
export const FIXTURES_DIR: string;
/** The installed fixture's directory (tests/fixtures/<name>, installed for wasm32), or null when it is missing or stale. */
export function fixtureDir(name: string): string | null;
/** Installs fixture `name` unless it is there already (needs the npm registry); returns its directory. */
export function fetchFixture(name: string): string;
