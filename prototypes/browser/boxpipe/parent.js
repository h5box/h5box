const { spawn } = require('child_process');
const t0 = performance.now();
const ms = () => (performance.now() - t0).toFixed(1);
const child = spawn(process.execPath, [__dirname + '/child.js'], { stdio: ['ignore', 'inherit', 'inherit', 'pipe', 'pipe'] });
const [,, , toChild, fromChild] = child.stdio;
console.log('spawned', ms(), 'pid', child.pid, 'pipes', !!toChild, !!fromChild);
let pending = Buffer.alloc(0);
const waiting = new Map();
fromChild.on('data', (chunk) => {
  pending = Buffer.concat([pending, chunk]);
  let at;
  while ((at = pending.indexOf(0)) >= 0) {
    const msg = JSON.parse(pending.subarray(0, at).toString());
    pending = pending.subarray(at + 1);
    waiting.get(msg.id)(msg); waiting.delete(msg.id);
  }
});
fromChild.on('end', () => console.log('fd4 end', ms()));
fromChild.on('close', () => console.log('fd4 close', ms()));
child.on('exit', (c, s) => console.log('exit', c, s, ms()));
child.on('close', (c) => console.log('close', c, ms()));
let id = 0;
const send = (pad, want) => new Promise((resolve) => { const n = ++id; waiting.set(n, resolve); toChild.write(JSON.stringify({ id: n, pad: 'x'.repeat(pad), want }) + '\0'); });
(async () => {
  for (const [pad, want] of [[10, 10], [100000, 10], [10, 5 << 20], [4 << 20, 4 << 20]]) {
    const t = performance.now();
    const r = await send(pad, want);
    console.log(`round trip pad=${pad} want=${want}: len=${r.len} back=${r.back.length} ${(performance.now() - t).toFixed(1)} ms`);
  }
  // 200 small round trips, sequential.
  let t = performance.now();
  for (let i = 0; i < 200; i++) await send(50, 50);
  console.log(`200 small sequential: ${((performance.now() - t) / 200).toFixed(2)} ms each`);
  t = performance.now();
  await Promise.all(Array.from({ length: 200 }, () => send(50, 50)));
  console.log(`200 small pipelined: ${(performance.now() - t).toFixed(1)} ms total`);
  if (process.argv[2] === 'kill') { child.kill('SIGKILL'); return; }
  if (process.argv[2] === 'end') { toChild.end(); return; }
  toChild.write(JSON.stringify({ method: 'exit' }) + '\0');
})();
