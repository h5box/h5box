#!/usr/bin/env node
// Alter a disposable copy of the pinned, WALI-patched WordCraft sources for a size measurement.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const [root, variant] = process.argv.slice(2);
assert.ok(root && ['no-egui-emoji', 'no-language-packs'].includes(variant),
  'usage: feature-inputs.mjs COPIED_APP_DIR no-egui-emoji|no-language-packs');
assert.ok(!fs.existsSync(path.join(root, '.git')), 'use an exported copy of the build input');
assert.ok(fs.existsSync(path.join(root, '.cargo/wali-vendor.toml')), 'expected staged WALI inputs');

function edit(file, transform) {
  const name = path.join(root, file);
  const before = fs.readFileSync(name, 'utf8');
  const after = transform(before);
  assert.notEqual(before, after, `no change to ${file}: input differs from pinned WALI source`);
  fs.writeFileSync(name, after);
}

if (variant === 'no-egui-emoji') {
  edit('crates/ui-egui/Cargo.toml', (text) => text.replaceAll(', "monochrome_emoji_fonts"', ''));
} else {
  const nativeWasm = 'not(all(target_arch = "wasm32", not(target_os = "linux")))';
  const webWasm = 'all(target_arch = "wasm32", not(target_os = "linux"))';
  edit('crates/engine/Cargo.toml', (text) => {
    const deps = /^# Language packs[^\n]*\ncraft-font-store[^\n]*\ncraft-font-catalog[^\n]*\n/m;
    const match = text.match(deps);
    assert.ok(match, 'font store dependencies moved');
    return text.replace(deps, '') + '\n[target.\'cfg(not(target_arch = "wasm32"))\'.dependencies]\n' + match[0];
  });
  edit('crates/engine/src/packs.rs', (text) =>
    text.replaceAll(nativeWasm, 'not(target_arch = "wasm32")').replaceAll(webWasm, 'target_arch = "wasm32"') + `

// The app still starts on WALI, with the optional language-pack backend left unset.
#[cfg(all(target_arch = "wasm32", target_os = "linux"))]
pub fn use_font_store(_user: bool) -> bool { false }

#[cfg(all(target_arch = "wasm32", target_os = "linux"))]
pub fn use_font_store_in(_dir: PathBuf, _user: bool) {}
`);
}
