#!/bin/sh
# Builds BusyBox (static, defconfig minus what cannot work, with Unicode) for h5box.
# Runs inside the toolchain image:
#
#   tools/toolchain/run.sh tools/toolchain/build-busybox.sh [out-dir]
#
# Sources are downloaded and checked into $BUSYBOX_SRC (default: src/) and
# built there; out-dir (default: out/busybox) receives busybox.wasm (not yet
# prepared: run tools/prepare-wasm.mjs on it), the .config, the applet list
# and the build log. BUSYBOX_VERSION and BUSYBOX_SHA256 select another release.
set -eu

version=${BUSYBOX_VERSION:-1.36.1}
sha256=${BUSYBOX_SHA256:-b8cc24c9574d809e7279c3be349795c5d5ceb6fdf19ca709f80cde50e47de314}
out=${1:-out/busybox}
src=${BUSYBOX_SRC:-src}
jobs=${JOBS:-$(nproc)}

command -v wali-cc >/dev/null || { echo "run this inside the toolchain image (tools/toolchain/run.sh)" >&2; exit 1; }

# Options turned off on top of defconfig. The first line keeps the build a
# single static executable. tc does not build: Linux 6.8 dropped the CBQ
# scheduler from the UAPI headers, and BusyBox 1.36.1's tc still uses it. The
# rest drive what a box does not have: an initramfs, block and loop devices,
# hotplug events, flash chips, I2C buses, watchdogs, framebuffers, virtual
# consoles, network cards and their link layer. Last, wget's attempt to run
# an "openssl" program for https: there is none, and it only falls back to
# BusyBox's own TLS client where a vfork child shares its parent's memory
# (h5box's vfork is a fork); without the option it uses that client directly.
disable="
  FEATURE_SHARED_BUSYBOX BUILD_LIBBUSYBOX PIE
  TC
  LINUXRC RUN_INIT
  LOSETUP FEATURE_MOUNT_LOOP BLKDISCARD BLOCKDEV EJECT FSFREEZE FSTRIM HDPARM IONICE
  NBDCLIENT PARTPROBE RAIDAUTORUN
  UEVENT MDEV FEATURE_MDEV_DAEMON ACPID SEEDRNG
  NANDWRITE NANDDUMP UBIATTACH UBIDETACH UBIMKVOL UBIRMVOL UBIRSVOL UBIUPDATEVOL UBIRENAME
  I2CGET I2CSET I2CDUMP I2CDETECT I2CTRANSFER BEEP FBSPLASH WATCHDOG
  CONSPY KBD_MODE LOADFONT SETFONT OPENVT SHOWKEY VLOCK
  IFPLUGD ETHER_WAKE IFENSLAVE NAMEIF SLATTACH TUNCTL ZCIP BRCTL UDHCPC UDHCPC6
  FEATURE_WGET_OPENSSL
"
# Options turned on: every printable character on output and in the shell's
# line editing. defconfig takes anything past U+02FF for unprintable and wide
# or combining characters for unusable, so ls printed 论文五.docx as ???.docx
# and the shell echoed typed Chinese as ?. 0 lets them all through (BusyBox
# reads it as up to U+2FFFF).
enable="LAST_SUPPORTED_WCHAR=0 UNICODE_WIDE_WCHARS=y UNICODE_COMBINING_WCHARS=y"

mkdir -p "$src" "$out"
tarball="$src/busybox-$version.tar.bz2"
if [ ! -f "$tarball" ]; then
  curl -fsSL -o "$tarball.part" "https://busybox.net/downloads/busybox-$version.tar.bz2"
  mv "$tarball.part" "$tarball"
fi
echo "$sha256  $tarball" | sha256sum -c -
build="$src/busybox-$version"
rm -rf "$build"
tar -xjf "$tarball" -C "$src"

tools="CC=wali-cc HOSTCC=gcc AR=llvm-ar NM=llvm-nm STRIP=llvm-strip OBJCOPY=llvm-objcopy OBJDUMP=llvm-objdump"
# shellcheck disable=SC2086 # $tools is a list of assignments
make -C "$build" -s $tools defconfig >/dev/null

config="$build/.config"
set_opt() { # name value: y, n, or a quoted string
  sed -i -e "/^CONFIG_$1=/d" -e "/^# CONFIG_$1 is not set/d" "$config"
  if [ "$2" = n ]; then echo "# CONFIG_$1 is not set" >>"$config"; else echo "CONFIG_$1=$2" >>"$config"; fi
}
set_opt STATIC y
for name in $disable; do set_opt "$name" n; done
for opt in $enable; do set_opt "${opt%%=*}" "${opt#*=}"; done
# shellcheck disable=SC2086
yes '' | make -C "$build" -s $tools oldconfig >/dev/null
for name in $disable; do
  if grep -q "^CONFIG_$name=y" "$config"; then echo "warning: CONFIG_$name is still enabled" >&2; fi
done
for opt in $enable; do
  grep -q "^CONFIG_$opt\$" "$config" || { echo "CONFIG_$opt did not take" >&2; exit 1; }
done

start=$(date +%s)
# shellcheck disable=SC2086
if ! make -C "$build" -j"$jobs" $tools SKIP_STRIP=y busybox >"$out/build.log" 2>&1; then
  tail -40 "$out/build.log" >&2
  exit 1
fi
cp "$build/busybox_unstripped" "$out/busybox.wasm"
cp "$config" "$out/busybox.config"
make -C "$build" -s $tools busybox.links >/dev/null 2>&1 || true
[ -f "$build/busybox.links" ] && sed 's|.*/||' "$build/busybox.links" | sort >"$out/applets.txt"
echo "busybox $version: $out/busybox.wasm ($(wc -c <"$out/busybox.wasm") bytes, $(($(date +%s) - start)) s)"
