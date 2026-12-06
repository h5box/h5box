// process.worker.js as scripts/build.mjs bundles it, for what of WASI is in it: the preview1 calls of
// src/shared/wasi.ts without what only node:wasi does (H5BOX_UVWASI; node:wasi is the Node.js runtime's,
// tools/nodejs/build.mjs), and WASI's constants as the numbers themselves (src/shared/wasi-types/).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { build, type BuildOptions } from 'esbuild';

describe('WASI in process.worker.js (scripts/build.mjs)', () => {
  it("has none of what only node:wasi does, and no table of WASI's constants", async () => {
    const { builds } = (await import(new URL('../../scripts/build.mjs', import.meta.url).href)) as { builds: BuildOptions[] };
    const opts = builds.find((b) => typeof b.entryPoints === 'object' && 'process.worker' in b.entryPoints)!;
    const entry = (opts.entryPoints as Record<string, string>)['process.worker'];
    const r = await build({ ...opts, entryPoints: { 'process.worker': entry }, write: false, sourcemap: false, logLevel: 'silent' });
    const text = r.outputFiles[0].text;
    assert.ok(text.includes('fd_fdstat_set_flags'), 'the preview1 calls are there');
    // H5BOX_UVWASI is defined, and what it decides is gone: WasiTable.dir and .target are node:wasi's alone.
    for (const what of ['H5BOX_UVWASI', 'fds.dir(', 'fds.target(']) assert.ok(!text.includes(what), what);
    // The names of an errno, a right, a file type, an fstflag and a clock: a table of them would have them.
    for (const name of ['NOTCAPABLE', 'PATH_REMOVE_DIRECTORY', 'SYMBOLIC_LINK', 'MTIM_NOW', 'PROCESS_CPUTIME_ID']) assert.ok(!text.includes(name), name);
  });
});
