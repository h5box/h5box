// Chinese / English text of the dashboard. The language comes from ?lang=en|zh, else the saved choice
// (localStorage), else the first zh or en entry of navigator.languages, else English.
//
//   t('key', { n: 3 })   text of a key in the current language; {n} placeholders are filled from vars
//   pick({ zh, en })     text of an inline two-language object (what new page blocks write)
//   dataText(s)          English for a Chinese string that comes from the result JSON (labels, notes)
//   extend({ key: { zh, en } })   adds keys from another module
//
// Static markup is translated through data-i18n (textContent), data-i18n-html (innerHTML) and
// data-i18n-title (title) attributes; see applyStatic().
//
// New page text is written in both languages. A block that keeps its text next to its code writes
// { zh: '…', en: '…' } objects and shows them with pick(obj); a block with many strings adds keys with
// extend({ 'myblock.title': { zh, en } }) and shows them with t('myblock.title'). Chinese strings that
// come from the result JSON go into DATA_EN below. The language button re-renders the whole page, so a
// block only has to read the language while it renders.

export const LANGS = ['zh', 'en'];
const STORAGE_KEY = 'h5box-bench-lang';

const DICT = {
  // Page shell (index.html)
  'page.title': { zh: 'h5box 公开性能基准 — 浏览器 vs 原生 Linux', en: 'h5box Public Benchmarks — Browser vs Native Linux' },
  'nav.brandTag': { zh: '公开性能基准', en: 'Public Benchmarks' },
  'nav.demo': { zh: '在线演示', en: 'Live Demo' },
  'nav.docs': { zh: '测试口径', en: 'Methodology' },
  'nav.theme': { zh: '主题', en: 'Theme' },
  'nav.themeTitle': { zh: '切换深浅色', en: 'Toggle theme' },
  // The language button names the language it switches to.
  'nav.lang': { zh: 'EN', en: '中文' },
  'nav.langTitle': { zh: 'Switch to English', en: '切换到中文' },
  'hero.title': { zh: 'h5box 公开性能基准', en: 'h5box Public Benchmarks' },
  'hero.subtitle': {
    zh: '主榜跑在 GitHub 免费公共跑机 <code>ubuntu-24.04</code>（Wasm 路径），另并行在免费 ARM 跑机 <code>ubuntu-24.04-arm</code> 实测实验性 ARM64 用户态翻译。\n              双侧均采用同机交替配对（AB/BA）对比原生 Linux（原生临时目录走 <code>/dev/shm</code> tmpfs）；每份原始 JSON 均附 Sigstore 透明日志证明，任何手改必被验出。',
    en: 'The main board runs on the free GitHub-hosted runner <code>ubuntu-24.04</code> (Wasm path); the experimental ARM64 user-mode translation is measured in parallel on the free ARM runner <code>ubuntu-24.04-arm</code>. Both are compared with native Linux on the same machine in alternating AB/BA pairs (native temp directories on <code>/dev/shm</code> tmpfs), and every raw JSON carries a Sigstore transparency-log attestation, so any hand edit is detected.',
  },
  'ctl.browser': { zh: '浏览器', en: 'Browser' },
  'ctl.run': { zh: '查看运行', en: 'Run' },
  'chart.title': { zh: '历史趋势曲线', en: 'History' },
  'chart.subtitle': {
    zh: '默认绘制“相当于原生的几成（%）”以抵消共享跑机换机波动；发版点以橙环高亮，不同点形对应不同 CPU 型号。',
    en: 'Plotted as a percentage of native speed by default, which cancels out the swings between shared runners; releases are ringed in orange, and each marker shape stands for one CPU model.',
  },
  'chart.series': { zh: '曲线指标', en: 'Series' },
  'chart.modePct': { zh: '相当于原生 (%)', en: '% of native' },
  'chart.modeMs': { zh: '绝对耗时 (ms)', en: 'Time (ms)' },
  'table.title': { zh: '完整对比表（7 大类）', en: 'Full comparison (7 categories)' },
  'table.desc': {
    zh: '主值为中位数（括号内为 P25–P75 四分位距）；点击任意行展开原始采样点、AB/BA 配对序与校验和。\n              离散度（IQR / 中位数）&gt; 15% 或宿主机 CPU steal &gt; 5% 标黄 <code>noisy</code>，绝不重跑刷分。',
    en: 'Values are medians (P25–P75 interquartile range in parentheses); click any row for the raw samples, AB/BA pairing order and checksum. A spread (IQR / median) &gt; 15% or host CPU steal &gt; 5% is flagged <code>noisy</code> in amber and never re-run for a better score.',
  },
  'table.filter': { zh: '筛选类别', en: 'Category' },
  'table.allCats': { zh: '全部 7 大类', en: 'All 7 categories' },
  'pill.exp': { zh: '实验性', en: 'Experimental' },
  'arm.title': { zh: 'ARM64 翻译（实验性）', en: 'ARM64 translation (experimental)' },
  'arm.subtitle': {
    zh: '在 GitHub 免费公共 ARM64 跑机（<code>ubuntu-24.04-arm</code>）上与主榜并行运行：Chromium 内以 <code>boot({ arm64: true })</code> 翻译执行 AArch64 Linux 程序，同机 AB/BA 交替配对对照原生运行同一批 aarch64 程序，并顺带在真实 ARM64 宿主上验证多线程内存序（<code>smp order</code>）。独立于默认 Wasm 主榜，失败不阻断主榜发布。',
    en: 'Runs in parallel with the main board on the free GitHub-hosted ARM64 runner (<code>ubuntu-24.04-arm</code>): Chromium runs AArch64 Linux programs through <code>boot({ arm64: true })</code> translation, paired AB/BA on the same machine with the same aarch64 programs run natively, and multi-threaded memory ordering is checked on a real ARM64 host as well (<code>smp order</code>). It is separate from the default Wasm board, and a failure here never blocks publishing the main board.',
  },
  'verify.title': { zh: '防篡改核验与零门槛复跑', en: 'Verify and reproduce' },
  'verify.desc': {
    zh: '原始 JSON 在基准 Job 内签发 Sigstore 构建来源证明后逐字节原样发布到 <code>gh-pages</code>；点击下方命令即可离线/在线核验。',
    en: 'Each raw JSON gets a Sigstore build provenance attestation inside the benchmark job and is published to <code>gh-pages</code> byte for byte; copy the commands below to verify it.',
  },
  'verify.step1': { zh: '1. 验证当前选中运行的 Sigstore 证明', en: '1. Verify the Sigstore attestation of the selected run' },
  'verify.step2': { zh: '2. Fork 或本机原样复跑', en: '2. Re-run it in a fork or locally' },
  'btn.copy': { zh: '复制', en: 'Copy' },
  'btn.copied': { zh: '已复制', en: 'Copied' },
  'notes.summary': {
    zh: '口径说明与已知限制（为何不含 WebKit、为何原生走 /dev/shm、Node.js 与 ARM64 翻译实验性标注）',
    en: 'Methodology notes and known limits (why no WebKit, why native uses /dev/shm, why Node.js and ARM64 translation are marked experimental)',
  },
  'notes.native': {
    zh: '<strong>仅对比同机原生 Linux</strong>：不包含任何第三方浏览器沙箱或云沙箱；每个浏览器在独立 VM 内与同机原生 Linux 做 AB/BA 交替配对。',
    en: '<strong>Compared with same-machine native Linux only</strong>: no third-party browser or cloud sandboxes; each browser runs in its own VM, paired AB/BA with native Linux on that machine.',
  },
  'notes.tmpfs': {
    zh: '<strong>内存盘对等</strong>：h5box 的 <code>/tmp</code> 为纯内存 <code>memfs</code>，因此原生对照临时目录强制设为 <code>/dev/shm</code>（Linux 内核 <code>tmpfs</code>），消除 Azure 虚拟 SSD 突发限流噪声。',
    en: '<strong>RAM disk on both sides</strong>: h5box&#39;s <code>/tmp</code> is an in-memory <code>memfs</code>, so the native temp directory is forced to <code>/dev/shm</code> (the kernel&#39;s <code>tmpfs</code>), which removes the burst throttling noise of Azure virtual SSDs.',
  },
  'notes.cli': {
    zh: '<strong>CLI 对齐</strong>：原生显式安装并调用 GNU <code>gawk</code>（避开 Ubuntu 默认 <code>mawk</code>）与 <code>zstd</code>。',
    en: '<strong>Same CLI tools</strong>: native installs and calls GNU <code>gawk</code> (not Ubuntu&#39;s default <code>mawk</code>) and <code>zstd</code>.',
  },
  'notes.nodejs': {
    zh: '<strong>实验性 Node.js（第 7 类）</strong>：盒内 <code>node.jsexe</code> 需显式开启 <code>jsExecutables: true</code>，运行在浏览器 JS 引擎而非 WebAssembly 沙箱内，默认关闭。',
    en: '<strong>Experimental Node.js (category 7)</strong>: the in-box <code>node.jsexe</code> needs <code>jsExecutables: true</code>, is off by default, and runs on the browser&#39;s JS engine rather than inside the WebAssembly sandbox.',
  },
  'notes.arm64': {
    zh: '<strong>实验性 ARM64 用户态翻译</strong>：默认关闭（需显式 <code>boot({ arm64: true })</code>），单独在免费公共 ARM 跑机 <code>ubuntu-24.04-arm</code> 上并行实测并与同机原生运行同一批 aarch64 程序对比，不混入默认 Wasm 主榜与 README 徽章；其结果 JSON 同样附 Sigstore 证明。',
    en: '<strong>Experimental ARM64 user-mode translation</strong>: off by default (needs <code>boot({ arm64: true })</code>); measured in parallel on the free ARM runner <code>ubuntu-24.04-arm</code> against the same aarch64 programs run natively on that machine, kept out of the default Wasm board and the README badges; its result JSON is Sigstore-attested too.',
  },
  'notes.webkit': {
    zh: '<strong>不含 WebKit 与软件 GPU</strong>：Linux Playwright WebKit 并非真 macOS/iOS Safari，且共享内存配额机制易触发多进程 OOM；公共跑机无物理 GPU，不测 SwiftShader 软件光栅帧率。',
    en: '<strong>No WebKit and no software GPU</strong>: Playwright&#39;s Linux WebKit is not real macOS/iOS Safari, and its shared-memory quotas easily trigger multi-process OOM; public runners have no physical GPU, so SwiftShader software-rasterized frame rates are not measured.',
  },
  'notes.matrix': {
    zh: '<strong>浏览器矩阵</strong>：Chromium 为主榜与 README 徽章；Firefox 在同规格跑机的独立并行任务中跑同一套负载、各自对照同机原生，可在页头“浏览器”下拉框切换，失败不影响 Chromium 发布。',
    en: '<strong>Browser matrix</strong>: Chromium drives the main board and the README badges; Firefox runs the same workloads in its own parallel job on an identical runner, against that runner&#39;s native Linux, and can be picked in the Browser menu at the top; a Firefox failure never holds back the Chromium results.',
  },
  'footer.initial': { zh: 'h5box · Apache-2.0 · 数据来自 <code>gh-pages</code>', en: 'h5box · Apache-2.0 · Data served from <code>gh-pages</code>' },
  'footer.meta': { zh: 'h5box · Apache-2.0 · 更新于 {date} · 共 {n} 次已验证运行', en: 'h5box · Apache-2.0 · Updated {date} · {n} verified run(s)' },

  // Dashboard (app.js)
  'cpu.unknown': { zh: '未知 CPU', en: 'Unknown CPU' },
  'kpi.kernels': { zh: '纯计算核 Wasm', en: 'Compute kernels (Wasm)' },
  'kpi.tools': { zh: 'CLI 与 Git', en: 'CLI & Git' },
  'kpi.kernel': { zh: '内核路径 I/O', en: 'Kernel paths & I/O' },
  'kpi.ratioSub': { zh: '原生速度的占比 · {slow}（{n} 项几何平均）', en: 'of native speed · {slow} (geometric mean of {n})' },
  'kpi.startup': { zh: '启动到 Shell', en: 'Boot to shell' },
  'kpi.startupSub': { zh: 'boot {cold}/{warm} ms · 冷流量 {kib} KiB', en: 'boot {cold}/{warm} ms · cold transfer {kib} KiB' },
  'kpi.desktop': { zh: '桌面首屏', en: 'Desktop first paint' },
  'kpi.desktopSub': { zh: '遮罩淡出 {cold}/{warm} ms · Range {c}/{w}', en: 'splash gone {cold}/{warm} ms · Range {c}/{w}' },
  'env.commit': { zh: '提交与触发', en: 'Commit & trigger' },
  'env.ci': { zh: 'CI 运行与耗时', en: 'CI run & duration' },
  'env.ciVal': { zh: 'Run {link} · {sec} s · 规模 {scale}', en: 'Run {link} · {sec} s · scale {scale}' },
  'env.runner': { zh: '跑机规格与 Steal', en: 'Runner & CPU steal' },
  'env.nativeRef': { zh: '原生基准参考分', en: 'Native reference' },
  'env.versions': { zh: '运行时版本', en: 'Runtime versions' },
  'env.apps': { zh: '程序包与结果摘要', en: 'App bundle & result digest' },
  'warn.smallScale': {
    zh: '当前为 <code>{scale}</code> 小规模验证数据，非完整生产基准。',
    en: 'This is <code>{scale}</code> small-scale validation data, not a full benchmark.',
  },
  'warn.steal': {
    zh: '本次宿主机 CPU steal 为 {pct}%（> 5%），结果已整体标黄 noisy。',
    en: 'Host CPU steal was {pct}% in this run (> 5%), so every result is flagged noisy.',
  },
  'warn.browserFailed': { zh: '{br} 在本次运行未产出数据（状态：{status}）{log}。', en: '{br} produced no data in this run (status: {status}){log}.' },
  'warn.armFailed': {
    zh: '实验性 ARM64 并行任务在本次运行未产出数据（状态：{status}，不影响 x86 主榜）{log}。',
    en: 'The experimental ARM64 job produced no data in this run (status: {status}; the x86 board is unaffected){log}.',
  },
  'link.viewLog': { zh: '查看日志', en: 'view log' },
  'link.rawJson': { zh: '原始 JSON', en: 'Raw JSON' },
  'link.armJson': { zh: 'ARM64 原始 JSON', en: 'ARM64 raw JSON' },
  'link.actionsLog': { zh: 'Actions 日志', en: 'Actions log' },
  'series.catGroup': { zh: '分类几何平均（相对原生）', en: 'Category geometric mean (vs native)' },
  'series.catOpt': { zh: '{title}（几何平均）', en: '{title} (geometric mean)' },
  'series.startGroup': { zh: '启动与桌面（仅毫秒）', en: 'Boot & desktop (ms only)' },
  'series.cold': { zh: '{name} (冷启动)', en: '{name} (cold)' },
  'series.itemGroup': { zh: '单项工作负载', en: 'Individual workloads' },
  'chart.empty': { zh: '暂无历史数据点', en: 'No history yet' },
  'chart.nativeSum': { zh: '原生合计 {ms} ms', en: 'native total {ms} ms' },
  'chart.native': { zh: '原生 {ms} ms ({pct})', en: 'native {ms} ms ({pct})' },
  'chart.line100': { zh: '100% 原生', en: '100% native' },
  'chart.tipClick': { zh: '点击切换详情表', en: 'Click to show this run below' },
  'chart.tipShift': { zh: ' · Shift+点击打开 CI 日志', en: ' · Shift+click opens the CI log' },
  'legend.release': { zh: '发版基线 (release)', en: 'Release' },
  'legend.noisy': { zh: 'noisy (IQR&gt;15% 或 steal&gt;5%)', en: 'noisy (IQR &gt; 15% or steal &gt; 5%)' },
  'table.geomean': { zh: '几何平均 {pct} ({slow})', en: 'geomean {pct} ({slow})' },
  'table.empty': { zh: '该筛选下无数据。', en: 'No data for this filter.' },
  'th.metric': { zh: '指标', en: 'Metric' },
  'th.median': { zh: '中位数 (ms)', en: 'Median (ms)' },
  'th.transfer': { zh: '网络传输', en: 'Network transfer' },
  'th.status': { zh: '状态', en: 'Status' },
  'th.workload': { zh: '工作负载', en: 'Workload' },
  'th.native': { zh: '原生 Linux (ms)', en: 'Native Linux (ms)' },
  'th.nativeArm': { zh: '原生 ARM64 (ms)', en: 'Native ARM64 (ms)' },
  'th.pct': { zh: '相当于原生 (%)', en: '% of native' },
  'th.slow': { zh: '倍数 (×)', en: 'Slowdown (×)' },
  'th.check': { zh: '校验 / 状态', en: 'Check / status' },
  'status.mismatch': { zh: '校验不符', en: 'checksum mismatch' },
  'status.match': { zh: '一致', en: 'match' },
  'd.command': { zh: '命令', en: 'Command' },
  'd.samples': { zh: '原始样本 (ms)', en: 'Raw samples (ms)' },
  'd.iqr': { zh: 'IQR / 中位数', en: 'IQR / median' },
  'd.range': { zh: '镜像 Range', en: 'Image Range' },
  'd.check': { zh: '校验和', en: 'Checksum' },
  'd.order': { zh: '配对顺序', en: 'Pairing order' },
  'd.ratios': { zh: '配对比值 (%)', en: 'Paired ratios (%)' },
  'd.h5Raw': { zh: 'h5box 原始 (ms)', en: 'h5box raw (ms)' },
  'd.nativeRaw': { zh: 'Native 原始 (ms)', en: 'Native raw (ms)' },
  'd.note': { zh: '说明：{text}', en: 'Note: {text}' },
  'mo.passAll': { zh: '✓ 全部通过（{rounds} 轮 · 0 禁止结果）', en: '✓ All passed ({rounds} rounds · 0 forbidden outcomes)' },
  'mo.failSome': {
    zh: '✗ 发现异常（{failed}/{rounds} 轮失败 · 禁止结果 {forb}）',
    en: '✗ Anomalies ({failed}/{rounds} rounds failed · {forb} forbidden outcomes)',
  },
  'mo.hostNode': { zh: 'Node 宿主', en: 'Node host' },
  'mo.interpreted': { zh: '解释（jit: false）', en: 'interpreted (jit: false)' },
  'mo.translated': { zh: '翻译（arm64: true）', en: 'translated (arm64: true)' },
  'mo.pass': { zh: '✓ 通过', en: '✓ Passed' },
  'mo.fail': { zh: '✗ 失败', en: '✗ Failed' },
  'mo.failLine': { zh: '{who} 第 {round} 轮：{msg}', en: '{who} round {round}: {msg}' },
  'mo.failSummary': { zh: '查看失败轮次记录（共 {n} 条）', en: 'Failed rounds ({n})' },
  'mo.title': { zh: '多线程内存序验证（<code>smp order</code>）', en: 'Multi-threaded memory order (<code>smp order</code>)' },
  'mo.desc': {
    zh: '每轮各 200,000 次 SB / SB+DMB / MP / MP+DMB + 4 线程 musl 自旋锁（期望 {spin}），真 ARM64 宿主实测',
    en: 'Each round: 200,000 runs each of SB / SB+DMB / MP / MP+DMB plus a 4-thread musl spinlock (expected {spin}), on a real ARM64 host',
  },
  'mo.thHost': { zh: '宿主 / 引擎', en: 'Host / engine' },
  'mo.thRounds': { zh: '通过轮数', en: 'Rounds passed' },
  'mo.thSb': { zh: 'SB 禁止', en: 'SB forbidden' },
  'mo.thSbDmb': { zh: 'SB+DMB 禁止', en: 'SB+DMB forbidden' },
  'mo.thMp': { zh: 'MP 禁止', en: 'MP forbidden' },
  'mo.thMpDmb': { zh: 'MP+DMB 禁止', en: 'MP+DMB forbidden' },
  'mo.thSpin': { zh: '自旋锁偏差', en: 'Spinlock mismatches' },
  'mo.thTime': { zh: '耗时', en: 'Time' },
  'mo.thResult': { zh: '结果', en: 'Result' },
  'mo.kpi': { zh: '多线程内存序', en: 'Multi-threaded memory order' },
  'mo.kpiValue': { zh: '{n} 禁止', en: '{n} forbidden' },
  'mo.kpiSub': { zh: '{rounds} 轮实测 · 失败 {failed} 轮（Node + Chromium）', en: '{rounds} rounds · {failed} failed (Node + Chromium)' },
  'arm.empty': { zh: '暂无 ARM64 工作负载条目。', en: 'No ARM64 workloads yet.' },
  'arm.noticeFailed': {
    zh: '本次运行（<code>#{run}</code>）的 ARM64 并行任务未产出数据（状态：<code>{status}</code>）{log}；不影响 x86 Wasm 主榜发布。',
    en: 'The ARM64 job of this run (<code>#{run}</code>) produced no data (status: <code>{status}</code>){log}; the x86 Wasm board is published regardless.',
  },
  'arm.viewActionsLog': { zh: '查看 Actions 日志', en: 'view the Actions log' },
  'arm.pillThis': { zh: '本次 {status}', en: 'this run: {status}' },
  'arm.fallback': {
    zh: ' 下方暂展示最近一次成功的 ARM64 实测（<code>#{run}</code>，{commit}）。',
    en: ' Below is the latest successful ARM64 run (<code>#{run}</code>, {commit}).',
  },
  'arm.noArmInRun': {
    zh: '当前选中的历史运行（<code>#{run}</code>）未含 ARM64 数据；下方展示最近一次 ARM64 实测（<code>#{latest}</code>，{commit}）。',
    en: 'The selected run (<code>#{run}</code>) has no ARM64 data; below is the latest ARM64 run (<code>#{latest}</code>, {commit}).',
  },
  'arm.noData': { zh: '暂无数据', en: 'No data' },
  'arm.emptyBody': {
    zh: '当前历史记录中尚无成功的 ARM64 翻译实测数据；当 <code>bench-arm64</code> 在免费公共 ARM64 跑机（<code>ubuntu-24.04-arm</code>）完成运行并发布后，将自动展示对 ARM 原生的占比/倍数、内存序验证结果与 Sigstore 证明。',
    en: 'No successful ARM64 translation run has been published yet. Once <code>bench-arm64</code> finishes on the free ARM64 runner (<code>ubuntu-24.04-arm</code>) and is published, this section shows the share of ARM native speed, the memory-order check and the Sigstore attestation.',
  },
  'arm.moPass': { zh: '✓ 内存序通过', en: '✓ Memory order passed' },
  'arm.moFail': { zh: '✗ 内存序异常', en: '✗ Memory-order anomaly' },
  'arm.kpiKernels': { zh: '纯计算核 ELF', en: 'Compute kernels (ELF)' },
  'arm.kpiTools': { zh: '常见 CLI', en: 'CLI tools' },
  'arm.kpiSub': { zh: 'ARM 原生占比 · {slow}（{n} 项几何平均）', en: 'of ARM native speed · {slow} (geometric mean of {n})' },
  'env.armRunner': { zh: 'ARM 跑机规格与 Steal', en: 'ARM runner & CPU steal' },
  'env.armNative': { zh: 'ARM 原生参考分与系统', en: 'ARM native reference & OS' },
  'env.armVersions': { zh: '运行时与工具版本', en: 'Runtime & tool versions' },
  'env.armCi': { zh: 'CI 耗时与核心摘要', en: 'CI duration & core digest' },
  'env.armJson': { zh: 'ARM64 结果 JSON 摘要', en: 'ARM64 result JSON digest' },
  'arm.skipped': { zh: '跳过的工作负载（共 {n} 项，不硬凑）：', en: 'Skipped workloads ({n}, left out rather than forced):' },
  'arm.verifyTitle': {
    zh: '验证 ARM64 结果 JSON 的 Sigstore 来源证明（Run #{run}）',
    en: 'Verify the Sigstore provenance attestation of the ARM64 result JSON (Run #{run})',
  },
  'arm.loadFailedPill': { zh: '加载失败', en: 'Load failed' },
  'arm.loadFailed': { zh: '未能加载 ARM64 运行数据（<code>{file}</code>）：{msg}', en: 'Could not load the ARM64 run data (<code>{file}</code>): {msg}' },
  'repro.fork': {
    zh: '# Fork 仓库后在 GitHub Actions 点击 "Public Benchmarks" -> "Run workflow"（零 Secret）',
    en: '# Fork the repository, then in GitHub Actions click "Public Benchmarks" -> "Run workflow" (no secrets needed)',
  },
  'repro.local': {
    zh: '# 或在本地 Linux（Node 22+、zig 0.14+、uv、gawk、zstd、Playwright）原样复跑：',
    en: '# Or re-run it unchanged on local Linux (Node 22+, zig 0.14+, uv, gawk, zstd, Playwright):',
  },
  'err.noRuns': { zh: '当前浏览器尚无已发布的基准记录。', en: 'No benchmark run has been published for this browser yet.' },
  'err.loadRun': { zh: '加载运行数据失败：{msg}', en: 'Could not load the run data: {msg}' },
  'err.history': { zh: '未能读取 <code>data/history.json</code>：{msg}', en: 'Could not read <code>data/history.json</code>: {msg}' },

  // Rows steadily faster than native (paired P25 > 100%; median > 102% for runs without P25). app.js shows
  // faster.<workload id> when present, else faster.generic.
  // Plain text (no markup): it is shown in a title attribute as well.
  'faster.tag': { zh: '为何快于原生？', en: 'Why faster than native?' },
  'faster.kernels/trees': {
    zh: 'binary-trees 反复申请、释放数以百万计只含两个指针的小节点。Wasm 版是 32 位程序，节点只有原生 64 位版的一半大；zig 给 wasm32-wasi 链接的是精简的 emmalloc，原生静态 musl 用的是偏重安全加固的 mallocng，小块分配与释放可能慢不少。同一个 .wasm 在本仓库的多运行时基准里换其他 WebAssembly 引擎也快于原生，可见差别主要来自两侧的分配器和指针宽度，而不是 h5box 本身更快。',
    en: "binary-trees allocates and frees millions of tiny nodes that hold just two pointers. The Wasm build is a 32-bit program, so each node is half the size of the native 64-bit one; zig also links the compact emmalloc into wasm32-wasi, while native static musl uses mallocng, which favors hardening and is likely much slower at small allocations. The same .wasm also beats native on other WebAssembly engines in the repository's cross-runtime suite, so the gap mostly comes from the two allocators and the pointer width, not from h5box itself being faster.",
  },
  'faster.kernels/memops': {
    zh: 'memops 在两块 32 MiB 缓冲区上反复做 memset、memcpy、memmove，主要考验内存带宽；两侧的 memcpy/memmove 都是 zig 自带的同一份通用实现（Wasm 版没开 bulk memory，用不到引擎的 memory.copy）。差别可能来自内存本身：八个核在同一进程里依次运行，Wasm 线性内存只增不减，memops 可以复用前面 sha256 等核已经用过的内存，而原生 musl 对大块内存每次重新 mmap，计时内要承担新页的缺页和清零。这一项随跑机 CPU 型号起伏很大，在有的型号上会低于原生。',
    en: "memops runs memset, memcpy and memmove over two 32 MiB buffers again and again, so it mostly measures memory bandwidth; both sides use the same generic memcpy/memmove from zig's own runtime library (the Wasm build has no bulk memory, so the engine's memory.copy is not used). The gap likely comes from memory itself: the eight kernels run one after another in one process, and Wasm linear memory only grows, so memops can reuse memory that earlier kernels such as sha256 already touched, while native musl maps each large buffer afresh with mmap and pays for page faults and zeroing inside the measured time. The result swings a lot with the runner's CPU model and falls below native on some of them.",
  },
  'faster.generic': {
    zh: '这一项 h5box 比同机原生快。常见原因是两侧所用 libc 或运行时的实现不同，或只是误差范围内的波动，而不是 WebAssembly 本身更快；这一项的具体原因还没有逐项查证。',
    en: 'h5box ran this item faster than native on the same machine. That usually comes from different libc or runtime implementations on the two sides, or from noise within the margin of error, not from WebAssembly itself being faster; the cause for this item has not been checked yet.',
  },
};

// English for the Chinese strings that the result JSON carries (bench/ci/workloads.mjs: labels, notes,
// commands, skip reasons). A string missing here is shown as is.
const DATA_EN = {
  // Category titles and descriptions (app.js CATEGORIES, ARM64_CATEGORIES)
  '1. 启动到 Shell': '1. Boot to shell',
  '浏览器内最小 boot() 就绪、首次 exec 与 dev.html 出提示符（冷/热）':
    'Minimal in-browser boot() until ready, first exec, and dev.html until the shell prompt (cold / warm)',
  '2. 桌面首屏': '2. Desktop first paint',
  '完整桌面镜像（含全部应用与 23 个 Python 包）冷/热首屏与 Range 请求':
    'Full desktop image (every app and 23 Python packages): cold / warm first paint and Range requests',
  '3. 纯计算核（Wasm / WASI）': '3. Compute kernels (Wasm / WASI)',
  'bench/c/kernels.c 同源码同版 zig cc 编译对比': 'bench/c/kernels.c, one source built by the same zig cc for both sides',
  '4. 常见 CLI 命令与 Git': '4. Common CLI commands & Git',
  '压缩、排序、gawk、sed、grep 与 400 文件 Git 工作流': 'Compression, sorting, gawk, sed, grep and a 400-file Git workflow',
  '5. 内核路径：进程、I/O 与管道': '5. Kernel paths: processes, I/O & pipes',
  '起进程、fork、256 MiB 管道/读写、小文件与单字节读（原生走 /dev/shm tmpfs）':
    'Process start, fork, 256 MiB through a pipe / written / read, small files and byte-by-byte reads (native on /dev/shm tmpfs)',
  '同版 CPython 3.14.10 启动与纯标准库 7 项基准': 'The same CPython 3.14.10: startup and 7 pure-stdlib workloads',
  '7. Node.js 与前端/TS 编译': '7. Node.js & front-end / TS builds',
  '实验性 jsExecutables: true，运行在浏览器 JS 引擎而非 Wasm 沙箱内':
    "Experimental jsExecutables: true; runs on the browser's JS engine, not inside the Wasm sandbox",
  '1. 纯计算核（静态 AArch64 ELF）': '1. Compute kernels (static AArch64 ELF)',
  'bench/c/kernels.c 同版 zig cc 编为静态 aarch64-linux-musl ELF，双侧运行同一份二进制':
    'bench/c/kernels.c built by the same zig cc as a static aarch64-linux-musl ELF; both sides run the same binary',
  '2. 常见 CLI 命令（AArch64）': '2. Common CLI commands (AArch64)',
  'Debian 13 arm64 钉 SHA 包（gzip/xz/zstd/sort/gawk/sed/grep，git-workflow-5x 跳过）':
    'SHA-pinned Debian 13 arm64 packages (gzip/xz/zstd/sort/gawk/sed/grep; git-workflow-5x skipped)',
  '3. 内核路径：进程、I/O 与管道（AArch64）': '3. Kernel paths: processes, I/O & pipes (AArch64)',
  'Debian 13 arm64 bash + coreutils（原生临时目录走 /dev/shm tmpfs）':
    'Debian 13 arm64 bash + coreutils (native temp directory on /dev/shm tmpfs)',
  '4. Python 3.14（AArch64）': '4. Python 3.14 (AArch64)',
  '同版 CPython 3.14 aarch64-gnu 启动与纯标准库 7 项基准': 'The same CPython 3.14 aarch64-gnu: startup and 7 pure-stdlib workloads',
  // Workload labels, notes and skip reasons (result JSON)
  'boot() ready (冷启动)': 'boot() ready (cold)',
  'boot() ready (热重载)': 'boot() ready (warm reload)',
  'boot() + 首次 exec (冷启动)': 'boot() + first exec (cold)',
  'boot() + 首次 exec (热重载)': 'boot() + first exec (warm reload)',
  'dev.html 到 shell 提示符 (冷启动)': 'dev.html to shell prompt (cold)',
  'dev.html 到 shell 提示符 (热重载)': 'dev.html to shell prompt (warm reload)',
  '桌面就绪 ready (冷启动)': 'Desktop ready (cold)',
  '桌面就绪 ready (热重载)': 'Desktop ready (warm reload)',
  '桌面遮罩淡出 (冷启动)': 'Desktop splash gone (cold)',
  '桌面遮罩淡出 (热重载)': 'Desktop splash gone (warm reload)',
  'nbody (双精度浮点)': 'nbody (double-precision float)',
  'fannkuch (整数排列与分支)': 'fannkuch (integer permutations & branches)',
  'sha256 (纯软件 64 MiB)': 'sha256 (software, 64 MiB)',
  'mandelbrot (双精度循环)': 'mandelbrot (double-precision loop)',
  'qsort (300 万 uint32)': 'qsort (3M uint32)',
  'words (24 MiB 哈希词频)': 'words (word count over 24 MiB, hash table)',
  'memops (32 MiB 块拷贝)': 'memops (32 MiB block copies)',
  'gzip 压缩解压 15 MB': 'gzip compress + decompress 15 MB',
  'xz -3 压缩解压 4 MB': 'xz -3 compress + decompress 4 MB',
  'zstd -3 压缩解压 15 MB': 'zstd -3 compress + decompress 15 MB',
  'sort -r 排序 200 万行': 'sort -r over 2M lines',
  '原生 x86_64 可用 SHA-NI 硬件指令，WebAssembly 无对应硬件指令': 'Native x86_64 can use SHA-NI hardware instructions; WebAssembly has no equivalent',
  'x86_64 SHA-NI 硬件加速下 64 MiB 哈希可低于 50 ms': 'With x86_64 SHA-NI, hashing 64 MiB can take under 50 ms',
  'gawk 300 万次循环': 'gawk loop, 3M iterations',
  'gawk 200 万行字段累加': 'gawk field sum over 2M lines',
  'sed 两次正则替换 15 MB': 'sed, two regex substitutions over 15 MB',
  'sed 两次正则替换 15 MB ×3': 'sed, two regex substitutions over 15 MB, ×3',
  'grep -E ×5 扫描 15 MB': 'grep -E ×5 over 15 MB',
  '400 文件 5 提交确定性仓：git status --short ×20 + diff --stat + log -5':
    'Deterministic repo, 400 files and 5 commits: git status --short ×20 + diff --stat + log -5',
  '400 文件 5 提交确定性仓（工作区回拨时间并刷新索引）：5 × (git status --short ×20 + diff --stat + log -5)':
    'Deterministic repo, 400 files and 5 commits (work tree times reset, index refreshed): 5 × (git status --short ×20 + diff --stat + log -5)',
  '连续启动 300 次 /bin/true': 'Start /bin/true 300 times',
  '300 次子 shell fork': '300 subshell forks',
  '256 MiB 管道吞吐': '256 MiB pipe throughput',
  '256 MiB 顺序写': '256 MiB sequential write',
  '256 MiB 顺序读': '256 MiB sequential read',
  '256 MiB 文件顺序读 ×4（共 1 GiB）': 'Sequential read of a 256 MiB file ×4 (1 GiB in all)',
  '创建 2,000 个小文件': 'Create 2,000 small files',
  '创建 20,000 个小文件（10 目录 × 2,000）': 'Create 20,000 small files (10 directories × 2,000)',
  'stat 10,000 次': 'stat 10,000 times',
  '5×2000 [ -f f$i ]（首个 2,000 文件目录）': '5×2000 [ -f f$i ] (in the first 2,000-file directory)',
  '删除 20,000 个小文件': 'Delete 20,000 small files',
  '删除 2,000 个小文件': 'Delete 2,000 small files',
  '清理 files-2000 创建的同批 2,000 个文件，Linux tmpfs 下通常仅 10–25 ms':
    'Removes the 2,000 files that files-2000 created; on Linux tmpfs this usually takes only 10–25 ms',
  '2 万行单字节管道读': 'Read 20k lines from a pipe byte by byte',
  'bash 10 万次算术循环': 'bash arithmetic loop, 100k iterations',
  '5× 导入常用标准库': '5× import common stdlib modules',
  'Python JSON 编解码': 'Python JSON encode/decode',
  'Python 正则匹配替换': 'Python regex match & replace',
  'Python 词频统计': 'Python word count',
  'Python 内置 SQLite': 'Python built-in SQLite',
  'Python 大整数运算': 'Python big-integer arithmetic',
  '5× 加载 100 模块树': '5× load a 100-module tree',
  'JS 素数 + JSON 计算': 'JS primes + JSON',
  'Vite 8 / Rolldown 生产打包': 'Vite 8 / Rolldown production build',
  '双侧使用同一锁死版本 tests/fixtures/vite（Rolldown Wasm 绑定、cssMinify: false），校验 dist/ 逐字节一致':
    'Both sides use the same locked tests/fixtures/vite (Rolldown Wasm binding, cssMinify: false); dist/ is compared byte for byte',
  'TypeScript 6 多文件严格编译': 'TypeScript 6 multi-file strict build',
  'node tsc.js -p tsconfig.json (24 模块 strict + declaration)': 'node tsc.js -p tsconfig.json (24 modules, strict + declaration)',
  '双侧使用同版 TypeScript 6.0.3 纯 JS 编译器，校验全部 .js 与 .d.ts 产出逐字节一致':
    'Both sides use the same pure-JS TypeScript 6.0.3 compiler; every emitted .js and .d.ts is compared byte for byte',
  'bench/prepare.sh 钉定包集合未包含 aarch64 git 及其依赖链，避免回退至盒内 Wasm git 造成口径混淆':
    'The package set pinned by bench/prepare.sh has no aarch64 git or its dependencies; falling back to the in-box Wasm git would mix up what is measured',
  '原生 ARM64 可用 ARMv8 Crypto (SHA2) 硬件指令，h5box ARM64 翻译器限定 ARMv8.0 不暴露加密扩展':
    'Native ARM64 can use the ARMv8 Crypto (SHA2) instructions; the h5box ARM64 translator targets ARMv8.0 and does not expose the crypto extension',
  '双侧运行同一份 zig cc 编译的静态 aarch64-linux-musl ELF': 'Both sides run the same static aarch64-linux-musl ELF built by zig cc',
  // ARM64 showcase (result JSON `showcase`)
  'sha256sum 256 MiB（SHA2 指令）': 'sha256sum 256 MiB (SHA2 instructions)',
  'sha256sum 256 MiB（对照：不用 SHA 指令）': 'sha256sum 256 MiB (control: no SHA instructions)',
  '同一份 Debian 13 arm64 sha256sum 经 OpenSSL 按 AT_HWCAP 选用 ARMv8 SHA2 指令；h5box 翻译器自 v0.11 上报 SHA1/SHA2':
    'The same Debian 13 arm64 sha256sum; OpenSSL picks the ARMv8 SHA2 instructions from AT_HWCAP, and the h5box translator reports SHA1/SHA2 since v0.11',
  'OPENSSL_armcap=0x1 让两侧的 OpenSSL 只用 NEON、不用 SHA 指令，与上一行对照即 SHA 扩展的效果':
    'OPENSSL_armcap=0x1 keeps OpenSSL on both sides to NEON without the SHA instructions; set against the row above, this is what the SHA extension does',
};
// The result JSON's few English defaults, in Chinese.
const DATA_ZH = {
  'native median < 50 ms on this host': '本机原生中位数 < 50 ms',
};

function langOf(value) {
  const v = String(value ?? '').toLowerCase();
  return v.startsWith('zh') ? 'zh' : v.startsWith('en') ? 'en' : null;
}

function storedLang() {
  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

/** ?lang= wins, then the saved choice, then whichever of zh / en comes first in the browser's languages. */
export function detectLang(search = location.search, stored = storedLang(), languages = navigator.languages) {
  const fromUrl = langOf(new URLSearchParams(search).get('lang'));
  if (fromUrl) return fromUrl;
  if (LANGS.includes(stored)) return stored;
  for (const l of languages ?? []) {
    const found = langOf(l);
    if (found) return found;
  }
  return 'en';
}

let lang = detectLang();

export function getLang() {
  return lang;
}

/** Switches and remembers the language; a ?lang= in the address is rewritten so a reload keeps it. */
export function setLang(next) {
  if (!LANGS.includes(next)) return;
  lang = next;
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {}
  const url = new URL(location.href);
  if (url.searchParams.has('lang')) {
    url.searchParams.set('lang', next);
    history.replaceState(history.state, '', url);
  }
}

export function has(key) {
  return Object.hasOwn(DICT, key);
}

export function t(key, vars) {
  const entry = DICT[key];
  const text = entry ? (entry[lang] ?? entry.zh) : key;
  return vars ? text.replace(/\{(\w+)\}/g, (m, k) => (Object.hasOwn(vars, k) ? String(vars[k]) : m)) : text;
}

export function pick(value) {
  if (value && typeof value === 'object') return value[lang] ?? value.zh ?? value.en ?? '';
  return value ?? '';
}

export function dataText(s) {
  if (!s) return s;
  return (lang === 'en' ? DATA_EN[s] : DATA_ZH[s]) ?? s;
}

export function extend(entries) {
  Object.assign(DICT, entries);
}

export function applyStatic(root = document) {
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  document.title = t('page.title');
  for (const el of root.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const el of root.querySelectorAll('[data-i18n-html]')) el.innerHTML = t(el.dataset.i18nHtml);
  for (const el of root.querySelectorAll('[data-i18n-title]')) el.title = t(el.dataset.i18nTitle);
}
