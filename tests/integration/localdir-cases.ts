// Shell cases for a directory of the user's disk mounted in a box
// (docs/local-dir.md), shared by Node (localdir.test.ts, a handle over a host
// directory) and the browser (tests/e2e/steps/76-localdir.mjs, a handle of
// OPFS taking the same asynchronous path): each runs in sh with $P the mount
// point and prints what `expected` says. `files` sets N, the size of the big
// directory.

export interface LocalDirCase {
  name: string;
  script: string;
  expected: string;
  /** A program in /usr/bin it needs. */
  needs?: string;
}

/** Files in the big directory (enough to span multiple directory reads and recursive rm without burning 1,000 shell forks per run). */
export const MANY = 200;

export const LOCALDIR_CASES: LocalDirCase[] = [
  {
    name: 'creates, appends, renames and removes files and directories',
    script: [
      'cd "$P" && mkdir -p work/a/b',
      "printf 'one\\n' > work/f.txt && echo two >> work/f.txt && cat work/f.txt",
      'mv work/f.txt work/a/g.txt && ls work/a',
      'echo three > work/a/h.txt && mv work/a/h.txt work/a/g.txt && cat work/a/g.txt',
      'rm work/a/g.txt && rmdir work/a/b work/a && ls work && rmdir work && echo gone',
    ].join(' && '),
    expected: 'one\ntwo\nb\ng.txt\nthree\ngone\n',
  },
  {
    name: 'shows files 0644 and runs them anyway; keeps execute bits and symbolic links in memory; no hard links, no FIFOs',
    script: [
      'cd "$P"',
      "printf '#!/bin/sh\\necho ran\\n' > run.sh",
      'stat -c %a run.sh',
      './run.sh',
      // Only the execute bits of a chmod are kept (in the box's overlay, not on the disk).
      'chmod 700 run.sh; stat -c %a run.sh',
      'ln -s run.sh link && readlink link && ./link',
      'ln run.sh hard 2>/dev/null || echo no-hardlink',
      'mkfifo fifo 2>/dev/null || echo no-fifo',
      'rm run.sh link',
    ].join('; '),
    expected: '644\nran\n755\nrun.sh\nran\nno-hardlink\nno-fifo\n',
  },
  {
    name: `a directory of ${MANY} files`,
    script: [
      'cd "$P" && mkdir many && i=0',
      `while [ $i -lt ${MANY} ]; do echo $i > many/f$i; i=$((i+1)); done`,
      'ls many | wc -l && cat many/f' + (MANY - 1) + ' && rm -r many && echo removed',
    ].join('; '),
    expected: `${MANY}\n${MANY - 1}\nremoved\n`,
  },
  {
    name: 'grep -r',
    script: [
      'cd "$P" && mkdir -p g/sub',
      "printf 'alpha\\nneedle one\\n' > g/a.txt && printf 'needle two\\n' > g/sub/b.txt && printf 'none\\n' > g/c.txt",
      'grep -rn needle g | sort && grep -rl needle g | wc -l && rm -r g',
    ].join(' && '),
    expected: 'g/a.txt:2:needle one\ng/sub/b.txt:1:needle two\n2\n',
  },
  {
    name: 'git init, add, commit, status, log',
    needs: 'git',
    script: [
      'cd "$P" && git init -q repo && cd repo',
      'git config user.email t@h5box.test && git config user.name t',
      "printf 'hello\\n' > a.txt && mkdir src && printf 'int main(void) { return 0; }\\n' > src/main.c",
      'git add -A && git commit -qm first',
      'echo change >> a.txt && git status --short && git diff --stat | tail -1',
      'git commit -qam second && git log --oneline | wc -l && git status --short',
      // What git found the storage can do (in the box's view: execute bits and links are kept in memory).
      'git config core.filemode && { git config core.symlinks || echo symlinks; } && git ls-files && echo clean',
    ].join(' && '),
    expected: ' M a.txt\n 1 file changed, 1 insertion(+)\n2\ntrue\nsymlinks\na.txt\nsrc/main.c\nclean\n',
  },
];
