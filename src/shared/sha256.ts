// SHA-256 with the platform's crypto.subtle: every browser context a box can
// run in has it (shared memory needs cross-origin isolation, which only a
// secure context gets, and crypto.subtle is there in exactly those), and Node.

export async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  // crypto.subtle takes no view of shared memory (an image's bytes may be one): a copy then.
  const data = bytes.buffer instanceof ArrayBuffer ? bytes : bytes.slice();
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data as Uint8Array<ArrayBuffer>));
}

export function hex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

/** The SHA-256 of `bytes`, in lowercase hex. */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return hex(await sha256(bytes));
}

/** A SHA-256 as an embedder gives one (64 hex digits, either case), in lowercase; null if `value` is not one. */
export function sha256Option(value: unknown): string | null {
  return typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value) ? value.toLowerCase() : null;
}
