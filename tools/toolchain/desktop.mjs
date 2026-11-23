#!/usr/bin/env node
// Puts the example programs' desktop entries (tools/toolchain/desktop/<name>.desktop, h5box's own) into an apps
// directory, with the generic icon (desktop/app.svg) as <name>.svg, for each program the directory has (<name>.wasm):
// mkrootfs takes them into an image with their programs (desktopEntries, docs/desktop.md). foot's are its own
// (build-foot.sh copies them out of its release). Files there already are replaced; the same inputs give the same bytes.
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
for (const f of fs.readdirSync(here).sort()) {
  const name = f.endsWith('.desktop') ? f.slice(0, -'.desktop'.length) : null;
  if (!name || !fs.existsSync(path.join(apps, `${name}.wasm`))) continue;
  fs.copyFileSync(path.join(here, f), path.join(apps, f));
  fs.writeFileSync(path.join(apps, `${name}.svg`), icon);
  console.log(`${name}: ${name}.desktop, ${name}.svg`);
}
