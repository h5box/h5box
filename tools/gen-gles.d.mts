// Types of tools/gen-gles.mjs, for TypeScript callers (tests).

/** tools/toolchain/gles/commands.h. */
export const OUT: string;
/** src/gpu/dispatch.ts. */
export const DISPATCH: string;
/** What commands.h holds, as the command list and the ring's layout say. */
export function generate(): string;
/** What dispatch.ts holds: the GPU worker's switch for the commands of words alone. */
export function generateDispatch(): string;
