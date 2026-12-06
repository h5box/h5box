#!/usr/bin/env node
// Runs the preview1 tests of WebAssembly/wasi-testsuite (C, Rust, AssemblyScript), and with --threads those of
// wasi-threads, as programs of a box, started the way a shell starts them:
//
//   node scripts/wasi-testsuite.ts <checkout> [--threads <checkout>] [--only <regexp>] [--verbose]
//
// <checkout> is the suite's prod/testsuite-base branch (the one with the programs built) at COMMIT, the one after
// --threads its prod/testsuite-all branch at THREADS_COMMIT (the proposals' tests are only there), somewhere
// outside this repository:
//
//   git init wasi-testsuite && cd wasi-testsuite
//   git fetch --depth 1 https://github.com/WebAssembly/wasi-testsuite <COMMIT> && git checkout FETCH_HEAD
//
// Nothing in a checkout is run on the host: its programs are data that the box runs, and they are checked
// against DIGEST (THREADS_DIGEST) first. A test's `root` directory is what the program must see as "/": such a
// test runs in a copy of it, under chroot (BusyBox's, from demo/apps); the others run in an empty directory. A
// test of wasi-threads gets a standard input that a read waits on (those that read count on it). Exit status 0
// when the tests that fail are exactly EXPECTED_FAILURES, 1 otherwise, 2 when a checkout is not the one pinned.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { Pipe, PipeEnd } from '../src/kernel/pipe.ts';
import { createKernel, installFile, installTree, run } from '../src/node/index.ts';
import * as A from '../src/shared/abi.ts';

const COMMIT = 'de056c60895ff589996da758c91200cda41feebe';
/** sha256 over the three test directories: each file's path and sha256, in order of path. */
const DIGEST = '5bb908eb69021fb4d3bfea842831f7636f5ff4311360f71a9a262b23ee81903c';
const GROUPS = ['c', 'rust', 'assemblyscript'];
const testDir = (checkout: string, group: string): string => join(checkout, 'tests', group, 'testsuite', 'wasm32-wasip1');
const THREADS_COMMIT = '3db7f5d1bf71ef31024aa153807e2f243b2e6d24';
/** The same over the wasi-threads directory. */
const THREADS_DIGEST = '058475c856bbc5b9e5f04293b030aaf5b76941ae4bbd0cdbf68261225c750649';
const THREADS = 'wasi-threads';
const threadsDir = (checkout: string): string => join(checkout, 'tests', 'proposals', THREADS);

/** Tests that fail, and why (docs/wasi.md, "wasi-testsuite"): where a WASI program is a Linux process, not a sandboxed guest. */
const LSEEK = 'expects fd_seek on a directory to fail: the kernel allows it, as Linux does (the test notes the divergence from POSIX)';
const TIMES = 'sets a time 100 ns from another and reads it back: the kernel keeps times as milliseconds in a double (about 244 ns apart)';
const PWD = 'counts the variables of the environment: here PWD is always one of them (how a Go program learns its current directory)';
const EXPECTED_FAILURES: Record<string, string> = {
  'assemblyscript/environ_get-multiple-variables': PWD,
  'assemblyscript/environ_sizes_get-multiple-variables': PWD,
  'assemblyscript/environ_sizes_get-no-variables': PWD,
  'c/sock_shutdown-invalid_fd': 'takes descriptor 3 for a closed one: here 3 is always a preopened directory (ENOTSOCK, not EBADF)',
  'rust/dir_fd_op_failures': LSEEK,
  'rust/directory_seek': LSEEK,
  'rust/fd_filestat_set': TIMES,
  'rust/path_filestat': TIMES,
  'rust/symlink_filestat': TIMES,
  'rust/interesting_paths': 'expects an absolute path to be refused: here it leads from the root, as for openat()',
  'rust/symlink_create': 'expects a symbolic link to an absolute path to be refused: here it is made, as symlink() makes it',
};

interface Spec {
  args?: string[];
  env?: Record<string, string>;
  root?: string | null;
  exit_code?: number;
  stdout?: string;
  stderr?: string;
}

function files(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) files(path, out);
    else out.push(path);
  }
  return out;
}

function digest(checkout: string, dirs: string[]): string {
  const all = createHash('sha256');
  for (const dir of dirs) {
    for (const path of files(dir)) all.update(`${relative(checkout, path)}\0${createHash('sha256').update(readFileSync(path)).digest('hex')}\n`);
  }
  return all.digest('hex');
}

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args.splice(i, 2)[1];
};
const only = new RegExp(flag('--only') ?? '');
const threads = flag('--threads');
const verbose = args.includes('--verbose');
const checkout = resolve(args.find((a) => !a.startsWith('--')) ?? '');
const busybox = join(import.meta.dirname, '..', 'demo', 'apps', 'busybox.wasm');
if (!existsSync(testDir(checkout, 'c')) || (threads && !existsSync(threadsDir(threads))) || !existsSync(busybox)) {
  console.error('usage: node scripts/wasi-testsuite.ts <checkout of wasi-testsuite, prod/testsuite-base> [--threads <checkout of prod/testsuite-all>] [--only <regexp>] [--verbose]');
  console.error(existsSync(busybox) ? 'no tests there' : 'needs BusyBox (demo/apps/busybox.wasm) for chroot');
  process.exit(2);
}
/** Each group of tests: its name and directory. */
const groups = GROUPS.map((group) => [group, testDir(checkout, group)]);
for (const [dir, dirs, want, commit] of [
  [checkout, groups.map(([, d]) => d), DIGEST, COMMIT],
  ...(threads ? [[resolve(threads), [threadsDir(threads)], THREADS_DIGEST, THREADS_COMMIT] as const] : []),
] as const) {
  const found = digest(dir, [...dirs]);
  if (found !== want) {
    console.error(`${dir} is not the suite at ${commit}: digest ${found}, expected ${want}`);
    process.exit(2);
  }
}
if (threads) groups.push([THREADS, threadsDir(threads)]);

const logs: string[] = [];
const kernel = createKernel({ log: (level, message) => void logs.push(`[${level}] ${message}`) });
installFile(kernel, busybox, '/bin/busybox');

let failed = 0;
const unexpected: string[] = [];
for (const [group, dir] of groups) {
  let passed = 0;
  let total = 0;
  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith('.wasm')) continue;
    const name = file.slice(0, -5);
    const id = `${group}/${name}`;
    if (!only.test(id)) continue;
    total++;
    const specFile = join(dir, `${name}.json`);
    const spec: Spec = existsSync(specFile) ? JSON.parse(readFileSync(specFile, 'utf8')) : {};
    // The program's "/" is a copy of the test's root, with the program in it.
    const root = `/run/${group}/${name}`;
    kernel.mkdirp(root);
    if (spec.root) installTree(kernel, join(dir, spec.root), root);
    kernel.writeFile(`${root}/${file}`, new Uint8Array(readFileSync(join(dir, file))), 0o755);
    const logged = logs.length;
    // A reader of the pipe waits for as long as the writer is there: until the program has ended.
    const stdinPipe = group === THREADS ? new Pipe(4096) : undefined;
    const writer = stdinPipe && new PipeEnd(stdinPipe, A.O_WRONLY, () => {});
    const r = await run(kernel, {
      stdinPipe,
      ...(spec.root
        ? { path: '/bin/busybox', argv: ['chroot', root, `/${file}`, ...(spec.args ?? [])] }
        : { path: `${root}/${file}`, argv: [file, ...(spec.args ?? [])] }),
      env: spec.env ?? {},
      cwd: root,
      timeoutMs: 60000,
    });
    // A file is released when its last reference goes: this one has none yet.
    writer?.ref().unref();
    const why: string[] = [];
    if (r.code !== (spec.exit_code ?? 0)) why.push(r.signal ? `killed by signal ${r.signal}` : `exit code ${r.code}, expected ${spec.exit_code ?? 0}`);
    if (spec.stdout !== undefined && r.stdout !== spec.stdout) why.push(`stdout ${JSON.stringify(r.stdout)}, expected ${JSON.stringify(spec.stdout)}`);
    if (spec.stderr !== undefined && r.stderr !== spec.stderr) why.push(`stderr ${JSON.stringify(r.stderr)}, expected ${JSON.stringify(spec.stderr)}`);
    const ok = why.length === 0;
    if (ok) passed++;
    else failed++;
    if (ok === id in EXPECTED_FAILURES) unexpected.push(ok ? `${id}: passes, but is listed as failing` : `${id}: ${why.join('; ')}`);
    if (!ok || verbose) {
      console.log(`${ok ? 'pass' : 'FAIL'} ${id}${ok ? '' : `: ${why.join('; ')}`}`);
      if (!ok && r.stderr.trim()) console.log(`     ${r.stderr.trim().split('\n').slice(0, 4).join('\n     ')}`);
      if (!ok && id in EXPECTED_FAILURES) console.log(`     known: ${EXPECTED_FAILURES[id]}`);
      if (verbose) for (const line of logs.slice(logged)) console.log(`     ${line.split('\n')[0]}`);
    }
  }
  console.log(`${group}: ${passed} of ${total} pass`);
}
kernel.stop();
if (unexpected.length > 0) {
  console.log(`\nnot as expected:\n  ${unexpected.join('\n  ')}`);
  process.exit(1);
}
console.log(failed > 0 ? `\n${failed} known failures, nothing unexpected` : '\nall pass');
