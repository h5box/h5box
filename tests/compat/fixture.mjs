// The directory tree the commands of commands.json run against: a small
// multi-language project that is a git repository with a history and
// uncommitted changes, plus archives, a patch and two trees to diff. The same
// tree, with the same contents, modes and times, is put on this machine and
// into the box (run.mjs), so the two runs of a command can be compared.
//
// Everything is deterministic: contents are generated from fixed text, every
// file and directory gets a fixed mtime, the git history is made with fixed
// dates (so commit ids are the same on every machine) and the archives are
// built from files with fixed times.

import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync, lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Base time of the tree: 2024-01-15 10:00:00 UTC (seconds). */
export const T0 = 1705312800;
const DAY = 86400;

const lines = (n, f) => Array.from({ length: n }, (_, i) => f(i + 1)).join('\n') + '\n';

const LEVELS = ['INFO', 'INFO', 'DEBUG', 'WARN', 'INFO', 'ERROR', 'INFO', 'DEBUG'];
const LOG = lines(200, (i) => {
  const t = new Date((T0 + i * 37) * 1000).toISOString().replace('T', ' ').slice(0, 19);
  const level = LEVELS[i % LEVELS.length];
  const msg = level === 'ERROR' ? `request ${1000 + i} failed: timeout after ${i % 9}s` : level === 'WARN' ? `slow query (${i * 3} ms) on table users` : `handled GET /api/items/${i} in ${i % 50} ms`;
  return `${t} [${level}] ${msg}`;
});

const USERS = 'id,name,email,age,city\n' + lines(40, (i) => {
  const names = ['alice', 'bob', 'carol', 'dave', 'erin', 'frank', 'grace', 'heidi'];
  const cities = ['Berlin', 'Paris', 'Tokyo', 'Austin', 'Lima'];
  const n = names[i % names.length];
  return `${i},${n}${i},${n}${i}@example.com,${20 + ((i * 7) % 45)},${cities[i % cities.length]}`;
});

const ITEMS = JSON.stringify(
  {
    version: 3,
    items: Array.from({ length: 12 }, (_, i) => ({ id: i + 1, name: `item-${i + 1}`, price: Math.round((i + 1) * 4.25 * 100) / 100, tags: i % 3 ? ['a', 'b'] : ['c'], active: i % 4 !== 0 })),
    meta: { owner: 'team-x', generated: '2024-01-15T10:00:00Z' },
  },
  null,
  2,
) + '\n';

/** The project's files at the first commit: path → [content, mode?]. */
const BASE = {
  'README.md': `# demo-app

A small demo project used by a shell compatibility suite.

## Usage

    npm test
    python3 -m unittest discover -s tests

## TODO

- add caching
- FIXME: handle empty input
`,
  'LICENSE': 'MIT License\n\nCopyright (c) 2024 Example\n\nPermission is hereby granted, free of charge, to any person obtaining a copy.\n',
  'package.json': JSON.stringify(
    {
      name: 'demo-app',
      version: '1.2.0',
      description: 'demo project',
      main: 'index.js',
      scripts: { test: 'node test.js', build: 'node build.js', lint: 'echo lint ok', start: 'node index.js' },
      license: 'MIT',
      dependencies: {},
    },
    null,
    2,
  ) + '\n',
  'index.js': `const { add, slugify } = require('./src/lib');

function main(argv) {
  const [a, b] = argv.map(Number);
  console.log(\`sum=\${add(a || 0, b || 0)}\`);
  console.log(slugify('Hello World From Demo'));
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { main };
`,
  'test.js': `const assert = require('assert');
const { add, slugify } = require('./src/lib');

assert.strictEqual(add(2, 3), 5);
assert.strictEqual(slugify('A B'), 'a-b');
console.log('2 tests passed');
`,
  'build.js': `const fs = require('fs');
fs.mkdirSync('dist', { recursive: true });
fs.writeFileSync('dist/bundle.js', fs.readFileSync('src/lib.js', 'utf8'));
console.log('built dist/bundle.js');
`,
  'src/lib.js': `// Utility functions.
function add(a, b) {
  return a + b;
}

function slugify(s) {
  return s.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-');
}

// TODO: memoize
function fib(n) {
  return n < 2 ? n : fib(n - 1) + fib(n - 2);
}

module.exports = { add, slugify, fib };
`,
  'src/server.js': `const http = require('http');
const PORT = process.env.PORT || 3000;

const server = http.createServer((req, res) => {
  if (req.url === '/health') return res.end('ok');
  res.writeHead(404);
  res.end('not found');
});

if (require.main === module) server.listen(PORT, () => console.log(\`listening on \${PORT}\`));
module.exports = server;
`,
  'src/math.ts': `export function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

export interface Point {
  x: number;
  y: number;
}

export const origin: Point = { x: 0, y: 0 };
`,
  'src/components/Button.tsx': `import React from 'react';

export function Button({ label, onClick }: { label: string; onClick: () => void }) {
  return <button onClick={onClick}>{label}</button>;
}
`,
  'src/components/Header.tsx': `import React from 'react';

// TODO: add navigation
export function Header({ title }: { title: string }) {
  return <h1 className="header">{title}</h1>;
}
`,
  'src/config.json': JSON.stringify({ debug: false, port: 8080, db: { host: 'localhost', port: 5432, name: 'demo' } }, null, 2) + '\n',
  'app/__init__.py': '',
  'app/main.py': `"""Entry point of the demo application."""
import sys

from app.utils import mean, parse_line


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    values = [parse_line(a) for a in argv]
    print(f"mean={mean(values):.2f}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
`,
  'app/utils.py': `import re


def mean(values):
    if not values:
        return 0.0
    return sum(values) / len(values)


def parse_line(line):
    # TODO: accept floats with exponents
    m = re.match(r"\\s*(-?\\d+(?:\\.\\d+)?)", line)
    if not m:
        raise ValueError(f"bad line: {line!r}")
    return float(m.group(1))


class Counter:
    def __init__(self):
        self.counts = {}

    def add(self, key):
        self.counts[key] = self.counts.get(key, 0) + 1
        return self.counts[key]
`,
  'tests/__init__.py': '',
  'tests/test_utils.py': `import unittest

from app.utils import Counter, mean, parse_line


class TestUtils(unittest.TestCase):
    def test_mean(self):
        self.assertEqual(mean([1, 2, 3]), 2)

    def test_mean_empty(self):
        self.assertEqual(mean([]), 0.0)

    def test_parse(self):
        self.assertEqual(parse_line(" 4.5 apples"), 4.5)

    def test_counter(self):
        c = Counter()
        c.add("a")
        self.assertEqual(c.add("a"), 2)


if __name__ == "__main__":
    unittest.main()
`,
  'docs/guide.md': '# Guide\n\n' + lines(30, (i) => `${i}. Step ${i}: configure option_${i} in config.json`),
  'scripts/build.sh': ['#!/bin/sh', 'set -e', 'echo "building $(basename "$PWD")"', 'mkdir -p build', 'cp src/lib.js build/', 'echo done', ''].join('\n'),
  'scripts/check.sh': ['#!/bin/bash', 'set -euo pipefail', 'for f in src/*.js; do', '  echo "check $f: $(wc -l < "$f") lines"', 'done', ''].join('\n'),
  'Makefile': 'all: build\n\nbuild:\n\t@echo building\n\t@mkdir -p build && cp src/lib.js build/\n\ntest:\n\t@node test.js\n\nclean:\n\trm -rf build\n\n.PHONY: all build test clean\n',
  'data/users.csv': USERS,
  'data/items.json': ITEMS,
  'data/log.txt': LOG,
  'data/big.txt': lines(1000, (i) => `line ${i}: ${'lorem ipsum dolor sit amet '.repeat(1 + (i % 3)).trim()}`),
  'data/crlf.txt': 'first line\r\nsecond line\r\nthird line\r\n',
  'data/unsorted.txt': 'pear\napple\nbanana\napple\ncherry\nbanana\napple\nfig\n',
  'data/versions.txt': '1.10.0\n1.2.0\n1.9.3\n2.0.0-rc1\n1.2.10\n0.9\n',
  'data/my notes.txt': 'a file whose name has a space\n',
  '.gitignore': 'node_modules/\nbuild/\ndist/\n*.log\n__pycache__/\n.env\n',
  '.env.example': 'DATABASE_URL=postgres://localhost:5432/demo\nAPI_KEY=changeme\nDEBUG=false\n',
  'requirements.txt': 'requests==2.31.0\nflask>=3.0\n',
  'pyproject.toml': '[project]\nname = "demo-app"\nversion = "1.2.0"\nrequires-python = ">=3.9"\n\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
  'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', strict: true, jsx: 'react-jsx', outDir: 'dist' }, include: ['src'] }, null, 2) + '\n',
};

const EXECUTABLE = new Set(['scripts/build.sh', 'scripts/check.sh']);

/** Later commits: [message, day offset, changes (content, or null to delete)]. */
const HISTORY = [
  ['Add fib helper and server', 1, {}],
  ['Document usage', 2, { 'README.md': BASE['README.md'] + '\n## License\n\nMIT\n' }],
  ['Add Counter class', 3, { 'app/utils.py': BASE['app/utils.py'] + '\n\ndef clamp(x, lo, hi):\n    return max(lo, min(hi, x))\n' }],
  ['Bump version to 1.2.0', 4, { 'CHANGELOG.md': '# Changelog\n\n## 1.2.0\n- Counter class\n\n## 1.1.0\n- fib helper\n' }],
];

/** Uncommitted work on top of the history: staged, unstaged, untracked, ignored. */
const WORKTREE = {
  staged: { 'src/config.json': BASE['src/config.json'].replace('"debug": false', '"debug": true') },
  unstaged: { 'src/lib.js': BASE['src/lib.js'].replace('// TODO: memoize\n', '// TODO: memoize\n// FIXME: recursion depth\n') },
  untracked: { 'notes/todo.txt': 'write more tests\nrelease 1.3\n' },
  ignored: { 'node_modules/left-pad/index.js': "module.exports = (s, n, c = ' ') => String(s).padStart(n, c);\n", 'node_modules/left-pad/package.json': '{ "name": "left-pad", "version": "1.3.0", "main": "index.js" }\n', 'debug.log': 'debug output\n' },
};

function put(root, rel, content, mode) {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  chmodSync(file, mode ?? (EXECUTABLE.has(rel) ? 0o755 : 0o644));
}

function git(cwd, args, day = 0) {
  const date = `${T0 + day * DAY} +0000`;
  return execFileSync('git', args, {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Dev One',
      GIT_AUTHOR_EMAIL: 'dev@example.com',
      GIT_COMMITTER_NAME: 'Dev One',
      GIT_COMMITTER_EMAIL: 'dev@example.com',
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
      TZ: 'UTC',
      LC_ALL: 'C',
    },
    encoding: 'utf8',
  });
}

/** Sets every mtime under `dir` to `t` (seconds), deepest first, except for `keep` (relative paths → time). */
function stamp(dir, t, keep = {}, rel = '') {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const r = rel ? `${rel}/${name}` : name;
    if (lstatSync(p).isSymbolicLink()) continue;
    if (statSync(p).isDirectory()) stamp(p, t, keep, r);
    const at = keep[r] ?? t;
    utimesSync(p, at, at);
  }
}

/** Builds the tree into `root` (emptied first). */
export function makeFixture(root) {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  const proj = join(root, 'proj');

  // The project and its history.
  for (const [rel, content] of Object.entries(BASE)) put(proj, rel, content);
  git(proj, ['init', '-q', '-b', 'main']);
  git(proj, ['add', '-A']);
  git(proj, ['commit', '-q', '-m', 'Initial commit']);
  for (const [msg, day, changes] of HISTORY) {
    for (const [rel, content] of Object.entries(changes)) put(proj, rel, content);
    git(proj, ['add', '-A'], day);
    git(proj, ['commit', '-q', '--allow-empty', '-m', msg], day);
  }
  git(proj, ['tag', '-a', 'v1.2.0', '-m', 'release 1.2.0'], 4);
  git(proj, ['branch', 'feature/login']);
  git(proj, ['checkout', '-q', 'feature/login']);
  put(proj, 'app/login.py', 'def login(user, password):\n    return user == "admin" and password == "secret"\n');
  git(proj, ['add', '-A'], 5);
  git(proj, ['commit', '-q', '-m', 'Add login stub'], 5);
  git(proj, ['checkout', '-q', 'main']);
  for (const [rel, content] of Object.entries(WORKTREE.staged)) put(proj, rel, content);
  git(proj, ['add', ...Object.keys(WORKTREE.staged)]);
  for (const group of [WORKTREE.unstaged, WORKTREE.untracked, WORKTREE.ignored]) {
    for (const [rel, content] of Object.entries(group)) put(proj, rel, content);
  }
  // Packed refs and objects as a clone has them, so the repository is the same whatever git wrote loose.
  git(proj, ['gc', '-q', '--prune=now'], 6);
  git(proj, ['config', 'core.fileMode', 'true']);

  // Home: the identity git commits with.
  put(root, 'home/.gitconfig', '[user]\n\tname = Dev One\n\temail = dev@example.com\n[init]\n\tdefaultBranch = main\n[safe]\n\tdirectory = *\n');
  put(root, 'home/.bashrc', 'alias ll="ls -l"\n');

  // Two trees to diff, a patch for the project, archives.
  for (const [side, extra] of [['old', 'gamma\n'], ['new', 'gamma changed\n']]) {
    put(root, `${side}/a.txt`, 'alpha\nbeta\n' + extra);
    put(root, `${side}/same.txt`, 'unchanged\n');
    put(root, `${side}/${side}-only.txt`, `${side}\n`);
  }
  put(
    root,
    'change.patch',
    `--- a/src/lib.js
+++ b/src/lib.js
@@ -1,4 +1,5 @@
 // Utility functions.
+'use strict';
 function add(a, b) {
   return a + b;
 }
`,
  );
  stamp(root, T0, { 'proj/data/log.txt': T0 + 6 * DAY, 'proj/notes/todo.txt': T0 + 7 * DAY, 'proj/notes': T0 + 7 * DAY, 'proj/src/lib.js': T0 + 7 * DAY });
  const tarEnv = { ...process.env, TZ: 'UTC', LC_ALL: 'C' };
  execFileSync('sh', ['-c', `tar --sort=name --owner=0 --group=0 --numeric-owner -cf - -C proj src | gzip -n > src.tar.gz`], { cwd: root, env: tarEnv });
  execFileSync('zip', ['-qrX', join(root, 'docs.zip'), 'docs', 'README.md'], { cwd: proj, env: tarEnv });
  execFileSync('sh', ['-c', 'gzip -nc proj/data/log.txt > log.txt.gz'], { cwd: root });
  for (const f of ['src.tar.gz', 'docs.zip', 'log.txt.gz']) utimesSync(join(root, f), T0, T0);
  utimesSync(root, T0, T0);
}
