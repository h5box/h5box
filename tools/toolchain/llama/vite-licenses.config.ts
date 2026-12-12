// Part of h5box (tools/toolchain/build-llama.sh). SPDX-License-Identifier: Apache-2.0 OR MIT
// llama.cpp's chat page (ui/apps/chat) built with its own vite.config.ts plus one plugin: the licences of the npm
// packages bundled into what the browser gets, written to $H5BOX_LICENSES as Vite's build.license writes them.
// Vite's own option writes one file per build into the same place, and SvelteKit's last build (the service worker)
// overwrites the app's; this collects every build's but the server's (it renders at build time and is not shipped).
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { defineConfig, mergeConfig, type Plugin } from 'vite';
import upstream from './vite.config.ts';

type Entry = { name: string; version: string; license?: string; text?: string };
const out = process.env.H5BOX_LICENSES ?? 'licenses.md';
const found = new Map<string, Entry>();

/** The package a module of node_modules belongs to: the nearest package.json that has a name. */
function packageOf(dir: string): Entry | undefined {
  for (; dir.includes('/node_modules/'); dir = dirname(dir)) {
    const file = join(dir, 'package.json');
    if (!existsSync(file)) continue;
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (!data.name) continue;
    const text = readdirSync(dir).find((f) => /^(licen[cs]e|copying)/i.test(f));
    return {
      name: data.name,
      version: data.version ?? '0.0.0',
      license: typeof data.license === 'string' ? data.license.trim() : undefined,
      text: text && readFileSync(join(dir, text), 'utf8').trim(),
    };
  }
}

function write() {
  const entries = [...found.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : 1));
  let md = '# Licenses\n\nThe app bundles dependencies which contain the following licenses:\n';
  for (const e of entries) {
    md += `\n## ${e.name} - ${e.version}${e.license ? ` (${e.license})` : ''}\n`;
    if (e.text) md += `\n${e.text}\n`;
  }
  writeFileSync(out, md);
}

const licenses: Plugin = {
  name: 'h5box:licenses',
  apply: 'build',
  generateBundle(_, bundle) {
    if (this.environment.config.consumer === 'server') return;
    for (const chunk of Object.values(bundle)) {
      if (chunk.type !== 'chunk') continue;
      for (const id of chunk.moduleIds) {
        if (id.startsWith('\0') || !id.includes('/node_modules/')) continue;
        const entry = packageOf(dirname(id));
        if (entry) found.set(`${entry.name}@${entry.version}`, entry);
      }
    }
    write();
  },
};

export default defineConfig((env) => mergeConfig(upstream(env), { plugins: [licenses] }));
