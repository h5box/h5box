// SPDX-License-Identifier: Apache-2.0 OR MIT
// Data aligned past a page (the loader maps more than its size to align it)
// and an import nobody defines: dlopen() maps the data, then fails
// (dltest again), and must give back the whole mapping.
int align_missing_everywhere(void);
_Alignas(65536) char align_data[16] = {1};
int align_use(void) { return align_data[0] + align_missing_everywhere(); }
