// Types of tools/gen-webgpu.mjs, for TypeScript callers (tests).

/** src/gpu/webgpu-api.ts. */
export const API: string;
/** tools/toolchain/webgpu/wgpu-gen.h. */
export const OUT: string;
/** What wgpu-gen.h holds, as webgpu-api.ts and webgpu-ops.ts say. */
export function generateC(): Promise<string>;
/** tools/toolchain/rust/h5box-wgpu/src/ffi.rs. */
export const RUST_OUT: string;
/** What ffi.rs holds: webgpu.h's declarations for Rust, from the same webgpu-api.ts. */
export function generateRust(): Promise<string>;
/** Asserts that WGSL_language_feature_name entries fit in the 32-bit handshake bitmask (0..31). */
export function assertWgslFeatureMask(entries: readonly unknown[]): void;
