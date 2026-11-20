// SPDX-License-Identifier: Apache-2.0 OR MIT
// The scope a library's imports are bound in (dltest scope): the dependency
// of libdupi.so, with its own dup_fn() and dup_data.
int dup_data = 'B';
int dup_fn(void) { return 'B'; }
