// Show the fetch bridge buffers a whole request body in the kernel worker before fetch(),
// per connection, with no aggregate cap and no tie to box memory limits.
const { FetchBackend } = await import('../../../../src/kernel/net/fetch.ts');

let fetchCalledWith = 0;
const neverResolves = new Promise(() => {}); // fetch() hangs so the body stays buffered
const fakeFetch = async (url, init) => { fetchCalledWith = init.body ? init.body.byteLength : 0; await neverResolves; };

// A NetSink that just drops delivered bytes.
const sink = { onData(){}, onEnd(){}, onWritable(){ writable=true; }, onClose(){} };
let writable = false;

const net = new FetchBackend({ fetch: fakeFetch, allow: undefined });
// Minimal kernel stub: record() only.
net.attach({ spawnHelper: async()=>({exited:Promise.resolve(),kill(){}}), writeFile(){}, exists:()=>false, extendFile:()=>false, readFiles:async()=>[], reservePort:()=>({port:0,listening:Promise.resolve(),release(){}}), connectInside:()=>null, log(){}, record(){} });

const enc = new TextEncoder();
async function uploadOn(bridgeConn, totalBody) {
  // Send request head with a big Content-Length, then stream the body in 1 MiB writes,
  // honouring writeRoom (what a well-behaved client would get back as EAGAIN/onWritable).
  const head = enc.encode(`POST /x HTTP/1.1\r\nHost: h.test\r\nContent-Length: ${totalBody}\r\n\r\n`);
  bridgeConn.write(head);
  let sent = 0;
  const piece = new Uint8Array(1 << 20);
  while (sent < totalBody) {
    writable = false;
    const n = bridgeConn.write(piece.subarray(0, Math.min(piece.byteLength, totalBody - sent)));
    if (n === 0) { // blocked: wait for onWritable (poll)
      await new Promise((r) => setTimeout(r, 0));
      continue;
    }
    sent += n;
  }
}

// Two independent connections, each uploading 70 MiB (> any default box memoryBytes? box limit is separate anyway).
const SIZE = 70 * 1024 * 1024;
const c1 = await net.connect('h.test', 80, sink, 256*1024);
const c2 = await net.connect('h.test', 80, sink, 256*1024);
// Drive the Sniffer -> HttpBridge by writing the first bytes (HTTP request line) then the body.
const before = process.memoryUsage().rss;
await Promise.race([Promise.all([uploadOn(c1, SIZE), uploadOn(c2, SIZE)]), new Promise(r=>setTimeout(r, 15000))]);
const after = process.memoryUsage().rss;
console.log(`fetch() was handed a body of ${fetchCalledWith} bytes once a connection's upload completed`);
console.log(`RSS grew ~${Math.round((after-before)/1048576)} MiB while 2 connections buffered ${2*SIZE/1048576} MiB of request bodies (fetch hung, nothing drained)`);
console.log('No aggregate byte cap exists across connections in FetchBackend (only the per-request 128 MiB MAX_BODY).');
process.exit(0);
