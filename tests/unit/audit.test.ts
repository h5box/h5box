// The audit record's buffer and the embedder's events (src/kernel/audit.ts),
// without a kernel running: eviction by count and by bytes, what a read says
// was dropped, the kernel's own types refused to note(), where a note came
// from, and the kernel's marks; which directories' changes are ignored,
// counted or listed.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import picomatch from 'picomatch/posix.js';
import { Audit, compileAuditPatterns, DEFAULT_IGNORE, DEFAULT_SUMMARIZE, KERNEL_TYPES, type AuditOptions } from '../../src/kernel/audit.ts';
import type { Kernel } from '../../src/kernel/kernel.ts';
import { E } from '../../src/shared/errno.ts';

function audit(opts: AuditOptions = {}): Audit {
  const k = { exitHooks: [], net: { onRecord() {} } } as unknown as Kernel;
  return new Audit(k, opts);
}

const page = { source: 'page' } as const;

describe('audit record buffer', () => {
  it('keeps the newest `capacity` events; a read says how many after `since` are gone', () => {
    const a = audit({ capacity: 3 });
    for (let i = 1; i <= 5; i++) a.note({ type: 'n', i }, page);
    const b = a.read();
    assert.deepEqual(b.events.map((e) => e.seq), [3, 4, 5]);
    assert.equal(b.last, 5);
    assert.equal(b.dropped, 2);
    assert.deepEqual(a.read(3).events.map((e) => e.seq), [4, 5]);
    assert.equal(a.read(3).dropped, 0);
    assert.deepEqual(a.read(5), { events: [], last: 5, dropped: 0 });
    assert.deepEqual(a.read(0, 2).events.map((e) => e.seq), [3, 4]);
  });

  it('keeps at most `capacityBytes` of them as JSON, the newest always', () => {
    const a = audit({ capacityBytes: 1000 });
    for (let i = 1; i <= 50; i++) a.note({ type: 'n', pad: 'x'.repeat(100) }, page);
    const { events, dropped } = a.read();
    const bytes = events.reduce((n, e) => n + JSON.stringify(e).length + 1, 0);
    assert.ok(bytes <= 1000 && bytes > 800, `${bytes} bytes`);
    assert.equal(events.at(-1)?.seq, 50);
    assert.equal(dropped + events.length, 50);
    a.note({ type: 'big', pad: 'y'.repeat(4000) }, page);
    assert.deepEqual(a.read().events.map((e) => e.type), ['big']);
  });

  it('stays in order across many evictions (the buffer compacts)', () => {
    const a = audit({ capacity: 10 });
    for (let i = 1; i <= 5000; i++) a.note({ type: 'n' }, page);
    assert.deepEqual(a.read().events.map((e) => e.seq), Array.from({ length: 10 }, (_, i) => 4991 + i));
    assert.equal(a.exportLines().split('\n').length, 11);
  });

  it('hands live events to a reader in batches', async () => {
    const a = audit();
    const got: number[][] = [];
    a.onEvents = (events) => got.push(events.map((e) => e.seq));
    a.note({ type: 'n' }, page);
    a.note({ type: 'n' }, page);
    await new Promise((r) => setTimeout(r, 150));
    assert.deepEqual(got, [[1, 2]]);
  });
});

describe('the embedder’s events and the kernel’s marks', () => {
  it('refuses the kernel’s own types, a missing type and more than 8 KiB (EINVAL)', () => {
    const a = audit();
    for (const type of KERNEL_TYPES) assert.throws(() => a.note({ type }, page), (e: { errno?: number }) => e.errno === E.INVAL, type);
    assert.throws(() => a.note({ type: '' }, page), (e: { errno?: number }) => e.errno === E.INVAL);
    assert.throws(() => a.note({ type: 'n', pad: 'x'.repeat(9000) }, page), (e: { errno?: number }) => e.errno === E.INVAL);
    assert.equal(a.read().events.length, 0);
  });

  it('says where a note came from, whatever its fields say', () => {
    const a = audit();
    a.note({ type: 'tool', name: 'bash', source: 'kernel', connection: 'x', pid: 7, cmd: 3, seq: 99, time: 1 }, page);
    a.note({ type: 'tool', name: 'bash' }, { source: 'remote', connection: 'c1' });
    const [p, r] = a.read().events as unknown as Record<string, unknown>[];
    assert.deepEqual({ ...p, time: 0 }, { seq: 1, time: 0, type: 'tool', name: 'bash', pid: 0, source: 'page' });
    assert.deepEqual({ ...r, time: 0 }, { seq: 2, time: 0, type: 'tool', name: 'bash', pid: 0, source: 'remote', connection: 'c1' });
  });

  it('marks checkpoints and rollbacks itself, with no source', () => {
    const a = audit();
    a.mark({ type: 'checkpoint', id: 1 });
    a.mark({ type: 'rollback', id: 1, killed: 2, changed: 5 });
    assert.deepEqual(
      a.read().events.map(({ time: _t, ...e }) => e),
      [
        { seq: 1, type: 'checkpoint', id: 1, pid: 0 },
        { seq: 2, type: 'rollback', id: 1, killed: 2, changed: 5, pid: 0 },
      ],
    );
  });
});

/** The classification as first written: every prefix of the directory tested afresh, each time. */
function reference(opts: AuditOptions): (dir: string) => string | null {
  const matcher = (patterns: readonly string[]) => (patterns.length ? picomatch([...patterns], { dot: true }) : () => false);
  const ignored = matcher(opts.ignore ?? DEFAULT_IGNORE);
  const summarized = matcher(opts.summarize ?? DEFAULT_SUMMARIZE);
  return (dir) => {
    for (let i = 1; i <= dir.length; i++) {
      if (i < dir.length && dir.charCodeAt(i) !== 47) continue;
      const prefix = dir.slice(0, i);
      if (ignored(prefix)) return null;
      if (summarized(prefix)) return prefix;
    }
    return '';
  };
}

const classify = (a: Audit, dir: string) => (a as unknown as { classify(dir: string): string | null }).classify(dir);

describe('which directories’ changes are ignored, counted or listed', () => {
  it('answers as testing every prefix afresh does, whatever was asked before (random paths, several pattern sets)', () => {
    let seed = 2463534242;
    const random = (n: number) => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) % n;
    };
    const names = ['a', 'b', 'x', 'node_modules', '.git', 'build', 'dist', '.cache', 'mycache', 'tmp', 'proc', 'run', 'site-packages'];
    const paths = ['/', '//x', '/a/', '/a//b', '/proc', '/run/x'];
    for (let i = 0; i < 6000; i++) paths.push(`/${Array.from({ length: 1 + random(9) }, () => names[random(names.length)]).join('/')}`);
    for (const opts of [
      {},
      { ignore: ['/'], summarize: [] },
      { ignore: ['**/tmp', '/a'], summarize: ['/a/**', '**/b'] },
      { ignore: [], summarize: ['**/+(build|dist)', '**/*cache*', '/x/*/b'] },
      { ignore: ['/x/**/b'], summarize: ['**/node_modules/**', '/b/x'] },
      { ignore: ['**'], summarize: ['**'] },
    ]) {
      const a = audit(opts);
      const expected = reference(opts);
      // In a random order, many twice; more directories (with their parents) than the 4096 kept.
      for (let i = 0; i < 9000; i++) {
        const p = paths[random(paths.length)];
        const got = classify(a, p);
        if (got !== expected(p)) assert.fail(`${JSON.stringify(opts)}: ${p} is ${JSON.stringify(got)}, not ${JSON.stringify(expected(p))}`);
      }
    }
  });

  it('classifies a chain 2047 directories deep, one level after another as mkdir -p makes it, in about linear time', () => {
    const a = audit();
    const t0 = performance.now();
    for (let d = 1; d <= 2047; d++) classify(a, '/a'.repeat(d));
    const ms = performance.now() - t0;
    // 66-98 ms on the 4-core container; testing every prefix again for each directory took 35 s.
    assert.ok(ms < 700, `${ms.toFixed(0)} ms`);
  });

  it('compileAuditPatterns matches picomatch({ dot: true }) across literals, wildcards, globstars, classes, braces, extglobs, escapes and negations', () => {
    assert.equal(compileAuditPatterns([])('/anything'), false);
    assert.equal(compileAuditPatterns([''])(''), false);
    assert.equal(compileAuditPatterns(['**'])(''), false);

    const patterns = [
      '/',
      '/proc',
      '/dev',
      '/a',
      '/a/',
      '**/node_modules',
      '**/.git',
      '**/__pycache__',
      '**',
      '**/**',
      '**/',
      '/**',
      '/*',
      '/a/*',
      '/a/**',
      '/a/**/',
      '/a/**/b',
      '/a/**/**/b',
      '/x/*/b',
      '**/tmp',
      '**/node_modules/**',
      '**/+(build|dist)',
      '**/*cache*',
      'a**b',
      '**foo',
      'foo**',
      '/a/b*',
      '/a/*b',
      '/a/*b*',
      '*.txt',
      '/a/*.txt',
      '/a/?',
      '/a/b?c',
      '/a/[a-c]',
      '/a/[^a-c]',
      '/a/[]a]',
      '/a/[abc',
      '/a/[[:alpha:]]',
      '/a/{b,c}/d',
      '/a/{b}',
      '/a/{b*,c?}',
      '/a/?(foo|bar)',
      '/a/*(foo|bar)',
      '/a/+(foo|bar)',
      '/a/@(foo|bar)',
      '/a/!(foo|bar)',
      '/a/!(foo|bar).txt',
      '/a/+(b|c)*',
      '!/proc',
      '!!/proc',
      '!/a/**',
      '!',
      '!!',
      '/a/\\*b',
      '/a/\\?b',
      '/a/\\[b\\]',
      '/a/\\{b,c\\}',
      '/a/.git',
      '**/.env*',
    ];
    const samples = [
      '',
      '/',
      '//',
      '//x',
      '/a',
      '/a/',
      '/a/b',
      '/a/b/',
      '/a//b',
      '/a/b/d',
      '/a/c/d',
      '/a/d',
      '/proc',
      '/proc/1',
      '/dev',
      '/tmp',
      '/x/tmp',
      '/node_modules',
      '/p/node_modules',
      '/p/node_modules/x',
      'node_modules',
      './node_modules',
      '../node_modules',
      '/a/./node_modules',
      '/a/../node_modules',
      '/a/.git',
      '/a/..git',
      '/x/b',
      '/x//b',
      '/x/./b',
      '/x/../b',
      '/x/a/b',
      '/x/a/c/b',
      '/x/.a/b',
      '/cache',
      '/cache/',
      '/a/mycache',
      '/a/mycache/',
      '/build',
      '/p/build',
      '/p/builddist',
      '/p/build/dist',
      '/a/foo',
      '/a/bar',
      '/a/baz',
      '/a/foobar',
      '/a/foo.txt',
      '/a/baz.txt',
      '/a/x',
      '/a/bxc',
      '/a/1',
      '/a/]',
      '/a/[abc',
      '/a/*b',
      '/a/?b',
      '/a/[b]',
      '/a/{b}',
      '/a/.env',
      '/a/.env.local',
      'foo.txt',
      'foo.txt/',
      '/a/foo.txt',
      '/a/foo.txt/',
      'afoo',
      'ab',
      'axb',
      'foo',
      'foox',
    ];
    for (const p of patterns) {
      const ours = compileAuditPatterns([p]);
      const ref = picomatch([p], { dot: true });
      for (const s of samples) {
        assert.equal(ours(s), ref(s), `pattern ${JSON.stringify(p)} on ${JSON.stringify(s)}`);
      }
    }
    // Nested extglob and brace alternation directly.
    const nested = compileAuditPatterns(['/a/+(foo|*(bar|baz))']);
    assert.equal(nested('/a/foo'), true);
    assert.equal(nested('/a/foobarbaz'), true);
    assert.equal(nested('/a/qux'), false);
    const braced = compileAuditPatterns(['/a/{b,c}']);
    assert.equal(braced('/a/b'), true);
    assert.equal(braced('/a/c'), true);
    assert.equal(braced('/a/d'), false);
  });
});
