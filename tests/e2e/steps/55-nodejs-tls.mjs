// TLS, HTTPS and crypto of the Node.js runtime in the browser: crypto
// against values this machine's Node computes; an https.createServer in the
// box that curl (Mbed TLS), Python (OpenSSL) and a node client verify, with a
// streamed response, and a Brotli body (Content-Encoding: br) that fetch
// decodes; https.get and fetch to the HTTPS servers outside the box
// of tests/integration/http-box.ts through a Wisp gateway (the right CA, the
// wrong CA, the wrong name, 16 MiB each way); npm installing from an HTTPS
// registry. The page boots a box of its own with jsExecutables. Skipped
// without /usr/bin/node, or when it was built without its native library
// (demo/apps/node-native.wasmlib); the outside servers need curl, tlsproxy and
// BusyBox, npm the Node.js source tarball (tools/nodejs/build.mjs's cache).

import { execFileSync } from 'node:child_process';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib';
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
    token: randomBytes(12).toString('hex'),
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

    await step('Node.js TLS: crypto in the browser agrees with native Node', async () => {
      const key = randomBytes(32);
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', key, iv);
      const ct = Buffer.concat([c.update('from the host'), c.final()]);
      await write('/tmp/tls/in.json', JSON.stringify({ key: key.toString('hex'), iv: iv.toString('hex'), ct: ct.toString('hex'), tag: c.getAuthTag().toString('hex') }));
      await write('/tmp/tls/crypto.js', `
        const crypto = require('crypto'); const i = JSON.parse(require('fs').readFileSync('/tmp/tls/in.json'));
        const d = crypto.createDecipheriv('aes-256-gcm', Buffer.from(i.key, 'hex'), Buffer.from(i.iv, 'hex'));
        d.setAuthTag(Buffer.from(i.tag, 'hex'));
        const out = [Buffer.concat([d.update(Buffer.from(i.ct, 'hex')), d.final()]).toString()];
        for (const [type, opts] of [['rsa', { modulusLength: 1024 }], ['ec', { namedCurve: 'P-384' }], ['ed25519', {}]]) {
          const k = crypto.generateKeyPairSync(type, opts);
          out.push(type + ' ' + crypto.verify(null, Buffer.from('m'), k.publicKey, crypto.sign(null, Buffer.from('m'), k.privateKey)));
        }
        const a = crypto.generateKeyPairSync('x25519'), b = crypto.generateKeyPairSync('x25519');
        out.push('x25519 ' + crypto.diffieHellman({ privateKey: a.privateKey, publicKey: b.publicKey }).equals(crypto.diffieHellman({ privateKey: b.privateKey, publicKey: a.publicKey })));
        out.push(crypto.scryptSync('pw', 'salt', 8).toString('hex'));
        crypto.subtle.digest('SHA-256', Buffer.from('abc')).then((d) => { out.push(Buffer.from(d).toString('hex')); console.log(out.join('\\n')); });`);
      const out = await sh('node /tmp/tls/crypto.js');
      const scrypt = (await import('node:crypto')).scryptSync('pw', 'salt', 8).toString('hex');
      assert.equal(out, ['from the host', 'rsa true', 'ec true', 'ed25519 true', 'x25519 true', scrypt, createHash('sha256').update('abc').digest('hex'), ''].join('\n'));
    });

    // Before the steps below: they point box.test at the box itself (/etc/hosts).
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

    await step('Node.js TLS: an https.createServer in the box, verified by curl, Python and node; a streamed response; Brotli for fetch', async () => {
      await write('/srv/tls/server.key', BOX_KEY);
      await write('/srv/tls/server.crt', BOX_CERT);
      // What servers on the Internet send fetch: Brotli, here from this machine's Node.
      const text = Array.from({ length: 2000 }, (_, i) => `line ${i} of a Brotli body\n`).join('');
      await write('/srv/tls/text.br', brotliCompressSync(text));
      await write('/srv/server.js', `
        const https = require('https'); const fs = require('fs');
        https.createServer({ key: fs.readFileSync('/srv/tls/server.key'), cert: fs.readFileSync('/srv/tls/server.crt') }, (req, res) => {
          if (req.url === '/br') return res.writeHead(200, { 'content-encoding': 'br' }).end(fs.readFileSync('/srv/tls/text.br'));
          if (req.url !== '/stream') return res.end(req.url + ' via ' + req.socket.getProtocol() + '\\n');
          let i = 0; const t = setInterval(() => { res.write('chunk ' + i + '\\n'); if (++i === 3) { clearInterval(t); res.end('done\\n'); } }, 20);
        }).listen(18443, () => fs.writeFileSync('/srv/ready', ''));`);
      await sh(`grep -q ' box.test' /etc/hosts || echo '127.0.0.1 box.test registry.test' >> /etc/hosts
        node /srv/server.js </dev/null >/srv/server.log 2>&1 &
        echo $! > /srv/server.pid
        i=0; until [ -e /srv/ready ]; do i=$((i + 1)); [ $i -lt 300 ] || { cat /srv/server.log; exit 1; }; sleep 0.05; done`);
      try {
        assert.equal(await sh('curl -sS --cacert /srv/tls/server.crt https://box.test:18443/curl'), '/curl via TLSv1.3\n');
        assert.equal(await sh('curl -sS --cacert /srv/tls/server.crt -N https://box.test:18443/stream'), 'chunk 0\nchunk 1\nchunk 2\ndone\n');
        await write('/tmp/tls/client.js', "require('https').get('https://box.test:18443/node', { ca: require('fs').readFileSync('/srv/tls/server.crt') }, (r) => r.pipe(process.stdout));");
        assert.equal(await sh('node /tmp/tls/client.js'), '/node via TLSv1.3\n');
        await write('/tmp/tls/fetch-br.js', `
          (async () => {
            const res = await fetch('https://box.test:18443/br'); const text = await res.text();
            console.log(res.headers.get('content-encoding'), require('crypto').createHash('sha256').update(text).digest('hex'));
            console.log(require('zlib').brotliCompressSync(text).toString('base64'));
          })();`);
        const [encoding, sum, packed] = (await sh('NODE_EXTRA_CA_CERTS=/srv/tls/server.crt node /tmp/tls/fetch-br.js')).split(/[ \n]/);
        assert.deepEqual([encoding, sum], ['br', createHash('sha256').update(text).digest('hex')]);
        assert.equal(brotliDecompressSync(Buffer.from(packed, 'base64')).toString(), text);
        if (await has('/usr/bin/python3')) {
          await write('/tmp/tls/client.py', "import ssl, urllib.request\nctx = ssl.create_default_context(cafile='/srv/tls/server.crt')\nprint(urllib.request.urlopen('https://box.test:18443/py', context=ctx).read().decode(), end='')\n");
          assert.equal(await sh('python3 /tmp/tls/client.py'), '/py via TLSv1.3\n');
        }
      } finally {
        await sh('kill $(cat /srv/server.pid) 2>/dev/null || true');
      }
    });

    const tarball = path.join(root, 'node_modules/.cache/h5box-nodejs', `node-v${NODE_VERSION}.tar.gz`);
    if (existsSync(tarball)) {
      await step('Node.js TLS: npm installs a package from an HTTPS registry', async () => {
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
        await sh(`mkdir -p /usr/lib/node_modules /srv/pkg/package /tmp/app && tar -xzf /tmp/tls/npm.tgz -C /usr/lib/node_modules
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
