#!/usr/bin/env node
// Assembles a root filesystem for a pod: a directory of files plus a
// manifest.json that boot({ rootfs }) reads. File contents are fetched lazily,
// one request per file, the first time each file is opened.
//
// Usage: node tools/mkrootfs.mjs <outDir> [--apps <dir of extra .wasm programs>]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function buildRootfs(outDir, { appsDir } = {}) {
  const filesDir = path.join(outDir, 'files');
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(filesDir, { recursive: true });

  const manifest = { version: 1, dirs: [], files: [], symlinks: [] };
  let seq = 0;

  const addFile = (guestPath, data, mode = 0o644) => {
    const bytes = typeof data === 'string' ? Buffer.from(data) : data;
    // Flat, collision-free names keep the static server layout trivial.
    const src = `files/${seq++}-${path.basename(guestPath)}`;
    fs.writeFileSync(path.join(outDir, src), bytes);
    manifest.files.push({ path: guestPath, src, size: bytes.length, mode });
  };
  const addHostFile = (guestPath, hostPath, mode) => addFile(guestPath, fs.readFileSync(hostPath), mode);

  // The default userland: one binary, many names.
  addHostFile('/bin/box', path.join(root, 'userland/bin/box.wasm'), 0o755);
  const applets = JSON.parse(fs.readFileSync(path.join(root, 'userland/applets.json'), 'utf8'));
  for (const name of applets) manifest.symlinks.push({ path: `/bin/${name}`, target: 'box' });

  // The kernel test programs double as demos.
  const testsDir = path.join(root, 'tests/programs/bin');
  if (fs.existsSync(testsDir)) {
    for (const f of fs.readdirSync(testsDir).sort()) {
      if (f.endsWith('.wasm')) addHostFile(`/opt/tests/${f.replace(/\.wasm$/, '')}`, path.join(testsDir, f), 0o755);
    }
  }

  // Optional third-party programs (see tools/fetch-wali-apps.mjs).
  const extra = [];
  if (appsDir && fs.existsSync(appsDir)) {
    for (const f of fs.readdirSync(appsDir).sort()) {
      if (!f.endsWith('.wasm')) continue;
      const name = f.replace(/\.wasm$/, '');
      addHostFile(`/usr/bin/${name}`, path.join(appsDir, f), 0o755);
      extra.push(name);
    }
  }

  manifest.dirs.push({ path: '/root' }, { path: '/home/user' }, { path: '/tmp', mode: 0o1777 });

  addFile(
    '/etc/motd',
    [
      'Welcome to linuxkit: a Linux-compatible kernel running in this browser tab.',
      '',
      'Every command you run is a real process: a WebAssembly program in its own',
      'worker, talking to the kernel through Linux system calls.',
      '',
      '  help                 shell syntax and available programs',
      '  ls -l /bin /proc     look around',
      '  ps                   processes in this pod',
      '  /opt/tests/procs     run a kernel test (fork, exec, pipes)',
      extra.length ? `  ${extra.join(', ')}`.padEnd(23) + 'extra programs in /usr/bin' : null,
      '',
    ]
      .filter((l) => l !== null)
      .join('\n'),
  );
  addFile(
    '/root/demo.sh',
    [
      '#!/bin/sh',
      '# A small tour. Run it with:  sh demo.sh',
      'echo "--- kernel ---"',
      'uname -a',
      'echo "--- processes ---"',
      'ps',
      'echo "--- a pipeline ---"',
      'seq 1 20 | grep 1 | sort -r | head -n 5',
      'echo "--- files ---"',
      'mkdir -p /tmp/demo && echo "written by pid $$" > /tmp/demo/note.txt',
      'ls -l /tmp/demo && cat /tmp/demo/note.txt',
      '',
    ].join('\n'),
    0o755,
  );
  addFile('/root/README.txt', 'This filesystem lives in memory, inside your browser tab.\n');

  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const out = args.find((a) => !a.startsWith('--'));
  const appsIndex = args.indexOf('--apps');
  if (!out) {
    console.error('usage: mkrootfs.mjs <outDir> [--apps <dir>]');
    process.exit(2);
  }
  const m = buildRootfs(path.resolve(out), { appsDir: appsIndex >= 0 ? path.resolve(args[appsIndex + 1]) : undefined });
  const bytes = m.files.reduce((n, f) => n + f.size, 0);
  console.log(`rootfs: ${m.files.length} files, ${m.symlinks.length} symlinks, ${(bytes / 1024).toFixed(0)} KiB -> ${out}`);
}
