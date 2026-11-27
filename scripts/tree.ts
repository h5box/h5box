// The files of a checkout as git sees them (without .git, as its .gitignore files say), and a copy of
// them to build or test in apart from the checkout: no build output, no demo/apps.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import ignore, { type Ignore } from 'ignore';

/**
 * The files of a tree: git's tracked and untracked-but-not-ignored ones in a checkout, else (no .git, or no git to run:
 * regress:docker's node image has none) a walk that honours .gitignore.
 */
export function treeFiles(root: string): string[] {
  const out = fs.existsSync(path.join(root, '.git')) ? gitFiles(root) : undefined;
  // Not a link to a directory (demo/apps, node_modules), not a file deleted since.
  if (out !== undefined) return out.split('\0').filter((f) => f && fs.statSync(path.join(root, f), { throwIfNoEntry: false })?.isFile()).sort();
  const files: string[] = [];
  const walk = (dir: string, rules: { base: string; ig: Ignore }[]) => {
    const own = path.join(root, dir, '.gitignore');
    if (fs.existsSync(own)) rules = [...rules, { base: dir, ig: ignore().add(fs.readFileSync(own, 'utf8')) }];
    const ignored = (rel: string) => rules.some((r) => r.ig.ignores(path.posix.relative(r.base, rel)));
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = path.posix.join(dir, e.name);
      if (e.name === '.git' || e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (!ignored(`${rel}/`)) walk(rel, rules);
      } else if (!ignored(rel)) files.push(rel);
    }
  };
  walk('', []);
  return files.sort();
}

function gitFiles(root: string): string | undefined {
  try {
    return execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

/** Copies the files of the tree at `root` (no build output, no demo/apps) to `dest`, with its node_modules linked. */
export function copyTree(root: string, dest: string): void {
  for (const f of treeFiles(root)) {
    fs.mkdirSync(path.join(dest, path.dirname(f)), { recursive: true });
    fs.copyFileSync(path.join(root, f), path.join(dest, f));
  }
  fs.symlinkSync(fs.realpathSync(path.join(root, 'node_modules')), path.join(dest, 'node_modules'));
}
