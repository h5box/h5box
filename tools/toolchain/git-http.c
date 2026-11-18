// SPDX-License-Identifier: Apache-2.0 OR MIT
/*
 * Git's HTTP programs as one binary for h5box (built by build-git.sh): the
 * name it is started under picks the program, as with BusyBox. Each
 * program's cmd_main() is compiled under another name; Git's common-main.c
 * calls this one. They share nearly all of libgit and libcurl, so one binary
 * is about a quarter of the four.
 */
#include "git-compat-util.h"

int cmd_main_remote_curl(int argc, const char **argv);
int cmd_main_http_fetch(int argc, const char **argv);
int cmd_main_http_push(int argc, const char **argv);
int cmd_main_http_backend(int argc, const char **argv);

int cmd_main(int argc, const char **argv)
{
	const char *name = strrchr(argv[0], '/');

	name = name ? name + 1 : argv[0];
	/* git-remote-http, -https, -ftp and -ftps */
	if (starts_with(name, "git-remote-"))
		return cmd_main_remote_curl(argc, argv);
	if (!strcmp(name, "git-http-fetch"))
		return cmd_main_http_fetch(argc, argv);
	if (!strcmp(name, "git-http-push"))
		return cmd_main_http_push(argc, argv);
	if (!strcmp(name, "git-http-backend"))
		return cmd_main_http_backend(argc, argv);
	die("%s: run this as git-remote-http(s), git-http-fetch, git-http-push or git-http-backend", name);
}
