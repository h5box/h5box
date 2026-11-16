// The Node.js runtime for h5box (experimental): the program of the
// JavaScript executable tools/nodejs/build.mjs builds (/usr/bin/node). It
// runs Node's own lib/ on this worker's JavaScript engine, over bindings that
// make kernel calls (see bootstrap.ts).

import type { ScriptContext } from '../runtime/script.ts';
import { start } from './bootstrap.ts';
import { takeHost } from './host.ts';

declare const $h5box: ScriptContext;

start($h5box, takeHost());
