// Types of tools/gen-webgpu.mjs, for TypeScript callers (tests).

/** src/gpu/webgpu-api.ts. */
export const API: string;
/** tools/toolchain/webgpu/wgpu-gen.h. */
export const OUT: string;
/** What wgpu-gen.h holds, as webgpu-api.ts and webgpu-ops.ts say. */
export function generateC(): Promise<string>;
