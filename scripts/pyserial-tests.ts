#!/usr/bin/env node
// Runs pyserial's own tests in a box, against /dev/ttyUSB0 over a loopback plug (tests/integration/fake-serial.mjs:
// TXD to RXD, RTS to CTS, DTR to DSR and DCD, which is the plug pyserial's tests ask for). docs/serial.md has the
// results. pyserial is not in the repository: its source package is downloaded to a temporary directory (the
// version and digest below), or taken unpacked from --dir. Its code runs in the box only.
//
//   node scripts/pyserial-tests.ts [--dir <unpacked pyserial-3.5>] [--rootfs demo/rootfs.h5img] [-v] [test_file.py ...]
//
// Each test file is run as pyserial's README says (python3 test/<file> <port>): run_all_tests.py needs
// unittest.findTestCases, which the box's Python (3.13 and later) no longer has. Exit status: 1 if a file failed.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createKernel, installTree, mountImage, run } from '../src/node/index.ts';
import { createFakeSerial } from '../tests/integration/fake-serial.mjs';

const PYSERIAL = {
  version: '3.5',
  url: 'https://files.pythonhosted.org/packages/1e/7d/ae3f0a63f41e4d2f6cb66a5b57197850f919f59e558159a4dd3a818f5082/pyserial-3.5.tar.gz',
  sha256: '3c77e014170dfffbd816e6ffc205e9842efb10be9f58ec16d3e8675b4925cddb',
};
/** A test file's time, at most: one that waits for a port's answer for ever ends here. */
const FILE_TIMEOUT_MS = 180_000;

const root = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const take = (flag: string): string | undefined => {
  const i = args.indexOf(flag);
  return i < 0 ? undefined : args.splice(i, 2)[1];
};
const given = take('--dir');
const rootfs = path.resolve(take('--rootfs') ?? path.join(root, 'demo/rootfs.h5img'));
const verbose = args.includes('-v');
const only = args.filter((a) => a !== '-v');

if (!existsSync(rootfs)) {
  console.error(`pyserial-tests: no ${rootfs}: npm run build writes it (with Python, from demo/apps)`);
  process.exit(2);
}

/** The unpacked source package: --dir, or downloaded, checked and unpacked in a temporary directory. */
async function source(): Promise<{ dir: string; temporary: string | null }> {
  if (given) return { dir: path.resolve(given), temporary: null };
  const temporary = mkdtempSync(path.join(tmpdir(), 'h5box-pyserial-'));
  const response = await fetch(PYSERIAL.url);
  if (!response.ok) throw new Error(`${PYSERIAL.url}: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== PYSERIAL.sha256) throw new Error(`pyserial-${PYSERIAL.version}.tar.gz: sha256 ${digest}, not ${PYSERIAL.sha256}`);
  const archive = path.join(temporary, 'pyserial.tar.gz');
  writeFileSync(archive, bytes);
  execFileSync('tar', ['-xzf', archive, '-C', temporary]);
  return { dir: path.join(temporary, `pyserial-${PYSERIAL.version}`), temporary };
}

const { dir, temporary } = await source();
let failed = 0;
try {
  const fake = createFakeSerial();
  // Bytes take the time they take on a wire at the port's speed: the tests of timeouts count on it.
  fake.grant({ usbVendorId: 0x1a86, usbProductId: 0x7523, rate: 'baud' });
  const kernel = createKernel({ serialPorts: fake.serial, serial: true, log: (level, message) => level === 'error' && console.error(message) });
  try {
    await mountImage(kernel, new Uint8Array(readFileSync(rootfs)));
    installTree(kernel, path.join(dir, 'serial'), '/opt/pyserial/serial');
    installTree(kernel, path.join(dir, 'test'), '/opt/pyserial/test');
    const files = readdirSync(path.join(dir, 'test'))
      .filter((f) => /^test.*\.py$/.test(f) && (only.length === 0 || only.includes(f)))
      .sort();
    console.log(`pyserial ${PYSERIAL.version} from ${given ? dir : PYSERIAL.url}`);
    for (const file of files) {
      // A file that takes the port takes it as its first argument (and then runs verbosely); the others take none.
      const takesPort = /\bPORT = sys\.argv\[1\]/.test(readFileSync(path.join(dir, 'test', file), 'utf8'));
      const r = await run(kernel, {
        path: '/usr/bin/python3',
        argv: ['python3', file, ...(takesPort ? ['/dev/ttyUSB0'] : verbose ? ['-v'] : [])],
        cwd: '/opt/pyserial/test',
        env: { PATH: '/usr/bin:/bin', HOME: '/root', PYTHONPATH: '/opt/pyserial', PYTHONDONTWRITEBYTECODE: '1' },
        timeoutMs: FILE_TIMEOUT_MS,
      });
      const out = r.stderr + r.stdout;
      const ran = /^Ran (\d+) tests? in ([\d.]+)s/m.exec(out);
      const verdict = /^(OK|FAILED)(?: \((.*)\))?$/m.exec(out);
      // A file whose tests all need a module this pyserial has not (unittest then exits with 5): nothing to run.
      const none = r.code === 5 && /^NO TESTS RAN$/m.test(out);
      const ok = r.code === 0 || none;
      if (!ok) failed++;
      const how = r.signal ? `killed (signal ${r.signal}${r.signal === 9 ? `: took more than ${FILE_TIMEOUT_MS / 1000} s` : ''})` : ran ? `${ran[1]} tests in ${ran[2]} s: ${verdict ? verdict[0] : `exit ${r.code}`}` : `exit ${r.code}`;
      console.log(`${none ? 'none' : ok ? 'ok  ' : 'FAIL'} ${file}: ${none ? 'no tests ran' : how}`);
      if (!ok || verbose) console.log(out.replace(/^/gm, '    '));
    }
    console.log(failed ? `${failed} of ${files.length} test files failed` : `all ${files.length} test files passed`);
  } finally {
    kernel.stop();
  }
} finally {
  if (temporary) rmSync(temporary, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
