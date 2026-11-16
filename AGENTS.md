# AGENTS.md

## 项目导航
- 简介：h5box 是跑在浏览器标签页里的 Linux 兼容内核，目标对标 BrowserPod；独立实现。
- 技术栈：TypeScript（Node ≥ 22.18 直接运行 .ts）、esbuild、Binaryen、C（clang + wasm-ld）。
- ABI：WALI。每个 Linux 系统调用是一个 Wasm import `wali.SYS_*`，结构体布局同 x86-64。
- 浏览器入口：`src/index.ts` 的 `boot()`，返回 `src/api/h5box.ts` 的 `H5Box`。
- Node 入口：`src/node/index.ts`（`bootH5Box`、`createKernel`）；命令行 `bin/h5box.mjs`。
- 内核入口：`src/kernel/kernel.ts`；进程侧入口：`src/runtime/process.ts`。
- 系统调用链：`src/shared/kcalls.ts` 编号 → `src/kernel/sys/*.ts` 实现 →
  `src/runtime/wali/syscalls.ts` 按 WALI 布局适配。
- 信号：在系统调用边界和循环头取。循环头的检查由 `tools/prepare-wasm.mjs` 加进二进制，信号字
  由内核维护（`src/kernel/sigpoll.ts`）。
- 出站网络：内核经 `NetBackend`（`src/kernel/net/backend.ts`）建 TCP 连接；浏览器用 Wisp 客户端
  （`boot({ network: { wisp } })`）连网关子项目 `gateway/`，Node 可直连（`h5box --net direct`）。
- 公网 Portal：`box.share(port, { relay })`（`src/portal/share.ts`、`tunnel.ts`）连中继子项目
  `relay/`。Wisp 编解码在 `src/shared/wisp.ts`，网关与中继共用的接入检查在 `src/node/guard.ts`。
- Node.js 原型：`src/nodejs/`（子项目），产物用 `npm run build:node` 生成。JS 可执行文件不在
  沙箱内，默认不可执行，启动时给 `jsExecutables: true` 才行。
- 可选的第三方产物放 `demo/apps/`（不入库）：BusyBox、bash、git、curl、Lua、SQLite、Vim 的
  .wasm，CA 证书包，Python（`python3.wasm` 加 `python3-lib.tar.gz`），`node.jsexe`。有 BusyBox
  时镜像以它为默认系统（`/bin/sh` 是 ash），自带命令用 `/bin/toolbox <applet>` 调用；测试的
  `boot()` 把程序装到 `/usr/bin`，`bootRootfs()` 用完整镜像，缺哪个就跳过对应测试。
- 共用的测试用例在 `tests/integration/`：`http-cases.ts`、`git-cases.ts`、`python-cases.ts`
  （Node 和浏览器都跑）；测试环境在 `http-box.ts`（`httpBox`、盒外服务器 `outsideServers`）。
- 真实 C 工具链：`tools/toolchain/`（Docker 镜像 `h5box-toolchain`：LLVM 23 + wali-musl），
  在用户工作站的 Docker 里运行；自带测试程序仍是无 libc 的 C，用本机 clang 编译。
- 常用命令：`npm run build`、`npm run typecheck`、`npm test`（单元 + 集成）、
  `npm run test:e2e`（Chromium）、`npm run serve`、`npm run build:programs`（改 C 后）。
- 运行环境：页面必须跨源隔离（COOP: same-origin、COEP: require-corp），否则没有
  SharedArrayBuffer；目前只在 Chromium 验证过。
- 仓库：`h5box/h5box`，默认分支 `main`；在工作分支开发，验证后再合入。

## 项目目录树
```text
h5box/
├── src/
│   ├── api/          公共 API（H5Box、Terminal、Process）与内核链路 link.ts
│   ├── kernel/       内核：进程、信号、内存、管道、tty、设备、加载器、IPC、内核日志、持久化
│   │   ├── fs/       VFS、memfs、procfs、打开文件对象、根文件系统镜像（image、imagefs）
│   │   ├── sys/      系统调用实现（fs / process / signal / net / misc / spawn）
│   │   └── net/      loopback 套接字、HTTP 往返（Portal 用）、出站网络（后端、Wisp 客户端、DNS）
│   ├── runtime/      进程 Worker：WALI 适配、fork / setjmp（Asyncify）、信号投递、JS 可执行文件
│   ├── shared/       内核与进程共用：errno、ABI 常量、编解码、SAB 通道、kcall 编号、Wisp 编解码
│   ├── wasm/         加载时改写 Wasm：内存改为共享导入，导出函数表和全局
│   ├── portal/       Service Worker、页面侧 client、WebSocket 垫片、公网分享（share、tunnel）
│   ├── nodejs/       Node.js 运行时原型（子项目，有自己的 AGENTS.md）：Node 的 lib 之下的绑定
│   └── node/         Node 宿主：worker_threads 平台、直连网络后端、目的地策略、接入检查 guard
├── userland/         自带用户态：toolbox.c（shell + 37 个命令）、wali.h、产物 bin/
├── tests/
│   ├── unit/         纯逻辑单元测试
│   ├── integration/  在 Node 里启动真实内核，跑 C 测试程序、shell 和第三方程序
│   ├── e2e/          Playwright + Chromium 驱动演示页；steps/ 下每个文件一组步骤
│   └── programs/     C 测试程序及其编译产物 bin/
├── tools/            prepare-wasm（Asyncify + 循环头信号检查）、build-programs、mkimage、mkrootfs
│   ├── toolchain/    真实 C 工具链：Dockerfile、wali-cc、各程序的构建脚本、补丁
│   └── nodejs/       Node.js 运行时的构建脚本、Node 自带测试的运行器
├── scripts/          build.mjs（esbuild 打包）、serve.mjs（带 COOP/COEP 的静态服务器）
├── demo/             演示页：xterm 终端、进程面板、Portal 预览与分享
├── gateway/          Wisp 网关（子项目，有自己的 AGENTS.md）：出站网络的服务器端
├── relay/            公网 Portal 中继（子项目，有自己的 AGENTS.md）
├── bin/              h5box.mjs：在本机终端里进入 box
└── docs/             现状、架构、工具链手册、截图
```

## 项目架构图
```mermaid
flowchart TB
  subgraph 运行时
    page["页面：H5Box API（src/api）"]
    sw["Service Worker：Portal（src/portal）"]
    kernel["内核 Worker：Kernel + KernelService（src/kernel）"]
    fs["VFS：memfs / procfs / devfs"]
    io["管道 / tty / 虚拟网络"]
    proc["进程 Worker ×N：ProcessRuntime + WALI 适配（src/runtime）"]
    prog["用户程序 .wasm（共享内存由内核创建并持有）"]
    js["JS 可执行文件（Node.js 原型；无线性内存；默认关闭）"]
    idb[("IndexedDB：与镜像的差异")]
    net["网络后端：Wisp 客户端 / Node 直连"]
    gw["网关 gateway/：Wisp 服务器（令牌、来源、目的地策略）"]
    inet[("外部主机")]
    relay["中继 relay/：按 Host 把访客连接转给页面"]
    visitor[("访客")]
    rootfs[("rootfs.h5img：索引 + 压缩块，Range 按需下载，Cache API 缓存")]
  end
  subgraph 构建
    c["C 源码（userland、tests/programs、第三方程序）"]
    wasm["clang + wasm-ld → .wasm"]
    prep["prepare-wasm：Asyncify（fork / setjmp）+ 循环头信号检查"]
    ts["TypeScript 源码"]
    dist["esbuild → dist/ 三个脚本 + portal.sw.js"]
  end
  page -- "postMessage：调用与事件" --> kernel
  sw -- "端口请求转给页面" --> page
  visitor --> relay -- "一个 WebSocket，每个访客连接一个流" --> page
  kernel --> fs
  kernel --> io
  kernel -- "创建 Worker，下发模块与内存" --> proc
  proc -- "SAB 通道：同步系统调用" --> kernel
  proc --> prog
  proc --> js
  fs --> idb
  fs --> rootfs
  io --> net
  net -- "一个 WebSocket 复用全部连接" --> gw --> inet
  c --> wasm --> prep --> rootfs
  ts --> dist --> page
```

## 项目文档
- `docs/status.md`：功能现状、与 BrowserPod 对照、性能与已知限制、路线图；功能变化时改这里。
- `docs/architecture.md`：架构、镜像格式、Portal 与中继、出站网络、信号、Node.js 原型的设计与评估。
- `docs/toolchain.md`：C 工具链运行手册（构建镜像、编译与预处理、各程序的构建、踩坑记录）。
- `gateway/AGENTS.md`、`relay/AGENTS.md`、`src/nodejs/AGENTS.md`：三个子项目各自的导航与约束。
- `README.md`：简介、快速开始、嵌入方法；保持精简，不随功能更新。
- `CLAUDE.md`：工作流约定（本文件的维护规则、提交格式、开发准则）。
- `docs/demo.png`：演示页截图，README 引用。
- `LICENSE`、`NOTICE`：Apache-2.0 许可证，以及仓库内第三方材料的说明。

## 项目约束
- 提交信息用中文，格式 `type:简短说明` 加 `- 描述` 列表（见 CLAUDE.md）。
- 源码以 `.ts` 扩展名互相导入，由 Node 类型擦除直接运行：不用 enum、参数属性等需转译的语法。
- `src/kernel` 与宿主无关：不直接用 DOM 或 Node API，宿主差异全部走 `platform.ts`。
- 内核只处理 ABI 中立的 kcall；指针与结构体布局只在 `src/runtime/wali` 里出现。例外：`read`
  返回的定长记录流（如 inotify_event）在内核里打包。
- 新增系统调用四处同步：`kcalls.ts` 编号、`kernel/sys/*` 实现、`wali/syscalls.ts` 适配、测试。
- 程序都要过 `tools/prepare-wasm.mjs`：给 fork / setjmp 做 Asyncify，并加循环头信号检查（默认开，
  可对处理过的二进制原地重跑，`--no-signal-poll` 关闭）。Binaryen 不开 `Features.All`。
- `tests/programs/bin/musl-hello.wasm` 故意不带信号检查，重编时加 `--no-signal-poll`；无 libc 的
  程序要用线程就定义 `WALI_THREADS`（`wali.h` 的 `thread_trampoline`）。
- 信号处置值按 WALI 约定：SIG_DFL = 0，SIG_IGN = -2（1 可能是真实的函数表索引）。
- 沙箱的边界是 WebAssembly：不受它约束的执行方式（JS 可执行文件）必须默认关闭，由嵌入方显式开启。
- 产物默认 minify：盒内可见的名字不得取自类名或函数名。
- 改 `userland/`、`tests/programs/` 的 C 代码后重跑 `npm run build:programs` 并提交产物。
- 合并前必须通过 `npm run typecheck`、`npm test`、`npm run test:e2e`，带和不带 `demo/apps` 各一遍。
- 许可证是 Apache-2.0：打进产物的依赖只用宽松许可（MIT、BSD、Apache-2.0），copyleft 代码不进内核
  和浏览器端的包；新增第三方材料要记进 NOTICE。
- 不使用 BrowserPod 的任何代码或资源（其许可禁止再分发与逆向），只依据公开资料独立实现。
- 第三方产物（`demo/apps/`）不入库；模型标识和个人信息不写进提交、代码和文档。
- 实现类子任务交给子代理并行完成，各用独立 worktree；主会话只做拆分、合并、回归。
- 子代理不改 AGENTS.md、README.md、docs/status.md；文档由主会话在合并时统一更新。
- 并行任务新增 kcall 前由主会话分配号段；已用 124–126、140–142、150–178、180、230–231。通道头
  第 15 字是 `CH_CANCEL`，再用头部的字要先协调。
- 联网只经 `NetBackend`：内核不直接用宿主的网络 API；wisp-js（LGPL）只在 `gateway/` 里用。
- 不重复实现：Wisp 编解码只在 `src/shared/wisp.ts`，WebSocket 接入检查只在 `src/node/guard.ts`。
- 包装或转发对象（如给 Platform 加日志）时用展开保留未知成员，别的分支新增的可选接口才不会丢。
- 工具链镜像以仓库里的 Dockerfile 为准：合并改动后在工作站重建镜像并重编受影响的程序。
- 浏览器端测试程序不开 TCP 监听（演示页会预览每个监听端口），需要套接字时用 UNIX 套接字。例外：
  Portal 和 HTTP 步骤必须监听端口，结束时要停掉服务器并确认 Portal 已消失。
- 浏览器测试的新步骤写成 `tests/e2e/steps/*.mjs`（默认导出 `async (ctx) => {}`），不直接改 run.mjs。
- C 程序只用 `tools/build-programs.mjs` 构建，产物与检出目录无关；合并后由主会话统一重编。
- 在工作分支集成；每一波验证通过后由主会话直接合入 `main` 并推送。

## 项目记忆
- 11-16 03:55 用户决定：项目叫 h5box（实例叫 box，自带程序叫 toolbox），仓库 `h5box/h5box`，
  默认分支 `main`。
- 11-16 04:45 用户决定：token 有限，实现交给子代理并行，主会话规划与合并；先做能跑真实命令行
  程序的沙箱；每波验证后直接合 `main`；README 精简且不常改，日常只维护本文件。
- 11-16 04:45 环境：用户的工作站（Ubuntu 24.04、24 核、有 Docker）已授权；工具链只在它的
  Docker 里运行，产物在 `~/h5box-toolchain/`（集成用其中的 `main/`），不改动宿主系统。
- 11-16 08:20 用户决定：开源许可 Apache-2.0；出站网络用 Wisp 协议。
- 11-16 09:15 用户决定：休息期间直接推进第四波，内容由主会话定。主会话的理解：授权只管当时那
  一波，之后每一波仍要等用户确认。
- 架构变动（细节都在 docs/architecture.md）：进程 Worker 脚本只取一次（blob URL）；进程内存由
  `mempool.ts` 回收复用；根文件系统是 `.h5img` 镜像，memfs 是可写层，持久化只存与镜像的差异；
  setjmp 状态随 jmp_buf 走；出站网络的 DNS 给替身地址（198.18.0.0/15），10.0.2.2 是后端的回环。
- 11-16 12:00 架构变动：第四波合入 Python、公网 Portal 中继、循环头信号检查、Node.js 原型（JS
  可执行文件、spawn 与 wait_events）。JS 可执行文件不在沙箱内，主会话在合并时改成了默认关闭。
- 11-16 12:00 评估：Node.js 走“Node 自己的 lib 加我们的 internalBinding”这条路，原型约 0.2 份，
  补齐还要约 1.5–2 份；要跑不可信的 JS 还得先做与页面源的隔离。
- 11-16 15:23 用户决定：Node.js 要做，继续。第五波：Node 的 TLS/https/crypto、worker_threads 与
  兼容性、把 box 放进专用源的 iframe（`boot({ frame })`）、Node 和 Python 碰到的内核缺口。
- 11-16 16:10 环境：工作站上跑着演示容器 `h5box-demo`（`~/h5box-toolchain/demo-w4/`，只绑回环：
  8080 页面、8090 网关、8091 中继）；那台机器的 DNS 是 fake-IP 代理，网关要带 `--allow-net`。
- 踩坑：云端会话容器装不了 LLVM ≥ 21，真实工具链只能在工作站上跑；容器 4 核 15 GB，几个子代理
  同时跑测试会被 OOM 杀进程，重的回归等它们结束再跑。
- 踩坑：Chromium 每页约 123 个 WebAssembly 内存，且要等 GC 才释放；同时存活约 120 个进程的上限
  仍在。JS 进程不占这个额度，但也没有内存上限。
- 踩坑：wali-musl 的毛病都用 `tools/toolchain/patches` 修：main 返回不刷 stdio、fcntl 的 int
  参数、SSIZE_MAX 是 64 位、posix_spawn 要改用 fork、分离线程退出漏栈；prctl 的可变参数未修。
- 踩坑：`helpers.boot()` 的裸环境要先 `busybox --install -s`，git 还要 `/usr/libexec/git-core`
  下的链接；演示镜像里都已装好。
- 踩坑：盒内 CLOCK_REALTIME = 宿主时间 + 偏移，偏移存在 doorbell 页第 8–15 字节。
- 踩坑：Chromium 里被移除的 iframe，MessagePort 关闭和 pagehide 都不可靠，用 Web Lock 判断文档
  是否还在。
- 踩坑：Wisp 没有“已连接”确认和半关闭，下行只有 Chromium（WebSocketStream）能反压。
- 踩坑：暂停读取的 Node 套接字看不到对端的 RST，中继要主动复位对应的流。
- 踩坑：循环头检查里的调用必须放在热循环之外（循环里有调用，V8 就少用寄存器，慢 13–45%）；不能
  取信号时（实例启动、Asyncify 倒带）运行时要先清零自己的信号字，否则死循环。
- 踩坑：浏览器的栈比 Python 的 C 栈先用完，经 C 的深递归直接 SIGSEGV；测 REPL 要等屏幕不再变化
  再按键，否则回车被当成粘贴。
- 踩坑：shell 遇到 ENOEXEC 会把文件当脚本再试一次，拒绝执行某类文件要用 EACCES。
- 踩坑：云端会话容器出网的 TLS 被本机代理重签。盒内连真实互联网：直连后端加 `allowPrivate`，
  信任 `/root/.ccr/ca-bundle.crt`；curl 也可用 `-x http://10.0.2.2:<代理端口>`。
- 踩坑：子代理的命令行里出现 git 字样可能被 worktree 隔离检查拦下；它的提交也可能被权限系统
  拒绝，这时改动留在暂存区，主会话审过后用 `git -C <worktree> diff --cached` 取补丁合并。
- 踩坑：主会话不要 `cd` 进子代理的 worktree（会话的主目录会被切过去），一律用 `git -C`。
- 踩坑：工作站下载源码可能很慢，复用已校验的源码包；关掉后台会话不一定停掉容器，用 `docker ps`
  确认。
