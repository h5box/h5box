#!/usr/bin/env node
// Puts h5box's own desktop files into an apps directory, for each program the directory has (<name>.wasm): the
// example programs' desktop entries (tools/toolchain/desktop/<name>.desktop) with the generic icon (desktop/app.svg)
// as <name>.svg; and for foot, h5box's own desktop entry (desktop/foot.desktop) and terminal icon
// (desktop/foot.svg, and foot.png, its picture at 48x48) in place of the release's (whose icons are CC BY-SA 4.0).
// WordCraft and GridCraft use their upstream SVGs, copied next to their Wasm by build-craft.sh.
// mkrootfs takes them into an image with their programs (desktopEntries, docs/desktop.md). Files there already are
// replaced; the same inputs give the same bytes.
//
// Usage: node tools/toolchain/desktop.mjs <apps-dir>

import fs from 'node:fs';
import path from 'node:path';

const here = path.join(path.dirname(new URL(import.meta.url).pathname), 'desktop');
const [apps] = process.argv.slice(2);
if (!apps || !fs.existsSync(apps)) {
  console.error('usage: node tools/toolchain/desktop.mjs <apps-dir>');
  process.exit(2);
}
const icon = fs.readFileSync(path.join(here, 'app.svg'));
const UPSTREAM_ICONS = new Map([
  ['wordcraft', 'WordCraft'],
  ['gridcraft', 'GridCraft'],
]);
for (const f of fs.readdirSync(here).sort()) {
  const name = f.endsWith('.desktop') ? f.slice(0, -'.desktop'.length) : null;
  if (!name || name === 'foot' || !fs.existsSync(path.join(apps, `${name}.wasm`))) continue;
  const svg = path.join(apps, `${name}.svg`);
  const upstream = UPSTREAM_ICONS.get(name);
  if (upstream) {
    if (!fs.existsSync(svg)) throw new Error(`stage ${upstream}'s built icon at ${svg}`);
  } else {
    fs.writeFileSync(svg, icon);
  }
  fs.copyFileSync(path.join(here, f), path.join(apps, f));
  console.log(`${name}: ${name}.desktop, ${name}.svg`);
}
if (fs.existsSync(path.join(apps, 'foot.wasm'))) {
  for (const f of ['foot.desktop', 'foot.svg', 'foot.png']) fs.copyFileSync(path.join(here, f), path.join(apps, f));
  console.log('foot: foot.desktop, foot.svg, foot.png');
}
