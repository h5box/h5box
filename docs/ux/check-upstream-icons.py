#!/usr/bin/env python3
"""Check whether any upstream assets/app-icon/ file bytes are embedded in a binary.

Usage (native Linux binary or Wasm module):
  python3 docs/ux/check-upstream-icons.py <binary> <upstream-app-icon-dir> [--expect <h5box-256.png>]

Examples:
  python3 docs/ux/check-upstream-icons.py /path/to/wordcraft /path/to/upstream-wordcraft/assets/app-icon \\
    --expect tools/toolchain/desktop/wordcraft-256.png
  python3 docs/ux/check-upstream-icons.py demo/apps/gridcraft.wasm /path/to/upstream-gridcraft/assets/app-icon \\
    --expect tools/toolchain/desktop/gridcraft-256.png

Exit status:
  0  no upstream icon file (or PNG IDAT payload) was found in <binary> (and --expect, if given, was found)
  1  at least one upstream icon match was found, or --expect was missing
"""

from __future__ import annotations

import argparse
import os
import struct
import sys
from pathlib import Path

PNG_SIG = b"\x89PNG\r\n\x1a\n"
SKIP_NAMES = {"README.md", "LICENSE.txt", "nightly-provenance.json"}


def extract_png_idat(data: bytes) -> list[bytes]:
    if not data.startswith(PNG_SIG):
        return []
    chunks: list[bytes] = []
    pos = len(PNG_SIG)
    while pos + 8 <= len(data):
        length, ctype = struct.unpack(">I4s", data[pos : pos + 8])
        payload_start = pos + 8
        payload_end = payload_start + length
        if payload_end + 4 > len(data):
            break
        if ctype == b"IDAT" and length >= 32:
            chunks.append(data[payload_start:payload_end])
        pos = payload_end + 4
    return chunks


def main() -> int:
    parser = argparse.ArgumentParser(description="Verify no upstream app-icon bytes remain in a built binary.")
    parser.add_argument("binary", type=Path, help="Path to the native executable or .wasm module")
    parser.add_argument("upstream_dir", type=Path, help="Path to upstream assets/app-icon/ directory")
    parser.add_argument("--expect", type=Path, default=None, help="Optional h5box PNG expected to be embedded")
    args = parser.parse_args()

    blob = args.binary.read_bytes()
    print(f"Scanning {args.binary} ({len(blob):,} bytes) against {args.upstream_dir}")

    checked = 0
    hits: list[str] = []
    for root, _, files in os.walk(args.upstream_dir):
        for name in sorted(files):
            if name in SKIP_NAMES:
                continue
            path = Path(root) / name
            rel = path.relative_to(args.upstream_dir)
            raw = path.read_bytes()
            if not raw:
                continue
            checked += 1
            idx = blob.find(raw)
            if idx != -1:
                hits.append(f"EXACT match: {rel} ({len(raw)} bytes) at offset 0x{idx:x}")
                continue
            for chunk_i, idat in enumerate(extract_png_idat(raw)):
                cidx = blob.find(idat)
                if cidx != -1:
                    hits.append(f"PNG IDAT[{chunk_i}] match: {rel} ({len(idat)} bytes) at offset 0x{cidx:x}")
                    break

    print(f"Checked {checked} upstream icon asset files.")
    if hits:
        print("UPSTREAM ICON BYTES FOUND:")
        for h in hits:
            print(f"  - {h}")
    else:
        print("OK: 0 upstream icon assets found in binary.")

    expect_ok = True
    if args.expect is not None:
        exp_raw = args.expect.read_bytes()
        eidx = blob.find(exp_raw)
        if eidx != -1:
            print(f"OK: expected h5box icon {args.expect} ({len(exp_raw)} bytes) found at offset 0x{eidx:x}.")
        else:
            print(f"FAIL: expected h5box icon {args.expect} ({len(exp_raw)} bytes) NOT found in binary.")
            expect_ok = False

    return 0 if (not hits and expect_ok) else 1


if __name__ == "__main__":
    sys.exit(main())
