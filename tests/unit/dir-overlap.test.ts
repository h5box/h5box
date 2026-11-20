// Mounts that reach the same directory (src/shared/dir-overlap.ts): how two directories lie to each other, as
// their handles or the host's paths tell it; the groups that give a file one number whichever mount reaches it,
// however the mounts came (the same one twice, one inside another, the one around them last); the page's list of
// the directories it serves, one mount at a time.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { DirHandleLike } from '../../src/shared/dir-access.ts';
import { DirGroup, dirOverlap, joinGroups, pathOverlap, ServedDirs, type DirOverlap } from '../../src/shared/dir-overlap.ts';

/** A handle that says what a test wants of isSameEntry() and resolve(), and nothing else. */
const handle = (o: { same?: (other: unknown) => unknown; resolve?: (other: unknown) => unknown } = {}): DirHandleLike =>
  ({ kind: 'directory', name: 'd', isSameEntry: o.same && (async (x: unknown) => o.same!(x)), resolve: o.resolve && (async (x: unknown) => o.resolve!(x)) }) as unknown as DirHandleLike;

describe('how one directory lies to another', () => {
  it('by the host paths', () => {
    assert.deepEqual(pathOverlap('/a/b', '/a/b/'), { names: [], holds: false });
    assert.deepEqual(pathOverlap('/a/b/c/d', '/a/b'), { names: ['c', 'd'], holds: false });
    assert.deepEqual(pathOverlap('/a', '/a/b/c'), { names: ['b', 'c'], holds: true });
    assert.deepEqual(pathOverlap('C:\\x\\y', 'C:\\x'), { names: ['y'], holds: false });
    assert.equal(pathOverlap('/a/b', '/a/bc'), null);
    assert.equal(pathOverlap('/a/b', '/a/c/b'), null);
  });

  it("by the handles' isSameEntry() and resolve(); the same object without them; what they throw or give amiss is no", async () => {
    const plain = handle();
    assert.deepEqual(await dirOverlap(plain, plain), { names: [], holds: false });
    assert.equal(await dirOverlap(plain, handle()), null);
    assert.deepEqual(await dirOverlap(handle({ same: () => true }), plain), { names: [], holds: false });
    const outer = handle({ resolve: () => ['x', 'y'] });
    assert.deepEqual(await dirOverlap(plain, outer), { names: ['x', 'y'], holds: false });
    assert.deepEqual(await dirOverlap(outer, plain), { names: ['x', 'y'], holds: true });
    assert.deepEqual(await dirOverlap(handle({ resolve: () => [] }), plain), { names: [], holds: false });
    const throws = handle({
      same: () => {
        throw new TypeError('not a FileSystemHandle');
      },
      resolve: () => Promise.reject(new TypeError('not a FileSystemHandle')),
    });
    assert.equal(await dirOverlap(throws, plain), null);
    assert.equal(await dirOverlap(plain, throws), null);
    for (const amiss of [null, 'x', ['..'], ['a/b'], [''], [1], ['ok', '.']]) {
      assert.equal(await dirOverlap(plain, handle({ resolve: () => amiss })), null, JSON.stringify(amiss));
    }
  });
});

describe('a group of mounts that overlap', () => {
  /** A group made as mounts come, each with how it lies to one mounted before; the numbers of their paths. */
  const groups = new Map<string, DirGroup<string>>();
  const mount = (m: string, found: { other: string; overlap: DirOverlap }[]) => {
    const joined = joinGroups(m, found, (o) => groups.get(o) ?? new DirGroup(groups.size + 100, o));
    if (joined) for (const x of [m, ...joined.moved, ...found.map((f) => f.other)]) groups.set(x, joined.group);
    return joined;
  };

  it('gives one path one number from any member, whichever came first, and moves the top up as one around them comes', () => {
    groups.clear();
    // sub first, then its parent (which holds it), then the parent again.
    assert.equal(mount('sub', []), null);
    mount('parent', [{ other: 'sub', overlap: { names: ['sub'], holds: true } }]);
    mount('again', [{ other: 'parent', overlap: { names: [], holds: false } }]);
    const g = groups.get('sub')!;
    assert.equal(groups.get('again'), g);
    assert.deepEqual([g.path('sub', ['f']), g.path('parent', ['sub', 'f']), g.path('again', [])], [['sub', 'f'], ['sub', 'f'], []]);
    const f = g.ino('sub', ['f']);
    assert.equal(g.ino('parent', ['sub', 'f']), f);
    assert.equal(g.ino('again', ['sub', 'f']), f);
    assert.notEqual(g.ino('again', ['f']), f);
    // A grandparent: the top moves up again, numbers given stay.
    mount('top', [{ other: 'again', overlap: { names: ['p'], holds: true } }]);
    assert.deepEqual(g.path('sub', ['f']), ['p', 'sub', 'f']);
    assert.equal(g.ino('top', ['p', 'sub', 'f']), f);
    // Moved: the number goes along, over what was there; removed: a new number next time.
    const other = g.ino('top', ['p', 'g']);
    g.moved('sub', ['f'], ['h']);
    assert.equal(g.ino('parent', ['sub', 'h']), f);
    g.moved('parent', ['sub', 'h'], ['g']);
    assert.equal(g.ino('top', ['p', 'g']), f);
    assert.notEqual(g.ino('top', ['p', 'g']), other);
    g.removed('again', ['g']);
    const fresh = g.ino('parent', ['g']);
    assert.ok(fresh !== f && fresh !== other);
    // Unmounted: no number for it; the others go on.
    g.leave('sub');
    assert.equal(g.ino('sub', ['x']), null);
    assert.equal(g.ino('parent', ['g']), fresh);
  });

  it('merges groups that the one around them reaches, the numbers of the later one made new', () => {
    groups.clear();
    // b and c, apart, each in a group of its own (numbers of their own); then a, which holds both.
    groups.set('b', new DirGroup(1, 'b', [[['x'], 5]], 10));
    groups.set('c', new DirGroup(2, 'c', [[['y'], 5]], 10));
    const joined = mount('a', [
      { other: 'b', overlap: { names: ['b'], holds: true } },
      { other: 'c', overlap: { names: ['deep', 'c'], holds: true } },
    ])!;
    const g = joined.group;
    assert.equal(g.id, 1);
    assert.deepEqual(joined.moved, ['c']);
    assert.deepEqual([g.path('a', []), g.path('b', []), g.path('c', [])], [[], ['b'], ['deep', 'c']]);
    // b's numbers stay; c's are new ones, none of b's.
    assert.equal(g.ino('a', ['b', 'x']), 5);
    const y = g.ino('c', ['y'])!;
    assert.ok(y >= 10);
    assert.equal(g.ino('a', ['deep', 'c', 'y']), y);
    assert.notEqual(g.ino('a', ['b']), g.ino('a', ['deep', 'c']));
    // A newcomer inside c, told by a member that came over.
    mount('cc', [{ other: 'c', overlap: { names: ['z'], holds: false } }]);
    assert.deepEqual(g.path('cc', ['w']), ['deep', 'c', 'z', 'w']);
  });

  it('puts a mount that lies above a member below the top where the top is above it', () => {
    groups.clear();
    groups.set('deep', new DirGroup(1, 'deep'));
    mount('top', [{ other: 'deep', overlap: { names: ['a', 'b'], holds: true } }]);
    mount('mid', [{ other: 'deep', overlap: { names: ['b'], holds: true } }]);
    const g = groups.get('deep')!;
    assert.deepEqual([g.path('top', []), g.path('mid', []), g.path('deep', [])], [[], ['a'], ['a', 'b']]);
    assert.equal(g.ino('mid', ['b', 'f']), g.ino('top', ['a', 'b', 'f']));
  });
});

describe("the page's directories, as it serves them", () => {
  it('mounts one at a time, each told how it lies to those served before it; a failed one and a forgotten one are not', async () => {
    const dirs = new ServedDirs();
    const a = handle();
    const told: string[] = [];
    let release!: () => void;
    const first = dirs.add(a, async (key, overlaps) => {
      told.push(`${key}: ${JSON.stringify(overlaps)}`);
      await new Promise<void>((r) => (release = r));
      return key;
    });
    // Started before the first is done: waits for it, and hears of it.
    const second = dirs.add(a, async (key, overlaps) => void told.push(`${key}: ${JSON.stringify(overlaps)}`));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(told.length, 1);
    release();
    assert.equal(await first, 1);
    await second;
    await assert.rejects(dirs.add(a, async () => Promise.reject(new Error('refused'))), /refused/);
    dirs.forget(1);
    await dirs.add(a, async (key, overlaps) => void told.push(`${key}: ${JSON.stringify(overlaps)}`));
    assert.deepEqual(told, ['1: []', '2: [{"key":1,"names":[],"holds":false}]', '4: [{"key":2,"names":[],"holds":false}]']);
  });
});
