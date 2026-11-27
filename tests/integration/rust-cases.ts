// ripgrep and fd (tools/toolchain/rust/build-*.sh) as BusyBox shell scripts
// with the exact output each prints. The same cases run under Node
// (rust.test.ts) and in the browsers (tests/e2e/steps/77-rust.mjs). The
// expected outputs are what the same releases built natively (x86-64 Linux)
// print for the same scripts.

/**
 * Makes the tree the cases search, once per box: a few named files and 3,000
 * generated ones. Standard input is /dev/null: rg searches its standard input
 * instead of the current directory when that is a pipe or a file, and a
 * program started from the host gets an empty pipe.
 */
export const RUST_TREE = String.raw`
exec </dev/null
set -e
if [ ! -d /tmp/rs ]; then
  mkdir -p /tmp/rs.new && cd /tmp/rs.new
  mkdir -p .git src/sub docs .hidden build
  printf 'build/\n*.log\n' > .gitignore
  printf 'fn main() {\n    println!("needle in main");\n}\n' > src/main.rs
  printf '// helper\npub fn needle() -> u32 { 42 }\n' > src/sub/lib.rs
  printf '# Notes\nA needle in the docs.\nNo match here.\n' > docs/README.md
  printf 'needle hidden\n' > .hidden/secret.txt
  printf 'needle ignored\n' > build/out.txt
  printf 'needle in a log\n' > debug.log
  printf 'head\000needle after a NUL\n' > blob.bin
  printf '\316\261\316\262\316\263 needle \303\274n\303\257c\303\266d\303\251\n' > greek.txt
  # 3,000 files in 30 directories; every 7th has the needle.
  mkdir -p $(awk 'BEGIN { for (i = 0; i < 30; i++) printf "many/d%02d ", i }')
  awk 'BEGIN { for (i = 0; i < 3000; i++) { f = sprintf("many/d%02d/f%04d.txt", i % 30, i); print "line " i > f; if (i % 7 == 0) print "needle " i > f; close(f) } }'
  mv /tmp/rs.new /tmp/rs
fi
cd /tmp/rs
set +e
`;

export interface RustCase {
  name: string;
  script: string;
  expected: string;
  /** Why the browser runs this representative case (with docs/testing.md record where applicable). */
  browser?: string;
}

const lines = (...l: string[]): string => [...l, ''].join('\n');

export const RUST_CASES: RustCase[] = [
  {
    name: 'rg: search with line numbers',
    script: 'rg -n --sort path needle src docs',
    expected: lines(
      'src/main.rs:2:    println!("needle in main");',
      'src/sub/lib.rs:2:pub fn needle() -> u32 { 42 }',
      'docs/README.md:2:A needle in the docs.',
    ),
  },
  {
    name: 'rg: --json',
    script: String.raw`rg --json --sort path 'needle\(' src | sed -E 's/"elapsed(_total)?":\{[^}]*\}/E/g'`,
    expected: lines(
      '{"type":"begin","data":{"path":{"text":"src/sub/lib.rs"}}}',
      '{"type":"match","data":{"path":{"text":"src/sub/lib.rs"},"lines":{"text":"pub fn needle() -> u32 { 42 }\\n"},"line_number":2,"absolute_offset":10,"submatches":[{"match":{"text":"needle("},"start":7,"end":14}]}}',
      '{"type":"end","data":{"path":{"text":"src/sub/lib.rs"},"binary_offset":null,"stats":{E,"searches":1,"searches_with_match":1,"bytes_searched":40,"bytes_printed":269,"matched_lines":1,"matches":1}}}',
      '{"data":{E,"stats":{"bytes_printed":269,"bytes_searched":86,E,"matched_lines":1,"matches":1,"searches":2,"searches_with_match":1}},"type":"summary"}',
    ),
  },
  {
    name: 'rg: globs and file types',
    script: "rg -l needle -g '*.rs' | sort; echo --; rg -l -t md needle; echo --; rg -l -T rust -T md -g '!many' needle | sort",
    expected: lines(
      'src/main.rs',
      'src/sub/lib.rs',
      '--',
      'docs/README.md',
      '--',
      'greek.txt',
    ),
  },
  {
    name: 'rg: hidden and ignored files',
    script: "rg -l needle -g '!many' | sort; echo --; rg -l --hidden needle -g '!many' | sort; echo --; rg -l -uu needle -g '!many' | sort",
    expected: lines(
      'docs/README.md',
      'greek.txt',
      'src/main.rs',
      'src/sub/lib.rs',
      '--',
      '.hidden/secret.txt',
      'docs/README.md',
      'greek.txt',
      'src/main.rs',
      'src/sub/lib.rs',
      '--',
      '.hidden/secret.txt',
      'build/out.txt',
      'debug.log',
      'docs/README.md',
      'greek.txt',
      'src/main.rs',
      'src/sub/lib.rs',
    ),
  },
  {
    name: 'rg: a binary file',
    script: 'rg needle blob.bin; echo "status $?"; rg -a -c needle blob.bin',
    expected: lines(
      'binary file matches (found "\\0" byte around offset 4)',
      'status 0',
      '1',
    ),
  },
  {
    name: 'rg: parallel walk over 3,000 files (threads, then -j1)',
    browser: 'Rust std parallel threads and shared memory growth in browser workers (docs/testing.md: WebKit rg/fd memory & 77-rust crash)',
    script: lines(
      "rg -c needle many | awk -F: '{ n++; s += $2 } END { print n, s }'",
      "rg -j1 -c needle many | awk -F: '{ n++; s += $2 } END { print n, s }'",
      'rg --files many | wc -l',
      'rg -l needle many | sort | md5sum',
    ),
    expected: lines(
      '429 429',
      '429 429',
      '3000',
      'fe3d3ec6d1268e9214c268bbfaf4a945  -',
    ),
  },
  {
    name: 'rg: stdin',
    script: "printf 'one\\nneedle two\\n' | rg -n needle",
    expected: '2:needle two\n',
  },
  {
    name: 'rg: a reader that stops early (std ignores SIGPIPE)',
    script: '( rg -N --sort path line many; echo "rg exit $?" > /tmp/rs-status ) | head -2; cat /tmp/rs-status',
    expected: lines(
      'many/d00/f0000.txt:line 0',
      'many/d00/f0030.txt:line 30',
      'rg exit 0',
    ),
  },
  {
    name: 'rg -P (PCRE2, no JIT): lookarounds',
    script: String.raw`rg -P -o --sort path '(?<=needle )\d+' many/d00 | head -3; rg -P -l --sort path 'needle(?! in)' src docs; rg -P -c --sort path '^(?=.*needle)(?!.*\d).*$' greek.txt src/main.rs`,
    expected: lines(
      'many/d00/f0000.txt:0',
      'many/d00/f0210.txt:210',
      'many/d00/f0420.txt:420',
      'src/sub/lib.rs',
      'greek.txt:1',
      'src/main.rs:1',
    ),
  },
  {
    name: 'rg: Unicode classes and case folding, replace, context',
    script: String.raw`rg -o '\p{Greek}+' greek.txt; rg -i 'ÜNÏ' greek.txt; rg -r 'pin' needle src/sub/lib.rs; rg -C1 -n needle docs/README.md`,
    expected: lines(
      'αβγ',
      'αβγ needle ünïcödé',
      'pub fn pin() -> u32 { 42 }',
      '1-# Notes',
      '2:A needle in the docs.',
      '3-No match here.',
    ),
  },
  {
    name: 'fd: names, extensions, types, globs',
    script: "fd -e rs | sort; echo --; fd -t d -E many | sort; echo --; fd -g '*.md'; echo --; fd '^f00[0-9]7' many | sort",
    expected: lines(
      'src/main.rs',
      'src/sub/lib.rs',
      '--',
      'docs/',
      'src/',
      'src/sub/',
      '--',
      'docs/README.md',
      '--',
      'many/d07/f0007.txt',
      'many/d07/f0037.txt',
      'many/d07/f0067.txt',
      'many/d07/f0097.txt',
      'many/d17/f0017.txt',
      'many/d17/f0047.txt',
      'many/d17/f0077.txt',
      'many/d27/f0027.txt',
      'many/d27/f0057.txt',
      'many/d27/f0087.txt',
    ),
  },
  {
    name: 'fd: hidden and ignored files',
    script: 'fd -E many | sort; echo --; fd -H -E many | sort; echo --; fd -I -E many | sort',
    expected: lines(
      'blob.bin',
      'docs/',
      'docs/README.md',
      'greek.txt',
      'src/',
      'src/main.rs',
      'src/sub/',
      'src/sub/lib.rs',
      '--',
      '.git/',
      '.gitignore',
      '.hidden/',
      '.hidden/secret.txt',
      'blob.bin',
      'docs/',
      'docs/README.md',
      'greek.txt',
      'src/',
      'src/main.rs',
      'src/sub/',
      'src/sub/lib.rs',
      '--',
      'blob.bin',
      'build/',
      'build/out.txt',
      'debug.log',
      'docs/',
      'docs/README.md',
      'greek.txt',
      'src/',
      'src/main.rs',
      'src/sub/',
      'src/sub/lib.rs',
    ),
  },
  {
    name: 'fd: parallel walk over 3,000 files',
    script: 'fd -e txt . many | wc -l; fd -t d . many | wc -l; fd -j1 -e txt . many | sort | md5sum; fd -e txt . many | sort | md5sum',
    expected: lines(
      '3000',
      '30',
      '1e80033c63e49fbdc50e7212725a471f  -',
      '1e80033c63e49fbdc50e7212725a471f  -',
    ),
  },
  {
    name: 'fd: -x and -X run commands, -0, exit status',
    script: lines(
      'fd -e rs -x echo found {/} | sort',
      "fd -e rs -X echo | tr ' ' '\\n' | sort",
      "fd -0 -e md -e rs | tr '\\0' '\\n' | sort",
      'fd nomatch; echo "status $?"',
      'fd -q nomatch; echo "status $?"',
    ),
    expected: lines(
      'found lib.rs',
      'found main.rs',
      './src/main.rs',
      './src/sub/lib.rs',
      './docs/README.md',
      './src/main.rs',
      './src/sub/lib.rs',
      'status 0',
      'status 1',
    ),
  },
];
