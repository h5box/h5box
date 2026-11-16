// Types of tools/prepare-wasm.mjs, for TypeScript callers (tests).

export const ASYNCIFY_IMPORTS: string[];

export function prepareWasm(
  bytes: Uint8Array,
  opts?: { force?: boolean; optimize?: boolean; signalPoll?: boolean },
): { bytes: Uint8Array; changed: boolean; reason: string };
