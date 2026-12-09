// SPDX-License-Identifier: Apache-2.0 OR MIT
// h5ext: the extension module of tests/integration/python-ext-cases.ts
// (docs/dynamic-loading.md, 调用跳板、ABI 陷阱与构建坑), built with tools/toolchain/python-cross.sh
// (build.sh). It is written as real extension modules are, including what a
// WebAssembly call_indirect refuses: functions whose type differs from the
// pointer type CPython calls them through, one for each call site of the
// call trampoline (tools/toolchain/patches/python-wali-trampoline.patch; the
// comment at each names the site). Besides: module state (multi-phase
// initialization; a second name, h5ext_alias, for the same definition), a
// static and a heap type, a capsule, and a thread of its own that calls back
// into the interpreter.

#define PY_SSIZE_T_CLEAN
#include <Python.h>
#include <errno.h>
#include <pthread.h>

// The instances of both types: a number after the object header.
typedef struct {
    PyObject_HEAD
    long value;
} ValueObject;

// --- functions whose type differs from their pointer's ---------------------------------------
// They return what they were given, so the cases can see that a missing
// argument arrived as 0 (NULL) and an extra one was dropped.

// METH_NOARGS, one parameter (CPython passes self and NULL). As a function:
// cfunction_vectorcall_NOARGS; as a method: method_vectorcall_NOARGS and the
// specialized CALL_METHOD_DESCRIPTOR_NOARGS.
static PyObject *
noargs_one_param(PyObject *self)
{
    return PyUnicode_FromString("noargs");
}

// METH_O, three parameters (one function for METH_O and a keyword variant).
// As a function: cfunction_vectorcall_O and the specialized CALL_BUILTIN_O;
// as a method: method_vectorcall_O and CALL_METHOD_DESCRIPTOR_O.
static PyObject *
o_three_params(PyObject *self, PyObject *arg, PyObject *kwds)
{
    return Py_BuildValue("(sOO)", "o", arg, kwds == NULL ? Py_True : Py_False);
}

// METH_VARARGS, three parameters. As a function: cfunction_call; as a
// method: method_vectorcall_VARARGS.
static PyObject *
varargs_three_params(PyObject *self, PyObject *args, PyObject *kwds)
{
    return Py_BuildValue("(sOO)", "varargs", args, kwds == NULL ? Py_True : Py_False);
}

// METH_VARARGS | METH_KEYWORDS, two parameters (the keywords are ignored).
// As a function: cfunction_call; as a method:
// method_vectorcall_VARARGS_KEYWORDS.
static PyObject *
keywords_two_params(PyObject *self, PyObject *args)
{
    return Py_BuildValue("(sO)", "keywords", args);
}

// A getter without the closure parameter (as regex's Pattern.groupindex):
// getset_get.
static PyObject *
get_value_one_param(PyObject *self)
{
    return PyLong_FromLong(((ValueObject *)self)->value);
}

// A setter without the closure parameter: getset_set.
static int
set_value_two_params(PyObject *self, PyObject *value)
{
    if (value == NULL) {
        PyErr_SetString(PyExc_AttributeError, "value cannot be deleted");
        return -1;
    }
    long v = PyLong_AsLong(value);
    if (v == -1 && PyErr_Occurred()) {
        return -1;
    }
    ((ValueObject *)self)->value = v;
    return 0;
}

// tp_call without the keywords parameter: _PyObject_MakeTpCall.
static PyObject *
call_two_params(PyObject *self, PyObject *args)
{
    return Py_BuildValue("(sO)", "called", args);
}

// --- functions of the right type ----------------------------------------------------------------

typedef struct {
    long counter;
    PyObject *heap_type;
} h5ext_state;

static h5ext_state *
state_of(PyObject *module)
{
    return (h5ext_state *)PyModule_GetState(module);
}

// METH_FASTCALL (not under the trampoline: called directly).
static PyObject *
add(PyObject *self, PyObject *const *args, Py_ssize_t nargs)
{
    long sum = 0;
    for (Py_ssize_t i = 0; i < nargs; i++) {
        long v = PyLong_AsLong(args[i]);
        if (v == -1 && PyErr_Occurred()) {
            return NULL;
        }
        sum += v;
    }
    return PyLong_FromLong(sum);
}

// The module's own state: a counter for each module object.
static PyObject *
counter(PyObject *self, PyObject *unused)
{
    return PyLong_FromLong(++state_of(self)->counter);
}

// call(f, *args): f(*args), from the library's frame.
static PyObject *
call(PyObject *self, PyObject *args)
{
    Py_ssize_t n = PyTuple_GET_SIZE(args);
    if (n < 1) {
        PyErr_SetString(PyExc_TypeError, "call() needs a callable");
        return NULL;
    }
    PyObject *rest = PyTuple_GetSlice(args, 1, n);
    if (rest == NULL) {
        return NULL;
    }
    PyObject *r = PyObject_Call(PyTuple_GET_ITEM(args, 0), rest, NULL);
    Py_DECREF(rest);
    return r;
}

// thread_call(f, n): [f(0), ..., f(n-1)], called from a thread the library
// starts (pthread_create), which takes the GIL with PyGILState_Ensure.
struct thread_call {
    PyObject *f;
    long n;
    PyObject *results;
    PyObject *error;
};

static void *
thread_main(void *arg)
{
    struct thread_call *c = arg;
    PyGILState_STATE g = PyGILState_Ensure();
    for (long i = 0; i < c->n; i++) {
        PyObject *r = PyObject_CallFunction(c->f, "l", i);
        if (r == NULL || PyList_Append(c->results, r) < 0) {
            Py_XDECREF(r);
            c->error = PyErr_GetRaisedException();
            break;
        }
        Py_DECREF(r);
    }
    PyGILState_Release(g);
    return NULL;
}

static PyObject *
thread_call(PyObject *self, PyObject *args)
{
    struct thread_call c = {0};
    if (!PyArg_ParseTuple(args, "Ol", &c.f, &c.n)) {
        return NULL;
    }
    c.results = PyList_New(0);
    if (c.results == NULL) {
        return NULL;
    }
    pthread_attr_t attr;
    pthread_t t;
    int err;
    Py_BEGIN_ALLOW_THREADS
    pthread_attr_init(&attr);
    pthread_attr_setstacksize(&attr, 1 << 20);
    err = pthread_create(&t, &attr, thread_main, &c);
    if (err == 0) {
        pthread_join(t, NULL);
    }
    pthread_attr_destroy(&attr);
    Py_END_ALLOW_THREADS
    if (err != 0) {
        Py_DECREF(c.results);
        errno = err;
        return PyErr_SetFromErrno(PyExc_OSError);
    }
    if (c.error != NULL) {
        Py_DECREF(c.results);
        PyErr_SetRaisedException(c.error);
        return NULL;
    }
    return c.results;
}

// The capsule h5ext.capsule: a table of functions, as extension modules
// export their C API (numpy's _ARRAY_API).
struct h5ext_api {
    long (*mul)(long, long);
    const char *tag;
};

static long
api_mul(long a, long b)
{
    return a * b;
}

static const struct h5ext_api api = {api_mul, "h5ext"};

// capsule_call(capsule, a, b): through the table in `capsule`, which may be
// another library's (a copy of this one loaded from another file).
static PyObject *
capsule_call(PyObject *self, PyObject *args)
{
    PyObject *capsule;
    long a, b;
    if (!PyArg_ParseTuple(args, "Oll", &capsule, &a, &b)) {
        return NULL;
    }
    const struct h5ext_api *p = PyCapsule_GetPointer(capsule, "h5ext.capsule");
    if (p == NULL) {
        return NULL;
    }
    return Py_BuildValue("(ls)", p->mul(a, b), p->tag);
}

// capsule_import(a, b): the same through PyCapsule_Import("h5ext.capsule").
static PyObject *
capsule_import(PyObject *self, PyObject *args)
{
    long a, b;
    if (!PyArg_ParseTuple(args, "ll", &a, &b)) {
        return NULL;
    }
    const struct h5ext_api *p = PyCapsule_Import("h5ext.capsule", 0);
    if (p == NULL) {
        return NULL;
    }
    return Py_BuildValue("(ls)", p->mul(a, b), p->tag);
}

static PyMethodDef module_methods[] = {
    {"noargs", (PyCFunction)noargs_one_param, METH_NOARGS, "METH_NOARGS, one parameter"},
    {"meth_o", (PyCFunction)o_three_params, METH_O, "METH_O, three parameters"},
    {"varargs", (PyCFunction)varargs_three_params, METH_VARARGS, "METH_VARARGS, three parameters"},
    {"keywords", (PyCFunction)keywords_two_params, METH_VARARGS | METH_KEYWORDS,
     "METH_VARARGS | METH_KEYWORDS, two parameters"},
    {"add", (PyCFunction)add, METH_FASTCALL, "the sum of the arguments (METH_FASTCALL)"},
    {"counter", counter, METH_NOARGS, "this module object's counter, incremented"},
    {"call", call, METH_VARARGS, "call(f, *args): f(*args)"},
    {"thread_call", thread_call, METH_VARARGS, "thread_call(f, n): f(0) ... f(n-1) in a thread of the library's"},
    {"capsule_call", capsule_call, METH_VARARGS, "capsule_call(capsule, a, b): a * b through the capsule"},
    {"capsule_import", capsule_import, METH_VARARGS, "capsule_import(a, b): a * b through h5ext.capsule"},
    {NULL, NULL, 0, NULL},
};

// --- the types ----------------------------------------------------------------------------------
// Both have the same methods (the mismatched ones), the getter and setter
// `value` and tp_call.

static PyMethodDef value_methods[] = {
    {"noargs", (PyCFunction)noargs_one_param, METH_NOARGS, NULL},
    {"meth_o", (PyCFunction)o_three_params, METH_O, NULL},
    {"varargs", (PyCFunction)varargs_three_params, METH_VARARGS, NULL},
    {"keywords", (PyCFunction)keywords_two_params, METH_VARARGS | METH_KEYWORDS, NULL},
    {NULL, NULL, 0, NULL},
};

static PyGetSetDef value_getset[] = {
    {"value", (getter)get_value_one_param, (setter)set_value_two_params, "a number", NULL},
    {NULL, NULL, NULL, NULL, NULL},
};

static PyTypeObject StaticType = {
    .ob_base = PyVarObject_HEAD_INIT(NULL, 0)
    .tp_name = "h5ext.Static",
    .tp_doc = "a static type",
    .tp_basicsize = sizeof(ValueObject),
    .tp_flags = Py_TPFLAGS_DEFAULT,
    .tp_new = PyType_GenericNew,
    .tp_call = (ternaryfunc)call_two_params,
    .tp_methods = value_methods,
    .tp_getset = value_getset,
};

// The heap type's method that finds its module's state (METH_METHOD).
static PyObject *
module_counter(PyObject *self, PyTypeObject *defining_class, PyObject *const *args, size_t nargsf,
               PyObject *kwnames)
{
    h5ext_state *st = PyType_GetModuleState(defining_class);
    return st == NULL ? NULL : PyLong_FromLong(st->counter);
}

static PyMethodDef heap_methods[] = {
    {"noargs", (PyCFunction)noargs_one_param, METH_NOARGS, NULL},
    {"meth_o", (PyCFunction)o_three_params, METH_O, NULL},
    {"varargs", (PyCFunction)varargs_three_params, METH_VARARGS, NULL},
    {"keywords", (PyCFunction)keywords_two_params, METH_VARARGS | METH_KEYWORDS, NULL},
    {"module_counter", (PyCFunction)(void (*)(void))module_counter, METH_METHOD | METH_FASTCALL | METH_KEYWORDS,
     "the counter of the module that defined the type"},
    {NULL, NULL, 0, NULL},
};

static void
heap_dealloc(PyObject *self)
{
    PyTypeObject *tp = Py_TYPE(self);
    tp->tp_free(self);
    Py_DECREF(tp);
}

static PyType_Slot heap_slots[] = {
    {Py_tp_doc, "a heap type"},
    {Py_tp_new, PyType_GenericNew},
    {Py_tp_dealloc, heap_dealloc},
    {Py_tp_call, (ternaryfunc)call_two_params},
    {Py_tp_methods, heap_methods},
    {Py_tp_getset, value_getset},
    {0, NULL},
};

static PyType_Spec heap_spec = {
    .name = "h5ext.Heap",
    .basicsize = sizeof(ValueObject),
    .flags = Py_TPFLAGS_DEFAULT,
    .slots = heap_slots,
};

// --- the module ---------------------------------------------------------------------------------

static int
h5ext_exec(PyObject *m)
{
    if (PyType_Ready(&StaticType) < 0 || PyModule_AddType(m, &StaticType) < 0) {
        return -1;
    }
    h5ext_state *st = state_of(m);
    st->heap_type = PyType_FromModuleAndSpec(m, &heap_spec, NULL);
    if (st->heap_type == NULL || PyModule_AddType(m, (PyTypeObject *)st->heap_type) < 0) {
        return -1;
    }
    return PyModule_Add(m, "capsule", PyCapsule_New((void *)&api, "h5ext.capsule", NULL));
}

static int
h5ext_traverse(PyObject *m, visitproc visit, void *arg)
{
    h5ext_state *st = state_of(m);
    Py_VISIT(st->heap_type);
    return 0;
}

static int
h5ext_clear(PyObject *m)
{
    h5ext_state *st = state_of(m);
    Py_CLEAR(st->heap_type);
    return 0;
}

static PyModuleDef_Slot h5ext_slots[] = {
    {Py_mod_exec, h5ext_exec},
    // The static type is shared by every module object of this library.
    {Py_mod_multiple_interpreters, Py_MOD_MULTIPLE_INTERPRETERS_NOT_SUPPORTED},
    {0, NULL},
};

static struct PyModuleDef h5ext_def = {
    .m_base = PyModuleDef_HEAD_INIT,
    .m_name = "h5ext",
    .m_doc = "h5box's test extension module (tests/programs/py)",
    .m_size = sizeof(h5ext_state),
    .m_methods = module_methods,
    .m_slots = h5ext_slots,
    .m_traverse = h5ext_traverse,
    .m_clear = h5ext_clear,
};

PyMODINIT_FUNC
PyInit_h5ext(void)
{
    return PyModuleDef_Init(&h5ext_def);
}

// The same module under a second name (a link h5ext_alias.<suffix> -> h5ext.<suffix>).
PyMODINIT_FUNC
PyInit_h5ext_alias(void)
{
    return PyModuleDef_Init(&h5ext_def);
}
