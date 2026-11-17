// Programs for AsyncLocalStorage in a box (tests/integration/nodejs-async-context.test.ts):
// each prints JSON that is the same in Node.js itself (checked against Node 22
// and 26 on Linux).

/** The scripts, by path in the box. */
export const ALS_FILES: Record<string, string> = {
  // Two requests' worth of everything that continues asynchronously, at once: each must see its own store.
  '/tmp/ac/cases.js': String.raw`'use strict';
const { AsyncLocalStorage, AsyncResource } = require('node:async_hooks');
const { EventEmitterAsyncResource } = require('node:events');
const { Readable, Writable, pipeline, finished } = require('node:stream');
const fs = require('node:fs');
const http = require('node:http');
const als = new AsyncLocalStorage();
const tick = (ms = 1) => new Promise((r) => setTimeout(r, ms));
const server = http.createServer((req, res) => res.end('ok:' + (als.getStore() ?? '-')));
const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
/** A callback registered outside any store. */
const later = (fn) => als.exit(() => setTimeout(fn, 1));

async function scenario(id) {
  const out = [];
  const seen = (label) => out.push(label + '=' + (als.getStore() ?? '-'));
  await tick(); seen('await');
  try { await Promise.reject(new Error('x')); } catch { seen('catch'); } finally { seen('finally'); }
  for await (const v of (async function* () { yield 1; await tick(); yield 2; })()) seen('for-await-' + v);
  await (async () => ({ v: await tick() }))(); seen('arrow');
  await Promise.resolve().then(() => seen('then')).then(() => { throw new Error('y'); }).catch(() => seen('.catch')).finally(() => seen('.finally'));
  await new Promise((r) => setTimeout(() => { seen('setTimeout'); r(); }, 1));
  await new Promise((r) => setImmediate(() => { seen('setImmediate'); r(); }));
  await new Promise((r) => { const t = setInterval(() => { seen('setInterval'); clearInterval(t); r(); }, 1); });
  await new Promise((r) => process.nextTick(() => { seen('nextTick'); r(); }));
  await new Promise((r) => queueMicrotask(() => { seen('queueMicrotask'); r(); }));
  const ee = new EventEmitterAsyncResource({ name: 'E' });
  await new Promise((r) => { ee.on('go', () => { seen('EventEmitterAsyncResource'); r(); }); later(() => ee.emit('go')); });
  await new Promise((r) => pipeline(Readable.from(['a']), new Writable({ write(c, e, cb) { cb(); } }), () => { seen('pipeline'); r(); }));
  await new Promise((r) => { const s = new Readable({ read() {} }); finished(s, () => { seen('finished'); r(); }); later(() => { s.push(null); s.resume(); }); });
  await new Promise((r) => fs.readFile(__filename, () => { seen('fs.readFile'); r(); }));
  await fs.promises.readFile(__filename); seen('fs.promises');
  await new Promise((r) => http.get({ port: server.address().port, agent, path: '/' + id }, (res) => {
    seen('response');
    let body = '';
    res.on('data', (d) => { body += d; seen('data'); });
    res.on('end', () => { seen('end'); out.push('body=' + body); r(); });
  }));
  out.push('eval=' + await eval('(async () => { await tick(); return als.getStore(); })()'));
  out.push('Function=' + await new Function('tick', 'als', 'return (async () => { await tick(); return als.getStore(); })()')(tick, als));
  const res = new AsyncResource('R');
  await new Promise((r) => later(() => res.runInAsyncScope(() => { seen('runInAsyncScope'); r(); })));
  const bound = AsyncResource.bind(() => seen('AsyncResource.bind'));
  await new Promise((r) => later(() => { bound(); r(); }));
  return out;
}

// enterWith inside an async function: after its first await, the caller does not see it; before, it does.
async function afterAwait() { await 0; als.enterWith('after'); }
async function beforeAwait() { als.enterWith('before'); await 0; }

server.listen(0, async () => {
  const results = await Promise.all(['A', 'B'].map((id) => als.run(id, () => scenario(id))));
  await afterAwait();
  const outside = als.getStore() ?? '-';
  await beforeAwait();
  results.push(['enterWith', outside, als.getStore()]);
  console.log(JSON.stringify(results));
  agent.destroy();
  server.close();
});
`,
  // Node's own async functions in between (Readable.from, stream/promises' pipeline): rewritten when the runtime is built.
  '/tmp/ac/streams.js': String.raw`const { AsyncLocalStorage } = require('node:async_hooks');
const { Readable, Writable, pipeline } = require('node:stream');
const { pipeline: pipelinePromise } = require('node:stream/promises');
const als = new AsyncLocalStorage();
const fromGenerator = (id) => als.run(id, () => new Promise((r) => {
  const seen = [];
  const source = Readable.from((async function* () { yield 'a'; await new Promise((q) => setTimeout(q, 2)); yield 'b'; })());
  pipeline(source, new Writable({ write(c, e, cb) { seen.push(als.getStore()); cb(); } }), () => r(seen.join('')));
}));
const throughTransform = (id) => als.run(id, async () => {
  const seen = [];
  const transform = async function* (src) { for await (const c of src) { await null; seen.push(als.getStore()); yield c; } };
  await pipelinePromise(Readable.from(['a', 'b']), transform, new Writable({ write(c, e, cb) { seen.push(als.getStore()); cb(); } }));
  return seen.join('');
});
Promise.all([fromGenerator('A'), fromGenerator('B'), throughTransform('C'), throughTransform('D')]).then((r) => console.log(JSON.stringify(r)));
`,
  '/tmp/ac/top.mjs': String.raw`import { AsyncLocalStorage } from 'node:async_hooks';
const als = new AsyncLocalStorage();
als.enterWith('top');
await new Promise((r) => setTimeout(r, 1));
const a = als.getStore();
const b = await als.run('inner', async () => { await null; return als.getStore(); });
console.log(JSON.stringify([a, b, als.getStore()]));
`,
  // Stack traces through rewritten awaits: the program's own lines and columns, as file:line:column (the box
  // names an ES module's top-level frame after the function that runs it).
  '/tmp/ac/cols.cjs': [
    "async function f() { await null; throw new Error('x'); }",
    'async function g() {',
    '  const v = await Promise.resolve(1);   await f();',
    '}',
    'const own = (e) => e.stack.split("\\n").filter((l) => l.includes("cols.")).map((l) => /([^/ (]+:\\d+:\\d+)\\)?$/.exec(l)[1]);',
    'if (require.main === module) g().catch((e) => console.log(JSON.stringify(own(e))));',
    'module.exports = own;',
    '',
  ].join('\n'),
  '/tmp/ac/cols.mjs': [
    'import {',
    '  readFileSync,',
    "} from 'node:fs';",
    "import { createRequire } from 'node:module';",
    "async function f() { void readFileSync; await null; throw new Error('esm'); }",
    "const own = createRequire(import.meta.url)('./cols.cjs');",
    'try { const x = 1;  await f(); } catch (e) { console.log(JSON.stringify(own(e))); }',
    '',
  ].join('\n'),
};

const A = (id: string): string[] =>
  [
    'await', 'catch', 'finally', 'for-await-1', 'for-await-2', 'arrow', 'then', '.catch', '.finally', 'setTimeout', 'setImmediate',
    'setInterval', 'nextTick', 'queueMicrotask', 'EventEmitterAsyncResource', 'pipeline', 'finished', 'fs.readFile', 'fs.promises',
    'response', 'data', 'end', 'body', 'eval', 'Function', 'runInAsyncScope', 'AsyncResource.bind',
  ].map((label) => `${label}=${label === 'body' ? 'ok:-' : id}`);

/** node's arguments (run in /tmp/ac) and what each prints. */
export const ALS_CASES: { name: string; args: string[]; out: unknown }[] = [
  { name: 'each store across awaits, reactions, timers, emitters, streams, fs, HTTP and eval', args: ['cases.js'], out: [A('A'), A('B'), ['enterWith', '-', 'before']] },
  { name: "streams that Node's own async functions drive", args: ['streams.js'], out: ['AA', 'BB', 'CCCC', 'DDDD'] },
  { name: 'top-level await of an ES module', args: ['top.mjs'], out: ['top', 'inner', 'top'] },
  { name: 'stack frames of a rewritten CommonJS module', args: ['cols.cjs'], out: ['cols.cjs:1:40', 'cols.cjs:3:41'] },
  { name: 'stack frames of a rewritten ES module', args: ['cols.mjs'], out: ['cols.mjs:5:59', 'cols.mjs:7:21'] },
];
