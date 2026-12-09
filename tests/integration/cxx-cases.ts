// C++ exceptions in a box (docs/dynamic-loading.md, C++ 异常), cases that Node
// (cxx.test.ts) and the browsers (tests/e2e/steps/79-cxx.mjs) both run, and the
// engine behaviour the runtime relies on (src/shared/unwind.ts).

/**
 * What WebAssembly's catch_all does with what JavaScript throws through it, in
 * this realm (a page, a worker, Node): self-contained, for page.evaluate. A C++
 * cleanup (catch_all, a destructor, rethrow) must run for a plain object and be
 * passed by the error of a trap, also when JavaScript throws that error again
 * and again; the same for a handler that keeps what it caught, in the legacy
 * encoding (try/catch_all, what wali-c++ emits) and the new one (try_table).
 */
export function catchAllProbe(): Record<string, string | number> {
  const leb = (n: number): number[] => {
    const out: number[] = [];
    do {
      let b = n & 0x7f;
      n >>>= 7;
      if (n) b |= 0x80;
      out.push(b);
    } while (n);
    return out;
  };
  const str = (s: string): number[] => [...leb(s.length), ...[...s].map((c) => c.charCodeAt(0))];
  const sec = (id: number, body: number[]): number[] => [id, ...leb(body.length), ...body];
  // Types: 0 [] -> [], 1 [] -> [i32]; imports env.<names> of type 0; one function of type 1, exported as "run".
  const module = (imports: string[], body: number[]): WebAssembly.Module => {
    const fn = [0, ...body];
    const bytes = [
      ...[0, 0x61, 0x73, 0x6d, 1, 0, 0, 0],
      ...sec(1, [2, 0x60, 0, 0, 0x60, 0, 1, 0x7f]),
      ...sec(2, [imports.length, ...imports.flatMap((n) => [...str('env'), ...str(n), 0, 0])]),
      ...sec(3, [1, 1]),
      ...sec(7, [1, ...str('run'), 0, imports.length]),
      ...sec(10, [1, ...leb(fn.length), ...fn]),
    ];
    return new WebAssembly.Module(new Uint8Array(bytes));
  };
  // try { imp() } catch_all { cleanup(); rethrow }; 0
  const cleanup = module(['imp', 'cleanup'], [0x06, 0x40, 0x10, 0, 0x19, 0x10, 1, 0x09, 0, 0x0b, 0x41, 0, 0x0b]);
  // try { imp(); return 0 } catch_all { return 1 }; 2
  const legacy = module(['imp'], [0x06, 0x40, 0x10, 0, 0x41, 0, 0x0f, 0x19, 0x41, 1, 0x0f, 0x0b, 0x41, 2, 0x0b]);
  // block { try_table (catch_all 0) { imp(); return 0 } }; 1
  let exnref: WebAssembly.Module | string;
  try {
    exnref = module(['imp'], [0x02, 0x40, 0x1f, 0x40, 1, 2, 0, 0x10, 0, 0x41, 0, 0x0f, 0x0b, 0x0b, 0x41, 1, 0x0b]);
  } catch (err) {
    exnref = `not supported: ${(err as Error).message}`;
  }
  const trap = new WebAssembly.Instance(module([], [0x00, 0x0b])).exports.run as () => number;
  let trapError: unknown = null;
  try {
    trap();
  } catch (err) {
    trapError = err;
  }
  const out: Record<string, string | number> = {};
  const outcome = (run: () => number, thrown: unknown): string => {
    try {
      return run() === 1 ? 'caught' : 'returned';
    } catch (err) {
      return err === thrown ? 'went through' : 'another error';
    }
  };
  for (const [name, thrown] of Object.entries({ 'a plain object': { kind: 'exec' }, "a trap's error": trapError })) {
    let cleanups = 0;
    const inst = new WebAssembly.Instance(cleanup, {
      env: {
        imp: () => {
          throw thrown;
        },
        cleanup: () => cleanups++,
      },
    });
    const run = inst.exports.run as () => number;
    const first = outcome(run, thrown);
    let again = 0;
    for (let i = 0; i < 100; i++) if (outcome(run, thrown) === 'went through') again++;
    out[`cleanup, ${name}`] = `${first}, cleanup ran ${cleanups} times; went through ${again} of 100 more`;
    for (const [encoding, mod] of Object.entries({ legacy, exnref })) {
      if (typeof mod === 'string') {
        out[`catch_all (${encoding}), ${name}`] = mod;
        continue;
      }
      const inner = new WebAssembly.Instance(mod, {
        env: {
          imp: () => {
            throw thrown;
          },
        },
      }).exports.run as () => number;
      let innerResult = -1;
      const outer = new WebAssembly.Instance(mod, { env: { imp: () => void (innerResult = inner()) } }).exports.run as () => number;
      const r = outcome(outer, thrown);
      out[`catch_all (${encoding}), ${name}`] = innerResult === 1 ? 'the inner one caught it' : `both: ${r}`;
    }
  }
  return out;
}

/** What catchAllProbe() must give, everywhere. */
export const CATCH_ALL_EXPECTED: Record<string, string> = {
  'cleanup, a plain object': 'went through, cleanup ran 101 times; went through 100 of 100 more',
  "cleanup, a trap's error": 'went through, cleanup ran 0 times; went through 100 of 100 more',
  'catch_all (legacy), a plain object': 'the inner one caught it',
  'catch_all (exnref), a plain object': 'the inner one caught it',
  "catch_all (legacy), a trap's error": 'both: went through',
  "catch_all (exnref), a trap's error": 'both: went through',
};

/** Where the tests put the libraries of cxxdl (tests/programs/bin/cxx/*.so). */
export const CXX_DIR = '/opt/cxx';

export interface CxxCase {
  name: string;
  /** The program (tests/programs/bin/cxx/<prog>.wasm) and its arguments; `$DIR` is CXX_DIR. */
  prog: 'cxxexc' | 'cxxdl';
  args: string[];
  /** Lines the output (stdout and stderr) must have, besides no "FAIL". */
  expect: RegExp[];
  /** Lines it must not have. */
  absent?: RegExp[];
  /** The exit status, 128 + the signal for a signal (default 0). */
  status?: number;
  /** Why the browser runs this representative case (with docs/testing.md record where applicable). */
  browser?: string;
}

const DESTRUCTOR = /^destructor: /m;

export const CXX_CASES: CxxCase[] = [
  {
    name: 'c++: throw and catch: by type, a base class, catch (...) and rethrow, through destructors and a C frame, bad_alloc',
    prog: 'cxxexc',
    args: ['throw'],
    expect: [/^destructor: thrower$/m, /^destructor: inner\ndestructor: outer$/m, /^ok through the frame of a C function/m, /^throw: 0 failure\(s\)$/m],
  },
  {
    name: 'c++: an exception nobody catches ends the process as std::terminate does: a line saying what, then abort()',
    prog: 'cxxexc',
    args: ['uncaught'],
    expect: [/^libc\+\+abi: terminating due to uncaught exception of type std::runtime_error: boom 2$/m],
    status: 128 + 6,
  },
  {
    name: "c++: execve() with destructors on the stack runs none of the old image's",
    prog: 'cxxexc',
    args: ['exec', '/bin/echo'],
    expect: [/^exec done$/m],
    absent: [DESTRUCTOR],
  },
  {
    name: 'c++: exit() runs static destructors and atexit handlers, none of the frames on the stack',
    prog: 'cxxexc',
    args: ['exit'],
    expect: [/^atexit handler$/m, /^destructor: static object$/m],
    absent: [/^destructor: (frame that calls exit|inside try)$/m],
    status: 3,
  },
  {
    name: "c++: pthread_exit() runs none of the thread's destructors (musl does not unwind)",
    prog: 'cxxexc',
    args: ['thread'],
    expect: [/^ok joined a thread that called pthread_exit$/m],
    absent: [/^destructor: thread's/m],
  },
  {
    name: 'c++: the process ends while a thread waits in read(): none of its destructors runs',
    prog: 'cxxexc',
    args: ['killed'],
    expect: [/^thread waits$/m, /^exiting$/m],
    absent: [DESTRUCTOR],
  },
  {
    name: 'c++: fork() outside a try block, inside one and deeper down; the child throws to the handler',
    prog: 'cxxexc',
    args: ['fork'],
    expect: [/^fork: 0 failure\(s\)$/m],
  },
  {
    name: 'c++: fork() and setjmp() in a catch block or a destructor an exception runs are refused (Asyncify cannot unwind there)',
    prog: 'cxxexc',
    args: ['forkcatch'],
    expect: [/^forkcatch: 0 failure\(s\)$/m],
  },
  {
    name: 'c++: longjmp() of C code over C++ frames runs no destructor; setjmp in a C library under a try block',
    prog: 'cxxexc',
    args: ['setjmp'],
    expect: [/^setjmp: 0 failure\(s\)$/m],
    absent: [/^destructor: C\+\+ frame under the longjmp$/m],
  },
  {
    name: 'c++: across libraries: each way of throwing and catching, by type, rethrow, dynamic_cast, in a thread',
    browser: 'C++ WebAssembly exceptions and dynamic_cast across .so libraries and browser worker threads (V8/SpiderMonkey/JSC)',
    prog: 'cxxdl',
    args: ['cross', '$DIR'],
    expect: [/^cross: 0 failure\(s\)$/m],
  },
  {
    name: 'c++: across libraries in a forked child',
    prog: 'cxxdl',
    args: ['fork', '$DIR'],
    expect: [/^fork: 0 failure\(s\)$/m],
  },
  {
    name: 'c++: an exception a library throws that nobody catches: std::terminate of the program says what',
    prog: 'cxxdl',
    args: ['uncaught', '$DIR'],
    expect: [/^libc\+\+abi: terminating due to uncaught exception of type std::runtime_error: runtime_error from libcxa$/m],
    status: 128 + 6,
  },
];

/** Whether the output `out` with exit status `status` is what `c` expects: null, or what is wrong. */
export function checkCxx(c: CxxCase, status: number, out: string): string | null {
  if (status !== (c.status ?? 0)) return `exit status ${status}`;
  const failed = /^FAIL .*$/m.exec(out);
  if (failed) return failed[0];
  for (const re of c.expect) if (!re.test(out)) return `no ${re} in the output`;
  for (const re of c.absent ?? []) if (re.test(out)) return `${re} in the output`;
  return null;
}
