// The fetch network's allowlist is checked against the name the program connected to, but the request is
// made to the URL built from that name by string concatenation: a name with '/', '?', '#' or '\' passes a
// wildcard entry and the request goes to another host.
import { test } from 'node:test';
import assert from 'node:assert';
import { workdir } from '../lib.ts';
import { boot } from '../../../../tests/integration/helpers.ts';
import { installFile } from '../../../../src/node/index.ts';

const HERE = await workdir(import.meta.dirname);

test('allowlist with a wildcard entry, name with a slash', async () => {
  const asked: string[] = [];
  const records: string[] = [];
  const t = boot({
    kernel: {
      network: {
        fetch: {
          // Stands in for the browser's fetch(): records where the request would really go.
          fetch: async (url: string) => {
            asked.push(url);
            return new Response(`answered by ${new URL(url).hostname}\n`, { status: 200, headers: { 'content-type': 'text/plain' } });
          },
        },
        allow: ['*.example.com'],
        onRequest: (r: any) => records.push(`${r.host} ${r.route}`),
      },
    },
  });
  try {
    installFile(t.kernel, `${HERE}/urlhost.wasm`, '/bin/urlhost');
    for (const name of ['evil.test.example.org', 'evil.test/x.example.com', 'evil.test?x.example.com', 'evil.test#x.example.com']) {
      const r = await t.exec(['urlhost', name, '80'], { timeoutMs: 15000 });
      console.log(`--- ${name}: status ${r.status}\n${r.stdout}${r.stderr}`);
    }
    console.log('fetch() was asked for:', asked);
    console.log('hostnames:', asked.map((u) => new URL(u).hostname));
    console.log('records:', records);
    assert.ok(asked.some((u) => new URL(u).hostname === 'evil.test'));
  } finally {
    t.stop();
  }
});
