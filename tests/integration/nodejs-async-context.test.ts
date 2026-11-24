// AsyncLocalStorage in a box (docs/node-async-context.md): each store
// follows its own work across awaits, promise reactions, timers, microtasks,
// emitters, streams, fs, HTTP on a kept-alive socket, and the code eval and
// Function compile, as in Node.js itself (async-context-cases.ts); stack
// traces through rewritten awaits give the program's lines and columns. Then
// Next.js 16 (fixture nextjs, tools/nodejs/fetch-fixtures.mjs: no internet)
// renders pages whose server components and route handlers read the request
// (headers(), cookies()) after awaits: `next dev --webpack`, and `next build
// --webpack` then `next start`. Skips itself without the Node.js runtime,
// BusyBox or the fixture.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { H5Box, Kernel } from '../../src/node/index.ts';
import { fixtureDir } from '../../tools/nodejs/fetch-fixtures.mjs';
import { ALS_CASES, ALS_FILES } from './async-context-cases.ts';
import { bootRootfs, hasApp, hasNode, type TestKernel } from './helpers.ts';
import { APP, appTools, bootApp } from './node-apps.ts';

const missing = !hasNode() ? 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)' : !hasApp('busybox') && 'needs BusyBox in demo/apps';

describe('AsyncLocalStorage in a box', { skip: missing }, () => {
  let t: TestKernel;
  before(async () => {
    t = await bootRootfs({ kernel: { jsExecutables: true } });
    t.kernel.mkdirp('/tmp/ac');
    for (const [path, text] of Object.entries(ALS_FILES)) t.kernel.writeFile(path, text, 0o644);
  });
  after(() => t.stop());

  for (const c of ALS_CASES) {
    it(c.name, async () => {
      const r = await t.exec(['/usr/bin/node', ...c.args], { cwd: '/tmp/ac' });
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.deepEqual(JSON.parse(r.stdout), c.out);
    });
  }
});

/** A page and a route handler that read the request after awaits, besides the static page. */
const PAGES: Record<string, string> = {
  'app/layout.jsx': 'export default function RootLayout({ children }) { return <html><body>{children}</body></html>; }\n',
  'app/page.jsx': 'export default function Page() { return <h1>Hello</h1>; }\n',
  'app/dyn/page.jsx': `import { cookies, headers } from 'next/headers';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function Part({ n }) { await wait(5 * n); const h = await headers(); return <li>part {n} {h.get('x-test')}</li>; }
export default async function Page() {
  const h = await headers();
  await wait(10);
  await Promise.resolve().then(() => wait(1));
  const c = await cookies();
  return <main><p>cookie {c.get('k')?.value ?? 'none'}</p><ul>{[1, 2, 3].map((n) => <Part key={n} n={n} />)}</ul></main>;
}
`,
  'app/api/route.js': `import { cookies, headers } from 'next/headers';
export async function GET() {
  await new Promise((r) => setImmediate(r));
  const c = await cookies();
  const h = await headers();
  return Response.json({ cookie: c.get('k')?.value, test: h.get('x-test') });
}
`,
};

const fixture = fixtureDir('nextjs');
describe('Next.js 16 in a box', { skip: missing || (!fixture && 'needs the nextjs fixture (node tools/nodejs/fetch-fixtures.mjs nextjs)') }, () => {
  let box: H5Box;
  let kernel: Kernel;
  const { sh, serve } = appTools(() => ({ box, kernel }));
  before(async () => {
    ({ box, kernel } = await bootApp(fixture!));
    for (const [path, text] of Object.entries(PAGES)) {
      kernel.mkdirp(`${APP}/${path.slice(0, path.lastIndexOf('/'))}`);
      kernel.writeFile(`${APP}/${path}`, text, 0o644);
    }
    // Next imports its WebAssembly SWC from next/wasm, where it would download it (it does not find the one in
    // node_modules: it makes a file URL of the bare name).
    const r = await sh('mkdir -p node_modules/next/wasm/@next && cp -r node_modules/@next/swc-wasm-nodejs node_modules/next/wasm/@next/');
    assert.equal(r.code, 0, r.out);
  });
  after(async () => box?.shutdown());
  const NEXT = 'env NEXT_TELEMETRY_DISABLED=1 node node_modules/next/dist/bin/next';

  /**
   * The three pages, as two requests with their own headers and cookies, at once. A request that fails says when each
   * was sent and how long it took (since the server was ready), and what the server said.
   */
  const pages = async (port: number, said: () => string) => {
    const t0 = performance.now();
    const timed: string[] = [];
    const get = async (path: string, n: number) => {
      const sent = performance.now();
      const r = await box.fetch(port, { path, headers: { 'x-test': `T${n}`, cookie: `k=v${n}` } }).catch((err: Error) => {
        timed.push(`${path} ${Math.round(sent - t0)} + ${Math.round(performance.now() - sent)} ms: ${err.message}`);
        throw new Error(`${path}: ${err.message}; the requests (sent at + took): ${timed.join(', ')}; the server said:\n${said().slice(-3000)}`);
      });
      timed.push(`${path} ${Math.round(sent - t0)} + ${Math.round(performance.now() - sent)} ms`);
      return { status: r.status, text: new TextDecoder().decode(r.body) };
    };
    const home = await get('/', 0);
    assert.equal(home.status, 200, home.text);
    assert.match(home.text, /<h1>Hello<\/h1>/);
    const [d1, d2] = await Promise.all([get('/dyn', 1), get('/dyn', 2)]);
    for (const [d, n] of [[d1, 1], [d2, 2]] as const) {
      assert.equal(d.status, 200, d.text);
      assert.match(d.text.replace(/<!-- -->/g, ''), new RegExp(`<p>cookie v${n}</p><ul><li>part 1 T${n}</li><li>part 2 T${n}</li><li>part 3 T${n}</li></ul>`));
    }
    const [a1, a2] = await Promise.all([get('/api', 1), get('/api', 2)]);
    assert.deepEqual([JSON.parse(a1.text), JSON.parse(a2.text)], [{ cookie: 'v1', test: 'T1' }, { cookie: 'v2', test: 'T2' }]);
  };

  it('next dev --webpack renders each request with its own headers and cookies', async () => {
    const server = await serve(`${NEXT} dev --webpack -p 3000`, /Ready in/);
    try {
      await pages(3000, server.output);
      assert.doesNotMatch(server.output(), /Invariant|⨯/, server.output());
    } finally {
      await server.stop();
    }
  });

  it('next build --webpack prerenders the static page; next start serves all three', async () => {
    const build = await sh(`${NEXT} build --webpack`);
    assert.equal(build.code, 0, build.out);
    assert.match(build.out, /○ \/\n/);
    assert.match(build.out, /ƒ \/dyn/);
    const server = await serve(`${NEXT} start -p 3001`, /Ready in/);
    try {
      await pages(3001, server.output);
    } finally {
      await server.stop();
    }
  });
});
