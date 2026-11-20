// SPDX-License-Identifier: Apache-2.0 OR MIT
// Imports a symbol nobody defines: dlopen() fails (RTLD_NOW) and says which.
extern int does_not_exist_anywhere(int);
int unres_call(int x) { return does_not_exist_anywhere(x); }
