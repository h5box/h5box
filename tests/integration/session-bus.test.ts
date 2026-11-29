// The box's session bus and its file chooser portal (docs/display.md 会话总线与 portal) in a box under Node, with the
// embedder's side as the kernel's service gives it (display calls watchFileAsks, fileAnswer; a page of the test's own
// attached and detached). Clients in the box: a Python script that speaks the protocol raw (ours: open, save, folder,
// several, filters, cancel, Close, the page going, no page, no one to ask, malformed input), and one that is not ours:
// the research's portal-demo (rfd 0.17.2 through libdbus, zbus 5.19.0; prototypes/portal-chooser/demo), a WALI
// program not in the repository: H5BOX_PORTAL_DEMO names it, else demo/apps/portal-demo.wasm; without it, skipped.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Bus, LIMITS } from '../../src/display/bus.ts';
import { HostUnixConnection } from '../../src/kernel/net/unix-host.ts';
import type { FileAskEvent } from '../../src/display/portal.ts';
import { displayCall } from '../../src/kernel/display.ts';
import { dropStorage } from '../../src/kernel/service.ts';
import { bootH5Box, mountImage, type H5Box, type Kernel } from '../../src/node/index.ts';
import { APPS_DIR, hasApp, rootfsImage } from './helpers.ts';
import { DBUS_CLIENT_PY } from './session-bus-cases.ts';

const python = hasApp('python3') && existsSync(join(APPS_DIR, 'python3-lib.tar.gz'));
const DEMO = process.env.H5BOX_PORTAL_DEMO ?? join(APPS_DIR, 'portal-demo.wasm');
const demo = existsSync(DEMO);


const until = async <T>(cond: () => T | undefined | null | false, what: string, ms = 30000): Promise<T> => {
  for (const end = performance.now() + ms; ; await new Promise((r) => setTimeout(r, 10))) {
    const v = cond();
    if (v) return v;
    if (performance.now() > end) assert.fail(`timed out: ${what}`);
  }
};

/**
 * A box under Node with the display enabled (before the tests of the describe that calls this; `prepare` first) and the
 * embedder's side of the portal as the kernel's service gives it: display calls, a page of the test's own, events.
 */
function boxWithBus(prepare?: (kernel: Kernel) => void) {
  let box: H5Box;
  let kernel: Kernel;
  const logs: string[] = [];
  const events: FileAskEvent[] = [];
  let page: MessageChannel | null = null;
  let painter: MessageChannel | null = null;
  const call = (op: string, ...args: unknown[]): Promise<unknown> => displayCall(kernel, op, args, (e) => events.push(e as FileAskEvent), dropStorage(kernel));
  const attach = (): Promise<unknown> => {
    page = new MessageChannel();
    painter = new MessageChannel();
    page.port1.onmessage = () => {};
    painter.port1.onmessage = () => {};
    return call('attach', { page: page.port2, painter: painter.port2, width: 800, height: 600, scale: 1, visible: true, shell: null, clipboard: false });
  };
  const detach = async (): Promise<void> => {
    await call('detach');
    page?.port1.close();
    painter?.port1.close();
  };
  /** Runs `argv` in the box: its output, as it comes, and its end. */
  const run = (path: string, argv: string[]) => {
    let out = '';
    const proc = box.run(path, argv, { onStdout: (d) => (out += new TextDecoder().decode(d)), onStderr: (d) => (out += new TextDecoder().decode(d)) });
    return {
      get out() {
        return out;
      },
      done: proc.then(() => out),
    };
  };
  const py = (...args: string[]) => run('/usr/bin/python3', ['/tmp/dbus.py', 'request', ...args]);
  const asks = () => events.filter((e): e is Extract<FileAskEvent, { type: 'fileAsk' }> => e.type === 'fileAsk');
  before(async () => {
    ({ box, kernel } = bootH5Box({ log: (level, message) => logs.push(`[${level}] ${message}`) }));
    await mountImage(kernel, await rootfsImage());
    await box.writeFile('/tmp/dbus.py', DBUS_CLIENT_PY);
    if (demo) await box.writeFile('/usr/bin/portal-demo', readFileSync(DEMO), { mode: 0o755 });
    prepare?.(kernel);
    await box.display.enable();
  });
  after(() => {
    // A page left attached holds its ports open (and Node with them).
    page?.port1.close();
    painter?.port1.close();
    return box?.shutdown();
  });
  /** What the latest process of `argv0` waits in: each thread's kernel call. */
  const waitsIn = async (argv0: string): Promise<string> => {
    const p = (await box.processes()).filter((p) => p.argv[0]?.endsWith(argv0) && p.state !== 'zombie').at(-1);
    return p ? `process ${p.pid}: ${p.threads.map((t) => t.call ?? 'running').join(', ')}` : 'no such process';
  };
  return { logs, events, call, attach, detach, run, py, asks, waitsIn };
}

const skip = !python && 'demo/apps has no python3 (npm run regress fetches it)';

describe('the session bus with clients in the box (Node)', { skip }, () => {
  const { logs, events, call, attach, detach, run, py, asks } = boxWithBus();
  /** The next ask, answered with `reply` (after `wait` ms). */
  const answerNext = async (reply: unknown, wait = 0): Promise<Extract<FileAskEvent, { type: 'fileAsk' }>> => {
    const n = answered++;
    const ask = await until(() => asks()[n], `ask ${n + 1}`);
    if (wait) await new Promise((r) => setTimeout(r, wait));
    await call('fileAnswer', ask.ask, reply);
    return ask;
  };
  let answered = 0;

  it('no page: no portal, known at once; a page and no one to ask: 2 at once', async () => {
    const none = await py().done;
    assert.match(none, /^error org\.freedesktop\.DBus\.Error\.ServiceUnknown in \d+ ms \(\d+ ms from connecting\)\n$/);
    console.log(`no page: ${none.trim()}`);
    await attach();
    const nobody = await py().done;
    assert.match(nobody, /^asked\n\d+ ms after the handle, in its read: False\nresponse 2 \{\} in \d+ ms\n$/);
    console.log(`no one to ask: ${nobody.trim().split('\n').slice(1).join('; ')}`);
  });

  it('asked and answered: open with filters, several, a folder, a save, a cancel', async () => {
    await call('watchFileAsks', true);
    const p = py('filters', 'current=1', 'folder=/tmp');
    const ask = await answerNext({ paths: ['/tmp/a b.txt'], filter: 0 });
    assert.deepEqual({ ...ask, ask: 0, pid: 0 }, {
      type: 'fileAsk', ask: 0, pid: 0, app: 'python3', window: null, kind: 'open', multiple: false, title: 'Pick', acceptLabel: '',
      filters: [{ name: 'Text', patterns: ['*.txt'], mimes: ['text/plain'] }, { name: 'All', patterns: ['*'], mimes: [] }], currentFilter: 1, currentName: '', currentFolder: '/tmp',
    });
    assert.match(await p.done, /^asked\n\d+ ms after the handle, in its read: False\nresponse 0 \{"current_filter": \["Text", \[\[0, "\*\.txt"\], \[1, "text\/plain"\]\]\], "uris": \["file:\/\/\/tmp\/a%20b\.txt"\]\} in \d+ ms\n$/);
    const many = py('multiple');
    assert.equal((await answerNext({ paths: ['/a', '/b'] })).multiple, true);
    assert.match(await many.done, /response 0 \{"uris": \["file:\/\/\/a", "file:\/\/\/b"\]\}/);
    const folder = py('directory');
    assert.equal((await answerNext({ paths: ['/root'] })).kind, 'folder');
    assert.match(await folder.done, /response 0 \{"uris": \["file:\/\/\/root"\]\}/);
    const save = py('method=SaveFile', 'name=out.txt');
    const s = await answerNext({ paths: ['/root/out.txt'] });
    assert.deepEqual([s.kind, s.currentName], ['save', 'out.txt']);
    assert.match(await save.done, /response 0 \{"uris": \["file:\/\/\/root\/out\.txt"\]\}/);
    const cancel = py();
    await answerNext({ cancel: true });
    assert.match(await cancel.done, /response 1 \{\}/);
    // An answer that is none (a relative path): a cancel, and a line in the kernel's log.
    const wrong = py();
    await answerNext({ paths: ['rel'] });
    assert.match(await wrong.done, /response 1 \{\}/);
    assert.ok(logs.some((l) => /portal: the answer to file ask \d+ is taken as a cancel/.test(l)));
  });

  it('the Response: after the handle is read (not in its read), with the rule a client adds later, RULE_WAIT_MS after without one', async () => {
    const ms = (out: string, re: RegExp): number => Number(re.exec(out)?.[1] ?? NaN);
    const before = py();
    await answerNext({ cancel: true });
    const a = await before.done;
    assert.match(a, /^asked\n\d+ ms after the handle, in its read: False\nresponse 1/);
    const later = py('rule=after:300');
    await answerNext({ cancel: true });
    const b = await later.done;
    assert.match(b, /^asked\nrule after:300: \d+ ms after the handle, after the rule: True\nresponse 1/);
    assert.ok(ms(b, /(\d+) ms after/) >= 300, b);
    const never = py('rule=never');
    await answerNext({ cancel: true });
    const c = await never.done;
    assert.match(c, /^asked\nrule never: \d+ ms after the handle, after the rule: True\nresponse 1/);
    assert.ok(ms(c, /(\d+) ms after/) >= 450 && ms(c, /(\d+) ms after/) < 2000, c);
    console.log(`Response after the handle: rule first ${ms(a, /(\d+) ms after/)} ms; rule 300 ms later ${ms(b, /(\d+) ms after/)} ms; no rule ${ms(c, /(\d+) ms after/)} ms`);
  });

  it('Close voids the question; the page going answers 2 to the one waiting', async () => {
    const closing = py('close=300');
    const ask = await until(() => asks()[answered], 'the ask to close');
    answered++;
    assert.match(await closing.done, /^asked\nclosed: ok\nno Response: True\n$/);
    assert.ok(events.some((e) => e.type === 'fileAskGone' && e.ask === ask.ask));
    const waiting = py();
    await until(() => asks()[answered], 'the ask before detach');
    answered++;
    await detach();
    assert.match(await waiting.done, /response 2 \{\}/);
    assert.match(await py().done, /ServiceUnknown/);
  });

  it('malformed input closes that connection alone', async () => {
    const out = await run('/usr/bin/python3', ['/tmp/dbus.py', 'malformed']).done;
    assert.equal(out, `closed after b''\nclosed after b'OK'\nclosed after b''\nthe other: True\nits user: 0\n`);
    assert.match(logs.join('\n'), /bus: process \d+: the first byte is not NUL: its connection is closed/);
  });

  it('connections that do not read: what waits on the bus stays within its bound, the writer goes on', async () => {
    // The review's case made small: 16 connections that do not read, each sent 6 calls of 128 KiB (past the 256 KiB a
    // socket holds); the bus's bounds 1 MiB a connection, 4 MiB in all.
    const saved = { ...LIMITS };
    Object.assign(LIMITS, { queued: 1 << 20, allQueued: 4 << 20 });
    const proto = Bus.prototype as unknown as { write(this: Bus, ...a: unknown[]): void };
    const write = proto.write;
    let most = 0;
    proto.write = function (...a) {
      write.apply(this, a);
      most = Math.max(most, this.queued);
    };
    try {
      // The kernel's sends to the connections the bus closes end at once (EPIPE), their bytes let go, while the
      // process still holds those connections open (HOLD ms).
      const sending = new Map<HostUnixConnection, number>();
      const closed = new Set<HostUnixConnection>();
      const host = HostUnixConnection.prototype;
      const send = host.send;
      const close = host.close;
      host.send = function (...a) {
        sending.set(this, (sending.get(this) ?? 0) + 1);
        return send.apply(this, a).finally(() => sending.set(this, sending.get(this)! - 1));
      };
      host.close = function () {
        closed.add(this);
        return close.call(this);
      };
      const mb = (): number => Math.round(process.memoryUsage().arrayBuffers / 1e6);
      const before = mb();
      try {
        const flood = run('/usr/bin/python3', ['/tmp/dbus.py', 'flood', '16', '6', String(128 << 10), '20000']);
        await until(() => flood.out === 'flooded\nthe writer: True\n', 'the flood');
        assert.ok(most > 0 && most <= LIMITS.allQueued, `at most ${most} bytes waited`);
        assert.match(logs.join('\n'), /bus: process \d+ \(:1\.\d+\) does not read what it is sent \(it has the most of the \d+ bytes not read on the bus/);
        const waiting = (): number => [...closed].reduce((n, c) => n + (sending.get(c) ?? 0), 0);
        assert.ok(closed.size > 0);
        await until(() => waiting() === 0, `the sends to the ${closed.size} connections closed, still ${waiting()}`, 5000);
        console.log(`flood: at most ${most} bytes waited on the bus; ${closed.size} connections closed, no send to them waits; arrayBuffers ${before} MB before, ${mb()} MB with them held open`);
        await flood.done;
      } finally {
        host.send = send;
        host.close = close;
      }
    } finally {
      proto.write = write;
      Object.assign(LIMITS, saved);
    }
  });

  it("a client that is not ours: rfd through libdbus, zbus (portal-demo)", { skip: !demo && `no ${DEMO} (the research's WALI program, built on the workstation: set H5BOX_PORTAL_DEMO, or put it in the next package)` }, async () => {
    const demoRun = (...args: string[]) => run('/usr/bin/portal-demo', args).done;
    // No page: rfd gets None (no zenity either), the probe says no portal, zbus's save gets ServiceUnknown.
    const headless = [await demoRun('open'), await demoRun('probe'), await demoRun('craft-save')];
    console.log(`portal-demo, no page:\n${headless.join('')}`);
    assert.match(headless[0], /^open: None in \d+ ms/m);
    assert.match(headless[1], /^probe: Some\(false\)/m);
    assert.match(headless[2], /ServiceUnknown/);
    await attach();
    await call('watchFileAsks', false);
    const nobody = await demoRun('open');
    console.log(`portal-demo, no one to ask:\n${nobody}`);
    assert.match(nobody, /^open: None in \d+ ms/m);
    await call('watchFileAsks', true);
    const lines: string[] = [];
    const answers: [string[], unknown][] = [
      [['open'], { paths: ['/tmp/a b.txt'] }],
      [['open-many'], { paths: ['/tmp/x.md', '/tmp/y.txt'] }],
      [['folder'], { paths: ['/tmp'] }],
      [['save'], { paths: ['/tmp/out.txt'] }],
      [['save'], { cancel: true }],
      [['craft-save'], { paths: ['/tmp/craft.txt'], filter: 0 }],
    ];
    for (const [args, reply] of answers) {
      const out = run('/usr/bin/portal-demo', args);
      await answerNext(reply, 400);
      lines.push(await out.done);
    }
    lines.push(await demoRun('probe'));
    const closing = run('/usr/bin/portal-demo', ['craft-save', '--close-after', '100']);
    const ask = await until(() => asks()[answered], 'the craft-save to close');
    answered++;
    lines.push(await closing.done);
    console.log(`portal-demo, answered:\n${lines.join('')}`);
    assert.match(lines[0], /^open: Some\("\/tmp\/a b\.txt"\)/);
    assert.match(lines[1], /^open-many: Some\(\["\/tmp\/x\.md", "\/tmp\/y\.txt"\]\)/);
    assert.match(lines[2], /^folder: Some\("\/tmp"\)/);
    assert.match(lines[3], /^save: Some\("\/tmp\/out\.txt"\)/);
    assert.match(lines[4], /^save: None/);
    assert.match(lines[5], /^craft-save: response 0 uris=Some\(\["file:\/\/\/tmp\/craft\.txt"\]\) filter=Some\(\("Text", \[\(0, "\*\.txt"\)\]\)\)/m);
    assert.match(lines[6], /^probe: Some\(true\)/m);
    assert.match(lines[7], /^craft-save: closed after \d+ ms/m);
    assert.ok(events.some((e) => e.type === 'fileAskGone' && e.ask === ask.ask));
    // The page goes while one waits: rfd gets None.
    const waiting = run('/usr/bin/portal-demo', ['open']);
    await until(() => asks()[answered], 'the open before detach');
    answered++;
    await detach();
    const left = await waiting.done;
    console.log(`portal-demo, the page went:\n${left}`);
    assert.match(left, /^open: None/m);
  });
});

// The review's hang (11-29): rfd 0.17 (libdbus) waited for ever on a Response that came in the read of its handle.
describe('a client that is not ours, 20 times over: rfd never waits for ever (portal-demo)', { skip: !demo && `no ${DEMO} (set H5BOX_PORTAL_DEMO)` }, () => {
  const { call, attach, run, asks, waitsIn } = boxWithBus();
  const HANG_MS = 5000;

  it('20 opens with no one to ask, 20 answered at once', async () => {
    await attach();
    const hung: string[] = [];
    const times: number[] = [];
    let answered = 0;
    for (const answer of [false, true]) {
      await call('watchFileAsks', answer);
      for (let i = 1; i <= 20; i++) {
        const t = performance.now();
        const p = run('/usr/bin/portal-demo', ['open']);
        if (answer) {
          const ask = await until(() => asks()[answered], `the ask of open ${i}`, HANG_MS);
          answered++;
          await call('fileAnswer', ask.ask, { paths: ['/tmp/x.txt'] });
        }
        const out = await Promise.race([p.done, new Promise<null>((r) => setTimeout(() => r(null), HANG_MS))]);
        if (out === null) hung.push(`${answer ? 'answered' : 'no one to ask'}, open ${i}: no end in ${HANG_MS} ms; it waits in ${await waitsIn('portal-demo')}`);
        else {
          assert.match(out, answer ? /^open: Some\("\/tmp\/x\.txt"\)/m : /^open: None/m);
          times.push(Math.round(performance.now() - t));
        }
      }
    }
    console.log(`portal-demo open, 40 times: hung ${hung.length}; ms ${times.join(' ')}`);
    assert.deepEqual(hung, []);
  });
});

// The bus is loaded (Platform.loadBus: display.bus.js in the browser) when the first process connects, not before:
// what the display was told by then (a page attached, a handler of the questions) holds for the first client. A load
// that fails closes the connections that waited for it, logged, and the next connection tries again.
describe('the session bus loaded when the first process connects (Node)', { skip }, () => {
  let loads = 0;
  let fail = true;
  const { logs, events, call, attach, py, asks } = boxWithBus((kernel) => {
    const load = kernel.platform.loadBus!;
    kernel.platform.loadBus = () => {
      loads++;
      if (!fail) return load();
      fail = false;
      return Promise.reject(new Error('a load that fails (the test)'));
    };
  });

  it('not loaded with the display, a page or a handler; a load that fails closes the connection and the next tries again', async () => {
    await attach();
    await call('watchFileAsks', true);
    assert.equal(loads, 0);
    assert.match(await py().done, /EOFError: the bus closed the connection|BrokenPipeError|ConnectionResetError/);
    assert.equal(loads, 1);
    assert.ok(logs.some((l) => /bus: display\.bus\.js could not be loaded: Error: a load that fails \(the test\)/.test(l)), logs.join('\n'));
    // The next connection: loaded, the page's portal on the bus and the handler asked, for the first client.
    const p = py();
    const ask = await until(() => asks()[0], 'the first ask');
    await call('fileAnswer', ask.ask, { paths: ['/tmp/x'] });
    assert.match(await p.done, /^asked\n\d+ ms after the handle, in its read: False\nresponse 0 \{"uris": \["file:\/\/\/tmp\/x"\]\} in \d+ ms\n$/);
    assert.equal(loads, 2);
    const again = py();
    await call('fileAnswer', (await until(() => asks()[1], 'the second ask')).ask, { cancel: true });
    assert.match(await again.done, /response 1/);
    assert.equal(loads, 2, 'loaded once');
    assert.equal(events.filter((e) => e.type === 'fileAskGone').length, 0);
  });
});
