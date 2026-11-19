# A target definition for Rust side modules, from the built-in
# wasm32-wali-linux-musl (rustc --print target-spec-json): position-independent
# code, linked -shared, and none of the program's link arguments (the memory
# export, the stack first, crt1-reactor.o). Usage: side-target.py <builtin.json> <out.json>
import json
import sys

spec = json.load(open(sys.argv[1]))
spec.pop("is-builtin", None)
spec["relocation-model"] = "pic"
spec["pre-link-args"] = {"wasm-lld": ["--no-demangle", "-shared", "--no-entry", "--unresolved-symbols=import-dynamic", "-Bsymbolic", "--shared-memory", "--max-memory=4294967296",
                                "--export-if-defined=__wasm_call_ctors", "--export-if-defined=__wasm_init_tls",
                                "--export-if-defined=__tls_size", "--export-if-defined=__tls_align",
                                "--export-if-defined=__tls_base"]}
spec["pre-link-objects-fallback"] = {}
spec["crt-objects-fallback"] = "false"
json.dump(spec, open(sys.argv[2], "w"), indent=2)
