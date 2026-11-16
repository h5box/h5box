/* What the parts of the runtime's native library share (native.c). */
#ifndef NODE_NATIVE_H
#define NODE_NATIVE_H

/* A function the runtime calls: exported from the WebAssembly module under `name`. */
#define EXPORT(name) __attribute__((export_name(#name)))

#endif
