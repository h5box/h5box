// SPDX-License-Identifier: Apache-2.0 OR MIT
// Two versions of one library (-DVER=1, -DVER=2), for a file that is
// replaced while a process has it loaded.
int ver(void) { return VER; }
