#!/usr/bin/env node
// Assembles the demo's root filesystem image (see tools/mkimage.mjs), which
// boot({ rootfs }) mounts: the default userland, the kernel test programs,
// optional third-party programs and a few files to look at.
//
// Usage: node tools/mkrootfs.mjs <out.h5img> [--apps <dir of extra .wasm programs>]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeImage } from './mkimage.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The entries of the demo's root filesystem, for tools/mkimage.mjs. */
export function rootfsEntries({ appsDir } = {}) {
  const entries = [];
  const addFile = (guestPath, data, mode = 0o644) => entries.push({ path: guestPath, data, mode });
  const addHostFile = (guestPath, hostPath, mode) => entries.push({ path: guestPath, source: hostPath, mode });

  // The default userland: one binary, many names.
  addHostFile('/bin/toolbox', path.join(root, 'userland/bin/toolbox.wasm'), 0o755);
  const applets = JSON.parse(fs.readFileSync(path.join(root, 'userland/applets.json'), 'utf8'));
  for (const name of applets) entries.push({ path: `/bin/${name}`, type: 'symlink', target: 'toolbox' });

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

  for (const [dir, mode] of [['/root', 0o700], ['/home/user', 0o755], ['/tmp', 0o1777]]) {
    entries.push({ path: dir, type: 'dir', mode });
  }
  // Vim looks for runtime defaults unless a vimrc exists; the box has no runtime files.
  if (extra.includes('vim')) addFile('/root/.vimrc', 'set nocompatible\nset backspace=indent,eol,start\n');

  addFile(
    '/etc/motd',
    [
      'Welcome to h5box: a Linux-compatible kernel running in this browser tab.',
      '',
      'Every command you run is a real process: a WebAssembly program in its own',
      'worker, talking to the kernel through Linux system calls.',
      '',
      '  help                 shell syntax and available programs',
      '  ls -l /bin /proc     look around',
      '  ps                   processes in this box',
      '  /opt/tests/procs     run a kernel test (fork, exec, pipes)',
      '  httpd /srv/www &     start a web server; it appears under "Portals"',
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
  addFile(
    '/root/README.txt',
    'This filesystem lives in memory, inside your browser tab.\n' +
      'Files under /root and /home are saved in the browser and come back after a reload.\n',
  );

  // A tiny site for trying portals:  httpd -p 8080 /srv/www &
  addFile(
    '/srv/www/index.html',
    [
      '<!doctype html>',
      '<meta charset="utf-8">',
      '<title>Served from a box</title>',
      '<link rel="stylesheet" href="/style.css">',
      '<h1>Hello from inside the box</h1>',
      '<p>This page was served by <code>httpd</code>, a WebAssembly process listening on a TCP port',
      'of a kernel that runs in your browser tab.</p>',
      '<p id="clock"></p>',
      '<script src="app.js"></script>',
      '',
    ].join('\n'),
  );
  addFile(
    '/srv/www/style.css',
    'body { font: 15px/1.5 system-ui, sans-serif; margin: 24px; color: #1f2328; background: #fff; }\n' +
      'h1 { font-size: 20px; } code { background: #eff1f3; padding: 1px 5px; border-radius: 4px; }\n',
  );
  addFile(
    '/srv/www/app.js',
    "document.getElementById('clock').textContent = 'Script loaded through the portal at ' + new Date().toLocaleTimeString() + '.';\n",
  );

  return entries;
}

/**
 * Writes the demo's root filesystem image. Every entry gets the same time
 * ($SOURCE_DATE_EPOCH, or the epoch), so that the same files always give the
 * same image, and a browser that has its chunks cached keeps them.
 */
export function buildRootfs(outFile, options = {}) {
  const mtime = Number(process.env.SOURCE_DATE_EPOCH ?? 0) * 1000;
  return writeImage(outFile, { entries: rootfsEntries(options), mtime });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const out = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--apps');
  const appsIndex = args.indexOf('--apps');
  if (!out) {
    console.error('usage: mkrootfs.mjs <out.h5img> [--apps <dir>]');
    process.exit(2);
  }
  const info = buildRootfs(path.resolve(out), { appsDir: appsIndex >= 0 ? path.resolve(args[appsIndex + 1]) : undefined });
  console.log(`rootfs: ${info.entries} entries, ${(info.size / 1024).toFixed(0)} KiB -> ${(info.bytes / 1024).toFixed(0)} KiB ${out}`);
}
