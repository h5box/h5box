// TLS and HTTPS of the Node.js runtime in the browser: https.get and fetch to
// the HTTPS servers outside the box of tests/integration/http-box.ts through a
// Wisp gateway (the right CA, the wrong CA, the wrong name, 16 MiB each way),
// and npm installing from an HTTPS registry. Pure crypto and in-box
// https.createServer / Brotli cases run in tests/integration/nodejs-tls.test.ts.
// The page boots a box of its own with jsExecutables. Skipped without
// /usr/bin/node, or when it was built without its native library
// (demo/apps/node-native.wasmlib); the outside servers need curl, tlsproxy and
// BusyBox, npm the Node.js source tarball (tools/nodejs/build.mjs's cache).

import { execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { httpAppsReady, outsideServers } from '../../integration/http-box.ts';
import { NET_DIR, netSetup, netVars } from '../../integration/http-cases.ts';
import { BOX_CERT, BOX_KEY } from '../../integration/tls-fixture.ts';
import { NODE_VERSION, sourceTree } from '../../../tools/nodejs/build.mjs';

export default async function ({ page, step, assert, has, root, url, requested }) {
  if (!(await has('/usr/bin/node'))) return;
  const servers = httpAppsReady(false) ? await outsideServers({ git: false }) : null;
  const { startGateway } = await import(pathToFileURL(path.join(root, 'gateway/server.ts')).href);
  const gateway = await startGateway({
    port: 0,
    token: crypto.randomBytes(12).toString('hex'),
    origins: [new URL(url).origin],
    allowPrivate: true,
    lookup: async (name) => {
      if (servers) return servers.resolve(name);
      throw new Error(`${name}: not found`);
    },
  });
  const seen = requested.length;
  const run = (cmd, args) =>
    page.evaluate(
      async ([cmd, args]) => {
        let out = '';
        const code = await window.tlsbox.run(cmd, args, {
          cwd: '/root',
          onStdout: (d) => (out += new TextDecoder().decode(d)),
          onStderr: (d) => (out += new TextDecoder().decode(d)),
        });
        return { code, out };
      },
      [cmd, args],
    );
  const write = (file, data) =>
    page.evaluate(([f, b64]) => window.tlsbox.writeFile(f, Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))), [file, Buffer.from(data).toString('base64')]);
  const sh = async (script) => {
    const r = await run('/bin/sh', ['-c', `set -e\n${script}`]);
    assert.equal(r.code, 0, r.out);
    return r.out;
  };

  try {
    await page.evaluate(async (wisp) => {
      window.tlsbox = await window.boot({ rootfs: new URL('rootfs.h5img', location.href).href, jsExecutables: true, network: { wisp } });
    }, gateway.url);
    const probe = await run('/usr/bin/node', ['-e', "require('crypto').createCipheriv('aes-128-gcm', Buffer.alloc(16), Buffer.alloc(12))"]);
    if (probe.code !== 0) {
      console.log('  (node was built without its native library: skipped)');
      return;
    }

    // Before the step below: it points box.test at the box itself (/etc/hosts).
    if (servers) {
      await step('Node.js TLS: https.get and fetch to servers outside the box (Wisp), the wrong CA and name refused, 16 MiB each way', async () => {
        await write(`${NET_DIR}/ca.crt`, servers.target.ca);
        await sh(netVars(servers.target) + netSetup(servers.target, { git: false }));
        await write(`${NET_DIR}/case.js`, `
          const https = require('https'); const crypto = require('crypto'); const fs = require('fs');
          const { HTTPS, WRONG_NAME, CA, OTHER_CA } = process.env;
          const get = (u, o) => new Promise((resolve) => https.get(u, o, (res) => { const parts = []; res.on('data', (d) => parts.push(d)).on('end', () => resolve(Buffer.concat(parts))); }).on('error', (e) => resolve(e.code)));
          (async () => {
            console.log(String(await get(HTTPS + '/hello.txt', { ca: fs.readFileSync(CA) })).trim());
            console.log(await get(HTTPS + '/hello.txt', { ca: fs.readFileSync(OTHER_CA) }));
            console.log(await get(WRONG_NAME + '/hello.txt', { ca: fs.readFileSync(CA) }));
            console.log((await (await fetch(HTTPS + '/hello.txt')).text()).trim());
            const t0 = performance.now();
            const big = await get(HTTPS + '/big.bin', {});
            const sum = crypto.createHash('sha256').update(big).digest('hex');
            const t1 = performance.now();
            console.log(big.length, sum === String(await get(HTTPS + '/big.bin.sha256', {})).trim());
            const res = await fetch(HTTPS + '/cgi-bin/sum', { method: 'POST', body: big });
            const said = (await res.text()).trim();
            console.log(said === big.length + ' ' + sum, 'down', Math.round(t1 - t0), 'ms, up', Math.round(performance.now() - t1), 'ms');
            // What the server made of the upload when it is not what was sent. fetch takes a reset after the status
            // as the end of a body without a length: an upload cut off shows as status 200 and an empty answer.
            if (said !== big.length + ' ' + sum) console.log('status', res.status, 'answer', JSON.stringify(said.slice(0, 300)), 'expected', big.length + ' ' + sum);
          })();`);
        const out = await sh(`${netVars(servers.target)}NODE_EXTRA_CA_CERTS="$CA" HTTPS="$HTTPS" WRONG_NAME="$WRONG_NAME" CA="$CA" OTHER_CA="$OTHER_CA" node ${NET_DIR}/case.js`);
        const lines = out.split('\n');
        assert.deepEqual(lines.slice(0, 5), ['hello from the box', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID', 'hello from the box', '16777216 true']);
        assert.match(lines[5], /^true down \d+ ms, up \d+ ms$/, lines.slice(5).join(' | '));
        console.log(`  16 MiB over TLS through Wisp: ${lines[5].slice(5)}`);
      });
    }

    await step('Node.js crypto: RSA-2048 made asynchronously comes from the host\'s WebCrypto (faster than Mbed TLS\'s synchronous one) and works; AES-KW and KT128', async () => {
      await write(`/tmp/rsa.js`, `
        const crypto = require('crypto');
        const { subtle } = globalThis.crypto;
        const options = { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } };
        const median = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1];
        const time = async (f) => { const t = performance.now(); const r = await f(); return [performance.now() - t, r]; };
        (async () => {
          const out = { async: [], sync: [], keys: [] };
          for (let i = 0; i < 3; i++) {
            const [ms, pair] = await time(() => new Promise((resolve, reject) => crypto.generateKeyPair('rsa', options, (e, publicKey, privateKey) => (e ? reject(e) : resolve({ publicKey, privateKey })))));
            out.async.push(ms);
            out.keys.push(pair);
          }
          for (let i = 0; i < 3; i++) {
            const [ms, pair] = await time(async () => crypto.generateKeyPairSync('rsa', options));
            out.sync.push(ms);
            out.keys.push(pair);
          }
          out.subtle = (await time(() => subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['encrypt', 'decrypt'])))[0];
          const kek = await subtle.importKey('raw', Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex'), 'AES-KW', false, ['wrapKey']);
          const data = await subtle.importKey('raw', Buffer.from('00112233445566778899aabbccddeeff', 'hex'), 'AES-GCM', true, ['encrypt']);
          out.kw = Buffer.from(await subtle.wrapKey('raw', data, kek, 'AES-KW')).toString('hex');
          out.kt = Buffer.from(await subtle.digest({ name: 'KT128', outputLength: 256 }, new Uint8Array(0))).toString('hex');
          console.log(JSON.stringify(out));
        })();`);
      const out = JSON.parse((await sh(`node /tmp/rsa.js 2>/dev/null`)).trim());
      const message = Buffer.from('signed in the box');
      for (const { publicKey, privateKey } of out.keys) {
        const signature = crypto.sign('sha256', message, crypto.createPrivateKey(privateKey));
        assert.ok(crypto.verify('sha256', message, publicKey, signature));
        assert.equal(crypto.createPrivateKey(privateKey).asymmetricKeyDetails.modulusLength, 2048);
      }
      assert.equal(out.kw, '1fa68b0a8112b447aef34bd8fb5a7b829d3e862371d2cfe5');
      assert.equal(out.kt, '1ac2d450fc3b4205d19da7bfca1b37513c0803577ac7167f06fe2ce1f0ef39e5');
      const median = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1];
      console.log(`  RSA-2048 in the box: generateKeyPair (host) ${out.async.map(Math.round)} ms, generateKeyPairSync (Mbed TLS) ${out.sync.map(Math.round)} ms, subtle.generateKey ${Math.round(out.subtle)} ms`);
      // The host's WebCrypto takes tens of milliseconds, Mbed TLS in WebAssembly hundreds: the median of three of each leaves no room for luck.
      assert.ok(median(out.async) < median(out.sync), `generateKeyPair ${out.async} ms, generateKeyPairSync ${out.sync} ms`);
    });

    const tarball = path.join(root, 'node_modules/.cache/h5box-nodejs', `node-v${NODE_VERSION}.tar.gz`);
    if (existsSync(tarball)) {
      await step('Node.js TLS: npm installs a package from an HTTPS registry', async () => {
        await write('/srv/tls/server.key', BOX_KEY);
        await write('/srv/tls/server.crt', BOX_CERT);
        const deps = path.join(await sourceTree(tarball, 'npm'), 'deps');
        const packed = execFileSync('tar', ['--exclude=npm/docs', '--exclude=npm/man', '-czf', '-', '-C', deps, 'npm'], { maxBuffer: 1 << 26 });
        await write('/tmp/tls/npm.tgz', packed);
        await write('/srv/registry.js', `
          const https = require('https'); const fs = require('fs'); const crypto = require('crypto');
          const tgz = fs.readFileSync('/srv/pkg/tiny-pkg-1.0.0.tgz');
          const doc = { name: 'tiny-pkg', 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': { name: 'tiny-pkg', version: '1.0.0',
            dist: { tarball: 'https://box.test:4873/tiny-pkg/-/tiny-pkg-1.0.0.tgz', integrity: 'sha512-' + crypto.createHash('sha512').update(tgz).digest('base64') } } } };
          https.createServer({ key: fs.readFileSync('/srv/tls/server.key'), cert: fs.readFileSync('/srv/tls/server.crt') }, (req, res) => {
            if (req.url === '/tiny-pkg') return res.end(JSON.stringify(doc));
            if (req.url === '/tiny-pkg/-/tiny-pkg-1.0.0.tgz') return res.end(tgz);
            res.statusCode = 404; res.end('{}');
          }).listen(4873, () => fs.writeFileSync('/srv/registry-ready', ''));`);
        const t0 = performance.now();
        await sh(`grep -q ' box.test' /etc/hosts || echo '127.0.0.1 box.test registry.test' >> /etc/hosts
          mkdir -p /usr/lib/node_modules /srv/pkg/package /tmp/app && tar -xzf /tmp/tls/npm.tgz -C /usr/lib/node_modules
          cd /srv/pkg && printf '{"name":"tiny-pkg","version":"1.0.0"}' > package/package.json && echo "module.exports = 'tiny';" > package/index.js && tar -czf tiny-pkg-1.0.0.tgz package
          echo '{"name":"app","version":"1.0.0"}' > /tmp/app/package.json
          node /srv/registry.js </dev/null >/srv/registry.log 2>&1 &
          echo $! > /srv/registry.pid
          i=0; until [ -e /srv/registry-ready ]; do i=$((i + 1)); [ $i -lt 300 ] || { cat /srv/registry.log; exit 1; }; sleep 0.05; done`);
        try {
          const out = await sh(`cd /tmp/app && NODE_EXTRA_CA_CERTS=/srv/tls/server.crt node /usr/lib/node_modules/npm/bin/npm-cli.js install tiny-pkg --registry https://box.test:4873/ --no-audit --no-fund --loglevel=error >/tmp/npm.log 2>&1 || { cat /tmp/npm.log; exit 1; }
            node -p "require('tiny-pkg')"`);
          assert.equal(out, 'tiny\n');
          console.log(`  npm install over HTTPS in Chromium: ${Math.round(performance.now() - t0)} ms (with unpacking npm)`);
        } finally {
          await sh('kill $(cat /srv/registry.pid) 2>/dev/null || true');
        }
      });
    }
  } finally {
    await page.evaluate(async () => {
      await window.tlsbox?.shutdown();
      delete window.tlsbox;
    });
    await gateway.close();
    await servers?.stop();
    // The runner checks one worker-script download per page load: the second box's is not one of those.
    for (let i = requested.length - 1; i >= seen; i--) {
      if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
    }
  }
}
