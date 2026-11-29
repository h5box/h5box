import { ROOT, workdir } from '../lib.ts';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { bootH5Box, installFile } from '../../../../src/node/index.ts';
const HERE = await workdir(import.meta.dirname);
test('a 6000-byte symlink target, then export and clone', async () => {
  const { box, kernel } = bootH5Box();
  installFile(kernel, ROOT + '/userland/bin/toolbox.wasm', '/bin/toolbox');
  for (const n of JSON.parse(readFileSync(ROOT + '/userland/applets.json', 'utf8')) as string[]) kernel.symlink('toolbox', `/bin/${n}`);
  installFile(kernel, `${HERE}/longlink.wasm`, '/bin/mk');
  try {
    const r = await box.exec('/bin/mk; ls -l /root', { timeoutMs: 20000 });
    console.log(r.stdout.trim(), r.stderr.trim());
    const e = await box.exportSnapshot().then((x) => `export ok ${x.blob.size}`, (err: Error) => `export failed: ${err.message}`);
    console.log(e);
    const c = await box.clone().then(async (b) => { await b.shutdown(); return 'clone ok'; }, (err: Error) => `clone failed: ${err.message}`);
    console.log(c);
  } finally { await box.shutdown(); }
});
