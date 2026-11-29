// Rollback + a hard link under /tmp (left out of snapshots): restore() sets nlink from the record, or to 0 for
// what is not in the snapshot, ignoring the names under /tmp. A file with nlink 0 that still has a name in the
// tree is never charged (MemFile.write/chargeTo charge only nlink > 0): fsBytes no longer limits it.
import { ROOT, workdir } from '../lib.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bootH5Box, installFile, type H5Box } from '../../../../src/node/index.ts';

const MiB = 1 << 20;
const HERE = await workdir(import.meta.dirname);

function newBox(fsBytes: number): H5Box {
  const { box, kernel } = bootH5Box({ limits: { fsBytes } });
  installFile(kernel, ROOT + '/userland/bin/toolbox.wasm', '/bin/toolbox');
  for (const name of JSON.parse(readFileSync(ROOT + '/userland/applets.json', 'utf8')) as string[]) kernel.symlink('toolbox', `/bin/${name}`);
  installFile(kernel, `${HERE}/fill.wasm`, '/bin/fill');
  return box;
}

const sh = async (box: H5Box, cmd: string): Promise<string> => {
  const r = await box.exec(cmd, { timeoutMs: 60000 });
  return `${cmd}\n  -> exit ${r.exitCode} ${r.stdout.trim()} ${r.stderr.trim()}`;
};

test('variant A: file created after the checkpoint, linked into /tmp, rolled back', async () => {
  const box = newBox(8 * MiB);
  try {
    console.log(await sh(box, 'fill /root/control 32')); // control: stops near 8 MiB with ENOSPC (-28)
    console.log(await sh(box, 'rm /root/control'));
    const cp = await box.snapshot();
    console.log(await sh(box, 'echo hi > /root/c && ln /root/c /tmp/d && ls -l /tmp/d'));
    await box.restoreSnapshot(cp.id);
    console.log(await sh(box, 'ls -l /tmp/d; ls /root'));
    console.log(await sh(box, 'fill /tmp/d 64'));
    console.log(await sh(box, 'ls -l /tmp/d'));
    const u = (await box.usage()).box;
    console.log(`usage: fsBytes ${u.fsBytes} of limit ${u.limits.fsBytes}`);
  } finally {
    await box.shutdown();
  }
});

test('variant B: file in the checkpoint, extra name in /tmp, rolled back, /tmp name removed', async () => {
  const box = newBox(8 * MiB);
  try {
    console.log(await sh(box, 'echo hi > /root/a'));
    const cp = await box.snapshot();
    console.log(await sh(box, 'ln /root/a /tmp/b'));
    await box.restoreSnapshot(cp.id);
    console.log(await sh(box, 'rm /tmp/b; ls -l /root/a'));
    console.log(await sh(box, 'fill /root/a 64'));
    console.log(await sh(box, 'ls -l /root/a'));
    const u = (await box.usage()).box;
    console.log(`usage: fsBytes ${u.fsBytes} of limit ${u.limits.fsBytes}`);
    // The file is in the tree: a new checkpoint holds it, an export writes it.
    const exp = await box.exportSnapshot(null, { compress: false });
    console.log(`export: ${exp.bytes} bytes of contents, blob ${exp.blob.size}`);
  } finally {
    await box.shutdown();
  }
});
