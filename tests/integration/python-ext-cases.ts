// Python's C extension modules (docs/dynamic-loading.md, 调用跳板、ABI 陷阱与构建坑) as BusyBox
// shell scripts with the exact output each prints, as python-cases.ts has
// them for the rest of Python. Node runs them (python-ext.test.ts) and the
// browsers run the representative group (tests/e2e/steps/45-python.mjs). The
// modules are those of tests/programs/py (built into tests/programs/bin/py),
// which the box has in PY_EXT_DIR: plain/ prepared the default way (no
// Asyncify), async/ with prepare-wasm --side-asyncify.

import { PY_VARS, type PyCase } from './python-cases.ts';

export const PY_EXT_DIR = '/opt/py';
export type ExtSite = 'plain' | 'async';
/** The suffix of the interpreter's extension modules (EXT_SUFFIX). */
export const EXT_SUFFIX = '.cpython-314-wasm32-linux-muslwali.so';

const lines = (...l: string[]): string => [...l, ''].join('\n');

/** Removes the indentation that all non-empty lines share (Python in here-documents starts at column 0). */
function dedent(script: string): string {
  const all = script.split('\n');
  const cut = Math.min(...all.filter((l) => l.trim() !== '').map((l) => /^ */.exec(l)![0].length));
  return all.map((l) => l.slice(cut)).join('\n');
}

/**
 * What a case script starts with: the modules of `site` on PYTHONPATH, and
 * an empty directory of the case's own under $T (python-cases.ts) as the
 * current one.
 */
export const extVars = (site: ExtSite, dir: string): string =>
  `${PY_VARS}export PYTHONPATH=${PY_EXT_DIR}/${site}\nrm -rf "$T/${dir}"\nmkdir "$T/${dir}"\ncd "$T/${dir}"\n`;

/** The interpreter's side: the suffixes it loads, its platform, and the wheel tags pip takes. */
export const PY_EXT_PLATFORM: PyCase = {
  name: 'C extensions: the suffixes, the platform and the wheel tags pip takes',
  script: dedent(`
    python3 - <<'EOF'
    import importlib.machinery, sys, sysconfig
    from pip._vendor.packaging import tags
    print(importlib.machinery.EXTENSION_SUFFIXES)
    print(sysconfig.get_platform(), sysconfig.get_config_var("EXT_SUFFIX"), sysconfig.get_config_var("SOABI"))
    print(sys.implementation._multiarch, sysconfig.get_config_var("MULTIARCH"))
    t = [str(x) for x in tags.sys_tags()]
    print(t[:3], len(t))
    print(sorted({x.split("-")[2] for x in t}))
    EOF
  `),
  expected: lines(
    "['.cpython-314-wasm32-linux-muslwali.so', '.abi3.so', '.so']",
    'linux-wasm32-wali .cpython-314-wasm32-linux-muslwali.so cpython-314-wasm32-linux-muslwali',
    'wasm32-linux-muslwali wasm32-linux-muslwali',
    "['cp314-cp314-linux_wasm32_wali', 'cp314-abi3-linux_wasm32_wali', 'cp314-none-linux_wasm32_wali'] 48",
    "['any', 'linux_wasm32_wali']",
  ),
};

/**
 * Each call site of the call trampoline (patches/python-wali-trampoline.patch)
 * with a function whose type differs from the pointer CPython calls it
 * through: the generic ones through operator.call, the specialized
 * instructions in loops (dis shows they were specialized).
 */
const callSites = (site: ExtSite): PyCase => ({
  name: `C extensions [${site}]: every call site of the call trampoline, with functions of the wrong type`,
  script:
    extVars(site, `calls-${site}`) +
    dedent(`
    python3 - <<'EOF'
    import dis, h5ext, operator
    # Functions: cfunction_vectorcall_NOARGS, _O, cfunction_call (METH_VARARGS, | METH_KEYWORDS).
    print(operator.call(h5ext.noargs), operator.call(h5ext.meth_o, 1))
    print(operator.call(h5ext.varargs, 1, 2), operator.call(h5ext.keywords, 1, k=2))
    for t in (h5ext.Static, h5ext.Heap):
        o = t()
        # Methods: method_vectorcall_NOARGS, _O, _VARARGS, _VARARGS_KEYWORDS.
        print(t.__name__, operator.call(t.noargs, o), operator.call(t.meth_o, o, 1),
              operator.call(t.varargs, o, 1, 2), operator.call(t.keywords, o, 1, k=2))
        # getset_get, getset_set; tp_call (_PyObject_MakeTpCall).
        o.value = 41
        o.value += 1
        print(t.__name__, o.value, o(1, k=2))
    N = tuple(range(50))
    def specialized(o):
        for i in N:
            a, b, c = h5ext.meth_o(i), o.meth_o(i), o.noargs()
        return a, b, c
    print(specialized(h5ext.Static()), specialized(h5ext.Heap()))
    print(sorted({i.opname for i in dis.get_instructions(specialized, adaptive=True) if i.opname.startswith("CALL_")}))
    EOF
  `),
  expected: lines(
    "noargs ('o', 1, True)",
    "('varargs', (1, 2), True) ('keywords', (1,))",
    "Static noargs ('o', 1, True) ('varargs', (1, 2), True) ('keywords', (1,))",
    "Static 42 ('called', (1,))",
    "Heap noargs ('o', 1, True) ('varargs', (1, 2), True) ('keywords', (1,))",
    "Heap 42 ('called', (1,))",
    "(('o', 49, True), ('o', 49, True), 'noargs') (('o', 49, True), ('o', 49, True), 'noargs')",
    "['CALL_BUILTIN_O', 'CALL_METHOD_DESCRIPTOR_NOARGS', 'CALL_METHOD_DESCRIPTOR_O']",
  ),
});

/** Module state, both kinds of type, a capsule (also from another library), a second name, the library's own thread. */
const module = (site: ExtSite): PyCase => ({
  name: `C extensions [${site}]: module state, static and heap types, a capsule, two names, a thread of the module's`,
  script:
    extVars(site, `module-${site}`) +
    dedent(`
    mkdir alias copy
    python3 - <<'EOF'
    import h5ext, importlib.util, os, shutil, sys, sysconfig, threading
    ext = sysconfig.get_config_var("EXT_SUFFIX")
    print(h5ext.__file__, h5ext.counter(), h5ext.counter(), h5ext.add(1, 2, 3))
    HEAP = 1 << 9  # Py_TPFLAGS_HEAPTYPE
    print(h5ext.Static.__flags__ & HEAP, h5ext.Heap.__flags__ & HEAP == HEAP, h5ext.Heap().module_counter())
    print(h5ext.capsule_import(6, 7), h5ext.capsule_call(h5ext.capsule, 3, 4))
    # A link to the file: the same library (the same static type), another module object with its own state.
    os.symlink(h5ext.__file__, f"alias/h5ext_alias{ext}")
    sys.path.insert(0, "alias")
    import h5ext_alias
    print(h5ext_alias.__name__, h5ext_alias.counter(), h5ext.counter(), h5ext_alias.Static is h5ext.Static)
    # A copy: another library; the first one's capsule called from it.
    shutil.copy(h5ext.__file__, f"copy/h5ext{ext}")
    spec = importlib.util.spec_from_file_location("h5ext", f"copy/h5ext{ext}")
    copy = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(copy)
    print(copy is h5ext, copy.Static is h5ext.Static, copy.counter(), copy.capsule_call(h5ext.capsule, 5, 6))
    main = threading.get_ident()
    print(h5ext.thread_call(lambda i: (i * i, threading.get_ident() != main), 3))
    EOF
  `),
  expected: lines(
    `${PY_EXT_DIR}/${site}/h5ext${EXT_SUFFIX} 1 2 6`,
    '0 True 2',
    "(42, 'h5ext') (12, 'h5ext')",
    'h5ext_alias 1 3 True',
    "False False 1 (30, 'h5ext')",
    '[(0, True), (1, True), (4, True)]',
  ),
});

/** Threads: imported in one, used by the main thread, by one that was running then, by ones started later. */
const threads = (site: ExtSite): PyCase => ({
  name: `C extensions [${site}]: imported in a thread, used in the main thread, a running one and later ones`,
  script:
    extVars(site, `threads-${site}`) +
    dedent(`
    python3 - <<'EOF'
    import sys, threading
    go, seen = threading.Event(), []
    def running():
        go.wait()
        seen.append(sys.modules["h5ext"].meth_o("running")[1])
    r = threading.Thread(target=running)
    r.start()
    t = threading.Thread(target=lambda: __import__("h5ext"))
    t.start(); t.join()
    import h5ext
    print("main:", h5ext.noargs(), h5ext.Static().noargs())
    go.set(); r.join()
    print("running:", seen)
    later = [threading.Thread(target=lambda i=i: seen.append(h5ext.meth_o(i)[1])) for i in range(4)]
    [x.start() for x in later]; [x.join() for x in later]
    print("later:", sorted(seen[1:]))
    EOF
  `),
  expected: lines('main: noargs noargs', "running: ['running']", 'later: [0, 1, 2, 3]'),
});

/** Processes: a fork()ed child, subprocess, multiprocessing with fork; fork() from a callback in the module. */
const processes = (site: ExtSite): PyCase => ({
  name: `C extensions [${site}]: a fork()ed child, subprocess, multiprocessing (fork), fork() in a callback`,
  script:
    extVars(site, `processes-${site}`) +
    dedent(`
    python3 - <<'EOF'
    import h5ext, multiprocessing, os, subprocess, sys
    o = h5ext.Static()
    o.value = 7
    h5ext.counter()
    pid = os.fork()
    if pid == 0:
        print("child:", o.value, h5ext.noargs(), h5ext.counter(), flush=True)
        os._exit(0)
    os.waitpid(pid, 0)
    print("parent:", h5ext.counter())
    r = subprocess.run([sys.executable, "-c", "import h5ext; print(h5ext.meth_o(2))"], capture_output=True, text=True)
    print("subprocess:", r.stdout.strip(), r.returncode)
    def work(i):
        return h5ext.meth_o(i)[1] * 10
    with multiprocessing.get_context("fork").Pool(2) as p:
        print("pool:", p.map(work, range(4)), flush=True)
    # fork() with the module's frame on the stack: refused without Asyncify (ENOSYS), done with it.
    try:
        pid = h5ext.call(os.fork)
    except OSError as e:
        print("fork in a callback:", e.strerror)
    else:
        if pid == 0:
            print("fork in a callback: the child", flush=True)
            os._exit(0)
        os.waitpid(pid, 0)
        print("fork in a callback: the parent")
    EOF
  `),
  expected: lines(
    'child: 7 noargs 2',
    'parent: 2',
    "subprocess: ('o', 2, True) 0",
    'pool: [0, 10, 20, 30]',
    ...(site === 'plain'
      ? ['fork in a callback: Function not implemented']
      : ['fork in a callback: the child', 'fork in a callback: the parent']),
  ),
});

/** CPython's own example of the limited API, as .abi3.so. */
const xxlimited = (site: ExtSite): PyCase => ({
  name: `C extensions [${site}]: CPython's xxlimited (the limited API, .abi3.so)`,
  script:
    extVars(site, `xxlimited-${site}`) +
    dedent(`
    python3 - <<'EOF'
    import xxlimited
    print(xxlimited.__file__.rsplit("/", 1)[1], xxlimited.foo(2, 3))
    o = xxlimited.Xxo()
    o.answer = 42
    print(o.answer, o.demo(o) is o, isinstance(xxlimited.Str("x"), str))
    EOF
  `),
  expected: lines('xxlimited.abi3.so 5', '42 True True'),
});

/**
 * A pybind11 module (h5pyb.cpp, C++ exceptions; plain only): the C++ exceptions it throws are Python
 * exceptions, pybind11's own translations and a registered one; a Python exception goes through its C++
 * frames and out again, or is caught in C++.
 */
const pybind11: PyCase = {
  name: 'C extensions [plain]: a pybind11 module: C++ exceptions become Python exceptions, and back',
  script:
    extVars('plain', 'pybind11') +
    dedent(`
    python3 - <<'EOF'
    import h5pyb
    print(h5pyb.__file__.rsplit("/", 1)[1], h5pyb.add(2, 3), h5pyb.divide(7, 2))
    for f, args in ((h5pyb.divide, (1, 0)), (h5pyb.at, ([1, 2], 5)), (h5pyb.fail, ("boom",)), (h5pyb.custom, ())):
        try:
            f(*args)
        except Exception as e:
            print(type(e).__name__, e)
    def raises():
        raise KeyError("k")
    try:
        h5pyb.call(raises)
    except KeyError as e:
        print("KeyError through C++:", e)
    print(h5pyb.catch_in_cxx(raises), h5pyb.catch_in_cxx(lambda: None))
    try:
        h5pyb.catch_in_cxx(lambda: 1 / 0)
    except ZeroDivisionError:
        print("rethrown from C++: ZeroDivisionError")
    EOF
  `),
  expected: lines(
    `h5pyb${EXT_SUFFIX} 5 3`,
    'ValueError division by zero',
    'IndexError vector',
    'RuntimeError boom',
    'CustomError custom from C++',
    "KeyError through C++: 'k'",
    'KeyError caught in C++ nothing raised',
    'rethrown from C++: ZeroDivisionError',
  ),
};

/** The groups above for `site`; the representative ones the browsers run carry a `browser` reason. */
export function pyExtCases(site: ExtSite): PyCase[] {
  return [
    { ...callSites(site), ...(site === 'plain' ? { browser: 'C extension call trampoline in browser Web Workers' } : {}) },
    module(site),
    threads(site),
    {
      ...processes(site),
      ...(site === 'async'
        ? { browser: 'Asyncify fork() inside a C extension callback in browser Web Workers (docs/testing.md: Chromium 45-python C extension modules)' }
        : {}),
    },
    xxlimited(site),
    ...(site === 'plain' ? [pybind11] : []),
  ];
}

/** Files that are no extension module for this interpreter: ImportError each, and the interpreter goes on. */
export const PY_EXT_REFUSED: PyCase = {
  name: 'C extensions: broken files and modules for another ABI are an ImportError, the interpreter goes on',
  script:
    extVars('plain', 'refused') +
    dedent(`
    mkdir bad
    python3 - <<'EOF'
    import importlib, os, shutil, sys, sysconfig
    ext = sysconfig.get_config_var("EXT_SUFFIX")
    h5ext = open(f"/opt/py/plain/h5ext{ext}", "rb").read()
    open(f"bad/text{ext}", "w").write("this is not a library\\n")
    shutil.copy("/opt/tests/hello", f"bad/program{ext}")
    open(f"bad/truncated{ext}", "wb").write(h5ext[:1000])
    # An import nobody defines: one letter of PyLong_FromLong changed in the import section.
    name = b"PyLong_FromLong"
    open(f"bad/missing{ext}", "wb").write(h5ext.replace(bytes([len(name)]) + name, bytes([len(name)]) + b"PyLong_FromLonX", 1))
    shutil.copy(f"/opt/py/plain/h5abi{ext}", f"bad/h5abi{ext}")
    # Built for Emscripten: not even looked at (not one of the suffixes).
    open("bad/other.cpython-314-wasm32-emscripten.so", "wb").write(h5ext)
    sys.path.insert(0, "bad")
    for m in ("text", "program", "truncated", "missing", "h5abi", "other"):
        try:
            importlib.import_module(m)
            print(m, "imported")
        except ImportError as e:
            msg = str(e).replace(os.getcwd() + "/bad/", "")
            print(m, type(e).__name__, msg if m != "h5abi" else "PyLong_AsLong" in msg and "does not match" in msg)
    import h5ext
    print("still alive:", h5ext.noargs())
    EOF
  `),
  expected: lines(
    `text ImportError text${EXT_SUFFIX}: not a WebAssembly module`,
    `program ImportError program${EXT_SUFFIX}: not a shared library (no dylink.0 section)`,
    `truncated ImportError truncated${EXT_SUFFIX}: invalid module: section out of bounds`,
    `missing ImportError missing${EXT_SUFFIX}: undefined symbol: PyLong_FromLonX`,
    'h5abi ImportError True',
    "other ModuleNotFoundError No module named 'other'",
    'still alive: noargs',
  ),
};

/**
 * At most `max` libraries (the interpreter's registry: 255, 63 if built before h5box-toolchain:d7l): the next
 * import is an ImportError, the interpreter and the modules go on.
 */
export const pyExtMany = (max: number): PyCase => ({
  name: 'C extensions: past the most libraries a process loads (255; 63 before d7l), an import is an ImportError, the interpreter goes on',
  script:
    extVars('plain', 'many') +
    dedent(`
    mkdir many
    python3 - <<'EOF'
    import importlib.util, shutil, sysconfig
    ext = sysconfig.get_config_var("EXT_SUFFIX")
    mods = []
    for i in range(${max + 1}):
        path = f"many/m{i}{ext}"
        shutil.copy(f"/opt/py/plain/h5ext{ext}", path)
        spec = importlib.util.spec_from_file_location("h5ext", path)
        try:
            m = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(m)
            mods.append(m)
        except ImportError as e:
            print(i, type(e).__name__, str(e).split(": ", 1)[1])
    print(len(mods), mods[0].noargs(), mods[-1].meth_o(len(mods) - 1)[1])
    EOF
  `),
  expected: lines(`${max} ImportError more than ${max} libraries are loaded`, `${max} noargs ${max - 1}`),
});

/** The memory-limit case's script: VmSize before the import, then the import of a large module (`dir` on the path). */
export const PY_EXT_MEMORY = (dir: string): string =>
  dedent(`
    import re, sys
    print("VmSize", re.search(r"VmSize:\\s+(\\d+) kB", open("/proc/self/status").read()).group(1))
    sys.path.insert(0, "${dir}")
    try:
        import h5ext
        print("imported", h5ext.noargs())
    except ImportError as e:
        print("ImportError", str(e).split(": ", 1)[1])
    except MemoryError:
        print("MemoryError")
    print("still alive", sum(range(10)))
  `);

/**
 * pip: a wheel of h5ext tagged for this platform installs and imports;
 * tagged for others (x86-64 Linux, manylinux, Emscripten, Pyodide) pip
 * refuses it and says why. The wheels are made here from the module.
 */
export const PY_EXT_PIP: PyCase = {
  name: 'C extensions: pip installs a wheel tagged linux_wasm32_wali (offline) and refuses those of other platforms',
  script:
    extVars('plain', 'pip') +
    dedent(`
    unset PYTHONPATH
    mkdir wheels
    python3 - <<'EOF'
    import base64, hashlib, sysconfig, zipfile
    ext = sysconfig.get_config_var("EXT_SUFFIX")
    files = {
        f"h5ext{ext}": open(f"/opt/py/plain/h5ext{ext}", "rb").read(),
        "h5ext-1.0.dist-info/METADATA": b"Metadata-Version: 2.1\\nName: h5ext\\nVersion: 1.0\\n",
    }
    digest = lambda data: base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode()
    for tag in ("linux_wasm32_wali", "linux_x86_64", "manylinux_2_17_x86_64", "emscripten_4_0_9_wasm32", "pyodide_2025_0_wasm32"):
        tagged = dict(files)
        tagged["h5ext-1.0.dist-info/WHEEL"] = f"Wheel-Version: 1.0\\nGenerator: h5box\\nRoot-Is-Purelib: false\\nTag: cp314-cp314-{tag}\\n".encode()
        record = [f"{p},sha256={digest(d)},{len(d)}" for p, d in tagged.items()] + ["h5ext-1.0.dist-info/RECORD,,"]
        tagged["h5ext-1.0.dist-info/RECORD"] = ("\\n".join(record) + "\\n").encode()
        with zipfile.ZipFile(f"wheels/h5ext-1.0-cp314-cp314-{tag}.whl", "w", zipfile.ZIP_DEFLATED) as z:
            for p, d in tagged.items():
                z.writestr(p, d)
    EOF
    for t in linux_x86_64 manylinux_2_17_x86_64 emscripten_4_0_9_wasm32 pyodide_2025_0_wasm32; do
      pip3 install -q --disable-pip-version-check --no-index "wheels/h5ext-1.0-cp314-cp314-$t.whl" 2>&1 || echo "status=$?"
    done
    pip3 install -q --disable-pip-version-check --no-index wheels/h5ext-1.0-cp314-cp314-linux_wasm32_wali.whl
    cd / && python3 -c 'import h5ext; print(h5ext.__file__, h5ext.noargs())'
    pip3 show h5ext 2>/dev/null | grep -E '^(Name|Version):'
    pip3 uninstall -q -y h5ext
    python3 -c 'import h5ext' 2>&1 | tail -1
  `),
  expected: lines(
    'ERROR: h5ext-1.0-cp314-cp314-linux_x86_64.whl is not a supported wheel on this platform.',
    'status=1',
    'ERROR: h5ext-1.0-cp314-cp314-manylinux_2_17_x86_64.whl is not a supported wheel on this platform.',
    'status=1',
    'ERROR: h5ext-1.0-cp314-cp314-emscripten_4_0_9_wasm32.whl is not a supported wheel on this platform.',
    'status=1',
    'ERROR: h5ext-1.0-cp314-cp314-pyodide_2025_0_wasm32.whl is not a supported wheel on this platform.',
    'status=1',
    `/usr/lib/python3.14/site-packages/h5ext${EXT_SUFFIX} noargs`,
    'Name: h5ext',
    'Version: 1.0',
    "ModuleNotFoundError: No module named 'h5ext'",
  ),
};
