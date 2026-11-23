/*
 * dlopen() of libraries that are linked into the program. Rust crates load their C libraries with dlopen
 * (khronos-egl: libEGL; wayland-sys: libwayland-client and libwayland-egl; xkbcommon-dl: libxkbcommon); a program
 * for h5box links them statically instead (docs/webgpu.md "Rust": smaller, and no calls through a side module), with
 * --wrap=dlopen, --wrap=dlsym, --wrap=dlclose and --wrap=dlerror. A library named in static_dl_libraries (written by
 * build-wgpu-rs.sh from the static libraries and their headers) is answered from its table of symbols; anything else
 * goes to the libc's (h5box's loader). dlsym(RTLD_DEFAULT) also finds static_dl_default, the libc's functions that
 * crates look up so before making the system call themselves (rustix: memfd_create): a static program exports none
 * of its libc, and wali-musl's syscall() does not take every number its libc has a function for.
 *
 * h5box's own (SPDX-License-Identifier: Apache-2.0 OR MIT).
 */
#include <dlfcn.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

struct static_symbol {
  const char *name;
  void *address;
};

struct static_library {
  const char *const *names; /* the sonames it answers to, NULL-terminated */
  const struct static_symbol *symbols; /* sorted by name (strcmp) */
  size_t count;
};

extern const struct static_library static_dl_libraries[];
extern const size_t static_dl_count;
extern const struct static_library static_dl_default;

void *__real_dlopen(const char *file, int mode);
void *__real_dlsym(void *restrict handle, const char *restrict name);
int __real_dlclose(void *handle);
char *__real_dlerror(void);

static _Thread_local const char *missing; /* the name dlsym() did not find in a table, for dlerror() */
static _Thread_local char message[160];

static const struct static_library *library_of(const void *handle) {
  for (size_t i = 0; i < static_dl_count; i++)
    if (handle == &static_dl_libraries[i]) return &static_dl_libraries[i];
  return NULL;
}

void *__wrap_dlopen(const char *file, int mode) {
  if (file) {
    const char *base = strrchr(file, '/');
    base = base ? base + 1 : file;
    for (size_t i = 0; i < static_dl_count; i++)
      for (const char *const *n = static_dl_libraries[i].names; *n; n++)
        if (!strcmp(*n, base)) return (void *)&static_dl_libraries[i];
  }
  return __real_dlopen(file, mode);
}

static void *find(const struct static_library *l, const char *name) {
  size_t lo = 0, hi = l->count;
  while (lo < hi) {
    size_t mid = lo + (hi - lo) / 2;
    int c = strcmp(name, l->symbols[mid].name);
    if (!c) return l->symbols[mid].address;
    if (c < 0) hi = mid;
    else lo = mid + 1;
  }
  return NULL;
}

void *__wrap_dlsym(void *restrict handle, const char *restrict name) {
  const struct static_library *l = library_of(handle);
  if (!l) {
    void *a = handle == RTLD_DEFAULT ? find(&static_dl_default, name) : NULL;
    return a ? a : __real_dlsym(handle, name);
  }
  void *a = find(l, name);
  if (!a) missing = name;
  return a;
}

int __wrap_dlclose(void *handle) {
  return library_of(handle) ? 0 : __real_dlclose(handle);
}

/* --- OpenGL ES through eglGetProcAddress -------------------------------------------------------------------------
 * WALI's long has 64 bits and its pointers 32, so Khronos' GLintptr and GLsizeiptr (khronos_intptr_t, khronos_ssize_t:
 * long here) are 64-bit in h5box's libGLESv2, while Rust's GL bindings (glow) take them as isize: a call through the
 * pointer eglGetProcAddress gives would not match the function's WebAssembly type (a trap). The table answers
 * eglGetProcAddress with static_dl_eglGetProcAddress, which gives these functions with Rust's widths in front of the
 * library's. build-wgpu-rs.sh checks that the list has every function of libGLESv2 that takes those types. */
#ifdef GL_ES_VERSION_3_0
#define SHIM(name) {#name, (void *)shim_##name}
static void shim_glBindBufferRange(GLenum t, GLuint i, GLuint b, int32_t o, int32_t n) { glBindBufferRange(t, i, b, o, n); }
static void shim_glBufferData(GLenum t, int32_t n, const void *d, GLenum u) { glBufferData(t, n, d, u); }
static void shim_glBufferSubData(GLenum t, int32_t o, int32_t n, const void *d) { glBufferSubData(t, o, n, d); }
static void shim_glCopyBufferSubData(GLenum r, GLenum w, int32_t ro, int32_t wo, int32_t n) { glCopyBufferSubData(r, w, ro, wo, n); }
static void shim_glFlushMappedBufferRange(GLenum t, int32_t o, int32_t n) { glFlushMappedBufferRange(t, o, n); }
static void *shim_glMapBufferRange(GLenum t, int32_t o, int32_t n, GLbitfield a) { return glMapBufferRange(t, o, n, a); }
/* Sorted by name. */
static const struct static_symbol gl_shims[] = {
    SHIM(glBindBufferRange), SHIM(glBufferData), SHIM(glBufferSubData),
    SHIM(glCopyBufferSubData), SHIM(glFlushMappedBufferRange), SHIM(glMapBufferRange),
};

__eglMustCastToProperFunctionPointerType static_dl_eglGetProcAddress(const char *name) {
  const struct static_library shims = {NULL, gl_shims, sizeof gl_shims / sizeof gl_shims[0]};
  void *a = name ? find(&shims, name) : NULL;
  return a ? (__eglMustCastToProperFunctionPointerType)a : eglGetProcAddress(name);
}
#endif

char *__wrap_dlerror(void) {
  if (!missing) return __real_dlerror();
  strcpy(message, "symbol not found in a library linked into the program: ");
  strncat(message, missing, sizeof message - strlen(message) - 1);
  missing = NULL;
  return message;
}
