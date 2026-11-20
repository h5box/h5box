// SPDX-License-Identifier: Apache-2.0 OR MIT
// The scope a library's imports are bound in (dltest scope): loaded
// RTLD_LOCAL first, made RTLD_GLOBAL later. Defines dup_fn() and dup_data,
// as libdupb.so also does.
int dup_data = 'A';
int dup_fn(void) { return 'A'; }
