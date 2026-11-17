// A Node-API addon built for WebAssembly, without a libc, the way emnapi
// expects one: Node-API's functions imported from module "napi";
// napi_register_wasm_v1, malloc, free, the memory and the function table
// exported. process.dlopen in a box's Node.js loads it
// (tests/integration/nodejs-addons.test.ts). Built by tools/build-programs.mjs
// as tests/programs/addons/bin/napi-basic.node.

typedef __SIZE_TYPE__ size_t;
typedef struct napi_env__ *napi_env;
typedef struct napi_value__ *napi_value;
typedef struct napi_callback_info__ *napi_callback_info;
typedef int napi_status; // napi_ok is 0
typedef napi_value (*napi_callback)(napi_env env, napi_callback_info info);

#define NAPI(name) __attribute__((import_module("napi"), import_name(#name)))
NAPI(napi_get_cb_info) napi_status napi_get_cb_info(napi_env, napi_callback_info, size_t *argc, napi_value *argv, napi_value *this_arg, void **data);
NAPI(napi_get_undefined) napi_status napi_get_undefined(napi_env, napi_value *result);
NAPI(napi_get_value_double) napi_status napi_get_value_double(napi_env, napi_value, double *result);
NAPI(napi_create_double) napi_status napi_create_double(napi_env, double value, napi_value *result);
NAPI(napi_get_value_string_utf8) napi_status napi_get_value_string_utf8(napi_env, napi_value, char *buf, size_t size, size_t *result);
NAPI(napi_create_string_utf8) napi_status napi_create_string_utf8(napi_env, const char *str, size_t length, napi_value *result);
NAPI(napi_create_function) napi_status napi_create_function(napi_env, const char *name, size_t length, napi_callback cb, void *data, napi_value *result);
NAPI(napi_set_named_property) napi_status napi_set_named_property(napi_env, napi_value object, const char *name, napi_value value);
NAPI(napi_call_function) napi_status napi_call_function(napi_env, napi_value recv, napi_value fn, size_t argc, const napi_value *argv, napi_value *result);
NAPI(napi_throw_error) napi_status napi_throw_error(napi_env, const char *code, const char *msg);

// emnapi copies strings and buffers through the addon's own allocator: a bump allocator does for a test.
extern unsigned char __heap_base;
static unsigned long heap_top;

__attribute__((export_name("malloc"))) void *malloc(size_t n) {
  if (!heap_top) heap_top = (unsigned long)&__heap_base;
  unsigned long p = (heap_top + 15) & ~15ul;
  unsigned long end = p + n;
  unsigned long have = __builtin_wasm_memory_size(0) * 65536ul;
  if (end > have && __builtin_wasm_memory_grow(0, (end - have + 65535) / 65536) == (size_t)-1) return 0;
  heap_top = end;
  return (void *)p;
}

__attribute__((export_name("free"))) void free(void *p) { (void)p; }

static size_t length(const char *s) {
  size_t n = 0;
  while (s[n]) n++;
  return n;
}

/** add(a, b): a + b, or throws when they are not numbers. */
static napi_value add(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2], result;
  double a, b;
  napi_get_cb_info(env, info, &argc, argv, 0, 0);
  if (argc < 2 || napi_get_value_double(env, argv[0], &a) != 0 || napi_get_value_double(env, argv[1], &b) != 0) {
    napi_throw_error(env, "EINVAL", "add() takes two numbers");
    return 0;
  }
  napi_create_double(env, a + b, &result);
  return result;
}

/** greet(name): "hello, <name>" (strings through the addon's memory). */
static napi_value greet(napi_env env, napi_callback_info info) {
  size_t argc = 1, n = 0;
  napi_value name, result;
  char buf[96];
  const char *hello = "hello, ";
  for (int i = 0; i < 7; i++) buf[i] = hello[i];
  napi_get_cb_info(env, info, &argc, &name, 0, 0);
  if (argc < 1 || napi_get_value_string_utf8(env, name, buf + 7, sizeof buf - 7, &n) != 0) {
    napi_throw_error(env, "EINVAL", "greet() takes a string");
    return 0;
  }
  napi_create_string_utf8(env, buf, 7 + n, &result);
  return result;
}

/** call(fn, x): fn(x), a call back into JavaScript (through the function table). */
static napi_value call(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2], recv, result = 0;
  napi_get_cb_info(env, info, &argc, argv, 0, 0);
  napi_get_undefined(env, &recv);
  napi_call_function(env, recv, argv[0], 1, &argv[1], &result);
  return result;
}

static void define(napi_env env, napi_value exports, const char *name, napi_callback cb) {
  napi_value fn;
  napi_create_function(env, name, length(name), cb, 0, &fn);
  napi_set_named_property(env, exports, name, fn);
}

__attribute__((export_name("napi_register_wasm_v1"))) napi_value napi_register_wasm_v1(napi_env env, napi_value exports) {
  napi_value arch;
  define(env, exports, "add", add);
  define(env, exports, "greet", greet);
  define(env, exports, "call", call);
  napi_create_string_utf8(env, "wasm32", 6, &arch);
  napi_set_named_property(env, exports, "arch", arch);
  return exports;
}
