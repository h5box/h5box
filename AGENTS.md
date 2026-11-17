# AGENTS.md

## 项目导航
- 简介：h5box 是跑在浏览器标签页里的 Linux 兼容内核，目标对标 BrowserPod；独立实现。
- 技术栈：TypeScript（Node ≥ 22.18 直接运行 .ts）、esbuild、Binaryen、C（clang + wasm-ld）。
- ABI：WALI。每个 Linux 系统调用是一个 Wasm import `wali.SYS_*`，结构体布局同 x86-64。
- 浏览器入口：`src/index.ts` 的 `boot()`，返回 `src/api/h5box.ts` 的 `H5Box`。
- Node 入口：`src/node/index.ts`（`bootH5Box`、`createKernel`）；命令行 `bin/h5box.mjs`。
- 内核入口：`src/kernel/kernel.ts`；进程侧入口：`src/runtime/process.ts`。
- 系统调用链：`src/shared/kcalls.ts` 编号 → `src/kernel/sys/*.ts` 实现 →
  `src/runtime/wali/syscalls.ts`（套接字消息与选项在 `wali/sockets.ts`）按 WALI 布局适配。
- 信号：在系统调用边界和循环头取。循环头的检查由 `tools/prepare-wasm.mjs` 加进二进制，信号字
  由内核维护（`src/kernel/sigpoll.ts`）。
- 进程之间不共享内存：经 UNIX 套接字传描述符在 `src/kernel/net/scm.ts`，命名信号量在
  `src/kernel/sys/psem.ts`（libc 补丁让 `sem_*` 改调内核）。
- 出站网络：内核经 `NetBackend`（`src/kernel/net/backend.ts`）建 TCP 连接、收发 UDP 数据报（可选的 `datagram()`）；
  浏览器用 Wisp 客户端（`boot({ network: { wisp, dns } })`）连网关子项目 `gateway/`（UDP 默认关，`--allow-udp` 按端口
  放行），Node 可直连（`h5box --net direct`）。`dns` 是可选的上游解析器（MX、TXT 等类型经 TCP 转给它）。
- 公网 Portal：`box.share(port, { relay })`（`src/portal/share.ts`、`tunnel.ts`）连中继子项目
  `relay/`。Wisp 编解码在 `src/shared/wisp.ts`，网关与中继共用的接入检查在 `src/node/guard.ts`。
- Portal（`src/portal/`）：SW 把 `/__portal__/<box>/<端口>/` 转进 box；预览 iframe 里的文档去掉前缀，
  history 模式的前端路由不用配 base（`routing.ts`）。
- 媒体编解码：`/dev/webcodecs`（`src/kernel/webcodecs.ts`、`webcodecs.web.ts`，C 头文件在 `userland/include/`）
  由浏览器的 WebCodecs 支撑，`boot({ webcodecs: false })` 可关；ffmpeg 的 `*_webcodecs` 编解码器经它，按名字选。
- 外部存储：`box.mount/unmount/getFile` 把页面选的文件（Blob，只读）、OPFS 目录、Node 的宿主目录挂进 box，
  内容就地读写、不进内存（`src/kernel/fs/extfs.ts`，驱动 `fs/blobs.ts`、`kernel/opfs.web.ts`、
  `node/hostdir.ts`）；命令行 `--mount` 是挂载，`--copy` 才拷进内存。
- 隔离的源：`boot({ frame })`（`src/api/frame.ts`、`src/frame/`）把内核、进程、存储和 Portal 放进
  专用源上的 iframe，嵌入页面经 MessagePort 直达内核 Worker，box 的出网由 CSP 限定。
- Node.js：`src/nodejs/`（子项目）。`npm run build:node` 生成 `node.jsexe` 和 `npm.tar.gz`；TLS、
  crypto、Brotli、zstd、http2 在原生库 `node-native.wasmlib` 里（工具链编出，构建时嵌进 node.jsexe）。JS
  可执行文件不在沙箱内，默认不可执行，启动时给 `jsExecutables: true` 才行。没有 wasm32 构建的
  原生 npm 依赖由镜像里的替身代劳（`src/nodejs/standins.cjs`，mkrootfs 装进 `/usr/lib/h5box`、`/usr/lib/node`）。
- 可选的第三方产物放 `demo/apps/`（不入库）：BusyBox、bash、git、curl、Lua、SQLite、Vim、ffmpeg（兼作
  ffprobe）的 .wasm，CA 证书包，Python，Node 的上述三个文件。有 BusyBox 时镜像以它为默认系统（`/bin/sh` 是
  ash），自带命令用 `/bin/toolbox <applet>`；测试的 `boot()` 把程序装到 `/usr/bin`，缺的就跳过对应测试。
- 共用的测试用例在 `tests/integration/`：`http-`、`h2-`、`git-`、`python-`、`ffmpeg-`、`bigfile-cases.ts`
  （Node 和浏览器都跑）；测试环境在 `http-box.ts`（`httpBox`、盒外服务器 `outsideServers`）。
- 真实 C/C++ 工具链：`tools/toolchain/`（镜像 `h5box-toolchain`：LLVM 23、wali-musl、libc++），在工作站的
  Docker 里运行；`build-ffmpeg.sh` 编 FFmpeg（默认 LGPL，`FFMPEG_GPL=1` 加 x264/x265）。自带测试程序是无 libc 的 C。
- 常用命令：`npm run build`、`npm run typecheck`、`npm test`（单元 + 集成）、
  `npm run test:e2e`（Chromium；`BROWSER=firefox|webkit`、`STEPS=<正则>`、`STEP_TIMEOUT=<秒>`）、
  `npm run serve`、`npm run build:programs`（改 C 后）。
- 对真实互联网的检查（手工）：`tests/e2e/demo-smoke.mjs`，无头浏览器（`BROWSER`）驱动一个跑着的演示；`UDP=1` 加测 UDP。
- 第三方 npm 包作测试夹具：`tests/fixtures/<名>/` 的 package.json 加 lockfile 入库，用 `tools/nodejs/`
  的 `fetch-fixtures.mjs` 取到 `node_modules/.cache/h5box-fixtures/`，缺了就跳过；盒内装包用 `REGISTRY`。
- 运行环境：页面必须跨源隔离（COOP: same-origin、COEP: require-corp），否则没有 SharedArrayBuffer。
  Playwright 的 Chromium、Firefox 全部通过，WebKit（Linux 构建）除多线程 git 与多 box 的一组不稳外全过，
  矩阵与缺口见 docs/architecture.md 的“浏览器差异”；真正的 Safari 和移动版没测。
- 排查卡住：`boot({ trace: true })` 打印每个系统调用；`box.processes()` 的 `threads` 给出各线程所在的内核调用
  与通道状态（`request` 是内核没接手，`response` 是线程没取走）；`dmesg` 的 `waitAsync:` 行说明内核怎样等门铃。
- 仓库：`h5box/h5box`，默认分支 `main`；在工作分支开发，验证后再合入。

## 项目目录树
```text
h5box/
├── src/
│   ├── api/          公共 API（H5Box、Terminal、Process）、内核链路 link.ts、frame 的嵌入方一侧
│   ├── kernel/       内核：进程、信号、内存、管道、tty、设备（含 webcodecs）、加载器、IPC、日志、持久化
│   │   ├── fs/       VFS、memfs、procfs、打开文件对象、镜像（image、imagefs）、外部存储（extfs、blobs）
│   │   ├── sys/      系统调用实现（fs / process / signal / net / misc / spawn / psem）
│   │   └── net/      套接字、UDP（udp）、端口表、传描述符（scm）、HTTP 往返、出站网络（后端、Wisp、DNS）
│   ├── runtime/      进程 Worker：WALI 适配、fork / setjmp（Asyncify）、信号投递、JS 可执行文件
│   ├── shared/       内核与进程共用：errno、ABI 常量、编解码、SAB 通道、kcall 编号、Wisp、异步等待
│   ├── wasm/         加载时改写 Wasm：内存改为共享导入，导出函数表和全局
│   ├── portal/       Service Worker、页面侧 client、WebSocket 垫片、前端路由、公网分享（share、tunnel）
│   ├── frame/        frame 页面（专用源上）：启动内核、加 CSP、注册并回答 Portal 的 SW
│   ├── nodejs/       Node.js 运行时（子项目，有自己的 AGENTS.md）：Node 的 lib 之下的绑定
│   └── node/         Node 宿主：worker_threads 平台、直连网络后端、目的地策略、接入检查 guard
├── userland/         自带用户态：toolbox.c（shell + 37 个命令）、wali.h、产物 bin/
├── tests/
│   ├── unit/         纯逻辑单元测试
│   ├── integration/  在 Node 里启动真实内核，跑 C 测试程序、shell 和第三方程序
│   ├── e2e/          Playwright 驱动演示页（三种浏览器）；steps/ 每组一个文件；浏览器镜像的 Dockerfile
│   ├── fixtures/     第三方 npm 工程的 package.json 与 lockfile（夹具的来源）
│   └── programs/     C 测试程序及其编译产物 bin/
├── tools/            prepare-wasm（Asyncify + 循环头信号检查）、build-programs、mkimage、mkrootfs
│   ├── toolchain/    真实 C/C++ 工具链：Dockerfile、wali-cc、各程序的构建脚本、补丁、node-native/、ffmpeg/
│   └── nodejs/       Node.js 运行时的构建脚本（含打包 npm）、Node 自带测试的运行器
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
    frame["frame 页面（可选，专用源）：加 CSP，托管内核、存储与 Portal"]
    sw["Service Worker：Portal（src/portal）"]
    kernel["内核 Worker：Kernel + KernelService（src/kernel）"]
    fs["VFS：memfs / procfs / devfs"]
    io["管道 / tty / 虚拟网络"]
    proc["进程 Worker ×N：ProcessRuntime + WALI 适配（src/runtime）"]
    prog["用户程序 .wasm（共享内存由内核创建并持有）"]
    js["JS 可执行文件（Node.js；无线性内存；默认关闭）"]
    native["Node 原生库：Mbed TLS + Brotli + zstd + nghttp2（嵌在 node.jsexe 里的 Wasm）"]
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
    dist["esbuild → dist/：三个脚本、portal.sw.js、frame.html + frame.js"]
  end
  page -- "postMessage：调用与事件" --> kernel
  page -. "frame 模式：两个 MessagePort" .-> frame -. "创建并转交内核端口" .-> kernel
  sw -- "端口请求转给页面或 frame" --> page
  visitor --> relay -- "一个 WebSocket，每个访客连接一个流" --> page
  kernel --> fs
  kernel --> io
  kernel -- "创建 Worker，下发模块与内存" --> proc
  proc -- "SAB 通道：同步系统调用" --> kernel
  proc --> prog
  proc --> js
  js -- "首次用到 TLS、crypto、Brotli、http2 时实例化" --> native
  fs --> idb
  fs --> rootfs
  io --> net
  net -- "一个 WebSocket 复用全部连接" --> gw --> inet
  c --> wasm --> prep --> rootfs
  ts --> dist --> page
```

## 项目文档
- `docs/status.md`：功能现状、与 BrowserPod 对照、性能与已知限制、路线图；功能变化时改这里。
- `docs/architecture.md`：架构、镜像格式、Portal 与中继、出站网络、隔离的源、信号、进程之间
  （传描述符、命名信号量）、Node.js（设计、证据、TLS、原生库、缺口与估算）。
- `docs/toolchain.md`：C 工具链运行手册（构建镜像、编译与预处理、各程序的构建、踩坑记录）。
- `gateway/AGENTS.md`、`relay/AGENTS.md`、`src/nodejs/AGENTS.md`：三个子项目各自的导航与约束。
- `README.md`：简介、快速开始、嵌入方法；保持精简，不随功能更新。
- `CLAUDE.md`：工作流约定（本文件的维护规则、提交格式、开发准则）。
- `docs/demo.png`：演示页截图，README 引用。
- `LICENSE`、`NOTICE`：Apache-2.0 许可证，以及仓库内第三方材料的说明。

## 项目约束
- 源码以 `.ts` 扩展名互相导入，由 Node 类型擦除直接运行：不用 enum、参数属性等需转译的语法；产物默认 minify，盒内可见的名字不得取自类名或函数名。
- `src/kernel` 与宿主无关：不直接用 DOM 或 Node API，宿主差异全部走 `platform.ts`。
- 内核只处理 ABI 中立的 kcall；指针与结构体布局只在 `src/runtime/wali` 里出现。例外：`read`
  返回的定长记录流（如 inotify_event）在内核里打包；`/dev/webcodecs` 的帧以进程内存里的区段交给
  内核直接读写（同 mmap 的地址），异步写进进程内存期间置 `Mm.reusable = false`。
- 新增系统调用四处同步：`kcalls.ts` 编号、`kernel/sys/*` 实现、`wali/syscalls.ts` 适配、测试。
- 进程之间不共享内存：需要跨进程共享状态的原语放进内核（如命名信号量），做不到的明确失败。
- 程序都要过 `tools/prepare-wasm.mjs`：给 fork / setjmp 做 Asyncify，并加循环头信号检查（默认开，
  可对处理过的二进制原地重跑，`--no-signal-poll` 关闭）。Binaryen 不开 `Features.All`。
- `tests/programs/bin/musl-hello.wasm` 故意不带信号检查（重编加 `--no-signal-poll`）；无 libc 的程序用线程要定义
  `WALI_THREADS`；信号处置值按 WALI 约定（SIG_DFL = 0，SIG_IGN = -2）；`FinalizationRegistry` 登记流的底层 source。
- 沙箱的边界是 WebAssembly：不受它约束的执行方式（JS 可执行文件）必须默认关闭，由嵌入方显式开启。
- frame 模式：frame 里的 Worker 一律从 blob: 启动（才继承 CSP）；嵌入方不信任 frame 发来的任何
  内容（Portal 页面与 frame 同源，能篡改它），中继令牌留在嵌入方。
- 网络协议类的功能，测试里要有不是自家实现的对端（原生 Node/OpenSSL 的服务器；HTTP/2 的在 `h2-cases.ts`），
  合并前还要在工作站对真实站点复验（`tests/e2e/demo-smoke.mjs`）：box 里自家的测试服务器不发会话票据、不压缩。套接字的行为与 Linux 对不上时，
  先把同一段程序在真实 Linux 上跑出结论，再改内核，并在 `tests/programs` 里逐条断言。
- 异步等待不直接用 `Atomics.waitAsync`（WebKit 的不可靠）：内核用 `waitAsync(platform, …)`，JS 可执行文件用
  `ScriptContext.waitAsync`；判据在 `shared/wait-async.ts`（探测 Worker 起来后三次限时等待都按时才算可信，失败隔
  2/10/30 秒重试，经过记进内核日志）。辅助 Worker 等待期间要留着引用；叫醒对方要改字的值，不能只 notify。
- 墙上时钟一律经 `BoxRealtime`（`shared/channel.ts`：宿主时钟加偏移，不小于最后一次设的时间），宿主时钟用 `hostNow()`。
- V8 对别的线程增长共享内存是懒通知：内核增长多线程进程的内存后，系统调用回应前等别的线程看见
  （`sigpoll.ts` 的 `growthSeen`），新线程实例化后 `memory.grow(0)`；改 `mm.ts` 与线程启动时保住这两点。
- 浏览器里内核做完事后空转 0.5 ms 再等门铃（`Platform.idleSpinMs`），改主循环要在三种浏览器里各量
  `git status` 与终端输出；新建内存被拒时按较小的最大值重试（`mempool.ts`，`acquire` 返回实际的最大值）。
- Portal 的 SW 认导航只看 URL 前缀和带前缀的 referrer，不看 `clientId`；Portal 文档交给浏览器的
  本服务器地址都要带前缀（`src/portal/routing.ts`）。
- 合并前 `npm run typecheck`、`npm test`、`npm run test:e2e` 带和不带 `demo/apps` 各一遍全绿（本机只有 Chromium）；改内核
  Worker、进程 Worker、Portal、frame 后在工作站的镜像 `h5box-playwright:1.63-all` 里重跑三种浏览器并更新矩阵。
- 许可证 Apache-2.0：产物里的依赖只用宽松许可，copyleft 不进内核和浏览器端的包；新增第三方材料记进 NOTICE，
  `demo/apps/` 不入库。不用 BrowserPod 的任何代码或资源，只依据公开资料独立实现；模型标识和个人信息不写进提交、代码和文档。
- 实现类子任务交给子代理并行完成，各用独立 worktree；主会话拆分、合并、回归，在工作分支集成，每一波
  验证通过后直接合入 `main` 并推送。子代理不改 AGENTS.md、README.md、NOTICE、docs/status.md。
- 并行任务新增 kcall 前由主会话分配号段；已用 124–126、140–142、150–178、180–184、230–231、
  240–241（第八波没有新增）。通道头第 15 字是 `CH_CANCEL`，再用头部的字要先协调。
- 联网只经 `NetBackend`：内核不直接用宿主的网络 API；wisp-js（LGPL）只在 `gateway/` 里用，版本钉死（网关继承它的内部类）。
- 不重复实现：Wisp 编解码只在 `src/shared/wisp.ts`，WebSocket 接入检查只在 `src/node/guard.ts`。
- 包装或转发对象（如给 Platform 加日志）时用展开保留未知成员，别的分支新增的可选接口才不会丢。
- 工具链镜像以仓库里的 Dockerfile 为准：合并改动后在工作站重建镜像并重编受影响的程序。wasm-ld 的
  “signature mismatch” 警告当错误查（链接出的是一调用就陷入的桩）；strip 时保留 `target_features`。
- 浏览器测试：新步骤写成 `tests/e2e/steps/*.mjs`（默认导出 `async (ctx) => {}`），不直接改 run.mjs；不用
  `page.route()`（往 box 里放文件走 `host-files.mjs`），同源 iframe 从页面里看 `contentDocument`；测试程序
  不开 TCP 监听（演示页会预览每个端口，用 UNIX 套接字），必须监听的步骤结束时停服务器并确认 Portal 消失。
- 外部存储（`fs/extfs.ts`）：对目录树的改动经 `ExtFs.run` 按序交驱动，不绕过它直接调驱动；能等待的调用
  用 `readAsync`/`preadAsync`/`pwriteAsync`。e2e 用 OPFS 要开持久上下文；WebKit 的配额 1000 MB，每个文件至少占 1 MiB。
- 镜像里项目之外不建 `node_modules`（npm 把最近的一个当项目根）：替身的包只放 `/usr/lib/node`，代码与
  清单在 `/usr/lib/h5box`，运行时只经清单认替身。Node 运行时的产物要逐字节可复现（两台机器相同）。
- C 程序只用 `tools/build-programs.mjs` 构建（产物与检出目录无关）：改 `userland/`、`tests/programs/`
  后重跑 `npm run build:programs` 并提交产物，合并后由主会话统一重编核对。

## 项目记忆
- 11-16 用户决定：03:55 项目叫 h5box（实例叫 box，自带程序叫 toolbox）；04:45 token 有限，实现交给子代理、主会话
  规划与合并，README 精简且不常改；08:20 出站网络用 Wisp；09:15 每一波开工前要用户确认；15:23 Node.js 要做。
- 11-17 用户决定：02:54 加 ffmpeg：默认 LGPL、开关可编 GPL 版（x264/x265），大文件（本地文件挂进 box、输出写 OPFS），编解码接 WebCodecs；
  04:24 HTTP/2、出站 UDP 排其后，发布到 npm 以后再说；06:20 演示镜像的 git 不改成默认单线程，`/dev/webcodecs` 默认开，缺口 10、11 并入
  ffmpeg 一批修，工作站旧目录以后再清；09:18 用户休息，ffmpeg 一批收尾后不等确认直接开第八波（HTTP/2、出站 UDP）。
- 主会话的决定（用户可改）：11-17 01:10 TypeScript 7 的 `tsc` 由 TypeScript 6.0 代跑，ES 模块找不到的裸说明符回退到全局文件夹（与原生 Node
  有意不同）；09:40 `box.shutdown()` 改为返回 Promise（缓解缺口 9）；第八波分三路：Node 的 http2 用 nghttp2 进原生库，curl/git 加
  nghttp2（1.71.0），不做 HTTP/3；出站 UDP 在网关默认关，限速等默认值记在 `gateway/AGENTS.md`，错误只在已连接的套接字上报、被拒的目的地之后当场
  `EPERM`；演示的网关开了 `--allow-udp 53,123`；演示页预览的服务器停了，等 300 ms 再切到别的端口。
- 各波合入：四 Python、公网中继、Node 原型；五 隔离的源、Node 的 TLS/crypto、worker_threads、npm；六 `node:wasi` 与 Vite 8、
  替身、zstd、UDP、DNS；七 调用栈兼容、WebKit 提速、Portal 路由、WebCodecs、外部存储、FFmpeg；八 HTTP/2（curl/git、Node）、出站 UDP。
- 环境（11-16 04:45 授权，已延到 11-24）：工作站是用户 Windows 主机里的 WSL（Docker，24 核和内存与它共用）：主会话加子代理合计最多 8 个核、
  容器串行跑（并行十来个浏览器容器卡住过 Windows）；WSL 的文件缓存不还给 Windows（缓存 38 GB 时 vmmem 提交 45 GB），用完的临时目录和大文件随手删。一切在
  `~/h5box-toolchain/` 和 Docker 里（名字以 `h5box-` 开头），不改动宿主。演示 `demo-w8/`（容器 `h5box-demo`，回环
  8080/8090/8091），`w8-main/` 是合并树与回归脚本（WebKit 分 14 组），`w8-base/` 是第八波子代理的基线。DNS 是 fake-IP，网关要带
  `--allow-net`。
- 踩坑：云端会话容器装不了 LLVM ≥ 21（真实工具链只在工作站）；4 核 15 GB，重的回归不与子代理并行（OOM，子代理
  也可能 `pkill` 掉主会话的测试）；会被平台重启（文件在、后台进程没了）。它出网的 TLS 被本机代理重签：盒内连真实
  互联网用直连后端加 `allowPrivate`、信任 `/root/.ccr/ca-bundle.crt`，要验证真实证书链就到工作站经网关测。
- 踩坑：浏览器 Worker 的全局对象从 `WorkerGlobalScope.prototype` 继承 Web API，只删自身属性删不干净。Node 绑定里的
  空桩要到真实负载才暴露（legacyMainResolve、`--eval` 的默认值）：新功能合入前拿真实工程在演示里跑一遍。
- 踩坑：npm 只在全新安装时应用新加的 overrides；create-vite 的模板已改用 TypeScript 7（Go 的原生
  编译器）和 oxlint；npm 11 不跑全局安装的脚本，嵌套的 npm 会继承 `npm_config_global`。
- 踩坑：WebKit 的 `Atomics.waitAsync` 在空闲线程里超时不结束、还丢唤醒（只探一次会误判，WebKit 慢一个量级就是它）；
  共享内存增长时用过它的 Worker 被 terminate 会让页面崩溃或卡死（多线程 git），页面崩溃时看宿主 dmesg 的位置。
- 踩坑：Playwright 自身的限制（Firefox 的跨源 iframe 与经 SW 加载的 iframe，WebKit 的 Cache API 与 `page.route`）复现在
  `tests/e2e/browser-quirks.mjs`。第八波：box 之间进程号重复，测试的临时文件名别用 `$$`；`curl … | head -1` 在 Firefox、
  WebKit 里让 curl 报写失败；Node 的 http2 不认 `Upgrade: h2c`；工作站到 8.8.8.8 的 UDP 丢约两成（223.5.5.5 不丢）。
- 踩坑：Firefox 的内容进程在负载高时偶发崩溃（缺口 9）：进程的 Worker 晚 100 ms 才结束，关 box 先让内核收尾再结束
  它的 Worker；测试里 `await box.shutdown()` 之后才停网关（否则 Firefox 记一条 WebSocket 被掐断的错误）。判断回归或
  修好，要两棵树在同样的负载下轮流各跑几十遍；低负载下的差别不可信。
- 踩坑：与原生 Node 互验的测试：跑测试的是 Node 22，box 里是 26（zstd 的截断处理、DNS 记录的 `type` 等处不同，按 26
  断言）；测试进程里起着服务器时不能用 execFileSync 调原生程序去连它（堵住自己的事件循环），用 spawn。
- 踩坑：wali-musl 的毛病用 `tools/toolchain/patches` 修（清单见 toolchain.md）；vfork 等同 fork（BusyBox wget 改了配置）。
- 踩坑：Firefox 回收没有引用的 Worker，哪怕它在运行或阻塞着（缺口 11 的根因）；Firefox、WebKit 起 Worker 要经页面
  主线程（主线程忙时起不来）。内核自己也往内核日志写（启动后不久的 `waitAsync:` 行）：测试别假设日志此刻没有别人写。
- 踩坑：浏览器自带的编解码器各有毛病（Firefox 的 H.264 出 B 帧、解码转 RGB 的颜色；WebKit 的 VP9、AV1、MP3、FLAC、
  Vorbis），列在 architecture.md 的 FFmpeg 一节；会让页面崩溃的探测放单独页面（`72-webcodecs.mjs` 的 `survives`）。限核的
  容器里 Firefox、WebKit 报宿主的核数（box 的 nproc 跟着），空转等待的多线程（libvpx VP8）慢一个量级：量速度写明 `-threads`。
- 踩坑：`helpers.boot()` 的裸环境要先 `busybox --install -s`，git 还要 `/usr/libexec/git-core` 下的链接；演示镜像里都已装好。测
  REPL 要等屏幕不再变化再按键，否则回车被当成粘贴。
- 踩坑：Chromium 里被移除的 iframe，MessagePort 关闭和 pagehide 都不可靠，用 Web Lock 判断文档
  是否还在；跨站 iframe 的存储和 SW 按顶层站点分区，127.0.0.1 与 localhost 是两个站点。
- 踩坑（子代理）：worktree 可能从 `main` 起头，任务书写明先对齐工作分支；带 git 字样的 heredoc、很长的复合命令可能被 worktree
  检查拦下（提交被拒时改动留在暂存区由主会话取）；scratchpad 各放各的子目录；主会话不 `cd` 进它们的 worktree，一律 `git -C`。合并时核对报告里的“没查清”“偶发”
  （第八波的“UDP 丢包”其实是查询 ID 重复），合并后必须整体复测；子代理只跑相关分组（基线落后于工作分支，整套回归会撞上已修的问题），留下的测试进程由主会话核对 PID 后停掉。工作站：
  复用已校验的源码包，用 `docker ps` 确认容器已停，按进程号停进程（不按名字匹配）。
- 踩坑（第八波收尾）：偶发失败先查测试自己的竞争（服务器还没监听就被预览、Vite 的客户端没连上就改文件、异步报错晚于断言），负载高时才露；控制台报错带上地址和所在步骤才查得动。Node
  的测试对不上时对照 libuv 的做法（`reset()` 原来没设 SO_LINGER）。
