# 架构说明

## 架构

```
 页面主线程                    内核 Worker                         进程 Worker × N
┌───────────────┐ postMessage ┌───────────────────────┐ 系统调用通道  ┌────────────────────┐
│ H5Box API     │◄───────────►│ KernelService          │◄────────────►│ ProcessRuntime      │
│ xterm.js      │             │ └ Kernel               │ (SAB+Atomics) │ ├ WALI/WASI 适配层  │
│ Service Worker│             │   VFS · tty · pipe     │               │ └ Wasm / JS 实例    │
│ (Portal)      │             │   net · signal · mm    │◄─ 共享线性内存 ┤   一个进程或线程    │
└───────────────┘             └───────────────────────┘               └────────────────────┘
```

- **内核**（`src/kernel/`）：单线程 TypeScript，跑在独立 Worker，不依赖浏览器 API，宿主差异一律经 `Platform` 注入，同一份代码也在 Node 运行。
- **同步系统调用**（`src/shared/channel.ts`）：每线程一块 1 MiB `SharedArrayBuffer` 通道，进程写请求后 `Atomics.wait` 阻塞，内核答复后唤醒，阻塞式 Linux 代码不用改。内核用 `Atomics.waitAsync` 等门铃（不可靠时走辅助 Worker，见[浏览器差异](#浏览器差异)，判定记入 `dmesg`），往返约 1–3 µs。浏览器唤醒等门铃的内核需几十微秒，所以浏览器里内核做完最后一件事后再空转 0.5 ms 找活儿（`Platform.idleSpinMs`，每 0.1 ms 让出一次宏任务，避免拖慢连续 fork 和定时器）。
- **只读文件租约**（`src/kernel/lease.ts`、`src/runtime/wali/lease.ts`；做法与数字见 [compat.md](compat.md#只读文件的租约做了)）：只读打开 memfs 普通文件时，应答带属性、通道末尾租约字（偏移 + 1）及 ≤ 16 KiB 文件的内联字节（> 16 KiB 文件同样拿租约，仅不内联字节，读时按需走 `K.lease_pread`），小文件的 `read`/`pread` 与任意大小的 `lseek`/`fstat`/`close` 在线程自己的 Worker 里答。任何经内核操作该描述符、改文件属性/内容、加 inotify 监视或文件锁都先原子将租约字换为 0 收回（由 `Inode` setter 与 `MemFile.len`/`reserve()` 结构保证）；内容是该线程独享副本，进程间仍不共享内存。`boot({ fileLeases: false })` 或 `trace: true` 时停用。
- **ABI 分层**：`src/runtime/wali/` 将 `wali.SYS_*` 译为 ABI 中立的内核调用，内核不碰结构体布局。WASI preview1（`src/runtime/wasi.ts`，[wasi.md](wasi.md)）同样在进程 Worker 翻译，不增 kcall。AArch64 ELF 翻译见 [arm64-jit.md](arm64-jit.md)。
- **加载时改写**（`src/wasm/module.ts`）：把线性内存改为内核创建并持有的共享导入内存（`fork` 复制、多线程共享、`mmap` 增长的基础），导出函数表和可变全局变量（供信号 handler 调用与 `fork` 恢复栈指针）；只改接口段，不碰代码。
- **fork / setjmp / execve**：Wasm 不能复制调用栈，`fork()` 靠 Binaryen Asyncify 展开栈到线性内存，内核只复制在用区间（`Mm.liveRanges`）后再实例化（见 [process-start.md](process-start.md)），父子各自倒带；`setjmp`/`longjmp` 用 JS 异常展开再用快照倒带；`execve` 在同一 Worker 实例化新映像，pid 不变，saved uid/gid 取有效值（盒里无 set-ID 程序）。
- **posix_spawn**（`wali.SYS_h5box_spawn` → `src/kernel/sys/spawn.ts`）：wali-musl 的 `posix_spawn`/`posix_spawnp`（含 `system()`、`popen()`、Rust `Command`）经一次同步内核调用起子进程，程序不导入 `SYS_fork`、不过 Asyncify。`actions`/`attr` 直接读取 musl 的 `struct fdop` 与 `posix_spawnattr_t` 布局（只在 `runtime/wali/structs.ts` 读取，**升级 musl 时须核对 `fdop.h`、`spawn.h`**）；单次最多 4096 个文件动作（`SPAWN_MAX_ACTIONS`，超限 `ENOMEM`）；外部存储 `Restart` 只重跑当前动作；能失败的都在建进程前完成。与 Linux 的已知差异：文件动作中 `/proc/self` 指向父进程；不继承调度策略与 CPU 亲和；装了处理函数的 32–34 号信号回默认（musl 置忽略）；调用者在调用中被杀时不留子进程；`SETSID` 打开无主终端后、子进程建好前，终端 `^C`/HUP 无目标。
- **动态装载**（`src/runtime/dl.ts`、`src/kernel/dl.ts`，详述见 [dynamic-loading.md](dynamic-loading.md)）：`wali-cc -rdynamic` 链的程序可 `dlopen()` 预处理过的 `dylink.0` `.so`（数据走 `mmap`、函数放表尾），所有线程按进程内存里 `__h5box_dl_registry` 同一顺序实例化以保地址/表下标一致。`dlopen` 返回前内核经状态字与信号字确保其余线程已装或重入用户代码前必装；内核缓存库内容与编译后模块，之后文件改动不影响已装进程。未过 `--side-asyncify` 的库在栈上时 `fork` 得 `ENOSYS`、拒 `setjmp`；带异常标签的库使该进程 Worker 不复用。
- **命令组与上限**：宿主起的进程及其后代（含被 init 收养者）成一个**命令组**（`startCommand`/`endCommand` 让常驻 shell 每条命令成一组），`terminate` 按组/后代/进程组循环发信号到全退；资源上限只在增长入口检查，CPU 时间每 10 ms 采样通道状态字、不进系统调用路径（[limits.md](limits.md)）；agent 层在 `src/agent/`（[agent.md](agent.md)、[agent-remote.md](agent-remote.md)）。
- **内存回收**（`src/kernel/mempool.ts`、`src/kernel/mm.ts`）：浏览器单页仅能同时持有约 120 块 Wasm 内存且退出后要等 GC 释放，内核维护回收池：常规池 ≤ 8 块、合计写过字节 ≤ 128 MiB（单块阈值 `POOL_MAX_MEMORY_BYTES = 64 MiB`），另设大内存槽 ≤ 2 块、合计 ≤ 1 GiB（覆盖多核/大进程连续 fork）。空闲时分片（256 KiB/宏任务）只清写过的区间（`Mm.writtenRanges`）；`PROT_NONE` 映射交出时不清（`Mm.uncleared`），赋权限时才清；`fork` 只复制 `Mm.liveRanges` 并清前主残留（野指针写到未映射处不拷不清）。仅当进程死亡时各线程均在系统调用或本地等待（通道 CAS 置 `DEAD` 停住）才可复用。池空且新建被拒时先逐次减半 `maximum`（不低于 64 MiB 和初始大小，应对 WebKit 缺口 3；回收后只匹配原请求上限），仍失败则重试最多 2 秒再 `ENOMEM`。详见 [process-start.md](process-start.md)。
- **进程 Worker 复用**（`src/kernel/workerpool.ts`）：线程干净结束时通道置 `RELEASED`，停在 `park()` 的线程抛 `ThreadReleased` 展开 Wasm 栈回事件循环并入池（默认开 `workerReuse`；静置 30 秒回收用过的 Worker）。跑过 JS 可执行文件、映像或已装库带异常标签、在用户代码里被杀或陷入（`trap`，含读不懂内核的回复）的 Worker 不复用；内核与进程 Worker 在 `ready` 与 `StartMessage` 里互验 `CHANNEL_PROTOCOL`（`src/shared/channel.ts`），缓存给了不同构建的一对时进程报错、不复用也不预热；Worker 堆拖住的旧内存按 ID 记账（`pinned`/`pinnedBytes`）超限或分配被拒时清退。详述与数字见 [process-start.md](process-start.md)。
- **信号、存储、媒体与网络**：信号在调用边界和循环头递送，默认动作由内核执行（死循环可被 `SIGKILL`/`^C` 杀）；根文件系统是按需下载的 `.h5img`，未改动且空闲的镜像文件内容按 LRU 回收（默认 64 MiB，`imageCacheBytes`，可执行文件编译后优先释放）；持久目录用卷（[volumes.md](volumes.md)），整系统状态用快照（[snapshots.md](snapshots.md)）；声音 `/dev/dsp`（[audio.md](audio.md)）、串口 `/dev/ttyUSB<n>`（[serial.md](serial.md)）、出站网络（[出站网络](#出站网络)、[fetch-network.md](fetch-network.md)）、Portal 见下文。

## 根文件系统镜像

单文件 `*.h5img`，启动只读头和索引，文件内容首次打开时整块按需下载。打包与 `--programs`/`--wheels`/`--extra` 见 [images.md](images.md)，层与完整性见 [snapshots.md](snapshots.md)。

- **格式（版本 3，`src/kernel/fs/image.ts`）**：三段小端存储——48 字节头（魔数 `\x89h5img\r\n`、版本、索引前 4 字节 SHA-256 校验、索引与数据区偏移/长度）、raw-deflate JSON 索引、256 KiB 分块 raw-deflate 数据区（压后不更小则原存）。
  - 索引硬链接约定（键 `i`）：同键仅树序第一项带属性，后续项只能有 `n` 与 `i`，多任何键即整份拒收（`EINVAL`）；首项落在 `/dev`、`/proc` 等保留挂载点未铺上时，后续名字亦不铺。
  - 版本 3 块表为 `[存储长度, SHA-256]`（v1/v2 为 CRC-32，只读不写）；v0.1.0 的 box 读不了版本 3（`unsupported version 3`）。
  - **镜像摘要**覆盖文件开头到索引结束（头 + 存储形式索引），从而连 `dataOffset` 与每块 SHA-256 一起钉住；给出 `rootfsSha256`/`sha256` 时读到的每字节均可溯源。
- **读取与缓存陷阱**：
  - 首次读取 `HEAD_PROBE = 384 KiB`（一次覆盖当前 `desktop.h5img` 的头、索引与 `DESKTOP_FIRST` 首块并留余量，保留紧随索引的数据前缀避免二次请求）。浏览器非 frame 模式下，`boot()` 起内核 Worker 的同时由页面预取这段 206 交内核复用（`image-head.ts`）；**frame 模式尚未做预取**。
  - 瞬态错误（网络断开、5xx、429、408）退避 100 / 300 / 1000 ms 重试 3 次，ETag 变更、404、416、长度或 `Content-Range` 不符立即 `EIO`。解压块放 16 MiB 内存 LRU。
  - 持久缓存走 Cache API（`h5box-images`）：只存压缩块；头与索引**不存这里**（因为同源 JS 可写 Cache API），除非嵌入方给了摘要（按摘要存入 `pinned/<sha256>`，取出先验 SHA-256 才免发请求）。未给摘要时每次 `cache: 'no-cache'` 问服务器：Chromium 走 HTTP 缓存 304，Firefox 与 WebKit 不缓存 Range 响应，每次重下 384 KiB。
- **限制**：首次读文件整份读入 memfs（无部分读，大文件用[外部存储](#外部存储大文件挂进-box)）；未改动且无打开/映射/租约的镜像文件内容超出 `imageCacheBytes`（默认 64 MiB）按 LRU 释放并在下次重读；无写回 overlay。
- **测量**（`tests/e2e/image-bench.mjs`，Chromium + `scripts/serve.mjs`）：演示镜像（26 文件，10.6 → 3.4 MiB）冷启动 2 请求 78 KiB、重载 1 个 304（0 B）；合成镜像（10,036 文件 / 10,698 项，70 → 36 MiB）挂载含取索引 53–75 ms、冷启动 3 请求 165 KiB、深处读小文件 1 请求。

## 能运行什么程序

内核实现 **WALI** 开放规范（导入 `wali.SYS_*`，结构体布局同 x86-64 Linux，指针 32 位），上游 LLVM（≥ 21）与 Rust（tier 3 `wasm32-wali-linux-musl`）直接支持：

1. **无 libc C 程序**：含 `userland/include/wali.h`，`npm run build:programs` 编译。
2. **带 musl libc 的 C/C++ 程序**：用 WALI 工具链编后经 `node tools/prepare-wasm.mjs` 加 Asyncify（用到 `fork`/`setjmp` 时）与循环头信号检查（[toolchain.md](toolchain.md)、[userland.md](userland.md)）。
3. **预编译二进制**：`npm run fetch:apps` 拉取 WALI 固定提交的 `lua` 与 `vim` 并预处理（bash、sqlite3 均由本仓库工具链自编）。
4. **Rust 程序**：派生工具链镜像 `h5box-toolchain-rust` 编译，预处理同 C（[toolchain-rust.md](toolchain-rust.md)）。
5. **WASI preview1 程序**（`wasm32-wasip1` / `wasi-threads`）：无需本仓库工具链与预处理，给执行权限直接运行，但无 `fork`、信号处理函数与自建套接字（[wasi.md](wasi.md)）。

## 开发与测试

常用命令见 `package.json` 与 [testing.md](testing.md)。几条不直观的约定与排查方法：

- **自带 C 程序编译器版本**：入库的 `userland/bin` 与 `tests/programs/bin` 由 **clang 20（20.1.2）** 编译（clang 18/19 字节不同），提交新产物前保持同版本。
- **排查卡住**：`boot({ trace: true })` 打每次系统调用；`box.processes()` 的 `threads` 标出通道状态（`idle` 跑用户代码、`request` 内核未接手、`response` 线程未取走）以分清哪侧卡住。
- **产物与体积上限**：默认 minify 且 source map 不内嵌源码（`sourcesContent: false`），可读构建加 `--no-minify`。体积红线分为两层（由 `tests/unit/dist-budget.test.ts`、`tests/integration/pack-dist.test.ts` 与既有单包单测硬卡）：
  - **首屏常驻预算**（独立 `zlib.gzipSync(-9)`）：无头核心 T0（`h5box.js` + `kernel.worker.js` + `process.worker.js`）**≤ 300 KiB**（单文件 `kernel.worker.js` **≤ 210 KiB**），完整桌面首屏（T0 + `display.js` + `screen.js` + `display.worker.js` + `shell.js` + `desktop.js`）**≤ 400 KiB**；保留单包护栏 `display.js ≤ 47,600 B`（`session-bus.test.ts`）、`desktop.js ≤ 28,450 B`（`shell-files.test.ts`），并以 `esbuild` `metafile` 守卫 T0 不混入按需/第三方重依赖；
  - **发布包总预算**：移出 `.map` 后的纯运行时主包 `h5box-dist-<版本>.tar.gz` **≤ 2.0 MiB**（预警线 `1.85 MiB`，触线时拆分实验性附件包，不上调总包上限），伴生调试包 `h5box-dist-<版本>-maps.tar.gz` **≤ 2.0 MiB**。
- **对照与夹具**：与 Linux 对齐的测试先用 `tests/programs/native/` 在真 Linux 上核对；第三方 npm 夹具不入库，经 `node tools/nodejs/fetch-fixtures.mjs` 按 `npm ci --cpu=wasm32 --os=linux` 装进 `node_modules/.cache/h5box-fixtures/`，缺夹具的测试自动跳过。

### 构建与发布件

- **部署约定**：`npm run build` 写出 `dist/`（入口清单见 `scripts/build.mjs`，部署与缓存建议见 [embedding.md](embedding.md)），整目录放同一路径下，Worker、SW 与按需包均相对 `h5box.js` 寻址（`frame.html` 与 `frame.js` 即 frame 专用源所需的全部）。
- **发布件**（`npm run pack:dist`，`scripts/pack-dist.mjs`）：清 `dist/` 重建，分流输出两个同顶层目录（`h5box-dist-<版本>/`）的可复现归档与各自校验文件：
  - 主运行时包 `release/h5box-dist-<版本>.tar.gz` 与 `SHA256SUMS`：含全部运行时资产（**不含 `.map`**，`.js` 保留末尾 `//# sourceMappingURL` 注释）、`LICENSE`、`NOTICE`、`LICENSES/`、`THIRD-PARTY-LICENSES.txt`、`MANIFEST.json`（工作区有未提交改动时 commit 带 `-dirty`）；
  - 伴生调试包 `release/h5box-dist-<版本>-maps.tar.gz` 与 `SHA256SUMS.maps`：含全部 `dist/*.map`、同字节 `LICENSE`/`NOTICE`（满足独立分发合规且叠解不破校验）与 `MANIFEST.maps.json`；线上需要 DevTools 还原行列号时直接叠解到主包同一目录即可自动映射且不覆盖 `MANIFEST.json`。
- **许可门禁**（`scripts/licenses.mjs`）：拆包前要求 `dist/` 下每个 `.js` 均存在对应 `.js.map`，照常从全部 `dist/*.map` 的 `sources` 加 `CARRIED`（just-bash 内带的 `re2js`、`ieee754`）反查所有打包进来的 npm 包，任何包缺少许可文件或未在 `NOTICE` 提及即报错中止。
- **可复现性**：条目排序、属主 0:0、时间取 `$SOURCE_DATE_EPOCH`（或提交时间）、gzip 头零时间且 OS 固定为 Unix；同提交同锁文件同 zlib 版本逐字节一致，跨 Node 版本 zlib 压缩率可能改变 `.tar.gz` 哈希，但包内每个文件 sha256 不变。验证：本地 `pack:dist` 输出目录仅解主包可直接 `tar -xzf h5box-dist-<版本>.tar.gz && sha256sum -c SHA256SUMS`；校验 GitHub Release 发布的顶层 `SHA256SUMS`（末尾拼接了 `h5box-apps-<版本>.tar.gz` 与 `h5box-apps-<版本>-source.tar` 两行）时，仅下载主包须执行 `tar -xzf h5box-dist-<版本>.tar.gz && sha256sum -c --ignore-missing SHA256SUMS`（三归档齐下可不加 `--ignore-missing`）；伴生调试包独立解开或叠解至主包目录后均直接运行 `sha256sum -c SHA256SUMS.maps`。

## 参考与说明

- BrowserPod：[发布说明](https://labs.leaningtech.com/blog/browserpod-annoucement)、[1.0](https://labs.leaningtech.com/blog/browserpod-10)、[2.0](https://labs.leaningtech.com/blog/browserpod-20)、[架构深入](https://labs.leaningtech.com/blog/browserpod-deep-dive)、[Rust 支持](https://labs.leaningtech.com/blog/browserpod-rust)、[4.0](https://browserpod.io/blog/browserpod-40/)、[文档](https://browserpod.io/docs/overview)
- WALI：[仓库](https://github.com/arjunr2/WALI)、[规范](https://wasm-thin-kernel-interfaces.github.io/WALI/specification/)
- 本仓库采用 Apache-2.0 许可（见 `LICENSE`、`NOTICE`）。全部文档索引见 [docs/README.md](README.md)。

## Portal：流式响应、原始连接与 WebSocket

- **内核与背压**（`src/kernel/net/http.ts`）：`connectFromHost` 绕过监听队列等待（满时仍排入，至多 4097）；请求剥离逐跳头并固定 `Accept-Encoding: identity`、`Connection: close`，请求体整体发送；内核只在页面拉取时每次读 ≤ 64 KiB，服务器最多领先 256 KiB 接收缓冲 + 64 KiB。**陷阱**：Chromium 的 `fetch()` 即使脚本不读也会把整份响应体读进内存（实测 64 MiB），`box.fetch({ stream: true })` 无此问题。SW 用 `highWaterMark: 0` 流中转并 `event.waitUntil` 保活到正文结束；`FinalizationRegistry` 须挂在流底层 source 上而非 `ReadableStream` 对象上（否则 WebKit/Chromium 长流中途被 GC 关断）。SW 枚举窗口后遇到已关闭窗口须跳过（WebKit `postMessage` 抛 `NotFoundError`）。
- **Portal 命名与 DIP 隔离**：名字格式 `<box>/<端口>`（旧缓存中 `<box>/app/<id>` 读回丢弃）。页面模式与同站 frame 模式下，SW 注册 URL 带 `?isolate=1`，`boxResponse()` 给所有 Portal 响应加 `Document-Isolation-Policy: isolate-and-credentialless` 并剥离服务器自发 DIP 头，使盒内页面在 Chromium 页面模式下进独立进程、死循环不卡死嵌入页与外壳（同站 frame 下守住嵌入页，但桌面与页面同进程会卡死到重载，推荐跨站 frame 部署；代价：Chromium 中嵌入页脚本碰 Portal iframe DOM 抛 `SecurityError`，改走 `postMessage`/`box.capturePortal()`，见 [browser.md](browser.md)）；跨站 frame 不加。
- **WebSocket 与 shim**（`src/portal/websocket.ts`、`shim.ts`）：SW 截不到 WebSocket，因此在经 Portal 导航的 `text/html` 的 BOM/空白/注释/doctype 之后注入 `<script src="<portal.sw.js>" data-h5box-portal="…">`（不改文档模式；CSP 有 nonce 时带同 nonce），将同源 `window.WebSocket` 经 SW 转交拥有者的 `box.connect`（不支持压缩扩展）。连接存续靠文档与拥有者争抢一个 **Web Lock**（MessagePort 关闭与 `pagehide` 在 Chromium 移除 iframe 时均不可靠）。**不覆盖**：文档创建的 Worker、非 HTML 入口（SVG/PDF/`srcdoc`/`about:blank`/`document.write`）、CSP 不放行 `'self'` 且无 nonce 的页面。另外，HttpOnly cookie 与服务器经 Portal 设置的 cookie 不会出现在握手里（SW 构造的响应无法 `Set-Cookie`）。
- **前端路由**（`src/portal/routing.ts`）：
  - 预览 iframe 里首个脚本用 `history.replaceState` 剥掉 `/__portal__/<box>/<端口>` 前缀，使 SPA 路由无需配 `base`；**顶层标签页不去前缀**（地址栏回车与工具栏刷新不经文档，Firefox/WebKit 导航 `FetchEvent.clientId` 为空、Chromium 给被替换文档、三家均无 `replacesClientId`，且 `replaceState` 后三家的 `Client.url` 仍为载入时地址，去前缀刷新必落到宿主服务器）。
  - 文档内跨文档导航经 Navigation API `navigate` 事件补回前缀；`window.open`、`Worker`、`SharedWorker` 的同源 URL 也加前缀（使 Worker 请求凭 referrer 认出 Portal，并防 WebKit 跨 Portal 按 URL 复用脚本内存缓存）；离开时在 `beforeunload` 恢复前缀以支持后退/前进（不用 `pagehide`：WebKit 后退时 `pagehide` 里的 `replaceState` 改不到离开条目）。
  - SW 将客户端表持久化到 Cache `h5box-portal-clients`（60 s 清理失活项）以应对空闲 SW 重启；所有子资源加 `Cache-Control: no-store`（防 WebKit 按 URL 跨 Portal 复用内存缓存）；改写同源 `Location` 重定向头。
  - **不接管 / 边界**：Portal 文档内同源子 iframe（仅见无前缀 referrer）、右键新标签页/拖出链接、跨窗口表单 `target`、应用自用 Navigation API `intercept()`（被先取消成整页导航）、被 204/下载取消的导航（WebKit 下 `beforeunload` 早于 `navigate`，被别的监听者取消的导航也会留下前缀直到下次 `pushState`）、WebKit 后退到 POST+`pushState` 条目偶发重 POST 到无前缀地址。
- **嵌入方追加的 CSP**（`box.enablePortals({ csp })`）与**信任模型**：
  - 策略经 SW 注册地址传递（`portal.sw.js?csp=…`，校验：非空、≤ 4096 字符、可打印 ASCII 且无 `,` 与 `"`；编码后最长 ~12 KB，nginx 默认 8 KB 请求行需调大），由唯一出口 `boxResponse()` 排在服务器响应头之前（只能收紧，且重启 SW、冒充 `OwnerQuery` 均绕不过）。
  - **一个源一条策略**：同源最后一次 `enablePortals()` 生效并覆盖旧注册（被换策略的 box 收到 `warn`），需不同策略须分源。换策略时正在服务的 SW 立即改用 `waiting` worker 的策略，消除空窗；但旧 SW 有在途请求时，Chromium 会把新 SW 拖到下次导航才激活（该次异步导航可能卡住，重载即好），Firefox/WebKit 接手瞬间在途请求会转给源服务器直接响应且不带 Portal CSP（测试服表现为 404，生产站若有 SPA fallback 则回宿主页，重载即好）。旧版 `frame.js`/`portal.sw.js` 拒以 `EOPNOTSUPP`。
  - **前提**：策略须禁止同源 worker（`worker-src 'none'` 或仅 `blob:`，否则预览页可重注册不带 `?csp=` 的 `portal.sw.js`，`enablePortals()` 会 `warn`）；经 WebSocket shim 连 box 自身服务器的连接不出浏览器、**不归 `connect-src` 管**，但 `script-src` 需放 `'self'`（或 nonce）否则 shim 被拦。
  - **非安全边界**：可挡误操作与提示注入（另配 `frame-src 'none'` 堵同源非 Portal 404 子 iframe，`sandbox` 去 `allow-popups` 堵 `window.open`——否则顶层页落在第一方分区、无此 SW 而不带 CSP，单写 `form-action`/`base-uri`）。**堵不上**：导航 URL 外泄（无 `navigate-to`）、WebRTC/DNS 预解析、服务器自带 `report-uri`/`report-to`（不删是遵守“只追加、不改服务器头”原则）、注销 SW 造成 DoS、Firefox/WebKit 无 DIP 时访问 frame 页、非 frame 模式下同源访问嵌入页、借跨预览 `target` 导航改写他框。
- **按端口停服务**（`box.stopPortal(port, { graceMs })`）：不靠进程组（agent shell 会话无作业控制，后台服务与会话 shell 及同会话别的服务共享 `pgid`，杀 `-pgid` 会误杀），改为对所有持有监听套接字的进程沿父进程在同**命令组**（`limits.ts`）内向上寻根，停在终端交互 shell 之下（终端内再起一层交互 shell 非控制进程，根会落在该内层 shell 并一并停掉），再按 `terminate` 结束（先 SIGTERM、默认 2 s 后 SIGKILL）。双重 fork 守护进程只停自身；同一脚本起两个服务会一起停；已停幂等回 `[]`；端口仍被新会话接管或途经 `SCM_RIGHTS` 持有时报 `EBUSY`；`internalPorts` 报 `EPERM`；`PortalInfo.pid` 为 `listen()` 进程（宿主或旧 frame 为 0）。
- **截图**（`box.capturePortal(target, options)`）：
  - 浏览器无 iframe 截图接口，由文档按需加载 `dist/portal.capture.js`（SnapDOM 3.7.1，305 KB / 104 KB gzip）重画 DOM 并编码（PNG/JPEG/WebP，上限每边 16384 px、总 64M px、64 MiB）。
  - **路径约束**：嵌入方先向 iframe 窗口发一次性随机标记并等其确认，再经 SW 转发带 MessagePort 的请求，文档只认 SW 转发（防跨站拿到窗口引用的页面要图，并解决窗口消息与 SW 消息乱序）。
  - **尺寸与视口陷阱**：隐藏或 0 宽高的预览 iframe 直接 `EINVAL`（不交 1×1 假图）；端口模式临时 iframe 固定在视口内 `opacity: 0; pointer-events: none` 加 `!important` 与 `scrolling="no"`（三家浏览器对视口外 iframe 仅给 0–1 个 rAF，且嵌入页样式/滚动条会改视口大小）；不用 SnapDOM 的 `clip: 'viewport'`（怪异模式下按 `<html>` 截成整页）；SVG `<foreignObject>` 必经 `data:` 画到画布（`blob:` 在 Chromium/WebKit 污染画布）。
  - **CSP 与信任**：要求策略放行本源脚本与 `img-src data:`，否则直接 `EACCES` 不交白图；缺失/跨源资源计入 `missing`；`fullPage` 下 `position: fixed` 画在当前滚屏处，根元素 `zoom`/`transform` 会放缩结果。返回的图完全由盒内页面构造，嵌入方仅验魔数与像素尺寸、不收 SVG，只作图片用。
  - **数字**（`42-portal-capture.mjs`，1280×800 页面，Chromium 本机 / Firefox 与 WebKit 工作站）：视口 139–168 / 104–127 / 158–214 ms，整页（高 3000）115–147 / 122–134 / 775–833 ms，`scale: 2` 111–149 / 117–136 / 195–230 ms；PNG 视口 9–27 KB。

## 默认系统

镜像构建由 `tools/mkrootfs.mjs` 驱动，具体清单见 [images.md](images.md)：

- **用户态布局**：恒带 `/bin/toolbox`；有 BusyBox 时构建期在 Node 内核跑 `busybox --list-full`（不存静态表）生成全部 applet 链接（1.36.1 共 350 个，`/bin/sh` 为 ash）；bash 无 `SYS_BASHRC`，靠 `/root/.bashrc` 转读 `/etc/bash.bashrc`；git 带 `/usr/libexec/git-core/git-{upload-pack,receive-pack,upload-archive}` 链接与空 templates。
- **两份演示镜像**（`scripts/build.mjs`）：开发者视图 `demo/rootfs.h5img`（亦为浏览器测试镜像）按 `DEMO_WHEELS` 装 `numpy`、`pandas`（含依赖，72.7 MB / 9,502 项，索引 142,681 B 落在首读 256 KiB 内）；桌面页 `demo/desktop.h5img` 装程序包全部程序与全部 Python wheel 并用 `--first` 把 `.desktop` 与图标放最前（`apps-sc3l-dnd`：203.0 MB / 12,293 项，索引 228,829 B 仍在 256 KiB 内，但首个桌面块超出首读 53,878 B，冷启动多 1 次请求）。两镜像含 `/opt/arm64/` 示例 ELF（演示页 `?arm64=1`/`?arm64=interp` 开启，默认关）。
- **冷启动下载与持久化**：BusyBox 作默认 shell 时冷启动 3 请求约 845 KiB（仅 toolbox 为 2 请求约 78 KiB），重载 1 个 304。根文件系统每次启动重建，跨刷新目录靠持久卷（[volumes.md](volumes.md)，演示页挂 `/root`），整系统状态靠快照（[snapshots.md](snapshots.md)）；旧的 `storageKey`/`persist` 已移除。

## 外部存储：大文件挂进 box

将 `File`/`Blob`（只读）、OPFS（浏览器读写）、宿主目录（Node 读写）按 64 位偏移（JS 数到 2⁵³）就地挂载，不进 memfs。用户本地目录句柄走同一 `ExtFs` 但声明 `shared`（按需读树 + 异步查找抛 `Restart` 重跑系统调用 + git 覆盖层），详见 [local-dir.md](local-dir.md)。

- **缓存、锁与停放机制**（`src/kernel/fs/extfs.ts`）：
  - Blob/OPFS/宿主目录挂载时读整棵树，**挂载期间外部改动不可见**；OPFS 用 Web Lock（`h5box-opfs:<目录>`，祖先共享、本目录独占，等 3 s 兼容重载）防跨页同挂。
  - Blob 按 1 MiB 分块（每挂载 16 块共享缓存、顺序预读 2 块）；`mmap` 映射前先把范围读入。
  - **停放（parking）与 `.h5box-trash`**：三家浏览器的 OPFS 均禁止移动/删除已开 `SyncAccessHandle` 的文件（`NoModificationAllowedError` / WebKit `InvalidStateError`）。内核先关句柄、执行驱动操作、再在新路径重开（期间读写等待、mmap 写回暂存）；删除已开文件则移入根下 `.h5box-trash` 到最后一次关闭再删（挂载时清理残留）。Chromium OPFS 无目录 `move()`，改逐个建目录移文件再自深而浅删旧目录（**非原子**）；WebKit `move()` 移到已开文件上会静默替换，WebKit/Firefox 文件 `move()` 能盖掉目录，故驱动统一用 `move(目录, 名字)` 且 `ExtFs` 绝不往非空目标直接 `move()`。
- **与 ext4 的语义差异（照 Linux vfat `quiet`）**：
  - 软/硬链接、`mknod`（含 `bind` UNIX 套接字）→ `EPERM`；`RENAME_EXCHANGE`/`RENAME_WHITEOUT` → `EINVAL`；文件名含 `\` 或根下 `.h5box-trash` → `EINVAL`；超 255 字节 → `ENAMETOOLONG`。
  - `chmod`/`chown`/`utimensat` 静默成功不落盘（权限恒 `0755` 属 root，避免 `tar`/`cp -p` 失败且让 `git` 设 `core.filemode=false`）；每次挂载 inode 重编号（`git` 会重比内容）；`statfs` 报 FUSE 魔数缓存 2 s；挂载点下不进快照；只读挂载盒内重挂可写得 `EACCES`。
- **宿主目录安全约束**（`src/node/hostdir.ts`）：隐藏设备/FIFO/套接字；宿主符号链接作为链接本身暴露，由内核仅在 box VFS 内跟随（绝不跟随宿主链接）。每次操作逐级 `lstat` 路径目录（链接 `ELOOP`）并用 `O_NOFOLLOW | O_NONBLOCK` 验普通文件；`box.getFile()` 对 ≤ 64 MiB 同步读描述符、更大走 `fs.openAsBlob()`（安全前提：盒内不能改宿主 mtime）。**拦不住宿主上指向挂载外的硬链接**。代价（4 层 5,120 文件，本机空载 7 轮中位数）：挂载 45 → 57 ms、逐个打开读 55 → 88 ms（+6 µs/个）、重写 84 → 151 ms。
- **浏览器存储陷阱**：WebKit 临时上下文无 OPFS，持久上下文配额 1000 MB 且按句柄容量计费（新文件起步 ~1 MiB、删不退还，超限一次降到 5 MiB，见缺口 12）；Chromium 隐身/临时配置 OPFS 在内存里（15 GB 容器约 800 MiB），超限后 `truncate()` 静默无效、`write()` 返回 `2³²−8`，驱动核对大小与字节数转报 `ENOSPC`；OPFS 建大量小文件慢系浏览器自身开销（持久配置下 create / open / write / close：Chromium 1 / 0.5 / 0.3 / 0.3 ms，Firefox 2.2 / 4.6 / 0.3 / 3.9 ms 且忙时单个 12–62 ms，WebKit 各 ~0.2 ms），非 `ExtFs` 瓶颈；同一 fd 并发 `read` 不串行。
- **测量**（`tests/programs/bigio.c`，浏览器为工作站 5 核持久配置 `556370c`；对照 memfs 写 330 / 读 808 MiB/s、随机读 6 µs、建小文件 32 µs）：

| 项 | Node 宿主（ext4） | Chromium（OPFS） | Firefox（OPFS） | WebKit（OPFS，配额 1000 MB） |
| --- | --- | --- | --- | --- |
| 顺序写 / 读（含 `fsync`） | 598 / 577 MiB/s（4 GiB） | 600 / 620 MiB/s（5 GiB） | 609 / 900 MiB/s（5 GiB） | 704 / 1082 MiB/s（250 MiB） |
| 随机 4 KiB `pread` | 17 µs | 17 µs | 122 µs | 72 µs |
| Blob 挂载顺序读 | 376 MiB/s（1 GiB） | 425–426 MiB/s（5 GiB） | 780–915 MiB/s（5 GiB） | 442（250 MiB）/ 517 MiB/s（5 GiB） |
| 建 / 列(2000) / 删小文件 | 0.18–0.45 / 11 / 0.02–0.06 ms | 3.2 / 7 / 0.65 ms | 12–62 / 9 / 5–8 ms | 1.6 / 4 / 0.45 ms |

- **内存有界性**：5 GiB 读写与 2016 MiB（对比 231 MiB）ffmpeg 720p→360p 转码中，Chromium 内核 Worker V8 堆峰值 +68–155 MiB、GC 后回 +0；整浏览器匿名+共享 RSS 不随文件体积线性增长（231 → 2016 MiB 仅 +408 → +428 MiB，主要为 ffmpeg 自身内存）。

## 出站网络

内核不直接联网，经 `NetBackend` 委派给四种后端：**Wisp**（`wisp.ts`，自实现 Wisp v1.2 避开 LGPL 的 `wisp-js`）、**直连**（Node `src/node/net.ts`）、**fetch 网络**（免网关 HTTP/S 与 WebSocket，[fetch-network.md](fetch-network.md)）或**无**（默认，`ENETUNREACH`）。同时配 fetch 与 Wisp 时由 `RouteBackend` 按主机分流（`hosts`/`inject` 与按主机的 `handler`［`handled`］走 fetch，其余 TCP 与全部 UDP 走 Wisp——不按协议分是因为 HTTPS 须在知晓 CORS 前定下由谁终结 TLS）；`allow` 白名单管两条路，所有结果经 `NetStack.onRecord` 上报；tlsproxy 监听端口登记在 `internalPorts` 不通告嵌入方且 `RLIMIT_AS` 限 32 MiB。

- **地址布局（QEMU 用户态风格）**：box 为 `10.0.2.15`，后端所在机回环为 `10.0.2.2`，box DNS 为 `10.0.2.3:53`（TCP/UDP），fetch 内部地址 `10.0.2.4`。出站仅 IPv4（`AF_INET6` 得 `ENETUNREACH`，AAAA 空），无 ICMP（`ping` 不可用）。
- **box 内监听队列**（`socket.ts`）：`listen()` backlog 按无符号数限到 4096（`-1` 即最大，Rust `UnixListener` 依赖此），队列容纳 `backlog + 1`。满时 UNIX 阻塞等待（非阻塞 `EAGAIN`），回环 TCP 像 SYN 重传那样后台等（非阻塞 `EINPROGRESS`，与 Linux 区别：空位即连、不超时、不看 `SO_SNDTIMEO`）；`connectFromHost` 满时仍排入至多 4097。
- **名字解析与上游解析器**（`dns.ts`）：A 查询恒返回 `198.18.0.0/15` 替身地址（约 13 万 LRU 复用），`connect()` 时换回原名发给后端（兼容禁 UDP/禁 IP 的网关，代价：不存在的名字到 `connect` 才失败）。配了 `KernelOptions.dns` 时，MX/TXT/SRV/NS/CNAME/SOA/CAA/NAPTR/ANY 与非替身 PTR 经普通 `NetBackend.connect` 走 DNS-over-TCP 转发（5 s 超时，UDP > 512 B 置 TC；不暴露网关本机解析器以防触及 fake-IP/内网），A 仍给替身地址以保按名过滤。
- **套接字语义**（`outbound.ts`）：对端正常关闭（FIN）后照 Linux `CLOSE_WAIT`——读完缓冲得 EOF，首次非零写成功丢弃，此后写才 `EPIPE`/`SIGPIPE` 且 poll 才加 `POLLHUP`（与 Linux 差别：RST 后下一次写前不置 `SO_ERROR`/`POLLERR`）；直连后端真发包由对端 RST 决定。
- **Wisp 客户端限制与应对**：无连接确认（错误滞后到 `SO_ERROR`/下次读）；无半关闭（`shutdown(SHUT_WR)` 仅本地生效，依赖对端 EOF 的协议不可用）；关闭前若刚写过，推迟 1 s 发 CLOSE 防截断；下行仅 Chromium 有 `WebSocketStream` 反压（跨流暂存 > 4 MiB 停读，会拖慢同 WS 其他流），Firefox/WebKit/Node 无反压（但 HTTP/2 自身流量窗口如 curl 10 MiB 仍限住未读量）。
- **网关（`gateway/`）**：基于 `@mercuryworkshop/wisp-js`（LGPL-3.0 隔离在此子包，进程级全局配置），默认开启全部安全门禁：
  - 令牌在 URL 路径前缀（常数时间比较，错则 404），浏览器带 `Origin` 须匹配白名单。**写进前端的令牌等于公开**，公网部署须配 `--allow-host` 与 `--ports`。
  - 目的地双重检查：`--allow-host`（解析前按名查，管 TCP 与 UDP）→ `wisp-js` 解析后拦回环/私有/保留网段 → `src/node/netpolicy.ts` 补拦 NAT64/IPv4 转换地址（配 `--allow-net` 放行 fake-IP 如 `198.18.0.0/15` 时关闭库检查、由 `netpolicy.ts` 单独把关）。
  - 默认上限与接管：网关自接 `ws`（`WebSocketServer`）再交 `ServerConnection` 子类而不走 `wisp-js` 的 `routeRequest`（后者会在 info 日志打出含令牌路径），且须挂 `ws.on('error')` 防单条非法帧令整个网关进程退出。单消息 `5 + 65535` B（超则 1009 关 WS，防按包计额度放大内存）、下行缓冲 `SEND_BUFFER = 2 MiB`、WS 256/每地址 16（IPv6 按 `/64`）、未升级连接 64/每地址 16（10 s 头超时）、每 WS 64 流、空闲 10 min（UDP 2 min）。**反向代理后须把每地址上限调到总数**由代理限流。默认日志不记目的地（`--verbose` 才记）。
  - **`wisp-js` 上游缺陷与绕法**：流上限少算 1（+1）；自带 TCP 套接字关时清未转数据（自写 `GatewaySocket` 替代）；半缓冲补额度不算在途包导致慢链路 0x49 误杀（改 `creditWhenSpent`，用完额度且缓冲不超半才补，代价每半缓冲多 1 RTT）；连接失败一律报 `0x03`，对端 RST 也报 `0x02`（box 侧见到 EOF 而非 `ECONNRESET`，后续首写照 `CLOSE_WAIT` 成功丢弃）。

### 出站 UDP

- **机制与限制**：Wisp 侧每（套接字，目的地）开一个 UDP 流（`0x02`，无 CONTINUE 额度，与 TCP 共享流数，单 WS 至多 32 个 LRU 回收，空闲 1 min 客户端先关避免往网关已关流写，关套接字若刚发过则延迟 1 s 发 CLOSE）；直连后端按地址族每套接字一个未连宿主套接字并做地址+端口 NAT 过滤。`connect()` 不预开流；策略拒的 `EPERM` 按目的地缓存（最多 256 个）以便后续当场 `EPERM`；发送不阻塞（队列满静默丢包）；接收队列限 256 包 / 256 KiB；两端均无法转报 ICMP 端口不可达；仅 IPv4、无出盒多播/广播。
- **网关 UDP 策略与放大上限**：默认全拒（0x48 → `EPERM`），须 `--allow-udp <端口列表>` 显式放行（无“全部”简写），由 `GatewayConnection` 接管（过 `--allow-host`、`--max-streams`、`netpolicy.ts` 后 `connect()` 宿主 UDP 套接字，拒非目的地来包，绝不成为反射器）。每 WS 双向令牌桶默认 50 pps / 32 KiB/s（16 WS/IP → 每 IP 至多 800 pps / 512 KiB/s；全网关 12,800 pps / 8 MiB/s）。勿放行高放大端口（11211、1900、19）；允许按 IP 连接且有按名策略时勿放行 53。
- **数字**（第八波，工作站 WSL 2 核，`outnet udpbench` 64 B，网关不限速，回环回显 2 轮范围）：Chromium 经网关 0.51–0.59 ms / 6,700–7,200 pps，Firefox 1.0–1.2 ms / 2,300–2,700 pps，WebKit 0.75–0.76 ms / 4,700–4,800 pps，Node 经网关 0.69 ms / 11,400 pps，Node 直连 0.48 ms / 22,000 pps。内核产物 +5,019 B（gzip 1,304 B）。

## 公网 Portal 与中继

中继（`relay/`）给显式分享的端口提供 `https://<id>.<中继域名>/` 公网地址，按首请求 `Host` 原样双向转发字节（不解析后续 HTTP/WS/SSE）。

- **隧道协议差异**（`src/portal/tunnel.ts`，复用 `shared/wisp.ts` 但角色反置）：严格双向额度（每流 16 × 32 KiB = 512 KiB，用尽且交出后才补 CONTINUE，违规/超 16 直接关整条 WS，防止恶意页面撑爆中继内存；代价：50 ms RTT 单流上限约 10 MB/s）；空 DATA 为半关闭 FIN；CLOSE 立即双向中止；30 s 心跳 / 75 s 超时重连（适配后台页每分钟节流）。
- **ID 与安全**：`id` = `SHA-256("h5box share id\n" + secret)` 前 160 位 base32（32 字符）；发给中继的是 `HMAC-SHA-256(secret, relayHost)`，一中继冒领不了另一中继 URL；页面只接受自己分享的端口（不可信中继触不到别的端口）；**只做子域名模式**（路径模式会让所有分享同源、互读 cookie/注册覆盖 SW）。
- **部署陷阱**：
  - 须用**专用域名**（勿用主站子域），公开部署须把中继域名提交 **Public Suffix List** 私有段（否则一分享可设父域 cookie 污染其他分享且绕过 SameSite）。前端里的中继令牌同样等于公开。
  - **TLS**：直出 TLS 时 ALPN 必须**仅协商 `http/1.1`**（HTTP/2 连接合并会把多个子域名混进一条连接，破坏按连接路由）；放代理后须走 TCP 转发（HAProxy `mode tcp` / nginx `stream`）或关闭上游 keep-alive 与响应缓冲。代理后调高 `--max-per-client` / `--max-pending-per-client`。
- **默认上限与限制**：页面 WS 256（每地址 16）、每 WS 8 分享、访客连接 512（每分享 64）、未路由待决连接 128（每地址 32，独立于访客额度防打满后挡住控制连接）、空闲 10 min、单消息 32 KiB + 5 B、每页面 `MAX_BACKLOG = 512 KiB` 反压（中继最坏内存 ~300 MiB）。限制：页面须常开、仅 HTTP/1.1、box 看到的访客地址恒为 `10.0.2.2`（无 `X-Forwarded-For`）。

## 隔离的源

WebAssembly 程序只能调内核导入，但 **JS 可执行文件**（默认关）和 **Portal 页面**在 box 所在源上跑 JS，能碰同源存储与网络（页面模式下非 DIP 浏览器中 Portal 甚至能操纵嵌入页 DOM）。`boot({ frame })` 把 box 移入专用源的隐藏 iframe。

**威胁模型**：不可信＝box 内一切（Wasm/JS 程序、文件、Portal 页面）；可信＝嵌入页、h5box 脚本、托管 frame 源的服务器；不保护＝box 内部数据（程序为 root）、同源同分区的多个 box 之间。

```
 嵌入页面（app.example）                 frame（sandbox.example，隐藏的 iframe）
┌─────────────────────┐   内核端口    ┌──────────────────────────────────────────┐
│ H5Box API（不变）    │◄────────────►│ 内核 Worker（blob:）── 进程 Worker ×N（blob:）│
│ box.share → 中继     │   控制端口    │ frame.js：启动内核、加 CSP、注册并回答 SW    │
│ 卷存储（如 IndexedDB）│◄────────────►│ Portal SW · Cache（镜像）· OPFS           │
└─────────────────────┘              └──────────────────────────────────────────┘
```

- **端口边界**：内核端口直通内核 Worker（frame 主线程不在数据通路上）；frame 自己对内核的端口受 `FRAME_CALLS`（`kernel/frame-gate.ts`）约束，越权 `EACCES`。`box.share`（含中继令牌）与卷存放处留在嵌入页，不进 frame。嵌入页不信任 frame 发来的任何数据（Portal URL 自行拼接）。
- **网络策略（`framePolicy`，`src/frame/protocol.ts`）**：启动 Worker 前插入 `<meta http-equiv="Content-Security-Policy">`：
  `default-src 'self'; img-src 'self' data:; script-src 'self' blob: 'unsafe-eval' 'wasm-unsafe-eval'; worker-src blob: <portal.sw.js>; connect-src 'self' <wisp/connect/fetchSources>; object-src 'none'; base-uri 'none'; form-action 'self'`。
  所有 Worker 均从 `blob:` 启动以继承策略（URL Worker 会逃逸，故 `worker-src` 不含 `'self'`、`cacheWorkerScript: false` 在 frame 中无效）；`network.wisp` 自动加入 `connect-src`（路径以 `/` 结尾按前缀匹配，**策略文本含网关 URL 与令牌、盒内程序可见**）；`frame.connect` 路径以 `/` 结尾放行前缀否则仅单个资源，**注意 CSP 中 `ws:` 源同时匹配同主机的 `wss:`/`http:`/`https:`**；镜像需放 frame 同源或列进 `connect` 并开 CORS（预检 `Range`/`If-None-Match`，暴露 `Content-Range`）；**Portal 页面不受此策略约束**（Firefox/WebKit 无 DIP 时甚至能操纵 frame 页借其网络与 SW，见 [desktop.md](desktop.md#安全)“网页窗口”下的“安全”）。
- **隔离头、iframe 属性与能力**：

| 隔离路径 | 嵌入页面 | `frame.html` | 浏览器 |
| --- | --- | --- | --- |
| frame 自己隔离 | 不要求 | `Document-Isolation-Policy: isolate-and-require-corp` | Chromium 137+（Firefox/Safari 不支持） |
| 嵌入页面隔离 | `COOP: same-origin` + `COEP: require-corp` | `COEP: require-corp` + `CORP: cross-origin`，iframe 委派 `cross-origin-isolated` | 所有浏览器 |

  - `frame.html` 须**同时发 COEP 与 DIP**（只发 DIP 时，已开 COEP 的嵌入页会拒载；DIP 与 COEP 对应：`isolate-and-require-corp` 对 `require-corp`、`isolate-and-credentialless` 对 `credentialless`），建议加响应头 `Content-Security-Policy: frame-ancestors <嵌入源>`（**仅 HTTP 头有效，`<meta>` 不支持**）；`COOP` 对 iframe 无效；嵌入页的 `Permissions-Policy` 禁 `cross-origin-isolated` 只挡第二条路（委派），不挡第一条路（DIP）。
  - iframe 默认属性：`allow="cross-origin-isolated"` 与 `sandbox="allow-scripts allow-same-origin allow-downloads allow-forms"`（放行下载意味着盒内页面无需用户手势即可触发下载，11-27 定的取舍；表单受 frame 页自身 `form-action 'self'` 约束）。
  - `FrameOptions.allow` 按需开放能力（非法名 `EINVAL`）：`'pointer-lock'`（进 `sandbox` 的 `allow-pointer-lock`）、`'fullscreen'`、`'screen-wake-lock'`、`'autoplay'`、`'clipboard-write'`、`'serial'`（均进 `allow`）。
  - `frame.parent` 须已在文档中（否则 `EINVAL`）；**启动后摘出或移动节点会重载 iframe 并立刻杀死 box**，插回不可恢复。
  - `box.persistStorage()` 在存储所在文档调 `navigator.storage.persist()`（frame 模式由 frame 调，不设超时因 Firefox 弹确认；嵌入页上的卷存储须嵌入方另调）。
- **frame 没了**（`watchFrame`，`src/api/frame.ts`）：每秒看一眼——摘出文档或收到再次 hello 当即判定；否则向控制端口（frame 主线程）和内核端口（Worker 消息处理直接回，不排调用队列）独立发 `ping`，任一回即活（防无 DIP 浏览器中预览页死循环占住主线程误杀）。仅在曾收到过 `pong` 后启用沉默判定（兼容旧 `frame.js`），须**同时满足 ≥ 3 眼未回且 ≥ 10 s（单调钟）**（前台 10–11 s，后台每分钟节流 3–4 min，休眠醒来不误杀）。判定后关闭 box，进行中与后续调用均以同一 `EIO` 拒绝并通知一次 `onFailure`。
- **没有共享内存时**（`src/api/isolation.ts`）与**回退**：三项全查——`crossOriginIsolated`（Chromium 非隔离页也能建共享 Wasm 内存，靠此项拦）、`SharedArrayBuffer`、共享 `WebAssembly.Memory`。`boot()` 错误码：`EOPNOTSUPP`（无共享内存，页内 ~0.3 ms / frame ~20 ms，只下 `frame.html`+`frame.js`）、`EACCES`（嵌入页强制 CSP 拦下，≤ 10 ms）、`ETIMEDOUT`（`load` 后 5 s 或无 `load` 20 s——Firefox/WebKit 策略拦载不触发 `load`）。`boot({ fallback: 'lite' })` 遇 `EOPNOTSUPP` 回退到按需加载的精简 box（[lite.md](lite.md)）。
- **部署与分区**：`dist/` 放独立可注册域名（勿用主站子域，防写主站 cookie 与 SameSite 同站请求）；frame 同源脚本与镜像不需 CORP，但 `portal.sw.js` 不在源根目录时服务器**须发 `Service-Worker-Allowed: /`**（使 SW 作用域覆盖 `/__portal__/…`）。连网关的是 frame 内核，故网关 `--origin` 填 **frame 源**；连中继的是嵌入页，故中继 `--origin` 填**嵌入页源**。浏览器按顶层站点给跨站 iframe 存储/SW 分区：不同嵌入方自动隔离；同嵌入方下多个 box 共用同源分区，互不信任时须各给子域名 `<id>.sandbox.example` 并进 PSL。Portal URL 因分区**不能在新标签页直接打开**（对外分享用 `box.share`）。
- **代价**（Chromium 153，`55-frame.mjs`）：启动多 20–30 ms（镜像缓存时 40–63 → 61–87 ms，冷启动约 200 ms）；带 DIP / 站点隔离进独立进程后，跨进程 MessagePort 调用与回显中位数约 0.11–0.16 ms（同进程 0.05 ms）。
- **启动时读、同源 JS 写得到的东西**（JS 可执行文件、Portal 页面、非 frame 时的嵌入页脚本可写本源存储）：

| 东西 | 启动时怎么读 | 被改之后 | 现状 |
| --- | --- | --- | --- |
| 镜像头和索引 | 未给摘要：每次 `no-cache` 问服务器（HTTP 缓存 304），Cache `head?` 仅记旧 id；给了摘要：查 Cache `pinned/<摘要>` 并验 SHA-256，命中免请求 | 未给摘要：多删/多读块；给了摘要：篡改/截断缓存头 | **已堵**（JS 写不进 HTTP 缓存；给摘要时验不过即丢弃重取） |
| 镜像缓存块（`/.h5box-image/<id>/<块>`） | 按需读块 | 篡改程序字节 | v3 按索引 SHA-256 校验，不符丢弃重取；v1/v2 仅 CRC-32 |
| 本源上的快照（OPFS/IDB，`boot({ snapshot })`） | 按 slice 读 | 同上 | 给 `snapshotSha256` **已堵**（层索引同时钉住下层摘要） |
| Portal SW 注册（含 `?csp=`） | 浏览器按注册分发并加头 | 注销（DoS）或重注册去 `?csp=` | `worker-src 'none'`/`blob:` 拦重注册（放行时 `warn`）；注销堵不上 |
| Portal SW 客户端表（`h5box-portal-clients`） | SW 重启读回 | 导偏已打开文档的子资源 | 堵不上；仅影响当前随机 clientId 文档，不进新 box |
| h5box 脚本与 SW 脚本本身 | HTTP 缓存 / 浏览器私有存 | — | JS 写不到（部署核 `pack:dist` `SHA256SUMS`，`h5box.js` 可加 SRI） |
| 挂进的 OPFS / 本地目录 / 卷存放处 | 挂载时读 | 读到被改文件 | 属嵌入方数据而非启动代码，同源 JS 可写（卷摘要防损坏不防篡改） |
| AArch64 翻译缓存（IDB `h5box-arm64-cache-v1`，仅显式 `arm64.cache`） | 首次装载该 AArch64 映像时读 | 注入伪造翻译 Wasm（仍在 Wasm 沙箱内，打破 `rootfsSha256` 跨会话完整性） | 默认关闭；仅 CRC-32 防损坏不防篡改，依赖 `rootfsSha256` 抗同源 JS 时勿开（[arm64-jit.md](arm64-jit.md#缓存落盘)） |

  - **摘要存放**：绝不能存在 box 所在源上（同源 JS 可连镜像一起换）；frame 模式放嵌入方，非 frame 写进代码或服务端下发。`pack:dist` `SHA256SUMS` 护代码（`new Worker` 无 SRI），镜像摘要护缓存数据，缺一不可。删缓存、注销 SW、耗尽配额等 DoS 堵不上。
- **不用 frame 的边界**：JS 可执行文件拥有嵌入页同源权限（存储、cookie、直连网络），切勿在非 frame 下对不可信代码开 `jsExecutables`；Portal 页面在 Chromium 下带 DIP 隔离，但在 Firefox/WebKit 中仍与嵌入页同源可操纵 DOM。

## 信号送达不做系统调用的线程

`tools/prepare-wasm.mjs` 在 Asyncify 之后将每个有回跳的循环 `(loop $L body)` 改写为：

```wat
(loop $outer
  (block $done (result T)
    (block $poll
      (br $done (loop $L
        (br_if $poll (i32.atomic.load8_u (global.get $signal_word)))
        body)))
    (call $signal_poll)
    (br $outer)))
```

- **设计理由**：`call $signal_poll` **必须放在内层循环之外**——循环体内哪怕有从不执行的调用也会破坏 V8 寄存器分配（写成循环头 `if (word) call` 时 BusyBox `sha256sum`/`gzip` 慢 13–18%，小解释器循环慢 25–45%）。`i32.atomic.load8_u` 无需对齐检查且阻止引擎外提。
- **信号字与运行时**（`src/kernel/sigpoll.ts`、`src/runtime/process.ts`）：内核在 mmap 区为每进程映射信号字页（每线程 4 B 槽，页满再扩），反映“本线程有未阻塞待处理信号或进程已停止”；`fork` 复制后内核重写子进程信号字；实例启动或 Asyncify 倒带期间遇非零先清零放行，下一导入返回再 `deliverSignals()` 恢复。幂等预处理；Binaryen 不认的指令（如 `try_table`）须 `--no-signal-poll`。
- **代价与延迟**（Node 22 / Chromium 4 核 7 轮中位数，噪声 ±5%）：典型墙钟 **0–5%**（BusyBox `sha256sum` +2.9%/+4.8%、`gzip` +3.5%/+3.7%、`git gc` −0.1%），最坏为解释器分派循环（Lua `fib(32)` Node +10.5%、Chromium −0.9%）；代码体积约 24 B/循环，第三方大程序 +1.8–4.1%，自带小程序 +15–22%。送达延迟中位数 0.15–0.7 ms（几乎全在两次跨 Worker 往返），最大 3–9 ms。
- **限制**：无循环长代码段与单条大 `memory.copy`/`memory.fill` 需执行完；程序自行 `munmap`/`MAP_FIXED` 覆盖信号字页后内核仍会写该偏移。

## 进程之间：传递描述符、命名信号量、共享映射

各进程独享线性内存，**进程之间不共享任何内存**，跨进程原语统一放内核：

- **传递描述符与凭据**（`SCM_RIGHTS`/`SCM_CREDENTIALS`，`src/kernel/net/scm.ts`）：`cmsghdr` 按 x86-64 的 8 字节对齐（`patches/wali-musl-cmsg-align.patch` 修 musl 原 4 字节对齐）；限 UNIX 域、每条 ≤ 253 个 fd、非 root 在途 ≤ `RLIMIT_NOFILE`（`ETOOMANYREFS`）；流套接字在带描述符数据末尾截断读取；`collect()` 仿 Linux `unix_gc` 回收仅互引的在途套接字环。
- **命名信号量**（`src/kernel/sys/psem.ts`，kcall 181–183）：`patches/wali-musl-process-shared.patch` 保留 `/dev/shm/sem.*` 文件管理权限与命名，将进程共享 `sem_t` 的 `wait`/`post`/`getvalue` 转调 `wali.SYS_h5box_sem_*`，内核按 `(inode, offset)` 维护计数与等待队列（支持 `EINTR`/`SA_RESTART`）。
- **做不到的明确失败 & `MAP_SHARED` 约束**（`src/kernel/mm.ts`）：`sem_init(pshared=1)`、`shm_open` → `ENOSYS`；`PTHREAD_PROCESS_SHARED` → `ENOTSUP`；`shmat` → `EOPNOTSUPP`。`MAP_SHARED` 是进程私有副本，可写文件映射在 `msync`/`munmap`/退出时只写回变动的字节。两活进程对同一文件共享映射且至少一方可写时，后者 `mmap` 得 **`ENODEV`**（防 SQLite WAL `-shm` 静默丢事务；只读对只读放行；`/dev/shm` 豁免给命名信号量；`fork` 继承的无法拒绝；继承的匿名共享映射会各自静默分化，如 `multiprocessing.Barrier` 会超时）。盒内三个 SQLite 共用无共享内存 VFS（`tools/toolchain/sqlite-noshm.c`）。
- **文件锁**（`src/kernel/fs/locks.ts`）：fcntl 记录锁、OFD 锁与 `flock` 对齐 Linux（含 `EDEADLK`、关闭放锁、OFD 与经典锁互不相认）；Node 原生库 SQLite 按线程记账，Node/Python/`sqlite3` 可并发读写同一库（[node-sqlite.md](node-sqlite.md)）。
- **与 Linux 对齐的套接字规则**：`SO_LINGER=0` 关时发 RST（Wisp 只能正常关）；`SO_REUSEADDR`/`SO_REUSEPORT`；TCP 对端正常关闭后首次写成功、后续 `EPIPE`（UNIX 域立即 `EPIPE`）；通配监听（`0.0.0.0`/`::`）连接两端报实连地址（Portal 进来的连 `10.0.2.15`）；端口表按地址族与 `IPV6_V6ONLY` 隔离；`IPPROTO_ICMP` 报 `EPROTONOSUPPORT`。

## WebCodecs 设备

`/dev/webcodecs` 让盒内程序（首用户 FFmpeg）调用浏览器原生编解码器。

- **为什么放内核 Worker**：进程 Worker 跑同步 Wasm 不转事件循环，无法承载异步 WebCodecs；内核 Worker 事件循环常转且持有各进程线性内存，帧数据不经 1 MiB 通道，直接传线性内存地址/行距由内核校验后以内存视图交给宿主，**每方向仅一次拷贝**。
- **异步写入与内存回收陷阱**：`VideoFrame.copyTo` 为 Promise，复制在途期间内核调用 `task.proc.mm?.hold()`（引用计数 `Mm.holds`，`retireMemory` 查 `!mm.held`），防止进程中途退出或被杀时内存回池给下一进程仍被在途复制写脏。
- **放弃 V4L2 mem2mem 的理由**：FFmpeg `v4l2_*.c` 需 21 种 ioctl + mmap 额外拷贝且无音频，状态机与 WebCodecs 语义错配，翻译层比设备本身大得多。
- **协议与上限**：配置用文本键值对（扩展不破 ABI）；队列上限 8 进 / 8 出（无 `dequeue` 事件时 2 ms 轮询）；每 box 至多 32 会话；`boot({ webcodecs: false })` 关，Node 宿主无此设备。
- **各浏览器能力**（DedicatedWorker `isConfigSupported`，Playwright 1.63 Linux 无 GPU + Chrome 157；真 GPU/Safari/移动未测）：

| 编解码器 | Chromium 153 / Chrome 157 | Firefox 155 | WebKit 26.6（Linux） |
| --- | --- | --- | --- |
| H.264 / HEVC | H.264 编解（偶数尺寸，不编 4K）；HEVC 无 | H.264 编解（编 4K）；HEVC 无 | H.264 编解（解 FFmpeg 流错）；HEVC 报支持未测 |
| VP8 / VP9 | 均编解（VP9 含 10-bit） | 均编解（VP9 含 10-bit） | VP8 编解；VP9 画面错、无 10-bit |
| AV1 | 编解（10-bit 只解） | 编解（含 10-bit） | 解对；**编码 ~12 帧崩页面** |
| 音频（AAC/Opus/MP3/FLAC/Vorbis） | Opus 编解，其余仅解 | Opus/Vorbis 编解，其余仅解 | AAC/Opus 编解；MP3/FLAC 解报错，Vorbis 卡死 |
| `quantizer` 码率模式 | VP9、AV1 | 全部 | 抛 TypeError |

- **非直观浏览器坑**：
  - WebKit：`AudioData` 拒收 SAB（走私有副本）且 `copyTo` 原格式不转换直接崩页面（须平面↔交错互转再重排）；Opus 编码器错报包时长 4096 样本（实为 960，需按 TOC 字节算）且丢弃末尾不足一帧的样本；VP8/VP9 编码器均不听码率（要求 4 Mb/s 实出 0.69 Mb/s / 74 kb/s）；VP8 解码器对假关键帧既不报错也不出帧；解 B 帧 H.264 时间戳重复。
  - Firefox：Linux 解码一律输出 `BGRX` 且转不回 YUV；编码器内部攒 25–40 帧而 `encodeQueueSize` 为 0；拒奇数 I420（需给大偶数 `coded` 尺寸 + 原始可见区域）；Vorbis 解码器开头吐 0 帧 `AudioData`（须丢弃不算输出）。
  - Firefox/WebKit：`VideoFrame` `layout` 读非紧凑平面错位（启动探测，不紧凑先拷紧）。
  - Chromium：后台页长时间不用会回收硬件编解码器报 `QuotaExceededError`（设备报 `EIO`，需 `WC_IOC_RESET`/重配恢复）；AV1 解码器直到 flush 才出首帧；无 GPU 时 H.264 编码器本身即 OpenH264。
- **吞吐、画质与内核延迟**（`72-webcodecs.mjs`，工作站 5 核，两轮范围，经设备 / Worker 直接；realtime 档；WebKit 测 VP8）：720p 编 146–149 / 173（Cr VP9）、71–72 / 66–67（FF VP9）、194 / 224（WK VP8）fps；720p 解 532–568 / 502–563、202–237 / 236–243、766 / 585 fps；1080p 编 62–75、31–33、92 fps，解 248–267、95–112、257 fps；与直接用无系统性损失。720p 30 帧往返 PSNR：Chromium VP9 47 / H.264 48 / AV1 48 / VP8 42 dB，Firefox VP9/AV1/H.264 41 / VP8 32 dB（BGRX 反算），WebKit VP8 36 / H.264 45 dB。Chrome 157 H.264 经设备：720p 编 191 / 解 1144 fps、1080p 编 107 / 解 735 fps（47 dB）。1080p 单帧拷贝开销：本机 Chromium 建帧中位 0.60 ms（最长 3.7 ms）、`copyTo` 中位 0.42 ms（最长 2.8 ms）（探针单测建帧 Chrome 0.14 / Firefox 0.69 / WebKit 0.10 ms，`copyTo` 0.06–0.07 ms）；1080p60 约占内核线程 3% CPU（并发进程 `getppid` p99 由 <16 µs 升至 <32–128 µs），若成瓶颈可挪至辅助 Worker。

## FFmpeg

FFmpeg 9.0.2（`ffmpeg` 与 `ffprobe` 合一，默认 LGPL，GPL 另带 x264/x265；构建见 [toolchain.md](toolchain.md)）。

- **体积与编译特性**：默认预处理版 26.9 MB（gzip 9.2 MB；仅留常用格式可裁至 ~13.7 MB）；SIMD128 多 2.6 MB，单线程 OpenH264 +21%、MPEG-4 +30%、VP9 实时 +20%、AAC +15%，H.264 解码无变化；不 fork（libvpx `setjmp` 改 Wasm 异常），仅加循环头信号检查（噪声内，^C 1 s 内正常写完 MP4 moov）。每线程栈 1 MiB，默认上限 2 GiB（`FFMPEG_MAX_MEMORY`）；`-threads 0` 取 `navigator.hardwareConcurrency`。
- **内存与验证**：内核已修 V8 增长竞态（缺口 13）并在 WebKit 首线程预留 256 MiB（缺口 2），程序不再在启动时预增长（720p 4 线程 VP9 解码 ~64 MiB［Firefox 因容器报宿主机核数达 102 MiB］、编码 ~184 MiB，4K 8 线程 VP9 ~624 MiB；1080p 去掉预增长后未重测）。无样本 FATE **2844/2844 全过**；`libdav1d` 6 个 fate-suite AV1 样本逐帧 md5 与原生一致。
- **软件速度**（`tests/e2e/ffmpeg-bench.mjs`，工作站 9 核忙机，3 次中位数秒；1080p 6 s / 4K 2 s / 音频 60 s）：

| 命令 | 原生 | 原生无 asm | Node 宿主 | Chromium | Firefox |
| --- | --: | --: | --: | --: | --: |
| H.264 1080p 解码（1 / 8 线程） | 0.98 / 0.26 | 1.72 / 0.44 | 2.64 / 1.23 | 2.12 / 0.67 | 2.54 / 0.87 |
| 1080p → OpenH264（1 / 8 线程） | 1.13 / 1.15 | 1.90 / 1.95 | 3.07 / 3.20 | 2.83 / 2.86 | 3.21 / 3.30 |
| 1080p → VP9 720p 实时（1 / 8 线程） | 1.24 / 0.77 | 3.91 / 1.74 | 4.46 / 2.61 | 4.44 / 1.94 | 5.58 / 2.40 |
| 1080p → MPEG-4（1 / 8 线程） | 0.97 / 0.51 | 1.93 / 0.80 | 2.38 / 1.80 | 2.47 / 1.34 | 2.46 / 1.58 |
| 4K → VP9 1080p（1 / 8 线程） | 1.58 / 0.72 | 3.72 / 1.72 | 4.45 / 2.89 | 4.86 / 2.16 | 5.85 / 2.87 |
| 60 s 音频 → AAC、MP3、Opus（1 线程） | 0.58、0.37、0.34 | 0.62、0.39、0.44 | 1.20、0.91、0.83 | 1.00、0.66、0.66 | 1.55、1.15、1.16 |

  单线程约慢带汇编原生 1.7–4.5×（大头在无汇编，对无 asm 原生视频仅 1.1–1.7×、音频 1.5–3.0×；OpenH264 该命令不按 `-threads` 分线程）。缺口 2 提速后，WebKit 与同轮 Chromium 在工作站 3 核对照（秒，3 次中位数）：

| 命令 | WebKit | Chromium |
| --- | --: | --: |
| H.264 1080p 解码（1 / 3 线程） | 1.82 / 1.63 | 1.67 / 0.88 |
| 1080p → OpenH264（1 / 3 线程） | 3.91 / 3.98 | 2.12 / 2.10 |
| 1080p → VP9 720p 实时（1 / 3 线程） | 14.1 / 20.2 | 3.93 / 3.21 |
| 1080p → MPEG-4（1 / 3 线程） | 3.80 / 3.88 | 2.01 / 1.91 |
| 4K → VP9 1080p（1 / 3 线程） | 9.54 / 14.1 | 3.58 / 2.64 |
| 60 s 音频 → AAC、MP3、Opus（1 线程） | 1.10、0.68、0.63 | 0.74、0.48、0.52 |

  WebKit 单线程解码已与 Chromium 相当（1.82 vs 1.67 s），编码慢 1.8–3.6×（VP9 最多），多线程不见好、VP9 反而更慢。

### 浏览器的编解码器（`*_webcodecs`）

`ffmpeg-webcodecs.patch` 增加按名选用的 `*_webcodecs`（不作默认、不参与探测），无设备回 `ENODEV`、浏览器不支持回 `EOPNOTSUPP` 供命令 `||` 退回软件，30 s 无进展超时中止。

- **非直观适配与坑**：
  - **B 帧与 extradata**：Firefox H.264 编码器出 B 帧而 WebCodecs 不给 dts，需缓存前 8 包由输入顺序反推 dts；需全局头（MP4/MKV、Opus）时初始化先编 1 帧黑画面或 20 ms 静音取 description 再 `WC_IOC_RESET`。
  - **色彩空间**：Chromium 编码器在输入色域不符时会转换样本（标 BT.709 时 PSNR 50+ → 22 dB），故默认向浏览器报 BT.601 原样编码（`-browser_color 1` 关闭）；Firefox 对未写颜色元数据的 VP9/H.264 及 720p AV1 转 `bgr0` 颜色错（~26 dB），需软件解或用 `vp9_metadata`/`h264_metadata` 写入色域（53 dB）；**试过把容器 `colorSpace` 传给解码配置，但 Firefox 转 RGB 不理它（已放弃）**。
  - **音频**：Chromium 丢弃/归零负时间戳、WebKit 标错负时间戳，故音频时间戳入浏览器加 `2³² µs`、出减回；WebKit Opus 编码器错报 4096 样本（改按包 TOC 字节算）且丢尾帧；Opus `pre-skip` 传 0 防 Chromium 与 FFmpeg 双重跳过；`AV_PKT_DATA_SKIP_SAMPLES` 按时间戳对齐输出，且在有未认领尾补齐时先向 FFmpeg 预取下一包判 EOS（防 Vorbis 提前交尾帧多出 832 样本）；解码报错后丢弃该流后续包防死循环。
  - **限核容器陷阱**：Firefox/WebKit 的 `hardwareConcurrency` 在限核 cgroup 中报宿主机核数（3 核报 24 / 8），libvpx VP8 编码自旋等邻行导致线程过多慢 10×（Firefox 69 s → 给 `-threads 3` 6.3 s），限核环境须显式 `-threads`。
- **实测**（`73-ffmpeg-webcodecs.mjs`，工作站 3 核，720p 30 fps 2 s `-b:v 4M -g 30`）：Chromium VP8 编 761 ms（libvpx 5902 ms，约 **8×**）、VP9 701 ms（18782 ms，约 **27×**）、AV1 659 ms（无软件编码器）、H.264 542 ms（无 GPU 时其本身即 OpenH264，与软件 538 ms 持平），解码仅快 1.1–1.8×；Firefox `vp8_webcodecs`（13.98 s）慢于 3 线程软件 libvpx（6.3 s）、`h264_webcodecs`（1.14 s）慢于软件 OpenH264（0.80 s）、`av1_webcodecs` 每关键帧后多出一个关键帧；WebKit `vp8_webcodecs` 亦不听码率（0.69 Mb/s，速度不可比），且勿用 `av1_webcodecs`（崩页面）与 `vp9_webcodecs`（不听码率 74 kb/s 且解码错 9.7 dB）。

## 浏览器差异

**测试范围**：Playwright Linux 构建（Chromium / Firefox / WebKit，无头）。**未测**：真实 macOS/iOS Safari 与移动端（WebKitGTK/WPE 的运行循环、内存预留与线程层不同于真 Safari，下文“WebKit”仅指此构建）。最新回归支持矩阵见 [status.md](status.md)“回归与各浏览器”与 [testing.md](testing.md)；`tests/e2e/browser-quirks.mjs` 收录脱离 h5box 的最小复现，浏览器升级后可一键复检。

**跨浏览器参考数字**（工作站单次量级参考，其余为复用前参考数据；进程启动为 Worker 复用后，内核基准为缺口 2 修复后）：

| 项 | Chromium | Firefox | WebKit |
| --- | --- | --- | --- |
| 启动（已缓存）：页面 / frame | 49 / 56 ms | 56 / 65 ms | 43 / 68 ms |
| 单次调用（`box.exists`）：页面 / frame | 0.09 / 0.07 ms | 0.08 / 0.34 ms | 0.06 / 0.54 ms |
| 终端输出 `seq 1 50000`：页面 / frame | 0.36 / 0.32 s | 0.55 / 2.3 s | 0.41 / 0.42 s |
| `/opt/tests/bench`（缺口 2 修复后）：系统调用 / tmpfs | 1.1–1.2 µs / 702–722 MiB/s | 1.5–1.8 µs / 1275–1417 MiB/s | 1.6–1.7 µs / 1404–1611 MiB/s |
| 进程启动（`procstart-bench.mjs`，复用后）：`/bin/true` ×50 / `git status` ×30 | 见 [process-start.md](process-start.md) | 67.5 / 273.8 ms | 54.6 / 196.6 ms |
| `dlopen` SQLite（1.1 MB；Node V8 懒编仅 1.6–3 ms）/ 同步编 16 MB 模块 / 函数表增至 `2^20` 格 | 17–23 / 22–72 / 45–52 ms | 22.7 / 38 / 4.4 ms | 17–19 / 22–34 / 117–153 ms |
| Vite（React）dev 就绪 / Fast Refresh / build | 1.5 s / 53 ms / 5.3 s | 2.8 s / 74 ms / 11.1 s | 2.9 s / 96 ms / 8.8 s |

**为兼容做的处理**（独立复现多在 `tests/e2e/browser-quirks.mjs`）：

| 浏览器 / 引擎差异 | 涉及 | 当前处理 |
| --- | --- | --- |
| `Atomics.waitAsync` 带超时须等他事转事件循环才结束，且等待建立期丢唤醒 | WebKit | 一律走 `shared/wait-async.ts`：独立探测 Worker 启动后 2 s 内连过三次 1 ms 等待（各 ≤ 25 ms，启动宽限 10 s，失败隔 2/10/30 s 重探）才信任原生；否则走 `blob:` 辅助 Worker 跑 `Atomics.wait`。**探测不可简化**：不可在调用线程内测（忙事件循环曾误判 WebKit 为可信）；不可只测一次或不限时（页面首个 box 中 WebKit 单次等待曾 40–50 ms 结束致复发缺口 2）；且 FF/WK 起 Worker 经页面主线程、忙时耗时 3–5 s，故 2 s 从启动后算并留 10 s 宽限（防复发缺口 11）。**叫醒辅助 Worker 必须先改字值再 `notify`**（只 `notify` 会漏） |
| 仅由自身 `onmessage` 引用的 Worker 即使堵在 `Atomics.wait` 里也会被回收 | Firefox | 辅助 Worker 等待期间保留在 `busy` Set 中，收完消息再移出（缺口 11） |
| 高负载下频繁起停进程或直接关内核 Worker 致内容进程崩溃 | Firefox | 进程退出 100 ms 后才 `terminate` Worker（`TERMINATE_DELAY_MS`）；`shutdown()` 先关进程再等 300 ms 关内核 Worker（`SHUTDOWN_GRACE_MS`）（缺口 9） |
| 唤醒等门铃的内核需 25–40 µs，远大于单次调用 1–2 µs | 三家（FF/WK 尤甚） | 浏览器内核做完事空转 0.5 ms（`Platform.idleSpinMs`），每 0.1 ms 让出宏任务 |
| 单页共享 Wasm 内存按 `maximum` 计总额度 | WebKit | 分配被拒时 `maximum` 逐次减半重试（≥ 64 MiB 及初始大小）（缺口 3） |
| `timeOrigin + now()` 与 `Date.now()` 差 ~1 ms；跨 Worker 差 5–20 µs | 三家 | 统一用 `hostNow()` + 门铃页 `BoxRealtime`（下限 + 偏移）+ 单线程单调至少 +1 ns（缺口 10/14/17） |
| `performance.timeOrigin` 每读现算，负载下抢占致回退高达 40 ms | WebKit | `hostNow()` 每 100 ms 读两次 origin 取小值（缺口 16） |
| 宿主墙钟被拨后新起 Worker 的 `timeOrigin` 永久快/慢一次拨动之和 | Chromium | 每映像比对 `wallAhead()`，差 >50 ms 问 `K.host_time`，差 >100 ms 校准 `hostSkew`（缺口 19） |
| 他线程共享内存增长懒通知，原子 RMW 越界陷入；新线程实例可见旧大小 | V8（Cr/Node） | 增长后 `growthSeen` 等他线程进内核（≤ 100 ms / 无检查 1 ms）；新线程实例化后 `memory.grow(0)`；每次至少长 1/8（缺口 13） |
| 仅剩 reader 或已转交 SW 的 `ReadableStream` 外壳会被 GC 回收 | WebKit/Chromium | `FinalizationRegistry` 改登记底层 source（`portal/client.ts`） |
| 取消 SW 流式响应体控制台报 unexpected error；CSP 拒 WS 抛不同异常；Worker CSP 违规不触发事件 | FF / WK | 平台行为：e2e 按浏览器放行或改查服务端日志 |
| 新 SW（`skipWaiting`）在旧 SW 有在途请求时挂到下次导航，该异步导航永不结束；FF/WK 接手瞬间在途请求转源服务器 | Chromium / FF, WK | 正在服务的 SW 直接加 `waiting` 的策略；`enablePortals()` 先静等 3 s 再询 |
| 第三方 frame 的 SW 读 `new Blob([…]).stream()` 报 `NotFoundError` | WebKit | 整份正文直接放单块 `ReadableStream`，不经 Blob |
| `<foreignObject>` SVG 经 `blob:` 污染画布；视口外 iframe 仅给 0–1 rAF | Cr, WK / 三家 | 截图只用 `data:` SVG；端口模式 iframe 放视口内 `opacity: 0` |
| 不支持 `Document-Isolation-Policy` | Firefox / WebKit | 嵌入页须开 COOP+COEP，否则 `boot({ frame })` 立即 `EOPNOTSUPP` |
| 非隔离页也能建共享 `WebAssembly.Memory` | Chromium | `api/isolation.ts` 同时校验 `crossOriginIsolated` |
| 导航 `clientId` 不可靠、`pagehide` 后退 `replaceState` 失效、内存缓存跨 Portal 复用子资源与 Worker 脚本、同脚本并发多 Worker 仅首个过 SW | 三家 / WebKit | 文档自补前缀 + `beforeunload` 恢复 + 子资源 `no-store` + `Worker` URL 加前缀（缺口 7） |
| 非 V8 栈格式、JSC 无 sourceURL 且尾调用消除、Worker `importScripts`/`createObjectURL` 走主线程往返 | Firefox / WebKit | `src/nodejs/stack.ts` 仅对程序加载的公共内置模块走 `blob:` URL 并编译期破尾调用 |
| 限核容器 `hardwareConcurrency` 报宿主机核数（FF 24 / WK 8） | Firefox / WebKit | 自旋多线程程序（如 libvpx VP8）需手动指定 `-threads` |
| `VideoFrame` `layout` 错位、`AudioData` 拒 SAB 且原格式 `copyTo` 崩、BGRX 解码、AV1 崩/VP9 错 | FF / WK | 见 [WebCodecs 设备](#webcodecs-设备) |
| OPFS 禁移删已开文件、Chromium 无目录 `move()`、WebKit `move(name)` 缺目录参数报 TypeError 且移到已开文件上会静默替换、WebKit/Firefox 文件 `move()` 可盖掉目录、禁 `\`、Firefox `truncate()` 超配额抛 `NS_ERROR_FILE_NO_DEVICE_SPACE`、Chromium 临时配额异常 | 三家 | 驱动统一用 `move(目录, 名字)` 且内核绝不往非空目标直接 `move()`；停放 + `.h5box-trash` + 核对写入字节 + 两套异常名均映射 `ENOSPC`/`EBUSY` |
| `FileSystemWritableFileStream.write(view)` 忽略视图偏移写整底层缓冲 | WebKit | 非整缓冲视图先经 `shared/dir-access.ts` `wholeView()` 复制 |
| `crypto.subtle.digest`、`TextDecoder.decode` 拒收 SAB 视图 | 三家 / Chromium | 计算摘要与 UTF-8 解码前先复制到普通 `ArrayBuffer`（`sha256.ts`、`codec.ts`） |
| 默认 headless shell 不做站点隔离：跨站 frame 与嵌入页同进程（带 DIP 才分进程），完整 Chromium 本来分进程 | Playwright Chromium | 影响跨进程 MessagePort 数字（0.05 vs 0.11–0.16 ms）与死循环实验，验证站点隔离与死循环须用完整 Chromium（`CHANNEL=chromium`） |
| Playwright 驱动缺陷：≥1.65 OOPIF 崩溃误触发主 `Page crashed`；WK 临时上下文重载丢 Cache 且 `page.route` 拦不到 SW 页；FF 跨源隔离下跨源 iframe 导航失联（官方 Firefox 155/160 正常）/ SW iframe 报 about:blank | Playwright | 产品不改；测试分别走主页面独立 CDP 会话、持久上下文 + 自起静态服、跳过 Playwright 进 iframe |

**已知缺口**（编号稳定，供其他文档与代码引用；已修的仅留根因与残余约束）：

1. **WebKit：npm HTTPS 失败（已修）**——JSC 无 `sourceURL` 且尾调用消除 `https.request` 帧，致 `agent-base` 认不出协议；`stack.ts` 对公共内置模块走 `blob:` URL 并破尾调用解决。
2. **WebKit：系统调用慢（已修）与多线程内存增长卡死/崩溃（未完全解决）**——慢由 `waitAsync` 误判引起，修判据加 `idleSpinMs` 后 `git status` ×30 由 9–12 s 降至 0.3–0.4 s。**仍存**：(a) 8 个 fast-memory 槽满时 `new WebAssembly.Memory` 触发同步整堆 GC，标记线程等停在 `Atomics.wait`（不放堆访问权）的进程线程，形成死锁；(b) 内核 `tryGrow` 并发更新实例表时撞上正在建/拆的实例致 SIGSEGV/SIGABRT。**当前缓解**：仅 WebKit 在非 WASI 进程起首线程时预留 256 MiB（`Platform.threadReserveBytes`，`Mm.reserve()` 不计入 `writtenRanges()`，退出时若 `written ≤ 64 MiB` 回**常规池**而非大内存槽；`allocMemory` 对导入 `__wasm_thread_spawn` 的映像按 `fit: 'large'` 优先挑大内存，`fork` 只拷 `Mm.liveRanges`）。超出 256 MiB 的增长及增长撞上 Worker 回收仍会触发。**已证伪/撤回方向（勿重踩）**：(1) 专用 Worker 新建共享内存曾合入（`25445a5`）又撤回（`54cd2f1`），因 WebKit 仅内核堆自己 GC 能放掉内核放下的内存，撤掉同步回收后地址空间反复见底、Portal 大下载 14/30 败（`DataCloneError`、`SharedBuffer::tryCreateArrayBuffer`）；(2) `exec` 时即预留会令多进程 `fork` 复制暴涨（Node 478 次 fork 中 269 次大内存复制约 40 s、WebKit `curl/git` 从 11.5 s 涨至 19–34 s），`workerReuse: { shareHeld: false }` 在 WebKit 下会耗尽页面内存（仅留作诊断开关）；(3) 关内核自旋、辅助 Worker 只收一次缓冲、池内存静置 20–200 ms 再复用、线程实例化期间禁增长、线程退出留到进程结束再 `terminate`（以及等待时每 50 ms 分配小 ArrayBuffer 推 GC 仍 1/3 卡死，不再复用多线程内存仍 4/4 卡死）均无效。
3. **WebKit：单页共享 Wasm 内存按 `maximum` 计总额度（未根治）**——约 32–60 GiB 虚拟地址上限（4 GiB ×15、2 GiB 默认 ×23、1 GiB ×38、256 MiB ×130、64 MiB ×~500；对比 Chromium 124、Firefox ~1000），内存池与复用 Worker 堆拖住的旧内存均占额度。缓解：分配拒时逐次减半 `maximum`。残余：空闲 box 不互让；Node 原生库（2 GiB）长单页跑易 OOM；额度见底时连累普通 `ArrayBuffer`/`DecompressionStream` 报 `DataCloneError` 或 `Out of memory`（镜像解压 OOM 目前报 `EIO`）。
4. **Firefox：frame 模式 IPC 较慢**——跨进程 MessagePort ~0.26 ms（Chromium 0.11 ms），`seq 1 50000` 4.2 s（页内 1.4 s）。
5. **WebKit：Node 用户代码栈帧无文件名**——JSC 从字符串编的代码位置为 `<anonymous>`、尾调用照常消除，影响未捕获错误源码行、`depd`/`callsites`/sourcemaps、`new Function` 相对 `import()` 及额外 DEP0169 警告；不用 `blob:` URL 是因 Worker `importScripts` 走主线程往返。
6. **Firefox/WebKit：Wisp 下行无反压**——缺 `WebSocketStream`，慢读者暂存无上限。
7. **WebKit：同脚本同时起多 Worker 仅首个过 SW**——并发启动同 URL Worker 池时后续请求直达宿主服务器，未修（改 URL 会破坏 `location` 与模块身份）。
8. **WebKit WebCodecs 故障与 Firefox BGRX**——见 [WebCodecs 设备](#webcodecs-设备)（WebKit AV1 编码崩页、VP9/H.264 画面错、音频多故障；Firefox 解码仅 BGRX）。
9. **Firefox：高负载下内容进程偶发崩溃（已缓解，根因未查清）**——宿主日志恒为 `DOM Worker segfault at 8`（`libxul.so`）。延迟 100 ms 终结进程 Worker + 300 ms 有序关停后，3 核对照由 10/30 降至 0/30，但满载并行回归偶仍出现（见 [testing.md](testing.md)）。**已证伪尝试与复现边界**：保留被结束 Worker 引用 30 s（6/16 崩）、临死线程先空转 50 ms（6/12 崩）均无效；仅延迟 100 ms `terminate` 虽消掉连续 400 进程崩（0/46），仍留关 box 崩（3/46），须叠加 300 ms 有序关停；照内核节奏在页面级连续起止约 9.64 万次 Worker 均未复现，未能构造独立最小复现。
10. **`clock_settime` 后进程读到早于刚设时间（已修）**——门铃页 `BoxRealtime` 原子存偏移与下限；残余：跨 Worker 仍有 5–20 µs 精度差，Node `Date.now()` 不随 `clock_settime` 走。
11. **Firefox `waitAsync` 误判与辅助 Worker 被杀卡死（已修）**——探测超时改自 Worker 启动起算并重试，辅助 Worker 等期间留在 `busy` Set 防回收。
12. **WebKit：OPFS 1000 MB 配额与句柄容量计费**——每新文件起步约 1 MiB 且随增长翻倍（100 个 100 B 文件占 100 MiB），同会话删不退还，超限一次配额降至 5 MiB；`git`/`node_modules` 极易耗尽。
13. **V8：多线程增长共享内存后他线程原子操作越界（已修）**——内核增长后靠信号字 `growthSeen` 等他线程进内核（≤ 100 ms，无检查二进制 1 ms），新线程实例化即 `memory.grow(0)`，每次至少长 1/8。代价：起线程恰遇增长时等新 Worker 启动（如 Python `http.server` 首请求 80–90 ms 对 17–19 ms）。
14. **连续 `clock_gettime` 读数重复（已修）**——浏览器粗粒度 `performance.now()` 曾致 musl `res_mkquery` 发出同 ID 查询使 `nslookup` 丢包；现按线程按时钟至少 +1 ns（`shared/clock.ts`，WASI 同用）；残余：跨线程/进程及 `gettimeofday` 仍可相同。
15. **WebKit：`44-fetch-net` 偶发 300 s 超时（未定位）**——疑与缺口 20 有关，未证实。
16. **WebKit：宿主时钟负载下回退（已修）且随墙钟跳动（仍在）**——每 100 ms 读两次 `timeOrigin` 取小消除回退；但 WebKit `timeOrigin` 仍随宿主墙钟跳动，宿主对时时盒内 `CLOCK_MONOTONIC` 亦跟着跳。
17. **盒内墙钟不跟宿主墙钟（已修）**——内核读钟与 `acct.ts` 滴答至多每秒比对一次 `Date.now()`，偏离 > 100 ms 即同步设 `BoxRealtime`（`CLOCK_MONOTONIC` 与时限不变）。
18. **Chromium：frame 卷提交时渲染进程被 Mojo 终止（绕法已上，未证实根治）**——`Bad blob references in BlobRegistry::Register` 疑因跨进程切片 IndexedDB 异步登记的 Blob。绕法：`shared/handoff.ts` 由交出页统一重包 `new Blob([b])`/`new File(...)`（~0.11–0.14 ms，零拷贝）再传内核。未证实：原复现率极低（1/49），且若检查改为在嵌入页失败则风险转移至嵌入页。
19. **Chromium：宿主墙钟拨动后新起进程 Worker 时钟快出拨动之和（已修）**——Worker `timeOrigin` 锁死启动时墙钟，曾致新进程 `date` 错位、`TFD_TIMER_ABSTIME` 晚到 2–5 s。现每映像比对 `wallAhead()`，差 >50 ms 经 `K.host_time` 校准、>100 ms 移 `hostSkew`（JS 可执行文件每次启动校准；100 ms 内不移，Node 原生库 `CLOCK_MONOTONIC` 仍相对 Worker 启动）。
20. **WebKit：内核停死在 `new WebAssembly.Memory({ shared: true })`（未修）**——开 Worker 复用且先杀一批再并发起大量进程时触发（最小复现 46/162、`99-display-shell-tasks` 10/15；关复用 0/55 但起进程慢 2.6–4.4×），与缺口 3 额度独立，疑卡在同步整堆 GC，未得最小纯 JS 复现（详述见 [testing.md](testing.md#当前未解决的已知偶发与失败) WebKit 一节）。

## Node.js（原型）

实验性运行时（代码与模块树见 `src/nodejs/AGENTS.md`）。

### 设计

- **分层与选型理由**：用户的 JS 直接跑在浏览器引擎上（与原生同速），内置模块直接用未改动的 Node v26.13.1 `lib/`，本仓库只实现 `internalBinding()` 落到内核调用。**不选 Deno 兼容层**（需先模拟 Deno 运行时与 ops，且不能直跑 Node 测试）；**不选 QuickJS 编 Wasm**（解释执行 CPU 慢一个量级，且跑不进依赖 V8 的 Node `lib/`）；**不选 unenv**（`fs`/`net`/`child_process` 多为空桩）。
- **JavaScript 可执行文件与安全边界**：首行 `//h5box:jsexe <CHANNEL_PROTOCOL>`（现为 2，`src/shared/jsexe.ts`；别的版本：没开 `jsExecutables` 报 `EACCES`，开了报 `ENOEXEC` 并记内核日志，`mkrootfs` 拒绝打包）的函数体 + `//h5box:data` 数据段（`tools/nodejs/build.mjs` 从构建机 Node 读系统常量，**故要求构建机为 Linux**；Node 内置模块按需切片编译；12 个启动用不到的绑定模块列入 `LAZY_MODULES` 按需编译；擦 TypeScript 类型的 `amaro` 3.7 MB 拆为独立 `/usr/lib/h5box/node-amaro.js`，不跑 `.ts` 不下载）。无线性内存、`fork` 报 `ENOSYS`，新增非 Linux kcall `spawn`(230)、`wait_events`(231)、`thread_create`(240)、`thread_kill`(241)。`host.ts` 删光非 ECMAScript 全局（含 `WorkerGlobalScope.prototype` 上的 `self`/`location`/`importScripts`，以免 `wasi-worker` 写只读 `self` 抛错；保留 `EventTarget.prototype` 因宿主 `MessagePort` 继承它）**只为兼容、不是安全边界**：JS 可执行文件默认禁跑（`EACCES`），须显式 `jsExecutables: true`，不可信代码必须配 `boot({ frame })`。
- **事件循环**（`src/nodejs/loop.ts`）：libuv 阶段顺序；空闲时必须用 `ScriptContext.waitAsync` 等 `wait_events`（用 `Atomics.wait` 会冻死 `WebAssembly.compile` 等宿主异步回调），新任务或同步调用置 `CH_CANCEL` 并敲门铃打断。JS 无法同步排空微任务，因此每阶段间让出一次宏任务，**同刻到期定时器之间也靠私有哨兵退出 `processTimers` 让出宏任务**（约 5 µs/个；1 万个同刻 `setTimeout(0)` Chromium 10.9 → 61.0 ms、Node 宿主 26.0 → 69.7 ms；**只在异步 id 栈为空时抛哨兵**，回调内 `MakeCallback` / `process._tickCallback()` 不抛否则连调用者一并退掉；`setImmediate` 不能同法让出，因 `lib/` 的 `processImmediate` 靠局部变量 `prevImmediate` 推进、中途退出会丢进度，故批内仍推迟到阶段末）。异步 `fs.read` 读管道/套接字/终端先在循环等可读再读（防 esbuild-wasm 服务模式死锁）；worker 线程收不到 `SIGCHLD`，有子进程时每轮最多等 20 ms 轮询 `wait4(WNOHANG)`。
- **HTTP/1（`llhttp`）**（`src/nodejs/bindings/http_parser.ts`）：复用 undici 内嵌 `llhttp` Wasm 构建，缺 chunk 扩展回调与 `kLenientHeaderValueRelaxed`（对应 `http` 道剩余 2 条 C 侧失败）。
- **启动与代码缓存**：每进程/线程起一个完整运行时 Worker（~60 ms，分解见 [process-start.md](process-start.md)“盒里 Node.js 的新线程与新进程”）。浏览器用 `Function`（Chromium 不给 Worker 缓存代码）；Node 宿主用 `vm.Script` 配合共享 SAB 里的 V8 代码缓存（SHA-1 键、≤ 16 MiB，仅开 `jsExecutables` 时启用）。Node 宿主每 Worker 默认 2048 MiB 堆上限（`memoryLimitMb`，下限 16 MiB，超限等价 `SIGKILL` 137）；**浏览器无每 Worker 内存上限**，OOM 通常导致整个标签页/frame 崩溃（调研过跨源隔离下的 `performance.measureUserAgentSpecificMemory()`，因其异步且需等到下次 GC 才出结果，挡不住单次大分配吃垮标签页而放弃）。
- **ES 模块、`vm` 与异步上下文**：`module_wrap` 用 acorn 将 ESM 改写为生成器函数以支持活绑定、循环依赖与 TDZ；CJS 导出名用正则近似；**所有动态 `import()`（含 `new Function`）一律改写为 `__h5box_import`**，否则会跌入宿主加载器（Node 宿主下会直接拿到宿主 `fs`）。`vm` 新上下文用带语言内置回退的全局代理加 `with` 近似，做不成真独立 realm（Worker 内既无 iframe 也无已发布的 ShadowRealm）。`AsyncLocalStorage` 跨 `await` 靠编译期改写与包装 `then`（[node-async-context.md](node-async-context.md)）。
- **worker_threads 与消息**：每 Worker 是盒内线程（约 11 MiB 堆，远重于原生线程）。`MessageChannel` 双路径：每方向可增长 SAB 环（16 KiB–4 MiB）+ 4 MiB 溢出区（V8 序列化第 15 版），使堵在 `Atomics.wait` 的线程可用 `receiveMessageOnPort` 同步取件；带 SAB/MessagePort/Wasm 模块或超大的走宿主 MessagePort（需收件方回事件循环才到，按序号合并）；两端口同线程直投。支持 `SHARE_ENV`（`shared-env.ts` seqlock 双缓冲 SAB）、跨线程转移 TCP/`FileHandle`（两阶段提交 + `FdLedger` 防泄漏）及克隆 `KeyObject`/`CryptoKey`/`X509Certificate`。内核 `relay` 对发完即退的线程照常转交；新线程忽略起动前到达的广播。

### TLS、HTTPS 与 crypto

- **选型**：Mbed TLS 4.1.1（377 KiB，Apache-2.0，同步 PSA API，避开多 MB 的 OpenSSL）+ `@noble/hashes` / `@noble/curves`（补 Mbed TLS 缺的 Ed25519/X25519/哈希/KDF），每种原语仅一处；JS 只管 PEM/DER/JWK/X.509 格式与 OpenSSL 风格错误码；`AES-KW`、TurboSHAKE/KangarooTwelve、`JSStream`（按需加载）均已支持；异步 RSA 生成在安全上下文下可走宿主 WebCrypto（[compat/node-misc.md](compat/node-misc.md)）。
- **非直观坑与约束**：
  - TLS 1.3 握手后 `NewSessionTicket` 在 Mbed TLS 中分两步消费（首调 `WANT_READ`、次调 `RECEIVED_NEW_SESSION_TICKET` 无数据），内存缓冲模式须在 `nt_conn_read`/`write` 遇进展即循环重试，否则卡死。
  - 会话复用采用自有信封（`h5s1`：带对端证书链与校验结果，与 OpenSSL ASN.1 不互通）；票据年龄取进程单调钟，**跨进程复用 TLS 1.3 会话可能退回完整握手**。
  - 共用盒内 `/etc/ssl/certs/ca-certificates.crt`（加 `NODE_EXTRA_CA_CERTS`），不另带 200 KiB 副本，确保与 curl/git/Python 信任一致。
- **数字**（Node 宿主同进程，20 次中位数）：TLS 1.3 完整/复用握手 15.0 / 10.7 ms（原生 2.7 / 1.6 ms），TLS 1.2 17.9 / 3.0 ms（原生 1.8 / 1.0 ms）；64 MiB 大块 41–47 MB/s（优先 ChaCha20-Poly1305，单线程 Mbed TLS ChaCha20-Poly1305 130–200 MB/s、AES-GCM 52–62 MB/s［**须开 GCM 大表**，不开跌至 33–43 MB/s、TLS 从 41–47 MB/s 跌至 14 MB/s］；原生 AES-NI 474–551 MB/s）。

### 原生库、Brotli 与 Zstandard

- **单库约束**：Mbed TLS 4.1.1、Brotli 1.2.1、zstd 1.5.7、nghttp2 1.71.0、SQLite 3.54.1（[node-sqlite.md](node-sqlite.md)）编为**唯一模块** `node-native.wasmlib`（不用 `.wasm` 扩展名防测试与 `mkrootfs` 误装进 `/usr/bin`；base64 嵌于 `node.jsexe` 数据段，首用同步实例化 ~15 ms，本地实现 WALI 垫片不进内核），每进程只占 1 块 Wasm 内存以省 Chromium 120 块额度（缺库时退化报 `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`）。
- **压缩细节与数字**：Brotli 编码器整次 write 只拷一次（切片会让大输入膨胀 ~15%），静态字典惰性初始化（~3 ms）；zstd 单线程编译（压缩 `-Os` + `ZSTD_NO_INLINE` 仅 115 KB 对 `-O2` 353 KB，速度无差），接受 `nbWorkers` 参数。Node 宿主 16 MiB 速度：Brotli 解压 155–230 MB/s（原生 480–640）、zstd 解压 350–360 / 压缩(L3) 560–620 MB/s（原生 ~950 / ~3200）。

### HTTP/2（node:http2）

- **选型**：将 nghttp2 编进原生库（+104 KB Wasm / +43 KB gzip）而非纯 TS 重写（需 3000+ 行且难对齐状态机与错误码）。`Http2Scope` 在原生 immediate（早于 JS immediate）刷写；所有 `h2cb_*` 回调捕获异常防穿透 Wasm 栈；DATA 读给视图、发用 `NO_COPY` 直读队列。
- **限制**：Portal 仅讲明文 HTTP/1.1，预览打不开 h2c/TLS 服务。
- **数字**（`node-http2-bench.mjs`，盒内 UNIX 套接字，2 核，200 小 GET 均时 / 32 MiB 吞吐）：Chromium HTTP/1.1 0.39 ms / 140 MB/s、h2c 0.33 ms / 137 MB/s、TLS h2 0.32 ms / 63 MB/s；Firefox h2c 81 MB/s（对 HTTP/1.1 152 MB/s）；WebKit h2c 75 MB/s（对 152 MB/s）——后两者因每 16 KiB 帧进出 JS 回调加拷共享内存而掉半。

### WASI 与 napi-rs 的 Wasm 绑定

`src/nodejs/bindings/wasi.ts` 共用 `src/shared/wasi.ts` 46 个函数（分工见 [wasi.md](wasi.md)），每实例独立描述符表与 uvwasi 沙箱路径检查；与 uvwasi 有意差异：`poll_oneoff` 任一就绪即返且普通文件立即可用，`sock_*` 可用于进程自有套接字。每个 Wasm 线程是一个完整 Node 运行时 Worker（一个 Vite 进程约占 2–3 块 Wasm 内存）。

- **Vite 与 Host 头**：Portal 转发固定 `Host: localhost:<端口>`（Vite 默认放行），但中继分享原样透传公网 `Host` 会被 Vite 403 拒掉（中继不改写 `Host`，否则需在字节流上解析改写 HTTP 且破坏服务器生成的绝对 URL；`box.share()` 也不自动设变量，因分享时服务已起且库不该替单一开发服务器做主），需项目配 `server.allowedHosts` 或在进程启动前设 `__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS`（演示页带 `?relay=` 时自动设好）。**测试盲点**：本机中继用 `*.localhost` 恰好被 Vite 放行，测 403 须用非 `localhost` 域名。

### 原生依赖的替身

`src/nodejs/standins.cjs`（由 `mkrootfs` 装到 `/usr/lib/h5box/`，不入运行时包）以三张表拦截无 `linux-wasm32` 构建的包，首次触发时用盒内 npm 装同版本 Wasm/JS 替代品进 `~/.cache/h5box/standins`（项目文件不动），完整包清单与 `process.dlopen`（emnapi）见 [node-addons.md](node-addons.md)，`better-sqlite3` 见 [node-sqlite.md](node-sqlite.md)：

- **`PACKAGES`**（`/usr/lib/node/<名>`）：Node 全局目录，**不可放 `/node_modules`**（npm 会把 `/` 误当项目根）。ESM 找不到裸说明符时有意回落到 `$PREFIX/lib/node`（项目同名包仍优先），使 `import.meta.resolve`（TypeScript 7）生效。
- **`FILES`**：CJS 加载器（`modules.ts`）支持 `explain`（如 `node-gyp`）、`instead`（如 `sass-embedded` → `sass`）、抛错换导出（如 Rollup 4、SWC、Yarn PnP 下 lightningcss）与 `wrap`（`better-sqlite3`）；ESM 加载器（`esm.ts`）支持 `esm` 钩子（如 pnpm 12 → `@pnpm/wasm`）。**`lightningcss` 离线陷阱**：其加载器会吞掉 `require()` 异常改报缺 `.node` 文件，故替身离线失败也必须加载成功、等到实际调用函数时才抛真实原因。
- **`EXECUTABLES`**（`/usr/lib/h5box/standins.json`）：由 Node 运行时 `bootstrap.ts` 注入环境变量（如 `ESBUILD_BINARY_PATH`，进程自带值优先）。放在运行时层而非 `/etc/profile` 或 `box.env`，以覆盖 `box.run`/`sh -c`/`env -i`/显式环境/worker 线程，且不污染非 Node 进程。**`esbuild-wasm` 坑**：其 `bin/esbuild` 重写 fd 1/2 的 `fs.writeSync` 到 `process.stdout`/`stderr`，若重定向流在此之后才创建会无限递归，替身须提前触发两流创建。
- **TypeScript 7**：替身默认走 TypeScript 6.0；官方实验性 `wasip1` 构建 `@typescript/typescript-wasip1-wasm`（`tsc.wasm` 53.6 MB，gzip 13.4 MB）可跑但 Node 宿主慢 1.31–1.74×、多占 368–752 MiB 且缺 `--watch`（[go-wasm.md](go-wasm.md)），暂不换；TS 6 替身不支持 7.1 新增选项。

### 与 V8 相容的调用栈

Node `lib/` 与 `agent-base`/`depd` 等包依赖 V8 栈格式与 `Error.prepareStackTrace`/`captureStackTrace`。三引擎差异（Playwright 1.63 实测）：

| 特性 | V8 | SpiderMonkey | JavaScriptCore |
| --- | --- | --- | --- |
| `err.stack` | V8 格式，`prepareStackTrace` 生效 | `fn@file:line:col`，无头，原型 getter | 同左，实例自有属性 |
| 字符串编译代码 | 认 `//# sourceURL` | 认 `//# sourceURL` | 无文件名（仅 `importScripts(blob:)` 有） |
| 严格模式尾调用 | 不消除 | 不消除 | **消除**（`https.request` 帧消失） |

- **做法**（`src/nodejs/stack.ts`）：启动探测为 V8 时零开销跳过；非 V8 解析引擎栈文本构造 CallSite 并接入 Node 回调（JSC 包装 9 个错误构造器并在未捕获路径/`util.inspect` 补换引擎自抛错误）。JSC 额外两步：(1) 仅对**引导后程序加载的公共内置模块**经 `blob:` URL + `importScripts` 加载（不给所有用户模块用 URL，因为 WebKit Worker `importScripts` 须走主线程往返，~1.2 ms/模块，全用时 `npm -v` 从 ~210 ms 涨到 ~330 ms）；(2) 构建期用 acorn 定位 44 个公共模块 419 处尾调用（表 ~4 KB），JSC 编译前包 `try{…}finally{}` 破除尾调用。**被否的三种替代方案**：给导出函数加 `displayName`（尾调用消除仍令帧消失且污染 `lib/` 对象属性）、全引擎去尾调用（无端改伤 V8 代码）、包装导出函数自记入口（改变函数身份且合成帧插不进正确栈位）。**运行时自用退路**：JSC 下 `napi-rs` 包压制 `node:wasi` 实验警告改看正在加载的最内层 CJS 模块（`Module._cache` 中最后一个 `!loaded` 项，`bootstrap.ts`）。
- **JSC 残余局限**：用户代码帧为 `<anonymous>`（缺未捕获源码行、sourcemaps、`callsites` 文件名、相对 `import()` 引用者，且依赖内触发多余 DEP0169 警告）；程序自接引擎错误直读 `e.stack` 仍为 JSC 格式；`captureStackTrace` 按函数名匹配。

### 兼容现状、数字与已知限制

- **Node v26.13.1 自带测试通过率**（按道详表与剩余失败归类见各兼容道文档）：fs 道 `.js` 96% / `.mjs` 99.0%（原 94%，misc 道合入后 `102/1/2`，[compat/node-fs.md](compat/node-fs.md)、[compat/node-misc.md](compat/node-misc.md)）、proc 道 90.2%（`cluster` 100%、`child-process` 98.3%，[compat/node-proc.md](compat/node-proc.md)）、net 道 94.4%（`dgram`/`dns` 100%、`net` 98.1%、`http` 97.6%、`http2` 96.5%、`tls` 81.6%，[compat/node-net.md](compat/node-net.md)）、data 道 84.9%（`.js`：`stream` 96.5%、`zlib` 86.5%、`webcrypto` 85.9%、`crypto` 61.7%，[compat/node-data.md](compat/node-data.md)）、misc 道具名 7 领域复测 74.6%（`events`/`wasi` 100%、`timers` 94.9%、`module` 91.2%，[compat/node-misc.md](compat/node-misc.md)）。npm/pnpm/Yarn 与前端工程实测见 [compat/npm-pm.md](compat/npm-pm.md)、[compat/npm-web.md](compat/npm-web.md)、[compat/npm-tools.md](compat/npm-tools.md)。
- **关键数字**：`node -e 0` 首次 ~164 ms、热中位数 Chromium 72 ms / Node 宿主 76 ms（早先 4 MB 字符串字面量未拆数据段前约 92 / 116 ms）；CPU 密集约原生 0.98–1.17×；worker 线程 `online` Chromium 67 ms、经 `parentPort` 往返 282 µs、同步 `receiveMessageOnPort` 128 µs、空闲堆 11.2–11.8 MiB；Vite 8 模板 dev 就绪 Chromium 1.4–1.6 s（`npm run dev` 2.4 s）、HMR 50–110 ms、build 2.0–2.2 s（原生 0.49 s，Node 宿主 dev 进程多占 ~300 MiB RSS 对原生 140 MiB）。
- **未解决限制**：
  - 引擎层面：无同步微任务排空；`vm` 非真 realm（无 `vm.SourceTextModule`）；仅 Node `lib/` 追踪 promise 状态，用户自建 promise 在 `util.inspect` 一律显示 `<pending>`；另因全局 `Proxy` 包装，新建 `Proxy` 实例慢约 10×（[compat/node-misc.md](compat/node-misc.md)）；`AsyncLocalStorage` 不改写间接 `eval` 与 `AsyncFunction` 构造器；`async_hooks` 不报原生句柄（`HTTP2PING` 等）；无 V8 堆快照/profiler/`--expose-gc`；浏览器无每 Worker 堆上限。
  - C 侧与功能：crypto 缺经典 DH、DSA、Ed448/X448、KMAC、Argon2、PQC、AES-OCB、PKCS#12（`pfx`）、素数；TLS 缺 1.0/1.1（Mbed TLS 4 移除）、`exportKeyingMaterial`、keylog、OCSP、PSK、重协商；无 `node --inspect` CDP 协议端点（调试靠浏览器 DevTools 与 `--inspect-brk`，见 [node-addons.md](node-addons.md)）；无文件线程池导致同进程同步 `open(FIFO)` 阻塞；机器码 `.node` 不能加载。
