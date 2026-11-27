// window.h5box of an application package's page (docs/app-packages.md 第 5 步), without a browser: the messages
// (shared/app-api.ts) and their checks; the page's side (portal/app.ts): a call over a MessageChannel to the parent
// window, a failure as an H5BoxError, large files in pieces; the screen's side (display/webwin.ts takeAppCall()): only
// from a web window's iframe, of the screen's origin and a package's portal, with a port, else EPERM or nothing.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { APP_CALL, appCall as screenCall, appFailure, FILE_CHUNK, FILE_OPS, type AppCall, type AppReply } from '../../src/shared/app-api.ts';
import { appCall, H5BoxError, pageFiles } from '../../src/portal/app.ts';
import { refuseFrameCall } from '../../src/portal/app-stub.ts';
import { isPackage, takeAppCall } from '../../src/display/webwin.ts';
import { KError, E } from '../../src/shared/errno.ts';

const ORIGIN = 'http://127.0.0.1:8080';
const PKG = `${ORIGIN}/__portal__/b1/app/org.h5box.files/index.html`;
const LINK = `${ORIGIN}/__portal__/b1/8123/index.html`;

describe('the messages (shared/app-api.ts)', () => {
  it('appCall() takes a call of a known op with at most three arguments, and nothing else', () => {
    assert.deepEqual(screenCall({ type: APP_CALL, op: 'list', args: ['/root'] }), { type: APP_CALL, op: 'list', args: ['/root'] });
    for (const op of FILE_OPS) assert.ok(screenCall({ type: APP_CALL, op, args: [] }), op);
    for (const bad of [null, undefined, 'list', 1, {}, { type: 'other', op: 'list', args: [] }, { type: APP_CALL, op: 'run', args: [] }, { type: APP_CALL, op: 'blob', args: [] }, { type: APP_CALL, op: 'toString', args: [] }, { type: APP_CALL, op: 'list' }, { type: APP_CALL, op: 'list', args: 'x' }, { type: APP_CALL, op: 'list', args: [1, 2, 3, 4] }]) {
      assert.equal(screenCall(bad), null, JSON.stringify(bad));
    }
    // What else a message has stays out.
    assert.deepEqual(screenCall({ type: APP_CALL, op: 'stat', args: ['/'], extra: 1 }), { type: APP_CALL, op: 'stat', args: ['/'] });
  });

  it("appFailure(): the kernel's errno and name, EIO where there is none", () => {
    assert.deepEqual(appFailure(new KError(E.NOENT, '/x')), { ok: false, code: 'ENOENT', errno: 2, message: 'ENOENT: /x' });
    assert.deepEqual(appFailure(Object.assign(new Error('EROFS: /mnt/d'), { code: 'EROFS', errno: 30 })), { ok: false, code: 'EROFS', errno: 30, message: 'EROFS: /mnt/d' });
    assert.deepEqual(appFailure(new Error('boom')), { ok: false, code: 'EIO', errno: 5, message: 'boom' });
    assert.deepEqual(appFailure(Object.assign(new Error('x'), { code: 'not a name', errno: 13 })), { ok: false, code: 'EACCES', errno: 13, message: 'x' });
    assert.deepEqual(appFailure('text'), { ok: false, code: 'EIO', errno: 5, message: 'text' });
  });
});

describe("the page's side (portal/app.ts)", () => {
  (globalThis as { location?: { origin: string } }).location ??= { origin: ORIGIN };

  /** A parent window whose screen answers each call with `answer`; the calls and target origins it got. */
  function parent(answer: (call: AppCall) => AppReply) {
    const got: { call: AppCall; origin: string }[] = [];
    const win = {
      postMessage(call: AppCall, origin: string, [port]: MessagePort[]) {
        got.push({ call, origin });
        port.postMessage(answer(call));
      },
    };
    return { win: win as unknown as Window, got };
  }

  it('posts the call with a port to its parent, at its own origin, and resolves with the value', async () => {
    const p = parent((c) => ({ ok: true, value: [c.op, ...c.args] }));
    assert.deepEqual(await appCall(p.win, 'stat', ['/root']), ['stat', '/root']);
    assert.deepEqual(p.got, [{ call: { type: APP_CALL, op: 'stat', args: ['/root'] }, origin: ORIGIN }]);
  });

  it('a failure is an H5BoxError with its name and errno; no parent window, EOPNOTSUPP', async () => {
    const p = parent(() => ({ ok: false, code: 'ENOENT', errno: 2, message: 'ENOENT: /nope' }));
    await assert.rejects(appCall(p.win, 'stat', ['/nope']), (err: unknown) => err instanceof H5BoxError && err.code === 'ENOENT' && err.errno === 2 && err.message === 'ENOENT: /nope');
    await assert.rejects(appCall(null, 'list', ['/']), { code: 'EOPNOTSUPP', errno: 95 });
  });

  it("a frame of a package's page calls that page, which answers EOPNOTSUPP (refuseFrameCall), and leaves alone what is no call", async () => {
    const page = { postMessage: (data: unknown, _origin: string, ports: MessagePort[]) => refuseFrameCall({ data, ports } as unknown as MessageEvent) };
    await assert.rejects(appCall(page as unknown as Window, 'list', ['/']), (err: unknown) => err instanceof H5BoxError && err.code === 'EOPNOTSUPP' && err.errno === 95);
    const { port1, port2 } = new MessageChannel();
    let answered = false;
    port1.onmessage = () => (answered = true);
    refuseFrameCall({ data: { type: 'other' }, ports: [port2] } as unknown as MessageEvent);
    refuseFrameCall({ data: { type: APP_CALL, op: 'list', args: ['/'] }, ports: [] } as unknown as MessageEvent);
    await new Promise((r) => setTimeout(r, 20));
    port1.close();
    assert.equal(answered, false);
  });

  /** window.h5box.files over a box of one file, `/f` (its bytes), noting each call. */
  function oneFile(size: number) {
    let file = new Uint8Array(size).map((_, i) => i % 251);
    const calls: string[] = [];
    const files = pageFiles(async (op, args) => {
      if (op === 'read') {
        const { offset = 0, length } = args[1] as { offset?: number; length: number };
        assert.ok(length <= FILE_CHUNK, 'a piece at most');
        calls.push(`read ${offset}+${length}`);
        return file.slice(offset, offset + length);
      }
      if (op === 'write') {
        const [, data, { append, exclusive }] = args as [string, Uint8Array, { append: boolean; exclusive?: boolean }];
        assert.ok(data instanceof Uint8Array && data.byteLength <= FILE_CHUNK, 'a piece at most');
        calls.push(`write ${data.byteLength}${append ? ' append' : ''}${exclusive ? ' exclusive' : ''}`);
        const next = new Uint8Array((append ? file.byteLength : 0) + data.byteLength);
        if (append) next.set(file);
        next.set(data, append ? file.byteLength : 0);
        file = next;
        return undefined;
      }
      calls.push(`${op} ${JSON.stringify(args)}`);
      return op === 'list' ? [] : undefined;
    });
    return { files, calls, bytes: () => file };
  }

  it('read() and blob() ask for a piece at a time until a short one; read() with a length takes what it asks', async () => {
    const big = FILE_CHUNK * 2 + 5;
    const f = oneFile(big);
    const all = await f.files.read('/f');
    assert.equal(all.byteLength, big);
    assert.deepEqual(all, f.bytes());
    assert.deepEqual(f.calls, [`read 0+${FILE_CHUNK}`, `read ${FILE_CHUNK}+${FILE_CHUNK}`, `read ${FILE_CHUNK * 2}+${FILE_CHUNK}`]);
    f.calls.length = 0;
    assert.deepEqual(await f.files.read('/f', { offset: 10, length: 20 }), f.bytes().slice(10, 30));
    assert.deepEqual(f.calls, ['read 10+20']);
    f.calls.length = 0;
    const blob = await f.files.blob('/f', { type: 'image/png' });
    assert.equal(blob.type, 'image/png');
    assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), f.bytes());
    assert.equal(f.calls.length, 3);
    // A file of a piece exactly: one more call finds its end.
    const exact = oneFile(FILE_CHUNK);
    assert.equal((await exact.files.read('/f')).byteLength, FILE_CHUNK);
    assert.deepEqual(exact.calls, [`read 0+${FILE_CHUNK}`, `read ${FILE_CHUNK}+${FILE_CHUNK}`]);
    // An empty one: one call.
    const empty = oneFile(0);
    assert.equal((await empty.files.read('/f')).byteLength, 0);
    assert.equal(empty.calls.length, 1);
  });

  it('write() sends a piece at a time (the first truncates, the rest append), of a string, bytes, an ArrayBuffer or a Blob', async () => {
    const f = oneFile(3);
    const data = new Uint8Array(FILE_CHUNK + 7).map((_, i) => (i * 7) % 256);
    await f.files.write('/f', data);
    assert.deepEqual(f.calls, [`write ${FILE_CHUNK}`, 'write 7 append']);
    assert.deepEqual(f.bytes(), data);
    f.calls.length = 0;
    await f.files.write('/f', new Blob([data, data]));
    assert.deepEqual(f.calls, [`write ${FILE_CHUNK}`, `write ${FILE_CHUNK} append`, 'write 14 append']);
    assert.equal(f.bytes().byteLength, data.byteLength * 2);
    f.calls.length = 0;
    await f.files.write('/f', 'héllo');
    await f.files.write('/f', new TextEncoder().encode('!').buffer, { append: true });
    assert.equal(new TextDecoder().decode(f.bytes()), 'héllo!');
    assert.deepEqual(f.calls, ['write 6', 'write 1 append']);
    // Nothing: one call, which makes the file empty.
    f.calls.length = 0;
    await f.files.write('/f', '');
    await f.files.write('/f', new Blob([]));
    assert.deepEqual(f.calls, ['write 0', 'write 0']);
    await assert.rejects(f.files.write('/f', 42 as never), { code: 'EINVAL', errno: 22 });
    // exclusive: the first piece only (it makes the file), the rest append to it.
    f.calls.length = 0;
    await f.files.write('/f', new Blob([data]), { exclusive: true });
    assert.deepEqual(f.calls, [`write ${FILE_CHUNK} exclusive`, 'write 7 append']);
  });

  it('the other calls go as they are, the options made plain', async () => {
    const f = oneFile(0);
    await f.files.list('/');
    await f.files.stat('/f');
    await f.files.mkdir('/a/b', { recursive: true });
    await f.files.mkdir('/c');
    await f.files.rename('/a', '/d');
    await f.files.remove('/d', { recursive: 1 as never });
    await f.files.copy('/c', '/e', { recursive: true });
    assert.deepEqual(f.calls, [
      'list ["/"]',
      'stat ["/f"]',
      'mkdir ["/a/b",{"recursive":true}]',
      'mkdir ["/c",{"recursive":false}]',
      'rename ["/a","/d"]',
      'remove ["/d",{"recursive":false}]',
      'copy ["/c","/e",{"recursive":true}]',
    ]);
  });
});

describe("the screen's side (display/webwin.ts takeAppCall())", () => {
  const frame = { name: 'the iframe window' } as unknown as MessageEventSource;
  /** Message `data` from `source` at `origin`, with a port; what the screen did: whether it took it, the calls and the reply. */
  async function deliver(data: unknown, opts: { source?: MessageEventSource | null; origin?: string; url?: string; port?: boolean; result?: () => Promise<unknown> } = {}) {
    const { port1, port2 } = new MessageChannel();
    const calls: unknown[][] = [];
    const reply = new Promise<AppReply | null>((resolve) => {
      port1.onmessage = (ev) => resolve(ev.data as AppReply);
      setTimeout(() => resolve(null), 50);
    });
    const took = takeAppCall(
      { data, ports: opts.port === false ? [] : [port2], source: opts.source === undefined ? frame : opts.source, origin: opts.origin ?? ORIGIN },
      ORIGIN,
      (source) => (source === frame ? { id: 7, url: opts.url ?? PKG } : undefined),
      (id, op, args) => (calls.push([id, op, ...args]), opts.result ? opts.result() : Promise.resolve({ done: op })),
    );
    const r = await reply;
    port1.close();
    return { took, calls, reply: r };
  }
  const call = (op: string, ...args: unknown[]) => ({ type: APP_CALL, op, args });

  it("makes a call of a package's page as the display's files for its window, and answers with the value", async () => {
    assert.deepEqual(await deliver(call('list', '/root')), { took: true, calls: [[7, 'list', '/root']], reply: { ok: true, value: { done: 'list' } } });
    const bytes = new Uint8Array([1, 2, 3]);
    const r = await deliver(call('read', '/f'), { result: async () => bytes });
    assert.deepEqual(r.reply, { ok: true, value: new Uint8Array([1, 2, 3]) });
    // Moved, not copied: the screen keeps none of it.
    assert.equal(bytes.byteLength, 0);
  });

  it("a failure comes back with the kernel's name and errno", async () => {
    const r = await deliver(call('remove', '/root/d'), { result: () => Promise.reject(new KError(E.ISDIR, '/root/d: a directory (recursive: true removes it)')) });
    assert.deepEqual(r.reply, { ok: false, code: 'EISDIR', errno: 21, message: 'EISDIR: /root/d: a directory (recursive: true removes it)' });
  });

  it("EPERM for a Link's page and for another origin, with no call made", async () => {
    for (const opts of [{ url: LINK }, { origin: 'http://evil.example' }, { origin: 'null' }]) {
      const r = await deliver(call('list', '/'), opts);
      assert.equal(r.took, true);
      assert.deepEqual(r.calls, []);
      assert.equal(r.reply?.ok, false);
      assert.equal((r.reply as { code: string }).code, 'EPERM');
    }
  });

  it("leaves alone what is not a call, has no port, or is not from a web window's iframe", async () => {
    for (const [data, opts] of [
      [{ type: 'other' }, {}],
      [call('run', 'ls'), {}],
      [call('list', '/'), { port: false }],
      [call('list', '/'), { source: null }],
      [call('list', '/'), { source: { name: 'another window' } as unknown as MessageEventSource }],
    ] as const) {
      const r = await deliver(data, opts);
      assert.deepEqual([r.took, r.calls, r.reply], [false, [], null], JSON.stringify(data));
    }
  });

  it("isPackage(): a package's portal address, /__portal__/<box>/app/<id>/…", () => {
    assert.equal(isPackage(PKG), true);
    assert.equal(isPackage(`${ORIGIN}/__portal__/b1/app/x/`), true);
    for (const url of [LINK, `${ORIGIN}/__portal__/b1/app/x`, `${ORIGIN}/app/x/index.html`, `${ORIGIN}/__portal__/b1/8123/app/x/`, 'not a url', '']) assert.equal(isPackage(url), false, url);
  });
});
