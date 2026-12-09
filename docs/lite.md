# 精简 box：没有共享内存时的模拟 shell

> 现状：页面或 frame 拿不到共享内存时（[architecture.md](architecture.md)“隔离的源”），`boot({ fallback: 'lite' })` 返回 `LiteBox`（`mode: 'lite'`），在独立 Worker 内运行 JavaScript 版 bash 模拟器（[just-bash](https://github.com/vercel-labs/just-bash) 3.6.0）加内存文件系统；拿得到共享内存时照常返回完整 `H5Box` 且不下载任何 `lite*.js`。公共接口与类型见 [`src/lite/box.ts`](../src/lite/box.ts) 与 [`src/lite/service.ts`](../src/lite/service.ts)，本文只记设计取舍、跨模块约定、与完整 box 的非直观差异、实测数字与已知坑。

## 回退条件与接口边界

- **回退落点**：无 frame 且页面不隔离时，Worker 跑在嵌入页；带 `frame` 且 frame 不隔离时（如不支持 `Document-Isolation-Policy` 的 Firefox/Safari，而嵌入页又未隔离），Worker 跑在 **frame 源**上以维持同源隔离。
- **方法兼容与例外**：`LiteBox` 保留 `H5Box` 全部公共方法名（按 `H5Box | LiteBox` 编译通过）；需要内核的方法统一以 `H5BoxError`（`EOPNOTSUPP`）拒绝（异步 reject、同步 throw，名单见 `src/lite/box.ts` `LITE_UNSUPPORTED`）。非 `EOPNOTSUPP` 或特殊子接口：
  - `box.display`：独立轻量桩（`src/lite/display.ts`，比复用 `BoxDisplay` 省 ~4 KB），所有异步调用报 `EOPNOTSUPP`，四个订阅（`onWindows`/`onOperator`/`onApps`/`onFileAsk`）返回空取消函数。
  - `box.audio`：`state` 恒 `'unavailable'`，`resume()` 无效；`box.serial`：`supported: false`，`request()`/`ports()` 报 **`ENODEV`**（非 `EOPNOTSUPP`）；`box.audit` 同未开审计（`enabled: false`、`note()` 给 0、`read()` 报 `EOPNOTSUPP`、`subscribe()` 抛 `EINVAL`）；`box.portalUrl` 为 `null`，`box.volumesPending` 为 `false`。
  - `box.persistStorage()`：在存储所在文档（frame 回退时由 frame 文档）调 `navigator.storage.persist()`，无 `navigator.storage` 时以 `EOPNOTSUPP` 拒绝。
- **`boot()` 选项与前置校验坑**：
  - 生效项仅 `commands`、`maxCommandCalls`、`hostname`、`limits.fsBytes`（默认 256 MiB，满则 `ENOSPC`）、`baseUrl`、`frame`（`url`/`parent` 生效、`allow` 照常校验 `EINVAL`；`connect` 在进 frame 前仍作 `new URL()` 解析，回退后不用）。
  - 其余功能选项不阻止启动，列在 `box.ignoredOptions` 并打一条 `console.warn`（完整清单见 `src/lite/box.ts` `ignoredOptions()`，含 `rootfs`/`snapshot` 及各自 `Sha256`、`network`、`jsExecutables`、`arm64`、`memory`、`audit`、`trace`、`stats`、`webcodecs`、`limits.{memoryBytes,processes,tasks,fsFiles}`，值为 `false` 的布尔项不计）；性能/按需提示选项（`workerReuse`、`cacheWorkerScript`、`fileLeases`、`imageCacheBytes`、`preload`）及 `serial` 不计入 `ignoredOptions`。
  - **前置校验**：`rootfsSha256`/`snapshotSha256` 在 `boot()` 入口即校验（非法或未配镜像时回退前就 `EINVAL`）；frame 模式下 `network` 的宿主白名单校验（`checkEmbedderHosts`）也在进 frame 回退前执行。

## 命令、会话、宿主命令与 agent

- **与完整 box 的 `exec` 差异**：
  - 默认 `timeoutMs` 为 **10 分钟**（完整 box 无默认）；`limits`、`killGraceMs`、`shell` 不生效。
  - `onStdout`/`onStderr`（及 `LiteShell.run` 的 `onOutput`）**只在命令结束时调一次**，给的是截断后的输出，不流式。
  - `signal` 在启动前已中止时直接返回 `signal: null, pid: 0, durationMs: 0`；仅运行中超时/中止才返回 `signal: 'SIGTERM'`。
  - `box.shellCommands` 共 77 个命令：`hostname`/`whoami` 由 h5box 覆盖（主机名/`root`）；剔除 4 个浏览器不可用命令（`gzip`/`gunzip`/`zcat` 需 `node:zlib`，`html-to-markdown` 需 DOM）。just-bash 浏览器版原本缺失的命令（`tar`/`yq`/`xan`/`sqlite3`/`python3`/`js-exec`）以 127 退出并报 `command not available in browser environments`，其余不存在命令（`git`/`node`/`curl`）报 `command not found`。
- **shell 会话（`LiteShell`，`box.openShell()`）**：
  - 默认 `cwd` 为 `HOME`（`/root`，而 `box.exec` 默认 `'/'`），默认 `timeoutMs` 为 **2 分钟**（120 s），命令按序串行。
  - 每条命令在干净的 `Bash` 实例上跑，仅跨命令保留 `PWD` 与非 shell 自有变量（剔除 `SHELL_OWN` 与 `BASH*`），带回后全变为导出变量；**不保留函数与别名**；`output` 恒为 stdout 后拼 stderr，不保两路交错顺序。
  - **整行失败回退状态**：命中命令/循环/输出上限、超时、中止或重定向写满（`ENOSPC`）时，just-bash 不吐出中途环境，下一条从该行**开始前**的目录和变量接着跑（行内先做的 `cd`/`export` 全部作废）。
- **宿主命令**（接口见 [host-commands.md](host-commands.md)，复用 `api/hostcmd.ts`）：处理函数仍在嵌入页面跑；与完整 box 的差异——**不流式**（stdin 开始时一次给全，输出攒到返回才交 shell）、单次输出上限 16 MiB（超限 `EFBIG`）、`isTTY` 全 `false`、`ctx.pid === ctx.cmd === exec.pid`；命令行超时或中止时触发 `ctx.signal`（`ECANCELED`）。
- **脚本文件与 `#!`**（经补丁钩子 `src/lite/shell-hooks.ts`）：
  - 仅按路径/`PATH` 执行时触发；`bash x`/`sh x`/`source x` 照 bash 不看 `#!`、不要执行位。
  - 解释器查找规则：按路径末段名找已注册命令（宿主命令或 just-bash 命令，按 `/usr/bin/<名>` 桩执行防同名内建或函数顶替）；`#!/usr/bin/env <名> [参数…]` 按 `-S` 拆词（`-S` 可省），**找不到命令时直接报 `bad interpreter`（126），不查 `PATH` 上的脚本**；`sh`/`bash`（含 `env bash`）去首行当 bash 跑（`#!/bin/sh -e` 选项无效）；其余回退为文件系统可执行脚本链，至多 4 层（同 Linux，再多报 `Too many levels of symbolic links` / 126），解释器文件无 `#!` 时同 bash（内核 `ENOEXEC`）把原脚本当 shell 跑。
  - 传给解释器的脚本路径与 `$0` 均为绝对路径（宿主命令可凭 `ctx.box.readFile` 再读）。执行位只需三个 `x` 位之一（`/bin`/`/usr/bin` 桩不看模式）。与 bash 差异：报错用绝对路径，解释器链中出错报出错那一层而非最外层。
- **agent 模块与远程通道**（[agent.md](agent.md)、[agent-remote.md](agent-remote.md)）：
  - 启动时写 `/etc/h5box/agent.md`（`src/lite/notes.ts`），`readAgentNotes`/`withAgentNotes`/`kit.notes()` 与 MCP 自动带出受限环境说明及带 `description` 的宿主命令。
  - 不可用工具不给模型：`kit.offersCheckpoints` 与 `kit.offersDesktop`（`kit.display === null`）均为 `false`。`genericTools(kit)` 与 MCP 默认配置按这两项自动省略检查点与桌面工具，`claudeTools` 须传 `{ checkpoints: kit, desktop: kit }` 才会自动省略；若在 `claudeTools` 或本地 MCP 显式传布尔 `true` 覆盖，工具仍会列给模型，直到执行期才被拒绝或按未处理工具返回（`runTool`/`runClaudeTool`/`runOpenAIToolCalls` 均按 `kit` 拦截）。`kit.jobs.start` 报 `EOPNOTSUPP`。
  - 远程通道 `BoxInfo.mode` 为 `'lite'`，`tools` 自动去掉 `jobs`、`snapshot`、`audit`、`display` 四组；`files.download`/`upload` 退回整文件读写。

### 符号链接

`src/lite/linkfs.ts` 在 just-bash 的 `MountableFs` 之上包装了一层路径解析（每路径至多 40 层，`ELOOP`）：

- **为什么必须加这一层**：just-bash 3.6.0/3.6.1 的 `InMemoryFs` 只在读时解链接，写/追加/mkdir/rm/mv/cp/chmod 都按字面路径落到读不到的名字下；`MountableFs` 又按字面路径前缀分派，指进挂载的链接会写进被挂载盖住的内存。加层后经链接进挂载的改动必经句柄，只读、`writable: 'granted'` 与句柄报错照常生效。
- **语义坑**：`cp` 不带 `-r` 跟随源与目标链接，带 `-r` 复制链接本身（just-bash 默认一律照链接复制，相对链接换目录即指空、复制进挂载报 `EPERM`）；写指向不存在文件的链接会建出目标文件；路径里的 `..` **先按字面消掉再解链接**（`/tmp/l/..` 是 `/tmp`，而非 `l` 目标的父目录）。

## 挂载目录

`box.mount` 仅支持 `{ type: 'directory', handle }`（`DirHandleLike`、`getMetadata()`、句柄错误换算、重叠挂载与 `box.invalidate()` 的共用规则见 [local-dir.md](local-dir.md)）。`files`/`opfs`（挂 OPFS 须传目录句柄）/`host`/`volume`（[volumes.md](volumes.md)）及 `local`/`localVolume`/`git: true` 均以 `EOPNOTSUPP` 拒绝（`git: false` 照收）。

- **架构约束**：**句柄一律留在页面**，经 `MessagePort`（`serveAccess`/`portAccess`）代做文件操作——Worker 已删除 `navigator`（本来也拿不到 OPFS），且统一兼容自写句柄与 frame 源。
- **与完整 box 本地目录的语义差异**：

| 项目 | 精简 box（`src/lite/dirfs.ts`） | 完整 box 本地目录 |
| --- | --- | --- |
| 模式 | 文件、目录一律 `0755` | 文件 `0644`（执行位在覆盖层），目录 `0755` |
| `chmod`、`touch -d` | 成功不改（只读 `EROFS`；shell 的 `chmod` 被拒时误报 `No such file or directory`） | 执行位记覆盖层，其余成功不改 |
| 符号/硬链接 | 均 `EPERM`（只读 `EROFS`） | 符号链接记覆盖层；硬链接 `EPERM` |
| 大小写 | 不折叠（按区分大小写） | 折叠 |
| 外部修改 | 无 `FileSystemObserver`，按路径缓存 1 s（`RECHECK_MS`），整目录替换亦 1 s 后可见；无 `inotify` | 有观察者时立刻，否则 1 s；有 `inotify` |
| 读写方式 | 整文件读入 Worker，上限 **64 MiB**（对齐 just-bash `maxStringLength` 字符串上限，超限 `EFBIG` 且不读）；整文件写回（`>>` 用 `keepExistingData` 只交尾部） | 按块读不限；每打开文件一个写回句柄 |
| 父目录不存在写文件 | `ENOENT`（与内存部分顺手建父目录不同） | `ENOENT` |
| 嵌套挂载 | `EOPNOTSUPP`（`MountableFs` 不支持挂载套挂载） | 支持 |

- **设计理由与易踩坑**：
  - **为何全 `0755`**：just-bash 按模式位决定能否执行脚本；完整 box 用 `0644` 是迁就宿主 git 的 `core.filemode`，精简 box 无 git。目录修改时间记为首次看到它的时刻（存储不给）。目录 `mv` 逐文件移动非原子，中途失败不留双份。
  - **挂载点与卸载**：挂载点先解链接，`MountInfo.path` 仍返回传入路径；`box.invalidate()` 按挂载表路径匹配、不解链接。挂载时**只列顶层、不读任何文件内容**（`MountInfo` 仅计顶层，其余按需列读）；挂上后遮住原内存路径内容，卸载后恢复可见。卸载在有“从该挂载启动的命令行”或进行中文件操作时 `EBUSY`（中途 `cd` 进来的不算）；内容不计 `limits.fsBytes`。
  - **覆盖已有文件与重叠挂载**：just-bash 的 `cp`/`mv` 覆盖已有文件时要求 `stat.identity`，缺它即拒绝；`DirFs` 按挂载点（重叠组按组根）提供身份。同一目录（或父子目录）挂多处时，页面按 `isSameEntry`/`resolve` 分组（`src/shared/dir-overlap.ts`），经一处改动立刻作废同组其余挂载对应缓存（否则 1 s 内旧列表看不到新文件，跨挂载 `mv` 到自身会复制后删原文件丢数据）；自写句柄未实现这两个方法且非同一对象时认不出重叠，跨挂载 `mv` 到自身仍会丢文件。
  - **`writable: 'granted'` 跨版本防护**：每条未获授予的命令通过 `DirFs.ungranted()` 看到只读视图，并发命令互不串授予；若 frame 里的 `lite.worker.js` 旧于 `lite.js` 不认授予对象（静默当 `readOnly` 挂且不回 `info.writable`），`LiteBox.mount()` 立即卸载并 `EOPNOTSUPP`。
  - **错误透传与命令报错分流**：只读挂载一切写入直接 `EROFS`、不碰句柄；读写挂载上句柄自拒错误按换算表（如自写句柄 `NoModificationAllowedError` → `EROFS`、`NotAllowedError` → `EACCES`）原样传到 `H5BoxError.code` 与命令报错，不吞成 `EIO`。命令侧 `rm`/`mkdir`/`cp`/`mv` 保留原 errno 说明，输出重定向经 `shell-hooks.ts` `STRERROR` 报错且仅该命令退 1；而读命令（`cat`/`head`/`grep` 等）、输入重定向与 `tee` 写只读处一律误报 `No such file or directory`（见“限制”；`chmod` 见上表）。
  - **端口代价与实测**：端口调用不设超时（兼容需用户确认的句柄，时限由命令 `timeoutMs` 管）。列目录 1 次往返（页面内 `entries()` 加每文件 `getMetadata()` 或 `getFile()`），读 1 次，写新文件 5 次（建/开 writer/写/关/stat）；`>` 对**已有文件**先空写再写是两次写回，对**新建文件**首次空写跳过 writer 只写回一次。
  - **实测数字**（Chromium 153，内存句柄带 `getMetadata()`，10,000 文件 / 100 目录，早期 `56-lite-mount.mjs` 基准，现行步骤已缩为 1,000 文件）：挂载 2–3 ms；`find . -type f` 150–180 ms、`ls -laR` 320–450 ms、通配 30–40 ms（均 0 次读文件）；`grep -rl` 读全量 3.7–4.9 s（~0.4 ms/文件）；页内与 frame 相当。

## 跑在哪里

独立普通 Worker（`dist/lite.worker.js`，无需跨源隔离），复用内核 Worker 协议（`api/link.ts` `WorkerLink`，未知方法回 `EOPNOTSUPP`）。

- **为什么不能放主线程**：just-bash 语句间不让出事件循环，忙循环会卡死页面；进 Worker 后空转 `i=0; while true; do i=$((i+1)); done` 约 0.3 s 期间（Chromium 实测，`56-lite.mjs`），页面 5 ms 定时器最多晚 8 ms。
- **三种启动路径**：
  - **同源页内**：直接按 URL 起 `lite.worker.js`。
  - **跨源页内**（`src/api/lite-worker.ts`）：浏览器禁止跨源 URL 起 Worker，改为无凭据 `fetch` 脚本后从 `blob:` 起，就绪或失败立即 `revokeObjectURL`。`lite.worker.js` 是自包含 iife（无相对加载），复制时将末尾 `sourceMappingURL` 改绝对地址并补 `sourceURL`（`src/shared/worker-script.ts`）。
  - **frame 回退**（`src/frame/frame.ts`）：frame 页加载 `framePolicy(sw, [])`（`connect-src` 只允许 `'self'`），下载自身源上的 `lite.worker.js` 以 `blob:` 起并转交内核端口；宿主命令仍在嵌入页跑。**部署要求**：frame 源须托管 `lite.worker.js`。
- **Worker 侧加固与 `defenseInDepth` 取舍**：启动服务前从全局及原型链删除联网、本源存储、子 Worker 相关全局对象（`src/lite/worker.web.ts` `UNNEEDED`）。**不开** just-bash 的 `defenseInDepth`：它依赖 `node:async_hooks`，浏览器版内是空桩（`unsupported`），三家实测无效果。

### 跨源部署

脚本从嵌入方源加载进第三方网站页面且宿主 CSP 禁 `iframe`（不能用 frame）时，无 frame + `fallback: 'lite'` 是唯一可行路线。**安全取舍**：`blob:` Worker 跑在**宿主网站源**上，**继承宿主页面 CSP**、无 DOM 且已删联网/存储等全局对象，但不同于 frame 的独立源隔离。

- **宿主页面 CSP**（无 CSP 无需配置）：`script-src` 放嵌入方源（`h5box.js`/`lite.js`）、`connect-src` 放嵌入方源（`fetch` `lite.worker.js`）、`worker-src`（回退 `script-src`/`default-src`）放 `blob:`；**不需要** `'unsafe-eval'`、`'wasm-unsafe-eval'`。
- **嵌入方源响应头**：三文件均须 `Access-Control-Allow-Origin`（无凭据可用 `*`）与 JS MIME；**WebKit 坑**：WebKit 26.6 对 CORS 请求也检 `Cross-Origin-Resource-Policy`，发 `same-origin`/`same-site` 会直接拦截加载，须不发或发 `cross-origin`（Chromium/Firefox 不看）；无需 COOP/COEP。
- **失败错误码与超时**：`lite.js` 经 `import()` 加载，404（不存在）、缺 CORS 或被 `script-src` 拦**一律** `ECONNREFUSED`（不会报 `ENOENT`）；`lite.worker.js` 经 `fetch` 拉取，缺 CORS/被 `connect-src` 拦/网络不通报 `ECONNREFUSED`（浏览器不区分），HTTP 404 报 `ENOENT`、其余错误状态或读响应体失败报 `EIO`；CSP 禁 `blob:` Worker 报 `EACCES`（兼容 `new Worker` 抛 `SecurityError` 与 Chromium 静默 `error` 事件）；脚本自身异常或同源启动静默失败报 `EIO`。上述可立即判定的失败在 Chromium 153 实测均 <150 ms 当即拒绝，但 `fetch` 与 `import()` **均无显式启动超时**，服务器挂死不响应时只能等浏览器自身网络超时（不同于 `frame` 的 20 s `ETIMEDOUT`）。
- **为何完整 box 不走此路**：除内核 Worker 与 `rootfs` Range 需额外 CORS 外，宿主页面本身仍须跨源隔离（COOP + COEP），第三方网站嵌入脚本做不到。

## 限制

- **计数与输出上限**：计数沿用 just-bash 默认档（单次 ≤10 万条命令、单循环 ≤10 万次、函数递归 ≤100 层）；总输出由 h5box 另限 ≤16 MiB（`LITE_MAX_OUTPUT`，含管道中间与重定向写文件；just-bash 默认为 256 MiB）；超限一律退 126 结束整行（`||` 接不住）。`seq` 超 10 万直接退 126 不输出，`yes` 满 10 万行静默退 0（故 `yes | head` 会停）。死循环自停（Chromium 约 0.2–0.3 s，Node ~0.5 s，Firefox 见“速度与体积”）。
- **跨线程截止与时钟坑**：截止从页面发命令起算（排队耗尽的直接返 `timedOut: true` 不再跑）。跨线程/跨进程传**墙上时刻**，Worker 取 `min(deadline - Date.now(), timeoutMs)`，防时钟回拨延寿、前跳只影响排队命令；**不可用宿主时钟**（`performance.timeOrigin + performance.now()`），因 Chromium 拨钟后新起或首次读钟的 Worker **相对页面**永久快一整步（工作站实测 +2915 / +3403 ms，见 [testing.md](testing.md)“宿主时钟被拨”）。just-bash 内部语句截止已由补丁改为单调钟 `performance.now()`。
- **中止与丢输出**：中止仅在 shell 下一次停顿（`sleep`、宿主命令、命令结束）生效，纯空转须等上限或截止（默认下 Chromium/WebKit <1 s，Firefox 约 1.3–3.6 s）；**超时或中止时 just-bash 丢弃已有输出**（stdout/stderr 为空，完整 box 会保留结束前输出）。
- **卡死判定（两眼看守）**：页面以单调钟记录所有在途命令截止，设在最晚截止 +5 s 首次检查（仍有未到期命令则推迟，避免排队误杀）；全逾期后再等 5 s 看第二眼（容忍休眠唤醒后页面与 Worker 定时器竞争）；两眼间无任何命令应答才判卡死（约最晚截止 +10 s），终止 Worker，box 永久以 `EIO` 拒绝并触发 `onFailure`（不悄悄换 Worker，防静默丢文件）。仅当命令超截止 >10 s 仍不让出（just-bash 自身 bug）才误报。frame 回退时 frame 消失同样走 `onFailure`（[architecture.md](architecture.md)“隔离的源”）。
- **非流式与文本优先**：管道逐段跑完再传下一段；just-bash 用 JS 字符串存数据，非 UTF-8 字节经 `printf`/管道/stdin 不保证原样保留，字节 `stdin` 按 UTF-8 解码。
- **文件系统错误分流坑**：依赖错误以 `EXXX:` 开头——输出重定向打开失败靠补丁只让该命令退 1（输出到当前 fd 2 去向，如 `2>&1 >只读/f` 进 stdout，`||` 可接），非 errno 错误（程序 bug）仍结束整行；但打开后**写阶段出错**（如写满 `ENOSPC`）just-bash 不转状态，直接以 1 结束整行并回退会话状态。读文件命令（`cat`/`head`/`grep` 等）、输入重定向 `<`/`<>` 及 `tee` 写只读处一律误报 `No such file or directory`。内存 FS 对不存在父目录的重定向顺手建目录。
- **与 bash 差异**（just-bash 3.6.0 实测）：`&` 前台顺序执行；无 `trap`/`jobs`/`kill`/`ps`/`uname`/`id`/`realpath`；`xargs` 不认 `-I` 与 `-n1` 连写（须 `-n 1`）；`ls -l` 不标符号链接；`find` 不认 `-type l` 且不进目录链接（加末尾 `/` 亦然），但 `readlink`、`test -L`、`pwd -P`、`cd -P` 可用；报错偶带 `increase executionLimits.*` 提示。
- **单 Worker 并发**：同 box 多条 `exec` 在单线程内交错执行，一条空转会阻塞同 box 其余命令与文件调用直至触上限或截止（后排命令超时但不毁 box）。

## 速度与体积

工作站实测（Playwright 1.63：Chromium 153 / Firefox 155 / WebKit 26.6；除首行外为提交 `5cb8b92`，3 遍中位数）：

| 项目 | Chromium | Firefox | WebKit |
| --- | --: | --: | --: |
| `boot()` 到拿到 box（含下 `lite.js`、`lite.worker.js`；`7088a6d`，11-28，冷启动 10 遍中位数） | 92 ms | 94 ms | 未量 |
| 空转 `while true; do :; done` 到命令上限 | 185 ms | 3632 ms | 267 ms |
| 5000 次循环（每轮 `[ ]` + 算术赋值） | 76 ms | 1651 ms | 117 ms |
| 连续 200 次 `box.exec('echo hi')` 合计（固定开销 ~0.6–0.8 ms/次） | 117 ms | 154 ms | 127 ms |
| `grep -c 7` / `sort -r … \| head -1` / `wc -l` / `sed -n '$p'`（30 万行 ~2 MB） | 120 / 104 / 36 / 37 ms | 119 / 338 / 63 / 129 ms | 78 / 97 / 30 / 72 ms |

- **Firefox 场景差异与循环慢 ~20× 归因**：处理大文本的单条命令 Firefox 仅慢 1–3.5×；逐句循环则随次数线性增长，每轮约 0.32 ms（对比 Chromium ~0.009 ms、WebKit ~0.016 ms）。循环慢 ~20× 中约 2/3 是 Playwright 调试器给每个 Promise 抓异步栈——关 `javascript.options.asyncstack` 后，空转 3653 → 1307 ms、5000 循环 1619 → 519 ms（真实用户未开 DevTools 应接近此值）；余下 5–7× 在解释器逐句开销本身（关异步栈后 `while true; do :; done` 1236 ms vs 纯内建 `while :; do :; done` 1294 ms，与注册命令路径无关）。
- **体积与拆分约束**（完整启动成本与冷热对照见 [status.md](status.md)“嵌入方启动成本”；`7088a6d` 11-28：`lite.js` 24,746 B / 8,711 B br，`lite.worker.js` 1,313,057 B / 298,018 B br，含 `h5box.js` 共 3 请求 338,712 B br，首条命令不再请求）：
  - **严禁页面侧引用 just-bash**：just-bash 浏览器版已是压缩单文件（1.26 MB），摇树无效（仅导 `InMemoryFs` 也有 909 KB），必须全部留在 `lite.worker.js`。

## 依赖、许可与补丁

- **依赖与许可**（完整清单见 [`NOTICE`](../NOTICE)）：`just-bash` 3.6.0（Apache-2.0，devDependency 钉死版本，打进 `lite.worker.js`；未升 3.6.1，因 3.6.1 的改动均非回退所需，且同样缺下文所需的扩展点与符号链接修复）；浏览器版仅导入 `sprintf-js`/`diff`（BSD-3-Clause）、`turndown`（MIT）与 `node:zlib`（`scripts/build.mjs` 别名至空桩 `src/lite/zlib.ts`）。两个可选原生依赖 `node-liblzma`（LGPL-3.0）与 `@mongodb-js/zstd` 经 `package.json` `overrides` 指到 `tools/empty-package`，不入包也不跑原生构建。**npm 坑**：`overrides` 仅在全新安装时生效，已有检出新增/改动后须删 lock 中对应项重装。

### 补丁

h5box 在加载 `just-bash/dist/bundle/browser.js` 时按精确单点原文打补丁，不 fork（`src/lite/just-bash-patch.ts` 导出 `h5boxHooks`，实现在 `src/lite/shell-hooks.ts`）：

- **三类补丁**：(1) 输出重定向打开失败走 `openFailure`，只让单条命令退 1；(2) 命令截止起点与比较由 `Date.now()` 改 `performance.now()`（3 处原文），防对时拨前提前超时；(3) `executeUserScript` 交 `script` 钩子解 `#!`。
- **为什么必须打补丁**：just-bash 3.6.0/3.6.1 均无上述扩展点——包一层文件系统分不清 `cat` 与执行；自定义命令只按命令名接管；AST 插件看不到运行时算出的脚本路径与 `PATH`；重定向只认内部私有错误类；截止时钟无配置项。
- **打包与 Node 源码双路径坑**：浏览器打包经 `scripts/build.mjs` esbuild `onLoad` 插件；Node 直跑源码须带 `--import ./src/lite/just-bash-register.ts`（`npm run test:unit` 已带）。**Node `worker_threads` 坑**：工作线程不执行 `--import` 模块，线程内须先显式 `import` 该注册文件（见 `tests/unit/lite.test.ts` `threadBox`）。原文找不到、不唯一或漏打补丁均显式抛错。
- **升级 just-bash 时**：核对 `src/lite/just-bash-patch.ts` 五段压缩原文（压缩变量名会变）与语义，并更新 `JUST_BASH_VERSION`。
- **测试入口与浏览器坑**：单测 `tests/unit/lite*.test.ts`（须带 `--import ./src/lite/just-bash-register.ts`），浏览器步骤 `tests/e2e/steps/56-lite*.mjs`（Playwright WebKit 非持久上下文无 OPFS，报 `UnknownError`，`56-lite-mount.mjs` 自动跳过 OPFS 部分）。

## 以后

- **挂载目录余项**：大小写不敏感盘折叠大小写；有 `FileSystemObserver` 时替代 1 s 轮询；嵌套挂载（须替换 `MountableFs` 路由）；`/etc/h5box/agent.md` 列出已挂载目录。
- **按 Range 读镜像文本文件**：用 just-bash 惰性文件在 Worker 内按 Range 读 `rootfs`/快照层文本；三项代价——镜像读取代码进 lite 包、多下一次索引、镜像内程序仍不可跑。
- **最小后台任务**：基于 `exec` promise 实现，但输出仍须结束才拿到。
