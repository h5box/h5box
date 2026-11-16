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
- 出站网络：内核经 `NetBackend`（`src/kernel/net/backend.ts`）建 TCP 连接；浏览器用 Wisp 客户端
  （`boot({ network: { wisp } })`）连网关子项目 `gateway/`，Node 可直连（`h5box --net direct`）。
- 可选的第三方程序放 `demo/apps/`（BusyBox、bash、git、curl、Lua、SQLite、Vim 的 .wasm 和 CA
  证书包，不入库）：有 BusyBox 时镜像以它为默认系统（`/bin/sh` 是 ash），自带命令用
  `/bin/toolbox <applet>` 调用；测试的 `boot()` 把它们装到 `/usr/bin`，`bootRootfs()` 用完整
  镜像，缺哪个就跳过对应测试。
- HTTP 与联网用例：`tests/integration/http-cases.ts`（用例，Node 和浏览器共用）、`http-box.ts`
  （测试环境：`httpBox`，以及把服务器放在另一个 box 里并桥接到本机端口的 `outsideServers`）。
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
│   │   ├── sys/      系统调用实现（fs / process / signal / net / misc）
│   │   └── net/      loopback 套接字、HTTP 往返（Portal 用）、出站网络（后端接口、Wisp 客户端、DNS）
│   ├── runtime/      进程 Worker：WALI 适配、fork / setjmp（Asyncify）、信号投递
│   ├── shared/       内核与进程共用：errno、ABI 常量、编解码、SAB 通道、kcall 编号
│   ├── wasm/         加载时改写 Wasm：内存改为共享导入，导出函数表和全局
│   ├── portal/       Service Worker、页面侧 client、WebSocket 客户端和注入 Portal 页面的垫片
│   └── node/         Node 宿主：worker_threads 平台、便捷函数、直连网络后端与目的地策略
├── userland/         自带用户态：toolbox.c（shell + 37 个命令）、wali.h、产物 bin/
├── tests/
│   ├── unit/         纯逻辑单元测试
│   ├── integration/  在 Node 里启动真实内核，跑 C 测试程序和 shell
│   ├── e2e/          Playwright + Chromium 驱动演示页
│   └── programs/     C 测试程序及其编译产物 bin/
├── tools/            prepare-wasm（Asyncify）、build-programs、mkimage、mkrootfs、fetch-wali-apps
│   └── toolchain/    真实 C 工具链：Dockerfile、wali-cc、各程序的构建脚本、补丁
├── scripts/          build.mjs（esbuild 打包）、serve.mjs（带 COOP/COEP 的静态服务器）
├── demo/             演示页：xterm 终端、进程面板、Portal 预览
├── gateway/          Wisp 网关（子项目，有自己的 AGENTS.md）：出站网络的服务器端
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
    idb[("IndexedDB：与镜像的差异")]
    net["网络后端：Wisp 客户端 / Node 直连"]
    gw["网关 gateway/：Wisp 服务器（令牌、来源、目的地策略）"]
    inet[("外部主机")]
    rootfs[("rootfs.h5img：索引 + 压缩块，Range 按需下载，Cache API 缓存")]
  end
  subgraph 构建
    c["C 源码（userland、tests/programs）"]
    wasm["clang + wasm-ld → .wasm"]
    prep["prepare-wasm：Asyncify（fork / setjmp）"]
    ts["TypeScript 源码"]
    dist["esbuild → dist/ 三个脚本 + portal.sw.js"]
  end
  page -- "postMessage：调用与事件" --> kernel
  sw -- "端口请求转给页面" --> page
  kernel --> fs
  kernel --> io
  kernel -- "创建 Worker，下发模块与内存" --> proc
  proc -- "SAB 通道：同步系统调用" --> kernel
  proc --> prog
  fs --> idb
  fs --> rootfs
  io --> net
  net -- "一个 WebSocket 复用全部连接" --> gw --> inet
  c --> wasm --> prep --> rootfs
  ts --> dist --> page
```

## 项目文档
- `docs/status.md`：功能现状、与 BrowserPod 对照、性能与已知限制、路线图；功能变化时改这里。
- `docs/architecture.md`：架构说明、能运行什么程序、开发与测试方法、参考资料。
- `docs/toolchain.md`：C 工具链运行手册（构建镜像、编译与预处理程序、踩坑记录）。
- `gateway/AGENTS.md`：网关子项目的导航、安全约束和 wisp-js 的坑。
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
- 会 fork / setjmp 的程序必须先过 `tools/prepare-wasm.mjs`；Binaryen 不开 `Features.All`。
- 信号处置值按 WALI 约定：SIG_DFL = 0，SIG_IGN = -2（1 可能是真实的函数表索引）。
- 产物默认 minify：盒内可见的名字不得取自类名或函数名。
- 改 `userland/`、`tests/programs/` 的 C 代码后重跑 `npm run build:programs` 并提交产物。
- 合并前必须通过 `npm run typecheck`、`npm test`、`npm run test:e2e`。
- 许可证是 Apache-2.0：打进产物的依赖只用宽松许可（MIT、BSD、Apache-2.0），copyleft 代码不进内核
  和浏览器端的包；新增第三方材料要记进 NOTICE。
- 不使用 BrowserPod 的任何代码或资源（其许可禁止再分发与逆向），只依据公开资料独立实现。
- 第三方二进制（`demo/apps/`）不入库；模型标识和个人信息不写进提交、代码和文档。
- 实现类子任务交给子代理并行完成，各用独立 worktree；主会话只做拆分、合并、回归。
- 子代理不改 AGENTS.md、README.md、docs/status.md；文档由主会话在合并时统一更新。
- 并行任务新增 kcall 前由主会话分配号段；已用到 178（124–126、140–142、150–178）。
- 联网只经 `NetBackend`：内核不直接用宿主的网络 API；wisp-js（LGPL）只在 `gateway/` 里用。
- 包装或转发对象（如给 Platform 加日志）时用展开保留未知成员，别的分支新增的可选接口才不会丢。
- 工具链镜像以仓库里的 Dockerfile 为准：合并改动后在工作站重建镜像并重编受影响的程序。
- 浏览器端测试程序不开 TCP 监听（演示页会预览每个监听端口），需要套接字时用 UNIX 套接字。例外：
  Portal 和 HTTP 步骤必须监听端口，结束时要停掉服务器并确认 Portal 已消失。
- 浏览器测试的新步骤写成 `tests/e2e/steps/*.mjs`（默认导出 `async (ctx) => {}`），不直接改 run.mjs。
- C 程序只用 `tools/build-programs.mjs` 构建，产物与检出目录无关；合并后由主会话统一重编。
- 在工作分支集成；每一波验证通过后由主会话直接合入 `main` 并推送。

## 项目记忆
- 11-16 03:45 用户决定：项目改名 h5box（原名与 Docker LinuxKit 重名）；实例叫 box，自带程序叫
  toolbox。
- 11-16 03:55 用户决定：仓库改名 `h5box/h5box`，默认分支改为 `main`。
- 11-16 04:12 架构变动：进程 Worker 脚本启动时只取一次，经 blob URL 复用；不允许 blob worker
  的站点传 `cacheWorkerScript: false`。
- 11-16 04:25 用户决定：token 预算有限，先估算再动手；实现交给子代理并行，主会话规划与合并。
- 11-16 04:45 用户决定：先做能跑真实命令行程序的沙箱，Node.js 后置；每波验证后直接合 `main`；
  README 精简且不常改，日常只维护本文件。
- 11-16 04:45 环境：用户的工作站（Ubuntu 24.04、24 核、有 Docker）已授权；工具链只在它的
  Docker 里运行，产物在 `~/h5box-toolchain/`，不改动宿主系统。
- 踩坑：云端会话容器装不了 LLVM ≥ 21（本机 clang 20 的 wasm32 目标 long 是 32 位，编不了
  wali-musl），真实工具链只能在工作站上跑。
- 11-16 05:25 架构变动：第一波合入 epoll/eventfd/timerfd、pty、inotify；进程内存改由
  `mempool.ts` 回收复用，通道的 DEAD 状态保证死进程的线程不再回到用户代码。
- 踩坑：Chromium 每页约 123 个 WebAssembly 内存，且要等 GC 才释放；同时存活约 120 个进程的
  上限仍在。
- 11-16 05:45 架构变动：真实 C 工具链落地，BusyBox 1.36.1 在浏览器里跑通；它暴露的缺口记在
  `docs/status.md`。
- 11-16 06:30 架构变动：根文件系统改为单文件镜像 `.h5img`（索引 + 256 KiB 压缩块），挂载时按
  索引填充 memfs，memfs 仍是可写层；清单格式已删除，格式说明在 `docs/architecture.md`。
- 踩坑：wali-musl 的 main 返回后不刷 stdio、fcntl 读错 int 参数，已用 `tools/toolchain/patches`
  修掉；prctl 的可变参数有同类问题，未修。
- 踩坑：演示镜像里 BusyBox 的 applet 和 git 布局已装好；只有 `helpers.boot()` 的裸环境还要先
  `busybox --install -s`，git 还要 `/usr/libexec/git-core` 下的链接（见 build-git.sh 开头）。
- 踩坑：子代理的命令行里出现 git 字样（比如在盒内跑 git）会被 worktree 隔离检查拦下，改用测试
  文件驱动。
- 11-16 07:20 架构变动：第二波合入 BusyBox 暴露的内核缺口（1 号进程 init、挂载表、IPC、内核
  日志、signalfd 等）、bash 5.3、git 2.56；setjmp 的状态改为随 jmp_buf 内容走。
- 踩坑：盒内 CLOCK_REALTIME = 宿主时间 + 偏移，偏移存在 doorbell 页第 8–15 字节。
- 11-16 08:20 用户决定：开源许可 Apache-2.0；出站网络改用 Wisp 协议（内核自实现客户端，网关用
  现成的 Wisp 服务端）。
- 11-16 08:20 架构变动：Portal 支持流式响应、`box.connect`、WebSocket（SW 向 Portal 页面注入
  垫片）；默认系统以 BusyBox 为基础，持久化按与下层的差异保存并记 whiteout。
- 踩坑：Chromium 里被移除的 iframe，MessagePort 关闭和 pagehide 都不可靠，用 Web Lock 判断文档
  是否还在。
- 11-16 08:55 架构变动：出站网络合入。DNS 服务器（10.0.2.3）给名字分配 198.18.0.0/15 的替身
  地址，连接时换回名字交给后端解析；10.0.2.2 是后端所在机器的回环。
- 踩坑：Wisp 没有“已连接”确认和半关闭，下行只有 Chromium（WebSocketStream）能反压；细节在
  `docs/architecture.md` 的“出站网络”。
- 踩坑：云端会话容器出网只有本机的 HTTPS 代理（CONNECT，TLS 由代理重签）。盒内要连真实互联网：
  直连后端加 `allowPrivate`，curl 用 `-x http://10.0.2.2:<代理端口>` 和代理的 CA 包。
