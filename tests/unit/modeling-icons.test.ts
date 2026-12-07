// Clean-room 3D Modeling interface icons (tools/toolchain/rust/craft/modeling-icons/):
// verifies exact count (504), valid SVG subset (viewBox 64, no text/image/external links/metadata),
// palette.toml color roles, strict [6, 58] bounding box (inclusive of stroke-width/2), opacity whitelist (flat/style_translucent.svg only),
// and 1-to-1 correspondence with the Apache-2.0 ATTRIBUTION.md rows in modeling-brand.patch.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const ROOT = new URL('../../', import.meta.url).pathname;
const ICONS_DIR = path.join(ROOT, 'tools/toolchain/rust/craft/modeling-icons');
const BRAND_PATCH = path.join(ROOT, 'tools/toolchain/rust/patches/modeling-brand.patch');

const ALLOWED_TAGS = new Set(['svg', 'title', 'defs', 'mask', 'clipPath', 'g', 'path', 'circle']);
const FORBIDDEN_ATTRS = new Set(['width', 'height', 'transform', 'style', 'class', 'href', 'xlink:href']);
const ALLOWED_COLORS = new Set([
  'none',
  'currentcolor',
  '#34465b',
  '#e2e8ef', '#b8c3cf', '#8e9faf',
  '#b9ddf8', '#328bd3', '#236ead',
  '#6f879c',
  '#ffffff',
  '#f1d2af', '#c06f00', '#a45000',
  '#e5d99b', '#a28200', '#826700',
]);
const ALLOWED_CMDS = new Set(['M', 'L', 'C', 'Q', 'A', 'Z']);
const TOKEN_RE = /[MmZzLlHhVvCcSsQqTtAa]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g;
const TAG_RE = /<(\/?)([A-Za-z_][\w:-]*)((?:\s+[^<>]*?)?)\s*(\/?)>/g;
const ATTR_RE = /([A-Za-z_][\w:-]*)\s*=\s*"([^"]*)"/g;

function collectSvgs(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
    if (ent.isDirectory()) out.push(...collectSvgs(path.join(dir, ent.name), rel));
    else if (ent.name.endsWith('.svg')) out.push(rel);
  }
  return out.sort();
}

function cubicExtrema(p0: number, p1: number, p2: number, p3: number): [number, number] {
  const pts = [p0, p3];
  const a = -3 * p0 + 9 * p1 - 9 * p2 + 3 * p3;
  const b = 6 * p0 - 12 * p1 + 6 * p2;
  const c = 3 * p1 - 3 * p0;
  const ts: number[] = [];
  if (Math.abs(a) < 1e-12) {
    if (Math.abs(b) > 1e-12) ts.push(-c / b);
  } else {
    const disc = b * b - 4 * a * c;
    if (disc >= 0) {
      const s = Math.sqrt(disc);
      ts.push((-b + s) / (2 * a), (-b - s) / (2 * a));
    }
  }
  for (const t of ts) {
    if (t > 0 && t < 1) {
      const mt = 1 - t;
      pts.push(mt ** 3 * p0 + 3 * mt ** 2 * t * p1 + 3 * mt * t ** 2 * p2 + t ** 3 * p3);
    }
  }
  return [Math.min(...pts), Math.max(...pts)];
}

function quadExtrema(p0: number, p1: number, p2: number): [number, number] {
  const pts = [p0, p2];
  const denom = p0 - 2 * p1 + p2;
  if (Math.abs(denom) > 1e-12) {
    const t = (p0 - p1) / denom;
    if (t > 0 && t < 1) {
      const mt = 1 - t;
      pts.push(mt * mt * p0 + 2 * mt * t * p1 + t * t * p2);
    }
  }
  return [Math.min(...pts), Math.max(...pts)];
}

function arcBbox(x1: number, y1: number, rxIn: number, ryIn: number, phiDeg: number, fa: number, fs: number, x2: number, y2: number): [number, number, number, number] {
  if ((x1 === x2 && y1 === y2) || rxIn === 0 || ryIn === 0) {
    return [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)];
  }
  let rx = Math.abs(rxIn);
  let ry = Math.abs(ryIn);
  const phi = ((phiDeg % 360) * Math.PI) / 180;
  const cp = Math.cos(phi);
  const sp = Math.sin(phi);
  const dx2 = (x1 - x2) / 2;
  const dy2 = (y1 - y2) / 2;
  const x1p = cp * dx2 + sp * dy2;
  const y1p = -sp * dx2 + cp * dy2;
  const lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lam > 1) {
    const s = Math.sqrt(lam);
    rx *= s;
    ry *= s;
  }
  const num = Math.max(0, rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p);
  const den = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
  let coef = den > 1e-12 ? Math.sqrt(num / den) : 0;
  if (fa === fs) coef = -coef;
  const cxp = coef * ((rx * y1p) / ry);
  const cyp = coef * ((-ry * x1p) / rx);
  const cx = cp * cxp - sp * cyp + (x1 + x2) / 2;
  const cy = sp * cxp + cp * cyp + (y1 + y2) / 2;
  const ang = (ux: number, uy: number, vx: number, vy: number) => {
    const n = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    const c = n > 1e-12 ? Math.max(-1, Math.min(1, (ux * vx + uy * vy) / n)) : 1;
    const a = Math.acos(c);
    return ux * vy - uy * vx < 0 ? -a : a;
  };
  const ux = (x1p - cxp) / rx;
  const uy = (y1p - cyp) / ry;
  const vx = (-x1p - cxp) / rx;
  const vy = (-y1p - cyp) / ry;
  const t1 = ang(1, 0, ux, uy);
  let dt = ang(ux, uy, vx, vy);
  if (!fs && dt > 0) dt -= 2 * Math.PI;
  if (fs && dt < 0) dt += 2 * Math.PI;
  let x0 = Math.min(x1, x2);
  let x3 = Math.max(x1, x2);
  let y0 = Math.min(y1, y2);
  let y3 = Math.max(y1, y2);
  for (let k = 1; k < 72; k++) {
    const t = t1 + (dt * k) / 72;
    const ct = Math.cos(t);
    const st = Math.sin(t);
    const px = cx + rx * ct * cp - ry * st * sp;
    const py = cy + rx * ct * sp + ry * st * cp;
    if (px < x0) x0 = px;
    if (px > x3) x3 = px;
    if (py < y0) y0 = py;
    if (py > y3) y3 = py;
  }
  return [x0, y0, x3, y3];
}

function pathBbox(d: string): { bbox: [number, number, number, number] | null; badCmds: string[] } {
  const toks = d.match(TOKEN_RE) ?? [];
  const badCmds: string[] = [];
  let i = 0;
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let cmd: string | null = null;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  const push = (x: number, y: number) => {
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  };
  while (i < toks.length) {
    if (/^[A-Za-z]$/.test(toks[i])) {
      cmd = toks[i++];
      if (!ALLOWED_CMDS.has(cmd)) badCmds.push(cmd);
    } else if (cmd === null) {
      return { bbox: null, badCmds: ['missing initial command'] };
    } else if (cmd === 'M') {
      cmd = 'L';
    }
    if (cmd === 'M') {
      cx = sx = Number(toks[i++]);
      cy = sy = Number(toks[i++]);
      push(cx, cy);
    } else if (cmd === 'L') {
      const nx = Number(toks[i++]);
      const ny = Number(toks[i++]);
      push(cx, cy);
      push(nx, ny);
      cx = nx;
      cy = ny;
    } else if (cmd === 'C') {
      const c1x = Number(toks[i++]);
      const c1y = Number(toks[i++]);
      const c2x = Number(toks[i++]);
      const c2y = Number(toks[i++]);
      const nx = Number(toks[i++]);
      const ny = Number(toks[i++]);
      const [bx0, bx1] = cubicExtrema(cx, c1x, c2x, nx);
      const [by0, by1] = cubicExtrema(cy, c1y, c2y, ny);
      push(bx0, by0);
      push(bx1, by1);
      cx = nx;
      cy = ny;
    } else if (cmd === 'Q') {
      const qx = Number(toks[i++]);
      const qy = Number(toks[i++]);
      const nx = Number(toks[i++]);
      const ny = Number(toks[i++]);
      const [bx0, bx1] = quadExtrema(cx, qx, nx);
      const [by0, by1] = quadExtrema(cy, qy, ny);
      push(bx0, by0);
      push(bx1, by1);
      cx = nx;
      cy = ny;
    } else if (cmd === 'A') {
      const rx = Number(toks[i++]);
      const ry = Number(toks[i++]);
      const rot = Number(toks[i++]);
      const fa = Number(toks[i++]);
      const fs = Number(toks[i++]);
      const nx = Number(toks[i++]);
      const ny = Number(toks[i++]);
      const [ax0, ay0, ax1, ay1] = arcBbox(cx, cy, rx, ry, rot, fa, fs, nx, ny);
      push(ax0, ay0);
      push(ax1, ay1);
      cx = nx;
      cy = ny;
    } else if (cmd === 'Z') {
      cx = sx;
      cy = sy;
    } else {
      break;
    }
  }
  return { bbox: x0 <= x1 ? [x0, y0, x1, y1] : null, badCmds };
}

function parseAttributionFromBrandPatch(): { apache: string[]; brandLeft: string[] } {
  const apache: string[] = [];
  const brandLeft: string[] = [];
  let inAttr = false;
  for (const line of fs.readFileSync(BRAND_PATCH, 'utf8').split('\n')) {
    if (line.startsWith('diff --git ')) {
      inAttr = line.endsWith(' b/ATTRIBUTION.md');
      continue;
    }
    if (!inAttr || !line.startsWith('+| crates/look/icons/design/svg/')) continue;
    const cols = line.slice(1).trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((s) => s.trim());
    if (cols.length < 4) continue;
    const rel = cols[0].replace(/^crates\/look\/icons\/design\/svg\//, '');
    if (cols[3] === 'Apache-2.0') apache.push(rel);
    if (/LICENSE-BRAND|SolidCraft-Brand/i.test(cols[3])) brandLeft.push(rel);
  }
  return { apache: apache.sort(), brandLeft: brandLeft.sort() };
}

describe('3D Modeling clean-room UI icons (tools/toolchain/rust/craft/modeling-icons)', () => {
  const svgs = collectSvgs(ICONS_DIR);

  it('contains all 504 SVG masters across flat (105), model (385), small (10), and workspace (4)', () => {
    assert.equal(svgs.length, 504);
    const bySubdir = new Map<string, number>();
    for (const rel of svgs) {
      const sub = rel.split('/')[0];
      bySubdir.set(sub, (bySubdir.get(sub) ?? 0) + 1);
    }
    assert.deepEqual(Object.fromEntries([...bySubdir.entries()].sort()), {
      flat: 105,
      model: 385,
      small: 10,
      workspace: 4,
    });
  });

  it('each SVG parses cleanly with viewBox 0 0 64 64 and has no text, image, external link, metadata, or CRLF', () => {
    for (const rel of svgs) {
      const raw = fs.readFileSync(path.join(ICONS_DIR, rel), 'utf8');
      assert.equal(raw.includes('\r'), false, `${rel}: contains CRLF`);
      assert.match(raw, /^<svg\s+xmlns="http:\/\/www\.w3\.org\/2000\/svg"\s+viewBox="0 0 64 64">/, `${rel}: bad <svg> header`);
      assert.match(raw.trimEnd(), /<\/svg>$/, `${rel}: missing </svg>`);
      assert.doesNotMatch(raw, /<\s*(text|tspan|image|script|foreignObject|use|a)\b/i, `${rel}: forbidden element`);
      assert.doesNotMatch(raw, /\b(href|xlink:href|src)\s*=/i, `${rel}: external/internal href not allowed`);
      assert.doesNotMatch(raw, /(inkscape|sodipodi|xmlns:xlink|data:image|<!--)/i, `${rel}: editor metadata or comment`);
    }
  });

  it('matches ATTRIBUTION.md Apache-2.0 entries in modeling-brand.patch 1-to-1 with zero LICENSE-BRAND rows left', () => {
    const { apache, brandLeft } = parseAttributionFromBrandPatch();
    assert.deepEqual(brandLeft, [], `LICENSE-BRAND still added for: ${brandLeft.join(', ')}`);
    assert.deepEqual(apache, svgs, 'modeling-icons/ must match Apache-2.0 rows in modeling-brand.patch ATTRIBUTION.md 1-to-1');
  });

  it('validates allowed SVG subset, palette.toml colors, opacity whitelist (flat/style_translucent.svg only), and strict [6, 58] bounding box (incl. half stroke-width)', () => {
    const OPACITY_WHITELIST = new Set(['flat/style_translucent.svg']);
    const opacityFiles = new Set<string>();
    const failures: string[] = [];
    const safeMin = 6.0;
    const safeMax = 58.0;
    const eps = 0.02;

    for (const rel of svgs) {
      const raw = fs.readFileSync(path.join(ICONS_DIR, rel), 'utf8');
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      const stack: string[] = [];
      let m: RegExpExecArray | null;
      TAG_RE.lastIndex = 0;
      while ((m = TAG_RE.exec(raw)) !== null) {
        const [, closing, tag, attrStr, selfClosing] = m;
        if (closing) {
          const popped = stack.pop();
          if (popped !== tag) failures.push(`${rel}: mismatched </${tag}> (expected </${popped}>)`);
          continue;
        }
        if (!selfClosing) stack.push(tag);
        if (!ALLOWED_TAGS.has(tag)) failures.push(`${rel}: disallowed tag <${tag}>`);
        const attrs = new Map<string, string>();
        ATTR_RE.lastIndex = 0;
        let am: RegExpExecArray | null;
        while ((am = ATTR_RE.exec(attrStr)) !== null) {
          const [, k, v] = am;
          if (FORBIDDEN_ATTRS.has(k)) failures.push(`${rel}: forbidden attr ${k}`);
          if (k === 'fill' || k === 'stroke') {
            if (!ALLOWED_COLORS.has(v.toLowerCase())) failures.push(`${rel}: disallowed color ${k}="${v}"`);
          }
          if (k === 'opacity' || k === 'fill-opacity' || k === 'stroke-opacity') {
            if (Number(v) < 0.999) opacityFiles.add(rel);
          }
          attrs.set(k, v);
        }
        const stroke = attrs.get('stroke') ?? 'none';
        const sw = stroke.toLowerCase() !== 'none' ? Number(attrs.get('stroke-width') ?? '0') : 0;
        const pad = sw / 2;
        let bb: [number, number, number, number] | null = null;
        if (tag === 'path') {
          const d = attrs.get('d') ?? '';
          if (d.includes(',')) failures.push(`${rel}: path uses commas`);
          const res = pathBbox(d);
          if (res.badCmds.length) failures.push(`${rel}: disallowed path cmds ${res.badCmds.join(',')}`);
          bb = res.bbox;
        } else if (tag === 'circle') {
          const cx = Number(attrs.get('cx') ?? '0');
          const cy = Number(attrs.get('cy') ?? '0');
          const r = Number(attrs.get('r') ?? '0');
          bb = [cx - r, cy - r, cx + r, cy + r];
        }
        if (bb) {
          x0 = Math.min(x0, bb[0] - pad);
          y0 = Math.min(y0, bb[1] - pad);
          x1 = Math.max(x1, bb[2] + pad);
          y1 = Math.max(y1, bb[3] + pad);
        }
      }
      if (stack.length !== 0) failures.push(`${rel}: unclosed tags ${stack.join(',')}`);
      if (!(x0 <= x1)) {
        failures.push(`${rel}: no drawable geometry`);
      } else if (x0 < safeMin - eps || y0 < safeMin - eps || x1 > safeMax + eps || y1 > safeMax + eps) {
        failures.push(`${rel}: bbox (${x0.toFixed(2)}, ${y0.toFixed(2)}, ${x1.toFixed(2)}, ${y1.toFixed(2)}) exceeds [${safeMin}, ${safeMax}]`);
      }
    }

    assert.deepEqual(failures.slice(0, 20), [], `${failures.length} icon lint failures`);
    assert.deepEqual([...opacityFiles].sort(), [...OPACITY_WHITELIST].sort(), `semi-transparent (<1) attrs allowed only in ${[...OPACITY_WHITELIST].join(', ')}`);
  });
});
