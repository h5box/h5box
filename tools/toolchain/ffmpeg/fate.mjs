#!/usr/bin/env node
// FFmpeg's own tests (FATE) with h5box as the target. FATE starts every
// program it tests through a "target-exec" command (tests/fate-run.sh); this
// file is that command. Each call boots a box, copies in the program and the
// files under the build tree (or the samples) that its arguments name, runs
// it with this process's stdin, stdout and stderr, copies back what it wrote
// next to those files, and exits with its status. Programs that are not
// WebAssembly (scripts) run here. Comparing the output with the reference
// stays with fate-run.sh, on this machine.
//
// In the build tree of tools/toolchain/build-ffmpeg.sh, with make, the
// toolchain (FATE compiles its test programs first) and Node 22.18+:
//
//   make -k -j4 fate TARGET_EXEC="node <h5box>/tools/toolchain/ffmpeg/fate.mjs" \
//     TARGET_PATH="$PWD" [SAMPLES=<fate-suite>] > fate.log 2>&1
//   node <h5box>/tools/toolchain/ffmpeg/fate.mjs --report fate.log
//
// --report counts the TEST lines and the failures (make prints the failed
// test's name after "make: *** [...fate-<name>]") per group of tests.
//
// The files that an HLS playlist or a concat list names go in with it. What
// a program cannot see in its box: other files that are named only inside
// files and that no argument names; a test that needs one fails with "No
// such file or directory". The programs
// are the build tree's (ffmpeg and ffprobe linked separately, without
// tools/prepare-wasm.mjs), so this tests FFmpeg on the engine and the kernel,
// not the loop-head checks.

import fs from 'node:fs';
import path from 'node:path';
import { createKernel } from '../../../src/node/index.ts';

const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d];

if (process.argv[2] === '--report') report(process.argv[3]);
else process.exit(await exec(process.argv.slice(2)));

/** Runs one program in a fresh box; resolves with the status for exit(). */
async function exec(argv) {
  const [program] = argv;
  if (!program) throw new Error('usage: fate.mjs <program> [args...] | --report <make log>');
  const head = fs.readFileSync(program).subarray(0, 4);
  if (!WASM_MAGIC.every((b, i) => head[i] === b)) {
    const { spawnSync } = await import('node:child_process');
    return spawnSync(program, argv.slice(1), { stdio: 'inherit' }).status ?? 1;
  }
  // Warnings include a program's fault (a trap, with its stack), which goes to the test's .err file.
  const kernel = createKernel({ log: (level, message) => level !== 'info' && level !== 'debug' && process.stderr.write(`[h5box] ${message}\n`) });
  try {
    // The host paths the arguments name: absolute ones anywhere in an
    // argument (-i file:/x, a=/x), relative ones as a whole argument with a
    // slash in it, after a protocol (md5:dir/x) or not; only under the build
    // tree and the samples.
    const roots = [process.cwd(), ...(process.env.SAMPLES ? [process.env.SAMPLES] : [])];
    const named = new Map();
    const consider = (p) => roots.some((r) => p.startsWith(r + '/')) && named.set(p, stamp(p));
    for (const arg of argv.slice(1)) {
      for (const m of arg.matchAll(/(?:^|[=:,'"\s])(\/[^\s,:'"|]+)/g)) consider(m[1]);
      const relative = /^(?:\w+:)?([\w.+-]+\/[^\s:=,'"|]*)$/.exec(arg);
      if (relative) consider(path.resolve(relative[1]));
    }
    // In goes a named file; a directory's files; for a name that is not
    // there yet, the files it is the start of (a two-pass log's -0.log) or,
    // for an image sequence's pattern (%03d.png), the files it matches. Out
    // comes whatever is new or different afterwards next to the named files.
    const dirs = new Set();
    for (const [p, before] of named) {
      const dir = path.dirname(p);
      if (before?.file) {
        kernel.writeFile(p, fs.readFileSync(p), before.mode);
        for (const f of listedFiles(p)) if (stamp(f)?.file) copyIn(kernel, f, 0o644);
      } else if (before?.dir) copyTree(kernel, p, () => true);
      else if (stamp(dir)?.dir) {
        const base = path.basename(p);
        const pattern = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%0?\d*d/g, '\\d+')}$`);
        copyTree(kernel, dir, (name) => (base.includes('%') ? pattern.test(name) : name.startsWith(base)));
      }
      if (!before?.dir && stamp(dir)?.dir) {
        kernel.mkdirp(dir);
        dirs.add(dir);
      }
    }
    copyIn(kernel, program, 0o755);
    kernel.mkdirp(process.cwd());
    let stdin;
    if (!process.stdin.isTTY) {
      try {
        stdin = new Uint8Array(fs.readFileSync(0));
      } catch {
        stdin = undefined;
      }
    }
    const proc = await kernel.spawn({
      path: program,
      argv,
      env: { PATH: '/usr/bin:/bin', HOME: '/root', ...pick(process.env, ['TZ', 'LC_ALL', 'LANG']) },
      cwd: process.cwd(),
      stdin,
      stdout: (d) => fs.writeSync(1, d),
      stderr: (d) => fs.writeSync(2, d),
    });
    const status = await kernel.waitExit(proc);
    for (const dir of dirs) {
      let entries;
      try {
        entries = kernel.vfs.resolveInode(kernel.hostCtx, kernel.vfs.root, dir, true, null).readdir(null);
      } catch {
        continue;
      }
      for (const { name, inode } of entries) {
        if (inode.isDir) continue;
        const p = path.join(dir, name);
        const data = Buffer.from(await kernel.readFile(p));
        if (stamp(p)?.file && data.equals(fs.readFileSync(p))) continue;
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(p, data);
      }
    }
    const signal = status & 0x7f;
    return signal ? 128 + signal : (status >> 8) & 0xff;
  } finally {
    kernel.stop();
  }
}

function stamp(p) {
  try {
    const st = fs.statSync(p);
    return { file: st.isFile(), dir: st.isDirectory(), mode: st.mode & 0o777 };
  } catch {
    return null;
  }
}

function copyIn(kernel, p, mode) {
  kernel.writeFile(p, new Uint8Array(fs.readFileSync(p)), mode);
}

/**
 * The files an HLS playlist or a concat list names (relative to it unless
 * absolute): the segments and parts a test reads through it.
 */
function listedFiles(file, depth = 0) {
  if (depth > 2 || !stamp(file)?.file || fs.statSync(file).size > 1 << 20) return [];
  const text = fs.readFileSync(file, 'latin1');
  const names = text.startsWith('#EXTM3U')
    ? [
        ...text.split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.trim()),
        ...[...text.matchAll(/URI="([^"]+)"/g)].map((m) => m[1]),
      ]
    : [...text.matchAll(/^\s*file\s+'?([^'\n]+)'?\s*$/gm)].map((m) => m[1]);
  const files = names.filter((n) => !/^\w+:/.test(n)).map((n) => path.resolve(path.dirname(file), n));
  // A master playlist names media playlists, which name the segments.
  return [...files, ...files.flatMap((f) => listedFiles(f, depth + 1))];
}

/** The files of a directory (not its subdirectories) whose names `want` accepts. */
function copyTree(kernel, dir, want) {
  kernel.mkdirp(dir);
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isFile() && want(e.name)) copyIn(kernel, path.join(dir, e.name), 0o644);
  }
}

function pick(env, names) {
  return Object.fromEntries(names.filter((n) => env[n] !== undefined).map((n) => [n, env[n]]));
}

/** Pass rates from the log of `make -k fate`: per group (the test name up to its first '-'). */
function report(log) {
  const text = fs.readFileSync(log, 'utf8');
  const ran = [...text.matchAll(/^TEST\s+(\S+)$/gm)].map((m) => m[1]);
  const failed = new Set([...text.matchAll(/^make: \*\*\* \[[^\]]*fate-(\S+?)\] Error/gm)].map((m) => m[1]));
  const groups = new Map();
  for (const t of ran) {
    const g = t.split('-')[0];
    const s = groups.get(g) ?? { ran: 0, failed: [] };
    s.ran++;
    if (failed.has(t)) s.failed.push(t);
    groups.set(g, s);
  }
  const total = ran.length;
  const bad = ran.filter((t) => failed.has(t)).length;
  console.log(`${total - bad}/${total} passed (${(((total - bad) / total) * 100).toFixed(1)}%)`);
  for (const [g, s] of [...groups].sort((a, b) => b[1].failed.length - a[1].failed.length || a[0].localeCompare(b[0]))) {
    console.log(`${g}: ${s.ran - s.failed.length}/${s.ran}${s.failed.length ? ` failed: ${s.failed.join(' ')}` : ''}`);
  }
}
