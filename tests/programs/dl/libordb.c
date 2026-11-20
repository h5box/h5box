// SPDX-License-Identifier: Apache-2.0 OR MIT
// Symbol resolution order: a dependency of libordc.so (RTLD_LOCAL).
char who(void) { return 'B'; }
char b_only(void) { return 'b'; }
