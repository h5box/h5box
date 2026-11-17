// The audit record's buffer and the embedder's events (src/kernel/audit.ts),
// without a kernel running: eviction by count and by bytes, what a read says
// was dropped, the kernel's own types refused to note(), where a note came
// from, and the kernel's marks.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Audit, KERNEL_TYPES, type AuditOptions } from '../../src/kernel/audit.ts';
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
