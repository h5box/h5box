// SPDX-License-Identifier: Apache-2.0 OR MIT
// The scope a library's imports are bound in (dltest scope): needs nothing,
// so it finds dup_fn() and dup_data only in an RTLD_GLOBAL library. Loaded
// after another thread made libdupa.so RTLD_GLOBAL, it gets libdupa.so's.
int dup_fn(void);
extern int dup_data;
int k_call(void) { return dup_fn(); }
int *k_data(void) { return &dup_data; }
