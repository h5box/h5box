# AGENTS.md

## 项目导航
- 简介：h5box 是跑在浏览器标签页里的 Linux 兼容内核（对标 BrowserPod，独立实现）；也给外部 AI agent
  当执行沙箱：模型循环在 box 外，box 只执行命令、改文件（`docs/agent.md`）。仓库 `h5box/h5box`，默认分支 `main`。
- 技术栈：TypeScript（Node ≥ 22.18 直接运行 .ts）、esbuild、Binaryen；程序用 C/C++、Rust 编（clang + wasm-ld）。
- ABI：WALI，每个 Linux 系统调用是 Wasm import `wali.SYS_*`，布局同 x86-64；WASI preview1 程序也直接跑（`docs/wasi.md`）。
- 入口：浏览器 `src/index.ts` 的 `boot()` → `src/api/h5box.ts` 的 `H5Box`；Node `src/node/index.ts`
  （`bootH5Box`、`createKernel`）、命令行 `bin/h5box.mjs`；内核 `kernel/kernel.ts`，进程 `runtime/process.ts`。
- 系统调用链：`shared/kcalls.ts` 编号 → `kernel/sys/*.ts` → `runtime/wali/syscalls.ts`（套接字 `sockets.ts`）；
  信号在调用边界和循环头取（`kernel/sigpoll.ts`）。只读打开的 memfs 文件由线程自己读（租约：`kernel/lease.ts`，`docs/compat.md`）。
- 进程启动（`docs/process-start.md`）：进程或线程干净结束后 Worker 回池子（`kernel/workerpool.ts`），`workerReuse` 默认开；
  内存池空闲时只清写过的；Node 宿主：新 Worker 经 load 钩子取擦好的 JS，node 用宿主留的 V8 代码（`runtime/codecache.node.ts`）。
- 进程间不共享内存：描述符 `net/scm.ts`、命名信号量 `sys/psem.ts`、文件锁 `fs/locks.ts`；`MAP_SHARED` 是副本，冲突得 `ENODEV`。
- agent 接口：`box.exec`（超时、AbortSignal 结束整棵进程树，输出截头尾）、`writeStdin`、`kill`、`terminate`；`src/agent/`
  （`h5box/agent`、`h5box/agent/mcp`）：shell 会话、后台进程、文件工具、三种适配、远程通道与 MCP，见 `src/agent/AGENTS.md`。
- 出站网络（`NetBackend`，`net/backend.ts`）：Wisp 网关 `gateway/`（`network: { wisp, dns }`，UDP 按端口放行）；
  Node 用 `--net direct`；免网关 fetch 网络（`network: { fetch }`，`net/fetch*.ts`：tlsproxy 终结 TLS，`inject`、
  按主机的 `handler`、`allow` 白名单、`route.ts` 分流）；不许跨域的站点（git）经 `tools/cors-proxy.mjs`（用户自己部署）。
- Portal（`src/portal/`）：SW 把 `/__portal__/<box>/<端口>/` 转进 box，前端路由不用配 base（`routing.ts`）；
  `enablePortals({ csp })` 追加 CSP（非边界）；`stopPortal` 停服务；`capturePortal` 截图（页面自绘）；`share` 走 `relay/`
- 媒体：`/dev/webcodecs`（`kernel/webcodecs*.ts`，ffmpeg 经它）；声音 `/dev/dsp`（`kernel/dsp.ts`，只播放）。
- 外部存储（`fs/extfs.ts`、`fs/localdir.ts`、`shared/dir-access.ts`）：`box.mount` 挂 Blob（只读）、OPFS、宿主目录、
  目录句柄，就地读写（执行位与链接来自 git 覆盖层）；`local` 子目录在内存，给 `localVolume` 落卷里；改后调 `box.invalidate`；重叠的成组。
- 资源上限（`docs/limits.md`）：rlimit 生效；`boot({ limits })` 管 box 的内存、进程、任务、文件字节与节点数，命令的 `limits`
  管它的进程树；检查在 `kernel/limits.ts`，CPU 计量 `kernel/acct.ts`；`box.usage()`、`box.onLimit()`。
- 宿主命令（`docs/host-commands.md`）：`boot({ commands })`、`box.registerCommand` 把嵌入方的函数注册成 box 里的命令；
  box 里是 `/usr/local/bin/<名字>` 的桩（toolbox 的 hostcmd），经 `/dev/hostcmd`（`kernel/hostcmd.ts`）到页面。
- 快照（`docs/snapshots.md`，`kernel/snapshot.ts`）：`box.snapshot()` 建内存检查点、就地回滚；导出为一层镜像，
  `boot({ snapshot })` 从它启动，`box.clone()` 克隆；agent 的 checkpoint/rollback 与远程的 `snapshot.*`。
- 审计（`docs/audit.md`，`kernel/audit.ts`）：`boot({ audit })` 按进程与命令记 exec、文件、出网、监听、上限、工具调用、回滚。
- 隔离的源：`boot({ frame })`（`api/frame.ts`、`src/frame/`）把内核、存储、Portal 放进专用源的 iframe（可放进 `parent`），出网由
  CSP 限定；frame 页带 DIP（Chromium 137 起嵌入页不必隔离）；起不来 `ETIMEDOUT`，被嵌入页 CSP 拦下 `EACCES`，frame 没了 `EIO`。
- 精简 box（`docs/lite.md`、`src/lite/`）：没有共享内存时 `boot({ fallback: 'lite' })` 给 `LiteBox`（看 `mode`）：
  just-bash 加内存文件，在专用 Worker 里（跨源时从 blob: 起）；能挂页面给的目录（`lite/dirfs.ts`）、认 `#!`；要内核的接口报 `EOPNOTSUPP`。
- Node.js（`src/nodejs/`）：`npm run build:node` 生成 `node.jsexe` 等 3 个文件；默认关（`jsExecutables`）。
- 镜像（`fs/image.ts`，`.h5img` 版本 3：每块带 SHA-256）：`boot({ rootfs, rootfsSha256 })` 按嵌入方给的摘要
  核对读到的每个字节；`tools/mkrootfs.mjs` 打（`--programs`、`--wheels` 按清单带依赖，`--extra` 放文件，`docs/images.md`）。
- 用户态：默认 BusyBox（`/bin/sh` 是 ash，自带 `/bin/toolbox <applet>`）；GNU 工具、rg、fd 等按需下载（登记表
  `tools/userland.mjs`）。第三方产物放 `demo/apps/`，测试的 `boot()` 装到 `/usr/bin`。
- 工具链：C/C++ `tools/toolchain/`、Rust 在其 `rust/`，工作站 Docker 镜像 `sc3`（Rust 的 `-rust:sc3`；LLVM 23、
  dlopen 255 个库、共享库与 C++ 异常、`posix_spawn` 不 fork；升级后重跑 `check-dl.py`），集成一道用 `w10`。测试程序无 libc。
- 常用命令（`npm run`）：`build`、`serve`、`build:programs`、`build:rootfs`、`pack:dist`、`test:compat`。
- 核心验证命令：`npm run regress`（按相对 `origin/main` 的改动挑；`-- --plan` 看计划、`-- full` 整套、`-- --lane <道>` 单跑）；
  有 Docker 的机器上 `npm run regress:docker`（各道一个容器同时跑；工作站入口见记忆的环境一条）；手册 `docs/testing.md`。
  单个文件换 `test:unit`、`test:integration` 的通配或 `test:e2e` 的 `STEPS=`、`STEP_FILES=`；程序包解进 `demo/apps/`。
- 测试：共用用例 `tests/integration/*-cases.ts`（Node 和浏览器都跑），环境 `http-box.ts`；夹具 `tests/fixtures/<名>/`
  （lockfile 入库，`tools/nodejs/fetch-fixtures.mjs` 取，缺了就跳过）；对真实互联网的手工检查 `tests/e2e/demo-smoke.mjs`。
- 运行环境：页面（或 frame）要跨源隔离且是安全上下文（https 或 localhost）；否则 boot() 以 `EOPNOTSUPP` 拒绝或回退到精简 box。
  测的 WebKit 是 Linux 构建（矩阵见 architecture.md“浏览器差异”）；真 Safari 与移动版没测。
- 排查卡住：`boot({ trace: true })` 打印每个系统调用；`box.processes()` 的 `threads`（`request` 是内核没接手，`response`
  是线程没取走）；`dmesg` 的 `waitAsync:` 行；`KernelOptions.stats` 记调用与耗时；池子 `KernelService.workerPool()`。

## 项目目录树
```text
h5box/
├── src/
│   ├── api/          公共 API（H5Box、exec、Terminal、Process）、内核链路 link、fetch 注入、git 覆盖层、frame、
│   │                 hostcmd（宿主命令的页面一侧）、isolation（共享内存自查）、audit（box.audit）
│   ├── agent/        给外部 agent 的工具（子项目，有 AGENTS.md）：会话、文件工具、适配、MCP、remote/（远程通道）
│   ├── kernel/       内核：进程、信号、内存、管道、tty、设备、加载器、IPC、上限与计量、快照、审计
│   │                 禁：import Node 模块；浏览器专有的 API 出 *.web.ts
│   │   ├── *.ts      kernel、service、lease（租约）、workerpool（Worker 复用池）、mempool 与 mm（内存池、写过的范围）、
│   │   │             audit、hostcmd（/dev/hostcmd）、snapshot、limits、acct、sigpoll、webcodecs、dsp、dl（装库）
│   │   ├── fs/       VFS、memfs、procfs、镜像与层（image、imagefs）、外部存储（extfs、blobs、localdir）、locks
│   │   ├── sys/      系统调用实现（fs / process / signal / net / misc / spawn / psem / dl）
│   │   └── net/      套接字、UDP、端口表、scm、netlink（最小）、出站网络（后端、Wisp、DNS、fetch 网络与证书、路由）
│   │                 禁：box 的连接绕过 NetBackend（backend.ts）直接用宿主的 fetch、WebSocket
│   ├── runtime/      进程 Worker（worker-main：复用时依次跑多个进程）：WALI/WASI 适配、fork/setjmp、信号、JS 程序、装库（dl）
│   │   └── wali/     WALI 适配。禁：指针与结构体布局出这里（例外：内核打包 read 的定长记录流、直接读写 /dev/webcodecs 帧区段）
│   ├── shared/       内核与进程共用：errno、ABI、编解码、SAB 通道、kcall 编号、目录句柄访问与重叠分组、统计、hosts、netif（接口表）；
│   │                 wisp、tls-hello（ClientHello）、wsframe（WebSocket 帧）。禁：别处另写这三样的编解码
│   ├── wasm/         加载时改写 Wasm：内存改为共享导入，导出函数表和全局
│   ├── portal/       Service Worker、页面侧 client、WebSocket 垫片、前端路由、截图、公网分享
│   ├── frame/        frame 页面（专用源上）：启动内核、加 CSP、注册并回答 Portal 的 SW
│   ├── display/      显示：合成、仲裁、登记、画师；screen、shell、desktop、webwin、tasks、notepad、files/。内核只经 host.ts
│   ├── gpu/          GPU Worker：命令环，GLES、EGL→WebGL 2，webgpu.h→WebGPU；C 侧 toolchain/gles/、webgpu/
│   ├── audio/        声音的页面一侧（→ audio.js、audio.worklet.js）；serial/ 串口的驱动与页面入口（→ serial*.js）
│   ├── lite/         精简 box：LiteBox（→ lite.js）、Worker 的服务（→ lite.worker.js）、目录挂载与符号链接、just-bash 补丁
│   │                 禁：just-bash 出 Worker 一侧、不走 just-bash/browser；改它不经 just-bash-patch.ts
│   ├── nodejs/       Node.js 运行时（子项目，有 AGENTS.md）：Node 的 lib 之下的绑定
│   └── node/         Node 宿主：worker_threads 平台、直连网络、宿主目录、目的地策略、guard
│                     禁：别处另写接入检查与服务器命令行的公共参数（guard.ts，网关、中继、示例共用）
├── userland/         自带用户态：toolbox.c（shell + 37 个命令，另有宿主命令的桩 hostcmd）、wali.h、产物 bin/
├── examples/、bin/   agent-remote（服务器示例、多用户 MCP 边车 sidecar.ts）；h5box.mjs（在本机终端里进入 box）
├── tests/
│   ├── unit/         纯逻辑单元测试；integration/ 在 Node 里启动真实内核，跑 C 测试程序、shell 和第三方程序
│   ├── e2e/          Playwright 驱动演示页（三种浏览器）；steps/ 每组一个文件
│   ├── compat/       agent 常用命令清单、与真实 Linux 的比对与基线、系统调用画像；fixtures/ 是夹具的来源
│   └── programs/     C 测试程序及产物 bin/（进镜像；子目录 dl/、py/、cxx/ 的夹具不进）；native/ 在真实 Linux 上编
├── tools/            prepare-wasm、build-programs、mkimage、mkrootfs、wheels、userland.mjs（按需程序登记表）、
│                     cors-proxy.mjs（跨域代理）、empty-package/（空包）、release/（出发版附件）。禁：被 src/ 导入
│   ├── toolchain/    C/C++ 工具链：wali-cc、构建脚本、补丁、node-native/、ffmpeg/、wheels/（包配方）、wayland/（显示的客户）
│   │   └── rust/     Rust 工具链、std 与 rustix 补丁、rg、fd、ArtCraft、wgpu、eframe、h5box-wgpu（接 libwebgpu）
│   └── nodejs/       Node.js 运行时的构建（含打包 npm）、夹具获取、Node 自带测试的运行器
├── scripts/          build.mjs（esbuild 打包）、serve.mjs（静态服务器：COOP/COEP，frame 页面另发 DIP）
├── demo/             演示站：首页 index.html 是桌面（desktop.ts，只用公开接口）；dev.html 是开发者视图（xterm、进程、
│                     Files、Portal、活动面板），浏览器步骤都开它；apps/ 放第三方产物，禁入库
├── gateway/          Wisp 网关（子项目，有 AGENTS.md）：出站网络的服务器端。禁：wisp-js（LGPL）出这里
├── relay/            公网 Portal 中继（子项目，有 AGENTS.md）
├── LICENSES/         MIT.txt：链接进第三方程序的自有源文件可另按 MIT（`Apache-2.0 OR MIT`；wali_rt.c 是 MIT）
└── docs/、prototypes/ 现状、架构、各专题手册、截图，`tasks/` 交出去做的任务书；调研留下的原型（不接进构建）
```

## 项目架构图
```mermaid
flowchart TB
  subgraph 外部
    srv["嵌入方后端：模型循环、ToolkitHub、MCP（src/agent/remote、mcp.ts）"]
    model[("模型 API")]
    gw["网关 gateway/：Wisp 服务器"]
    relay["中继 relay/：按 Host 转访客连接"]
    inet[("外部主机")]; visitor[("访客")]
  end
  subgraph 页面
    agent["agent 层 dist/agent.js：Toolkit、shell 会话、文件工具、适配、serveToolkit"]
    page["嵌入页面：H5Box API（src/api）"]
    frame["frame 页面（可选，专用源）：CSP，托管内核、存储与 Portal"]
    sw["Service Worker：Portal"]
    lite["精简 box 的 Worker（没有共享内存时）：just-bash + 内存文件"]
  end
  subgraph 内核与进程
    kernel["内核 Worker：Kernel + KernelService；上限检查、CPU 采样、审计（limits、acct、audit）"]
    pool["Worker 池与内存池（workerpool、mempool）：进程结束后 Worker 与内存留给下一个"]
    fs["VFS：memfs / procfs / devfs / extfs；快照：检查点、导出为一层镜像（snapshot）"]
    ext["外部存储驱动：Blob、OPFS、宿主目录、本地目录（目录句柄 + git 覆盖层）"]
    net["NetBackend：Wisp / Node 直连 / fetch 网络（tlsproxy 辅助进程 + HttpBridge）"]
    proc["进程 Worker ×N：ProcessRuntime + WALI 适配"]
    prog["用户程序 .wasm（C、Rust；共享内存由内核创建并持有）"]; snd["声音 audio.js（按需）：/dev/dsp 的环 → AudioWorklet"]
    js["JS 可执行文件 Node.js（默认关闭）→ 原生库：TLS、Brotli、zstd、nghttp2、SQLite"]
    idb[("卷的存放处：嵌入方给，如 IndexedDB")]; rootfs[("rootfs.h5img：Range 按需下载，Cache API 缓存")]
    disp["显示 display.js（按需进内核）：Wayland 子集、窗口、程序登记、剪贴板；显示 Worker 画、外壳画框与桌面、GPU Worker 画 GL、WebGPU"]
  end
  srv --> model
  srv -- "工具调用：页面发起的 WebSocket" --> agent
  agent -- "公共 API：exec、文件、kill" --> page
  page -- "postMessage：调用与事件" --> kernel
  page -. "frame 模式：MessagePort" .-> frame -.-> kernel
  page -. "回退（fallback: lite）：调用与事件" .-> lite
  sw -- "端口请求（预览、桌面的网页窗口）" --> page
  visitor --> relay -- "一个 WebSocket，每个访客一个流" --> page
  kernel --> fs --> ext
  fs --> idb & rootfs
  kernel --> pool -- "复用或新建的 Worker，下发模块与内存" --> proc
  proc -- "SAB 通道：同步系统调用" --> kernel
  proc --> prog & js
  proc -- "Wayland：套接字、memfd" --> disp -- "host.ts" --> kernel; disp -. "attach：绘制、键鼠" .-> page
  kernel -. "/dev/hostcmd：宿主命令交给页面的函数" .-> page
  kernel --> net -- "fetch() / WebSocket（CORS）" --> inet
  net -. "inject、handler：交给页面" .-> page
  net -- "Wisp：一个 WebSocket" --> gw --> inet
  src["构建：C / Rust → clang、rustc + wasm-ld → prepare-wasm"] --> rootfs
  ts["构建：TypeScript → esbuild → dist/：h5box、agent、lite、三个 Worker、SW、frame"] --> page
```

## 项目文档
- `docs/status.md`：功能现状、回归与各浏览器、与 BrowserPod 对照、性能与下载体积、已知限制、路线图；功能变化时改这里。
- `docs/testing.md`：回归手册：两档（按改动、整套）、命令、选择规则、收尾检查、结果文件、在 Docker 里各道同时跑。
- `docs/architecture.md`：架构、镜像格式、Portal 与中继、出站网络、隔离的源、信号、进程之间、Node.js、浏览器差异与缺口。
- `docs/toolchain.md`：C 工具链手册（镜像、编译与预处理、各程序的构建、C 扩展、Wayland 客户端栈、踩坑）；Rust 见 `toolchain-rust.md`。
- `docs/toolchain-rust.md`：Rust/WALI、rustix、wgpu 与 eframe 构建、ArtCraft 配方与 WordCraft 实测。
- `docs/agent.md`：给外部 agent 的执行沙箱：`box.exec` 与进程控制、`h5box/agent` 的会话、文件与桌面工具、各家适配。
- `docs/agent-remote.md`：agent 在服务器、box 在浏览器：部署、断线语义、MCP 与边车、协议（可照着实现另一端）、安全边界。
- `docs/craft-mcp-explore.md`：两个办公程序自带 MCP 的探索（盒里通、耗时、互相覆盖、三个方案），原型在 `prototypes/craft-mcp/`。
- `docs/gridcraft-explore.md`：GridCraft 进盒子的探索（已移植，定案处有标注）；`docs/wordcraft-size.md`：WordCraft 的体积。
- `docs/craft-onebin.md`：办公程序把 CLI 合进桌面版的原型（体积、启动、`wordcraft ctl`），原型在 `prototypes/craft-onebin/`。
- `docs/inbox-cc.md`：盒内 C 编译器的探索（11-27 定先不做）；`docs/rolldown-wasm-panic.md`：Rolldown 绑定偶发 panic 的查因。
- `docs/fetch-network.md`：免网关的 fetch 网络：分流、TLS 终结、证书与信任、头的规则、失败时、密钥注入与白名单。
- `docs/local-dir.md`：本地目录挂载：用法、语义映射、覆盖层、写入与缓存、句柄报的错、自己写的句柄、同一个目录挂两处。
- `docs/images.md`：打镜像：`--programs` 与依赖的两张表、放自己的文件（`--extra` 或手拼，签名是对嵌入方的承诺）、摘要、CJK 字体层。
- `docs/limits.md`：资源上限与用量：计量、rlimit、box 与命令的上限、默认值的依据、开销与数字。
- `docs/host-commands.md`：宿主命令（由嵌入页面实现的命令）：用法、语义、设备协议、安全边界、数字、限制。
- `docs/snapshots.md`：快照：检查点与回滚、导出的层与克隆、`local` 子目录、格式与完整性（摘要钉住什么）、安全边界、数字。
- `docs/volumes.md`：持久卷（`box.mount` 的 `volume`、目录挂载的 `localVolume`）：用法、存放接口、语义、格式、落盘、合并、数字、分步。
- `docs/gui.md`：图形界面与两条桥的调研（形态、实验、线程与命令环、分期、取舍）；`docs/webgpu.md`：WebGPU 的选型、做法与数字。
- `docs/security/`：三份安全审查（网关与中继；盒里页面到内核的边界；内核，附复现脚本 `kernel-repro/`），文首是结论与各条现状。
- `docs/tasks/`：交出去做的任务书（自包含：目标、先读、要做、不做、验收、交付），共用的规矩在 `README.md`；做完并进手册后删。
- `docs/display.md`：显示：`box.display` 的用法、窗口与屏幕（含贴边）、外壳、剪贴板、键盘、输入法、指针锁与全屏、拖入、常亮、agent 与用户的仲裁、协议。
- `docs/desktop.md`：桌面：程序的登记、图标与启动，桌面模式，网页窗口及安全，文件窗口，回收站与撤销，任务管理器，记事本，
  此电脑与属性，选择框，图标的位置，贴边与显示桌面，键盘归谁，分步与待定项。
- `docs/browser.md`：盒里的浏览器：页面宿主、冒充 Chromium（CDP 子集）、浏览器应用、pywebview 后端、DIP 隔离。
- `docs/browser-capabilities.md`：浏览器轻量能力的核实、实测与取舍；已做：指针锁全屏、frame 的 `allow`、存储、声音、输入法、拖入、常亮、串口
- `docs/audio.md`：声音（只播放）：`box.audio` 的用法、`/dev/dsp` 与 ioctl 表、采样率与缓冲、手势、frame、数字、要人测、以后。
- `docs/serial.md`：串口 `/dev/ttyUSB<n>`（Web Serial，按需）：用法与入口、设备与 ioctl、安全边界、与 Linux 的差别、数字、真设备清单。
- `docs/audit.md`：审计记录：事件与字段、归属（含 HTTPS）、汇总、note 的来源、远程读取的开关、检查点与回滚、开销。
- `docs/lite.md`：精简 box：何时回退、能做与不能做、给模型的说明、跑在哪里、限制、体积、依赖与许可、以后。
- `docs/userland.md`：GNU 用户态与按需程序：清单与许可、构建、登记表、与 Debian 的不同、测试。
- `docs/third-party-programs.md`：release 附带程序包（两个附件）的组件、许可与构建提交，出附件用 `tools/release/`；发版时更新。
- `docs/process-start.md`：进程启动与 Worker 复用：做法、开关、内存池与预留、数字、各浏览器的复验清单。
- `docs/wasi.md`：内核直接运行 WASI preview1 程序：用法、描述符与路径、与 WALI 的差别、线程、wasi-testsuite、数字。
- `docs/compat.md`：agent 常用命令与真实 Linux 的比对基线、系统调用与进程启动的画像、搬系统调用的判断、只读文件的租约。
- `docs/compat/`：各条兼容道的记录（过了多少、修了什么、已知差异）：node-{data,fs,misc,net,proc}、
  npm-{data,pm,tools,web}、python-{fs,net,proc,rest}。
- `docs/dynamic-loading.md`：dlopen 与 Python 原生扩展的方案、证据与分步计划（第 1–7 步已做：wheel、C++ 异常、Rust 扩展、255 个库）。
- `docs/go-wasm.md`：Go 编到 Wasm 的实测（TS 7.1 官方 Wasm 版、`wasip1` 程序、多线程的收益），脚本在 `prototypes/go-wasm/`
- `docs/go-threads.md`：Go 程序上真多线程要改哪些地方（摸底：两条路线、工作量、最小原型方案）
- `docs/jspi-threads.md`：把所有线程放进内核线程（每线程一条 JSPI 栈）的调研与原型：做得成、不能取代现有模型；11-29 定不立项。
- `docs/portal-chooser.md`：会话总线与 FileChooser portal 的调研；②a、②b、③（办公程序，11-30）已做，现状以
  display.md“会话总线与 portal”、desktop.md“选择框”、toolchain-rust.md“选择框经 portal”为准。
- `docs/node-{addons,async-context,sqlite}.md`：Node 子项目的专题（导航见 `src/nodejs/AGENTS.md`）。
- `tests/programs/native/README.md`：在真实 Linux 上编测试程序、核对期望。
- 子项目的 `AGENTS.md`：`gateway/`、`relay/`、`src/nodejs/`、`src/agent/`、`tools/toolchain/rust/`。
- `docs/handover.md`：主会话的交接（11-30）：停在哪、接下来、等用户定的事，合入、回归、部署、发版的做法，红线与待办。
- `README.md`：简介、快速开始、嵌入方法；保持精简，不随功能更新。`CLAUDE.md`：工作流约定。
- `docs/demo.png`：演示页截图（README 引用）。`LICENSE`、`NOTICE`：Apache-2.0 与第三方材料的说明。

## 项目约束
- 源码以 `.ts` 扩展名互相导入，由 Node 类型擦除直接运行；产物默认 minify，盒内可见的名字不得取自类名或函数名。
  错误类在各包里各有一份：判断用 `isH5BoxError`、`isToolError`，不用 instanceof。
- 内核的宿主差异经 `platform.ts` 注入；包装或转发对象时用展开保留未知成员；嵌入方的 Blob 一律经 `shared/handoff.ts` 进内核。
- 新增系统调用四处同步：`kcalls.ts` 编号、`kernel/sys/*` 实现、`wali/syscalls.ts` 适配、测试；并行开发时号段先分好再用（已用 124–126、
  140–142、150–178、180–184、190–200、215、230–231、240–241）；通道头第 15 字 `CH_CANCEL`，末尾 64 个字是租约字。
- 租约（`kernel/lease.ts`）：描述符只经 `FdTable` 取（只看用 `held`、`entries`）；`MemFile` 的字节只在 `reserve()` 给的缓冲区改。
- 进程之间不共享内存：跨进程的状态放进内核，做不到的明确失败（`ENODEV`）；三个 SQLite 共用 `tools/toolchain/sqlite-noshm.c`。
- 程序与共享库都过 `tools/prepare-wasm.mjs`（Asyncify、循环头与 wait 后的信号检查；可重跑，没过的库不装）；Binaryen 不开
  `Features.All`。无 libc 用线程要定义 `WALI_THREADS`；信号按 WALI（SIG_DFL 0，SIG_IGN -2，处理函数 1 且表里没有 1 号项当忽略）。
- 沙箱的边界是 WebAssembly：不受它约束的执行方式（JS 可执行文件）默认关闭；`boot()` 默认也没有网络（演示页开 fetch 网络）。
- frame 模式：Worker 一律从 blob: 启动（才继承 CSP）；嵌入方不信任 frame 发来的内容，凭据都留在嵌入方；box 自己停止只走
  `WorkerLink.stop` 与 `onFailure`；探活两处都不回才判定。Portal 的 CSP 写在 SW 的注册地址里（一个源一条），SW 替 box 发的
  响应只从 `boxResponse()` 出；截图的重画代码只在按需载入的 `portal.capture.js`，文档只认 SW 转来的请求，图当不可信内容核对。
- 网络协议类功能的测试要有不是自家实现的对端（原生 Node/OpenSSL；HTTP/2 的在 `h2-cases.ts`），合并前在工作站对真实站点
  复验（`demo-smoke.mjs`）。行为与 Linux 对不上时先在真实 Linux 上跑出结论（`tests/programs/native/`），再改内核并逐条断言。
- 异步等待不直接用 `Atomics.waitAsync`（WebKit 的不可靠）：内核用 `waitAsync(platform, …)`，JS 可执行文件用
  `ScriptContext.waitAsync`，判据在 `shared/wait-async.ts`。辅助 Worker 等待期间留着引用；叫醒对方要改字的值，不能只 notify。
- 时钟：墙上时刻经 `BoxRealtime`、宿主时钟用 `hostNow()`（进程 Worker 载入映像前对到内核的）；时限用 `performance.now()`，跨线程的用墙上时刻。
- V8 对别的线程增长共享内存是懒通知：回应前等别的线程看见（`growthSeen`），新线程实例化后 `memory.grow(0)`（改 `mm.ts` 时保住）；新进程的内存由内核线程建。
- 浏览器里内核做完事空转 0.5 ms 再等门铃（`Platform.idleSpinMs`），改主循环要在三种浏览器各量 `git status` 与终端输出。
- 合入 `main` 前 `npm run regress`（按改动）全绿：Node、Chromium 在云端，Firefox 与编程序在工作站；发版前 `full` 全绿，WebKit 只记录；
  换浏览器镜像也跑 full，只换个别程序时加跑用它的文件。失败不重试：先归类，testing.md 列的已知偶发才单跑那道并记一次。测试读不经导入的文件：路径写字面量或加进 `RULES`。
- 测试（11-27 定）：纯逻辑用例只在 Node 集成全跑，浏览器只留引擎与宿主差异的步骤；跑数不进门槛；测试镜像不压缩、共用一份；压测够用即可。
- 许可证 Apache-2.0：浏览器产物只用宽松许可的依赖，copyleft 的只作为镜像里独立的、不入库的程序；新增第三方材料记进
  NOTICE；随 release 分发的程序附许可文本与清单，copyleft 组件的对应源码放同一个 release，链进去的自有源文件 `Apache-2.0 OR MIT`。
  不用 BrowserPod 的代码或资源，只依据公开资料；模型标识和个人信息不进提交、代码、文档。
- 分工：子代理独立 worktree、子会话独立分支，不改 AGENTS.md、README、NOTICE、status.md；主会话审查合并，回归通过后快进 `main`。
- fetch 网络：头的取舍只改 `net/fetch-rules.ts` 的表；被拒回 403 加说明；注入的值与按主机的 `handler` 只在页面，按连接的真实主机选路；盒里给的主机名只认
  `shared/hosts.ts` 的 `canonicalHost`；CA 只写易失文件；辅助进程登记 `internalPorts`、`rlimits`；记录只经 `onRecord`。
- 工具链镜像以 Dockerfile 为准，合并后在工作站重建重编。wasm-ld 的 signature mismatch 当错误查，strip 保留 `target_features`。
- 自带 C 程序只用 `tools/build-programs.mjs`，改后重跑并提交产物；程序包用 LF 的 `git archive` 构建，`grep -Ic $'\r'` 核对。
- 浏览器测试：新步骤写成 `tests/e2e/steps/*.mjs`（默认导出 `async (ctx) => {}`），不直接改 run.mjs；不用 `page.route()`
  （放文件走 `host-files.mjs`，拖住、断网用 `context.route()`）；测试不开 TCP 监听（演示页预览端口），必须监听的结束时停服务器、确认 Portal 消失。
- 外部存储（`fs/extfs.ts`）：改动经 `ExtFs.run` 按序交驱动；查找要异步时抛 `Restart`（整个调用重跑），抛前不得改任何东西；核对只用 `stale`、
  `doubted`、`RECHECK_MS`。句柄是谁的只用 `browserHandle()` 判；页面代做的目录登记在 `served`。文件的样子只经 `ExtFs.saw()` 记；
  目录报“新增”即作废读过的子树，自建的靠 `made` 消一次。重叠的挂载成组（`shared/dir-overlap.ts`）：号只由 `DirGroup` 给，改动入口把动过的路径交给
  `change()` 才告知别的挂载。写要授予：能不能改只问 `ungranted()`，收回走 `Limits.revoke`。宿主目录驱动逐级 lstat、不跟随宿主上的链接。
- 易失文件只经 `isVolatile` 判断；改 `/dev/hostcmd` 的记录同时改 `toolbox.c`；just-bash 版本钉死，原生可选依赖经 overrides 指空包。
- 镜像只写版本 3（块表 `[长度, SHA-256]`，CRC 只为读旧版），改格式时 `tools/mkimage.mjs` 与 `encodeImage` 同改；嵌入方给的摘要
  是唯一的信任根、不存 box 的源上；启动时读这个源上存储的东西列在 architecture.md 的表里。
- 资源上限的检查只放在增长入口（`Mm.limit`、`limits.startTask`、`MemFs.charge`/`chargeNode`），计量只读通道状态字、不进系统调用路径。
- 盒里程序能撑大内核内存或 CPU 的路径（连接、请求、缓冲、开框）都要有全局上限；新的内核侧大模块按需载入（如 `display.bus.js`）。
- 审计只挂 null 判断的字段（`k.audit` 等），不加 kcall、不进分发；内核事件只经 `Audit` 与 `mark()`。
  exec、exit 只在内核的 `setImage`、`exitHooks` 记，宿主命令靠桩关描述符中止：都与 Worker 是否复用无关，别挪进 Worker。
- Worker 复用（`kernel/workerpool.ts`）：跑过 JS 可执行文件、映像或装过的库带异常标签（段或导入）、在用户代码里被杀的不复用；`release()`
  只在池子决定留下之后调（Node 运行时的通道不认 `ST_RELEASED`）；按状态字采样的把 RELEASED 当作不在跑；await 之后用进程内存前核对 `task.exited`、
  `proc.mm` 没换（或 `Mm.hold`）。穿过用户帧的抛出只经 `shared/unwind.ts` 的 `unwind()`、接处先 `unwound()`。
- 内存池：fork 的子进程内存不清零，先复制父映像（`Mm.dirtyBytes`）再实例化（带主动数据段的先清 `Pooled.dirty`）；线程预留与按写过的
  部分清零、复制只在 `Platform.threadReserveBytes > 0`（WebKit）时生效，别的平台的行为与复制量不得变。

## 项目记忆
- 11-17 用户决定：06:20 演示镜像的 git 不改成默认单线程，`/dev/webcodecs` 默认开；18:00 agent 跑在 box 外、box 当执行沙箱，手机端以后再测。
- 11-17 用户决定（工作方式）：17:30 具体活儿都交给子代理/子会话，主会话只做规划、关键步骤、审查与合并；18:20 可以另开
  会话并行；19:25 起后续任务由主会话主动推进、不必逐波确认，合入 main 或遇到要拍板的取舍时汇报；11-20 05:00 最多三批并行。
- 11-21 用户决定：00:17 Python 的原生包预装进镜像、由嵌入方按清单挑（不发索引、不改 pip 配置）；08:43 lxml 写 GBK 不做，
  pip 能装的纯 Python 包不进程序包；19:25 下一个带程序包的版本起源码附件不放宽松许可组件的源码；11-24 19:08 范围：只略去只进宽松许可程序的那一类。
- 11-27 用户定：先做兼容与稳定，盒内 C 编译器先不做。12-05：不直接改内核的任务与五条兼容道交用户电脑上的 agent（大改不做、体积与
  性能优先，累活给它，模型见 handover 第 11 节）；内核与核心交高档子代理（思考强度次高或最高）或新云端对话。路线图新增的项与排期见 status.md。
- 11-27 19:15 用户决定：盒里页面（端口预览、网页窗口）与控制面分源往后放：要单独的源，部署要求太高；21:47 frame 默认放行下载（不做开关）。
- 11-28 01:35 用户决定：作者栏不留工具名，合入前本地统一身份、不动远端。12-05 05:38：办公程序合一做成正式功能，控制走 Unix 套接字。
- 11-29 用户决定（安全）：内核审查里改动大的以后做；守住盒内与盒外的边界即可，此外性能与体积优先于盒内的安全加固。
- 11-24 用户决定（桌面）：04:17 轻量桌面，先只做电脑浏览器；09:58 给网址的程序暂不做；18:28 盒里页面的权限等于盒里的程序，
  信任边界是盒子；18:48 frame 模式下网页窗口默认开、同源。11-25 00:36 网页窗口现有的输入行为（`web.links` 的名字）都接受。
  11-28 用户定：文件管理归外壳、删应用包一层；11-29：文件窗口从“此电脑”进，首页是桌面，选择框归外壳、程序经 portal 来要。
- 11-30 用户定：05:55 键盘切换窗口去掉，Alt 一律给程序；附加键栏、只移光标的操作、可挂载 `.h5img` 暂不做。12-01 定：盒里 Node 的 WebCrypto 只做甲。
- 11-17 用户决定：22:02 “网关解密注入”暂不做，优先考虑不部署网关的场景；22:38 上游的问题统一不上报（文档里只记“已知的上游问题与绕法”）；
  11-18 00:42 需要 git 时用户自己搭跨域代理（无网关时 git 走 `tools/cors-proxy.mjs`；REST 的远程助手、快照加 API 提交都不做）。
- 11-18 06:43 用户决定：没有共享内存时回退到精简 box（已做，`docs/lite.md`）；Service Worker 补隔离头不做；“同线程内核”11-29 不立项。
- 11-18 用户决定（发布）：17:20 不发 npm，先发 GitHub release v0.1.0；17:35 带预编译的第三方程序包（附许可文本与清单，对应源码与
  构建脚本同放一个 release，旧程序不重编）；17:45 链进第三方程序的自有源文件 `Apache-2.0 OR MIT`；18:05 带上 WALI 预编译的 vim。
- 已发布到 v0.8.0（12-01 18:05，10ce817，回归树 366d3dc：dist、程序包、校验和；源码附件用户定暂不上传，在工作站 `w55-rel080/out-1`；
  更早的见各标签）。演示站跟主干走（12-05 用户定：预览站全过就直接换）；`w48-preview/` 的 `preview.sh` 换预览、`replace.sh` 换演示。
  发版：`tools/release/release.sh <版本> [日期]`（四个 `RELEASE_*` 给位置）出程序包与源码两个附件，对应关系在 `components.tsv`；
  `node.jsexe` 取发版回归的；11-25 用户定源码附件不传、留在用户电脑；release 的 `SHA256SUMS` = `pack:dist` 的加程序包一行；
  用户 Windows 主机的 `gh` 建草稿（`--target <全哈希>`，公开时打轻量标签；容器推标签 403）、核对再发（每次单独授权，删临时文件）。
- 踩坑：单元测试里 MessageChannel 不关，test runner 不退出；BusyBox ash 前台跑 applet 不起新进程，按进程个数写的断言要分 shell。
- 11-22 14:39 踩坑（显示）：WebKit 的 Worker 无 WebGL，26.6 没有 moveBefore；Firefox 不让画布跨源进出隔离文档，偶尔读不出带共享内存的消息。
- 环境（11-16 授权；12-05 03:27 再授权七天，到 12-12 03:27）：工作站是用户 Windows 主机里的 WSL（Docker，24 核与内存共用）：主会话加子代理
  合计最多 16 个核、容器可同时跑（11-19 用户放宽；是 0-15 号线程，即 8 个物理核）；WSL 的文件缓存不还给 Windows，临时目录和大文件
  用完即删。一切在 `~/h5box-toolchain/` 和 Docker 里（名字以 `h5box-` 开头），不改动宿主。演示 `demo-w8/`（容器 `h5box-demo`，回环
  8080/8090/8091，WSL 重启后手动 `docker start`）；回归 `w11-regress/regress.sh <源码包> <sha256> [参数]`（
  `cache/`、`results/`），包 `w10/apps-sc3f2-pdf.tgz`（换包 `H5BOX_APPS=`）；DNS fake-IP，网关带 `--allow-net`。
  一次只跑一个吃 CPU 的：`regress.sh` 自己排队，别的起容器的命令包进 `w11-regress/with-lock.mjs`（`--list` 看队列），只放多核的编译与回归。
- 踩坑：云端会话容器装不了 LLVM ≥ 21（真实工具链只在工作站）；4 核 15 GB，几批并行时本机只跑定向测试；会被平台重启（文件在、
  后台进程没了，被打断的子代理发消息即续上）。出网的 TLS 被代理重签：盒内连真实互联网用直连后端加 `allowPrivate`、信任 `/root/.ccr/ca-bundle.crt`。
- 踩坑：空桩与不实的说明要到真实使用才暴露：新功能合入前拿真实工程在演示里跑；发版前在干净树上照 README 走一遍。
- 踩坑：Node 的递归 `fs.watch` 在文件被改名替换后不再报告；WebKit 对 CORS 请求也查 CORP；工作站跑测试不是 root，本机是。
- 踩坑：box 之间进程号重复，临时文件名别用 `$$`；`curl … | head -1` 在 Firefox、WebKit 里报写失败；工作站到 8.8.8.8 的
  UDP 丢约两成（223.5.5.5 不丢）；`await box.shutdown()` 之后才停网关。判回归或修好：两棵树同负载轮流各跑几十遍；整轮都慢先看宿主的处理器。
- 踩坑：`helpers.boot()` 的裸环境先 `busybox --install -s`，git 还要 `git-core` 下的链接；测 REPL 等屏幕不变再按键；内核也写内核日志。
- 踩坑（子代理）：worktree 可能从 `main` 起头，任务书写明先对齐工作分支；带 git 字样的参数或 heredoc、多行 heredoc 会被 worktree
  检查拦下（写成文件再跑）；scratchpad 各放各的子目录；主会话一律 `git -C`。合并时核对报告里的“没查清”“偶发”，合并后整体复测；留下的测试进程
  核对 PID 后停掉（不按名字）。后台子代理随用户的中断一起停且续不上（用户同意后另派），长任务放工作站的后台脚本。读日志时含 ws:// 的行替换掉地址再看，整行滤掉会漏报。
  在 worktree 里构建 `node.jsexe` 用它自己的 `node_modules/.cache`，不写主检出的缓存。
- 踩坑：偶发失败先查测试自己的竞争（没监听就被预览、一监听就发信号而处理函数还没装、没连上就改文件、报错晚于断言），负载高才露；报错带地址和步骤。
  各道同时跑之后这类问题成批露出，也有产品自己的竞争（清单与归类在 `docs/testing.md`）。有的只在空载时露（线程临结束发的消息
  被丢，在回归快跑完、机器几乎空闲时出现）：压测除了加负载也要试空载串行；推测的原因要拿跟踪日志核实（这一批四条里三条推测不对）。
- 11-30 04:48 踩坑（proc 道）：杀线程时内核等宿主 Worker 停下已退回（每个约 100 ms，持锁窗口只收窄）；见 `docs/compat/node-proc.md`。
- 11-30 10:12 用户定：子代理只改不提交（提交被权限检查拒绝），主会话审过后提交；不换写法绕过。12-01：上游的品牌许可文件
  不放进程序包；没过门槛的提交先推开发分支、main 只快进到过了的（用户说由主会话定）。细节在 `docs/handover.md` 第 2、3 节。
- 12-06 20:35 架构（GLES 换帧背压）：`tools/toolchain/gles/{ring.c,egl.c}` 在 `eglSwapBuffers` 交换间隔 > 0 时经 `h5_wait_tail`
  等 GPU Worker 读过同一条环上的上一帧（至多 1 帧在途），按环代号与无符号“已写未读”窗口 `0 < pos - tail <= next - tail` 判读完、
  `eglMakeCurrent` 清上一帧记录，避免慢 GPU 堆积与 2 GiB/换环卡死；间隔 0 不等；既有 GL 程序需重编才带上（`docs/gui.md`）。
