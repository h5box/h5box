// The desktop's task manager against a real box under Node (docs/desktop.md 任务管理器): the display's calls it makes
// (openTasks, tasks, kill: kernel/display.ts, through the box's own link as the screen's are), with a page of the test's
// own attached as a desktop; a limit of the box's told to that page; how soon SIGTERM and SIGKILL end a process that
// spins in its own code; what one read of the processes costs with 50 of them.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { ToPage } from '../../src/display/screen.ts';
import type { TaskSample } from '../../src/display/tasks.ts';
import { bootH5Box, mountImage, type H5Box } from '../../src/node/index.ts';
import { rootfsImage } from './helpers.ts';

const code = (name: string) => (err: unknown): boolean => new RegExp(`^${name}(:|$)`).test(String((err as Error)?.message));
const until = async (cond: () => boolean | Promise<boolean>, what: string, ms = 10000): Promise<void> => {
  for (const end = performance.now() + ms; !(await cond()); await new Promise((r) => setTimeout(r, 2))) {
    if (performance.now() > end) assert.fail(`timed out: ${what}`);
  }
};
const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[xs.length >> 1];

describe("the desktop's task manager (display calls openTasks, tasks, kill), Node", () => {
  let box: H5Box;
  let page: MessageChannel;
  let painter: MessageChannel;
  const toPage: ToPage[] = [];
  /** A display call as the screen makes it: through the box's link to the kernel's service. */
  const call = (op: string, ...args: unknown[]): Promise<unknown> => (box as unknown as { link: { call(m: string, ...a: unknown[]): Promise<unknown> } }).link.call('display', op, ...args);
  const attach = (): Promise<unknown> => {
    page = new MessageChannel();
    painter = new MessageChannel();
    page.port1.onmessage = (ev) => toPage.push(ev.data as ToPage);
    painter.port1.onmessage = () => {};
    return call('attach', { page: page.port2, painter: painter.port2, width: 800, height: 600, scale: 1, visible: true, shell: { title: 30, border: 5, panel: 40 }, clipboard: false, desktop: true, lang: 'en' });
  };
  const detach = async (): Promise<void> => {
    await call('detach');
    page.port1.close();
    painter.port1.close();
  };
  const sample = (): Promise<TaskSample> => call('tasks') as Promise<TaskSample>;
  /** `spin until-int` (tests/programs/spin.c): a loop of its own code, no call into the kernel; once it is spinning. */
  const spinner = async () => {
    const p = box.run('/opt/tests/spin', ['until-int']);
    const pid = await p.started;
    await until(async () => ((await sample()).usage.processes.find((u) => u.pid === pid)?.userMs ?? 0) > 20, 'it spins');
    return { pid, exited: p.exited };
  };

  before(async () => {
    const booted = bootH5Box({ limits: { processes: 70 } });
    box = booted.box;
    await mountImage(booted.kernel, await rootfsImage(false));
    await box.display.enable();
  });
  after(async () => {
    await box.shutdown();
  });

  it("the calls are a desktop's: EPERM (EOPNOTSUPP to open it) while none is attached; kill takes a process and SIGTERM or SIGKILL alone", async () => {
    await assert.rejects(call('tasks'), code('EPERM'));
    await assert.rejects(call('kill', 2, 15), code('EPERM'));
    await assert.rejects(call('openTasks'), code('EOPNOTSUPP'));
    await attach();
    try {
      for (const args of [[0, 15], [-3, 15], [1.5, 15], ['2', 15], [2, 2], [2, 19], [2]]) await assert.rejects(call('kill', ...args), code('EINVAL'), JSON.stringify(args));
      await assert.rejects(call('kill', 99999, 15), code('ESRCH'));
      // init takes no signal: refused, not a success that did nothing.
      await assert.rejects(call('kill', 1, 9), code('EPERM'));
      // One at most: the same window again.
      const id = (await call('openTasks', 'Task Manager')) as number;
      assert.equal(await call('openTasks', 'Task Manager'), id);
      const ws = await box.display.windows();
      assert.deepEqual(ws.filter((w) => w.kind === 'tasks').map((w) => [w.id, w.title, w.pid]), [[id, 'Task Manager', 0]]);
      await box.display.close(id);
    } finally {
      await detach();
    }
    await assert.rejects(call('tasks'), code('EPERM'));
  });

  it('tasks: box.usage() and box.processes() at once; kill: SIGTERM and SIGKILL each end a process spinning in its own code, at once (measured)', async () => {
    await attach();
    try {
      const s = await sample();
      assert.deepEqual(Object.keys(s).sort(), ['processes', 'usage']);
      assert.ok(s.processes.some((p) => p.pid === 1 && p.comm === 'init'));
      assert.equal(s.usage.box.limits.processes, 70);
      const ms: Record<'TERM' | 'KILL', number[]> = { TERM: [], KILL: [] };
      for (let i = 0; i < 5; i++) {
        for (const [name, sig] of [['TERM', 15], ['KILL', 9]] as const) {
          const p = await spinner();
          const t0 = performance.now();
          await call('kill', p.pid, sig);
          const st = await p.exited;
          ms[name].push(performance.now() - t0);
          assert.equal(st.signal, sig);
        }
      }
      console.log(`# a process spinning in its own code: ended by SIGTERM in ${median(ms.TERM).toFixed(1)} ms (${ms.TERM.map((x) => x.toFixed(1)).join(', ')}), by SIGKILL in ${median(ms.KILL).toFixed(1)} ms (${ms.KILL.map((x) => x.toFixed(1)).join(', ')})`);
      for (const x of [...ms.TERM, ...ms.KILL]) assert.ok(x < 1000, `${x} ms`);
      await assert.rejects(call('kill', (await spinner().then(async (p) => (await call('kill', p.pid, 9), await p.exited, p))).pid, 15), code('ESRCH'));
    } finally {
      await detach();
    }
  });

  it('one read of 50 processes and what they use costs little (measured)', async () => {
    await attach();
    const sleepers = Array.from({ length: 50 }, () => box.run('/bin/sleep', ['100']));
    try {
      await Promise.all(sleepers.map((p) => p.started));
      await until(async () => (await sample()).usage.processes.length >= 51, '50 sleepers');
      const ms: number[] = [];
      for (let i = 0; i < 30; i++) {
        const t0 = performance.now();
        await sample();
        ms.push(performance.now() - t0);
      }
      console.log(`# tasks with ${(await sample()).usage.processes.length} processes: ${median(ms).toFixed(2)} ms (median of 30; ${Math.min(...ms).toFixed(2)}–${Math.max(...ms).toFixed(2)})`);
      assert.ok(median(ms) < 50, `${median(ms)} ms`);
    } finally {
      for (const p of sleepers) if (p.pid) await box.kill(p.pid, 9).catch(() => {});
      await Promise.all(sleepers.map((p) => p.exited));
      await detach();
    }
  });

  it("a limit of the box's that takes effect is told to the desktop (kind); a command's own is not", async () => {
    const limits = (): string[] => toPage.flatMap((m) => (m.type === 'limit' ? [m.kind] : []));
    toPage.length = 0;
    // A command's own limit: its fork refused (EAGAIN), the embedder told, the desktop not.
    await attach();
    try {
      const r = await box.exec(['/bin/sh', '-c', 'sleep 0 & sleep 0 & wait'], { limits: { tasks: 1 } });
      assert.ok(r.limitsHit?.some((h) => h.scope === 'command'), JSON.stringify(r.limitsHit));
      // The box's: more processes than it takes.
      const many = Array.from({ length: 75 }, () => box.run('/bin/sleep', ['100']));
      await Promise.allSettled(many.map((p) => p.started));
      await until(() => limits().length > 0, 'the limit told');
      assert.deepEqual(limits(), ['processes']);
      for (const p of many) if (p.pid) await box.kill(p.pid, 9).catch(() => {});
      await Promise.allSettled(many.map((p) => p.exited));
    } finally {
      await detach();
    }
  });
});
