// What the embedder gives the box as a Blob goes to the kernel as a Blob that the
// handing page makes of it, never as the embedder's object: by reference, so no
// bytes are copied; the same contents and type, and a File's name and time.
// The kernel reads Blobs in slices (Blob.slice()); Chromium ended a frame's
// renderer ("Bad blob references in BlobRegistry::Register") as the kernel there
// read back an IndexedDB Blob the embedder had handed it. A Blob this page made is
// one the browser keeps registered while the kernel holds it (docs/architecture.md,
// 浏览器差异 18: what was seen, what is inferred). Every entry does it, with a frame
// or without: it costs one more reference.

/** `blob` as a Blob (a File as a File) of this page's own. */
export function handedOver<T extends Blob>(blob: T): T {
  if (typeof File === 'function' && blob instanceof File) {
    return new File([blob], blob.name, { type: blob.type, lastModified: blob.lastModified }) as Blob as T;
  }
  return new Blob([blob], { type: blob.type }) as T;
}

/** `v` handed over if it is a Blob; anything else as it is (the kernel checks what it gets). */
export function handedIfBlob<T>(v: T): T {
  return v instanceof Blob ? handedOver(v) : v;
}
