// The padding around foot's cells in a box, in pixels: pad= of tools/toolchain/foot/foot.ini, which the tests that
// measure foot's window in cells (its width is 80 cells and twice this) and place a cursor or a click by cell read here.

import fs from 'node:fs';

const ini = fs.readFileSync(new URL('../tools/toolchain/foot/foot.ini', import.meta.url), 'utf8');
const m = /^pad=(\d+)x(\d+)\s*$/m.exec(ini);
if (!m || m[1] !== m[2]) throw new Error('tools/toolchain/foot/foot.ini: no pad=NxN');

export const FOOT_PAD = Number(m[1]);
