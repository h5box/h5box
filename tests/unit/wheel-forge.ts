// Wheels made up for the tests of tools/wheels.mjs and mkrootfs --wheels: small zip files with the
// layout of a wheel (PEP 427) whose extension modules are side modules of nothing but the sections
// checkWheel reads (a dylink.0 section and function imports).

import { csvText, EXT_SUFFIX, recordHash, wheelName, writeZip } from '../../tools/wheels.mjs';

const enc = (d: string | Uint8Array): Uint8Array => (typeof d === 'string' ? new TextEncoder().encode(d) : d);
/** The tags of a wheel for the box's CPython. */
export const BOX_TAG = 'cp314-cp314-linux_wasm32_wali';

/** A side module with a dylink.0 section and these function imports ("module.name"). */
export function sideModule(names: string[]): Uint8Array {
  const leb = (n: number): number[] => {
    const out: number[] = [];
    do {
      let b = n & 0x7f;
      n >>>= 7;
      if (n) b |= 0x80;
      out.push(b);
    } while (n);
    return out;
  };
  const str = (s: string): number[] => {
    const b = [...new TextEncoder().encode(s)];
    return [...leb(b.length), ...b];
  };
  const section = (id: number, body: number[]): number[] => [id, ...leb(body.length), ...body];
  const types = section(1, [1, 0x60, 0, 0]);
  const imports = section(2, [...leb(names.length), ...importsOf(names).flatMap(([m, n]) => [...str(m), ...str(n), 0, 0])]);
  return new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...section(0, str('dylink.0')), ...types, ...imports]);
}
const importsOf = (names: string[]): [string, string][] => names.map((n) => [n.slice(0, n.indexOf('.')), n.slice(n.indexOf('.') + 1)]);

/** An extension module as prepare-wasm leaves one (the default way: it counts its frames; the signal poll). */
export const PREPARED = sideModule(['h5box.side_depth', 'h5box.signal_poll', 'env.PyLong_FromLong']);
/** One straight from wali-cc -shared. */
export const UNPREPARED = sideModule(['env.PyLong_FromLong']);

export interface Forge {
  name?: string;
  version?: string;
  /** The tags in the file's name (and in WHEEL, unless `wheelTag`). */
  tag?: string;
  wheelTag?: string;
  /** Path -> content; by default a package with an __init__.py and a prepared extension module. */
  files?: Record<string, string | Uint8Array>;
  /** Mode bits of files (default 0644). */
  modes?: Record<string, number>;
  /** More lines of METADATA. */
  metadata?: string;
  entryPoints?: string;
  /** Changes the rows of RECORD before it is written (its own row comes after). */
  tamper?: (rows: string[][]) => void;
}

/** A wheel: its file name and bytes. */
export function forgeWheel(o: Forge = {}): { file: string; bytes: Uint8Array } {
  const name = o.name ?? 'demo';
  const version = o.version ?? '1.0';
  const tag = o.tag ?? BOX_TAG;
  const info = `${name}-${version}.dist-info`;
  const files = Object.entries(o.files ?? { [`${name}/__init__.py`]: 'x = 1\n', [`${name}/_c${EXT_SUFFIX}`]: PREPARED }).map(
    ([p, d]): [string, Uint8Array] => [p, enc(d)],
  );
  files.push([`${info}/METADATA`, enc(`Metadata-Version: 2.1\nName: ${name}\nVersion: ${version}\n${o.metadata ?? ''}`)]);
  const pure = tag.endsWith('-any');
  // One Tag line per tag of a compressed tag set (py2.py3-none-any: py2-none-any and py3-none-any), as wheels have them.
  const tags = wheelName(`x-1-${o.wheelTag ?? tag}.whl`).tags.map((t) => `Tag: ${t}\n`).join('');
  files.push([`${info}/WHEEL`, enc(`Wheel-Version: 1.0\nGenerator: test\nRoot-Is-Purelib: ${pure}\n${tags}`)]);
  if (o.entryPoints) files.push([`${info}/entry_points.txt`, enc(o.entryPoints)]);
  const rows = files.map(([p, d]) => [p, recordHash(d), String(d.length)]);
  o.tamper?.(rows);
  rows.push([`${info}/RECORD`, '', '']);
  files.push([`${info}/RECORD`, enc(csvText(rows))]);
  const entries = files.map(([p, d]) => ({
    name: p,
    method: 8,
    crc: 0,
    size: 0,
    raw: new Uint8Array(0),
    madeBy: 0x314,
    flags: 0,
    time: 0,
    date: 0x21,
    internalAttr: 0,
    externalAttr: (((o.modes?.[p] ?? 0o644) | 0o100000) << 16) >>> 0,
    content: d,
  }));
  return { file: `${name}-${version}-${tag}.whl`, bytes: writeZip(entries) };
}
