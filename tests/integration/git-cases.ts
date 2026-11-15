// Git scenarios as BusyBox shell scripts with the exact output each prints.
// The same cases run under Node (git.test.ts) and in Chromium
// (tests/e2e/run.mjs), with git and BusyBox from demo/apps.

/**
 * The box layout from the top of tools/toolchain/build-git.sh, minus the
 * optional parts: the exec path with the dashed names that transports run
 * through /bin/sh, and an empty template directory.
 */
export const GIT_LAYOUT = `
mkdir -p /usr/libexec/git-core /usr/share/git-core/templates
for c in upload-pack receive-pack upload-archive; do ln -sf /usr/bin/git /usr/libexec/git-core/git-$c; done
git config --global user.name 'Box User'
git config --global user.email box@h5box.invalid
git config --global init.defaultBranch main
`;

export interface GitCase {
  name: string;
  script: string;
  expected: string;
}

const lines = (...l: string[]): string => [...l, ''].join('\n');

export const GIT_CASES: GitCase[] = [
  {
    name: 'init, config, add, commit, status, log, diff, show',
    script: `
      git --version | sed 's/[0-9.]*$/N/'
      git init -q /tmp/a && cd /tmp/a
      git config demo.key value && git config --get demo.key && git config --get user.name
      printf 'one\\ntwo\\nthree\\n' > f.txt; mkdir d; echo x > d/x.txt
      git add .
      git commit -q -m first
      echo "clean:$(git status --porcelain)"
      echo four >> f.txt
      git status --short
      git diff | grep '^[-+]'
      git commit -q -a -m second
      git log --oneline --graph | sed 's/ [0-9a-f]\\{7,\\} / /'
      git show --stat --format=%s HEAD | sed 's/  */ /g'
      git show HEAD~1:f.txt | wc -l
      git diff --name-only HEAD~1 HEAD
    `,
    expected: lines(
      'git version N',
      'value',
      'Box User',
      'clean:',
      ' M f.txt',
      '--- a/f.txt',
      '+++ b/f.txt',
      '+four',
      '* second',
      '* first',
      'second',
      '',
      ' f.txt | 1 +',
      ' 1 file changed, 1 insertion(+)',
      '3',
      'f.txt',
    ),
  },
  {
    name: 'branch, switch, checkout, merge (fast-forward, real, conflict)',
    script: `
      git init -q /tmp/m && cd /tmp/m
      printf '1\\n2\\n3\\n4\\n5\\n' > n.txt; git add n.txt; git commit -q -m base
      git branch feature
      git switch -q feature; echo 6 >> n.txt; git commit -q -a -m six
      git checkout -q main
      git merge -q --ff-only feature
      git log --format=%s | tr '\\n' ' '; echo
      git switch -q -c topic; echo t > t.txt; git add t.txt; git commit -q -m topic
      git switch -q main; echo m > m.txt; git add m.txt; git commit -q -m main-side
      git merge -q --no-edit topic
      git log -1 --format='%s parents=%p' | sed 's/=[0-9a-f]* [0-9a-f]*$/=2/'
      git switch -q -c left; sed -i 's/^3$/three-left/' n.txt; git commit -q -a -m left
      git switch -q main; sed -i 's/^3$/three-main/' n.txt; git commit -q -a -m right
      if git merge left >/dev/null 2>&1; then echo 'merge should conflict'; exit 1; fi
      git status --porcelain
      grep -c '^<<<<<<<' n.txt
      sed -i '/^[<=>]\\{7\\}/d; /three-left/d' n.txt
      git add n.txt; git commit -q --no-edit
      git log -1 --format=%s
      tr '\\n' ' ' < n.txt; echo
      git branch | tr -s ' \\n' ' '; echo
      git log --graph --format=%s
    `,
    expected: lines(
      'six base ',
      "Merge branch 'topic' parents=2",
      'UU n.txt',
      '1',
      "Merge branch 'left'",
      '1 2 three-main 4 5 6 ',
      ' feature left * main topic ',
      "*   Merge branch 'left'",
      '|\\  ',
      '| * left',
      '* | right',
      '|/  ',
      "*   Merge branch 'topic'",
      '|\\  ',
      '| * topic',
      '* | main-side',
      '|/  ',
      '* six',
      '* base',
    ),
  },
  {
    name: 'rebase (plain and interactive), cherry-pick, stash, tag, reset, restore, rm, mv, clean',
    script: `
      git init -q /tmp/h && cd /tmp/h
      for i in 1 2 3; do echo $i > f$i; git add f$i; git commit -q -m c$i; done
      git switch -q -c side HEAD~2
      echo s > s; git add s; git commit -q -m side1; echo s2 >> s; git commit -q -a -m side2
      git rebase -q main
      git log --format=%s | tr '\\n' ' '; echo
      GIT_SEQUENCE_EDITOR="sed -i '2s/^pick/squash/'" GIT_EDITOR=true git rebase -q -i HEAD~2 >/dev/null
      git log --format=%s | tr '\\n' ' '; echo
      git switch -q main
      git cherry-pick side >/dev/null
      git log -1 --format=%s; tr '\\n' ' ' < s; echo
      echo dirty >> f1
      git stash -q; echo "stashed:$(git status --porcelain)"
      git stash list | sed 's/:.*//'
      git stash pop -q; git status --porcelain
      git stash push -q -m saved; git stash list; git stash drop -q
      git tag v1; git tag -a v2 -m annotated HEAD~1
      git tag -l | tr '\\n' ' '; git cat-file -t v2; git describe --tags
      git reset -q --hard HEAD~1; git log -1 --format=%s
      git reset -q --soft HEAD~1; git status --porcelain
      git reset -q; git status --porcelain; git add f3; git commit -q -m c3-again
      echo junk > f1; git restore f1; cat f1
      echo staged > f2; git add f2; git restore --staged f2; git status --porcelain; git restore f2
      git mv f1 g1; git rm -q f2; git status --porcelain; git commit -q -m 'mv and rm'
      touch u1 u2; mkdir ud; touch ud/x
      git clean -n; git clean -f -d -q; ls | tr '\\n' ' '; echo
    `,
    expected: lines(
      'side2 side1 c3 c2 c1 ',
      'side1 c3 c2 c1 ',
      'side1',
      's s2 ',
      'stashed:',
      'stash@{0}',
      ' M f1',
      'stash@{0}: On main: saved',
      'v1 v2 tag',
      'v1',
      'c3',
      'A  f3',
      '?? f3',
      '1',
      ' M f2',
      'D  f2',
      'R  f1 -> g1',
      'Would remove u1',
      'Would remove u2',
      'f3 g1 ',
    ),
  },
  {
    name: 'grep, blame, reflog',
    script: `
      git init -q /tmp/g && cd /tmp/g
      printf 'alpha\\nneedle one\\n' > a.txt; mkdir sub; echo 'needle two' > sub/b.txt
      git add .; git commit -q -m add-files
      echo 'third line' >> a.txt; git commit -q -a -m append
      git grep -n needle
      git grep -c needle HEAD~1 -- sub
      git blame -s a.txt | sed 's/^^*[0-9a-f]* //'
      git blame --porcelain a.txt | grep '^author ' | sort -u
      git reflog --format=%gs
    `,
    expected: lines(
      'a.txt:2:needle one',
      'sub/b.txt:1:needle two',
      'HEAD~1:sub/b.txt:1',
      '1) alpha',
      '2) needle one',
      '3) third line',
      'author Box User',
      'commit: append',
      'commit (initial): add-files',
    ),
  },
  {
    name: 'clone from a path and a file:// URL; fetch, pull and push between repositories',
    script: `
      git init -q /tmp/src && cd /tmp/src
      echo base > base.txt; git add .; git commit -q -m base
      cd /tmp
      git clone -q /tmp/src c1; git -C c1 log --format=%s
      git clone -q file:///tmp/src c2; git -C c2 log --format=%s
      git clone -q --bare /tmp/src hub.git
      git clone -q /tmp/hub.git w1; git clone -q file:///tmp/hub.git w2
      cd /tmp/w1; echo w1 > w1.txt; git add w1.txt; git commit -q -m from-w1; git push -q origin main
      cd /tmp/w2; git pull -q --no-rebase; git log -1 --format=%s
      echo w2 > w2.txt; git add w2.txt; git commit -q -m from-w2; git push -q
      cd /tmp/w1; git fetch -q; git log -1 --format=%s origin/main
      git merge -q --ff-only origin/main; ls | tr '\\n' ' '; echo
      git push -q origin HEAD:refs/heads/other
      git ls-remote /tmp/hub.git | sed 's/^[0-9a-f]*\t//'
      git -C /tmp/hub.git fsck --no-progress && echo hub-ok
    `,
    expected: lines(
      'base',
      'base',
      'from-w1',
      'from-w2',
      'base.txt w1.txt w2.txt ',
      'HEAD',
      'refs/heads/main',
      'refs/heads/other',
      'hub-ok',
    ),
  },
  {
    name: 'gc, repack, fsck, archive, worktree',
    script: `
      git init -q /tmp/r && cd /tmp/r
      for i in 1 2 3 4 5; do echo $i > f$i; mkdir -p d$i; echo $i > d$i/x; git add .; git commit -q -m c$i; done
      git count-objects | sed 's/, .*//'
      git gc -q; git count-objects -v | grep -E '^(count|packs):'
      echo 6 > f6; git add f6; git commit -q -m c6
      git repack -a -d -q; git count-objects -v | grep -E '^(count|packs):'
      git fsck --strict --no-progress && echo fsck-ok
      git verify-pack .git/objects/pack/*.idx && echo verify-ok
      git archive --format=tar --prefix=p/ HEAD | tar -t | sort | head -3
      git archive -o /tmp/r.tar.gz HEAD d1 && tar -tzf /tmp/r.tar.gz
      git archive --format=zip -o /tmp/r.zip HEAD f1 f2 && unzip -l /tmp/r.zip | grep -c ' f[12]$'
      git archive --remote=/tmp/r HEAD f6 | tar -xO
      git worktree add -q -b wt /tmp/wt
      cd /tmp/wt; echo w > w.txt; git add w.txt; git commit -q -m in-worktree
      cd /tmp/r; git log -1 --format=%s wt; git worktree list | wc -l
      git worktree remove /tmp/wt; git worktree list | wc -l; test ! -e /tmp/wt
    `,
    expected: lines(
      '20 objects',
      'count: 0',
      'packs: 1',
      'count: 0',
      'packs: 1',
      'fsck-ok',
      'verify-ok',
      'p/',
      'p/d1/',
      'p/d1/x',
      'd1/',
      'd1/x',
      '2',
      '6',
      'in-worktree',
      '2',
      '1',
    ),
  },
  {
    name: 'hooks, aliases, file modes, symlinks, automatic gc in the background',
    script: `
      git init -q /tmp/k && cd /tmp/k && mkdir -p .git/hooks
      printf '#!/bin/sh\\necho "pre-commit ran" > /tmp/k.log\\n' > .git/hooks/pre-commit
      printf '#!/bin/sh\\necho "[hooked] $(cat "$1")" > "$1"\\n' > .git/hooks/commit-msg
      chmod +x .git/hooks/pre-commit .git/hooks/commit-msg
      echo 1 > f; ln -s f link; git add f link; git commit -q -m msg
      cat /tmp/k.log
      git config alias.last 'log -1 --format=%s'; git last
      git config alias.shout '!f() { echo "$1" | tr a-z A-Z; }; f'; git shout hello
      chmod +x f; git status --porcelain; git commit -q -a -m exec
      git clone -q /tmp/k /tmp/k2; readlink /tmp/k2/link; test -x /tmp/k2/f && echo executable
      # Two packs, more than gc.autoPackLimit=1: gc --auto repacks them into
      # one in a detached child (it says so on stderr), then exits.
      git repack -q; echo 2 > g; git add g; git commit -q -m g; git repack -q
      # gc may delete a pack between the shell's glob and ls looking at it.
      packs() { ls .git/objects/pack/*.pack 2>/dev/null | wc -l; }
      packs; git -c gc.autoPackLimit=1 gc --auto 2>/dev/null
      i=0; while [ $i -lt 100 ] && [ "$(packs)" != 1 ]; do sleep 0.1; i=$((i + 1)); done
      i=0; while [ $i -lt 100 ] && [ -e .git/gc.pid ]; do sleep 0.1; i=$((i + 1)); done
      packs
    `,
    expected: lines(
      'pre-commit ran',
      '[hooked] msg',
      'HELLO',
      ' M f',
      'f',
      'executable',
      '2',
      '1',
    ),
  },
  {
    name: 'threads: pack-objects, index-pack and grep; parallel checkout workers',
    script: `
      git init -q /tmp/t && cd /tmp/t
      base=$(seq 300); i=1; while [ $i -le 200 ]; do printf '%s\\n%s\\n' $i "$base" > f$i; i=$((i + 1)); done
      git add .; git commit -q -m files
      # Similar files: the delta search runs in 4 threads.
      git -c pack.threads=4 pack-objects --revs --all --progress /tmp/tp </dev/null >/dev/null 2>/tmp/t.err
      grep -o 'using up to 4 threads' /tmp/t.err
      mv /tmp/tp-*.pack /tmp/t.pack
      git index-pack --threads=4 /tmp/t.pack >/dev/null && git verify-pack /tmp/t.idx && echo index-pack-ok
      git grep --threads=4 -l -w 250 | wc -l
      rm f*
      git -c checkout.workers=4 -c checkout.thresholdForParallelism=1 checkout -q -- .
      ls | wc -l; git status --porcelain
    `,
    expected: lines('using up to 4 threads', 'index-pack-ok', '200', '200'),
  },
];

/** A repository with 1,000 files and 50 commits; each step is timed on its own. */
export const GIT_PERF_STEPS: [name: string, script: string, expected: string][] = [
  [
    'write 1000 files',
    `git init -q /tmp/perf && cd /tmp/perf
    for d in 0 1 2 3 4 5 6 7 8 9; do mkdir d$d; done
    i=1; while [ $i -le 1000 ]; do echo "file $i" > d$((i % 10))/f$i.txt; i=$((i + 1)); done`,
    '',
  ],
  ['add', 'cd /tmp/perf && git add -A', ''],
  ['commit', 'cd /tmp/perf && git commit -q -m c1', ''],
  // 49 more commits, 20 files changed in each.
  [
    '49 commits',
    `cd /tmp/perf
    for c in $(seq 2 50); do
      i=$c; while [ $i -le 1000 ]; do echo "c$c" >> d$((i % 10))/f$i.txt; i=$((i + 50)); done
      git commit -q -a -m c$c
    done`,
    '',
  ],
  [
    'status',
    'cd /tmp/perf && for i in 1 2 3 4 5 6 7 8 9 10; do echo x >> d$((i % 10))/f$i.txt; done; git status --porcelain | wc -l',
    '10\n',
  ],
  ['log', 'cd /tmp/perf && git log --oneline | wc -l', '50\n'],
  ['gc', 'cd /tmp/perf && git gc -q', ''],
  ['clone (local path)', 'git clone -q /tmp/perf /tmp/perf-c1 && ls /tmp/perf-c1/d3 | wc -l', '100\n'],
  ['clone (file://)', 'git clone -q file:///tmp/perf /tmp/perf-c2 && git -C /tmp/perf-c2 log --oneline | wc -l', '50\n'],
];
