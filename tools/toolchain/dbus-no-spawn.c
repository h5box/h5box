/*
 * Stand-ins for the three calls libdbus uses to start a process: fork and execv/execvp in dbus-sysdeps-unix.c, for the
 * "unixexec:" transport (_dbus_connect_exec) and for reading the output of a helper program (the autolaunch's, which
 * the build leaves out, shares the function). build-dbus.sh compiles the library with -Dfork=h5box_dbus_fork and
 * the like, so that the archive refers to these and not to the libc's: a program that imports fork is run through
 * Asyncify by tools/prepare-wasm.mjs, which the programs linking libdbus avoid (docs/portal-chooser.md, "风险").
 * The callers treat the failure as any other that a process could not be started.
 *
 * h5box's own (SPDX-License-Identifier: Apache-2.0 OR MIT).
 */
#include <errno.h>
#include <sys/types.h>

pid_t h5box_dbus_fork(void) {
  errno = ENOSYS;
  return -1;
}

int h5box_dbus_execv(const char *path, char *const argv[]) {
  (void)path;
  (void)argv;
  errno = ENOSYS;
  return -1;
}

int h5box_dbus_execvp(const char *file, char *const argv[]) {
  (void)file;
  (void)argv;
  errno = ENOSYS;
  return -1;
}
