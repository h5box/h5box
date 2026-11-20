// SPDX-License-Identifier: Apache-2.0 OR MIT
// Symbol resolution order: needs libordb.so. Its imports are looked up in the
// main program, then the RTLD_GLOBAL libraries, then its own dependencies:
// common_name() is the main program's, who() liborda's, b_only() libordb's.
char who(void);
char common_name(void);
char b_only(void);
int ord_report(char *out) {
  out[0] = common_name();
  out[1] = who();
  out[2] = b_only();
  out[3] = 0;
  return 3;
}
