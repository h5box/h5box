// Guards for 3D Modeling patches (tools/toolchain/rust/patches/modeling-*.patch):
//   1. Every patch listed in craft/modeling.env starts with a one-line summary header before the diff.
//   2. Every `#[path = "..."]`, `#[cfg_attr(..., path = "...")]`, and newly added plain `mod X;`
//      in modeling-*.patch resolves relative to the declaring `.rs` file to a file created by the
//      patch set (preventing E0583 from dropped untracked stubs or modules).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CRAFT_DIR = path.join(ROOT, 'tools/toolchain/rust/craft');
const ENV_PATH = path.join(CRAFT_DIR, 'modeling.env');

function patchesFromEnv(): string[] {
  const txt = fs.readFileSync(ENV_PATH, 'utf8');
  const out: string[] = [];
  for (const m of txt.matchAll(/\.\.\/patches\/([A-Za-z0-9._-]+\.patch)/g)) {
    const rel = path.join(ROOT, 'tools/toolchain/rust/patches', m[1]);
    if (!out.includes(rel)) out.push(rel);
  }
  return out;
}

interface PatchInput {
  name: string;
  content: string;
}

interface ModuleCheckResult {
  createdFiles: Set<string>;
  pathRefs: { patch: string; fromFile: string; targetRel: string; resolved: string }[];
  modRefs: { patch: string; fromFile: string; modName: string; candidates: string[] }[];
  errors: string[];
}

function moduleSearchCandidates(fromFile: string, modName: string): string[] {
  const dir = path.posix.dirname(fromFile);
  const base = path.posix.basename(fromFile);
  const parentDir =
    base === 'lib.rs' || base === 'main.rs' || base === 'mod.rs'
      ? dir
      : path.posix.join(dir, base.replace(/\.rs$/, ''));
  return [
    path.posix.normalize(path.posix.join(parentDir, `${modName}.rs`)),
    path.posix.normalize(path.posix.join(parentDir, modName, 'mod.rs')),
  ];
}

function checkPatchModules(patches: PatchInput[]): ModuleCheckResult {
  const createdFiles = new Set<string>();
  const upstreamModsByFile = new Map<string, Set<string>>();
  const pathRefs: ModuleCheckResult['pathRefs'] = [];
  const modRefs: ModuleCheckResult['modRefs'] = [];

  // Pass 1: collect all files created by patches and all pre-existing upstream `mod X;`
  // (either context ' ' lines or removed '-' lines in that file's diff, e.g. cfg-wrapped upstream mods).
  for (const { content } of patches) {
    let curFile = '';
    let prevMinus = '';
    for (const line of content.split('\n')) {
      if (line.startsWith('--- ')) {
        prevMinus = line.slice(4).trim();
        continue;
      }
      if (line.startsWith('+++ b/')) {
        curFile = line.slice(6).trim();
        if (prevMinus === '/dev/null') createdFiles.add(curFile);
        continue;
      }
      if ((line.startsWith(' ') || (line.startsWith('-') && !line.startsWith('---'))) && curFile.endsWith('.rs')) {
        const em = line.slice(1).match(/^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/);
        if (em) {
          let set = upstreamModsByFile.get(curFile);
          if (!set) {
            set = new Set<string>();
            upstreamModsByFile.set(curFile, set);
          }
          set.add(em[1]);
        }
      }
    }
  }

  // Pass 2: collect added `#[path = "..."]`, `#[cfg_attr(..., path = "...")]`, and brand-new plain `mod X;`.
  for (const { name, content } of patches) {
    let curFile = '';
    let pendingPathAttr = false;
    for (const line of content.split('\n')) {
      if (line.startsWith('+++ b/')) {
        curFile = line.slice(6).trim();
        pendingPathAttr = false;
        continue;
      }
      if (line.startsWith('@@ ')) {
        pendingPathAttr = false;
        continue;
      }
      if (!curFile.endsWith('.rs')) continue;
      if (line.startsWith('+') && !line.startsWith('+++')) {
        const body = line.slice(1);
        const pathMatch =
          body.match(/#\[\s*path\s*=\s*"([^"]+)"\s*\]/) ??
          body.match(/#\[\s*cfg_attr\s*\([^\]]*,\s*path\s*=\s*"([^"]+)"\s*\)\s*\]/);
        if (pathMatch) {
          const targetRel = pathMatch[1];
          const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(curFile), targetRel));
          pathRefs.push({ patch: name, fromFile: curFile, targetRel, resolved });
          pendingPathAttr = true;
          continue;
        }
        const trimmed = body.trim();
        if (trimmed === '' || trimmed.startsWith('//') || trimmed.startsWith('#[')) {
          continue;
        }
        const modMatch = body.match(/^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/);
        if (modMatch) {
          const modName = modMatch[1];
          if (!pendingPathAttr && !upstreamModsByFile.get(curFile)?.has(modName)) {
            modRefs.push({
              patch: name,
              fromFile: curFile,
              modName,
              candidates: moduleSearchCandidates(curFile, modName),
            });
          }
        }
        pendingPathAttr = false;
      } else if (!line.startsWith('-')) {
        const trimmed = line.slice(1).trim();
        if (trimmed !== '' && !trimmed.startsWith('//') && !trimmed.startsWith('#[')) {
          pendingPathAttr = false;
        }
      }
    }
  }

  const errors: string[] = [];
  for (const ref of pathRefs) {
    if (!createdFiles.has(ref.resolved)) {
      errors.push(`${ref.patch}: path = "${ref.targetRel}" in ${ref.fromFile} expects ${ref.resolved}, not created by patches`);
    }
  }
  for (const ref of modRefs) {
    if (!ref.candidates.some((c) => createdFiles.has(c))) {
      errors.push(`${ref.patch}: new mod ${ref.modName}; in ${ref.fromFile} expects one of [${ref.candidates.join(', ')}], not created by patches`);
    }
  }
  return { createdFiles, pathRefs, modRefs, errors };
}

describe('3D Modeling recipe patches (craft/modeling.env)', () => {
  const patches = patchesFromEnv();

  it('every patch exists, uses LF endings, and begins with a non-diff summary line', () => {
    assert.ok(patches.length >= 10, `expected >= 10 patches in modeling.env, found ${patches.length}`);
    for (const p of patches) {
      const name = path.basename(p);
      assert.ok(fs.existsSync(p), `missing patch ${name}`);
      const raw = fs.readFileSync(p, 'utf8');
      assert.equal(raw.includes('\r'), false, `${name}: contains CRLF`);
      const first = raw.split('\n')[0]?.trim() ?? '';
      assert.ok(first.length > 0, `${name}: empty first line`);
      assert.doesNotMatch(first, /^(diff --git|diff -|---\s|\+\+\+\s|@@\s)/, `${name}: missing summary header line`);
    }
  });

  it('every #[path], #[cfg_attr(..., path = ...)], and new mod X; in modeling-*.patch resolves to a patch-created file', () => {
    const inputs: PatchInput[] = patches
      .filter((p) => path.basename(p).startsWith('modeling-'))
      .map((p) => ({ name: path.basename(p), content: fs.readFileSync(p, 'utf8') }));
    const res = checkPatchModules(inputs);
    assert.ok(res.pathRefs.length >= 3, `expected >= 3 #[path] stubs in modeling-*.patch, found ${res.pathRefs.length}`);
    assert.ok(res.modRefs.some((m) => m.modName === 'ctl'), `expected newly added mod ctl; to be checked, found ${JSON.stringify(res.modRefs)}`);
    assert.deepEqual(res.errors, []);
  });

  it('rejects a missing #[path = "..."] stub file (negative test)', () => {
    const fake = [
      'summary',
      '--- a/crates/foo/src/lib.rs',
      '+++ b/crates/foo/src/lib.rs',
      '@@ -1,0 +1,2 @@',
      '+#[path = "missing_stub.rs"]',
      '+mod foo;',
    ].join('\n');
    const res = checkPatchModules([{ name: 'fake-path.patch', content: fake }]);
    assert.equal(res.errors.length, 1);
    assert.match(res.errors[0], /crates\/foo\/src\/missing_stub\.rs/);
  });

  it('rejects a missing #[cfg_attr(..., path = "...")] stub file (negative test)', () => {
    const fake = [
      'summary',
      '--- a/crates/foo/src/lib.rs',
      '+++ b/crates/foo/src/lib.rs',
      '@@ -1,0 +1,2 @@',
      '+#[cfg_attr(target_os = "linux", path = "wali_stub.rs")]',
      '+pub mod bar;',
    ].join('\n');
    const res = checkPatchModules([{ name: 'fake-cfg-attr.patch', content: fake }]);
    assert.equal(res.errors.length, 1);
    assert.match(res.errors[0], /crates\/foo\/src\/wali_stub\.rs/);
  });

  it('rejects a newly added plain mod X; without X.rs or X/mod.rs created by patches (negative test)', () => {
    const fake = [
      'summary',
      '--- a/apps/solidcraft/src/main.rs',
      '+++ b/apps/solidcraft/src/main.rs',
      '@@ -1,0 +1,1 @@',
      '+mod orphan_mod;',
    ].join('\n');
    const res = checkPatchModules([{ name: 'fake-mod.patch', content: fake }]);
    assert.equal(res.errors.length, 1);
    assert.match(res.errors[0], /apps\/solidcraft\/src\/orphan_mod\.rs/);
    assert.match(res.errors[0], /apps\/solidcraft\/src\/orphan_mod\/mod\.rs/);
  });
});
