// The shared test image cache (image-cache.ts): what its key reads.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { keyInputs } from './image-cache.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** The repository files `entry` imports statically, it included, read from the text: a second way to the graph. */
function staticImports(entry: string, seen = new Set<string>()): Set<string> {
  if (seen.has(entry)) return seen;
  seen.add(entry);
  const text = fs.readFileSync(path.join(root, entry), 'utf8');
  for (const [, spec] of text.matchAll(/^\s*(?:import|export)\s(?:[^'"`;]*?\sfrom\s)?['"](\.{1,2}\/[^'"]+)['"]/gm)) {
    staticImports(path.posix.normalize(path.posix.join(path.posix.dirname(entry), spec)), seen);
  }
  return seen;
}

describe('the test image cache key', () => {
  it('reads every repository file the image builders import statically, the image format among them, and no dynamic import', async () => {
    const inputs = await keyInputs();
    const graph = new Set([...staticImports('tools/mkimage.mjs'), ...staticImports('tools/mkrootfs.mjs')]);
    assert.ok(graph.has('src/kernel/fs/image.ts'));
    assert.deepEqual(inputs, [...graph].sort());
    assert.ok(!inputs.includes('src/node/index.ts'), 'mkrootfs imports the kernel only dynamically');
  });
});
