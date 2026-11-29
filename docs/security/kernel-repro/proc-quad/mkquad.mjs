// A file that looks like a WebAssembly module to the kernel's loader: a memory, G mutable globals and E
// function exports. prepareModule() looks for an export of each mutable global with a linear search: G x E.
import fs from 'node:fs';
const [out, G, E] = [process.argv[2], Number(process.argv[3]), Number(process.argv[4])];
const leb = (n) => { const o = []; do { let x = n & 0x7f; n >>>= 7; if (n) x |= 0x80; o.push(x); } while (n); return o; };
const sec = (id, body) => Buffer.concat([Buffer.from([id, ...leb(body.length)]), body]);
const types = sec(1, Buffer.from([1, 0x60, 0, 0]));
const funcs = sec(3, Buffer.from([1, 0]));
const mem = sec(5, Buffer.from([1, 0, 1]));
const g = Buffer.alloc(G * 5); for (let i = 0; i < G; i++) g.set([0x7f, 0x01, 0x41, 0x00, 0x0b], i * 5);
const globals = sec(6, Buffer.concat([Buffer.from(leb(G)), g]));
const e = Buffer.alloc(E * 4); for (let i = 0; i < E; i++) e.set([1, 0x78, 0x00, 0x00], i * 4);
const exports = sec(7, Buffer.concat([Buffer.from(leb(E)), e]));
const code = sec(10, Buffer.from([1, 2, 0, 0x0b]));
fs.writeFileSync(out, Buffer.concat([Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]), types, funcs, mem, globals, exports, code]));
console.log(out, fs.statSync(out).size, 'bytes');
