# The target for Rust shared libraries (side modules that a program loads with
# dlopen(), as wali-cc -shared links them), made from the built-in
# wasm32-wali-linux-musl. The built-in target's cdylib is a reactor module of
# its own (its memory, crt1-reactor.o), not a side module. This one is
# position-independent, linked -shared with what wali-cc -shared passes, and
# has none of a program's link arguments (the memory export, the stack
# first, crt1-reactor.o). -lc and -lunwind find an empty libc.a (the
# program's libc serves the library) and a position-independent libunwind.a
# in <lib-dir>.
#
#   python3 side-target.py <built-in.json> <out.json> <lib-dir>
#
# built-in.json: rustc -Z unstable-options --print target-spec-json --target wasm32-wali-linux-musl
import json
import sys

src, out, libdir = sys.argv[1:4]
spec = json.load(open(src))
spec.pop("is-builtin", None)
spec["relocation-model"] = "pic"
spec["pre-link-args"] = {
    "wasm-lld": [
        "--no-demangle",
        "-shared",
        "--no-entry",
        "--unresolved-symbols=import-dynamic",
        "-Bsymbolic",
        "--shared-memory",
        "--max-memory=4294967296",
        "--export-if-defined=__wasm_call_ctors",
        "--export-if-defined=__wasm_init_tls",
        "--export-if-defined=__tls_size",
        "--export-if-defined=__tls_align",
        "--export-if-defined=__tls_base",
        "-L" + libdir,
    ]
}
spec["pre-link-objects-fallback"] = {}
spec["crt-objects-fallback"] = "false"
json.dump(spec, open(out, "w"), indent=2)
