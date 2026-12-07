#!/usr/bin/env python3
"""Generate tools/toolchain/rust/craft/modeling-third-party-licenses.txt for 3D Modeling (h5box).

Reads the built crate list (`crates.txt`), vendored crates (`.cargo/wali-vendor/`),
and upstream repository (`THIRD-PARTY-LICENSES.txt`, `solidcore/`, `vendor/egui/`),
then writes a deduplicated verbatim third-party licence file covering:
  - All external Rust crates actually linked into modeling.wasm (incl. MPL-2.0 source notice for smartstring)
  - All bundled fonts embedded in modeling.wasm (copyright notices + verbatim OFL-1.1 / Hack / MIT texts)
  - All statically linked C libraries (names and licences; verbatim texts in LICENSES/ of release program package archive h5box-apps-<version>.tar.gz)

Usage:
  python3 tools/toolchain/rust/craft/gen-modeling-licenses.py \
    --crates-txt out/modeling/crates.txt \
    --vendor-dir build_src/craft-modeling/app/.cargo/wali-vendor \
    --upstream-dir build_src/craft-modeling/app \
    --output tools/toolchain/rust/craft/modeling-third-party-licenses.txt
"""
import argparse
import os
import textwrap
from pathlib import Path

RULE = "=" * 80

SMARTSTRING_SOURCE_NOTICE = """\
Source code availability for MPL-2.0 components (MPL-2.0 Section 3.2):
- smartstring 1.0.1 (MPL-2.0+, unmodified):
  Upstream crate source: https://crates.io/crates/smartstring/1.0.1
  Upstream repository:   https://github.com/bodil/smartstring
  Distribution archive:  included verbatim in the corresponding h5box release
                         source archive (h5box-apps-<version>-source.tar, which
                         unpacks to h5box-apps-<version>-source/rust/crates/)."""

def extract_copyright_lines(path: Path) -> list[str]:
    if not path.is_file():
        raise FileNotFoundError(f"missing local font licence file: {path}")
    lines = []
    for raw in path.read_text(encoding="utf-8", errors="replace").splitlines():
        st = raw.strip()
        if "copyright" in st.lower():
            lines.append(st)
        elif st.startswith("----") or st.startswith("PREAMBLE") or st.startswith("Permission is hereby"):
            break
    if not lines:
        raise ValueError(f"no Copyright line found in {path}")
    return lines


def build_bundled_fonts_text(upstream_dir: Path) -> tuple[str, str]:
    ibm_cr = extract_copyright_lines(upstream_dir / "crates/look/fonts/ibm-plex-sans/OFL.txt")
    lib_cr = extract_copyright_lines(upstream_dir / "crates/sketch/assets/fonts/liberation-sans/OFL.txt")
    sym_cr = extract_copyright_lines(upstream_dir / "crates/sketch/assets/fonts/drawing-symbols/OFL.txt")
    hack_cr = extract_copyright_lines(upstream_dir / "vendor/egui/crates/epaint_default_fonts/fonts/Hack-Regular.txt")
    emoji_mit_path = upstream_dir / "vendor/egui/crates/epaint_default_fonts/fonts/emoji-icon-font-mit-license.txt"
    emoji_cr = extract_copyright_lines(emoji_mit_path)
    emoji_mit_text = emoji_mit_path.read_text(encoding="utf-8", errors="replace").strip()

    def fmt(cr_lines: list[str], tail: str) -> str:
        body = "\n".join(f"  {c}" for c in cr_lines)
        return f"{body}\n  {tail}"

    text = "\n".join([
        "- IBM Plex Sans Variable (IBMPlexSans-Variable.ttf) & IBM Plex Mono Regular (IBMPlexMono-Regular.ttf):",
        fmt(ibm_cr, "Licensed under the SIL Open Font License, Version 1.1."),
        "- Liberation Sans Regular (LiberationSans-Regular.ttf):",
        fmt(lib_cr, "Licensed under the SIL Open Font License, Version 1.1."),
        "- Adwaita Mono drawing-symbol subset (SolidCraftDrawingSymbols.ttf, 3 glyphs U+21A7/U+2334/U+2335):",
        fmt(sym_cr, "Licensed under the SIL Open Font License, Version 1.1."),
        "- Hack Regular (Hack-Regular.ttf, via epaint_default_fonts):",
        fmt(hack_cr[:2], "Licensed under the MIT License and Bitstream Vera License (verbatim text below)."),
        "- egui icon font (egui-icons.ttf, via epaint_default_fonts; 5-glyph subset of emoji-icon-font.ttf):",
        fmt(emoji_cr, "Licensed under the MIT License (verbatim text below)."),
    ])
    return text, emoji_mit_text

STATIC_C_LIBS_TEXT = """\
Note: this section lists names and licences of statically linked C libraries;
their verbatim licence texts are distributed under
h5box-apps-<version>/LICENSES/<component>/ in the release program package
archive (h5box-apps-<version>.tar.gz).

- wali-musl (WALI port of musl libc) & wali_rt.c:
  MIT License (h5box patches under Apache-2.0 OR MIT / MIT).
- compiler-rt builtins (wasm32):
  Apache-2.0 WITH LLVM-exception.
- libunwind.a (Rust musl target unwind runtime):
  (Apache-2.0 OR MIT) AND Apache-2.0 WITH LLVM-exception.
- Wayland 1.24.0 (libwayland-client, libwayland-egl; patched with wayland-no-ffi.patch):
  MIT License (https://wayland.freedesktop.org/).
- libxkbcommon 1.13.2:
  MIT / X11-style License (https://xkbcommon.org/).
- libdbus 1.14.10 (static client library, linked with dbus-no-spawn.c):
  Dual-licensed under Academic Free License 2.1 (AFL-2.1) OR GPL-2.0-or-later;
  distributed and used in this build under the Academic Free License 2.1 (AFL-2.1)
  (https://dbus.freedesktop.org/releases/dbus/dbus-1.14.10.tar.xz).
- h5box graphics & dynamic-linking bridges (libEGL, libGLESv2, libwebgpu, static-dl.c, h5box-wgpu):
  Apache-2.0 OR MIT (WebGPU C header / webgpu.yml definitions: BSD-3-Clause)."""


def collect_lic_files(directory: Path):
    res = []
    if not directory or not directory.is_dir():
        return res
    for fn in sorted(os.listdir(directory)):
        up = fn.upper()
        if any(up.startswith(p) for p in ("LICENSE", "LICENCE", "COPYING", "UNLICENSE", "COPYRIGHT")) and not up.endswith(
            (".RS", ".TOML", ".SH", ".PY")
        ):
            fp = directory / fn
            if fp.is_file() and fp.stat().st_size < 200_000:
                txt = fp.read_text(encoding="utf-8", errors="replace").strip()
                if len(txt) > 30:
                    res.append((fn, txt))
    return res


def find_crate_dir(name: str, ver: str, vendor_dir: Path, upstream_dir: Path):
    p = vendor_dir / f"{name}-{ver}"
    if p.is_dir():
        return p
    for cand in (
        upstream_dir / "solidcore" / "crates" / name,
        upstream_dir / "vendor" / name,
        upstream_dir / "vendor" / "egui" / "crates" / name,
    ):
        if cand.is_dir():
            return cand
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--crates-txt", required=True, type=Path)
    ap.add_argument("--vendor-dir", required=True, type=Path)
    ap.add_argument("--upstream-dir", required=True, type=Path)
    ap.add_argument("--upstream-licenses", type=Path, default=None, help="Upstream THIRD-PARTY-LICENSES.txt (for OFL text & fallback)")
    ap.add_argument("--output", required=True, type=Path)
    args = ap.parse_args()

    up_lic = args.upstream_licenses or (args.upstream_dir / "THIRD-PARTY-LICENSES.txt")
    up_text = up_lic.read_text(encoding="utf-8", errors="replace")
    up_parts = up_text.split(RULE)
    up_by_crate = {}
    for i in range(1, len(up_parts) - 1, 2):
        names_blk = up_parts[i].strip()
        body = up_parts[i + 1].strip()
        if not body or names_blk.startswith(("Crates whose package", "Bundled fonts", "SIL OPEN FONT")):
            continue
        for tok in names_blk.replace("\n", " ").split(","):
            tok = " ".join(tok.strip().split())
            if tok:
                up_by_crate.setdefault(tok, []).append(body)

    ofl_src = args.upstream_dir / "crates/look/fonts/ibm-plex-sans/OFL.txt"
    if not ofl_src.is_file():
        raise SystemExit(f"SIL OFL 1.1 source file not found: {ofl_src}")
    ofl_lines = [l.rstrip() for l in ofl_src.read_text(encoding="utf-8", errors="replace").replace("\r\n", "\n").splitlines()]
    ofl_idx = next(i for i, l in enumerate(ofl_lines) if l.startswith("SIL OPEN FONT LICENSE Version 1.1"))
    ofl_text = "\n".join(ofl_lines[ofl_idx:]).strip()
    bundled_fonts_text, emoji_mit_text = build_bundled_fonts_text(args.upstream_dir)

    egui_lics = collect_lic_files(args.upstream_dir / "vendor" / "egui")
    hack_txt_path = args.upstream_dir / "vendor" / "egui" / "crates" / "epaint_default_fonts" / "fonts" / "Hack-Regular.txt"
    hack_lic_text = hack_txt_path.read_text(encoding="utf-8", errors="replace").strip() if hack_txt_path.is_file() else ""

    crates = []
    for line in args.crates_txt.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        left, lic = line.rsplit("  ", 1)
        left_clean = left.replace(" (proc-macro)", "")
        name, ver = left_clean.split(" v", 1)
        crates.append((name, ver, lic.strip()))

    external_crates = []
    text_to_crates = {}
    no_file_crates = []

    for name, ver, spdx in crates:
        if name.startswith(("solidcraft-", "craft-", "h5box-")) or name == "solidcraft":
            continue
        external_crates.append((name, ver, spdx))
        d = find_crate_dir(name, ver, args.vendor_dir, args.upstream_dir)
        texts = [txt for _, txt in collect_lic_files(d)] if d else []
        if not texts and name in ("ecolor", "eframe", "egui", "egui-wgpu", "egui-winit", "emath", "epaint", "epaint_default_fonts"):
            texts = [txt for _, txt in egui_lics]
        if not texts and name.startswith(("solidcore", "cad-values")):
            for cand in (
                args.upstream_dir / "solidcore" / "LICENSE",
                args.upstream_dir / "solidcore" / "LICENSE-APACHE",
                args.upstream_dir / "LICENSE-APACHE",
            ):
                if cand.is_file():
                    texts.append(cand.read_text(encoding="utf-8", errors="replace").strip())
                    break
        if not texts and name == "rhai_codegen":
            texts = [txt for _, txt in collect_lic_files(args.vendor_dir / "rhai-1.27.0")]
        if not texts:
            texts.extend(up_by_crate.get(f"{name} {ver}", []))
        if not texts:
            no_file_crates.append((name, ver, spdx))
        for txt in texts:
            norm = "\n".join(l.rstrip() for l in txt.replace("\r\n", "\n").splitlines()).strip()
            lst = text_to_crates.setdefault(norm, [])
            if f"{name} {ver}" not in lst:
                lst.append(f"{name} {ver}")

    out = [
        "Third-party software in 3D Modeling (h5box)",
        "",
        f"3D Modeling (based on SolidCraft v0.57.0, MIT OR Apache-2.0) links {len(external_crates)} third-party Rust crates",
        "whose verbatim licences appear below, plus the bundled fonts (with verbatim licences) and the",
        "static C libraries listed at the end of this file (names and licences only; verbatim licence",
        "texts for those C libraries are shipped under h5box-apps-<version>/LICENSES/<component>/",
        "in the release program package archive h5box-apps-<version>.tar.gz).",
        "All 504 interface icon masters in this build are original Apache-2.0 artwork created for h5box;",
        "no SolidCraft brand artwork is included.",
        "",
        SMARTSTRING_SOURCE_NOTICE,
        "",
    ]
    for name, ver, spdx in sorted(external_crates):
        out.append(f"{name} {ver}  ({spdx})")
    out.append("")

    for body, clist in sorted(text_to_crates.items(), key=lambda kv: sorted(kv[1])[0]):
        out.append(RULE)
        out.append(textwrap.fill(", ".join(sorted(set(clist))), width=100))
        out.append(RULE)
        out.append("")
        out.append(body)
        out.append("")

    if no_file_crates:
        out.extend([
            RULE,
            "Crates whose package carries no separate licence file (licence declared in Cargo.toml;",
            "verbatim MIT and Apache-2.0 texts appear above):",
            RULE,
            "",
        ])
        for name, ver, spdx in sorted(no_file_crates):
            out.append(f"{name} {ver}: {spdx}")
        out.append("")

    out.extend([
        RULE,
        "Bundled fonts in this build",
        RULE,
        "",
        bundled_fonts_text,
        "",
        RULE,
        "SIL OPEN FONT LICENSE Version 1.1",
        RULE,
        "",
        ofl_text,
        "",
    ])
    if hack_lic_text:
        out.extend([
            RULE,
            "Hack Font License (MIT + Bitstream Vera)",
            RULE,
            "",
            hack_lic_text,
            "",
        ])

    if emoji_mit_text:
        out.extend([
            RULE,
            "egui-icons / emoji-icon-font License (MIT)",
            RULE,
            "",
            emoji_mit_text,
            "",
        ])

    out.extend([
        RULE,
        "Statically linked C libraries (names and licences; verbatim texts in LICENSES/ of h5box-apps-<version>.tar.gz)",
        RULE,
        "",
        STATIC_C_LIBS_TEXT,
        "",
    ])

    final_text = "\n".join(out)
    args.output.write_text(final_text, encoding="utf-8", newline="\n")
    raw_b = final_text.encode("utf-8")
    print(f"Wrote {args.output}: crates={len(external_crates)}, raw={len(raw_b):,} B")


if __name__ == "__main__":
    main()
