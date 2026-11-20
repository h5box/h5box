// Types of tools/prepare-wasm.mjs, for TypeScript callers (tests).

export const ASYNCIFY_IMPORTS: string[];

export function prepareWasm(
  bytes: Uint8Array,
  opts?: { force?: boolean; optimize?: boolean; signalPoll?: boolean; sideAsyncify?: boolean },
): { bytes: Uint8Array; changed: boolean; reason: string };

/** Whether `bytes` is a shared library (its first section is dylink.0). */
export function isSideModule(bytes: Uint8Array): boolean;
