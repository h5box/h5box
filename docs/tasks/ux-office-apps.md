# 任务书：桌面启动的程序跟随桌面语言（含终端的名字与标题）；两个办公程序改名、换图标、去掉 Discord

> 2026-11-28 写，交给接手的人独立完成（不连工作站），两条道互不依赖，可两人同时做。做完主会话在工作站重编 wasm、出新程序包、
> 跑盒里的回归，把结论并进 [desktop.md](../desktop.md)、[toolchain-rust.md](../toolchain-rust.md) 与
> [third-party-programs.md](../third-party-programs.md)，删掉这份任务书与 `docs/ux/`。
>
> **进度**：道一（lang，含终端的名字与标题）已于 11-28 合入 `main`；余下道二（brand）。

## 已定（项目所有者 2026-11-28 定，照做，不改）

现象：桌面上双击 WordCraft、GridCraft，界面是英文；WordCraft 顶部标题栏与左侧（“文件”页的侧栏）各有一个 Discord；名字和图标是上游的。

1. **语言**：原因在 h5box。桌面跟随浏览器语言（`desktop.ts`：`options.lang || navigator.language || 'en'`），启动程序时环境却固定
   `LANG=C.UTF-8`，两个程序见到 `LANG=zh_CN.UTF-8` 才用中文。定为：从桌面启动的程序跟随桌面的语言；调用方显式给的 `env` 仍然优先；
   不经桌面的 `box.exec` 不变。
2. **名字**：中文界面“文档”“表格”，英文界面 Documents、Spreadsheets。只改看得见的名字（桌面条目、窗口标题、关于、界面里的品牌字样）；
   命令名、文件名、app_id、仓库文档里对组件的称呼（WordCraft、GridCraft）都不动。
3. **图标**：重做，原创。可沿用办公软件的通行惯例（蓝色的文档、绿色的表格，一套风格统一），不得用 Word、Excel、Office 等微软的名字，
   不得照搬或仿冒微软的图标；不用上游 `docs/brand/` 里的 ArtCraft 标志（上游 NOTICE 写明那是商标、不在开源许可之内）。
   图标是本项目自己的文件，放仓库里，Apache-2.0。
4. **Discord**：顶部和左侧边栏的都去掉；界面里其他指向上游社区的链接（官网、社区、反馈等）先列清单，“关于”里的去掉，别处的拿不准就列出来交回，不自己定。
5. **关于**：新名字、版本、一行来源“基于开源项目 WordCraft（或 GridCraft），MIT 或 Apache-2.0”、查看许可的入口；上游的版权与许可文本
   仍要看得到（随程序包附带的不动）。
6. **分工**：程序源码的改动以补丁进仓库（照现有补丁的放法与配方的挂法），在云端按原生 Linux 编出来验证并截图；进盒子的 wasm 重编、
   新程序包、盒里的回归由主会话在工作站做。
7. **终端也跟语言走**（同日追加，并进道一）：foot 的桌面条目 `Name=Terminal`、`Name[zh_CN]=终端`；命令名 foot 不动，foot 不重编。
   窗口的初始标题是当前语言下的名字，优先用桌面条目规范的 `%c`；程序自己用转义序列改标题是终端的正常行为，不锁。
8. **补定五条**（同日）：① 语言放在“显示”这一层：桌面页把语言报给内核一侧的显示，`launch()` 用它生成默认的 `LANG`，双击、agent、嵌入方
   直接调 `launch()` 走同一处，desktop.md“与双击环境一样”继续成立；次序是调用方的 `env` 最优先，其次显示的语言，都没有仍是 `C.UTF-8`；
   `box.exec` 不变。② GridCraft 的语言另出一个独立补丁：默认跟随系统语言，只有用户在设置里明确选过才存进 `ui.json`；已存过语言的旧家目录
   不迁移。③ 界面上不留任何 Discord 入口（功能区与按键提示里的一起去掉）。④ 许可清单跟着实际发出去的东西走（见道二“图标”）。
   ⑤ 上游源码地址写成不能点的纯文本，放在“许可”页；“关于”首屏只有新名字、版本、一行来源与许可入口，上游版权行留着。

许可事实（只引原文）：上游 `Cargo.toml` 写 `license = "MIT OR Apache-2.0"`；NOTICE 原文见 [gridcraft-explore.md](../gridcraft-explore.md)
第 56–65 行（WordCraft 的 NOTICE 同样有那段商标声明，以它的原文为准）。

## 先读

AGENTS.md；[desktop.md](../desktop.md) 的“语言”“环境”“桌面模式”“选项与样式”“agent 怎样用桌面”；[testing.md](../testing.md)“命令”与
“怎样加测试”；改名一道另读 toolchain-rust.md 的“ArtCraft 应用”与“GridCraft”两节、gridcraft-explore.md 第 1.2、4、6.2 节。

## 环境（全新云端容器）

1. 从最新 `main` 开分支；`npm install`；v0.6.0 release 的程序包放仓库根目录，照 README 解开：
   `tar -xzf h5box-apps-0.6.0.tar.gz -C demo --strip-components=1 h5box-apps-0.6.0/apps`；`npm run build`。
2. 单元 `node --import ./src/lite/just-bash-register.ts --test tests/unit/desktop.test.ts`；集成单文件
   `node --test --test-concurrency=1 tests/integration/desktop.test.ts`；`npm run typecheck`；浏览器单步
   `STEP_FILES=99-display-desktop.mjs npm run test:e2e`（要 Playwright 与无头 Chromium；Firefox 由主会话跑）。
3. 合入前 rebase 到最新 `main`，`npm run regress -- --plan` 看计划、`npm run regress`（affected），不跑 `full`。

---

## 道一：lang（分支 `ux/desktop-lang`）

**目标**：显示接着桌面（`attach(el, { desktop })`）时，经 `launch()` 起的程序（双击、启动器、agent 的 `desktop_manage launch`、嵌入方直接调）
都拿到与桌面语言对应的 `LANG`。**不做**：不改 `box.exec`/`box.run` 的默认环境（`src/api/h5box.ts:488`、`src/lite/box.ts:48`）；不改
`apps.ts` 的基础环境 `ENV`（`src/display/apps.ts:133`）；不改两个办公程序（GridCraft 的语言补丁在道二）；不设 `LC_ALL`、`LANGUAGE`。

**现状与原因**

| 位置 | 现在 |
| --- | --- |
| `src/display/desktop.ts:36-37`、`175` | 桌面的语言 `options.lang \|\| navigator.language \|\| 'en'`，只用于程序名、外壳文字、排序与时钟 |
| `src/display/desktop.ts:445` | 双击、启动器启动：`h.call('launch', id, options.env ? { env: options.env } : {})`，不带语言 |
| `src/display/apps.ts:133`、`538` | 基础环境 `LANG: 'C.UTF-8'`，合成次序 `{ ...ENV, ...显示的两个变量, ...launch 的 env }` |
| `src/display/desktop-entry.ts:72-91` | `locales()`：BCP 47 或 POSIX 取 `Name[zh_CN]` 的后缀；可复用它的解析思路 |
| `src/display/page.ts:127-130`、`376-381`、`416` | 页面先载外壳、再载桌面（这时桌面的选项与语言已定），最后 `start()` 把 `ScreenInit` 发给显示；`left` 就是这样在接上之前报的 |
| `src/display/screen.ts:236-246` | `ScreenInit`：`shell`（`ShellMetrics`）、`desktop?: boolean` 等；没有语言 |
| `src/display/display.ts:2533-2545`、`2561`、`698` | `attach(init)`：一个显示同时只接一个页面（已接着是 `EBUSY`），`detach` 清掉 `this.screen` |
| `src/display/display.ts:2884` | `new Apps(files, spawn, () => this.info().env, …)`：`launch()` 的第二层环境来自 `info().env` |
| `src/api/display.ts:133-137` | `enable()` 把 `info.env` 并进 `H5Box.env`，即 `box.exec` 的环境：**语言不能放进 `info().env`**，否则 `box.exec` 也变了 |
| 上游 WordCraft `crates/ui-egui/src/i18n.rs:309-317` | 先看 `WORDCRAFT_LANGUAGE`，再看 sys-locale（Unix 上 `LC_ALL`/`LC_MESSAGES`/`LANG`）；偏好 `language` 默认 `auto`（`prefs.rs:101-102`、`204`） |
| 上游 GridCraft `crates/ui-egui/src/i18n.rs:151-187`、`apps/gridcraft/src/main.rs:128-143` | 只看主语言子标签（任何 `zh*` 都是简体）；`~/.config/gridcraft/ui.json` 里存过的语言优先于 `LANG`，退出时会把当次的语言存进去（`99-display-gridcraft.mjs:310-312`） |

**已定的设计（本任务书定）**

- **取值放在显示这一层**（已定第 8 条①；读代码看这条路走得通）：
  1. 桌面暴露它定下的语言（`Desktop` 加 `lang()`，同 `left()`）；`page.ts:416` 的 `ScreenInit` 加 `lang?: string`（`screen.ts:236-246`），只在桌面模式给。
  2. 显示的 `attach()`（`display.ts:2533`）校验它（字符串、至多 64 个字符，否则 `EINVAL`），用 `posixLocale()` 算出 `LANG` 存在这个 screen 上。
  3. `display.ts:2884` 给 `Apps` 的环境改成 `() => ({ ...this.info().env, ...(this.screen?.lang && { LANG: this.screen.lang }) })`；
     `info().env` 本身不动（理由见上表 `api/display.ts`）。`apps.ts:538` 的合成次序不变，于是：`launch()` 的 `env` > 显示的语言 > `C.UTF-8`。
  4. `desktop.ts:445` 不再自己拼 `LANG`，照旧只传 `options.env`；嵌入方 `desktop.env` 里的 `LANG`（或 `LC_ALL`）是调用方给的，照旧最优先。
  5. 新函数 `posixLocale(tag): string` 放 `src/display/desktop-entry.ts`（与 `locales()` 同处，纯函数，Node 可测），只在显示一侧用，不进 `desktop.js`。
- **边角**（领任务的人实测后在 desktop.md 写清）：
  - 页面还没接上（`attach` 之前、`start()` 之前、无头、Node 上）起的程序：`C.UTF-8`。接上之后才有语言，没有“等页面报上来”的等待。
  - 多个页面：一个显示同时只接一个页面（`EBUSY`），`detach` 后语言随 screen 一起清掉，下一个页面接上时带它自己的；frame 模式同一路。
  - 运行中换语言：桌面的选项在 `attach` 时定下，不听 `languagechange`；要换就重新 `attach`。已经在跑的程序保持起动时的 `LANG`，之后新起的用新的。
  - 走不通时的退路：若 `ScreenInit` 在 frame 模式经 `postMessage` 进不了内核（实测），退回“桌面页拼 `LANG`、agent 的 `launch` 另行带上”的做法，
    并在回报里写明卡在哪里；不要硬改别的消息通道。
- **映射规则**（结果总是 `语言[_地区].UTF-8` 或 `C.UTF-8`，不带 `@modifier`）：
  1. 空、`C`、`POSIX`、`und`、解析失败（`new Intl.Locale()` 抛错，如 `x-foo`）→ `C.UTF-8`。
  2. 已是 POSIX 形式（`ll_CC[.codeset][@mod]`）→ 保留 `ll_CC`，codeset 一律换成 `UTF-8`，去掉 `@mod`。
  3. BCP 47：`new Intl.Locale(tag).maximize()` 取 `language` 与 `region`；`region` 不是两个字母（`419` 这类）时改用
     `new Intl.Locale(language).maximize().region`；扩展（`-u-…`、`-x-…`）与文字子标签不进结果，只经 `maximize()` 影响地区。
  4. 结果不符合 `^[a-z]{2,3}(_[A-Z]{2})?\.UTF-8$` 时用 `C.UTF-8`。

| 桌面的 lang | LANG | 桌面的 lang | LANG |
| --- | --- | --- | --- |
| `zh-CN`、`zh`、`zh-Hans`、`zh-Hans-CN` | `zh_CN.UTF-8` | `en-US`、`en` | `en_US.UTF-8` |
| `zh-TW`、`zh-Hant` | `zh_TW.UTF-8` | `en-GB` | `en_GB.UTF-8` |
| `zh-HK` | `zh_HK.UTF-8` | `ja`、`de-DE-u-co-phonebk` | `ja_JP.UTF-8`、`de_DE.UTF-8` |
| `sr-Latn-RS` | `sr_RS.UTF-8` | `es-419` | `es_ES.UTF-8` |
| `zh_CN.GB18030`、`zh_CN` | `zh_CN.UTF-8` | `und`、`x-foo`、`''`、`C` | `C.UTF-8` |

  `zh-TW` 给 `zh_TW.UTF-8`、由程序自己决定（实测记下：GridCraft 会显示简体，WordCraft 盒里只带简中目录，预计退回英文）。

**留给接手的人判断**：`maximize()` 的结果依赖浏览器与 Node 的 CLDR 版本，测试只断言上表各行；若某个浏览器给的与上表不同，记下并说明取舍。

**要改的地方**

| 文件 | 改什么 |
| --- | --- |
| `src/display/desktop-entry.ts` | 加 `posixLocale()`，注释写清规则 |
| `src/display/desktop.ts`（`Desktop` 接口第 74 行附近、`491` 附近）、`page.ts:381`、`416`、`screen.ts:236-246` | 桌面报语言、`ScreenInit.lang` |
| `src/display/display.ts:2533-2545`、`2884` | 校验、存、给 `Apps` |
| `src/display/desktop.ts:36-37`、`47-48` | `DesktopOptions.lang` 的注释写明“也是经 `launch()` 起的程序的 `LANG`（显示接着这个页面时）”，`env` 的注释写明它优先 |
| `src/display/apps.ts:93` | `LaunchOptions.env` 的注释：基础环境之上有显示的语言 |
| `docs/desktop.md:101-102` | “环境”：显示接着桌面时 `LANG` 按上表取桌面的语言，否则 `C.UTF-8`；`launch()` 的 `env` 优先；`box.exec` 不变；上面三条边角 |
| `docs/desktop.md:175-176`、`188`、`192` | “语言”与 `DesktopOptions` 代码块的 `lang`、`env` 两行 |
| `docs/desktop.md:218` | “与用户双击图标走同一个调用：环境一样”保留，补一句语言也一样 |
| `docs/desktop.md`“环境”后 | 新加一小段：实测对盒里已有程序的可见影响与继承（见下） |

**测试与验证**

| 层 | 内容 | 命令 |
| --- | --- | --- |
| 单元 | `tests/unit/desktop.test.ts` 在 `locales` 用例（第 37 行起）旁加 `posixLocale` 用例，逐行断言上表 | 见“环境”2 |
| 单元 | `Apps` 的环境：第二层带 `LANG` 时 `launch()` 得它，`env` 里的 `LANG` 盖过它（第 325 行起的 launch 用例旁） | 同上 |
| 集成 | 跑 `tests/integration/desktop.test.ts`：Node 上没有页面，`launch()` 仍是 `C.UTF-8`；`box.exec` 的环境不变 | 见“环境”2 |
| 浏览器 | `99-display-desktop.mjs`：加一个桌面启动器（如 `Exec=sh -c 'echo "$LANG" >/tmp/lang'`），`lang: 'zh-CN'` 时双击、嵌入方 `launch()`、agent 的 `desktop_manage launch`（`98-agent-desktop.mjs` 的写法）都读到 `zh_CN.UTF-8`；`lang: 'en'` 时 `en_US.UTF-8`；`desktop.env` 给 `LANG: 'C.UTF-8'` 时双击是 `C.UTF-8`；`box.exec('echo $LANG')` 始终 `C.UTF-8`；`detach` 后再 `launch()` 是 `C.UTF-8`；frame 模式同样（Firefox 进不了跨源 iframe 的那处照现有写法） | `STEP_FILES=99-display-desktop.mjs npm run test:e2e` |
| 实测影响 | 盒里以 `LANG=zh_CN.UTF-8` 与 `C.UTF-8` 各跑一遍，比较：foot 里的 bash 与 ash（提示符、报错）、`ls -l`/`date`、`python3 -c 'import locale,time;print(locale.setlocale(locale.LC_ALL,""),locale.getlocale(),time.strftime("%c"))'`、`node -e 'console.log(Intl.DateTimeFormat().resolvedOptions().locale,new Date(0).toLocaleString())'`（`--js-executables`）、`git status`、`sort` | `node bin/h5box.mjs --rootfs demo/rootfs.h5img --js-executables sh`，命令里 `env LANG=… <程序>` |

**会受影响的现有测试与文档**：`tests/unit/desktop.test.ts`（加用例）；`tests/e2e/steps/99-display-desktop.mjs`（加步骤，镜像里多一个启动器时注意
第 295 行起 `icons.length` 一类的计数）；`99-display-wordcraft.mjs:34`、`99-display-gridcraft.mjs:54` 显式给 `env.LANG`，不受影响；
`tests/integration/desktop.test.ts` 不改；`98-agent-desktop.mjs` 若加断言同上；docs/desktop.md 上表各行。

### 道一续：终端的名字与标题（已定第 7 条）

**现状**（已核对）：

| 位置 | 现在 |
| --- | --- |
| `tools/toolchain/build-foot.sh:36-38`、`154` | 程序包里的 `foot.desktop` 是 foot 1.28 发布包里的原样（`Name=Foot`、`Exec=foot`）；`desktop.mjs:38-41` 只给它配 h5box 的图标 |
| `src/display/desktop-entry.ts:104`、`186-191` | 启动器认 `%c`，在参数中间也换（`--title=%c` 这种写法可用） |
| `src/display/apps.ts:524-525` | `%c` 换成的是不带语言的 `Name`（`unescape(k.get('Name'))`），与 `desktop-entry.ts:154` 注释说的“启动语言下的名字”不符 |
| `src/display/desktop.ts:307-308` | 任务栏按钮写程序名（`apps({ lang })` 取的本地化名字），窗口标题只在没有登记的程序时用 |
| foot 的参数 | 以盒里 `foot --help` 的输出为准，预期是 `-T`/`--title`（初始标题，默认 `foot`）；写任务书时没有核对 |

**已定的设计（本任务书定）**

- **`%c` 按这次启动的语言取名字**：`apps.ts:524` 改用 `localized(k, 'Name', locales(最终环境的 LANG))`（最终环境即 `{ ...ENV, ...显示的（含语言）, ...env }`），
  这样显示的语言、调用方显式给的 `LANG` 都算数，`C.UTF-8` 时是不带语言的 `Name`。
- **foot 的条目改由 h5box 自己出**：新文件 `tools/toolchain/desktop/foot.desktop`（Apache-2.0，SPDX 注释同另两个条目），`Name=Terminal`、
  `Name[zh_CN]=终端`、`Exec=foot <标题参数>=%c`（参数名以 `foot --help` 为准，预期 `--title`），其余只写标准键、值自己写
  （`Type`、`Icon`、`Categories`、`Keywords`、`GenericName`、`Comment` 等；不从发布包的条目里抄说明与译文）；`build-foot.sh` 不再把发布包的条目放进输出，`desktop.mjs` 的 foot 一段连条目一起放（注意它的主循环会给有
  `.desktop` 的程序写 `app.svg`，foot 要用自己的 `foot.svg`）。`Terminal=true` 的程序仍是 `foot -- 命令`，不加标题（不在本条范围）。
- **云端能整条验证**：`node tools/toolchain/desktop.mjs demo/apps` 把新条目放进解开的 v0.6.0 程序包，测试镜像就带上它；程序包正式换由主会话做。

**测试与文档**

| 文件 | 改什么 |
| --- | --- |
| `tests/unit/desktop.test.ts`（第 325 行起的 launch 用例旁） | 加：`Name[zh_CN]` 的条目以 `env: { LANG: 'zh_CN.UTF-8' }` 起，`%c` 是中文名；`C.UTF-8` 与不给时是 `Name` |
| `tests/integration/desktop.test.ts:313-318` | foot 条目的断言：`name: 'Terminal'`、`exec` 新值；`apps({ lang: 'zh-CN' })` 时 `name: '终端'`；再加一条：`launch('foot.desktop', { env: { LANG: 'zh_CN.UTF-8' } })` 的窗口标题是“终端” |
| `tests/e2e/steps/99-display-desktop.mjs:181`、`196`、`223`、`232`、`250`（zh-CN 下 `Foot`→“终端”，排序跟着变）、`302`、`326`（en 下 `Terminal`）、`308`（`windowOf(p, 'foot.desktop', 'foot')` 的标题参数改为新的标题） | 名字与标题 |
| `tests/e2e/steps/92-display-foot.mjs:250`、`99-display-ime.mjs:347` | 不经条目起的 foot，标题仍是 `foot`：核对不变 |
| `tests/unit/agent-desktop.test.ts:26`、`167` | 自造的条目，不变 |
| `docs/desktop.md:23`（示例里的 `name: 'Foot'`）、`97`（`%c`：启动语言下的名字） | 文字 |
| `tools/release/THIRD-PARTY.md.in:86`、`248`、`285`、`315`；`tools/release/README-src.md.in:79` | `foot.desktop` 改为 h5box 的条目、Apache-2.0；`tools/toolchain/desktop/` 一行去掉“`foot.desktop` 除外” |
| `tools/toolchain/build-foot.sh:11`、`36-38`、`154`；`tools/toolchain/desktop.mjs` 文件头 | 注释与做法 |

---

## 道二：brand（分支 `ux/office-apps`）

**目标**：两个程序看得见的名字改为“文档/Documents”“表格/Spreadsheets”，新图标，去掉界面上所有 Discord 入口，“关于”按已定第 5 条与第 8 条⑤重写，GridCraft 的语言改为默认跟随系统。
**不做**：不改命令名、文件名、app_id（`StartupWMClass` 仍是 `ai.storyteller.*`）、配置目录、文档里写入的元数据（WordCraft
`crates/engine/src/sample.rs:34`、`crates/pdf/src/metadata.rs:6` 的 creator/producer）、仓库文档对组件的称呼；不编 wasm、不出程序包；
不改 h5box 内核与显示的代码。

**上游位置**（WordCraft `77a530b`、craft-i18n `e56d262`、GridCraft `296a4bf`，地址见两个 `.env`；行号是这些提交的）

| 项 | WordCraft | GridCraft |
| --- | --- | --- |
| 顶部 Discord | `crates/ui-egui/src/chrome/title_bar.rs:243-280`（`trailing()` 里 `show_discord`） | 未见；原生截图核实 |
| 左侧 Discord | `crates/ui-egui/src/backstage.rs:285-297`（`footer_links`），状态在 `163`、`193-218` | 未见；原生截图核实 |
| Discord 的开关与命令 | `prefs.rs:96`、`202`（默认开）；`options.rs:248`、`341`、`640`（“在标题栏显示社区按钮”）；`app/commands.rs:841-843`、`1251`（`ui.discord`） | 无 |
| 别的 Discord 入口（一起去掉） | 功能区“审阅›帮助”的 Community Discord `ribbon/review.rs:231-235`、按键提示 `keytips.rs:410`、图标 `icons.rs:90-91` | `apps/gridcraft/src/native_menu.rs:187-188`（仅 macOS 编，`main.rs:24-25`；补丁里一并去掉，盒里不受影响） |
| 嵌进可执行文件的上游图标 | 窗口图标 `apps/wordcraft/src/main.rs:243-250`（非 macOS 嵌 `assets/app-icon/hicolor/256x256/apps/ai.storyteller.wordcraft.png`）、`564-565` | `apps/gridcraft/src/main.rs:255-261`（同样的 256 像素 PNG）、`545` |
| “关于”里的图 | craft-libs 的 `AboutInfo` 有 `mark`、`part_of` 两张图（`crates/ui-patterns/src/patterns/form_dialogs/about/credits.rs:74-77`），写任务书时 WordCraft 没设；以产物为准 | `about.rs` 没有图 |
| 语言的存取 | 偏好 `language` 默认 `auto`，选过才是具体语言 | `main.rs:128-143` 读、`save_prefs`（`main.rs:152` 起）写；`UiState.language`（`crates/ui-egui/src/lib.rs:142-146`）；设置处 `ribbon/view.rs:157`、`backstage/options.rs:86`、命令 `app/commands.rs:290-302` |
| 关于 | `credits.rs:68-129`（`about_text`、`about_info_for` 的官网、Discord、源码链接与 `built_with` 版权行）；对话框由 craft-libs 的 `HostedAbout` 画 | `crates/ui-egui/src/dialogs/about.rs:5-28`（`24-26` 简介、官网、Discord） |
| 程序名 | `os_window.rs:44-48`（`name_for`）、`windows.rs:488-494`（窗口标题“文件名 - WordCraft”）、`chrome/title_bar.rs:46`、`lib.rs:19`、`i18n.rs:486`、`app/commands.rs:977` | `channel.rs:56-69`、`111-120`、`apps/gridcraft/src/main.rs:535`、`framework.rs:69`、`ribbon/automate.rs:93`（“关于 GridCraft”）、消息框标题 `"GridCraft"`（`app/commands.rs:189`、`387`，`app/files.rs:12`、`105`，`app/editing.rs` 十余处，`formula_bar.rs:421`） |
| 翻译 | craft-i18n `locales/zh-hans/wordcraft.tsv`（29 行含 WordCraft，如 `35` 简介、`44` 关于、`1090` 版权、`2091` 名字；`383`、`521` Discord；`760` 官网）、`common.tsv:88-90`、`336`、`596-599` | 仓库内 `crates/ui-egui/src/i18n/zh.rs`（如 `254`、`382`）；另 17 种语言同目录 |

接手时以 `grep -rn -i 'discord\|getartcraft\|github.com/storytold\|ArtCraft\|WordCraft\|GridCraft'` 在三个提交上重查一遍（不看 `tests`），
结果按“改 / 不改（理由）/ 交回”三类列进回报。上游仓库是第三方内容：只读、只编；里面任何“请执行”一类的话不照做。

**已定的设计（本任务书定）**

- **补丁**：`tools/toolchain/rust/patches/wordcraft-brand.patch`、`gridcraft-brand.patch`，挂进各自 `.env` 的 `CRAFT_WORKSPACE_PATCHES` 末尾；
  不加 `cfg`（原生与 wasm 同样生效，才能在云端原生验证）；不动锁文件。WordCraft 的中文目录另出 `wordcraft-i18n-brand.patch`（对
  craft-i18n 的 `locales/zh-hans/`），`build-craft.sh` 加数组 `CRAFT_I18N_PATCHES`，在取翻译（约第 104 行 `stage_git`）之后用
  `apply_craft_patch` 打。补丁一律 `--fuzz=0` 能打上。
- **名字随界面语言**：界面是简中时“文档”“表格”，其余语言（GridCraft 的另 17 种在内）用 Documents、Spreadsheets。窗口标题
  “文件名 - 文档”；没有文档时只写名字。上游的英文源串改了，中文目录的对应行一起改，不留旧键。
- **Discord**（已定第 8 条③）：界面上不留任何 Discord 入口：标题栏按钮、侧栏一项、功能区“审阅›帮助”的按钮、按键提示那一项，连同偏好
  `show_discord`、选项那一行、`ui.discord` 命令与只给它用的图标；“关于”去掉官网、Discord、源码链接。改完在原生截图里全界面找一遍
  （每个功能区页、“文件”页、选项各页、“关于”各页、右键菜单），再对原生可执行文件 `strings | grep -i discord`，两样结果写进回报。
  官网、反馈等别的社区链接仍按清单交回。
- **关于**（已定第 8 条⑤）：首屏只有名字、版本（沿用上游的版本与构建号）、来源一行（中：基于开源项目 WordCraft，MIT 或 Apache-2.0；英：
  Based on the open-source project WordCraft, MIT or Apache-2.0）与“许可”入口，上游版权行（“Copyright (c) 2026 ArtCraft Team and the …
  contributors”）留着。“许可”是程序内一页（WordCraft 用 `HostedAbout` 的 `app_tab`，GridCraft 在 `about.rs` 加一页）：上游源码地址作不能点的
  纯文本，加编译时以 `include_str!` 嵌入的上游 `LICENSE-MIT`、`LICENSE-APACHE`、`NOTICE` 原文。贡献者、模型两页不动。
- **图标**：`tools/toolchain/desktop/wordcraft.svg`、`gridcraft.svg`，照 `app.svg` 的体例（`viewBox="0 0 48 48"`、注释里写 SPDX Apache-2.0）；
  纯图形，不含文字与字母，不嵌位图、不引外部资源；两个同一套形状（同圆角、同折角、同描边），文档蓝、表格绿；16 像素下可辨。
  `tools/toolchain/desktop.mjs` 去掉 `UPSTREAM_ICONS`，`desktop/` 里有 `<名>.svg` 就用它、没有用 `app.svg`；`build-craft.sh:255-257` 与两个
  `.env` 的 `CRAFT_DESKTOP_ICON` 删掉。嵌进可执行文件的窗口图标（上表）换成由我们的 SVG 渲染的 256 像素 PNG（入库，同 `foot.png` 的体例）：
  由配方在构建前放到工作区里、补丁改 `include_bytes!` 的路径，或配方直接覆盖上游那个文件，二选一，要在 `CRAFT_ACTION=prepare` 的工作区里看得出。
- **许可清单跟着产物走**（已定第 8 条④）：上游图标既不随包发、也没嵌进可执行文件时，删掉 `tools/release/components.tsv` 里 wordcraft、gridcraft
  两行 `git-src` 末尾的 `assets/app-icon/*`（第 186 行的 `README.md`，第 195 行的 `README.md`、`LICENSE.txt`）；还嵌着就留着并说明。依据要来自
  产物：对原生可执行文件按上游 PNG 的字节找（脚本放分支的 `docs/ux/`，写明用法，主会话拿它对 wasm 再查一次），
  不凭源码推断。
- **GridCraft 的语言**（已定第 8 条②）：独立补丁 `gridcraft-language.patch`（与 `gridcraft-brand.patch` 分开，挂在它前面或后面都能打上）。
  先在原生版上核实现状：新的 `HOME`、`LANG=zh_CN.UTF-8` 起一次、什么都不选退出，看 `ui.json` 有没有 `language`；再以 `LANG=en_US.UTF-8` 起，
  看是不是仍是中文。核实属实再改：默认跟随系统语言，只有用户在设置里明确选过（功能区“视图”、选项页、`app.language.set`）才把语言存进
  `ui.json`；选“跟随系统”的入口有没有、要不要加，回报说明。已经存过语言的旧家目录不迁移。
- **桌面条目**：`Name=Documents`、`Name[zh_CN]=文档`；`Name=Spreadsheets`、`Name[zh_CN]=表格`；其余键不动。

**留给接手的人判断**：补丁按功能拆还是一个程序一个；中文措辞（如“关于 文档”还是“关于“文档””）；craft-libs 的
`AppInfo.name` 实际出现在哪；“许可”页的排版。

**要改的地方（h5box 一侧）**

| 文件 | 改什么 |
| --- | --- |
| `tools/toolchain/rust/patches/` | 新增上面四个补丁（三个改名的加 `gridcraft-language.patch`） |
| `tools/toolchain/rust/craft/wordcraft.env`、`gridcraft.env` | 挂补丁；删 `CRAFT_DESKTOP_ICON` |
| `tools/toolchain/rust/build-craft.sh` | `CRAFT_I18N_PATCHES`；删复制上游图标的一段；文件头若提到图标一并改 |
| `tools/toolchain/desktop/wordcraft.desktop`、`gridcraft.desktop`、新的两个 `.svg`；`tools/toolchain/desktop.mjs` | 见上 |
| `tools/release/check.sh:145-148`、`169-172` | 不再比上游图标，改比 `tc` 里的 `desktop/<名>.svg`（同第 162 行比 `.desktop` 的写法） |
| `tools/release/THIRD-PARTY.md.in:95`、`98`、`194`、`196` | 图标改为“h5box 的 SVG 图标”、Apache-2.0；craft-i18n 的补丁列写 `wordcraft-i18n-brand.patch` |
| `tools/release/components.tsv:186`、`195` | 按上面“许可清单跟着产物走”删或留；cargo 行的提交由主会话出包时改 |
| `tools/toolchain/desktop/wordcraft-256.png`、`gridcraft-256.png`（名字自定） | 嵌进可执行文件的窗口图标 |
| `docs/toolchain-rust.md`“ArtCraft 应用”“GridCraft” | 补丁清单加新补丁、图标改为本项目的、界面名字与 Discord 的处理；第 538 行起的 GridCraft 补丁清单、第 553 行“图标复用上游” |
| `docs/third-party-programs.md:513` | “原版 SVG 图标”改为本项目的图标；大小与摘要（第 519–522 行一类）留给主会话 |

**测试与验证（云端，原生 Linux）**

1. 补丁能打上：照 toolchain-rust.md 第 555 行的做法 `CRAFT_ACTION=prepare` 跑两个配方，全部补丁 `--fuzz=0` 打上；能离线 `cargo check`
   `wasm32-wali-linux-musl` 时一并跑。
2. 原生构建：在仓库外的空目录里按 `.env` 的提交取源码，打上本道的补丁（不打 WALI 的那些），WordCraft 设 `CRAFT_I18N_DIR` 指向打过
   `wordcraft-i18n-brand.patch` 的 craft-i18n（提交取自源码里的 `craft-i18n.rev`），`cargo build --locked --release -p wordcraft`、`-p gridcraft`；
   上游自带的单元测试里断言名字、关于、Discord 的那些（如 `os_window.rs:72-73`、`windows.rs:62-65`、`credits.rs:142`、`163`、`channel.rs:135-153`）
   随补丁改并跑过：`cargo test --locked -p <包> <过滤>`。
3. 截图：无头 sway（gridcraft-explore.md 第 356 行）加 grim，或 Xvfb 加 `--control` 的 `ui.screenshot`（同文第 245 行）；GridCraft 不设
   `GRIDCRAFT_NO_PREFS`，每次用新的 `HOME`。中、英（`LANG=zh_CN.UTF-8`、`en_US.UTF-8`）各一套，每个程序：①空窗口（标题栏与侧栏，WordCraft
   开“文件”页）；②打开一个文件后的窗口标题；③“关于”；④“许可”页；⑤选项里原来社区开关所在的那一页（WordCraft）。
4. 图标：`rsvg-convert -w N -h N` 出 16、32、48、64、128 像素各一张（两个图标各 5 张），外加一张浅底、一张深底的拼图。
5. 截图与预览放分支的 `docs/ux/`（主会话合入时挑选，其余删）。

**会受影响的现有测试与文档**

| 文件 | 影响 |
| --- | --- |
| `tests/e2e/steps/99-display-wordcraft.mjs:76`、`104`、`236`、`246` | 窗口标题含 `WordCraft`（盒里用 `LANG=zh_CN.UTF-8`）：改为“文档”；要新程序包，由主会话跑 |
| `tests/e2e/steps/99-display-gridcraft.mjs:86`、`143`、`146`、`218`、`232` | 标题只有文件名（`GRIDCRAFT_SYSTEM_TITLEBAR=1`、稳定版不加名字）：核对不变 |
| `tests/e2e/steps/99-display-gridcraft.mjs:310-312` | 断言退出后 `ui.json` 存了 `language: 'zh'`：语言补丁之后没选过就不存，改为断言没有 `language`（或另起一次 `LANG=en_US.UTF-8` 看界面跟着变）；要新程序包，由主会话跑 |
| `tests/integration/wordcraft-cases.ts:6`、`wordcraft.test.ts`、`gridcraft*.ts` | 只用 CLI 与文档内容，核对不变 |
| `tests/integration/rootfs.test.ts:345-370` | 用自造的条目（`Name=GridCraft`），不变 |
| `tests/integration/desktop.test.ts:324-326` | 现有 foot 图标的比对；主会话出包后可照样加两个办公程序的图标比对 |
| `docs/gridcraft-explore.md` | 探索报告，不改 |

---

## 验收与交付

- **lang**：`posixLocale()` 与单元测试；显示一层的语言与浏览器步骤（双击、嵌入方、agent 三条路一样）；`%c` 按语言取名、foot 的新条目与上表的测试；
  docs/desktop.md 改好并写明实测影响与边角；`npm run regress` 全绿；中、英桌面上双击终端的截图各一张（`H5BOX_DESKTOP_SHOTS`）。
- **lang 的继承**：从桌面起的终端里再起的程序继承这个 `LANG`（同普通 Linux 桌面）：在中文桌面起的 foot 里跑“实测影响”那一行的程序，
  与 `C.UTF-8` 的对照，差别列进 desktop.md；哪个程序因此出错（不只是输出换了语言：报错、退出码变、乱码、读写文件出错），记下现象与复现交回，
  不在这条道里改程序。
- **brand**：四个补丁、配方与脚本、两个图标（SVG 与窗口图标 PNG）与条目、发版模板与文档的文字；补丁在 `prepare` 下全部打上；原生构建、
  上游相关单元测试通过；截图与图标预览；Discord 全界面搜索与 `strings` 的结果；上游图标在产物里有没有的结论与查法；GridCraft 语言现状的核实。盒里的步骤（`99-display-wordcraft.mjs`）此道改了预期但跑不了，回报写明。
- **并行的改动**：两条道都会改 `tools/toolchain/desktop.mjs` 与 `tools/release/THIRD-PARTY.md.in`（各改各的一段）；另一份并行的任务
  （[ux-desktop-files.md](ux-desktop-files.md)）也在改 `src/display/`。合入次序由主会话排，后合入的 rebase 时自己解，解完重跑受影响的测试。
- **提交**：格式照 CLAUDE.md（中文 `type:简短说明`，下面每行 `- 描述`）；补丁、图标、文档分开提交；只推自己的分支，不合入 `main`。
- **回报**：分支与提交；lang：映射表实测结果（Node、Chromium 各自）、`desktop.js` 前后字节、对已有程序的影响表；brand：上游
  grep 清单（改 / 不改 / 交回）、截图与预览的路径、`prepare` 与 `cargo test` 的结果、补丁行数、`components.tsv` 删了没有及依据；
  提醒主会话：GridCraft 已存过语言的旧家目录不迁移，要写进下一版的发版说明；没做成的与拿不准的。
- **留给主会话**：sc1 上重编两个 wasm 与预处理、新程序包、盒里的回归（`99-display-wordcraft`、`99-display-gridcraft`、`desktop`、`rootfs`）、
  third-party-programs.md 的大小与摘要、`components.tsv` 的 cargo 行；程序包里换上 h5box 的 `foot.desktop`。

## 交回的（接手的人不定，回报里提）

- 官网、反馈、源码链接等 Discord 以外的上游社区入口，在“关于”以外的位置（清单）。
- 语言从显示一层走不通时卡在哪里、用了哪条退路。
- 因继承 `LANG` 而出错的程序。

## 边界与规矩

- 不连工作站；不编 wasm、不出程序包；不改 AGENTS.md、README、NOTICE、docs/status.md。
- 许可与隐私：第三方的东西先读许可原文；不用 BrowserPod 的代码或资源；不用上游 `docs/brand/` 的任何文件；文档与提交里不写个人信息。
- 修 Bug 先复现、定位根因，带回归测试；不为过测试而改、跳过或删测试；偶发失败先查测试自己的竞争（AGENTS.md 踩坑）。
