// A process's events that reach the page before the answer to its spawn (H5Box.run): the kernel's pump runs on
// microtasks (Kernel.run), so the program's output, and its exit, can be on their way before its pid is.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { H5Box } from '../../src/api/h5box.ts';
import type { KernelLink } from '../../src/api/link.ts';
import type { ServiceEvent } from '../../src/kernel/service.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const out = (pid: number, fd: 1 | 2, text: string): ServiceEvent => ({ type: 'stdio', pid, fd, data: encoder.encode(text) });
const exit = (pid: number, code: number): ServiceEvent => ({ type: 'exit', pid, status: code << 8, limits: [] });

/** A box whose kernel the test plays: each spawn is answered with what `answer` resolves with; `emit` sends its events. */
function played(answer: (emit: (event: ServiceEvent) => void) => Promise<number>) {
  const listeners: ((event: ServiceEvent) => void)[] = [];
  const emit = (event: ServiceEvent): void => listeners.forEach((l) => l(event));
  const link: KernelLink = {
    call: async <T>(method: string) => (method === 'spawn' ? ((await answer(emit)) as T) : (undefined as T)),
    onEvent: (l) => void listeners.push(l),
    close: async () => {},
  };
  return { box: new H5Box(link), emit };
}

/** onStdout and onStderr as they are called, in order. */
function heard() {
  const seen: string[] = [];
  return { seen, onStdout: (d: Uint8Array) => seen.push(`out:${decoder.decode(d)}`), onStderr: (d: Uint8Array) => seen.push(`err:${decoder.decode(d)}`) };
}

describe('H5Box.run: events before the answer to spawn', () => {
  it('output that comes first reaches onStdout and onStderr, in the order written, ahead of what follows', async () => {
    const { box, emit } = played(async (emit) => (emit(out(7, 1, 'a')), emit(out(7, 2, 'b')), emit(out(7, 1, 'c')), 7));
    const { seen, ...on } = heard();
    const p = box.run('/bin/x', [], on);
    assert.equal(await p.started, 7);
    emit(out(7, 1, 'd'));
    emit(exit(7, 0));
    assert.equal(await p, 0);
    assert.deepEqual(seen, ['out:a', 'err:b', 'out:c', 'out:d']);
  });

  it('the exit too: the output before it, then the exit status', async () => {
    const { box } = played(async (emit) => (emit(out(7, 2, 'warn')), emit(out(7, 1, 'done')), emit(exit(7, 3)), 7));
    const { seen, ...on } = heard();
    assert.equal(await box.run('/bin/x', [], on), 3);
    assert.deepEqual(seen, ['err:warn', 'out:done']);
  });

  it('exec() gets all of it', async () => {
    const { box } = played(async (emit) => (emit(out(5, 1, 'hello\n')), emit(out(5, 2, 'oops\n')), emit(exit(5, 0)), 5));
    const r = await box.exec(['/bin/x']);
    assert.deepEqual([r.stdout, r.stderr, r.exitCode], ['hello\n', 'oops\n', 0]);
  });

  it('two at once, answered the other way round: each gets its own', async () => {
    let answerFirst!: () => void;
    const firstAnswered = new Promise<void>((resolve) => (answerFirst = resolve));
    let n = 0;
    const { box, emit } = played(async (emit) => {
      if (n++ === 0) {
        await firstAnswered;
        return 7;
      }
      emit(out(7, 1, 'seven'));
      emit(out(8, 1, 'eight'));
      emit(exit(8, 0));
      return 8;
    });
    const [a, b] = [heard(), heard()];
    const first = box.run('/bin/a', [], a);
    const second = box.run('/bin/b', [], b);
    assert.equal(await second, 0);
    answerFirst();
    await first.started;
    emit(exit(7, 0));
    assert.equal(await first, 0);
    assert.deepEqual([a.seen, b.seen], [['out:seven'], ['out:eight']]);
  });

  it('what no answer claims is not kept: a later process given the same pid hears none of it', async () => {
    let n = 0;
    const { box, emit } = played(async (emit) => (n++ === 0 ? (emit(out(9, 1, 'stale')), 7) : 9));
    const first = box.run('/bin/a');
    await first.started;
    emit(exit(7, 0));
    await first;
    const { seen, ...on } = heard();
    const second = box.run('/bin/b', [], on);
    assert.equal(await second.started, 9);
    emit(out(9, 1, 'fresh'));
    emit(exit(9, 0));
    assert.equal(await second, 0);
    assert.deepEqual(seen, ['out:fresh']);
  });
});
