// Appends an active data segment (memory 0, offset 1000, "ACTV") to a module, fixing the data count section.
import fs from 'node:fs';
const [inp, out] = process.argv.slice(2);
const b = fs.readFileSync(inp);
const leb = (n) => { const o = []; do { let x = n & 0x7f; n >>>= 7; if (n) x |= 0x80; o.push(x); } while (n); return o; };
const readU = (buf, pos) => { let r = 0, s = 0, x; do { x = buf[pos++]; r |= (x & 0x7f) << s; s += 7; } while (x & 0x80); return [r >>> 0, pos]; };
const parts = [b.subarray(0, 8)];
let pos = 8, sawData = false;
while (pos < b.length) {
  const id = b[pos];
  let [size, p] = readU(b, pos + 1);
  const payload = b.subarray(p, p + size);
  pos = p + size;
  if (id === 12) {
    const [n] = readU(payload, 0);
    const body = Buffer.from(leb(n + 1));
    parts.push(Buffer.from([12, ...leb(body.length)]), body);
  } else if (id === 11) {
    sawData = true;
    const [n, q] = readU(payload, 0);
    const seg = Buffer.from([0x00, 0x41, ...leb(1000), 0x0b, 4, 0x41, 0x43, 0x54, 0x56]);
    const body = Buffer.concat([Buffer.from(leb(n + 1)), payload.subarray(q), seg]);
    parts.push(Buffer.from([11, ...leb(body.length)]), body);
  } else {
    parts.push(b.subarray(pos - size - (p - pos + size) + 0, pos)); // placeholder, replaced below
    parts.pop();
    parts.push(Buffer.from([id, ...leb(size)]), payload);
  }
}
if (!sawData) throw new Error('no data section');
const outBytes = Buffer.concat(parts);
new WebAssembly.Module(outBytes);
fs.writeFileSync(out, outBytes);
console.log('added an active data segment');
