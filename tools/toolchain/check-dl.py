#!/usr/bin/env python3
# The toolchain's checks for dynamic loading (docs/toolchain.md, "共享库"):
# builds a program that can load libraries, side modules in C, C++ (also with
# exceptions) and Rust, and plain programs, and checks what they are made of. Run it in the toolchain
# image from the repository root; in the Rust image the Rust checks run too:
#
#   H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust:w12 H5BOX_DOCKER_ARGS='-e CARGO_HOME=/work/.cargo-home' \
#     tools/toolchain/run.sh python3 tools/toolchain/check-dl.py [out-dir]
#
# Each check prints "ok" or "FAIL" with the reason, and the script exits 1 if
# one failed. The "default" lines are the LLVM defaults wali-cc and the image
# work around, as they are now: when one says "CHANGED" after an upgrade, the
# workaround may no longer be needed (or something else broke). Nothing here
# runs a program: what the programs do in a box is the tests' (the committed
# musl-dl.wasm) and the dynamic-loading prototype's. out-dir (default
# out/check-dl) gets the sources, what was built, and check.log with every
# command and its output.
import os
import re
import shutil
import subprocess
import sys

SYSROOT = os.environ.get("WALI_SYSROOT", "/opt/wali/sysroot")
LLVM = os.environ.get("WALI_LLVM", "/opt/llvm") + "/bin"
TARGET = "wasm32-unknown-linux-muslwali"
REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
out = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else "out/check-dl")
log = None
failed = []
notes = []

# --- the sources -----------------------------------------------------------------

SOURCES = {
    # The program that loads libraries: what a side module may take from it.
    "main.c": r"""
#include <dlfcn.h>
#include <stdio.h>
int main_counter;
int main_func(int x) { return 2 * x; }
__attribute__((weak)) int main_weak_defined(void) { return 5; }
_Thread_local int main_tls = 11;
int main(int argc, char **argv) {
  void *h = dlopen(argc > 1 ? argv[1] : "libside.so", RTLD_NOW);
  if (!h) { printf("dlopen: %s\n", dlerror()); return 1; }
  int (*add)(int, int) = (int (*)(int, int))dlsym(h, "lib_add");
  printf("lib_add: %d, main_tls %d\n", add ? add(1, 2) : -1, main_tls);
  return dlclose(h);
}
""",
    # A side module that needs what a C extension needs: its own data, bss and
    # TLS, data relocations, the program's data and functions, weak symbols,
    # a constructor, libc.
    "side.c": r"""
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
extern int main_counter;
extern int main_func(int);
extern int main_weak_defined(void) __attribute__((weak));
extern int nobody_defines_this(void) __attribute__((weak));
extern int nobody_defines_this_data __attribute__((weak));
int lib_data = 42;
int lib_bss;
static int (*lib_fp)(int) = main_func;
static int *lib_counter_ptr = &main_counter;
const char *lib_str = "hello from a side module";
_Thread_local int lib_tls = 7;
static _Atomic int lib_atomic;
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
__attribute__((constructor)) static void lib_ctor(void) { lib_bss = main_func(10); }
int lib_add(int a, int b) { return a + b + lib_data; }
int lib_call_main(int x) { return lib_fp(x) + main_func(x) + ++*lib_counter_ptr; }
void *lib_addr_lib_add(void) { return (void *)lib_add; }
void *lib_addr_main_func(void) { return (void *)main_func; }
void *lib_addr_printf(void) { return (void *)printf; }
int lib_weak(void) {
  return (main_weak_defined ? main_weak_defined() : -1) + (nobody_defines_this ? 1 : 0) + (&nobody_defines_this_data ? 2 : 0);
}
int lib_tls_next(void) { return lib_tls++; }
int lib_atomic_add(int v) { return atomic_fetch_add(&lib_atomic, v) + v; }
int lib_locked_add(int v) {
  pthread_mutex_lock(&lock);
  int r = lib_data += v;
  pthread_mutex_unlock(&lock);
  return r;
}
int lib_printf(const char *who) {
  char *s = malloc(64);
  snprintf(s, 64, "%s for %s", lib_str, who);
  int n = printf("%s (%zu)\n", s, strlen(s));
  free(s);
  return n;
}
""",
    "dep.c": "int dep_value = 1000;\nint dep_twice(int x) { return 2 * x + dep_value; }\n",
    "use.c": "extern int dep_value;\nint dep_twice(int);\nint use_dep(int x) { dep_value++; return dep_twice(x); }\n",
    # Another module's TLS variable: wasm-ld cannot relocate it (a known limit).
    "maintls.c": "extern _Thread_local int main_tls;\nint maintls_get(void) { return main_tls; }\n",
    # long double (binary128) and __int128: compiler-rt calls, linked into the module.
    "ld.c": r"""
#include <stdio.h>
#include <stdlib.h>
double ld_mix(double a, double b) {
  long double x = a, y = b;
  return (double)(x * y + x / y - (long double)(int)(x - y));
}
long long i128_mix(long long a, long long b) { return (long long)((__int128)a * b / 7 % 1000000007); }
int ld_format(char *buf, int cap, const char *text) { return snprintf(buf, cap, "%.30Lg", strtold(text, 0)); }
""",
    # setjmp/longjmp lowered to WebAssembly exceptions, inside the module.
    "sj.c": r"""
#include <setjmp.h>
static jmp_buf env;
static void dive(int n) { if (n == 0) longjmp(env, 42); dive(n - 1); }
int sj_jump(void) { volatile int r = setjmp(env); if (r == 0) { dive(10); return -1; } return r; }
""",
    "cxx.cpp": r"""
#include <map>
#include <string>
#include <vector>
struct Counter {
  Counter() { ++made; }
  ~Counter() { --made; }
  static int made;
};
int Counter::made;
static Counter global_counter;
extern "C" int cxx_words(const char *text) {
  std::map<std::string, int> seen;
  std::vector<std::string> order;
  std::string w;
  for (const char *p = text;; ++p) {
    if (*p && *p != ' ') { w += *p; continue; }
    if (!w.empty() && seen[w]++ == 0) order.push_back(w);
    w.clear();
    if (!*p) break;
  }
  return (int)order.size() * 100 + Counter::made;
}
""",
    # C++ exceptions (wali-c++ -fwasm-exceptions): a program, and a side module.
    "cxxeh.cpp": r"""
#include <stdexcept>
#include <string>
extern "C" int eh_catch(int x) {
  try {
    if (x) throw std::runtime_error("x " + std::to_string(x));
  } catch (const std::exception &e) {
    return (int)std::string(e.what()).size();
  }
  return 0;
}
""",
    "cxxehmain.cpp": 'extern "C" int eh_catch(int);\nint main(int argc, char **) { return eh_catch(argc); }\n',
    # Plain programs: nothing of the above may show in them.
    "hello.c": r"""
#include <stdio.h>
#include <stdlib.h>
int main(void) { char *p = malloc(16); snprintf(p, 16, "%d", 42); puts(p); free(p); return 0; }
""",
    "usesdl.c": r"""
#include <dlfcn.h>
#include <stdio.h>
int main(void) { void *h = dlopen("libnothing.so", RTLD_NOW); printf("%p %s\n", h, dlerror()); return 0; }
""",
    "cancel.c": "#include <pthread.h>\nint main(void) { return pthread_cancel(pthread_self()); }\n",
    "aio.c": "#include <aio.h>\nint main(void) { return aio_cancel(0, 0); }\n",
    "mqnotify.c": "#include <mqueue.h>\nint main(void) { return mq_notify(0, 0); }\n",
    "ldmain.c": r"""
#include <stdio.h>
#include <stdlib.h>
int main(void) {
  long double max = strtold("1.18973149535723176508575932662800702e4932", 0);
  printf("%Lg %.30Lg\n", max, 1.0L / 3);
  return 0;
}
""",
    "rust/Cargo.toml": """[package]
name = "rsside"
version = "0.1.0"
edition = "2021"

[lib]
crate-type = ["cdylib"]

[profile.release]
panic = "abort"
""",
    # The shape of a PyO3 extension: C entry points, std inside.
    "rust/src/lib.rs": r"""use std::cell::Cell;
use std::sync::atomic::{AtomicI32, Ordering};
static COUNTER: AtomicI32 = AtomicI32::new(0);
thread_local! { static T: Cell<i32> = Cell::new(5); }
#[no_mangle]
pub extern "C" fn rs_add(a: i32, b: i32) -> i32 { a + b }
#[no_mangle]
pub extern "C" fn rs_bump() -> i32 { COUNTER.fetch_add(1, Ordering::SeqCst) + 1 }
#[no_mangle]
pub extern "C" fn rs_vec(n: i32) -> i32 { (0..n).collect::<Vec<i32>>().iter().sum() }
#[no_mangle]
pub extern "C" fn rs_tls() -> i32 { T.with(|t| { t.set(t.get() + 1); t.get() }) }
#[no_mangle]
pub extern "C" fn rs_hello() { println!("hello from a Rust side module {}", format!("{:.3}", 1.0f64 / 3.0)); }
""",
}

# --- reading WebAssembly ------------------------------------------------------------


def uleb(b, i):
    r = s = 0
    while True:
        x = b[i]
        i += 1
        r |= (x & 0x7F) << s
        s += 7
        if x < 0x80:
            return r, i


def name(b, i):
    n, i = uleb(b, i)
    return b[i : i + n].decode("utf-8", "replace"), i + n


def limits(b, i):
    flags, i = uleb(b, i)
    lo, i = uleb(b, i)
    hi = None
    if flags & 1:
        hi, i = uleb(b, i)
    return {"shared": bool(flags & 2), "min": lo, "max": hi}, i


class Wasm:
    """Sections, imports, exports, function bodies, dylink.0 and function names."""

    def __init__(self, path):
        b = self.bytes = open(path, "rb").read()
        if b[:4] != b"\0asm":
            raise ValueError(f"{path}: not a WebAssembly module")
        self.sections = []  # (id, custom section name, start, end)
        i = 8
        while i < len(b):
            sid = b[i]
            size, i = uleb(b, i + 1)
            start, end, cname = i, i + size, None
            if sid == 0:
                cname, start = name(b, i)
            self.sections.append((sid, cname, start, end))
            i = end
        self.imports = []  # (module, name, kind, desc)
        self.exports = {}  # name -> (kind, index)
        self.tables = []
        self.memories = []
        self.bodies = []  # sizes of the defined functions' bodies
        self.func_names = {}
        self.dylink = None
        for sid, cname, i, end in self.sections:
            if sid == 2:
                n, i = uleb(b, i)
                for _ in range(n):
                    mod, i = name(b, i)
                    field, i = name(b, i)
                    kind = b[i]
                    i += 1
                    desc = None
                    if kind == 0 or kind == 4:
                        if kind == 4:
                            i += 1
                        desc, i = uleb(b, i)
                    elif kind == 1:
                        desc, i = limits(b, i + 1)
                    elif kind == 2:
                        desc, i = limits(b, i)
                    elif kind == 3:
                        desc = {"mutable": bool(b[i + 1])}
                        i += 2
                    self.imports.append((mod, field, kind, desc))
            elif sid == 4:
                n, i = uleb(b, i)
                for _ in range(n):
                    t, i = limits(b, i + 1)
                    self.tables.append(t)
            elif sid == 5:
                n, i = uleb(b, i)
                for _ in range(n):
                    mem, i = limits(b, i)
                    self.memories.append(mem)
            elif sid == 7:
                n, i = uleb(b, i)
                for _ in range(n):
                    field, i = name(b, i)
                    kind = b[i]
                    index, i = uleb(b, i + 1)
                    self.exports[field] = (kind, index)
            elif sid == 10:
                n, i = uleb(b, i)
                for _ in range(n):
                    size, i = uleb(b, i)
                    self.bodies.append(size)
                    i += size
            elif cname == "dylink.0":
                self.dylink = self._dylink(i, end)
            elif cname == "name":
                while i < end:
                    sub = b[i]
                    size, i = uleb(b, i + 1)
                    if sub == 1:
                        j = i
                        n, j = uleb(b, j)
                        for _ in range(n):
                            index, j = uleb(b, j)
                            self.func_names[index], j = name(b, j)
                    i += size
        self.func_imports = sum(1 for imp in self.imports if imp[2] == 0)

    def _dylink(self, i, end):
        b = self.bytes
        d = {"mem": None, "needed": [], "exports": {}, "imports": {}, "runpath": []}
        while i < end:
            kind = b[i]
            size, i = uleb(b, i + 1)
            j, i = i, i + size
            if kind == 1:
                mem = []
                for _ in range(4):
                    v, j = uleb(b, j)
                    mem.append(v)
                d["mem"] = mem
            elif kind in (2, 5):
                n, j = uleb(b, j)
                for _ in range(n):
                    s, j = name(b, j)
                    d["needed" if kind == 2 else "runpath"].append(s)
            elif kind == 3:
                n, j = uleb(b, j)
                for _ in range(n):
                    s, j = name(b, j)
                    d["exports"][s], j = uleb(b, j)
            elif kind == 4:
                n, j = uleb(b, j)
                for _ in range(n):
                    mod, j = name(b, j)
                    field, j = name(b, j)
                    d["imports"][(mod, field)], j = uleb(b, j)
        return d

    def first_is_dylink(self):
        return bool(self.sections) and self.sections[0][:2] == (0, "dylink.0")

    def import_names(self, module):
        return {field for mod, field, _, _ in self.imports if mod == module}

    def body_size(self, export):
        kind, index = self.exports[export]
        return self.bodies[index - self.func_imports] if kind == 0 and index >= self.func_imports else None


WASM_SYM_BINDING_WEAK = 0x1
WASM_SYM_TLS = 0x100
# What a side module imports from the runtime itself, not from other modules.
RUNTIME_IMPORTS = {"memory", "__indirect_function_table", "__stack_pointer", "__memory_base", "__table_base"}


def unresolved(lib, *providers):
    """The symbols `lib` imports that neither it (its own weak definitions), nor
    the providers (a main program, other libraries) export: what a loader would
    fail on. Weak imports may stay unresolved. Imports of other modules (wali.*,
    the runtime's own) are not symbols."""
    have = set(lib.exports)
    for p in providers:
        have |= set(p.exports)
    weak = {f for (m, f), flags in (lib.dylink or {}).get("imports", {}).items() if flags & WASM_SYM_BINDING_WEAK}
    missing = set()
    for mod, field, _, _ in lib.imports:
        if mod in ("GOT.mem", "GOT.func") or (mod == "env" and field not in RUNTIME_IMPORTS):
            if field not in have and field not in weak:
                missing.add(field)
    return sorted(missing)


# --- running the checks --------------------------------------------------------------


def run(*cmd, cwd=None, env=None):
    """Runs cmd, logs it with its output; returns (exit code, output)."""
    log.write("$ " + " ".join(cmd) + "\n")
    r = subprocess.run(cmd, cwd=cwd or out, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    log.write(r.stdout)
    log.write(f"(exit {r.returncode})\n\n")
    log.flush()
    return r.returncode, r.stdout


def build(*cmd, **kw):
    code, text = run(*cmd, **kw)
    if code != 0:
        raise Failure(f"{cmd[0]} failed: " + " ".join(text.strip().splitlines()[-3:]))


class Failure(Exception):
    pass


def check(title, fn):
    try:
        detail = fn()
    except Failure as e:
        failed.append(title)
        print(f"FAIL  {title}: {e}")
    except Exception as e:  # a bug in the check or a module it cannot read
        failed.append(title)
        print(f"FAIL  {title}: {type(e).__name__}: {e}")
    else:
        print(f"ok    {title}" + (f" ({detail})" if detail else ""))
    sys.stdout.flush()


def expect(cond, why):
    if not cond:
        raise Failure(why)


def default(title, holds):
    """A default of LLVM's that the toolchain works around, and whether it still holds."""
    line = f"default  {title}: " + ("unchanged" if holds else "CHANGED, see docs/toolchain.md")
    notes.append(line)
    print(line)


def wasm(path):
    return Wasm(os.path.join(out, path))


def main():
    global log
    os.makedirs(out, exist_ok=True)
    for f, text in SOURCES.items():
        os.makedirs(os.path.dirname(os.path.join(out, f)), exist_ok=True)
        with open(os.path.join(out, f), "w") as fh:
            fh.write(text.lstrip("\n"))
    log = open(os.path.join(out, "check.log"), "w")
    print("toolchain:", run(f"{LLVM}/clang", "--version")[1].splitlines()[0])
    has_rust = shutil.which("cargo") is not None
    if has_rust:
        print("rust:", run("rustc", "-V")[1].strip())
    sjlj = ["-mexception-handling", "-mllvm", "-wasm-enable-sjlj", "-mllvm", "-wasm-use-legacy-eh"]

    def libc_visible():
        build("wali-cc", "-O2", "-fvisibility=default", "-rdynamic", "-o", "main.wasm", "main.c")
        m = wasm("main.wasm")
        funcs = [n for n, (k, _) in m.exports.items() if k == 0]
        for sym in ("printf", "malloc", "free", "strtold", "pthread_create", "dlopen", "main_func"):
            expect(m.exports.get(sym, (None,))[0] == 0, f"main.wasm does not export the function {sym}")
        for sym in ("__h5box_dl_registry", "__h5box_dl_side_start", "main_counter", "environ"):
            expect(m.exports.get(sym, (None,))[0] == 3, f"main.wasm does not export the global {sym}")
        expect(len(funcs) > 1000, f"main.wasm exports only {len(funcs)} functions")
        return f"{len(funcs)} functions and {len(m.exports) - len(funcs)} other exports"

    def main_table():
        m = wasm("main.wasm")
        expect(m.exports.get("__indirect_function_table", (None,))[0] == 1, "the table is not exported")
        expect(m.tables and m.tables[0]["max"] is None, f"the table has a maximum: {m.tables}")
        dl = m.import_names("wali") & {"h5box_dlopen", "h5box_dlsym", "h5box_dlerror", "h5box_dlclose"}
        expect(len(dl) == 4, f"main.wasm imports {sorted(dl)} of the four")
        expect(m.memories and m.memories[0]["shared"] and m.exports.get("memory", (None,))[0] == 2,
               f"memory: {m.memories}, exported {'memory' in m.exports}")
        return "no maximum, the four wali.h5box_dl* imported"

    def plain_programs():
        build("wali-cc", "-O2", "-o", "hello.wasm", "hello.c")
        build("wali-cc", "-O2", "-o", "usesdl.wasm", "usesdl.c")
        h, u = wasm("hello.wasm"), wasm("usesdl.wasm")
        expect(not {f for f in h.import_names("wali") if f.startswith("h5box_dl")}, "hello.wasm imports h5box_dl*")
        expect(not (set(h.exports) & {"printf", "malloc", "puts"}), f"hello.wasm exports libc functions: {sorted(h.exports)}")
        # Only what the program calls: dlopen() and dlerror(), and they call no other.
        dl = sorted(f for f in u.import_names("wali") if f.startswith("h5box_dl"))
        expect(dl == ["h5box_dlerror", "h5box_dlopen"], f"usesdl.wasm imports {dl}")
        expect("__h5box_dl_registry" not in u.exports, "usesdl.wasm (not -rdynamic) exports the registry")
        # Still not linkable, as before (FFmpeg's configure relies on it): no thread cancellation.
        for f in ("cancel.c", "aio.c", "mqnotify.c"):
            code, text = run("wali-cc", "-O2", "-o", f.replace(".c", ".wasm"), f)
            expect(code != 0 and "undefined symbol" in text, f"{f} links now")
        return f"hello exports {', '.join(sorted(h.exports))}; usesdl imports {', '.join(dl)}; pthread_cancel, aio, mq_notify do not link"

    def long_double():
        msg = b"Support for formatting long double values is currently disabled"
        with open(f"{SYSROOT}/lib/libc.a", "rb") as fh:
            expect(msg not in fh.read(), "libc.a still has the long double abort")
        build("wali-cc", "-O2", "-o", "ldmain.wasm", "ldmain.c")
        expect(msg not in wasm("ldmain.wasm").bytes, "ldmain.wasm has the long double abort")
        code, members = run(f"{LLVM}/llvm-ar", "t", f"{SYSROOT}/lib/libc-printscan-long-double.a")
        expect(code == 0 and not members.strip(), "libc-printscan-long-double.a is not an empty archive")
        build("wali-cc", "-O2", "-o", "ldmain-compat.wasm", "ldmain.c", "-lc-printscan-long-double")
        debug = [c for sid, c, _, _ in wasm("ldmain.wasm").sections if sid == 0 and c.startswith(".debug")]
        expect(not debug, f"ldmain.wasm has debug sections (from compiler-rt): {debug}")
        return "%Lg and strtold are libc's, no debug info from compiler-rt; -lc-printscan-long-double still links (empty)"

    def side_c():
        build("wali-cc", "-O2", "-fPIC", "-c", "side.c", "-o", "side.o")
        build("wali-cc", "-shared", "-o", "libside.so", "side.o")
        s, m = wasm("libside.so"), wasm("main.wasm")
        expect(s.first_is_dylink(), "dylink.0 is not the first section")
        imp = {(mod, f): (k, d) for mod, f, k, d in s.imports}
        mem = imp.get(("env", "memory"))
        expect(mem and mem[1]["shared"] and mem[1]["max"] == 65536, f"env.memory: {mem}")
        for f in ("__indirect_function_table", "__memory_base", "__table_base", "__stack_pointer"):
            expect(("env", f) in imp, f"no import env.{f}")
        for f in ("lib_add", "lib_call_main", "lib_data", "lib_str", "__wasm_call_ctors", "__wasm_apply_data_relocs",
                  "__wasm_init_tls", "__tls_size", "__tls_align", "__tls_base"):
            expect(f in s.exports, f"does not export {f}")
        expect((s.body_size("__wasm_call_ctors") or 0) > 2, "__wasm_call_ctors is empty")
        expect(s.dylink["exports"].get("lib_tls", 0) & WASM_SYM_TLS, "lib_tls is not marked TLS in dylink.0")
        for f in ("nobody_defines_this", "nobody_defines_this_data", "main_weak_defined"):
            expect(s.dylink["imports"].get(("env", f), 0) & WASM_SYM_BINDING_WEAK, f"{f} is not a weak import")
        expect("main_counter" in s.import_names("GOT.mem"), "no GOT.mem.main_counter")
        expect({"main_func", "printf"} <= s.import_names("GOT.func"), "no GOT.func.main_func or GOT.func.printf")
        own = {"lib_add", "lib_data", "lib_str", "lib_tls"} & (s.import_names("GOT.func") | s.import_names("GOT.mem"))
        expect(not own, f"-Bsymbolic: its own symbols through the GOT: {sorted(own)}")
        missing = unresolved(s, m)
        expect(not missing, f"the program does not export {missing}")
        return f"{len(s.imports)} imports, all in main.wasm"

    def side_needed():
        build("wali-cc", "-O2", "-fPIC", "-c", "dep.c", "-o", "dep.o")
        build("wali-cc", "-shared", "-o", "libdep.so", "dep.o")
        build("wali-cc", "-O2", "-fPIC", "-c", "use.c", "-o", "use.o")
        build("wali-cc", "-shared", "-o", "libuse.so", "use.o", "libdep.so", "-Wl,-rpath,$ORIGIN")
        u = wasm("libuse.so")
        expect(u.dylink["needed"] == ["libdep.so"], f"needed: {u.dylink['needed']}")
        expect(u.dylink["runpath"] == ["$ORIGIN"], f"run path: {u.dylink['runpath']}")
        missing = unresolved(u, wasm("main.wasm"), wasm("libdep.so"))
        expect(not missing, f"unresolved: {missing}")
        return "needs libdep.so, run path $ORIGIN"

    def side_maintls():
        build("wali-cc", "-O2", "-fPIC", "-c", "maintls.c", "-o", "maintls.o")
        code, text = run("wali-cc", "-shared", "-o", "libmaintls.so", "maintls.o")
        expect(code != 0, "links now: the loader could give side modules the program's TLS (docs/dynamic-loading.md)")
        expect("cannot be used against an undefined symbol" in text, "fails for another reason: " + text.strip()[-200:])
        return "fails as expected: a TLS variable of another module"

    def side_long_double():
        build("wali-cc", "-O2", "-fPIC", "-c", "ld.c", "-o", "ld.o")
        build("wali-cc", "-shared", "-o", "libld.so", "ld.o")
        s = wasm("libld.so")
        rt = sorted(f for f in s.import_names("env") if re.match(r"__\w+(tf|ti)\d$", f))
        expect(not rt, f"compiler-rt functions imported: {rt}")
        missing = unresolved(s, wasm("main.wasm"))
        expect(not missing, f"unresolved: {missing}")
        return "compiler-rt linked in"

    def side_sjlj():
        build("wali-cc", "-O2", "-fPIC", *sjlj, "-c", "sj.c", "-o", "sj.o")
        build("wali-cc", "-O2", "-fPIC", *sjlj, "-c", f"{REPO}/tools/toolchain/ffmpeg/sjlj.c", "-o", "sjlj.o")
        build("wali-cc", "-shared", "-o", "libsj.so", "sj.o", "sjlj.o")
        s = wasm("libsj.so")
        jumps = (s.import_names("env") | s.import_names("wali")) & {"setjmp", "_setjmp", "longjmp", "_longjmp"}
        expect(not jumps, f"imports {sorted(jumps)}: it would need Asyncify")
        expect(not unresolved(s, wasm("main.wasm")), "unresolved imports")
        return "no setjmp import"

    def side_cxx():
        build("wali-c++", "-O2", "-fPIC", "-c", "cxx.cpp", "-o", "cxx.o")
        build("wali-c++", "-shared", "-o", "libcxx.so", "cxx.o")
        s = wasm("libcxx.so")
        expect(s.first_is_dylink(), "dylink.0 is not the first section")
        missing = unresolved(s, wasm("main.wasm"))
        expect(not missing, f"unresolved: {missing[:5]}")
        expect((s.body_size("__wasm_call_ctors") or 0) > 2, "__wasm_call_ctors is empty")
        weak_own = sorted(set(s.import_names("env")) & set(s.exports))
        default("wasm-ld imports a library's own weak definitions (prepare binds them)", bool(weak_own))
        return f"{os.path.getsize(os.path.join(out, 'libcxx.so'))} bytes with libc++ (lib/pic)"

    def cxx_eh():
        build("wali-c++", "-O2", "-fwasm-exceptions", "-c", "cxxeh.cpp", "-o", "cxxeh.o")
        code, dis = run(f"{LLVM}/llvm-objdump", "-d", "cxxeh.o")
        expect(re.search(r"\btry\b", dis) and "try_table" not in dis, "not the legacy encoding (try/catch)")
        code, text = run("wali-c++", "-O2", "-fwasm-exceptions", "-o", "cxxeh.wasm", "cxxeh.o", "cxxehmain.cpp")
        expect(code == 0 and "warning" not in text, f"the program: {text.strip()[-300:]}")
        p = wasm("cxxeh.wasm")
        for f, kind in (("__cpp_exception", 4), ("__cxa_begin_catch", 0), ("_ZSt9terminatev", 0)):
            expect(p.exports.get(f, (None,))[0] == kind, f"cxxeh.wasm does not export {f} (the runtime reports an exception nobody caught with it)")
        build("wali-c++", "-O2", "-fPIC", "-fwasm-exceptions", "-c", "cxxeh.cpp", "-o", "cxxeh-pic.o")
        code, text = run("wali-c++", "-fwasm-exceptions", "-shared", "-o", "libcxxeh.so", "cxxeh-pic.o")
        expect(code == 0 and "warning" not in text, f"the library: {text.strip()[-300:]}")
        s = wasm("libcxxeh.so")
        expect(s.exports.get("__cpp_exception", (None,))[0] == 4 and "__cpp_exception" not in s.import_names("env"),
               "libcxxeh.so does not define its tag (prepare-wasm makes it an import)")
        missing = unresolved(s, wasm("main.wasm"))
        expect(not missing, f"unresolved: {missing[:5]}")
        return f"program {os.path.getsize(os.path.join(out, 'cxxeh.wasm'))} bytes, library {os.path.getsize(os.path.join(out, 'libcxxeh.so'))} (lib/eh, lib/pic/eh)"

    def libcxx_shared():
        build("wali-c++", "-shared", "-o", "libc++.so", "-Wl,--whole-archive", f"{SYSROOT}/lib/pic/libc++.a", "-Wl,--no-whole-archive")
        build("wali-c++", "-shared", "-nostdlib++", "-o", "libcxx-dyn.so", "cxx.o", "libc++.so", "-Wl,-rpath,$ORIGIN")
        d = wasm("libcxx-dyn.so")
        expect(d.dylink["needed"] == ["libc++.so"], f"needed: {d.dylink['needed']}")
        missing = unresolved(d, wasm("main.wasm"), wasm("libc++.so"))
        expect(not missing, f"unresolved: {missing[:5]}")
        return f"libc++.so {os.path.getsize(os.path.join(out, 'libc++.so'))} bytes, libcxx-dyn.so {os.path.getsize(os.path.join(out, 'libcxx-dyn.so'))}"

    def side_rust():
        crate = os.path.join(out, "rust")
        env = dict(os.environ)
        env.setdefault("CARGO_HOME", os.path.join(out, "cargo-home"))
        jobs = str(len(os.sched_getaffinity(0)))
        build("cargo", "build", "--release", "--target", "wasm32-wali-linux-musl-side", "-Zbuild-std=std,panic_abort",
              "-j", jobs, cwd=crate, env=env)
        shutil.copy(os.path.join(crate, "target/wasm32-wali-linux-musl-side/release/rsside.wasm"), os.path.join(out, "librsside.so"))
        s = wasm("librsside.so")
        expect(s.first_is_dylink(), "dylink.0 is not the first section")
        for f in ("rs_add", "rs_tls", "rs_hello", "__wasm_call_ctors", "__wasm_init_tls"):
            expect(f in s.exports, f"does not export {f}")
        missing = unresolved(s, wasm("main.wasm"))
        expect(not missing, f"unresolved: {missing[:5]}")
        wali = sorted(s.import_names("wali"))
        return f"{os.path.getsize(os.path.join(out, 'librsside.so'))} bytes; from the runtime: wali.{', wali.'.join(wali)}"

    def defaults():
        code, text = run(f"{LLVM}/clang", f"--target={TARGET}", f"--sysroot={SYSROOT}", "-###", "-c", "side.c")
        default("the driver compiles with -fvisibility=hidden", "-fvisibility=hidden" in text)
        code, text = run(f"{LLVM}/clang", f"--target={TARGET}", f"--sysroot={SYSROOT}", "-###", "-shared", "-o", "x.so", "side.o")
        default("the driver links -shared with crt1-reactor.o and --entry _initialize", "crt1-reactor.o" in text and "_initialize" in text)
        base = [f"{LLVM}/clang", f"--target={TARGET}", "-shared", "-nostdlib", "-pthread", "-Wl,--no-entry",
                "-Wl,--shared-memory", "-Wl,--max-memory=4294967296"]
        code, _ = run(*base, "-o", "x.so", "side.o")
        default("wasm-ld -shared refuses undefined symbols", code != 0)
        code, _ = run(*base, "-Wl,--unresolved-symbols=import-dynamic", "-o", "noctors.so", "side.o")
        default("wasm-ld -shared does not export __wasm_call_ctors (the loader could not run constructors)",
                code == 0 and "__wasm_call_ctors" not in wasm("noctors.so").exports)
        cxx = [f"{LLVM}/clang++", f"--target={TARGET}", f"--sysroot={SYSROOT}", "-fwasm-exceptions"]
        code, text = run(*cxx, "-###", "-o", "x.wasm", "cxxeh.o")
        default("the driver links with -fwasm-exceptions from lib/<triple>/eh first (the image puts lib/eh there)",
                f"{SYSROOT}/lib/wasm32-linux-muslwali/eh" in text)
        run(*cxx, "-O2", "-c", "cxxeh.cpp", "-o", "cxxeh-default.o")
        code, dis = run(f"{LLVM}/llvm-objdump", "-d", "cxxeh-default.o")
        default("clang emits the legacy encoding (try/catch) for -fwasm-exceptions (Asyncify does not take try_table)",
                re.search(r"\btry\b", dis) is not None and "try_table" not in dis)

    check("libc: default visibility, a -rdynamic program exports it whole", libc_visible)
    check("-rdynamic: growable table, the dlopen imports", main_table)
    check("plain programs: no exports, the four imports only where dlopen is used", plain_programs)
    check("libc: long double in printf, scanf, strtold", long_double)
    check("side module in C: imports, exports, constructors, TLS, weak, -Bsymbolic", side_c)
    check("side module needing another (DT_NEEDED, $ORIGIN)", side_needed)
    check("side module using the program's TLS variable", side_maintls)
    check("side module with long double and __int128", side_long_double)
    check("side module with setjmp as WebAssembly exceptions", side_sjlj)
    check("side module in C++ (position-independent libc++)", side_cxx)
    check("C++ exceptions (-fwasm-exceptions): a program and a side module", cxx_eh)
    check("libc++ as a shared library, and a module needing it", libcxx_shared)
    if has_rust:
        check("side module in Rust (wasm32-wali-linux-musl-side)", side_rust)
    else:
        print("skip  Rust: no cargo (run in h5box-toolchain-rust)")
    defaults()
    print(f"{len(failed)} failed" if failed else "all passed", f"(log: {os.path.join(out, 'check.log')})")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
