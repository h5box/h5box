// The format of a JavaScript executable (kernel/loader.ts). Its first line: tools/nodejs/build.mjs writes it, tools/mkrootfs.mjs
// checks it, the kernel runs only a file that has it. Its version is the channel's (CHANNEL_PROTOCOL): such a program
// carries its own copy of the codec, so one built for another version would read and write the wrong bytes.

import { CHANNEL_PROTOCOL } from './channel.ts';

/** What the first line of a JavaScript executable of any version starts with. */
export const SCRIPT_PREFIX = '//h5box:jsexe ';
/** The first line of a JavaScript executable this kernel runs. */
export const SCRIPT_MAGIC = `${SCRIPT_PREFIX}${CHANNEL_PROTOCOL}\n`;
/** Ends a JavaScript executable's program: the rest of the file is data (runtime/script.ts). */
export const DATA_MARKER = '\n//h5box:data\n';
