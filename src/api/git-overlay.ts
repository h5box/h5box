// What a git repository at the root of a directory mount (docs/local-dir.md)
// says that the user's disk cannot hold for the box: which files are
// executable (mode 100755) and which entries are symbolic links (120000, with
// their targets). The box's own git reads the index (`ls-files -s -z`) and
// the links' targets (`cat-file --batch`); the kernel keeps what it says in
// the mount's overlay, in memory only (fs/extfs.ts, ExtFs.seed). Without it a
// script would show 0644 and every link would be missing, and `git add -A`
// would commit both.

import type { OverlayEntry } from '../kernel/fs/extfs.ts';
import type { H5Box } from './h5box.ts';

const decoder = new TextDecoder();
const encoder = new TextEncoder();
const GIT_ENV = { GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' };

/** The overlay that the git index at `path` (a mount point) gives, or null if there is none to read (no repository, no git). */
export async function gitOverlay(box: H5Box, path: string): Promise<{ entries: OverlayEntry[]; executables: number; links: number } | null> {
  if (!(await box.exists(`${path}/.git`))) return null;
  const git = (args: string[], stdin?: Uint8Array) =>
    box.exec(['git', '-C', path, ...args], { encoding: 'buffer', env: GIT_ENV, stdin, maxOutputBytes: 1 << 30 }).catch(() => null);
  const ls = await git(['ls-files', '-s', '-z']);
  if (!ls || ls.exitCode !== 0) return null;
  const entries: OverlayEntry[] = [];
  const links: { path: string[]; oid: string }[] = [];
  // "<mode> <object> <stage>\t<path>\0" each.
  for (const record of decoder.decode(ls.stdout).split('\0')) {
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const [mode, oid] = record.slice(0, tab).split(' ');
    const names = record.slice(tab + 1).split('/');
    if (mode === '100755') entries.push({ path: names, exec: true });
    else if (mode === '120000') links.push({ path: names, oid });
  }
  if (links.length > 0) {
    const cat = await git(['cat-file', '--batch'], encoder.encode(links.map((l) => l.oid).join('\n') + '\n'));
    if (!cat || cat.exitCode !== 0) return null;
    // "<object> blob <size>\n<contents>\n" each, in the order asked.
    const out = cat.stdout;
    let at = 0;
    for (const l of links) {
      const nl = out.indexOf(10, at);
      if (nl < 0) break;
      const [, type, size] = decoder.decode(out.subarray(at, nl)).split(' ');
      if (type !== 'blob') {
        at = nl + 1;
        continue;
      }
      const end = nl + 1 + Number(size);
      entries.push({ path: l.path, link: decoder.decode(out.subarray(nl + 1, end)) });
      at = end + 1;
    }
  }
  return { entries, executables: entries.length - links.length, links: links.length };
}
