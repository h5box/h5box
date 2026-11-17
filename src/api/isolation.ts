// Shared memory, without which h5box cannot run: whether this document has
// it, and the error boot() rejects with when it does not, be it this page or
// the frame of a box on another origin (BootOptions.frame, src/frame/frame.ts;
// docs/architecture.md, 隔离的源).

import { E } from '../shared/errno.ts';
import { H5BoxError } from './link.ts';

/** How the message of that error starts. Its code is "EOPNOTSUPP" (H5BoxError.code). */
export const NO_SHARED_MEMORY = 'EOPNOTSUPP: no shared memory for h5box';

/**
 * Why this document cannot share memory with its workers, or null if it
 * can: it must be cross-origin isolated, have SharedArrayBuffer and make a
 * shared WebAssembly.Memory. (Chromium makes such a memory even where it is
 * not isolated, so there the first check decides.)
 */
export function sharedMemoryMissing(): string | null {
  if (!(globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated) return 'it is not cross-origin isolated';
  if (typeof SharedArrayBuffer !== 'function') return 'it has no SharedArrayBuffer';
  try {
    new WebAssembly.Memory({ initial: 0, maximum: 1, shared: true });
  } catch (err) {
    return `it cannot make a shared WebAssembly.Memory (${String((err as Error)?.message ?? err)})`;
  }
  return null;
}

const COOP_COEP = '"Cross-Origin-Opener-Policy: same-origin" and "Cross-Origin-Embedder-Policy: require-corp"';
const DIP = '"Document-Isolation-Policy: isolate-and-require-corp"';

/**
 * The error of a box without shared memory (`why`, from sharedMemoryMissing())
 * in this page, or in its frame (`frame`: the frame page's URL).
 */
export function noSharedMemory(why: string, frame?: string): H5BoxError {
  const ways = frame
    ? `Either serve the frame page with ${DIP} (Chromium 137 and later; the embedding page need not be isolated), ` +
      `or make the embedding page cross-origin isolated with ${COOP_COEP} (every browser)`
    : `Serve this page with ${COOP_COEP} (every browser), or boot the box in a frame on another origin ` +
      `(boot({ frame })) whose page is served with ${DIP} (Chromium 137 and later)`;
  return new H5BoxError(`${NO_SHARED_MEMORY} in ${frame ? `the frame ${frame}` : 'this page'}: ${why}. ${ways}.`, E.OPNOTSUPP);
}
