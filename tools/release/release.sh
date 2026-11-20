#!/bin/sh
# release.sh <version> [<date, YYYY-MM-DD>]: the two attachments of an h5box release that carries the program
# package (docs/third-party-programs.md: h5box-apps-<version>.tar.gz and h5box-apps-<version>-source.tar), from
# scratch: stage.sh, finalize.sh, check.sh, one after another. Nothing is uploaded. It needs sh, GNU tar, gzip,
# xz, sha256sum and the files named by these variables (absolute paths, or relative to where it is started):
#
#   RELEASE_OUT     where the release is made (made if it is not there): stage/ (the attachments laid out), the
#                   two attachments and their SHA256SUMS, and work/ (the documents filled in, apps.sha256,
#                   source.sha256)
#   RELEASE_PREV    the stage/ of the release this one builds on (0.3.0 built on 0.1.0's), with its
#                   h5box-apps-<previous>/ and h5box-apps-<previous>-source/; RELEASE_PREV_VERSION (default 0.1.0)
#                   names it. Read only: what is unchanged is a hard link to its file, so it must be on the same
#                   file system as RELEASE_OUT
#   RELEASE_APPS    the program package (.tgz) the release's regression ran with
#   RELEASE_INPUTS  node/ (node.jsexe and npm.tar.gz as the release's regression built and ran them),
#                   h5box-src/ (git archive of the commits stage.sh names: toolchain-<commit>.tar.gz of
#                   tools/toolchain with the prefix toolchain-<commit>/, h5box-<commit>.tar.gz of the whole
#                   tree) and dl/ (the upstream files that the previous release's source attachment lacks)
#
#   RELEASE_OUT=/data/rel RELEASE_PREV=/data/rel-0.1.0/stage RELEASE_APPS=/data/apps.tgz \
#     RELEASE_INPUTS=/data/rel-inputs tools/release/release.sh 0.3.0 2026-11-20
#
# What changed since the previous release is written in stage.sh (the commits the rebuilt programs were built
# at, what is linked or added) and in the documents, THIRD-PARTY.md.in, README-bin.md.in and README-src.md.in
# here (edited by hand for each release; stage.sh fills in @VERSION@ and @NFILES@). As they are, they make
# 0.3.0's attachments: with 0.1.0's stage/, the program package of 0.3.0's regression and its inputs, the
# same bytes as the release's (same date).
set -eu
[ $# -ge 1 ] && [ $# -le 2 ] || { echo "usage: release.sh <version> [YYYY-MM-DD]" >&2; exit 2; }
here=$(cd "$(dirname "$0")" && pwd)
s=$(date +%s)
sh "$here/stage.sh" "$1"
sh "$here/finalize.sh" "$@"
sh "$here/check.sh" "$1"
echo "release $1: $(($(date +%s) - s)) s"
