// Catalog of all 7 public benchmark CI categories (46 workload entries / 51 metrics).
// Shared by bench/ci/run-ci.mjs, bench/ci/stats.mjs, bench/ci/publish.mjs and bench/site/.

/** Deterministic checksums for bench/c/kernels.c (scale = 1). */
export const KERNEL_SUMS = {
  nbody: 'fffffffff5ecdd12',
  fannkuch: '00000000011dec26',
  sha256: '4803d846773e0422',
  trees: '0000000000e0aaaf',
  mandel: '547b2e33b853943a',
  qsort: '85620409ca132ed4',
  words: 'cdcf41bcc3e895ca',
  memops: 'ef4d2a33058dcd4a',
};

export const CATEGORIES = [
  {
    id: 'startup',
    title: '启动到 Shell',
    titleEn: 'Boot to Shell',
    hasNative: false,
    experimental: false,
    browserOnly: true,
    description: '浏览器内最小 boot() 就绪、首次 exec 与开发者视图出提示符（冷/热各 7 轮，含传输字节与请求数）',
  },
  {
    id: 'desktop',
    title: '桌面首屏',
    titleEn: 'Desktop First Paint',
    hasNative: false,
    experimental: false,
    browserOnly: true,
    description: '完整桌面镜像（含全部应用与 23 个 Python 包）冷/热就绪与遮罩淡出（含 .h5img Range 请求数）',
  },
  {
    id: 'kernels',
    title: '纯计算核（Wasm / WASI）',
    titleEn: 'Compute Kernels (Wasm / WASI)',
    hasNative: true,
    experimental: false,
    browserOnly: false,
    description: 'bench/c/kernels.c 8 个计算核，同一源码同版 zig cc 编为 x86_64 musl ELF 与 wasm32-wasi',
  },
  {
    id: 'tools',
    title: '常见 CLI 命令与 Git',
    titleEn: 'CLI Tools & Git',
    hasNative: true,
    experimental: false,
    browserOnly: false,
    description: '压缩、排序、gawk、sed、grep 与确定性 400 文件 Git 仓库工作流（5 轮）',
  },
  {
    id: 'kernel',
    title: '内核路径：进程、I/O 与管道',
    titleEn: 'Kernel Paths: Process, I/O & Pipe',
    hasNative: true,
    experimental: false,
    browserOnly: false,
    description: '高频进程起停、fork、256 MiB 管道与读写、小文件元数据与单字节读（原生临时目录走 /dev/shm tmpfs）',
  },
  {
    id: 'python',
    title: 'Python 3.14',
    titleEn: 'Python 3.14',
    hasNative: true,
    experimental: false,
    browserOnly: false,
    description: '同版 CPython 3.14.10 纯标准库启动与 7 项基准（nbody、fannkuch、json、regex、words、sqlite、bigint）',
  },
  {
    id: 'nodejs',
    title: 'Node.js 与前端/TS 编译（实验性）',
    titleEn: 'Node.js & Frontend/TS Build (Experimental)',
    hasNative: true,
    experimental: true,
    browserOnly: false,
    description: '盒内实验性 Node.js 运行时（jsExecutables: true，默认关闭，运行在浏览器 JS 引擎而非 Wasm 沙箱内）',
  },
];

export const CATEGORY_MAP = Object.fromEntries(CATEGORIES.map((c) => [c.id, c]));

/**
 * Full list of 51 metrics across 46 workload entries.
 * Startup (3 entries -> 6 cold/warm metrics) + Desktop (2 entries -> 4 cold/warm metrics)
 * + Kernels (8) + Tools (9) + Kernel (10) + Python (9) + Node.js (5) = 51 metrics.
 *
 * workloadVersion / supersedes: a workload whose amount of work changed gets a new id (so history never joins the two)
 * and names the id it replaces; result JSON copies both onto the benchmark entry (see WORKLOAD_REVISIONS below).
 */
export const WORKLOADS = [
  // 1. Startup (browser-only, 3 entries / 6 cold+warm metrics)
  { id: 'startup/boot-ready-cold', category: 'startup', name: 'boot-ready-cold', label: 'boot() ready (冷启动)', command: 'boot({ rootfs: "/rootfs.h5img" }) [fresh context]' },
  { id: 'startup/boot-ready-warm', category: 'startup', name: 'boot-ready-warm', label: 'boot() ready (热重载)', command: 'boot({ rootfs: "/rootfs.h5img" }) [reload]' },
  { id: 'startup/boot-first-exec-cold', category: 'startup', name: 'boot-first-exec-cold', label: 'boot() + 首次 exec (冷启动)', command: 'boot() + box.exec("echo hi") [fresh context]' },
  { id: 'startup/boot-first-exec-warm', category: 'startup', name: 'boot-first-exec-warm', label: 'boot() + 首次 exec (热重载)', command: 'boot() + box.exec("echo hi") [reload]' },
  { id: 'startup/boot-shell-prompt-cold', category: 'startup', name: 'boot-shell-prompt-cold', label: 'dev.html 到 shell 提示符 (冷启动)', command: 'goto /dev.html → root@h5box:~# [fresh context]' },
  { id: 'startup/boot-shell-prompt-warm', category: 'startup', name: 'boot-shell-prompt-warm', label: 'dev.html 到 shell 提示符 (热重载)', command: 'reload /dev.html → root@h5box:~# [reload]' },

  // 2. Desktop (browser-only, 2 entries / 4 cold+warm metrics)
  { id: 'desktop/desktop-ready-cold', category: 'desktop', name: 'desktop-ready-cold', label: '桌面就绪 ready (冷启动)', command: 'goto /?lang=en → dataset.state === "ready" [fresh context]' },
  { id: 'desktop/desktop-ready-warm', category: 'desktop', name: 'desktop-ready-warm', label: '桌面就绪 ready (热重载)', command: 'reload /?lang=en → dataset.state === "ready" [reload]' },
  { id: 'desktop/desktop-splash-gone-cold', category: 'desktop', name: 'desktop-splash-gone-cold', label: '桌面遮罩淡出 (冷启动)', command: 'goto /?lang=en → #splash removed [fresh context]' },
  { id: 'desktop/desktop-splash-gone-warm', category: 'desktop', name: 'desktop-splash-gone-warm', label: '桌面遮罩淡出 (热重载)', command: 'reload /?lang=en → #splash removed [reload]' },

  // 3. Kernels (8)
  { id: 'kernels/nbody', category: 'kernels', name: 'nbody', label: 'nbody (双精度浮点)', command: 'kernels nbody' },
  { id: 'kernels/fannkuch', category: 'kernels', name: 'fannkuch', label: 'fannkuch (整数排列与分支)', command: 'kernels fannkuch' },
  { id: 'kernels/sha256', category: 'kernels', name: 'sha256', label: 'sha256 (纯软件 64 MiB)', command: 'kernels sha256' },
  { id: 'kernels/trees', category: 'kernels', name: 'trees', label: 'binary-trees (malloc/free)', command: 'kernels trees' },
  { id: 'kernels/mandel', category: 'kernels', name: 'mandel', label: 'mandelbrot (双精度循环)', command: 'kernels mandel' },
  { id: 'kernels/qsort', category: 'kernels', name: 'qsort', label: 'qsort (300 万 uint32)', command: 'kernels qsort' },
  { id: 'kernels/words', category: 'kernels', name: 'words', label: 'words (24 MiB 哈希词频)', command: 'kernels words' },
  { id: 'kernels/memops', category: 'kernels', name: 'memops', label: 'memops (32 MiB 块拷贝)', command: 'kernels memops' },

  // 4. Tools (10)
  { id: 'tools/gzip', category: 'tools', name: 'gzip', label: 'gzip 压缩解压 15 MB', command: 'gzip -c n.txt | gzip -dc | md5sum' },
  { id: 'tools/xz', category: 'tools', name: 'xz', label: 'xz -3 压缩解压 4 MB', command: 'xz -3 -c n4.txt | xz -dc | md5sum' },
  { id: 'tools/zstd', category: 'tools', name: 'zstd', label: 'zstd -3 压缩解压 15 MB', command: 'zstd -q -3 -c n.txt | zstd -q -dc | md5sum' },
  { id: 'tools/sort', category: 'tools', name: 'sort', label: 'sort -r 排序 200 万行', command: 'sort -r n.txt | md5sum' },
  { id: 'tools/awk', category: 'tools', name: 'awk', label: 'gawk 300 万次循环', command: 'gawk BEGIN 3M loop' },
  { id: 'tools/awk-fields', category: 'tools', name: 'awk-fields', label: 'gawk 200 万行字段累加', command: 'gawk field sum on n.txt' },
  {
    id: 'tools/sed-3x',
    category: 'tools',
    name: 'sed-3x',
    label: 'sed 两次正则替换 15 MB ×3',
    command: '3 × sed -e s/1/one/g -e s/^9/nine/ n.txt | md5sum',
    workloadVersion: 2,
    supersedes: 'tools/sed',
  },
  { id: 'tools/grep', category: 'tools', name: 'grep', label: 'grep -E ×5 扫描 15 MB', command: '5× grep -c -E "^(12|7.*7)[0-9]*5$" n.txt' },
  {
    id: 'tools/git-workflow-5x',
    category: 'tools',
    name: 'git-workflow-5x',
    label: '(git status×20 + diff + log) ×5',
    command: '400 文件 5 提交确定性仓（工作区回拨时间并刷新索引）：5 × (git status --short ×20 + diff --stat + log -5)',
    workloadVersion: 2,
    supersedes: 'tools/git-workflow',
  },

  // 5. Kernel paths (10)
  { id: 'kernel/spawn-300', category: 'kernel', name: 'spawn-300', label: '连续启动 300 次 /bin/true', command: 'for i in $(seq 300); do /bin/true; done' },
  { id: 'kernel/fork-300', category: 'kernel', name: 'fork-300', label: '300 次子 shell fork', command: 'for i in $(seq 300); do ( : ); done' },
  { id: 'kernel/pipe-256m', category: 'kernel', name: 'pipe-256m', label: '256 MiB 管道吞吐', command: 'dd 256 MiB | cat | wc -c', throughputMiB: 256 },
  { id: 'kernel/write-256m', category: 'kernel', name: 'write-256m', label: '256 MiB 顺序写', command: 'dd 256 MiB > file', throughputMiB: 256 },
  {
    id: 'kernel/read-256m-4x',
    category: 'kernel',
    name: 'read-256m-4x',
    label: '256 MiB 文件顺序读 ×4（共 1 GiB）',
    command: 'cat file file file file | wc -c',
    throughputMiB: 1024,
    workloadVersion: 2,
    supersedes: 'kernel/read-256m',
  },
  {
    id: 'kernel/files-20000',
    category: 'kernel',
    name: 'files-20000',
    label: '创建 20,000 个小文件（10 目录 × 2,000）',
    command: '10 × (mkdir + 2000 small files + ls | wc -l)',
    workloadVersion: 2,
    supersedes: 'kernel/files-2000',
  },
  { id: 'kernel/stat-10000', category: 'kernel', name: 'stat-10000', label: 'stat 10,000 次', command: '5×2000 [ -f f$i ]（首个 2,000 文件目录）' },
  {
    id: 'kernel/rm-20000',
    category: 'kernel',
    name: 'rm-20000',
    label: '删除 20,000 个小文件',
    command: 'rm -r d1 … d10 (20000 files)',
    workloadVersion: 2,
    supersedes: 'kernel/rm-2000',
  },
  { id: 'kernel/read-lines', category: 'kernel', name: 'read-lines', label: '2 万行单字节管道读', command: 'seq 20000 | while read -r x; do :; done' },
  { id: 'kernel/bash-loop-100k', category: 'kernel', name: 'bash-loop-100k', label: 'bash 10 万次算术循环', command: 'while [ $i -lt 100000 ]; do i=$((i + 1)); done' },

  // 6. Python 3.14 (9)
  { id: 'python/py-start', category: 'python', name: 'py-start', label: '5× python3 -c pass', command: '5× python3 -c pass' },
  { id: 'python/py-start-site', category: 'python', name: 'py-start-site', label: '5× 导入常用标准库', command: '5× python3 -c "import json, re, sqlite3, decimal, datetime"' },
  { id: 'python/py-nbody', category: 'python', name: 'py-nbody', label: 'Python nbody', command: 'python3 bench.py nbody' },
  { id: 'python/py-fannkuch', category: 'python', name: 'py-fannkuch', label: 'Python fannkuch', command: 'python3 bench.py fannkuch' },
  { id: 'python/py-json', category: 'python', name: 'py-json', label: 'Python JSON 编解码', command: 'python3 bench.py json' },
  { id: 'python/py-regex', category: 'python', name: 'py-regex', label: 'Python 正则匹配替换', command: 'python3 bench.py regex' },
  { id: 'python/py-words', category: 'python', name: 'py-words', label: 'Python 词频统计', command: 'python3 bench.py words' },
  { id: 'python/py-sqlite', category: 'python', name: 'py-sqlite', label: 'Python 内置 SQLite', command: 'python3 bench.py sqlite' },
  { id: 'python/py-bigint', category: 'python', name: 'py-bigint', label: 'Python 大整数运算', command: 'python3 bench.py bigint' },

  // 7. Node.js & Frontend/TS Build (5, experimental)
  { id: 'nodejs/node-start', category: 'nodejs', name: 'node-start', label: '5× node -e 0', command: '5× node -e 0', experimental: true },
  { id: 'nodejs/node-require-100', category: 'nodejs', name: 'node-require-100', label: '5× 加载 100 模块树', command: '5× node tree/main.js (100 CJS modules)', experimental: true },
  { id: 'nodejs/node-cpu', category: 'nodejs', name: 'node-cpu', label: 'JS 素数 + JSON 计算', command: 'node cpu.js (primes < 3e6 + 3e5 JSON)', experimental: true },
  {
    id: 'nodejs/vite-build',
    category: 'nodejs',
    name: 'vite-build',
    label: 'Vite 8 / Rolldown 生产打包',
    command: 'node node_modules/vite/bin/vite.js build (tests/fixtures/vite, cssMinify: false)',
    experimental: true,
    note: '双侧使用同一锁死版本 tests/fixtures/vite（Rolldown Wasm 绑定、cssMinify: false），校验 dist/ 逐字节一致',
  },
  {
    id: 'nodejs/tsc-build',
    category: 'nodejs',
    name: 'tsc-build',
    label: 'TypeScript 6 多文件严格编译',
    command: 'node tsc.js -p tsconfig.json (24 模块 strict + declaration)',
    experimental: true,
    note: '双侧使用同版 TypeScript 6.0.3 纯 JS 编译器，校验全部 .js 与 .d.ts 产出逐字节一致',
  },
];

export const WORKLOAD_MAP = Object.fromEntries(WORKLOADS.map((w) => [w.id, w]));

/** Workloads skipped on the experimental ARM64 translation track (with transparent reasons). */
export const ARM64_SKIPPED_WORKLOADS = [
  {
    id: 'tools/git-workflow-5x',
    category: 'tools',
    name: 'git-workflow-5x',
    reason: 'bench/prepare.sh 钉定包集合未包含 aarch64 git 及其依赖链，避免回退至盒内 Wasm git 造成口径混淆',
  },
];

/** ARM64-specific workload notes overriding x86_64/Wasm descriptions. */
export const ARM64_WORKLOAD_NOTES = {
  'kernels/nbody': '双侧运行同一份 zig cc 编译的静态 aarch64-linux-musl ELF',
  'kernels/fannkuch': '双侧运行同一份 zig cc 编译的静态 aarch64-linux-musl ELF',
  'kernels/sha256': '双侧运行同一份 zig cc 编译的静态 aarch64-linux-musl ELF',
  'kernels/trees': '双侧运行同一份 zig cc 编译的静态 aarch64-linux-musl ELF',
  'kernels/mandel': '双侧运行同一份 zig cc 编译的静态 aarch64-linux-musl ELF',
  'kernels/qsort': '双侧运行同一份 zig cc 编译的静态 aarch64-linux-musl ELF',
  'kernels/words': '双侧运行同一份 zig cc 编译的静态 aarch64-linux-musl ELF',
  'kernels/memops': '双侧运行同一份 zig cc 编译的静态 aarch64-linux-musl ELF',
};

/**
 * ARM64 lane showcase (part `showcase`, suite.sh ci-showcase): shows what the SHA crypto extension does for the
 * translation, paired with native like every item, but never ranked. stats.mjs takeShowcase() moves these entries
 * from `benchmarks` to the run JSON's own `showcase` field, and validateRunData() rejects them in `benchmarks`, so
 * no category summary, geometric mean, history metric or badge can count them.
 */
export const ARM64_SHOWCASE = [
  {
    id: 'showcase/sha256sum',
    category: 'showcase',
    name: 'sha256sum',
    label: 'sha256sum 256 MiB（SHA2 指令）',
    command: 'sha256sum < 256 MiB file',
    throughputMiB: 256,
    note: '同一份 Debian 13 arm64 sha256sum 经 OpenSSL 按 AT_HWCAP 选用 ARMv8 SHA2 指令；h5box 翻译器自 v0.11 上报 SHA1/SHA2',
  },
  {
    id: 'showcase/sha256sum-noext',
    category: 'showcase',
    name: 'sha256sum-noext',
    label: 'sha256sum 256 MiB（对照：不用 SHA 指令）',
    command: 'OPENSSL_armcap=0x1 sha256sum < 256 MiB file',
    throughputMiB: 256,
    note: 'OPENSSL_armcap=0x1 让两侧的 OpenSSL 只用 NEON、不用 SHA 指令，与上一行对照即 SHA 扩展的效果',
  },
];

export const ARM64_SHOWCASE_MAP = Object.fromEntries(ARM64_SHOWCASE.map((w) => [w.id, w]));

/**
 * Workloads that left the catalog, kept so old result JSON stays explainable: `to` names the id that replaced a
 * workload whose amount of work changed (new numbers are not comparable with the old ones); no `to` means retired.
 */
export const WORKLOAD_REVISIONS = {
  'tools/git-workflow': { to: 'tools/git-workflow-5x', reason: '单轮原生不足 100 ms 且受 racy-git 时钟影响总标 noisy，改为 5 轮并固定工作区时间' },
  'kernel/files-2000': { to: 'kernel/files-20000', reason: '单目录 2,000 文件不足 100 ms 总标 noisy，改为 10 个同规模目录' },
  'kernel/rm-2000': { to: 'kernel/rm-20000', reason: '原生仅 10–25 ms 总标 noisy，随 files-20000 删除 20,000 个文件' },
  'tools/sha256': { to: null, reason: '已下线：测的是原生 SHA 硬件指令有无，不反映 h5box 本身；纯软件哈希见 kernels/sha256' },
  'tools/sed': { to: 'tools/sed-3x', reason: '单次 h5box 侧在两次运行间可差一半、配对比值易标 noisy，改为同一文件连跑 3 遍' },
  'kernel/read-256m': { to: 'kernel/read-256m-4x', reason: '原生单次仅约 120 ms、配对比值波动大，改为同一文件连读 4 遍（共 1 GiB）' },
};
