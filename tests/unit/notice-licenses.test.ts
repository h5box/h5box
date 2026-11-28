// NOTICE sends readers to licence texts by path. The repository's own are LICENSES/*.txt; a text taken out while
// NOTICE still names it leaves the notice pointing at nothing. Paths inside other trees (a program package's
// LICENSES/<component>/, an upstream's own file) are named there too and are not this repository's to hold.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { it } from 'node:test';

it('NOTICE names no licence text of this repository that is not there', () => {
  const notice = readFileSync(new URL('../../NOTICE', import.meta.url), 'utf8');
  const named = [...new Set(notice.match(/LICENSES\/[\w.-]+\.txt/g) ?? [])];
  assert.ok(named.length > 0, 'NOTICE names licence texts');
  for (const path of named) assert.ok(existsSync(new URL(`../../${path}`, import.meta.url)), `${path} is named in NOTICE`);
});
