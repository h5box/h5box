// Where a popup goes (xdg_positioner, in xdg-shell.xml of wayland-protocols 1.45): the rules a client sets on a
// positioner, and the rectangle they give the popup's window geometry, relative to its parent's, kept within an area
// (the display's: the output, less the shell's panel). Written from the protocol's text:
//
// - The anchor rectangle's anchor point is the corner the anchor names, the middle of the edge it names, or (none) the
//   middle of the rectangle; the popup goes from there the way its gravity says (centred on an axis without one), then
//   by the offset.
// - Constrained is not wholly within the area, on an axis. On each axis, by the constraint adjustments it allows:
//   first flip (anchor and gravity inverted on that axis, kept only if that is not constrained), then slide (towards
//   the gravity until the opposite edge is in or the gravity's edge would leave, then back the other way likewise; an
//   axis without gravity slides as one towards the end), then resize (cut to the area, if any of it is in the area).

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A positioner's rules, as its requests set them (the display keeps a copy of them with each popup it places). */
export interface Rules {
  /** set_size (0: not set). */
  width: number;
  height: number;
  /** set_anchor_rect, relative to the parent's window geometry (null: not set). */
  anchorRect: Rect | null;
  /** The anchor and gravity enums: 0 none, 1 top, 2 bottom, 3 left, 4 right, 5 top left, 6 bottom left, 7 top right, 8 bottom right. */
  anchor: number;
  gravity: number;
  /** constraint_adjustment's bits (ADJUST). */
  adjust: number;
  offsetX: number;
  offsetY: number;
  /** set_reactive (version 3): placed again when what it was placed by changes (the parent moves, the output). */
  reactive: boolean;
}

export const newRules = (): Rules => ({ width: 0, height: 0, anchorRect: null, anchor: 0, gravity: 0, adjust: 0, offsetX: 0, offsetY: 0, reactive: false });

/** constraint_adjustment's bits. */
export const ADJUST = { slideX: 1, slideY: 2, flipX: 4, flipY: 8, resizeX: 16, resizeY: 32 } as const;
/** The largest value of each of the anchor and gravity enums, and the bits constraint_adjustment has. */
export const MAX_ANCHOR = 8;
export const ADJUST_BITS = 63;

/** The anchor and gravity enums' directions on x and y: -1 (left, top), 0 (none), 1 (right, bottom). */
const DIRECTIONS: readonly [number, number][] = [[0, 0], [0, -1], [0, 1], [-1, 0], [1, 0], [-1, -1], [-1, 1], [1, -1], [1, 1]];

/** Complete: a size and an anchor rectangle set (xdg_positioner; a zero-sized anchor rectangle is one, set_anchor_rect takes it). */
export const complete = (r: Rules): boolean => r.width > 0 && r.height > 0 && r.anchorRect !== null;

/** The popup's window geometry for `r` (complete), relative to the parent's window geometry, within `area` (the same space). */
export function place(r: Rules, area: Rect): Rect {
  const a = r.anchorRect!;
  const [ax, ay] = DIRECTIONS[r.anchor];
  const [gx, gy] = DIRECTIONS[r.gravity];
  const [x, width] = axis(a.x, a.width, ax, gx, r.width, r.offsetX, area.x, area.x + area.width, r.adjust & ADJUST.flipX, r.adjust & ADJUST.slideX, r.adjust & ADJUST.resizeX);
  const [y, height] = axis(a.y, a.height, ay, gy, r.height, r.offsetY, area.y, area.y + area.height, r.adjust & ADJUST.flipY, r.adjust & ADJUST.slideY, r.adjust & ADJUST.resizeY);
  return { x, y, width, height };
}

/**
 * One axis: where the popup starts and its length, for an anchor rectangle at `start` of `length`, anchor and gravity
 * directions `anchor` and `gravity`, the popup's `size` and `offset`, kept within `lo` to `hi` by the adjustments given.
 */
function axis(start: number, length: number, anchor: number, gravity: number, size: number, offset: number, lo: number, hi: number, flip: number, slide: number, resize: number): [number, number] {
  const at = (a: number, g: number): number => start + (a < 0 ? 0 : a > 0 ? length : Math.floor(length / 2)) + offset + (g < 0 ? -size : g > 0 ? 0 : -Math.floor(size / 2));
  const out = (p: number, n: number): boolean => p < lo || p + n > hi;
  let p = at(anchor, gravity);
  if (flip && out(p, size)) {
    const flipped = at(-anchor, -gravity);
    if (!out(flipped, size)) p = flipped;
  }
  if (slide && out(p, size)) {
    // Towards the low end: until the high edge is in, or the low edge would leave; towards the high end, the other way.
    const down = (q: number): number => (q + size > hi ? q - Math.max(0, Math.min(q + size - hi, q - lo)) : q);
    const up = (q: number): number => (q < lo ? q + Math.max(0, Math.min(lo - q, hi - (q + size))) : q);
    p = gravity < 0 ? up(down(p)) : down(up(p));
  }
  let n = size;
  if (resize && out(p, n)) {
    const from = Math.max(p, lo);
    const to = Math.min(p + n, hi);
    if (to > from) {
      p = from;
      n = to - from;
    }
  }
  return [p, n];
}
