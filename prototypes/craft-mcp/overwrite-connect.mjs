#!/usr/bin/env node
// Reproduces two findings of docs/craft-mcp-explore.md in one box:
//   1. Two headless sessions of one program on one file: the one that opened it first keeps its old copy
//      (open again answers alreadyOpen) and its save silently drops the other's change (section 3.2).
//      Headless sessions stand in for "a window has it open"; the desktop app shares the engine's
//      file.open / file.save, but that part is read from source, not run here.
//   2. `gridcraft-cli mcp --connect 7979` against a mock control server in the box (busybox nc + a shell
//      script that answers every line ok), with the token in the file the client reads (section 2.2).
//      It shows the client's side of the protocol only, not the desktop app's.
//
// Usage:
//   node prototypes/craft-mcp/overwrite-connect.mjs --rootfs /path/to/craft.h5img

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnBoxMcp } from './mcp-client.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { bootH5Box, mountImage } = await import(path.join(ROOT, 'src/node/index.ts'));

const i = process.argv.indexOf('--rootfs');
if (i < 0 || !process.argv[i + 1]) throw new Error('usage: overwrite-connect.mjs --rootfs IMAGE');
const { box, kernel } = bootH5Box();
const text = (r) => (r.result.content?.find((c) => c.type === 'text')?.text ?? '').replace(/\s+/g, ' ');
const ROOTS = ['mcp', '--automation-read-root', '/work', '--automation-write-root', '/work'];

try {
  await mountImage(kernel, new Uint8Array(fs.readFileSync(path.resolve(process.argv[i + 1]))));
  await box.createDirectory('/work', { recursive: true });

  // 1a. WordCraft: A (the "window") saves v1, B (the agent) appends and saves, A appends and saves.
  const a = spawnBoxMcp(box, '/usr/bin/wordcraft-cli', ROOTS);
  const b = spawnBoxMcp(box, '/usr/bin/wordcraft-cli', ROOTS);
  await a.initialize();
  await b.initialize();
  await a.callTool('type_text', { text: 'v1-user' });
  await a.callTool('save_document', { path: '/work/shared.docx' });
  await b.callTool('open_document', { path: '/work/shared.docx' });
  await b.callTool('type_text', { text: ' v2-agent ' });
  await b.callTool('save_document', {});
  console.log('wordcraft, on disk after B:', (await box.exec(['wordcraft-cli', 'text', '/work/shared.docx'])).stdout.trim());
  console.log('wordcraft, A opens it again:', text(await a.callTool('open_document', { path: '/work/shared.docx' })));
  console.log('wordcraft, A reads:', text(await a.callTool('get_text', {})));
  await a.callTool('type_text', { text: ' + v3-user' });
  console.log('wordcraft, A saves:', text(await a.callTool('save_document', {})));
  console.log('wordcraft, on disk at the end:', (await box.exec(['wordcraft-cli', 'text', '/work/shared.docx'])).stdout.trim());
  await a.close();
  await b.close();

  // 1b. GridCraft, the same with cells.
  const ga = spawnBoxMcp(box, '/usr/bin/gridcraft-cli', ['mcp']);
  const gb = spawnBoxMcp(box, '/usr/bin/gridcraft-cli', ['mcp']);
  await ga.initialize();
  await gb.initialize();
  await ga.callTool('set_cell', { cell: 'A1', input: 'v1-user' });
  await ga.callTool('save_workbook', { path: '/work/shared.xlsx' });
  await gb.callTool('open_workbook', { path: '/work/shared.xlsx' });
  await gb.callTool('set_cell', { cell: 'B1', input: 'v2-agent' });
  await gb.callTool('save_workbook', {});
  console.log('gridcraft, A opens it again:', text(await ga.callTool('open_workbook', { path: '/work/shared.xlsx' })));
  await ga.callTool('set_cell', { cell: 'A2', input: 'v3-user' });
  await ga.callTool('save_workbook', {});
  console.log('gridcraft, on disk at the end:', JSON.stringify((await box.exec(['gridcraft-cli', 'cat', '/work/shared.xlsx'])).stdout));
  await ga.close();
  await gb.close();

  // 2. --connect against a mock control server.
  await box.writeFile(
    '/root/mock-control.sh',
    `#!/bin/sh
while IFS= read -r line; do
  echo "$line" | sed 's/"token":"[^"]*"/"token":"…"/' >> /tmp/mock-control.log
  id=$(echo "$line" | sed -n 's/.*"id":\\([0-9]*\\).*/\\1/p')
  case "$line" in
    *'"auth"'*) echo '{"id":0,"ok":true,"result":{"authenticated":true}}' ;;
    *) echo "{\\"id\\":$id,\\"ok\\":true,\\"result\\":{\\"mock\\":true}}" ;;
  esac
done
`,
  );
  await box.exec(['chmod', '+x', '/root/mock-control.sh']);
  await box.exec(['sh', '-c', 'mkdir -p /root/.cache/gridcraft && umask 077 && head -c 16 /dev/urandom | od -An -tx1 | tr -d " \\n" > /root/.cache/gridcraft/control-7979.token']);
  const server = box.run('/bin/busybox', ['nc', '-lk', '-p', '7979', '-e', '/root/mock-control.sh']);
  await new Promise((r) => setTimeout(r, 500));
  const c = spawnBoxMcp(box, '/usr/bin/gridcraft-cli', ['mcp', '--connect', '7979']);
  await c.initialize({ timeoutMs: 10_000 });
  console.log('--connect, inspect_workbook:', text(await c.callTool('inspect_workbook', {}, { timeoutMs: 10_000 })));
  console.log('--connect, stderr:', c.stderr.trim());
  console.log('mock server saw:\n' + (await box.exec(['cat', '/tmp/mock-control.log'])).stdout);
  await c.kill();
  await box.kill(await server.started, 9).catch(() => {});
} finally {
  await box.shutdown();
}
