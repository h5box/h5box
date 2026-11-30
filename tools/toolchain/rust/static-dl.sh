#!/bin/sh
# Sourced after common.sh by the Rust builds that link C libraries their crates load with dlopen (build-wgpu-rs.sh,
# build-egui.sh, build-craft.sh). Uses root, here and notes; defines:
#
#   static_dl dir library...       dir/static-dl.o: static-dl.c with the tables of the libraries named (egl,
#                                  wayland_client, wayland_egl, xkbcommon, fontconfig, dbus; none is fine) and of the libc's functions
#                                  rustix looks for with dlsym(RTLD_DEFAULT). With egl, it also checks that
#                                  static-dl.c's shims are libGLESv2's functions with a GLintptr or GLsizeiptr argument.
#   static_dl_link dir -lname...   cargo's link arguments for it: dlopen, dlsym, dlclose and dlerror wrapped,
#                                  dir/static-dl.o, then the libraries. They replace the ones of the call before.
#
# The variables of the functions start with sd_, so that they leave the caller's alone.

cflags="-O2 -D_GNU_SOURCE -DWL_EGL_PLATFORM -DEGL_EGLEXT_PROTOTYPES -I$root/usr/include"
sd_rustflags=$CARGO_TARGET_WASM32_WALI_LINUX_MUSL_RUSTFLAGS

# table dir array archive pattern header...: for a library, the symbols its archive defines (functions and data)
# that its headers declare.
table() {
  sd_dir=$1 sd_array=$2 sd_archive=$3 sd_prefix=$4
  shift 4
  for sd_h in "$@"; do echo "#include <$sd_h>"; done >"$sd_dir/$sd_array.c"
  # shellcheck disable=SC2086 # $sd_cflags is a list of words
  wali-cc $sd_cflags -E "$sd_dir/$sd_array.c" | grep -o "\b$sd_prefix[A-Za-z0-9_]*\b" | LC_ALL=C sort -u >"$sd_dir/$sd_array.declared"
  llvm-nm --defined-only --extern-only "$sd_archive" | awk '$2 ~ /^[TDRB]$/ { print $3 }' | grep -x "$sd_prefix[A-Za-z0-9_]*" |
    LC_ALL=C sort -u | LC_ALL=C comm -12 - "$sd_dir/$sd_array.declared" >"$sd_dir/$sd_array.symbols"
  [ -s "$sd_dir/$sd_array.symbols" ] || { echo "$0: no symbols for $sd_array in $sd_archive" >&2; exit 1; }
  echo "static const struct static_symbol $sd_array[] = {"
  awk '{ printf "  {\"%s\", (void *)&%s},\n", $1, $1 }' "$sd_dir/$sd_array.symbols"
  echo "};"
}

static_dl() {
  sd_dir=$1
  shift
  sd_gl=
  sd_cflags=$cflags
  case " $* " in *" egl "*) sd_gl=1 ;; esac
  case " $* " in *" fontconfig "*) sd_cflags="$sd_cflags -I$root/usr/include/freetype2" ;; esac
  # libdbus declares some functions deprecated, and the table takes their addresses.
  sd_werror=
  case " $* " in *" dbus "*)
    sd_cflags="$sd_cflags -I$root/usr/include/dbus-1.0 -I$root/usr/lib/dbus-1.0/include"
    sd_werror=-Wno-deprecated-declarations ;;
  esac
  {
    echo '/* Written by tools/toolchain/rust/static-dl.sh: the libraries linked in, for static-dl.c. */'
    # With EGL: eglGetProcAddress gives OpenGL ES with Rust's widths (static-dl.c).
    [ -z "$sd_gl" ] || for sd_h in EGL/egl.h EGL/eglext.h GLES3/gl3.h; do echo "#include <$sd_h>"; done
    echo '#include "static-dl.c"'
    for sd_h in wayland-client.h wayland-egl.h xkbcommon/xkbcommon.h xkbcommon/xkbcommon-compose.h \
      sys/mman.h sys/random.h unistd.h stdio.h sys/resource.h sched.h sys/stat.h; do
      echo "#include <$sd_h>"
    done
    for sd_l in "$@"; do
      case $sd_l in
        egl) table "$sd_dir" egl "$root/usr/lib/libEGL.a" egl EGL/egl.h EGL/eglext.h |
          sed 's/^  {"eglGetProcAddress", (void \*)&eglGetProcAddress},$/  {"eglGetProcAddress", (void *)\&static_dl_eglGetProcAddress},/' ;;
        wayland_client) table "$sd_dir" wayland_client "$root/usr/lib/libwayland-client.a" wl_ wayland-client.h ;;
        wayland_egl) table "$sd_dir" wayland_egl "$root/usr/lib/libwayland-egl.a" wl_egl_ wayland-egl.h ;;
        xkbcommon) table "$sd_dir" xkbcommon "$root/usr/lib/libxkbcommon.a" xkb_ xkbcommon/xkbcommon.h xkbcommon/xkbcommon-compose.h ;;
        fontconfig)
          # yeslogic-fontconfig-sys also loads FcFreeTypeQuery and FcPatternGetFTFace from fcfreetype.h.
          echo '#include <fontconfig/fontconfig.h>'
          echo '#include <fontconfig/fcfreetype.h>'
          table "$sd_dir" fontconfig "$root/usr/lib/libfontconfig.a" Fc fontconfig/fontconfig.h fontconfig/fcfreetype.h ;;
        dbus)
          # rfd 0.17 loads libdbus-1 with dlopen; build-dbus.sh makes the archive.
          echo '#include <dbus/dbus.h>'
          table "$sd_dir" dbus "$root/usr/lib/libdbus-1.a" dbus_ dbus/dbus.h ;;
        *) echo "$0: static_dl: no table for $sd_l" >&2; exit 1 ;;
      esac
    done
    table "$sd_dir" libc_default "$WASM_MUSL_SYSROOT/lib/libc.a" '\(memfd_create\|getrandom\|syncfs\|renameat2\|mlock2\|statx\|prlimit64\|setns\)' \
      sys/mman.h sys/random.h unistd.h stdio.h sys/resource.h sched.h sys/stat.h
    for sd_l in "$@"; do
      case $sd_l in
        egl) echo 'static const char *const egl_names[] = {"libEGL.so.1", "libEGL.so", NULL};' ;;
        wayland_client) echo 'static const char *const wayland_client_names[] = {"libwayland-client.so.0", "libwayland-client.so", NULL};' ;;
        wayland_egl) echo 'static const char *const wayland_egl_names[] = {"libwayland-egl.so.1", "libwayland-egl.so", NULL};' ;;
        xkbcommon) echo 'static const char *const xkbcommon_names[] = {"libxkbcommon.so.0", "libxkbcommon.so", NULL};' ;;
        fontconfig) echo 'static const char *const fontconfig_names[] = {"libfontconfig.so.1", "libfontconfig.so", NULL};' ;;
        dbus) echo 'static const char *const dbus_names[] = {"libdbus-1.so.3", "libdbus-1.so", NULL};' ;;
      esac
    done
    echo '#define LIBRARY(l) {l##_names, l, sizeof l / sizeof l[0]}'
    # None (a program that loads no library): one entry that is not counted.
    printf 'const struct static_library static_dl_libraries[%s] = {' "$(($# > 0 ? $# : 1))"
    sd_sep=
    for sd_l in "$@"; do printf '%sLIBRARY(%s)' "$sd_sep" "$sd_l"; sd_sep=', '; done
    echo '};'
    echo "const size_t static_dl_count = $#;"
    echo 'const struct static_library static_dl_default = {NULL, libc_default, sizeof libc_default / sizeof libc_default[0]};'
  } >"$sd_dir/static-dl-libraries.c"
  if [ -n "$sd_gl" ]; then
    grep -q '"eglGetProcAddress", (void \*)&static_dl_eglGetProcAddress' "$sd_dir/static-dl-libraries.c" ||
      { echo "$0: eglGetProcAddress is not static-dl.c's" >&2; exit 1; }
    llvm-nm --defined-only --extern-only "$root/usr/lib/libGLESv2.a" | awk '$2 == "T" && $3 ~ /^gl/ { print $3 }' | LC_ALL=C sort -u >"$sd_dir/gles.defined"
    grep -h 'GL_APIENTRY gl' "$root/usr/include/GLES2/gl2.h" "$root/usr/include/GLES2/gl2ext.h" "$root/usr/include/GLES3/gl3.h" |
      grep 'GLintptr\|GLsizeiptr' | sed 's/.*GL_APIENTRY \(gl[A-Za-z0-9]*\).*/\1/' | LC_ALL=C sort -u |
      LC_ALL=C comm -12 - "$sd_dir/gles.defined" >"$sd_dir/gles.wide"
    grep -o 'SHIM(gl[A-Za-z0-9]*)' "$here/static-dl.c" | sed 's/SHIM(\(.*\))/\1/' | LC_ALL=C sort -u >"$sd_dir/gles.shimmed"
    cmp -s "$sd_dir/gles.wide" "$sd_dir/gles.shimmed" || {
      echo "$0: static-dl.c's shims are not libGLESv2's functions with a GLintptr or GLsizeiptr argument:" >&2
      diff "$sd_dir/gles.wide" "$sd_dir/gles.shimmed" >&2
      exit 1
    }
  fi
  # shellcheck disable=SC2086
  wali-cc $sd_cflags -Wall -Wextra -Werror $sd_werror -I"$here" -c "$sd_dir/static-dl-libraries.c" -o "$sd_dir/static-dl.o" >>"$notes" 2>&1 ||
    { tail -20 "$notes" >&2; exit 1; }
  wc -l "$sd_dir"/*.symbols >>"$notes"
}

static_dl_link() {
  sd_dir=$1
  shift
  # libloading links -ldl; wali-musl's dlopen is in its libc, as musl's, which has an empty libdl.a for that.
  llvm-ar rc "$sd_dir/libdl.a"
  sd_link=
  for sd_a in --wrap=dlopen --wrap=dlsym --wrap=dlclose --wrap=dlerror "$sd_dir/static-dl.o" "-L$sd_dir" "-L$root/usr/lib" "$@"; do
    sd_link="$sd_link -C link-arg=$sd_a"
  done
  export CARGO_TARGET_WASM32_WALI_LINUX_MUSL_RUSTFLAGS="$sd_rustflags$sd_link"
}
