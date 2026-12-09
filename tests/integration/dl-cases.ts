// Cases of dynamic loading (docs/dynamic-loading.md) that Node
// (dl.test.ts) and the browsers (tests/e2e/steps/78-dl.mjs) both run: the
// program tests/programs/bin/dl/dltest.wasm and its libraries
// tests/programs/bin/dl/*.so, which the tests put into the box (the
// libraries in LIB_DIR); files that must be refused are made here.

export const LIB_DIR = '/opt/dl';
export const BAD_DIR = '/tmp/dlbad';
/** Where dltest lots puts its copies of libbasic.so. */
export const LOTS_DIR = '/tmp/dllots';

export interface DlCase {
  name: string;
  /** dltest's arguments; `$PROG` is the path of dltest in the box. */
  args: string[];
  /** Lines the output must have, besides no "FAIL" and exit status 0 (unless `status`). */
  expect: RegExp[];
  status?: number;
  /** Why the browser runs this representative case (with docs/testing.md record where applicable). */
  browser?: string;
}

const lib = (n: string): string => `${LIB_DIR}/${n}`;

/** Full dlopen suite for Node; entries with `browser` also run in 78-dl.mjs. */
export const DL_CASES: DlCase[] = [
  { name: 'dl: loads a library: symbols, data, relocations, GOT, weak symbols, TLS, dlclose', args: ['basic', LIB_DIR], expect: [/^basic: 0 failure\(s\)$/m] },
  { name: 'dl: a library that needs another one ($ORIGIN), RTLD_GLOBAL', args: ['needed', LIB_DIR], expect: [/^needed: 0 failure\(s\)$/m] },
  {
    name: 'dl: threads that were blocked, spinning, created later; TLS of each',
    browser: 'dlopen across blocked, spinning and new browser Web Workers with per-thread TLS',
    args: ['threads', LIB_DIR],
    expect: [/^ok thread S \(was spinning\)/m, /^ok thread created later/m, /^threads: 0 failure\(s\)$/m],
  },
  { name: 'dl: fork: the child has the libraries, their data, and loads more', args: ['fork', LIB_DIR], expect: [/^child: bad=0$/m, /^fork: 0 failure\(s\)$/m] },
  {
    name: 'dl: fork with the frame of a library without Asyncify on the stack fails',
    args: ['forkcb', lib('libsj-eh.so')],
    expect: [/^forkcb: callback returned -38$/m, /^forkcb: fork from the library returned Function not implemented$/m],
  },
  {
    name: 'dl: setjmp/longjmp inside a library (WebAssembly exceptions), also out of a function called through its table',
    browser: 'WebAssembly exceptions (setjmp/longjmp) inside a dynamically loaded .so across V8, SpiderMonkey and JSC',
    args: ['sjdepth', lib('libsj-eh.so')],
    expect: [/^ok longjmp inside the library out of a function called through its table: 5$/m, /^fork: ok$/m],
  },
  { name: 'dl: the larger library (SQLite)', args: ['bench', lib('libsqlite.so'), '2000', '2'], expect: [/^bench: dlopen [\d.]+ ms$/m, /^bench: sqlbench\(2000\) = -718041488 in/m] },
  {
    name: 'dl: 255 libraries in a process, each called; the 256th is refused; a waiting thread, a new thread and a forked child call them all; dlclose() frees no entry',
    args: ['lots', lib('libbasic.so'), LOTS_DIR, '256'],
    expect: [
      new RegExp(`^lots: 255 loaded; then ${LOTS_DIR}/l255\\.so: more than 255 libraries are loaded$`, 'm'),
      /^ok each library has its own data$/m,
      /^ok a thread that waited all along calls each of them$/m,
      /^ok a thread started now calls each of them$/m,
      /^ok a forked child calls each of them$/m,
      // dlclose() unloads nothing: the entries stay.
      /^ok closing them made no room for another$/m,
      /^lots: 0 failure\(s\)$/m,
    ],
  },
];

/**
 * How many entries the registry of loaded libraries has in a program (h5box_dl.h: max_libs, the main program's
 * among them), from its header in the program's data; null if it is not there in one piece.
 */
export function registryEntries(program: Uint8Array): number | null {
  // magic "h5dl", version 1, gen 0, ack 0, then max_libs.
  const head = [0x68, 0x35, 0x64, 0x6c, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (let i = program.indexOf(head[0]); i >= 0 && i + head.length + 4 <= program.length; i = program.indexOf(head[0], i + 1)) {
    if (head.every((b, k) => program[i + k] === b)) return new DataView(program.buffer, program.byteOffset + i + head.length, 4).getInt32(0, true);
  }
  return null;
}

/** A file to refuse, the message dlerror() must have. */
export interface BadFile {
  path: string;
  /** Made by badFiles(), or one of the box's. */
  bytes?: Uint8Array;
  error: RegExp;
}

const leb = (n: number): number[] => {
  const out: number[] = [];
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    out.push(b);
  } while (n > 0);
  return out;
};
const str = (s: string): number[] => {
  const b = [...new TextEncoder().encode(s)];
  return [...leb(b.length), ...b];
};
const section = (id: number, body: number[]): number[] => [id, ...leb(body.length), ...body];

/**
 * A minimal library: dylink.0 (its memory and the libraries it needs), and
 * imports only: h5box.side_depth unless `prepared` is false (what
 * prepare-wasm adds), wali.setjmp if `setjmp`.
 */
export function syntheticLibrary(o: { needed?: string[]; memorySize?: number; prepared?: boolean; setjmp?: boolean; padding?: number } = {}): Uint8Array {
  const dylink = [...str('dylink.0'), ...section(1, [...leb(o.memorySize ?? 0), 0, 0, 0])];
  if (o.needed?.length) dylink.push(...section(2, [...leb(o.needed.length), ...o.needed.flatMap(str)]));
  const imports: number[][] = [];
  if (o.prepared !== false) imports.push([...str('h5box'), ...str('side_depth'), 3, 0x7f, 1]);
  if (o.setjmp) imports.push([...str('wali'), ...str('setjmp'), 0, 0]);
  const out = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...section(0, dylink)];
  if (o.setjmp) out.push(...section(1, [1, 0x60, 1, 0x7f, 1, 0x7f]));
  if (imports.length) out.push(...section(2, [imports.length, ...imports.flat()]));
  return o.padding ? padded(new Uint8Array(out), o.padding) : new Uint8Array(out);
}

/** A module with a custom section of `bytes` zeros at its end: a larger file, the same library. */
export function padded(module: Uint8Array, bytes: number): Uint8Array {
  const head = [...str('h5box.padding')];
  const size = leb(head.length + bytes);
  const out = new Uint8Array(module.length + 1 + size.length + head.length + bytes);
  out.set(module);
  out.set([0, ...size, ...head], module.length);
  return out;
}

/** Checks from docs/dynamic-loading.md, 安全边界与校验上限: every file is refused with a message, the process goes on. */
export function badFiles(basic: Uint8Array): BadFile[] {
  const garbled = basic.slice();
  for (let i = Math.floor(garbled.length * 0.6); i < garbled.length * 0.6 + 64; i += 3) garbled[i] ^= 0x5a;
  return [
    { path: '/nonexistent/lib.so', error: /cannot open shared object file: No such file or directory/ },
    { path: LIB_DIR, error: /not a regular file/ },
    { path: `${BAD_DIR}/text.so`, bytes: new TextEncoder().encode('this is not a library\n'), error: /not a WebAssembly module/ },
    { path: '$PROG', error: /not a shared library \(no dylink\.0 section\)/ },
    { path: `${BAD_DIR}/truncated.so`, bytes: basic.slice(0, 1000), error: /invalid module: section out of bounds/ },
    { path: `${BAD_DIR}/huge.so`, bytes: syntheticLibrary({ memorySize: 2 ** 31 }), error: /asks for 2147483648 bytes of memory/ },
    { path: `${BAD_DIR}/garbled.so`, bytes: garbled, error: /invalid module: / },
    { path: `${BAD_DIR}/setjmp.so`, bytes: syntheticLibrary({ setjmp: true }), error: /uses setjmp\(\) but did not go through Asyncify/ },
    { path: `${BAD_DIR}/unprepared.so`, bytes: syntheticLibrary({ prepared: false }), error: /not prepared for h5box/ },
    { path: lib('libunres.so'), error: /undefined symbol: does_not_exist_anywhere/ },
    { path: lib('libsig.so'), error: /main_func/ },
    { path: lib('libcxx-imports.so'), error: /undefined symbol: / },
    {
      path: `${BAD_DIR}/needs16.so`,
      bytes: syntheticLibrary({ needed: Array.from({ length: 16 }, (_, i) => `lib${i}.so`) }),
      error: /lists 16 needed libraries \(at most 15\)/,
    },
  ];
}

/** Whether dltest's output `out` with exit status `code` is what `c` expects: null, or what is wrong. */
export function checkCase(c: DlCase, code: number | null, out: string): string | null {
  if (code !== (c.status ?? 0)) return `exit status ${code}`;
  const failed = /^FAIL .*$/m.exec(out);
  if (failed) return failed[0];
  for (const re of c.expect) if (!re.test(out)) return `no ${re} in the output`;
  return null;
}

/** Whether `out` of `dltest errors <files>` shows every file refused as it should be. */
export function checkRefused(files: BadFile[], prog: string, out: string): string | null {
  if (!/^still alive$/m.test(out)) return 'the process did not go on';
  for (const f of files) {
    const path = f.path === '$PROG' ? prog : f.path;
    const line = out.split('\n').find((l) => l.includes(` ${path}: `));
    if (!line?.startsWith('ok refused ')) return `${path}: ${line ?? 'no line'}`;
    if (!f.error.test(line)) return `${path}: ${line} (expected ${f.error})`;
  }
  return null;
}
