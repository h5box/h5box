// Stands in for the browser: reads NUL-separated messages on fd 3, answers each on fd 4 with its length and a big body.
const fs = require('fs');
const input = fs.createReadStream(null, { fd: 3 });
const output = fs.createWriteStream(null, { fd: 4 });
let pending = Buffer.alloc(0);
input.on('data', (chunk) => {
  pending = Buffer.concat([pending, chunk]);
  let at;
  while ((at = pending.indexOf(0)) >= 0) {
    const msg = JSON.parse(pending.subarray(0, at).toString());
    pending = pending.subarray(at + 1);
    if (msg.method === 'exit') { output.end(() => process.exit(0)); return; }
    output.write(JSON.stringify({ id: msg.id, len: msg.pad.length, back: 'y'.repeat(msg.want) }) + '\0');
  }
});
input.on('end', () => { process.stderr.write('child: fd3 ended\n'); process.exit(0); });
