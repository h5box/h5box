// Blobs the embedder gives the box reach its kernel as Blobs the handing page made of them (shared/handoff.ts,
// docs/architecture.md, 浏览器差异 18): never the embedder's own object, the same contents, type, and a File's name and time.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { H5Box } from '../../src/api/h5box.ts';
import type { KernelLink } from '../../src/api/link.ts';
import { serveAccess, type DirAccess } from '../../src/shared/dir-access.ts';
import { serveStore } from '../../src/shared/volume-store.ts';

/** A box whose kernel is a list of the calls it gets, each answered with `answer` (as they are: no structured clone). */
function recording(answer: unknown = {}) {
  const calls: unknown[][] = [];
  const link: KernelLink = {
    call: async <T>(...args: unknown[]) => (calls.push(args), answer as T),
    onEvent: () => {},
    close: async () => {},
  };
  return { box: new H5Box(link), calls };
}

/** What `port`'s server answers request `id` with: a port whose other end is this test (no structured clone either). */
function served(serve: (port: MessagePort) => void, op: string, args: unknown[]): Promise<unknown> {
  return new Promise((resolve) => {
    const port = { onmessage: null as ((ev: { data: unknown }) => void) | null, postMessage: (m: { result?: unknown }) => resolve(m.result) };
    serve(port as unknown as MessagePort);
    port.onmessage!({ data: { id: 1, op, args } });
  });
}

/** `got` is a Blob of another object than `given`, with its contents and type, and a File's name and time. */
async function sameButOwn(got: unknown, given: Blob): Promise<void> {
  assert.ok(got instanceof Blob, `${got} is not a Blob`);
  assert.notEqual(got, given, "the embedder's own object went to the kernel");
  assert.deepEqual([await got.text(), got.type, got.size], [await given.text(), given.type, given.size]);
  if (given instanceof File) {
    assert.ok(got instanceof File, 'a File went as a Blob');
    assert.deepEqual([got.name, got.lastModified], [given.name, given.lastModified]);
  }
}

describe("the embedder's Blobs on their way to the kernel", () => {
  const blob = () => new Blob(['image bytes'], { type: 'application/octet-stream' });
  const file = () => new File(['a file'], 'a.txt', { type: 'text/plain', lastModified: 1_700_000_000_000 });

  it('box.mountImage() (and so boot()\'s rootfs and snapshot, and clone())', async () => {
    const { box, calls } = recording();
    const given = blob();
    await box.mountImage(given);
    assert.equal(calls[0][0], 'mountImage');
    await sameButOwn(calls[0][1], given);
    // Bytes and URLs go as they are.
    const bytes = new Uint8Array([1, 2]);
    await box.mountImage(bytes);
    assert.equal(calls[1][1], bytes);
  });

  it("box.mount()'s files: a File, and a Blob under a path", async () => {
    const { box, calls } = recording({ path: '/mnt/f', fstype: 'blobs', writable: 'never', files: 2, directories: 0, bytes: 0 });
    const [f, b] = [file(), blob()];
    await box.mount('/mnt/f', { type: 'files', files: [f, { path: 'd/b.bin', blob: b }] });
    const spec = calls[0][2] as { files: { path: string; blob: Blob }[] };
    assert.deepEqual(spec.files.map((x) => x.path), ['a.txt', 'd/b.bin']);
    await sameButOwn(spec.files[0].blob, f);
    await sameButOwn(spec.files[1].blob, b);
  });

  it("box.display.input()'s dropped files, and box.display.writeClipboard()'s Blobs", async () => {
    const { box, calls } = recording(undefined);
    const [f, b] = [file(), blob()];
    const move = { type: 'pointer', x: 1, y: 2 };
    await box.display.input([move as never, { type: 'drop', x: 1, y: 2, files: [f, { path: 'b.bin', blob: b }, { path: 'dir', blob: null }] } as never]);
    const [, op, events] = calls[0] as [string, string, { files: (File | { path: string; blob: Blob | null })[] }[]];
    assert.equal(op, 'input');
    assert.equal(events[0], move);
    await sameButOwn(events[1].files[0], f);
    await sameButOwn((events[1].files[1] as { blob: Blob }).blob, b);
    assert.deepEqual(events[1].files[2], { path: 'dir', blob: null });
    const png = new Blob(['png'], { type: 'image/png' });
    await box.display.writeClipboard({ 'image/png': png, 'text/plain': 'text' });
    const data = calls[1][2] as Record<string, unknown>;
    await sameButOwn(data['image/png'], png);
    assert.equal(data['text/plain'], 'text');
  });

  it("a volume's store (serveStore's get) and a served directory (serveAccess's file)", async () => {
    const stored = blob();
    const fromStore = await served((port) => serveStore({ list: async () => [], get: async () => stored, put: async () => {}, delete: async () => {} }, port, () => {}), 'get', ['layer-1']);
    await sameButOwn(fromStore, stored);
    const onDisk = file();
    const access = { name: 'd', file: async () => onDisk } as unknown as DirAccess;
    const fromDir = await served((port) => serveAccess(access, port), 'file', [['a.txt']]);
    await sameButOwn(fromDir, onDisk);
  });
});
