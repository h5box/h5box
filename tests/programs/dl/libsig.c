// SPDX-License-Identifier: Apache-2.0 OR MIT
// Declares a function of the main program with the wrong type: the import's
// signature differs from the export's, which instantiation rejects.
extern int main_func(double, double);
int sig_call(void) { return main_func(1.0, 2.0); }
