// SPDX-License-Identifier: Apache-2.0 OR MIT
// A library another one needs (DT_NEEDED): libuse.so is linked against it.
int dep_value = 1000;
int dep_twice(int x) { return 2 * x + dep_value; }
