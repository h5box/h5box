// Host WebAssembly feature probes that affect AArch64 code generation (docs/arm64-jit.md).
// Shared by the worker's engine (engine.ts) and the persistent cache key/header check (persist-format.ts).
// Probed lazily on first use so importing this module does no work when AArch64 is unused.

/** Bit positions matching core.ts TRANSLATE_TAIL_CALLS and TRANSLATE_FMA. */
export const FEATURE_TAIL_CALLS = 1;
export const FEATURE_FMA = 16;

let tailCalls: boolean | undefined;
let fma: boolean | undefined;

/** Whether the engine has tail calls (`return_call`), by which a region goes on to the next: (func return_call 0). */
export function hasTailCalls(): boolean {
  return (tailCalls ??= WebAssembly.validate(
    new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x04, 0x01, 0x60, 0x00, 0x00, 0x03, 0x02, 0x01, 0x00, 0x0a, 0x06, 0x01, 0x04, 0x00, 0x12, 0x00, 0x0b]),
  ));
}

/**
 * Whether the relaxed multiply-add of relaxed SIMD rounds once here, as a fused multiply-add does, for doubles and
 * for singles: (1 + 2^-27)(1 - 2^-27) - 1 is -2^-54 then, and 0 with the product rounded first (1 + 2^-13 and
 * 1 - 2^-13 for singles). The specification lets an engine do either; those that have FMA instructions use them.
 */
export function hasFusedMadd(): boolean {
  if (fma !== undefined) return fma;
  const splats = (from: number, op: number): number[] => [0, 1, 2].flatMap((i) => [0x20, from + i, 0xfd, op]);
  // (f64, f64, f64, f32, f32, f32) -> i32: both are not zero.
  const body = [
    0x00, ...splats(0, 0x14), 0xfd, 0x87, 0x02, 0xfd, 0x21, 0x00, 0x44, 0, 0, 0, 0, 0, 0, 0, 0, 0x62,
    ...splats(3, 0x13), 0xfd, 0x85, 0x02, 0xfd, 0x1f, 0x00, 0x43, 0, 0, 0, 0, 0x5c, 0x71, 0x0b,
  ];
  const bytes = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x0b, 0x01, 0x60, 0x06, 0x7c, 0x7c, 0x7c, 0x7d, 0x7d, 0x7d, 0x01, 0x7f,
    0x03, 0x02, 0x01, 0x00, 0x07, 0x05, 0x01, 0x01, 0x66, 0x00, 0x00, 0x0a, body.length + 2, 0x01, body.length, ...body,
  ]);
  try {
    const f = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports.f as (...v: number[]) => number;
    fma = f(1 + 2 ** -27, 1 - 2 ** -27, -1, 1 + 2 ** -13, 1 - 2 ** -13, -1) === 1;
  } catch {
    fma = false;
  }
  return fma;
}

/** Host feature bitmask affecting translated Wasm output (tail calls | fused multiply-add). */
export function arm64FeatureFlags(): number {
  return (hasTailCalls() ? FEATURE_TAIL_CALLS : 0) | (hasFusedMadd() ? FEATURE_FMA : 0);
}
