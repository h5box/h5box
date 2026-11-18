// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Arjun Ramesh (the code: WALI's toolchains/rt_builtins/wali_rt.c)
// Copyright 2026 The h5box Authors (the comments)
// The MIT licence text is in LICENSES/MIT.txt.
//
// The WALI runtime helpers that WALI's toolchain adds to the compiler-rt
// builtins (WALI: toolchains/rt_builtins/wali_rt.c). They let a runtime grow
// and measure the module's memory through exports. h5box manages memory in
// the kernel and does not call them; they are kept so that a binary built
// here also runs on WALI's reference runtime.

#include <stdint.h>

__attribute__((export_name("__wasm_memory_grow")))
int32_t __walirt_wasm_memory_grow(int32_t pages) {
  return __builtin_wasm_memory_grow(0, pages);
}

__attribute__((export_name("__wasm_memory_size")))
int32_t __walirt_wasm_memory_size(void) {
  return __builtin_wasm_memory_size(0);
}
