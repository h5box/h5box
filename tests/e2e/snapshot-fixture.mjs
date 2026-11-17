// A typical agent working state for measuring snapshots (docs/snapshots.md):
// a project with sources tracked by git and an installed node_modules,
// generated the same every time as a tar (ustar) for the box to extract.
//
// projectTar({ files, bytes }) -> { tar, sources, modules, moduleBytes }
//   project/            package.json, .gitignore, src/ (300 files, ~2 MiB)
//   project/node_modules/<package>/{package.json, lib/*.js, ...}
// node_modules: `files` files (default 20,000) of `bytes` in all (default 200 MiB),
// sizes log-normal (median ~3 KiB, a few MiB at most), text that deflates about 4:1.

let seed = 0x9e3779b9;
const random = () => {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) / 4294967296;
};
const gauss = () => Math.sqrt(-2 * Math.log(random() || 1e-12)) * Math.cos(2 * Math.PI * random());

const WORDS =
  'function return const let var if else for while require module exports this value index length object string number undefined null true false async await new class extends import from export default typeof instanceof throw catch try finally prototype call apply bind push slice map filter reduce keys assign create defineProperty options callback error result args'.split(
    ' ',
  );

/** A pool of JavaScript-like text; files are slices of it with a header of their own. */
function textPool(size) {
  let s = '';
  while (s.length < size) {
    const r = random();
    if (r < 0.08) s += `_${Math.floor(random() * 0xffffffff).toString(16)}`;
    else s += WORDS[Math.floor(random() * WORDS.length)];
    s += random() < 0.12 ? ';\n  ' : random() < 0.3 ? '(' : ' ';
  }
  return new TextEncoder().encode(s.slice(0, size));
}

const encoder = new TextEncoder();

function header(name, size, type, mode) {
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
  put((1_700_000_000).toString(8).padStart(11, '0'), 136, 12);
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

export function projectTar({ files = 20000, bytes = 200 * 1024 * 1024 } = {}) {
  seed = 0x9e3779b9;
  const pool = textPool(8 << 20);
  const parts = [];
  let total = 0;
  const push = (b) => {
    parts.push(b);
    total += b.length;
  };
  const dir = (name) => push(header(`${name}/`, 0, '5', 0o755));
  const file = (name, data, mode = 0o644) => {
    push(header(name, data.length, '0', mode));
    push(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) push(new Uint8Array(pad));
  };
  const slice = (n, tag) => {
    const head = encoder.encode(`// ${tag}\n`);
    const out = new Uint8Array(n);
    out.set(head.subarray(0, n));
    if (n > head.length) {
      let at = head.length;
      while (at < n) {
        const from = Math.floor(random() * (pool.length - 65536));
        const take = Math.min(n - at, 1 + Math.floor(random() * 65536));
        out.set(pool.subarray(from, from + take), at);
        at += take;
      }
    }
    return out;
  };

  dir('project');
  file('project/package.json', encoder.encode('{ "name": "project", "version": "1.0.0", "private": true }\n'));
  file('project/.gitignore', encoder.encode('node_modules/\n'));
  dir('project/src');
  let sources = 0;
  for (let d = 0; d < 10; d++) {
    dir(`project/src/m${d}`);
    for (let f = 0; f < 30; f++, sources++) file(`project/src/m${d}/f${f}.js`, slice(2000 + Math.floor(random() * 10000), `src ${d}/${f}`));
  }

  // Sizes: log-normal, scaled so that they add up to `bytes`.
  const sizes = Array.from({ length: files }, () => Math.min(4 << 20, Math.max(16, Math.round(Math.exp(8.1 + 1.5 * gauss())))));
  const scale = bytes / sizes.reduce((a, b) => a + b, 0);
  let moduleBytes = 0;
  for (let i = 0; i < files; i++) {
    sizes[i] = Math.max(16, Math.round(sizes[i] * scale));
    moduleBytes += sizes[i];
  }
  dir('project/node_modules');
  let i = 0;
  for (let p = 0; i < files; p++) {
    const pkg = `project/node_modules/pkg-${p}`;
    dir(pkg);
    dir(`${pkg}/lib`);
    const count = Math.min(files - i, 5 + Math.floor(random() * 45));
    for (let f = 0; f < count; f++, i++) {
      const name = f === 0 ? `${pkg}/package.json` : f % 7 === 0 ? `${pkg}/doc${f}.md` : `${pkg}/lib/file${f}.js`;
      file(name, slice(sizes[i], `${pkg} ${f}`));
    }
  }
  push(new Uint8Array(1024));
  const tar = new Uint8Array(total);
  let at = 0;
  for (const b of parts) {
    tar.set(b, at);
    at += b.length;
  }
  return { tar, sources, modules: files, moduleBytes };
}
