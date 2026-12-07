#!/bin/sh
# Select native Linux code in the ArtCraft workspace and its explicitly selected
# vendored dependencies. Architecture checks in files using Wasm intrinsics or
# SIMD are left to the crate recipe. Build-script environment checks are also
# handled by the recipe, since some deliberately select smaller Wasm assets.
set -eu

clear_checksum() {
  perl -MJSON::PP -i -pe '
    my $checksum = decode_json($_);
    $checksum->{files} = {};
    $_ = JSON::PP->new->canonical->encode($checksum);
  ' "$1/.cargo-checksum.json"
}

if [ "$1" = --clear-checksum ]; then
  clear_checksum "$2"
  exit 0
fi

dir=$1
name=$2
shift 2
exclude=
for file in "$@"; do
  [ -f "$dir/$file" ] || { echo "no browser cfg exclusion at $dir/$file" >&2; exit 1; }
  # Paths in the recipe are relative to this workspace, as are find's matches.
  exclude="$exclude$file
"
done
export CRAFT_CFG_ROOT="$dir/" CRAFT_CFG_EXCLUDE="$exclude"
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
case "$name" in
  winit)
    winit_rev=
    for lock in "$PWD/Cargo.lock" "$dir/../../Cargo.lock"; do
      if [ -f "$lock" ]; then
        winit_rev=$(awk '
          /^\[\[package\]\]$/ { pkg = "" }
          /^name = / { pkg = $3; gsub(/"/, "", pkg) }
          pkg == "winit" && /^source = "git\+.*#/ { sub(/^.*#/, ""); gsub(/"/, ""); print; exit }
        ' "$lock")
        [ -n "$winit_rev" ] && break
      fi
    done
    case "$winit_rev" in
      0dfcec0eb62fda5904137a63a6dd0c3d83295f45)
        winit_patch="winit-0.30-no-kwin-blur-0dfcec0e.patch" ;;
      a517b384*|"")
        winit_patch="winit-0.30-no-kwin-blur.patch" ;;
      *)
        echo "unsupported winit commit in Cargo.lock: $winit_rev" >&2; exit 1 ;;
    esac
    printf 'winit (%s): applying %s\n' "${winit_rev:-registry}" "$winit_patch"
    patch --batch --forward --fuzz=0 --no-backup-if-mismatch -d "$dir" -p1 <"$here/patches/$winit_patch"
    if [ -f "$dir/src/platform_impl/linux/wayland/seat/dnd.rs" ]; then
      printf 'winit (%s): applying winit-0.30-wayland-dnd.patch\n' "${winit_rev:-registry}"
      patch --batch --forward --fuzz=0 --no-backup-if-mismatch -d "$dir" -p1 <"$here/patches/winit-0.30-wayland-dnd.patch"
    fi
    # Only X11 reads rustix::system. ArtCraft's WALI recipe must leave the x11 feature off.
    sed -i '/^\[target\..*\.dependencies\.rustix\]$/,/^$/{/^    "system",$/d}' "$dir/Cargo.toml"
    if sed -n '/dependencies\.rustix\]$/,/^$/p' "$dir/Cargo.toml" | grep -q '"system"'; then
      echo "$name still asks for rustix's system feature" >&2; exit 1
    fi ;;
  egui-winit)
    sed -i '/^clipboard = \[/,/^\]/{/^    "arboard",$/d}' "$dir/Cargo.toml"
    clipboard=$(sed -n '/^clipboard = \[/,/^\]/p' "$dir/Cargo.toml")
    printf '%s\n' "$clipboard" | grep -q '"smithay-clipboard"'
    if printf '%s\n' "$clipboard" | grep -q '"arboard"'; then
      echo "$name still enables arboard through clipboard" >&2; exit 1
    fi ;;
esac

# Do not walk Cargo's generated directory, tests or examples. Cargo.toml.orig
# also stays in its original form for auditing the vendored crate.
find "$dir" \( -name .cargo -o -name .git -o -name target -o -name tests -o -name examples -o -name benches \) -prune -o \
  -type f \( -name '*.rs' -o -name Cargo.toml \) -print0 |
  xargs -0r perl -0pi -e '
    our %excluded;
    BEGIN { %excluded = map { $_ => 1 } split /\n/, $ENV{CRAFT_CFG_EXCLUDE}; }
    my $relative = substr($ARGV, length $ENV{CRAFT_CFG_ROOT});
    next if $excluded{$relative};
    # Files containing Wasm instructions may test the architecture itself.
    # Leave those to a targeted patch, even when the check spans several lines.
    if (/\b(?:arch::wasm32|simd128)\b/) {
      warn "leaving architecture checks in $ARGV\n" if /target_(?:arch\s*=\s*"wasm32"|family\s*=\s*"wasm")/;
    } else {
      s/\b(target_arch\s*=\s*"wasm32"|target_family\s*=\s*"wasm")/all($1, not(target_os = "linux"))/g;
    }
  '
if [ -f "$dir/.cargo-checksum.json" ]; then clear_checksum "$dir"; fi
