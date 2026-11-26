#!/usr/bin/env bash
# Fetch the published, stripped WordCraft Web modules used in the size comparison.
# Usage: fetch-web.sh <output-dir>
set -euo pipefail
[[ $# -eq 1 ]] || { printf 'usage: %s <output-dir>\n' "$0" >&2; exit 2; }
mkdir -p "$1"
cd "$1"

printf 'tag\tcommit\tpublished_at_utc\tobserved_at_utc\tzip_url\tzip_sha256\twasm_member\twasm_sha256\n' > sources.tsv
while read -r tag commit published zip_sha wasm_hash wasm_sha; do
  version=${tag#v}
  name=wordcraft-web-$version
  file=$name.zip
  member=$name/wordcraft-web-${wasm_hash}_bg.wasm
  url=https://github.com/storytold/wordcraft/releases/download/$tag/$file
  mkdir -p "$tag"
  curl -fLsS --retry 3 --dump-header "$tag/response.headers.tmp" "$url" -o "$tag/$file.tmp"
  printf '%s  %s\n' "$zip_sha" "$tag/$file.tmp" | sha256sum --check --quiet
  mv "$tag/$file.tmp" "$tag/$file"
  # Keep cache and provenance headers, leaving the short lived redirect URL out of the record.
  grep -Ei '^(HTTP/|date:|last-modified:|etag:|content-type:|content-length:)' \
    "$tag/response.headers.tmp" > "$tag/response.headers"
  rm "$tag/response.headers.tmp"
  unzip -p "$tag/$file" "$member" > "$tag/wordcraft-web.wasm.tmp"
  printf '%s  %s\n' "$wasm_sha" "$tag/wordcraft-web.wasm.tmp" | sha256sum --check --quiet
  mv "$tag/wordcraft-web.wasm.tmp" "$tag/wordcraft-web.wasm"
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$tag" "$commit" "$published" "$(date -u +%FT%TZ)" \
    "$url" "$zip_sha" "$member" "$wasm_sha" >> sources.tsv
done <<'RELEASES'
v0.1.0 05d0b41b7e52dcd3cdade9c38e3d475bd7644b04 2026-10-07T22:35:41Z 47de55f6d79fcc611dc30a4863973cf13ccdadacaa4c0530b8aa1741b702d4f7 efe2465bdf20fd55 3496452d3487185a4acc7136996f9a3ef35f2f37995bb1d8149cce6cc78fc891
v0.18.1 079f478bd85df7bcc567e3bafa7d7219096f9c3c 2026-11-12T00:04:47Z 3daa7c2d1f209a7eeb2527fcefa3fe31e875848fb1970d68f54edae55fe0bc9f bc9cdbc0b42827ee e0bf7525b3553f38c4864794f6ec92bf4a4ebc7872b55ad7ac417eb22ba53bce
v0.19.1 5d658dc033f3139926839bffd6ae0eef558c210c 2026-11-25T19:29:33Z 4124c4979e85619f00c12129b87164c841befeffafd752ab07cfe6ddc02a051a cbf2749e5f9ce197 e87356c76d98cc17c34fb108668bc7aa88a59bbe83cdfd7225bd85bcdf997122
RELEASES
