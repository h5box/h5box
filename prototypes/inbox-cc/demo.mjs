#!/usr/bin/env node
// End-to-end minimal no-sysroot demonstration of compiling C programs inside
// h5box with @yowasp/clang + binaryen (prepare-wasm), installing them into
// /usr/bin, executing them as native WALI binaries inside the box, and
// comparing the outputs item-by-item against repo/host-compiled binaries.
//
// Usage:
//   node prototypes/inbox-cc/demo.mjs --clang /path/to/@yowasp/clang \
//     [--programs hello,jmp,procs,toolbox] [--compare-host] [--rootfs demo/rootfs.h5img]

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { createKernel, mount, mountImage, installFile } = await import(path.join(root, 'src/node/index.ts'));
const { SIGNAL_POLL_IMPORT, SIGNAL_POLL_MODULE, SIGNAL_WORD_IMPORT } = await import(path.join(root, 'src/wasm/module.ts'));
const { prepareWasm: hostPrepareWasm } = await import(path.join(root, 'tools/prepare-wasm.mjs'));

const CATALOG = {
  hello: {
    src: 'tests/programs/hello.c',
    repoBin: 'tests/programs/bin/hello.wasm',
    installAs: '/usr/bin/inbox-hello',
    run: async (exec) => {
      const r = await exec(['/usr/bin/inbox-hello', 'arg1', 'arg2'], { GREETING: 'from-inbox' });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /^hello from h5box\nargc=3\nargv\[0\]=\/usr\/bin\/inbox-hello\nargv\[1\]=arg1\nargv\[2\]=arg2\nHOME=\/root\nGREETING=from-inbox\npid>1=1 ppid=/);
      assert.equal(r.stderr, 'this goes to stderr\n');
      const rFail = await exec(['/usr/bin/inbox-hello', 'fail']);
      assert.equal(rFail.code, 3);
      return `exit=0 + fail=3, stdout=${JSON.stringify(r.stdout.split('\n')[0])}`;
    },
  },
  jmp: {
    src: 'tests/programs/jmp.c',
    repoBin: 'tests/programs/bin/jmp.wasm',
    installAs: '/usr/bin/inbox-jmp',
    run: async (exec) => {
      const r = await exec(['/usr/bin/inbox-jmp']);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.stdout, 'longjmp returned 7\njmp ok\n');
      return 'exit=0, setjmp/longjmp + fork passed';
    },
  },
  procs: {
    src: 'tests/programs/procs.c',
    repoBin: 'tests/programs/bin/procs.wasm',
    installAs: '/usr/bin/inbox-procs',
    run: async (exec) => {
      const r = await exec(['/usr/bin/inbox-procs']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /fork\+wait ok\n.*exec: child argv2=arg two FOO=bar HOME=\(null\)\nprocs ok\n/s);
      return 'exit=0, fork/wait/execve passed';
    },
  },
  toolbox: {
    src: 'userland/toolbox.c',
    repoBin: 'userland/bin/toolbox.wasm',
    installAs: '/usr/local/bin/toolbox',
    run: async (exec) => {
      const r = await exec(['/usr/local/bin/toolbox', 'sh', '-c', 'echo ok-from-inbox-toolbox']);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.stdout, 'ok-from-inbox-toolbox\n');
      return 'exit=0, sh applet ran command';
    },
  },
};

function parseArgs(argv) {
  const opts = {
    clangDir: process.env.YOWASP_CLANG || '',
    rootfs: path.join(root, 'demo/rootfs.h5img'),
    programs: ['hello', 'jmp', 'procs'],
    compareHost: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--clang') opts.clangDir = path.resolve(argv[++i]);
    else if (a === '--rootfs') opts.rootfs = path.resolve(argv[++i]);
    else if (a === '--programs') opts.programs = argv[++i].split(',').filter(Boolean);
    else if (a === '--compare-host') opts.compareHost = true;
    else if (a === '--help') {
      console.log('usage: node prototypes/inbox-cc/demo.mjs --clang <@yowasp/clang dir> [--programs hello,jmp,procs,toolbox] [--compare-host] [--rootfs FILE]');
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  return opts;
}

function inspectWasm(bytes) {
  const mod = new WebAssembly.Module(bytes);
  const imports = WebAssembly.Module.imports(mod).map((i) => `${i.module}.${i.name}:${i.kind}`).sort();
  const exports = WebAssembly.Module.exports(mod).map((e) => `${e.name}:${e.kind}`).sort();
  let i = 8;
  const uleb = () => {
    let r = 0, s = 0;
    while (true) {
      const b = bytes[i++];
      r |= (b & 0x7f) << s;
      if (!(b & 0x80)) return r;
      s += 7;
    }
  };
  const str = () => {
    const n = uleb();
    const s = new TextDecoder().decode(bytes.subarray(i, i + n));
    i += n;
    return s;
  };
  const features = [];
  let memory = null;
  let table = null;
  let funcCount = 0;
  while (i < bytes.length) {
    const id = bytes[i++];
    const size = uleb();
    const end = i + size;
    if (id === 0) {
      if (str() === 'target_features') {
        const cnt = uleb();
        for (let k = 0; k < cnt; k++) features.push(String.fromCharCode(bytes[i++]) + str());
      }
    } else if (id === 3) {
      funcCount = uleb();
    } else if (id === 4) {
      uleb(); // count
      i++; // elemtype
      const fl = uleb(), lo = uleb(), hi = fl & 1 ? uleb() : null;
      table = { min: lo, max: hi };
    } else if (id === 5) {
      uleb(); // count
      const fl = uleb(), lo = uleb(), hi = fl & 1 ? uleb() : null;
      memory = { shared: !!(fl & 2), min: lo, max: hi };
    }
    i = end;
  }
  return { size: bytes.length, funcCount, memory, table, imports, exports, features: features.sort() };
}

function findHostClang() {
  for (const c of [process.env.CLANG, 'clang-21', 'clang-20', 'clang-19', 'clang-18', 'clang'].filter(Boolean)) {
    const r = spawnSync(c, ['--version'], { encoding: 'utf8' });
    if (r.status === 0) return c;
  }
  return null;
}

function buildOnHost(clang, srcRel, outPath) {
  const flags = [
    '--target=wasm32-unknown-unknown', '-O2', '-g0', '-nostdlib', '-ffreestanding', '-fno-builtin',
    '-Wall', '-Wno-unused-function', '-Wno-unused-variable',
    `-ffile-prefix-map=${root}=.`, `-I${path.join(root, 'userland/include')}`,
    '-matomics', '-mbulk-memory', '-mmutable-globals',
    '-Wl,--shared-memory', '-Wl,--export-memory', '-Wl,--max-memory=2147483648',
    '-Wl,-z,stack-size=262144', '-Wl,--export-table',
  ];
  const env = { ...process.env, PATH: `${path.join(root, 'node_modules/.bin')}${path.delimiter}${process.env.PATH ?? ''}` };
  const t0 = performance.now();
  execFileSync(clang, [...flags, path.join(root, srcRel), '-o', outPath], { stdio: 'pipe', env });
  const t1 = performance.now();
  const raw = new Uint8Array(fs.readFileSync(outPath));
  const prep = hostPrepareWasm(raw, { optimize: true });
  const t2 = performance.now();
  if (prep.changed) fs.writeFileSync(outPath, prep.bytes);
  return { bytes: prep.bytes, compileMs: +(t1 - t0).toFixed(1), prepareMs: +(t2 - t1).toFixed(1), reason: prep.reason };
}

async function execInKernel(kernel, argv, extraEnv = {}) {
  const outChunks = [];
  const errChunks = [];
  const proc = await kernel.spawn({
    path: argv[0],
    argv,
    env: { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', HOME: '/root', USER: 'root', ...extraEnv },
    cwd: '/root',
    stdout: (d) => outChunks.push(d.slice()),
    stderr: (d) => errChunks.push(d.slice()),
  });
  const status = await kernel.waitExit(proc);
  const dec = (chunks) => Buffer.concat(chunks).toString('utf8');
  return {
    code: (status & 0x7f) === 0 ? (status >> 8) & 0xff : 128 + (status & 0x7f),
    stdout: dec(outChunks),
    stderr: dec(errChunks),
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.clangDir || !fs.existsSync(path.join(opts.clangDir, 'gen/bundle.js'))) {
    console.error('Missing @yowasp/clang. Pass --clang <dir> containing gen/bundle.js (see prototypes/inbox-cc/README.md).');
    process.exit(2);
  }
  const binaryenDir = path.join(root, 'node_modules/binaryen');
  if (!fs.existsSync(path.join(binaryenDir, 'index.js'))) {
    console.error('Missing node_modules/binaryen. Run `npm install` first.');
    process.exit(2);
  }
  if (!fs.existsSync(opts.rootfs)) {
    console.error(`Missing rootfs image: ${opts.rootfs}. Run \`npm run build:node && npm run build\` first.`);
    process.exit(2);
  }
  for (const name of opts.programs) {
    if (!CATALOG[name]) throw new Error(`unknown program "${name}"; choose from: ${Object.keys(CATALOG).join(', ')}`);
  }

  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-inbox-cc-'));
  try {
    // Stage inbox-cc.mjs, JS-compatible prepare-wasm.mjs (in-box node has no .ts stripping),
    // headers, and selected C sources.
    fs.mkdirSync(path.join(stage, 'include'), { recursive: true });
    fs.mkdirSync(path.join(stage, 'src'), { recursive: true });
    fs.mkdirSync(path.join(stage, 'out'), { recursive: true });
    fs.mkdirSync(path.join(stage, 'node_modules/binaryen'), { recursive: true });
    fs.copyFileSync(path.join(root, 'prototypes/inbox-cc/inbox-cc.mjs'), path.join(stage, 'inbox-cc.mjs'));
    fs.copyFileSync(path.join(root, 'userland/include/wali.h'), path.join(stage, 'include/wali.h'));
    fs.writeFileSync(
      path.join(stage, 'wasm-constants.mjs'),
      `export const SIGNAL_POLL_MODULE = ${JSON.stringify(SIGNAL_POLL_MODULE)};\n` +
      `export const SIGNAL_WORD_IMPORT = ${JSON.stringify(SIGNAL_WORD_IMPORT)};\n` +
      `export const SIGNAL_POLL_IMPORT = ${JSON.stringify(SIGNAL_POLL_IMPORT)};\n`,
    );
    const prepSrc = fs
      .readFileSync(path.join(root, 'tools/prepare-wasm.mjs'), 'utf8')
      .replace("from '../src/wasm/module.ts'", "from './wasm-constants.mjs'");
    fs.writeFileSync(path.join(stage, 'prepare-wasm.mjs'), prepSrc);

    const jobs = opts.programs.map((name) => {
      const entry = CATALOG[name];
      const dst = path.join(stage, 'src', `${name}.c`);
      fs.copyFileSync(path.join(root, entry.src), dst);
      return {
        name,
        inputs: [`/work/src/${name}.c`],
        includeDirs: ['/work/include'],
        output: `/work/out/${name}.wasm`,
        rawOut: `/work/out/${name}.raw.wasm`,
        prepare: true,
        optimize: true,
      };
    });
    fs.writeFileSync(path.join(stage, 'jobs.json'), JSON.stringify(jobs, null, 2));

    const kernel = createKernel({ jsExecutables: true, log: () => {} });
    try {
      await mountImage(kernel, new Uint8Array(fs.readFileSync(opts.rootfs)));
      await mount(kernel, '/opt/yowasp-clang', { type: 'host', directory: opts.clangDir }, true);
      await mount(kernel, '/work', { type: 'host', directory: stage }, false);
      await mount(kernel, '/work/node_modules/binaryen', { type: 'host', directory: binaryenDir }, true);

      console.log(`Building [${opts.programs.join(', ')}] inside h5box (/usr/bin/node + @yowasp/clang + binaryen)...`);
      const buildRes = await execInKernel(kernel, [
        '/usr/bin/node', '/work/inbox-cc.mjs',
        '--clang', '/opt/yowasp-clang',
        '--prepare-wasm', '/work/prepare-wasm.mjs',
        '--batch', '/work/jobs.json',
      ]);
      if (buildRes.code !== 0) {
        console.error('In-box build failed:\n', buildRes.stdout, buildRes.stderr);
        process.exit(1);
      }
      const report = JSON.parse(buildRes.stdout);
      console.log(`clang ${report.clangVersion}: preload=${report.clangPreloadMs} ms, binaryen load=${report.prepareLoadMs} ms`);

      const hostClang = opts.compareHost ? findHostClang() : null;
      if (opts.compareHost && !hostClang) console.warn('Warning: --compare-host requested but no host clang found');

      for (const r of report.results) {
        const entry = CATALOG[r.name];
        const builtPath = path.join(stage, 'out', `${r.name}.wasm`);
        installFile(kernel, builtPath, entry.installAs);

        const tr0 = performance.now();
        const runNote = await entry.run((argv, env) => execInKernel(kernel, argv, env));
        const runMs = +(performance.now() - tr0).toFixed(1);

        const inboxInfo = inspectWasm(fs.readFileSync(builtPath));
        const repoInfo = inspectWasm(fs.readFileSync(path.join(root, entry.repoBin)));
        const cmp = (a, b) => ({
          importsEq: JSON.stringify(a.imports) === JSON.stringify(b.imports),
          exportsEq: JSON.stringify(a.exports) === JSON.stringify(b.exports),
          memoryEq: JSON.stringify(a.memory) === JSON.stringify(b.memory),
          tableEq: JSON.stringify(a.table) === JSON.stringify(b.table),
          featuresEq: JSON.stringify(a.features) === JSON.stringify(b.features),
        });
        const vsRepo = cmp(inboxInfo, repoInfo);
        assert.ok(vsRepo.importsEq && vsRepo.exportsEq && vsRepo.memoryEq && vsRepo.tableEq, `${r.name}: ABI mismatch vs repo`);

        console.log(`\n[${r.name}]`);
        console.log(`  in-box: compile+link=${r.compileMs} ms (raw ${r.rawBytes} B), prepare=${r.prepareMs} ms (final ${r.finalBytes} B: ${r.reason})`);
        console.log(`  exec ${entry.installAs}: ${runNote} (${runMs} ms)`);
        console.log(`  vs repo (${entry.repoBin}, ${repoInfo.size} B): ${JSON.stringify(vsRepo)}`);

        if (hostClang) {
          const hostOut = path.join(stage, 'out', `${r.name}.host.wasm`);
          const h = buildOnHost(hostClang, entry.src, hostOut);
          const hostInfo = inspectWasm(h.bytes);
          console.log(`  vs host (${hostClang}, ${hostInfo.size} B, compile=${h.compileMs} ms, prepare=${h.prepareMs} ms): ${JSON.stringify(cmp(inboxInfo, hostInfo))}`);
        }
      }
      console.log('\nAll in-box compiled programs built, prepared, installed, and passed execution inside h5box.');
    } finally {
      kernel.stop();
    }
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
