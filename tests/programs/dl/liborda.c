// SPDX-License-Identifier: Apache-2.0 OR MIT
// Symbol resolution order: loaded RTLD_GLOBAL, it defines who() and
// common_name(), as libordb.so and the main program also do.
char who(void) { return 'A'; }
char common_name(void) { return 'a'; }
