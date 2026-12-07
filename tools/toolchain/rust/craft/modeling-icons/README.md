# 3D Modeling Interface Icons (`modeling-icons`)

SPDX-License-Identifier: Apache-2.0

Original clean-room SVG interface icon set created for h5box's 3D Modeling application (`/usr/bin/modeling`).
All 504 icons in this directory (497 replacing `LicenseRef-SolidCraft-Brand` entries in upstream `ATTRIBUTION.md`
plus 7 icons present in upstream `crates/look/icons/design/svg/` without an `ATTRIBUTION.md` row) were authored
independently from command names, tooltips, UI context, and the palette color-role specification below, without
referencing or tracing upstream artwork. Third-party trademark icons (`discord.svg`, `kofi.svg`) are removed.

## Style Specification

### 1. Grid, Safe Area & SVG Subset
- **Canvas**: `viewBox="0 0 64 64"`, no `width`/`height` attributes, no editor metadata, no `transform`/`style`/`class`.
- **Safe Box**: `[6, 58] × [6, 58]` strictly inclusive of `stroke-width / 2` (checked by `node --test tests/unit/modeling-icons.test.ts`), optical center `(32, 32)`. Corners `(0,0)`, `(63,0)`, `(0,63)`, `(63,63)` remain transparent.
- **Allowed Elements**: `<svg>`, `<title>`, `<defs>`, `<mask>`, `<clipPath>`, `<g>`, `<path>`, `<circle>` only.
- **Path Grammar**: Absolute commands only (`M L C Q A Z`), space-separated coordinates (no commas, no `H/V/S/T`, no lowercase commands).
- **Explicit Paints**: Every stroked element sets `fill="none"` (if unfilled), `stroke-width`, `stroke-linecap="round"`, and `stroke-linejoin="round"`.

### 2. Perspective & 3D Isometric Construction
- **Projection**: Clean isometric / 30°-dimetric CAD view (`+X` right-down `(0.866, 0.5)`, `+Y` left-down `(-0.866, 0.5)`, `+Z` vertical `(0, -1)`).
- **Lighting (top-left key light)**:
  - Top face: lightest (`passive-1` `#e2e8ef` or `active-1` `#b9ddf8`)
  - Left-front face: mid-tone (`passive-2` `#b8c3cf` or `active-2` `#328bd3`)
  - Right-front face: shaded (`passive-3` `#8e9faf` or `active-3` `#236ead`)
- **Layer Order**: Base passive faces → active/result faces → internal creases (`#34465b`, width `2.2`) → outer silhouette (`#34465b`, width `2.6`) → knockout halos (`#ffffff`) → foreground operation arrows / highlights (`#236ead`).

### 3. Stroke Weights (on 64×64 grid)
- `model/` 3D solids: outer outline `2.6`, internal edges `2.2` (`#34465b`).
- `model/` 2D sketch / constraint / construction: primary active stroke `4.0` (`#236ead`), secondary line `3.2` (`currentColor`), dashed guide `3.0` (`#6f879c`, `stroke-dasharray="5 5"`), vertices/points `r="4.2"`.
- `model/` action & dimension arrows: shaft `3.8` (`#236ead`), crisp arrowhead `~9×9`, optional `#ffffff` knockout underlay (`width="7.0"`) when crossing dark outlines.
- `flat/` monochrome UI controls: `currentColor` only (plus `#ffffff` knockout cutouts); primary stroke `4.4`, detail stroke `3.4`.
- `small/` (used at ≤ 24 px): simplified silhouette, heavier strokes (`3.2` 3D / `4.8` flat), enlarged primary cue, minimum feature size ≥ 8 units.
- `workspace/` (4 workspace tabs): bold iconic emblem in `[8, 56]` with `2.8` outlines and clear active/passive contrast.

### 4. Color Roles (`crates/color/inputs/palette.toml`)
- `ink` (`#34465b`): outlines & details over filled faces ONLY (maps to dark `#1f2021` in dark theme — never draw bare lines on transparent background with `#34465b`).
- `line` (`currentColor`): bare line art directly on UI background (maps to `#34465b` light / `#dbe4ee` dark). Required for all `flat/` icons.
- `passive-1/2/3` (`#e2e8ef`, `#b8c3cf`, `#8e9faf`): existing / reference / unchanged geometry faces.
- `active-1/2/3` (`#b9ddf8`, `#328bd3`, `#236ead`): created / modified / highlighted geometry and operation cues; automatically recolored per workspace accent (Solid blue, Surface orange, Form purple, Mesh yellow, Sketch green, Constraint red, Construction amber) and color-vision variants (`red-green`, `blue-yellow`).
- `guide` (`#6f879c`): construction / guide dashes and dots.
- `gap` (`#ffffff`): transparent knockout (`DestinationOut`), never opaque white; punches holes, badges, and line breaks.
- `component-orange-1/2/3` (`#f1d2af`, `#c06f00`, `#a45000`) & `component-yellow-1/2/3` (`#e5d99b`, `#a28200`, `#826700`): multi-body inspection & interference icons.

### 5. Legibility at 16 / 24 / 32 px
- Minimum gap between parallel strokes: `≥ 6` units (1.5 px at 16 px).
- Minimum hole/dot diameter: `≥ 6` units.
- Maximum 2–3 visual elements per icon so silhouettes stay distinct at 16 px toolbar scale without muddying.
