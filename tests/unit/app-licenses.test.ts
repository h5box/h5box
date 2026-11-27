// LICENSES.txt of the built-in application packages (scripts/build.mjs, scripts/licenses.mjs), which goes into every
// image with them: each npm package their build bundles (as its metafile says, with what a bundled package carries in
// its own build) has its licence there, the icons react-file-manager carries their attribution and CC BY 4.0's text,
// and h5box's own licence is there. A dependency added later and not recorded fails here (or the build, if NOTICE
// does not name it).

import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, it } from 'node:test';
import * as esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');
type Licenses = { appLicenses(id: string, packages: Map<string, Set<string>>): string; CARRIED: Record<string, string[]> };
type Build = { APPS: { id: string }[]; appBuilds: esbuild.BuildOptions[]; appPackages(metafile: esbuild.Metafile): Map<string, Set<string>> };

describe('the built-in application packages: LICENSES.txt (scripts/licenses.mjs)', () => {
  it("names each npm package its build bundles, with its licence's text; the icons' attribution; h5box's licence", async () => {
    const { APPS, appBuilds, appPackages } = (await import(pathToFileURL(path.join(root, 'scripts/build.mjs')).href)) as Build;
    const { appLicenses, CARRIED } = (await import(pathToFileURL(path.join(root, 'scripts/licenses.mjs')).href)) as Licenses;
    for (const [i, app] of APPS.entries()) {
      const r = await esbuild.build({ ...appBuilds[i], write: false, logLevel: 'silent', sourcemap: false, minify: false });
      // The packages, read off the metafile here: the last node_modules/<name> of each input, and what it carries.
      const bundled = new Set<string>();
      for (const input of Object.keys(r.metafile!.inputs)) {
        const m = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\/(?!.*\/node_modules\/)/.exec(input);
        if (m) for (const p of [m[1], ...(CARRIED[m[1]] ?? [])]) bundled.add(p);
      }
      assert.ok(bundled.has('react') && bundled.has('@cubone/react-file-manager') && bundled.has('react-icons'), [...bundled].join(', '));
      const text = appLicenses(app.id, appPackages(r.metafile!));
      for (const name of bundled) assert.match(text, new RegExp(`\\n${name.replace(/[/@.]/g, '\\$&')} \\S+ \\(MIT\\), in files\\.js`), name);
      assert.ok(text.includes('Copyright (c) 2024 Saifullah Zubair') && text.includes('Copyright (c) Facebook, Inc. and its affiliates.'));
      // CC BY 4.0, Section 3(a): who made the icons, that they were changed, the licence (its text) and its disclaimer.
      for (const s of ['Font Awesome Free 5 and 6, by Fonticons, Inc.', 'IcoMoon Free, by Keyamoon', 'otherwise unchanged', 'Section 5', 'Attribution 4.0 International', 'Section 3 -- License Conditions.']) {
        assert.ok(text.includes(s), s);
      }
      assert.ok(text.startsWith(`The application package ${app.id} is part of h5box`) && text.includes('TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION'));
    }
  });
});
