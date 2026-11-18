// SPDX-License-Identifier: Apache-2.0 OR MIT
// ffmpeg and ffprobe in one program, chosen by the name it was started
// under (argv[0]), the way BusyBox picks its applets. Each tool links all of
// FFmpeg's libraries, 26 MB apiece, and shares all but its own few files
// with the other. multicall.mk compiles those files with their main and the
// three names cmdutils.c expects every tool to define renamed to
// ffmpeg_<name> and ffprobe_<name>; this file defines the plain names for
// cmdutils.c and dispatches.

#include <string.h>

int ffmpeg_main(int argc, char **argv);
int ffprobe_main(int argc, char **argv);
void ffmpeg_show_help_default(const char *opt, const char *arg);
void ffprobe_show_help_default(const char *opt, const char *arg);
extern const char ffmpeg_program_name[], ffprobe_program_name[];
extern const int ffmpeg_program_birth_year, ffprobe_program_birth_year;

// cmdutils.h declares these const: they are set once, before the tool runs.
char program_name[16];
int program_birth_year;
void show_help_default(const char *opt, const char *arg);
int main(int argc, char **argv);

static int probe;

void show_help_default(const char *opt, const char *arg) {
  (probe ? ffprobe_show_help_default : ffmpeg_show_help_default)(opt, arg);
}

int main(int argc, char **argv) {
  const char *name = argc > 0 && argv[0] ? argv[0] : "";
  const char *slash = strrchr(name, '/');
  probe = !strncmp(slash ? slash + 1 : name, "ffprobe", 7);
  strncpy(program_name, probe ? ffprobe_program_name : ffmpeg_program_name, sizeof program_name - 1);
  program_birth_year = probe ? ffprobe_program_birth_year : ffmpeg_program_birth_year;
  return (probe ? ffprobe_main : ffmpeg_main)(argc, argv);
}
