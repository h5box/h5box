// SPDX-License-Identifier: Apache-2.0 OR MIT
// The scope a library's imports are bound in (dltest scope): needs
// libdupb.so. Loaded while libdupa.so is RTLD_LOCAL, it gets libdupb.so's
// dup_fn() and dup_data, and keeps them in every thread and forked child
// after libdupa.so has become RTLD_GLOBAL.
int dup_fn(void);
extern int dup_data;
int i_call(void) { return dup_fn(); }
void *i_fn(void) { return (void *)dup_fn; }
int *i_data(void) { return &dup_data; }
