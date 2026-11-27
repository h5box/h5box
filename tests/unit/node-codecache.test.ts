// The Node host's cache of V8's code for the Node.js runtime (src/runtime/codecache.node.ts): a second worker
// compiles from what the first offered, the functions are those `new Function` makes, the host keeps no more than
// its limit, and a worker reads entries that come after the runtime has removed the host's globals.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { codeCacheHost, isCodeCacheOffer, nodeCompiler, type CodeCacheOffer } from '../../src/runtime/codecache.node.ts';

const BODY = "'use strict';\nconst f = (n) => { let s = 0; for (let i = 0; i < n; i++) s += i; return s; };\nreturn { sum: f(module.n), stack: new Error('here').stack };";

const worker = (offers: CodeCacheOffer[]) => nodeCompiler((offer) => offers.push(offer));

describe('Node host: V8 code of the runtime', () => {
  it('lets a later worker compile from the code an earlier one offered, which then offers nothing', () => {
    const host = codeCacheHost();
    const offers: CodeCacheOffer[] = [];
    const first = worker(offers);
    assert.equal(first.take(host.store()), true);
    (first.compiler.compile('module', BODY) as (m: object) => unknown)({ n: 4 });
    first.compiler.started();
    first.compiler.started();
    assert.equal(offers.length, 1);
    assert.ok(isCodeCacheOffer(offers[0]));
    host.offer(offers[0].entries);
    const bytes = host.bytes();
    assert.ok(bytes > offers[0].entries[0][1].byteLength);
    host.offer(offers[0].entries);
    assert.equal(host.bytes(), bytes, 'an entry it has is not kept twice');

    const later: CodeCacheOffer[] = [];
    const second = worker(later);
    second.take(host.store());
    assert.deepEqual((second.compiler.compile('module', BODY) as (m: object) => { sum: number })({ n: 5 }).sum, 10);
    second.compiler.started();
    assert.deepEqual(later, []);
  });

  it('makes the function new Function makes: its text, and the lines and columns of its frames', () => {
    const w = worker([]);
    const ours = w.compiler.compile('module', BODY) as (m: object) => { stack: string };
    const theirs = new Function('module', BODY) as (m: object) => { stack: string };
    assert.equal(ours.toString(), theirs.toString());
    const at = (stack: string) => /:(\d+):(\d+)\)?$/m.exec(stack.split('\n')[1])!.slice(1);
    assert.deepEqual(at(ours({ n: 1 }).stack), at(theirs({ n: 1 }).stack));
  });

  it('reads entries that arrive after the host globals are gone', () => {
    const host = codeCacheHost();
    const offers: CodeCacheOffer[] = [];
    const first = worker(offers);
    first.take(host.store());
    first.compiler.compile('module', BODY);
    first.compiler.started();

    const later: CodeCacheOffer[] = [];
    const second = worker(later);
    second.take(host.store());
    second.compiler.compile('module', 'return 1;');
    host.offer(offers[0].entries);
    const g = globalThis as { Buffer?: unknown };
    const saved = g.Buffer;
    delete g.Buffer;
    try {
      second.compiler.compile('module', BODY);
    } finally {
      g.Buffer = saved;
    }
    second.compiler.started();
    assert.equal(later.length, 1);
    assert.equal(later[0].entries.length, 1, 'only the script it had no code for');
    assert.notEqual(later[0].entries[0][0], offers[0].entries[0][0]);
  });

  it('keeps no more than its limit, and nothing malformed', () => {
    const key = (i: number) => i.toString(16).padStart(40, '0');
    // An entry takes its key (40), its length (4) and its code: two of 2000 fill 4096 with the header (8).
    const full = codeCacheHost(4096);
    full.store();
    full.offer([[key(1), new Uint8Array(2000)], [key(2), new Uint8Array(2000)], [key(3), new Uint8Array(100)]]);
    assert.equal(full.bytes(), 4096);
    const roomy = codeCacheHost();
    roomy.store();
    roomy.offer([['not a key', new Uint8Array(4)], [key(4), 'code' as never], 'junk' as never]);
    assert.equal(roomy.bytes(), 8);
  });
});
