// Durations, time limits and polls are on the monotonic clock (performance.now()): the host's wall clock is set,
// stepped by time synchronisation or carried on through a machine's sleep (docs/testing.md, 宿主时钟被拨), and a
// limit counted on it ends early or never. A read of the wall clock that is meant (a time compared with the box's
// clock or the host's, a file's time, a time to show or to name something by, one that outlives the thread or the
// worker that took it) says so at the end of its line: `// wall clock: <why>`. This reads every file of the code
// CLOCK_CHECKED names for the reads that do not; npm run regress runs it whenever such a file changes.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { CLOCK_CHECKED, CLOCK_TEST } from '../../scripts/regress-plan.ts';
import { treeFiles } from '../../scripts/tree.ts';

const root = path.join(import.meta.dirname, '../..');
const MARK = /\/\/ wall clock: \S/;
/** Date.now taken (called, or kept to call later; set or compared, it is not read), new Date without arguments, Date() as a function. */
const READ = /\bDate\.now\b(?!\s*!?=)|\bnew\s+Date\b(?!\s*\(\s*[^\s)])|(?<![\w$.]|\bnew\s+)Date\s*\(\s*\)/;
/** A line that is only a comment, and the comment at the end of one. */
const COMMENT_LINE = /^\s*(\/\/|\/\*|\*)/;
const TRAILING = /(^|\s)\/\/.*$/;

/** The lines of `text` (counted from 1) that read the wall clock and do not say why. */
export function unmarked(text: string): number[] {
  const lines: number[] = [];
  text.split('\n').forEach((line, i) => {
    if (!MARK.test(line) && !COMMENT_LINE.test(line) && READ.test(line.replace(TRAILING, ''))) lines.push(i + 1);
  });
  return lines;
}

describe('the wall clock', () => {
  it('a read without a mark is found, with one is let be; comments and setting Date.now are not reads', () => {
    const found = (code: string) => unmarked(code).length === 1;
    for (const code of ['const end = Date.now() + 1000;', 'const now = Date.now;', 'clock(Date.now)', 'x = +new Date;', 'new Date().getTime()', 'new Date ( )', 'String(Date())']) {
      assert.ok(found(code), code);
      assert.ok(!found(`${code} // wall clock: a file's time`), `${code}, marked`);
    }
    for (const code of [
      'const t = performance.now();',
      'new Date(ms).toISOString()',
      'Date.parse(s)',
      'Date.now = () => real() + 3600_000;',
      'if (Date.now === real) x();',
      'updatedAt()',
      '// before Date.now() moved',
      ' * Date.now() is not read for the time',
      'f(); // as Date.now() would',
      "'http://h/' + Date.UTC(2026, 0)",
    ]) {
      assert.ok(!found(code), code);
    }
    assert.ok(found('if (Date.now === real) x = Date.now();'));
    assert.ok(!found('// wall clock: a mark alone says nothing'.replace('// wall clock: ', '')));
  });

  it('src/, tests/ and scripts/ read it only where the line says why', () => {
    const reads = treeFiles(root)
      .filter((f) => CLOCK_CHECKED.test(f) && f !== CLOCK_TEST)
      .flatMap((f) => unmarked(fs.readFileSync(path.join(root, f), 'utf8')).map((n) => `${f}:${n}`));
    assert.deepEqual(reads, [], 'time limits and durations: performance.now(); a time that must be the wall clock: end the line with // wall clock: <why>');
  });
});
