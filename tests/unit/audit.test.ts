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
    // All 14 POSIX character classes match picomatch({ dot: true }) across ASCII and Unicode samples.
    const posixClasses = ['alnum', 'alpha', 'ascii', 'blank', 'cntrl', 'digit', 'graph', 'lower', 'print', 'punct', 'space', 'upper', 'word', 'xdigit'];
    const posixChars = ['a', 'Z', '0', '9', 'f', '_', ' ', '\t', '\n', '\r', '\v', '\f', '\u00A0', '\x00', '\x1f', '\x7f', '!', '@', '-', '#', '[', ']', '\\', 'b', 'p', 'u', 'n', 'c', 't'];
    for (const cls of posixClasses) {
      const pat = `/a/[[:${cls}:]]`;
      const ours = compileAuditPatterns([pat]);
      const ref = picomatch([pat], { dot: true });
      for (const ch of posixChars) {
        const sample = `/a/${ch}`;
        assert.equal(ours(sample), ref(sample), `${pat} on ${JSON.stringify(sample)}`);
      }
    }
    // Report P0-3 concrete regression: /a/[[:blank:]] and /a/[[:punct:]] must not degrade to literal sets, and space excludes U+00A0.
    const blankAudit = audit({ ignore: ['/a/[[:blank:]]'], summarize: [] });
    assert.equal(classify(blankAudit, '/a/ '), null);
    assert.equal(classify(blankAudit, '/a/\t'), null);
    assert.equal(classify(blankAudit, '/a/b'), '');
    assert.equal(classify(blankAudit, '/a/b/sub'), '');
    assert.equal(classify(blankAudit, '/a/a'), '');
    assert.equal(classify(blankAudit, '/a/['), '');
    assert.equal(classify(blankAudit, '/a/]'), '');
    assert.equal(compileAuditPatterns(['/a/[[:space:]]'])('/a/\u00A0'), false);

    // Report P0-4: /*/**, /a/*/**, /**/, /**/a match picomatch({ dot: true }) without over-broad ignoring.
    for (const p of ['/*/**', '/a/*/**', '/**/', '/**/a']) {
      const ours = compileAuditPatterns([p]);
      const ref = picomatch([p], { dot: true });
      for (const s of ['/', '//', '/etc', '/root', '/tmp', '/etc/a', '/etc/a/b', '/a', '/a/', '/a/b', '/a/b/', '/a/b/c', '/a/b/c/d', '/x/a', '/x/y/a', 'a', '//a']) {
        assert.equal(ours(s), ref(s), `P0-4 ${p} on ${JSON.stringify(s)}`);
      }
    }
    const starGlobIgnore = audit({ ignore: ['/*/**'], summarize: [] });
    assert.equal(classify(starGlobIgnore, '/etc'), '');
    assert.equal(classify(starGlobIgnore, '/root'), '');
    assert.equal(classify(starGlobIgnore, '/tmp'), '');
    assert.equal(classify(starGlobIgnore, '/etc/a'), null);
    const subStarGlob = audit({ ignore: [], summarize: ['/a/*/**'] });
    assert.equal(classify(subStarGlob, '/a/b'), '');
    assert.equal(classify(subStarGlob, '/a/b/c'), '/a/b/c');
    const rootSlashGlob = audit({ ignore: ['/**/'], summarize: [] });
    assert.equal(classify(rootSlashGlob, '/'), '');
    const slashGlobA = audit({ ignore: ['/**/a'], summarize: [] });
    assert.equal(classify(slashGlobA, '/a'), '');
    assert.equal(classify(slashGlobA, '/x/a'), null);

    // Report P0-1: globstar ** inside braces and extglobs (direct & Audit.classify).
    const braceSum = audit({ ignore: [], summarize: ['{**/node_modules,**/.git}'] });
    for (const [dir, expect] of [
      ['/node_modules', '/node_modules'],
      ['/p/node_modules', '/p/node_modules'],
      ['/a/b/node_modules', '/a/b/node_modules'],
      ['/a/b/node_modules/pkg', '/a/b/node_modules'],
      ['/a/.git', '/a/.git'],
      ['/a/b/.git/objects', '/a/b/.git'],
      ['/a/b/src', ''],
    ] as const) {
      assert.equal(classify(braceSum, dir), expect, `{**/node_modules,**/.git} classify ${dir}`);
    }
    const extTmp = compileAuditPatterns(['@(/tmp/**|/var/tmp/**)']);
    for (const s of ['/tmp', '/tmp/f', '/tmp/a/b', '/var/tmp', '/var/tmp/f', '/var/tmp/a/b']) assert.equal(extTmp(s), true, `@(/tmp/**|/var/tmp/**) on ${s}`);
    assert.equal(extTmp('/etc'), false);
    const extTmpAudit = audit({ ignore: [], summarize: ['@(/tmp/**|/var/tmp/**)'] });
    assert.equal(classify(extTmpAudit, '/var/tmp'), '/var/tmp');
    assert.equal(classify(extTmpAudit, '/tmp'), '/tmp');
    const braceDeep = compileAuditPatterns(['/a/{**/foo,**/bar}']);
    for (const s of ['/a/foo', '/a/b/foo', '/a/b/c/foo', '/a/bar', '/a/b/bar']) assert.equal(braceDeep(s), true, `/a/{**/foo,**/bar} on ${s}`);
    assert.equal(braceDeep('/a/./foo'), false);
    assert.equal(braceDeep('/a/b/baz'), false);
    const braceSub = compileAuditPatterns(['/app/{src/**,dist/**}']);
    for (const s of ['/app/src', '/app/src/a', '/app/src/a/b', '/app/dist', '/app/dist/x/y']) assert.equal(braceSub(s), true, `/app/{src/**,dist/**} on ${s}`);
    assert.equal(braceSub('/app/other'), false);
    const braceTmp = compileAuditPatterns(['{/tmp/**,/var/tmp/**}']);
    for (const s of ['/tmp', '/tmp/x', '/tmp/x/y', '/var/tmp', '/var/tmp/x/y']) assert.equal(braceTmp(s), true, `{/tmp/**,/var/tmp/**} on ${s}`);
    assert.equal(braceTmp('/etc/x'), false);
    const braceMid = compileAuditPatterns(['/app/{src/**,dist/**}/sub']);
    for (const s of ['/app/src/sub', '/app/src/a/sub', '/app/src/a/b/sub', '/app/dist/x/sub']) assert.equal(braceMid(s), true, `/app/{src/**,dist/**}/sub on ${s}`);
    assert.equal(braceMid('/app/srcx/sub'), false);
    assert.equal(braceMid('/app/src/./sub'), false);

    // Report P0-2: cross-segment !(...) and suffixed segment-local !(...) vs picomatch({ dot: true }).
    for (const [p, list] of [
      ['!(/proc|/dev)', ['/', '/etc', '/root', '/tmp/a', '/proc', '/dev', '/proc/1', '/dev/null']],
      ['!(**/node_modules)', ['/', '/etc', '/root', '/tmp/a', '/node_modules', '/a/node_modules', '/a/b/node_modules', '/a/node_modules/x']],
      ['/a/!(b/c)', ['/a/b', '/a/b/c', '/a/b/d', '/a/x/b', '/a/c/d', '/a/b/c/d']],
      ['/a/!(b/**)', ['/a/b', '/a/b/c', '/a/b/c/d', '/a/x/b', '/a/c/d']],
      ['/a/!(*.d).ts', ['/a/x.d.y.ts', '/a/foo.d.ts', '/a/foo.ts', '/a/.d.ts', '/a/foo.d.ts.bak']],
      ['/a/!(*foo).txt', ['/a/foobar.txt', '/a/xfoo2.txt', '/a/foo.txt', '/a/barfoo.txt', '/a/bar.txt']],
      ['/a/!(*.d).{ts,tsx}', ['/a/x.d.y.ts', '/a/foo.d.ts', '/a/foo.d.tsx', '/a/foo.tsx']],
      ['*.!(*a)', ['a.a', 'a.b', 'x.y.a', 'x.y.b', '.env/', 'foo.txt/']],
    ] as const) {
      const ours = compileAuditPatterns([p]);
      const ref = picomatch([p], { dot: true });
      for (const s of list) assert.equal(ours(s), ref(s), `P0-2 ${p} on ${JSON.stringify(s)}`);
    }
    // Deliberate POSIX extglob consistency on /a/!(foo|bar)/x (unlike picomatch's unanchored prefix quirk).
    const negSegDir = compileAuditPatterns(['/a/!(foo|bar)/x']);
    assert.equal(negSegDir('/a/foobar/x'), true);
    assert.equal(negSegDir('/a/foo/x'), false);
    assert.equal(negSegDir('/a/bar/x'), false);
    assert.equal(negSegDir('/a/baz/x'), true);

    // Report P1-4: brace ranges, newline path consistency, and . / .. exclusion on .* / **/.*.
    const numRange = compileAuditPatterns(['/var/log/app{1..3}']);
    assert.equal(numRange('/var/log/app1'), true);
    assert.equal(numRange('/var/log/app3'), true);
    assert.equal(numRange('/var/log/app4'), false);
    const alphaRange = compileAuditPatterns(['/var/log/app{a..d}']);
    assert.equal(alphaRange('/var/log/appa'), true);
    assert.equal(alphaRange('/var/log/appd'), true);
    assert.equal(alphaRange('/var/log/appe'), false);
    const multiNum = compileAuditPatterns(['/var/log/app{01..12}']);
    assert.equal(multiNum('/var/log/app01'), true);
    assert.equal(multiNum('/var/log/app12'), true);
    assert.equal(multiNum('/var/log/app13'), false);
    // Paths containing \n match consistently across fast path (**/node_modules) and general NFA.
    assert.equal(compileAuditPatterns(['**/node_modules'])('/x\ny/node_modules'), true);
    assert.equal(compileAuditPatterns(['**/node_modules/**'])('/x\ny/node_modules/z'), true);
    assert.equal(compileAuditPatterns(['/a/**/secret'])('/a/x\ny/secret'), true);
    // .* and **/.* reject . and .. segments while matching dotfiles.
    const dotStar = compileAuditPatterns(['.*']);
    assert.equal(dotStar('.'), false);
    assert.equal(dotStar('..'), false);
    assert.equal(dotStar('.env'), true);
    const deepDotStar = compileAuditPatterns(['**/.*']);
    for (const s of ['.', '..', '/.', '/..', '/a/.', '/a/..']) assert.equal(deepDotStar(s), false, `**/.* on ${s}`);
    for (const s of ['.a', '/.a', '/a/.env', '/a/..a']) assert.equal(deepDotStar(s), true, `**/.* on ${s}`);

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

  it('matches adversarial ReDoS patterns in linear time and rejects unsupported or oversized patterns with EINVAL', () => {
    // Report P0-5: all GHSA-fc5q-39xc-vjpf and multi-wildcard ReDoS vectors stay strictly linear (sub-millisecond).
    const cases: [string, string, boolean][] = [
      ['/a/+(foo|*(bar|baz))', `/a/${'bar'.repeat(28)}!`, false],
      ['/a/+(foo|*(bar|baz))', `/a/${'bar'.repeat(500)}!`, false],
      ['/a/*(a|a)', `/a/${'a'.repeat(28)}!`, false],
      ['/a/*(a|a)', `/a/${'a'.repeat(500)}!`, false],
      ['/a/+(+(a))', `/a/${'a'.repeat(28)}!`, false],
      ['/a/+(+(a))', `/a/${'a'.repeat(500)}!`, false],
      ['/a/+(ab|a|b)', `/a/${'ab'.repeat(500)}!`, false],
      ['/a/*a*a*a*a*a*a*a*a*b', `/a/${'a'.repeat(1000)}c`, false],
      ['**/a/**/a/**/a/**/a/**/a/b', `${'/a'.repeat(500)}/c`, false],
      ['!(**/+(a|a))', `/${'a'.repeat(500)}!`, true],
      ['/a/!(+(a|a)).txt', `/a/${'a'.repeat(500)}!.txt`, true],
    ];
    for (const [pat, input, expected] of cases) {
      const match = compileAuditPatterns([pat]);
      const t0 = performance.now();
      const got = match(input);
      const ms = performance.now() - t0;
      assert.equal(got, expected, `${pat} on len ${input.length}`);
      assert.ok(ms < 50, `${pat} took ${ms.toFixed(2)} ms on ${input.length} B input`);
    }

    // Unsupported negated extglob forms, unknown POSIX classes, and pattern/depth/range limits fail at rule-load time (EINVAL).
    for (const bad of [
      '/a/!(foo|!(bar))',
      '/a/+(!(foo))',
      '/a/*(!(foo))',
      '/a/!(b/c)/d',
      '/a/!(foo)!(bar)',
      '/a/{!(foo),bar}.txt',
      '/a/[[:bogus:]]',
      '/a/{1..300}',
      `/${'a'.repeat(4097)}`,
      `${'{a,'.repeat(17)}b${'}'.repeat(17)}`,
    ]) {
      assert.throws(() => audit({ ignore: [bad] }), (e: { errno?: number }) => e.errno === E.INVAL, `expected EINVAL for ${bad}`);
    }
  });

  it('keeps ** cross-segment inside +(...) and *(...) as in ?(...) and @(...)', () => {
    for (const [p, list] of [
      ['+(**)', ['/', '/a', '/a/b', '/a/b/c', 'a', 'a/b/c']],
      ['*(**)', ['/', '/a', '/a/b', '/a/b/c']],
      ['/a/+(**)', ['/a', '/a/b', '/a/b/c', '/a/b/foo']],
      ['/a/*(**)', ['/a/b', '/a/b/c', '/a/b/foo']],
      ['+(**/a)', ['/etc/a', '/tmp/a', '/x/y/a', '/a/a', 'aa', '/etc/b']],
      ['*(**/a)', ['/etc/a', '/tmp/a', '/x/y/a', '/etc/b']],
      ['/a/+(**/b)', ['/a/x/y/b', '/a/b/b', '/a/x/c']],
      ['/a/*(**/b)', ['/a/x/y/b', '/a/x/c']],
      ['+(a/**)', ['a', 'a/b', 'a/b/c', 'b']],
      ['/a/+(b/**)', ['/a/b', '/a/b/c', '/a/c']],
    ] as const) {
      const ours = compileAuditPatterns([p]);
      const ref = picomatch([p], { dot: true });
      for (const s of list) assert.equal(ours(s), ref(s), `${p} on ${JSON.stringify(s)}`);
    }
    // Like /a/** and **/b (where picomatch's extglobs differ), the repeated globstar skips . and .. segments
    // and a leading **/ may be empty.
    assert.equal(compileAuditPatterns(['/a/+(**)'])('/a/b/../c'), false);
    assert.equal(compileAuditPatterns(['/a/+(*)'])('/a/.'), false);
    assert.equal(compileAuditPatterns(['+(**/b)'])('b'), true);
    assert.equal(compileAuditPatterns(['/a/+(**/b)'])('/a/b'), true);
    const repSum = audit({ ignore: [], summarize: ['/a/+(**/b)'] });
    assert.equal(classify(repSum, '/a/x/y/b'), '/a/x/y/b');
    assert.equal(classify(repSum, '/a/x/y/b/c'), '/a/x/y/b');
    assert.equal(classify(repSum, '/a/x/y'), '');
  });

  it('negated brackets with a trailing - keep it literal and still never match /', () => {
    const chars: string[] = [];
    for (let c = 0x20; c < 0x7f; c++) if (c !== 0x2f) chars.push(String.fromCharCode(c));
    for (const body of ['a-', '0-', '_-', '.-', '+-', ' -', ',-', '-', 'a-c-', '[:digit:]-']) {
      const p = `/a/[^${body}]`;
      const ours = compileAuditPatterns([p]);
      const ref = picomatch([p], { dot: true });
      for (const ch of chars) assert.equal(ours(`/a/${ch}`), ref(`/a/${ch}`), `${p} on ${JSON.stringify(`/a/${ch}`)}`);
      assert.equal(ours('/a//'), false, `${p} on "/a//"`);
    }
    const ign = audit({ ignore: ['/a/[^a-]'], summarize: [] });
    assert.equal(classify(ign, '/a/b'), null);
    assert.equal(classify(ign, '/a/-'), '');
    assert.equal(classify(ign, '/a/a'), '');
  });

  it('rejects POSIX class names that are only Object.prototype keys (EINVAL)', () => {
    for (const name of ['toString', 'constructor', 'valueOf', 'hasOwnProperty', '__proto__']) {
      for (const p of [`/a/[[:${name}:]]`, `/a/[^[:${name}:]]`]) {
        assert.throws(() => compileAuditPatterns([p]), (e: { errno?: number }) => e.errno === E.INVAL, `expected EINVAL for ${p}`);
      }
    }
  });

  it('counts the states of !(...) sub-NFAs against the one 8192-state budget of the pattern', () => {
    for (const bad of ['/!(a){1..256}'.repeat(300), '/!(a).{100..356}'.repeat(250), `/x/!(${'{1..256}'.repeat(40)})`]) {
      assert.ok(bad.length <= 4096);
      const t0 = performance.now();
      assert.throws(() => compileAuditPatterns([bad]), (e: { errno?: number; message?: string }) => e.errno === E.INVAL && /too complex/.test(e.message ?? ''));
      const ms = performance.now() - t0;
      assert.ok(ms < 100, `rejecting a ${bad.length} B pattern took ${ms.toFixed(2)} ms`);
    }
    // A pattern well under the budget still compiles with its sub-NFAs.
    const ok = compileAuditPatterns(['/!(a){1..9}'.repeat(8)]);
    assert.equal(ok(`/b1`.repeat(8)), true);
    assert.equal(ok(`/a1`.repeat(8)), false);
  });

  it('expands numeric brace ranges only between safe integers, zero-padding to the wider endpoint, sign included, as bash does', () => {
    const range = (p: string, yes: string[], no: string[]) => {
      const m = compileAuditPatterns([p]);
      for (const s of yes) assert.equal(m(s), true, `${p} on ${s}`);
      for (const s of no) assert.equal(m(s), false, `${p} on ${s}`);
    };
    // Each list of yes is what bash 5.2 prints for `echo <range>`.
    range('/a/{-02..02}', ['/a/-02', '/a/-01', '/a/000', '/a/001', '/a/002'], ['/a/00', '/a/02', '/a/-002', '/a/-2', '/a/2', '/a/0']);
    range('/a/{02..-02}', ['/a/-02', '/a/000', '/a/002'], ['/a/00', '/a/-2']);
    range('/a/{-1..01}', ['/a/-1', '/a/00', '/a/01'], ['/a/-01', '/a/1', '/a/000']);
    range('/a/{-001..1}', ['/a/-001', '/a/0000', '/a/0001'], ['/a/-01', '/a/001', '/a/1']);
    range('/a/{08..100}', ['/a/008', '/a/099', '/a/100'], ['/a/08', '/a/99', '/a/0100']);
    range('/a/{-10..-08}', ['/a/-10', '/a/-09', '/a/-08'], ['/a/-8', '/a/-11']);
    range('/a/{-2..2}', ['/a/-2', '/a/-1', '/a/0', '/a/2'], ['/a/-02', '/a/00']);
    range('/a/{08..10}', ['/a/08', '/a/09', '/a/10'], ['/a/8', '/a/010']);
    range('/a/{-0..1}', ['/a/0', '/a/1'], ['/a/-0']);
    for (const bad of [
      '/{9007199254740992..9007199254740992}',
      '/{-9007199254740992..-9007199254740992}',
      `/{${'9'.repeat(310)}..${'9'.repeat(310)}}`,
      `/{1..${'9'.repeat(30)}}`,
    ]) {
      const t0 = performance.now();
      assert.throws(() => compileAuditPatterns([bad]), (e: { errno?: number; message?: string }) => e.errno === E.INVAL && /brace range/.test(e.message ?? ''), `expected EINVAL for ${bad}`);
      assert.ok(performance.now() - t0 < 50);
    }
    // The largest safe integers still form a valid one-step range.
    range('/{9007199254740990..9007199254740991}', ['/9007199254740990', '/9007199254740991'], ['/9007199254740992']);
  });

  it('treats ** standing alone in a {...} or @(...) alternative of !(...) as cross-segment', () => {
    for (const bad of ['/a/!({**,foo})/x', '!({**,foo})/x', '/a/!(@(**|b))/x', '/a/!(x|{y,**})/z']) {
      assert.throws(() => compileAuditPatterns([bad]), (e: { errno?: number }) => e.errno === E.INVAL, `expected EINVAL for ${bad}`);
    }
    // ** that is only part of an alternative stays segment-local.
    const local = compileAuditPatterns(['/a/!({x**,foo})/y']);
    assert.equal(local('/a/bar/y'), true);
    assert.equal(local('/a/foo/y'), false);
    assert.equal(local('/a/xz/y'), false);
  });
});
