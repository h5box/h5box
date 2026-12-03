#!/usr/bin/env node
// Stage 0 stub: records the CDP Playwright sends on fd 3 and answers just enough to see how far it gets.
const fs = require('fs');
const log = (s) => fs.appendFileSync('/tmp/fake.log', Date.now() + ' ' + s + '\n');
log('argv ' + JSON.stringify(process.argv.slice(2)));
const out = fs.createWriteStream(null, { fd: 4 });
const send = (m) => out.write(JSON.stringify(m) + '\0');
let buf = '';
const input = fs.createReadStream(null, { fd: 3 });
input.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\0')) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    log('<- ' + m.method + ' ' + JSON.stringify(m.params || {}).slice(0, 200));
    if (m.method === 'Browser.getVersion') send({ id: m.id, result: { protocolVersion: '1.3', product: 'HeadlessChrome/159.0.0.0', revision: '0', userAgent: 'Mozilla/5.0 HeadlessChrome/159.0.0.0', jsVersion: '0' } });
    else if (m.method === 'Target.createBrowserContext') send({ id: m.id, result: { browserContextId: 'CTX1' } });
    else if (m.method === 'Browser.close') { send({ id: m.id, result: {} }); log('exit on close'); setTimeout(() => process.exit(0), 10); }
    else send({ id: m.id, error: { code: -32601, message: `stub: ${m.method} not implemented` } });
  }
});
input.on('end', () => { log('fd3 end'); process.exit(0); });
