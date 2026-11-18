// A tar (ustar) archive that comes out the same every time: entries in the order given, owned by 0:0
// without user or group names, all with one time. For the dist package (scripts/pack-dist.mjs) and the
// project the snapshot measurements unpack in a box (tests/e2e/snapshot-fixture.mjs).

const encoder = new TextEncoder();

/** The 512-byte header of an entry: `type` '0' (file) or '5' (directory), `mtime` in seconds. */
export function ustarHeader(name, size, type, mode, mtime) {
  const h = new Uint8Array(512);
  const put = (text, at, len) => h.set(encoder.encode(text).subarray(0, len), at);
  let prefix = '';
  if (name.length > 100) {
    const cut = name.lastIndexOf('/', 155);
    prefix = name.slice(0, cut);
    name = name.slice(cut + 1);
  }
  put(name, 0, 100);
  put(mode.toString(8).padStart(7, '0'), 100, 8);
  put('0000000', 108, 8);
  put('0000000', 116, 8);
  put(size.toString(8).padStart(11, '0'), 124, 12);
  put(mtime.toString(8).padStart(11, '0'), 136, 12);
  h.fill(0x20, 148, 156);
  h[156] = type.charCodeAt(0);
  put('ustar', 257, 6);
  put('00', 263, 2);
  put(prefix, 345, 155);
  let sum = 0;
  for (const b of h) sum += b;
  put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return h;
}

/** The blocks of a file entry: its header, its data, the padding to a whole block. */
export function ustarFile(name, data, mode, mtime) {
  const pad = (512 - (data.length % 512)) % 512;
  return [ustarHeader(name, data.length, '0', mode, mtime), data, ...(pad ? [new Uint8Array(pad)] : [])];
}

/**
 * An archive of `entries`, in their order: { path, data } a file (mode 0644 unless given), { path } without
 * data a directory (0755). Ends with the two zero blocks.
 */
export function tar(entries, { mtime = 0 } = {}) {
  const parts = entries.flatMap((e) =>
    e.data === undefined ? [ustarHeader(`${e.path.replace(/\/$/, '')}/`, 0, '5', e.mode ?? 0o755, mtime)] : ustarFile(e.path, e.data, e.mode ?? 0o644, mtime),
  );
  parts.push(new Uint8Array(1024));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
