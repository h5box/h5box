// A small JavaScript executable for jsexe.test.ts (bundled there with
// esbuild): exercises a process without a linear memory, and the kernel calls
// made for such processes (spawn, wait_events), without the Node.js runtime.

import { AT_FDCWD, EPOLL_CLOEXEC, O_CLOEXEC } from '../../src/shared/abi.ts';
import { K } from '../../src/shared/kcalls.ts';
import type { ScriptContext } from '../../src/runtime/script.ts';
import { Sys } from '../../src/nodejs/sys.ts';
import { hostNow } from '../../src/shared/channel.ts';

declare const $h5box: ScriptContext;

const sys = new Sys($h5box.channel, $h5box.doorbell, $h5box.waitAsync, hostNow);
const say = (s: string): void => {
  sys.call(K.write, 1, new TextEncoder().encode(`${s}\n`));
};
const spawn = (path: string, argv: string[], fds: number[], extra: Record<string, unknown> = {}): number =>
  sys.n(K.spawn, { path, argv, env: ['PATH=/bin'], cwd: null, fds, pgid: -1, setsid: false, uid: -1, gid: -1, ...extra });
/** Everything readable from `fd` until end of file. */
const drain = (fd: number): string => {
  let out = '';
  for (;;) {
    const d = sys.call(K.read, fd, 4096);
    if (!(d instanceof Uint8Array) || d.length === 0) return out;
    out += new TextDecoder().decode(d);
  }
};

async function main(): Promise<void> {
  const mode = $h5box.argv[1];
  if (mode === 'data') {
    say(JSON.stringify($h5box.data));
    sys.call(K.exit_group, 0);
  }
  if (mode === 'args') {
    const ids = sys.call(K.getids) as { pid: number };
    say(`${JSON.stringify($h5box.argv)} ${ids.pid === $h5box.pid}`);
    sys.call(K.exit_group, 7);
  }
  if (mode === 'spawn') {
    // The child's stdout is a pipe; everything else is closed.
    const [r, w] = sys.call(K.pipe2, O_CLOEXEC) as number[];
    const pid = spawn('/bin/echo', ['echo', 'from', 'child'], [-1, w, -1]);
    sys.call(K.close, w);
    say(`echo: ${drain(r).trim()}`);
    const st = sys.call(K.wait4, pid, 0) as { pid: number; status: number };
    say(`waited ${st.pid === pid} status ${st.status}`);
    // A working directory, a new process group, a missing program.
    const [r2, w2] = sys.call(K.pipe2, O_CLOEXEC) as number[];
    const pid2 = spawn('/bin/sh', ['sh', '-c', 'pwd; read x'], [-1, w2, w2], { cwd: '/tmp', pgid: 0 });
    sys.call(K.close, w2);
    say(`cwd: ${drain(r2).split('\n')[0]}`);
    say(`own group: ${sys.n(K.getpgid, pid2) === pid2} ${sys.n(K.getpgid, pid2) !== sys.n(K.getpgid, 0)}`);
    sys.call(K.kill, pid2, 9);
    sys.call(K.wait4, pid2, 0);
    say(`missing: ${spawn('/bin/nope', ['nope'], [])}`);
    say(`bad request: ${sys.n(K.spawn, { path: 1 })}`);
    sys.call(K.exit_group, 0);
  }
  if (mode === 'wait') {
    // An idle wait (no descriptors, no timeout) that a synchronous call cancels: still waiting when the timer
    // fires, over once the call is made. (Not timed: a timer of Node's fires before performance.now() has moved
    // that far, by up to a millisecond and by more after blocking work.)
    const ep = sys.n(K.epoll_create, EPOLL_CLOEXEC);
    let over = false;
    const waiting = sys.waitEvents(ep, 16, -1).finally(() => (over = true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const waited = !over;
    const cwd = sys.call(K.getcwd);
    const events = await waiting;
    say(`cancelled with ${JSON.stringify(events)} ${waited ? 'by' : 'before'} the call, then ${cwd}`);
    // A wait that times out, and one that a signal interrupts.
    say(`timeout: ${JSON.stringify(await sys.waitEvents(ep, 16, 50))}`);
    // Any synchronous call would cancel the wait: the signal comes from a child started before it.
    sys.call(K.sigaction, 10, { handler: 1, flags: 0, mask: 0n, restorer: 0 });
    spawn('/bin/sh', ['sh', '-c', `sleep 1; kill -10 ${$h5box.pid}`], [-1, -1, -1]);
    say(`signal: ${await sys.waitEvents(ep, 16, -1)}`);
    sys.call(K.exit_group, sys.n(K.faccessat, AT_FDCWD, '/proc/self', 0, 0) === 0 ? 0 : 1);
  }
}

void main();
