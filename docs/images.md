# 按清单打镜像

> 现状：`tools/mkrootfs.mjs`（CLI 与 Node API）按程序目录（release `h5box-apps-<版本>` 或仓库内 `demo/apps/`）打 `.h5img` 根文件系统镜像；完整选项、退出码与类型见 `node tools/mkrootfs.mjs --help`、`tools/mkrootfs.d.mts`、`tools/mkimage.d.mts`（`tools/` 不随 `dist/` 发布，在仓库检出内使用）。二进制格式与默认系统布局见 [architecture.md](architecture.md#根文件系统镜像) 与 [默认系统](architecture.md#默认系统)，层与完整性校验细节见 [snapshots.md](snapshots.md#格式与完整性)，程序包组件与许可见 [third-party-programs.md](third-party-programs.md)。

## 镜像的摘要

版本 3 镜像的**摘要**是文件开头到索引结束（头 + 存储形式索引）的 SHA-256；因头含 `indexOffset`/`dataOffset` 等偏移、索引含每块 SHA-256，嵌入方把摘要交给 `boot({ rootfsSha256, snapshotSha256 })` 或 `box.mountImage(url, { sha256 })` 后，box 读到的每个字节都可追溯到该值。`mkrootfs`、`mkimage` 与 `npm run build` 写出镜像时都会打印 `sha256 <64 位十六进制>`；事后校验用 `node tools/mkimage.mjs --check [--sha256 <摘要>] <镜像>`。

- **脱离仓库工具核对**：摘要覆盖字节数 `N` 为头偏移 16 与 24 两小端 u64（索引偏移与长度）之和（本工具写的镜像中 `N` 亦等于数据区起点）：
  ```sh
  N=$(od -An -tu8 --endian=little -j16 -N16 box.h5img | awk '{print $1 + $2}'); head -c "$N" box.h5img | sha256sum
  ```
- **信任根存放约束**：摘要收 64 位十六进制（大小写均可，余报 `EINVAL`），须写在嵌入方代码、嵌入方后端或异源 frame 的嵌入页存储里，**绝不要存在 box 所在源上**（同源 JS 可将摘要与缓存/镜像一并替换）。
- **版本边界**：仅版本 3 的块表带 SHA-256，对旧版 v1/v2（CRC-32）镜像传摘要拒收（摘要不符先报 `EIO`，摘要匹配但非 v3 时报 `EINVAL`，须用现行工具重打）；反之 v0.1.0 的 box 读不了 v3 镜像（`unsupported version 3`），镜像与 `dist/` 须同步升级。详细校验与缓存策略见 [snapshots.md](snapshots.md#格式与完整性)。

## 程序选择、依赖与取舍

完整依赖与过滤表见 `tools/mkrootfs.mjs` 的 `NEEDS`、`WANTS`、`NAMED_ONLY`、`CLI_ALIASES`。读代码容易忽略的规则与设计取舍：

- **为什么按文件基名、不用 `tools/userland.mjs` 登记表做名字**：`ON_DEMAND` 登记表只管按需 GNU 工具与多命令映射，不含 `git`、`python3`、`node`；直接用目录里 `.wasm`/`.jsexe`/`.tar.gz`/`.crt` 文件去扩展名对所有程序统一（`node-native.wasmlib` 仅是构建 `node.jsexe` 的输入、不算程序）。`node.jsexe` 同目录若有 `node-amaro.js`（约 3.7 MB）会自动进 `/usr/lib/h5box/`（不在 `require` 路径上，不跑 `.ts` 不下载，缺失仅直接跑 `.ts` 报 `ERR_NO_TYPESCRIPT`）。
- **易踩坑：不传 `--programs` 并非装入整个目录**：未传 `--programs` 时 `appFiles()` 自动排除全部 `NAMED_ONLY` 文件（`foot`、`foot-data`、各图形/GL/WebGPU 示例［`sdl3-demo` 不在其中］、`wl-copy`/`wl-paste`、7 款办公/创作程序、CJK 与办公字体层），开发者镜像 `demo/rootfs.h5img` 如此。要装齐目录内全部可用程序须在 Node 侧传 `programs: allPrograms(appsDir)`（`scripts/build.mjs` 构建 `demo/desktop.h5img` 用法）。
- **易踩坑：`--apps` 指向不存在目录时静默退回最小镜像**：未传 `--programs`/`--wheels` 时，`appFiles()` 将不存在的 `appsDir` 按空目录处理、**退出码 0 且不警告**（与 `--extra` 缺目录直接退出码 2 相反，`--help` 未提），拼错路径极易无声打出缺程序的镜像。
- **缺依赖时的分档处理**：
  - 缺 `NEEDS`（`npm→node`、`python3↔python3-lib`、`git-remote-http→git`、`foot→foot-data`、`fonts-office→foot-data`）：全目录扫描时略去并警告，被 `--programs` 明确点名时直接报错退出码 1；
  - 缺 `WANTS`（`git`/`curl`/`python3`/`node`→`ca-certificates`，`git→git-remote-http`，`file→file-magic`，`tput→terminfo`，办公/创作程序→字体层）：照装并警告。无 `ca-certificates` 只影响经网关或直连的 HTTPS 验签（fetch 网络自带本次启动的 CA，不受影响）；无 `git-remote-http` 时 HTTPS 克隆报 `'remote-https' is not a git command`（ssh 仓库未实测）；
  - 不自动带上的须按需显式点名：`busybox` 或 `bash`（都缺且选入镜像的程序文件非空时警告：`/bin/sh` 退回 toolbox 小 shell，agent 的 `ShellSession` 起不来，npm 仅能跑极简脚本）、`tlsproxy`（仅 fetch 网络 HTTPS 需，[fetch-network.md](fetch-network.md)）、`tzdata`、`wl-copy`/`wl-paste`（用前须启用显示，[display.md](display.md#剪贴板)）。
- **7 款合一办公/创作程序与 `fonts-office → foot-data` 取舍**（分流与控制通道见 [craft-onebin.md](craft-onebin.md)）：
  - `wordcraft`、`gridcraft`、`deckcraft`、`pdfcraft`、`modeling`、`cadcraft`、`photocraft` 在合一程序包中点名 `<app>` 或 `<app>-cli` 均装 `<app>.wasm` 并建 `/usr/bin/<app>-cli -> <app>`（旧包中存在独立 `wordcraft-cli.wasm`/`gridcraft-cli.wasm` 时按独立文件安装）。
  - **`fonts-office` 保留 `NEEDS foot-data` 的原因**：层内 `conf.d` 与缓存只有在 `foot-data` 的 `/etc/fonts/fonts.conf` 下才有用（只需配置与字体，**不**安装 `foot.wasm`）；若把该依赖改挪到 WordCraft 上，缺 `foot-data` 的目录打 WordCraft 镜像会多出无用的 `fonts-office`（原本随警告一起略去）。因此不挪，代价是直接读字体文件、不用 fontconfig 的 `gridcraft`/`deckcraft`/`pdfcraft`/`cadcraft`/`photocraft` 镜像都会间接多带 **410 KB** 的 `foot-data`；**`modeling` 例外**，它只想要 `fonts-noto-sans-sc`，不带 `fonts-office` 与 `foot-data`。
- **最小镜像量级参考**：无 `--apps`（自带 toolbox、内核测试与 ARM64 示例）为 150 项、内容 1,455 KiB → 镜像 423 KiB（现行主干实测）；旧基线程序目录 + v3 块表（Node v26.13.1 / npm 11.20.0）下 `--programs node,npm`（自动带 `ca-certificates`、`node-amaro.js`）为 2,795 项、内容 22.8 MiB → 镜像 5.8 MiB（6,054,382 B），打包约 2 s，加 `busybox` 后 3,112 项、25.0 MiB → 6.6 MiB（6,880,093 B）。运行 `node`/`npm` 须 `boot({ jsExecutables: true })`。

## 桌面条目与图标

与程序同名的 `<名>.desktop`、`<名>.svg`、`<名>.png` 不在程序名表里，随对应程序按相同过滤规则入镜（`NAMED_ONLY` 程序的条目同样仅点名时带上），具体路径映射见 `tools/mkrootfs.mjs` `desktopEntries`（非正方形 PNG 进 `/usr/share/pixmaps/`；非 `NoDisplay=true` 自动在 `/etc/skel/Desktop/` 建链接，原由见 [desktop.md](desktop.md#默认的桌面图标)）。

- **来源与演示镜像差异**：程序包内的条目与图标由 `node tools/toolchain/desktop.mjs <程序目录>` 放入，全部取自仓库 `tools/toolchain/desktop/` 下项目自有 Apache-2.0 文件（`foot` 不用上游 `.desktop` 与 CC BY-SA 图标；有专属 `<名>.svg` 的办公/创作程序用各自图标，其余用通用 `app.svg`）。开发者镜像 `demo/rootfs.h5img` 排除 `NAMED_ONLY`，故仅含 `sdl3-demo`；桌面镜像 `demo/desktop.h5img` 经 `allPrograms()` 装入全部程序条目与图标。
- **反向域名 ID、多尺寸图标与嵌入方条目**：不叫 `<名>.desktop` 或需多尺寸图标的程序放进解在 `/` 的 `.tar.gz` 数据包；嵌入方自有条目与默认桌面图标用 `--extra` 放 `/usr/share/applications`、`/usr/share/icons/hicolor/…` 与 `/etc/skel/Desktop`（合并进系统条目）。

## 启动要读的排最前

数据区默认按树序排列（目录文件先于子目录，`/bin` 靠前使 `HEAD_PROBE = 256 KiB` 首读顺带带回 shell 开头）。`--first <路径>`（Node 侧 `first: [...]`）把指定路径置顶并在索引写入 `warm` 字节数；挂载后内核对首读截断的部分**立即**后台预取、上限 **`MAX_WARM = 4 MiB`**（`src/kernel/fs/imagefs.ts`），不拖慢 `boot()`。路径不在镜像中时，`buildImage` 直接抛错，而 `mkrootfs`/`buildRootfs` 仅警告并略过（因程序目录未必含该可选程序的条目）；从 `buildRootfs` 切到手拼条目路线时须自行过滤缺失路径。旧内核忽略 `warm` 键照常可读（仅不预取）；`exportSnapshot()` 布局不受此影响。

- **演示桌面镜像实测与现状**（`scripts/build.mjs` `DESKTOP_FIRST` 置顶 `/usr/share/applications` 与 `/usr/share/icons/hicolor`）：旧版仅含少量桌面程序、索引较小时，将约 4.5 KB 启动数据（原在镜像里相隔很远的两段压缩块 132,631 B 与 45,343 B）并入首读，消去 `boot()` 后 2 次往返；现行全量 `demo/desktop.h5img`（`apps-sc3l-dnd` 基线，装全程序与 23 个 wheel）索引增至 228,829 B，含 `DESKTOP_FIRST` 的数据区首个压缩块超出 256 KiB 首读 53,878 B，由 `warm` 立即预取多发 1 次请求（冷热启动往返实测见 [desktop.md](desktop.md#启动时的请求)）。嵌入方选路径前先观察启动期 Range 日志与 `readDirectory`。

## 可复现

条目按路径排序、不带宿主路径与属主，同输入、同 zlib 版本得到逐字节相同镜像与摘要；`--programs` 挑出的结果与只放同样文件的独立目录逐字节一致，使换少数程序时浏览器按块缓存仍能命中未变块。

- **为什么默认时间是 `IMAGE_EPOCH = 946684800`（2000-01-01 00:00:00 UTC）而非 0 或 1980-01-01**（`tools/image-epoch.mjs`）：Python `zipfile` 拒绝 1980 年前文件（且按本地时区算年份，西半球 1980-01-01 仍算 1979 年），置 0 会令盒内 Python 无法把标准库文件打进 zip。
- **改 `$SOURCE_DATE_EPOCH` 的副作用**：`foot-data`、`fonts-noto-sans-sc`、`fonts-office` 的预建 fontconfig 缓存都按 `IMAGE_EPOCH` 目录时间生成；改镜像时间会使三者缓存全部失效，fontconfig 退回盒内重扫并写 `/var/cache/fontconfig`（代价未量）。

## Python 包

程序目录 `wheels/` 下的 `.whl` 不自动进镜像；`--wheels <名,…>`（须配 `--apps`，用 `--programs` 时自动带上 `python3`）经 `tools/wheels.mjs` 按 pip 规则装入 `/usr/lib/python3.14/site-packages`（含 `INSTALLER=mkrootfs`、`RECORD`，盒内 `pip list`/`install`/`uninstall` 均识别）。23 个预编译包详情、unchecked-hash `.pyc` 机制、单进程 255 库上限与各包导入耗时见 [dynamic-loading.md](dynamic-loading.md) 与 [third-party-programs.md](third-party-programs.md)。

- **依赖拉取、构建期门禁与坑**：
  - 满足盒内环境标记的 `Requires-Dist` 若在 `wheels/` 中会递归自动安装（不写 `REQUESTED`），例如 `--wheels pandas` 自动带 `numpy`、`python-dateutil`、`six`，`--wheels matplotlib` 自动带齐 10 个依赖，`--wheels pydantic` 自动带齐 `pydantic-core`、`annotated-types`、`typing-extensions`、`typing-inspection`；`wheels/` 里也没有的才警告。
  - 打包期 `mkrootfs --wheels` 经 `tools/wheels.mjs check`（`checkWheel`）拦下单包问题（未预处理 `.so`、非法标签、坏 `RECORD`、非 unchecked-hash `.pyc`），并由 `wheelEntries` 拦下缺 Python、同名无/多 wheel、重复安装与文件冲突（均退出码 1），不留到盒内 `import` 才失败。不带 `.pyc` 的 wheel（如 `PYC=no` 编出或直接取自 PyPI 的纯 Python wheel）照常安装，但首次 `import` 会由盒内 Python 写 `.pyc` 进可写层（计入内存文件额度，导出快照或持久化时会随之膨胀；如 `numpy` 约 2 MB / 89 文件、`pydantic` 46 文件）。
  - 用 `--programs` 挑程序并装 `pandas` 时，**须显式把 `tzdata` 写进 `--programs`**（`pandas` 与 `python-dateutil` 读 `/usr/share/zoneinfo`，不装 `tzdata` wheel；`tzdata.tar.gz` 以 `zic -b fat` 编译，`dateutil` `tz.gettz()` 2038 起退回全年标准时间，标准库 `zoneinfo` 无此限，见 [dynamic-loading.md](dynamic-loading.md)）。
  - 256 格登记表的 `python3.wasm`（单进程上限 255 库）须配 v0.4.0+ `dist/`，旧 `dist/` 会报 `dynamic loading is not set up in this program`。
- **matplotlib 字体缓存的构建约束与代价**：
  - 装了 matplotlib（含作为依赖带入）时，`mkrootfs` 在 `--extra` 之后用镜像自己的 python3 在 Node 内核里以 `PYTHONHASHSEED=0`（防 set 无序破坏可复现）生成 `/root/.cache/matplotlib/fontlist-v3.11.0.json`（仅自带字体时 26,961 B）；生成失败仅警告并照常打镜像（降级回盒内首建）。代价（演示程序 + `--wheels matplotlib`，本机）：打包 19.8 s → 25.6 s，镜像多 36,313 B（72,945,919 → 72,982,232 B；旧快照多 3 项，现行镜像已含 `/root/.cache/ms-playwright`，实际只增 `/root/.cache/matplotlib` 与缓存文件 2 项）；导入提速与省流量（Node 4.20–4.58 → 3.14–3.43 s，浏览器 128→116 请求、17.28→14.42 MiB）见 [dynamic-loading.md](dynamic-loading.md)。
  - **不命中条件**：`HOME` 非 `/root` 或设了 `MPLCONFIGDIR` / `XDG_CACHE_HOME` 时退回盒内首次自建（Node 约 1 s）；缓存做好后新增的字体（盒内安装、运行期挂层、手拼时放 `fontCacheEntries()` 之后）matplotlib 只看版本号不会重扫，须调用 `matplotlib.font_manager.fontManager.addfont(<路径>)` 或删缓存重建。

**各 wheel 对镜像大小的增量**（压缩后镜像字节与条目数，内容为解压字节；括号为不带 `.pyc` 的 wheel。前 7 行为 `apps-w15` 基线，`pillow`/`lxml` 三行与末 4 行为 `apps-d5` 基线［48,118,929 B、3,441 项；同基线 `numpy` 为 6,450,367 B，差 0.02%］；末 3 行 `python-dateutil`/`six` 带 `.pyc`，纯 Python 加 `.pyc` 前 matplotlib 连 10 依赖多 21,996,441 B / 2,870 项）：

| `--wheels` | 镜像多（B） | 条目多 | 内容多（B） |
| --- | ---: | ---: | ---: |
| `regex` | 351,364（261,021） | 20（16） | 1,479,818（1,227,732） |
| `markupsafe` | 21,675（14,781） | 19（16） | 56,608（27,138） |
| `pyyaml` | 208,013（121,077） | 50（30） | 763,241（500,503） |
| `numpy` | 6,451,384（4,988,314） | 1,242（1,044） | 24,812,604（20,785,947） |
| 以上四个 | 7,032,992（5,377,663） | 1,331（1,106） | 27,112,271 |
| `numpy`、`pandas`、`python-dateutil`、`six` | 18,752,020（13,423,669） | 3,353（2,807） | 75,210,303（60,603,773） |
| 以上七个 | 19,304,923（13,815,649） | 3,442（2,869） | 77,509,970 |
| `pillow` | 1,822,679（1,186,204） | 220（122） | 5,369,667（3,740,153） |
| `lxml` | 1,778,275（1,626,725） | 138（109） | 6,151,201（5,806,016） |
| `pillow`、`lxml` | 3,588,887 | 358 | 11,520,868 |
| `jiter`（Rust） | 196,029 | 15 | 601,284 |
| `pydantic` 一族 5 包（含 `pydantic-core` Rust；纯 Python 4 包不带 `.pyc`） | 2,038,244 | 178 | 7,469,302 |
| `pydantic` 一族 5 包（纯 Python 4 包带 `.pyc`） | 3,008,734 | 295 | 10,017,575 |
| `matplotlib` 连同 10 依赖 | 24,826,894 | 3,323 | 78,192,184 |
| 其中 `numpy`、`pillow`、`kiwisolver`、`contourpy`、`python-dateutil`、`six` | 9,177,211 | 1,594 | 33,156,333 |
| 其中 `cycler`、`fonttools`、`packaging`、`pyparsing` | 4,061,688（1,348,370） | 910（480） | 12,951,233（5,911,540） |

- **按需下载实测**（`tests/e2e/steps/46-wheels.mjs`，Chromium）：未 `import` 的包零流量，索引略增（四包 60,993 → 77,662 B）仍在 256 KiB 首读内，启动到 shell 均维持 2 请求、0.88–0.95 MiB（同无包镜像）。`python3 -c pass` 后首次 `import`：不带 `.pyc` 时 `numpy` 45 请求 / 5.03 MiB、`pandas` 115 请求 / 11.25 MiB、`pydantic` 含模型 33 请求 / 4.20 MiB；带 `.pyc` 后读 `.pyc` 不读 `.py`，首次略增（本机 Chromium：`numpy` 47 请求 / 5.49 MiB、`pandas` 136 请求 / 14.14 MiB；工作站：`pydantic` 含模型 36 请求 / 4.69 MiB）。

## 放自己的文件

支持两种官方做法，同输入下可逐字节一致（细节与签名见 `tools/mkrootfs.d.mts`、`tools/mkimage.d.mts`）：

1. **`--extra <目录>:<镜像路径>` / `buildRootfs({ extra })`**：冒号后路径必须写明（刻意不仿 `mkimage` 默认 `/`，防止目录文件摊在根下；放根下写 `:/`）。合并规则同 `cp -r`，后来的文件覆盖先前的，系统已有目录保留原权限、**新建目录取宿主权限**（`mktemp -d` 默认 `0700` 会挡住盒内非 root 进程，入镜前先 `chmod 755`）；替换系统文件/链接/目录逐条警告（退出码仍 0），属主一律 0、时间取镜像时间。
2. **手拼条目（`rootfsEntries` + `entriesFromDirectory` + `fontCacheEntries` + `writeImage`/`buildImage`）**：用于过滤、改权或动态生成文件，**三处易踩坑**：① `{ mtime }`（取 `imageSeconds() * 1000`）必须在 `entriesFromDirectory` 与 `writeImage` 两处都传，漏传则带入宿主时间破坏可复现与摘要；② 合并进系统已有目录时无替换警告且**目录权限改取宿主目录的**（仅宿主目录同为 `0755` 时与 `--extra` 逐字节相同）；③ `fontCacheEntries(entries)` 须放在追加完所有自定义文件（含字体）之后。

- **稳定签名契约**（`tools/mkrootfs.d.mts`、`tools/mkimage.d.mts` 注释明确指向本节）：`rootfsEntries`、`fontCacheEntries`、`appFiles`、`allPrograms`、`buildRootfs` 与 `entriesFromDirectory`、`splitDirSpec`、`buildImage`、`writeImage`（含 `first`/`level` 选项）的签名与条目写法不随意变更，变更须同步记在本节。

### Node 模块放哪里

实测条件：box 内 Node v26.13.1、`/etc/profile` 不设 `NODE_PATH`，覆盖纯 CJS、纯 ESM（`"type": "module"`）及真实 `yaml`/`diff`/`pako`，跨 `/opt/probe`、`/home/user/deep/er/dir`、`/root`、`/tmp`、`/` 验证（静态 `import` 与 `import()` 结果相同，`require` ESM 亦通）：

| 放在 | `require('名字')` | `import` / `import()` | 建议 |
| --- | --- | --- | --- |
| `/node_modules/<名>` | 任何目录找到 | 任何目录找到 | **推荐**（向上查找最后一站，项目自身 `node_modules` 优先） |
| `/usr/lib/node_modules/<名>` | 需设 `NODE_PATH`（`box.exec` `env` 或 `--extra` 放 `/etc/profile.d/*.sh`） | 找不到，设 `NODE_PATH` 也报 `ERR_MODULE_NOT_FOUND` | 仅限纯 CJS |
| `/usr/lib/node/<名>` | 找到 | box 内找到（h5box 特意为原生包替身加的兜底，原生 Node 不找） | **别放业务模块**（系统替身与 `webview-nodejs` 专用） |

### 字体

- **自定义字体（`--extra`）**：镜像不含 `fc-list`/`fc-cache`。matplotlib 只自带 DejaVu/STIX 等西文字体（缺中文画方框并警告 `Glyph … missing`），扫描 `/usr/share/fonts/`、`~/.fonts`、`~/.local/share/fonts`；经 `--extra` 放 `/usr/share/fonts/truetype/<名>`（Debian 布局）会被 `mkrootfs` 纳入预建缓存，设 `rcParams["font.family"] = ["<字体名>", "DejaVu Sans"]` 即可（缓存后新增须 `fontManager.addfont()`）。**fontconfig 暗坑**（`tools/toolchain/foot/fonts.conf`）：含 `foot-data` 的镜像已按 `IMAGE_EPOCH` 预建 `/usr/share/fonts` 缓存，若镜像仍用 `IMAGE_EPOCH`，直接放进 `/usr/share/fonts` 下的文件不会被 fontconfig 看到，给 fontconfig 客户端加字体须放 `/usr/local/share/fonts` 或 `~/.local/share/fonts`。
- **CJK 字体层（`fonts-noto-sans-sc`）**：`tools/toolchain/fonts-cjk.mjs` 由钉定 sha256 的 `18_NotoSansSC.zip` 生成 `fonts-noto-sans-sc.tar.gz`（现行 `IMAGE_EPOCH` 缓存版 **7,209,012 B**，`--image` 独立层 **7,244,793 B**；含 Noto Sans SC 2.004 常规体 8,331,336 B，覆 GB 18030 汉字与假名、**不含韩文**，粗体由 fontconfig 合成，`65-noto-sans-sc.conf` 接在 DejaVu Sans Mono 后回落）。两种用法：打镜像 `--programs …,fonts-noto-sans-sc`（自动进 matplotlib 缓存，配 `rcParams['font.family'] = ['Noto Sans SC', 'DejaVu Sans']`），或运行期 `box.mountImage(url, { sha256 })`（**仅对挂载后新启动的** `foot` 等 fontconfig 客户端生效，已打开进程不会自动重扫；且不在 matplotlib 镜像缓存内，用前需 `fontManager.addfont('/usr/share/fonts/noto-sans-sc/NotoSansSC-Regular.otf')`，该路未实测）。
  - **硬约束**：层目录时间必须为 `IMAGE_EPOCH`（`--mtime 946684800`）以命中预建缓存；优先用 `fonts-cjk.mjs --image`（自动滤除 `/` 条目，手工 `mkimage.mjs` 打包须确保目录 `0755`）；需带 `conf.d` 的 `foot-data.tar.gz`。按需挂载延迟（6–10 ms）与首字单请求拉取（~6.92 MB）见 [display.md](display.md#数字)。
- **文档字体层（`fonts-office`）**：`tools/toolchain/fonts-office.mjs` 从 `craft-fonts@26a79230` 生成 `fonts-office.tar.gz`（现行 **3,714,632 B**，5 族 20 字面 + 6 份 fontconfig 缓存，目录时间同要求 `IMAGE_EPOCH`），经 `65-office-fonts.conf` 映射度量兼容替代：`Calibri→Carlito`、`Cambria→Caladea`、`Arial→Liberation Sans`、`Times New Roman→Liberation Serif`、`Courier New→Liberation Mono`（卸层全回落 DejaVu Sans Mono；WordCraft 五字族 DOCX 实测缺字体提示 5 → 0）。依赖 `foot-data`（无须 `foot.wasm`）。
  - **WordCraft 首帧实测**（工作站，双镜像仅差办公字体层，同桌面程序与简中子集，每组反序 2 轮，修改光标重画前）：Chromium 153 装层 **2,532–2,754 ms** vs 不装 **2,366–2,566 ms**；Firefox 155 装层 **2,070–2,192 ms** vs 不装 **1,875–1,976 ms**。

**额外文件对启动下载的影响实测**：镜像 256 KiB 分块按需下载，未改动文件内容内存缓存受 `boot({ imageCacheBytes })`（默认 64 MiB，见 [limits.md](limits.md)）约束。Chromium + `scripts/serve.mjs`（`tests/e2e/image-bench.mjs`，空缓存起演示页到 shell 提示符，3 轮数字全同）：

| 镜像 | 条目 | 镜像大小 | 启动到 shell 下载 |
| --- | ---: | ---: | --- |
| `demo/apps` 演示镜像基线（非 `NAMED_ONLY`） | 6,126 | 50.6 MiB | 930.7 KiB（3 个 Range 请求） |
| 同上，追加 7.3 MiB（`yaml`/`diff`/`pako` 2.7 MiB 放 `/usr/lib/node_modules` + 两份各 2.4 MB 不可压缩字体） | 6,606 | 55.7 MiB | 936.3 KiB（3 请求；+5.7 KiB 全在索引，数据块请求均 140,705 B；字体读时才各下 ~2.3 MiB） |
