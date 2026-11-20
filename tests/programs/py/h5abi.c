// SPDX-License-Identifier: Apache-2.0 OR MIT
// h5abi: an extension module built for another ABI (tests/integration/python-ext-cases.ts).
// It uses the C API as a Python whose long is 32 bits declares it (wasm32
// with Emscripten, as Pyodide's wheels are built), where the box's
// interpreter has a 64-bit long: its import of PyLong_AsLong does not match
// the interpreter's export, and importing it must end in ImportError, not in
// a trap.

typedef struct _object PyObject;

// What <Python.h> says on an ILP32 target: long PyLong_AsLong(PyObject *), long being int.
extern int PyLong_AsLong(PyObject *);
extern PyObject *PyLong_FromLong(long);

__attribute__((visibility("default"))) PyObject *
PyInit_h5abi(void)
{
    return PyLong_FromLong(PyLong_AsLong((PyObject *)0));
}
