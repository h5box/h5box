// What the kernel's host commands (kernel/hostcmd.ts) and the embedder's side
// of them (api/hostcmd.ts) agree on, without either loading the other.

/** Command names: a file name that cannot be mistaken for an option or a path. */
export const HOST_COMMAND_NAME = /^[A-Za-z0-9_][A-Za-z0-9._+-]{0,127}$/;

/** The most data one record of /dev/hostcmd carries: the embedder writes and reads in pieces of this. */
export const HOST_COMMAND_PIECE = 64 * 1024;

/** Calls in progress in a box at most, unless the embedder says otherwise (BootOptions.maxCommandCalls). */
export const DEFAULT_MAX_COMMAND_CALLS = 32;
