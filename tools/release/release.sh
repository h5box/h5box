#!/bin/sh
# release.sh <version> [<date, YYYY-MM-DD>]: the two attachments of an h5box release that carries the program
# package (docs/third-party-programs.md: h5box-apps-<version>.tar.xz and h5box-apps-<version>-source.tar), from
# scratch: stage.sh, finalize.sh, check.sh, one after another. Nothing is uploaded. It needs sh, GNU tar, gzip,
# xz, sha256sum, unzip, patch, python3 and node (check.sh: check-upstream-icons.py, tools/toolchain/desktop.mjs of the
# checkout it runs from) and the files named by these variables (absolute paths, or relative to where it is started):
#
#   RELEASE_OUT     where the release is made (made if it is not there): stage/ (the attachments laid out), the
#                   two attachments and their SHA256SUMS, archive/ (the sources that components.tsv's omit lines
#                   leave out of the source attachment, with their SHA256SUMS: kept here, not released) and work/
#                   (the documents filled in, apps.sha256, source.sha256, what stage.sh read and wrote)
#   RELEASE_PREV    the stage/ of the release this one builds on (0.10.0's, for the release after it), with its
#                   h5box-apps-<previous>/ and h5box-apps-<previous>-source/, and the archive/ next to it (what that
#                   release's omit lines left out: the previous source too); RELEASE_PREV_VERSION (default 0.10.0)
#                   names it. Read only: what is unchanged is a hard link to its file, so it must be on the same
#                   file system as RELEASE_OUT
#   RELEASE_APPS    the program package (.tgz) the release's regression ran with
#   RELEASE_INPUTS  node/ (node.jsexe, node-amaro.js and npm.tar.gz as the release's regression built and ran them),
#                   h5box-src/ (git archive of the commits that stage.sh and components.tsv name:
#                   toolchain-<commit>.tar.gz of tools/toolchain with the prefix toolchain-<commit>/,
#                   h5box-<commit>.tar.gz of the whole tree, for those the documents name), dl/ (the upstream files that the previous release's
#                   source attachment lacks, by their own names: source packages, single files, wheels, crates;
#                   and <crate>-<version>/<file>, each licence text that a crate-licence line of components.tsv
#                   names) and wheels/ (<name>.crates.txt of each Rust extension and of each cargo line's
#                   program, as its build wrote it: wheels/build.sh, rust/build-wgpu-rs.sh in tools/toolchain)
#
#   RELEASE_OUT=/data/rel RELEASE_PREV=/data/rel-0.9.0/stage RELEASE_APPS=/data/apps.tgz \
#     RELEASE_INPUTS=/data/rel-inputs tools/release/release.sh <version> <YYYY-MM-DD>
#
# What changed since the previous release is written in stage.sh (node.jsexe's commit), in components.tsv (the wheels and the commits they were built with, what their recipes' sources are,
# what the rebuilt programs' scripts pin) and in the documents, THIRD-PARTY.md.in, README-bin.md.in and
# README-src.md.in here (edited by hand for each release; stage.sh fills in the numbers and the wheels' rows).
# The public GitHub release notes body is maintained in docs/releases/v<version>.md (referenced by
# README-bin.md.in and README-src.md.in).
# As they are, they make the attachments of the release after 0.10.0 on 0.10.0's (the version is the argument),
# with the package apps-sc3r-office.tgz.
set -eu
[ $# -ge 1 ] && [ $# -le 2 ] || { echo "usage: release.sh <version> [YYYY-MM-DD]" >&2; exit 2; }
# Nothing from the environment changes the bytes: xz, gzip and tar read options from these, and the order of
# sort and the names of files depend on the locale.
unset XZ_OPT XZ_DEFAULTS GZIP TAR_OPTIONS
export LC_ALL=C
umask 022
here=$(cd "$(dirname "$0")" && pwd)
s=$(date +%s)
sh "$here/stage.sh" "$1"
sh "$here/finalize.sh" "$@"
sh "$here/check.sh" "$1"
echo "release $1: $(($(date +%s) - s)) s"
