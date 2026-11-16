// FFmpeg built with the real C toolchain (tools/toolchain/build-ffmpeg.sh), in
// a box booted from the demo's root filesystem (BusyBox as the system,
// /usr/bin/ffprobe a link to /usr/bin/ffmpeg). ffmpeg.wasm and BusyBox are
// optional third-party files in demo/apps; the suite skips itself without
// them. The cases live in ffmpeg-cases.ts, which the browser test runs too.
// Here also: Node's child_process and Python's subprocess driving ffmpeg
// through pipes (with the Node runtime and python3 from demo/apps).

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { run } from '../../src/node/index.ts';
import { FF_CASES, FF_VARS } from './ffmpeg-cases.ts';
import { APPS_DIR, bootRootfs, hasApp, hasNode, type TestKernel } from './helpers.ts';

const ENV = { HOME: '/root', PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', TERM: 'xterm-256color' };
const ready = hasApp('ffmpeg') && hasApp('busybox');
const python = hasApp('python3') && existsSync(join(APPS_DIR, 'python3-lib.tar.gz'));

/** Runs a BusyBox shell script; fails on a non-zero exit or any stderr. */
async function sh(t: TestKernel, script: string, timeoutMs = 180000): Promise<string> {
  const r = await run(t.kernel, { path: '/bin/busybox', argv: ['sh', '-c', script], env: ENV, cwd: '/root', timeoutMs });
  assert.equal(r.code, 0, `exit ${r.code}, signal ${r.signal}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`);
  assert.equal(r.stderr, '', `unexpected output on stderr\n--- stdout\n${r.stdout}`);
  return r.stdout;
}

/** Kernel log lines that say a process faulted or called a system call the kernel does not have. */
const problems = (t: TestKernel): string[] => t.logs.filter((l) => /fatal:|unimplemented import /.test(l));

describe('ffmpeg (built with tools/toolchain/build-ffmpeg.sh)', { skip: !ready }, () => {
  let t: TestKernel;
  before(async () => {
    t = await bootRootfs({ kernel: { jsExecutables: true } });
  });
  after(() => t?.stop());

  for (const c of FF_CASES) {
    it(c.name, async () => {
      assert.equal(await sh(t, FF_VARS + c.script), c.expected);
    });
  }

  it('Node.js spawns ffmpeg with pipes (child_process)', { skip: !hasNode() && 'no Node.js runtime in demo/apps' }, async () => {
    const script = String.raw`
      const { spawn } = require('node:child_process');
      const ff = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 's16le', '-ar', '8000', '-ac', '1', '-i', 'pipe:0',
        '-af', 'volume=0.5', '-f', 's16le', 'pipe:1']);
      const input = Buffer.alloc(16000);
      for (let i = 0; i < 8000; i++) input.writeInt16LE(i % 2 ? 1000 : -1000, i * 2);
      const out = [];
      ff.stdout.on('data', (d) => out.push(d));
      ff.on('close', (code) => {
        const pcm = Buffer.concat(out);
        console.log(code, pcm.length, pcm.readInt16LE(0), pcm.readInt16LE(2));
      });
      ff.stdin.end(input);
    `;
    assert.equal(await sh(t, `cd /tmp && cat > spawn.js <<'EOF'\n${script}\nEOF\nnode spawn.js`), '0 16000 -500 500\n');
  });

  it('Python runs ffmpeg with pipes (subprocess)', { skip: !python && 'no python3 in demo/apps' }, async () => {
    const script = String.raw`
import subprocess, struct
pcm = struct.pack('<8000h', *[(1000 if i % 2 else -1000) for i in range(8000)])
r = subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-f', 's16le', '-ar', '8000', '-ac', '1', '-i', '-',
                    '-c:a', 'flac', '-f', 'flac', '-'], input=pcm, capture_output=True, check=True)
back = subprocess.run(['ffmpeg', '-loglevel', 'error', '-i', '-', '-f', 's16le', '-'], input=r.stdout, capture_output=True, check=True)
info = subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'stream=codec_name,sample_rate', '-of', 'csv=p=0', '-'],
                      input=r.stdout, capture_output=True, check=True)
print(back.stdout == pcm, info.stdout.decode().strip())
`;
    assert.equal(await sh(t, `cd /tmp && cat > run.py <<'EOF'\n${script}\nEOF\npython3 run.py`), 'True flac,8000\n');
  });

  it('no process faulted or called an unimplemented system call', () => {
    assert.deepEqual(problems(t), []);
  });
});
