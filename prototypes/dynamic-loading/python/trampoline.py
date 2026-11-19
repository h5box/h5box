# CPython's call trampoline for h5box (prototype; docs/dynamic-loading.md, question 7).
#
# WebAssembly's call_indirect checks the exact function type, and C extensions
# often cast functions to a pointer type with more parameters (regex 2026.11.19:
# pattern_groupindex(PyObject *) as a getter, which CPython calls with two
# arguments): the call traps ("null function or function signature mismatch").
# CPython guards the call sites that suffer most (PyCFunction calls, getters,
# setters) with a trampoline, on Emscripten only
# (Include/internal/pycore_emscripten_trampoline.h). This rewrites the
# header's other branch: a function in a dynamically loaded library (table
# slot at or past __h5box_dl_side_start, which the loader sets) is called
# through the runtime's import h5box.call_side, from JavaScript, where a
# missing argument is 0 and an extra one is dropped; the interpreter's own
# functions are called directly, as before.
#
#   python3 trampoline.py <Python source directory>

import sys

path = f"{sys.argv[1]}/Include/internal/pycore_emscripten_trampoline.h"
src = open(path).read()
old = """#define _PyCFunction_TrampolineCall(meth, self, args) \\
    (meth)((self), (args))

#define _PyCFunctionWithKeywords_TrampolineCall(meth, self, args, kw) \\
    (meth)((self), (args), (kw))

#define descr_set_trampoline_call(set, obj, value, closure) \\
    (set)((obj), (value), (closure))

#define descr_get_trampoline_call(get, obj, closure) \\
    (get)((obj), (closure))
"""
new = """#if defined(__wasm__) && defined(__linux__)
/* h5box: functions of dynamically loaded libraries go through the runtime. */
extern uintptr_t __h5box_dl_side_start;
PyObject *__h5box_call_side(void *, PyObject *, PyObject *, PyObject *)
    __attribute__((import_module("h5box"), import_name("call_side")));
#define _H5BOX_SIDE(f) ((uintptr_t)(f) >= __h5box_dl_side_start)

#define _PyCFunction_TrampolineCall(meth, self, args) \\
    (_H5BOX_SIDE(meth) ? __h5box_call_side((void *)(meth), (self), (args), NULL) \\
                       : (meth)((self), (args)))

#define _PyCFunctionWithKeywords_TrampolineCall(meth, self, args, kw) \\
    (_H5BOX_SIDE(meth) ? __h5box_call_side((void *)(meth), (self), (args), (kw)) \\
                       : (meth)((self), (args), (kw)))

#define descr_set_trampoline_call(set, obj, value, closure) \\
    (_H5BOX_SIDE(set) ? (int)(intptr_t)__h5box_call_side((void *)(set), (obj), (value), (PyObject *)(closure)) \\
                      : (set)((obj), (value), (closure)))

#define descr_get_trampoline_call(get, obj, closure) \\
    (_H5BOX_SIDE(get) ? __h5box_call_side((void *)(get), (obj), (PyObject *)(closure), NULL) \\
                      : (get)((obj), (closure)))
#else
""" + old + "#endif\n"
assert src.count(old) == 1, "pycore_emscripten_trampoline.h: the non-Emscripten macros are not as expected"
open(path, "w").write(src.replace(old, new))
print(f"{path}: call trampoline for dynamically loaded functions")
