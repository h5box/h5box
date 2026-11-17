# 现状与路线图

## 现在能做什么

| 能力 | 状态 |
| --- | --- |
| 进程：`fork`、`execve`、`wait4`、进程组/会话、`#!` 脚本 | ✅ |
| 线程：`pthread` 所需的线程创建 + futex | ✅ |
| 信号：handler、屏蔽字、默认动作、`EINTR`/`SA_RESTART`、`SIGCHLD`、`SIGPIPE`、定时器；计算中的线程也能收到 | ✅ |
| `setjmp`/`longjmp`（包括跨 `fork`） | ✅ |
| 文件系统：内存 FS、`/dev`、`/proc`、软/硬链接、权限、挂载点、`mmap` | ✅ |
| 终端：行规程（规范/原始模式、回显、`^C` `^Z` `^D`）、作业控制、窗口大小 | ✅ |
| 网络：box 内的 TCP / UNIX 套接字、`poll`/`select`，经 UNIX 套接字传描述符与凭据（`SCM_RIGHTS`） | ✅ |
| 出站网络：TCP 连接和域名解析，浏览器里经自托管的 Wisp 网关，Node 下可直连；可配上游解析器取 MX、TXT 等记录 | ✅（只有 TCP） |
| Portal：把 box 里监听的端口暴露成页面可访问的 URL（可放进 iframe），支持流式响应、SSE 和 WebSocket；预览 iframe 里 history 模式的前端路由（React Router、Vue Router）不用配 `base` | ✅（同源；`frame` 模式下在专用源上） |
| 公网 Portal：`box.share` 显式分享一个端口，经自托管的中继得到公网地址（每个分享一个独立子域名） | ✅（要自己部署中继） |
| 隔离的源：`boot({ frame })` 把 box 放进专用源上的 iframe，box 里的 JavaScript 和 Portal 页面够不着嵌入页面，出网由 CSP 限定 | ✅ |
| 持久化：默认 `/root`、`/home`，也可整盘；只保存与镜像的差异，删除和改名同样保留（IndexedDB） | ✅ |
| 外部存储：`box.mount` 把页面选中的本地文件（只读）、浏览器的 OPFS 目录、Node 下的宿主目录挂进 box，内容就地读写、不进内存，几 GiB 的文件可用；`box.getFile` 把结果当 `File` 取回，不读内容 | ✅（三种浏览器验证到 5 GiB；WebKit 的 OPFS 配额约 1 GB） |
| JS API：`boot` / `run` / 终端 / 文件 / `fetch` / `onPortal` | ✅ |
| 事件：`epoll`（水平与边沿触发）、`eventfd`、`timerfd` | ✅ |
| 伪终端（`/dev/ptmx`、`/dev/pts`）、`inotify` | ✅ |
| `sendfile`、`copy_file_range`、`signalfd`、UNIX 数据报套接字、System V 消息队列与信号量、POSIX 命名信号量 | ✅ |
| 系统管理：1 号进程、内核日志、挂载表与 `mount`/`umount`、`statfs`、主机名、盒内时钟、调度参数 | ✅ |
| 根文件系统镜像：单文件、按块压缩、按需下载、本地缓存 | ✅ |
| Python：CPython 3.14，带 ssl、sqlite3、pip | ✅ |
| Node.js：npm、https、`fetch`、`worker_threads`、`node:wasi` 可用；Vite 8 和 create-vite 的 React、Vue、Svelte 模板能开发、热更新、构建；默认关闭，因为它不在 WebAssembly 沙箱内（见[已知限制](#性能与已知限制)） | 🧪 实验性 |
| 媒体编解码：设备 `/dev/webcodecs` 让 box 里的程序用浏览器原生的编解码器（WebCodecs：H.264、VP8、VP9、AV1、Opus 等），帧数据在进程内存与浏览器之间只拷一次 | ✅（Chromium、Firefox；WebKit 的 VP9、AV1 有浏览器自己的毛病） |
| FFmpeg 9.0（`ffmpeg`、`ffprobe`）：软件编解码与常见的容器、滤镜；编码有 H.264（OpenH264）、VP8/VP9、Opus、MP3、Vorbis、AAC、WebP 等，解码另有 AV1（dav1d）；多线程、SIMD；另有用浏览器编解码器的 `*_webcodecs`（H.264、HEVC、VP8、VP9、AV1、AAC、Opus 的编码与解码，MP3、FLAC、Vorbis 的解码），按名字选，浏览器没有时打开就失败、命令可以退回软件；默认版 LGPL，构建开关可编带 x264、x265 的 GPL 版 | ✅（三种浏览器；软件编解码单线程约是原生的 1/2 到 1/4.5；720p 的 VP8、VP9 编码用浏览器的编码器在 Chromium 里比软件快约 8 倍和 27 倍，H.264 与 OpenH264 相当，AV1 只有浏览器的编码器；从挂载的 2 GiB 文件转码、结果写进 OPFS 时浏览器多占的内存不随文件变大） |
| 浏览器：Chromium、Firefox 全部测试通过；WebKit（Playwright 的 Linux 构建）除多线程 git 与多个 box 并存的一组不稳外全部通过；真正的 Safari 和移动端没测 | ✅ / 部分 |

已在 Chromium 中实际跑通的真实程序：**Lua 5.4、SQLite 3.45、Vim**（来自 WALI 项目的预编译二进制，未做任何修改），以及本仓库自带的 shell 和 30 多个核心工具。

用本仓库的工具链（`tools/toolchain`，LLVM 23 + wali-musl）从源码编译的 **BusyBox 1.36.1**（350 个 applet）已跑通，集成测试里有 172 项命令检查和 6 项终端交互：交互式 ash（行编辑、历史、补全、作业控制）、管道与脚本、`tar`、`awk`、`sed`、`find`、`vi`、`wget`、`httpd`、`df`、`pstree`、`dmesg`、`logger` 配合 `syslogd`、`mount`、`ipcs`、`chrt`、`top`，以及在伪终端上运行的 `script`。

**bash 5.3** 已跑通：脚本特性（数组与关联数组、`[[ ]]`、进程替换、trap、`set -euo pipefail`、extglob、coproc）和终端上的 readline 编辑、历史搜索、补全、作业控制。

**curl 8.23**（Mbed TLS 4.1、nghttp2 1.71，带 Mozilla 的 CA 证书包）已跑通：GET/POST、重定向、上传下载、HTTPS 证书校验（错的 CA 或主机名会被拒绝）、HTTP/2（HTTPS 上默认协商，`--http1.1` 退回；明文用 `--http2-prior-knowledge` 或 `--http2` 升级；一条连接上并发多个请求）。git 加上了 HTTP 传输，`http://` 和 `https://` 上的 `clone`、`fetch`、`pull`、`push` 可用，服务器支持时走 HTTP/2（`http.version=HTTP/1.1` 退回）。没有 HTTP/3（要 QUIC，用的 TLS 库没有它要的接口）。

同一套工具链编译的 **git 2.56.1** 也已跑通，本地操作全部可用：提交、分支、三种合并、`rebase`、`stash`、`blame`、从路径和 `file://` 克隆、本地仓库之间的 `fetch`/`pull`/`push`、`gc`。它需要 BusyBox 作 `/bin/sh`（自带的简易 shell 不展开 `"$@"`），以及 `/usr/libexec/git-core` 下三个指向 git 的链接。不含 ssh 传输，也没有依赖 Perl、Python、Tcl 的命令。在 Chromium 里对一个 1000 个文件的仓库：`add` 约 0.3–0.7 秒，一次 `commit` 约 0.15–0.2 秒，`status` 约 0.1 秒，`gc` 约 1 秒。

**HTTP/2（node:http2）**：客户端与服务器、核心 API 与兼容 API、明文（h2c）与 TLS（ALPN 选 `h2`）都可用，底下是编进原生库的 nghttp2；`fetch` 对同时支持两种协议的服务器走 HTTP/2，`@grpc/grpc-js` 在 box 里当客户端、当服务器都能跑。Node 自己的 http2 测试通过 92%。每请求的耗时与 HTTP/1.1 相当；Firefox、WebKit 里明文 HTTP/2 的大响应吞吐约是 HTTP/1.1 的一半。

**出站 UDP**：box 里的程序能向 box 之外收发 UDP 数据报，不改代码——BusyBox 的 `nslookup 名字 服务器`、`ntpd -q`，Python 的 `socket.SOCK_DGRAM`，Node 的 `dgram`。Node 宿主下经直连后端；浏览器里经网关，网关默认不转发 UDP，`--allow-udp 53,123` 按目的端口放行，每条连接每个方向限每秒 50 个数据报、32 KiB。错误照 Linux 对 ICMP 的规矩在已连接的套接字上报，被网关拒绝的目的地之后当场 `EPERM`。一次往返约 0.5–1.2 毫秒（三种浏览器，经本机网关）。

**出站网络**接通后，box 里的 curl 和 git 能访问 box 之外的服务器：同一组 HTTP/HTTPS 用例（证书校验、16 MiB 上传下载、git 的智能协议与哑协议、`push`）分别经直连后端和 Wisp 网关跑通，Node 和 Chromium 里都有。对真实互联网手工试过两次（不在自动测试里）。一次经开发容器的 HTTPS 代理（TLS 由代理重签）：box 里的 git 从 GitHub 克隆了本仓库，curl 取回了 example.com 的页面，pip 从 PyPI 安装了 requests 及其依赖。一次在没有 TLS 拦截的机器上经 Wisp 网关：curl（mbedTLS 加镜像自带的 Mozilla 根证书）校验通过了 example.com、PyPI、npm 和 GitHub 的证书链，git 经 https 克隆了一个公开仓库，Python 的 ssl（OpenSSL）校验通过并用 pip 装了包。BusyBox 的 `wget` 也经 https 取回了 example.com、GitHub 和 PyPI 的内容（它自带的 TLS 不校验证书）。同一台机器上 box 里的 node：`https.get` 和 `fetch` 校验通过并取回了 example.com、npm registry、PyPI、GitHub、Google、Cloudflare、nodejs.org、Wikipedia 的页面（其中三个是 Brotli 压缩的），badssl.com 的错主机名、过期、自签、不可信根四种证书都被拒绝；`npm install express`（65 个包）约 4 秒，`npx cowsay` 能下载并运行。这些检查后来写成了脚本（`tests/e2e/demo-smoke.mjs`）：无头 Chromium 打开跑着的演示页，普通模式和 `frame` 模式各一遍，经网关对真实站点跑 curl、wget、node（`https.get`、`fetch`、过期证书被拒）、`npm install express`（约 5 秒）、`npx`、Python 的 https、`pip install`、`git clone`，并确认 box 里的 Express 服务器出现在页面的 Portal 预览里；两种模式都通过。之后脚本又加上对真实 registry 的前端工程：create-vite 的七个模板各自创建、安装、构建，其中三个再跑开发服务器（预览里显示、热更新、停止后 Portal 消失）和 `npm run preview`，另有 ESLint、svelte-check 和 vitest 的三种环境；共 72 项，全部通过。

**Python 3.14**（CPython 3.14.10，OpenSSL 3.5、SQLite、pip）已跑通：标准库、`subprocess`、线程、`multiprocessing`（`Pool`、`Queue`、锁）、`asyncio`、套接字与 HTTPS、`pip install` 纯 Python 包、终端上的交互式 REPL（含 `^C` 打断死循环）。88 个扩展模块全部静态编入；没有 `ctypes`、`curses`、`readline`、`bz2`/`lzma`、tkinter。速度是原生 CPython 的 1/2 到 1/4。在 Chromium 里第一次启动约 0.7–1.2 秒（下载约 5.7 MiB），之后约 0.1–0.25 秒；加上它，演示镜像从 9.0 MiB 增到 26.4 MiB，但启动时的下载量几乎不变（文件按需下载）。

**Node.js（实验性）**：用户的 JavaScript 跑在浏览器自己的引擎上，内置模块用 Node v26 自己的 `lib/`（不改），它下面的内部绑定实现在本内核之上。Firefox、WebKit 的调用栈不是 V8 的，运行时在这两种引擎里补了一层兼容：错误输出、`Error.captureStackTrace`、`Error.prepareStackTrace` 与原生 Node 同形（WebKit 里程序自己代码的帧没有文件位置），npm 因此在 WebKit 里也能经 HTTPS 装包。镜像里带 npm 和 npx，`npm install` 从真实的 registry 安装（经 https）；Express 5、TypeScript 的 `tsc`、ES 模块（活绑定）、`fetch`、`child_process`、`http`/`https` 的客户端与服务器（Portal 可达）、`crypto` 与 WebCrypto 都能用；`worker_threads` 能用，piscina、tinypool、synckit、terser、prettier、Rollup 和 esbuild 的 Wasm 版都跑过。TLS 与大部分密码学来自编成 Wasm 的 Mbed TLS（含会话复用），`zlib` 的 Brotli 和 Zstandard 来自各自的参考实现，证书用镜像里与 curl、Python 共用的根证书包；`dgram`（只在 box 内）和 `dns.resolve*` 可用。

**前端工程**：`node:wasi` 已实现，napi-rs 发的 Wasm 绑定（rolldown、oxc、Tailwind 4 的 oxide）因此能加载，Vite 8 能用。`npm create vite@latest` 的 react-ts、react、vue-ts、vue、svelte-ts、svelte、vanilla-ts 七个模板照官方文档建好、装好依赖，`npm run dev`（页面出现在 Portal 预览里，改文件后热更新，React 与 Vue 保留组件状态）、`npm run build`（含模板的类型检查）、`npm run preview` 都能用，ESLint、svelte-check、vitest（node、happy-dom、jsdom 三种环境）也能跑。没有 wasm32 构建的原生依赖由镜像里的“替身”代劳，项目文件不用改：lightningcss 用同版本的 lightningcss-wasm，TypeScript 7（Go 写的原生编译器）的 `tsc` 用 TypeScript 6.0 代跑；替身第一次用到时从 registry 装进 `~/.cache`，并打印一行说明。无头 Chromium 对真实 registry 实测：创建加安装 3–14 秒，开发服务器 1–2 秒就绪，热更新约 0.1 秒，构建 1–5 秒。esbuild 与 Rollup 4 的原生绑定同样由替身代劳（同版本的 esbuild-wasm、`@rollup/wasm-node`），所以 Vite 5–7、tsx、tsup 也照文档可用（Vite 7 的 react-ts 模板：构建约 5 秒，开发服务器不到 1 秒就绪）。不能用的：oxlint、SWC、sass-embedded 没有可用的构建（分别用 ESLint、`@vitejs/plugin-react`、`sass`）。

Node 自己的测试：fs、net、http、stream、child-process、worker 等 18 个领域通过约 80%，另测 wasi 100%、dns 100%、http2 92%、dgram 85%、https 84%、zlib 73%、tls 52%、crypto 40%（多为没实现的算法和 OpenSSL 的错误文本）。CPU 密集代码与原生 Node 同速，TLS 的大块传输约 45 MB/s（原生的十分之一，握手约 12 ms）；运行时 5.9 MiB（gzip 1.6 MiB），只在第一次运行 node 时下载，`node -e 0` 约 0.07 秒；它和 npm 让演示镜像再增约 4.8 MiB，带全部可选程序的镜像约 31 MiB（再带 FFmpeg 约 40 MiB），启动时的下载量不变。还没有：JS 流上的 TLS 与 HTTP/2、原生插件（`.node`）、调试器。它不入库也不默认启用：先 `npm run build:node`（要 TLS、Brotli、Zstandard 和 HTTP/2 还得先用工具链编出原生库，见 [toolchain.md](toolchain.md)），启动时再给 `jsExecutables: true`（演示页加 `?node=1`）。设计、证据和缺口清单在 [architecture.md](architecture.md) 的“Node.js（原型）”。

## 与 BrowserPod 的对照

BrowserPod 是 Leaning Technologies 的闭源产品（运行时从其 CDN 加载，许可禁止自托管和逆向）。下表按它公开的博客和文档整理；本项目是独立实现，没有使用它的任何代码。

| | BrowserPod | h5box（本仓库） |
| --- | --- | --- |
| 内核 | Wasm 写的内核（CheerpOS），加载进每个 Worker，系统调用是直接函数调用 | TypeScript 内核，独立 Worker，共享内存通道 |
| 用户态 ABI | 自有编译目标 `wasm32-browserpod-linux(-musl)` | WALI 开放规范，上游 LLVM / Rust 工具链 |
| 进程与线程 | 每个进程/线程一个 Worker | 相同 |
| fork | 编译器插桩 + 异常展开 + 内嵌 Wasm 解释器 | Binaryen Asyncify（预处理步骤） |
| 文件系统 | ext2 块设备镜像，按块流式加载，OPFS/IndexedDB 缓存 | 内存 FS + 按块加载并缓存的镜像 + IndexedDB 持久化（只存差异） |
| 出站网络 | fetch 网络（受 CORS 限制）/ Edge 网络（付费代理，支持 TCP） | Wisp 网关（开放协议，自己部署，支持 TCP）；没有免网关的 fetch 网络 |
| Portal | 公网随机域名（Cloudflare）+ 本地 | 同源 Service Worker，加可自托管的中继（每个分享一个子域名）；没有托管服务 |
| Node.js | 有：Node 的 C++ 编译成 Wasm，JS 跑在浏览器自己的引擎上 | 实验性：Node 自己的 JS 库跑在浏览器引擎上，绑定实现在本内核之上；npm、https、worker_threads、Vite 8 与 create-vite 的模板、http2（含 gRPC）可用，没有原生插件；与页面的隔离靠把 box 放进专用源的 iframe |
| Shell 与工具 | bash、git、BusyBox、curl 等 | BusyBox、bash、git、curl 自己编译并验证；另有 Lua / SQLite / Vim |
| Python / Rust / Go | Rust 已支持，Python 预览，Go 计划中 | Python 已跑通（CPython 3.14）；Rust、Go 未做 |
| 源码 | 闭源 | 全部在本仓库 |

## 性能与已知限制

在无头 Chromium 里测得的数量级（`/opt/tests/bench`，仅供参考，机器不同会有差异）：

| 项目 | 数值 |
| --- | --- |
| 启动到 shell 就绪 | 约 60–110 ms |
| 一次系统调用往返 | 约 3 µs |
| tmpfs 文件读写 | 约 400 MiB/s |
| 进程间管道 | 约 280 MiB/s |
| `fork` + `exit` + `wait` | 约 10 ms |
| 信号送达正在计算的线程 | 约 0.2–0.7 ms |

下载体积（构建产物已压缩，括号里是 gzip 后的传输大小）：

| 内容 | 体积 |
| --- | --- |
| 运行时的三个脚本 | 328 KiB（114 KiB） |
| 启动到 shell 就绪（只有自带 toolbox）：再加镜像的一个请求约 64 KiB | 约 385 KiB |
| 启动到 shell 就绪（BusyBox 默认系统）：再加镜像的三个请求约 900 KiB，主要是 shell 本身 | 约 1.19 MiB |
| `frame` 模式另加的页面与脚本 | 8 KiB（4 KiB） |

根文件系统是一个 `.h5img` 镜像：启动只取头和索引，文件在第一次打开时按 256 KiB 的压缩块下载并缓存；刷新后只发一个验证请求，不再下载数据。一万个文件的镜像挂载约 50–75 ms。

已知限制：

- **同时存在的进程数约 120 个。** Chromium 每个页面最多允许约 123 个 WebAssembly 内存（每个内存固定占用一大段地址空间，与大小无关）；Firefox 约 1000 个；WebKit 按内存的最大值算总额，默认上限 2 GiB 的进程只能同时有约 23 个。超过后 `fork`/`execve` 最多等 2 秒，仍不够就返回 `ENOMEM`，已有进程不受影响。进程一个接一个运行没有数量限制：退出进程的内存会被回收复用；只有在运行用户代码时被杀死的进程，内存要等浏览器垃圾回收。
- **信号在系统调用边界和循环头取。** 经 `prepare-wasm` 处理的程序在计算中也能进 handler、被 `^Z` 停住、收到定时器信号，延迟约 0.2–0.7 ms；代价通常是 0–5% 的速度（解释器的分派循环最坏约 10%）和 2–4% 的体积。没有循环的长代码段和单条很慢的指令要执行完才取信号；没重新处理的旧二进制仍只在系统调用处取。
- **`fork`/`setjmp` 需要预处理。** 没经过 `prepare-wasm` 的二进制调用 `fork` 会得到 `ENOSYS`，`longjmp` 会终止进程；在信号 handler 里 `fork`/`setjmp` 不支持。`vfork` 等同 `fork`：父进程不等子进程 `exec` 或退出就继续运行，子进程改的内存父进程看不到，靠这两点的程序会出错。
- **出站网络在浏览器里必须有网关。** UDP 要网关显式放行目的端口（`--allow-udp`，默认关、有限速），端口没人听这类 ICMP 错误报不出来；没有 ICMP、IPv6（`ping` 不可用）；没配网络后端时 `connect()` 到 box 之外返回 `ENETUNREACH`。域名在网关一侧解析，box 里看到的是 198.18.0.0/15 的替身地址，不存在的名字要到连接时才报错；MX、TXT 这类记录要给内核配上游解析器（`network.dns`，查询经 TCP 走网关）才查得到，A 记录仍是替身地址。经 Wisp 时没有半关闭（`shutdown(SHUT_WR)` 对端收不到），连接是否成功要到读写时才知道；下行流量只有 Chromium 能反压，其他浏览器里读得慢的连接会占用内存。外部主机不能主动连进 box。
- **进程之间不共享内存。** 各进程的内存相互独立：`MAP_SHARED` 映射是各进程自己的副本（可写的文件映射在 `msync`、`munmap` 和退出时把变了的字节写回文件，继承下来的匿名共享映射在 `fork` 后各自独立），`shmat` 返回 `EOPNOTSUPP`，`shm_open` 和 `sem_init(pshared)` 返回 `ENOSYS`，`PTHREAD_PROCESS_SHARED` 返回 `ENOTSUP`。命名信号量和经套接字传描述符由内核实现，不受影响。
- **尚未实现**：`splice`/`tee`、`SO_PEERCRED`、`AF_NETLINK`、`capget`、`memfd_create`、实时调度类、WASI 程序（加载时明确拒绝）。未实现的系统调用返回 `ENOSYS`。
- **报告的内存是个设定值。** `free`、`/proc/meminfo`、`sysinfo` 报告的总量默认 2 GiB，可用启动选项 `memory` 改；它不限制什么，各进程的内存各自增长到自己的上限。
- **BusyBox 里还不能用的**：`logread` 和 `syslogd -C`（要共享内存）、`ip` 系列（要 netlink）、`ifconfig`、`init`；需要设备的 `hwclock`、`lspci`、`fdisk`；需要 ICMP 的 `ping`。`wget` 访问 https 用的是 BusyBox 自带的 TLS，不校验证书（要校验用 curl）。另有 58 个选项没有编进去（硬件、控制台、网卡相关）。
- **bash 的限制**：`time` 的 user 时间是近似值；`printf` 内建命令用 double 而不是 long double。
- **Python 的限制**：`multiprocessing` 里要共享内存的 `Value`、`Array`、`shared_memory`、`Barrier` 不能用，其余（三种启动方式下的 `Pool`、`Queue`、锁、`Manager`）可用；经 C 代码的深递归（很深的嵌套 JSON、递归的 `__repr__`）在浏览器里几百层就以 `SIGSEGV` 结束进程而不是抛 `RecursionError`，纯 Python 递归不受影响；没有 `ctypes`。
- **Node.js 不在沙箱内。** WebAssembly 程序只能调用内核；JavaScript 可执行文件（Node 运行时就是一个）却在 Worker 里以它所在的源的权限运行，box 里任何程序都能写一个再执行，从而读写这个源的存储、绕过出站网络策略直接联网。所以默认关闭，执行它得到 `EACCES`；用 `jsExecutables: true` 开启前，要么信任 box 里的内容，要么用 `boot({ frame })` 把 box 放进专用的源（[architecture.md](architecture.md) 的“隔离的源”）。
- **Node.js 的其他限制**：浏览器里 JS 进程没有内存上限（Node 宿主下每个进程的堆默认限 2 GiB，超出按 `SIGKILL` 结束），内存用尽通常让整个标签页崩溃；用到 `http` 的 node 进程占一个 WebAssembly 内存（llhttp），用到 `crypto`、TLS、Brotli、Zstandard 或 HTTP/2 的再占一个，都算在进程数的额度里；Portal 的预览只说 HTTP/1.1，明文 HTTP/2 的服务器在预览里打不开；`dgram` 发往 box 外要网关放行端口；`vm` 的新上下文只是近似；worker 线程不能接收 socket 和 server。
- **前端工程的限制**：没有 wasm32 构建的原生依赖要靠替身（见上文），替身第一次用到时要连 registry（lightningcss-wasm 约 4 MB，TypeScript 6 约 5 MB，esbuild-wasm 约 4 MB，`@rollup/wasm-node` 约 1 MB）；TypeScript 7 的项目实际由 TypeScript 6.0 检查（选项和检查项对齐，报错文字可能不同）；history 模式的前端路由只在预览 iframe 里对应用透明：在顶层标签页里打开 Portal 地址时应用仍看到路径前缀 `/__portal__/<box>/<端口>/`（经中继分享的地址在根上，不受影响）；Portal 文档里同源的子 iframe、右键“在新标签页打开”的导航认不出来，会落到宿主的服务器；嵌入页面用脚本把正在显示预览的 iframe 导航到自己的同源地址，会被当成 Portal 内的导航；经中继分享 Vite 的开发服务器要让它接受中继的域名（演示页配了中继时已经替它设好 `__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS`，自己嵌入时要自己设或配 `server.allowedHosts`）。
- **近似实现**：`epoll` 的边沿触发可能比 Linux 多报（不会漏报），`EPOLLEXCLUSIVE` 不做互斥唤醒；`inotify` 对多个硬链接的文件只向第一个链接所在的目录报事件，`IN_DELETE_SELF` 在 `unlink` 时就发出；pty 主端到从端方向没有流控，最多 256 个终端。
- **挂载的近似**：bind 挂载的效果接近 rbind；只读 bind 只拦截创建文件和写方式打开；`nosuid`、`nodev`、`noexec` 只记录不生效。`signalfd` 读到的信号信息里没有发送者。
- Portal：请求体仍整体缓冲；经 Service Worker 的 `fetch()`，Chromium 会把响应体整份读进内存（`box.fetch` 的流是有界的）；页面内的 WebSocket 垫片不覆盖页面创建的 Worker、非 HTML 入口，以及既不允许本源脚本又没有 nonce 的 CSP；公网分享（`box.share`）要求页面一直开着，只有 HTTP/1.1，单个连接的吞吐受每个往返 512 KiB 的限制（往返 50 ms 时约 10 MB/s），box 里看不到访客的地址。`frame` 模式下 Portal 的 URL 只在嵌入页面的 iframe 里有效（浏览器按顶层站点给存储和 Service Worker 分区），而且 Portal 页面是普通网页，不受 frame 的网络策略约束：嵌入方自动加载它，box 里的程序就能借它任意联网。
- **浏览器**：自动测试在 Playwright 自带的 Chromium、Firefox、WebKit（都是 Linux 构建）里跑，共 148 步（WebKit 146：AV1 的两步不跑）。Chromium、Firefox 全部通过。WebKit 的速度已与 Chromium 同级（git 的用例一步约 17 秒，原来约 100 秒：内核等待唤醒的方式被误判），npm 也能经 HTTPS 装包；剩下的问题在 WebKit 自己：多线程的程序（git 最常见）在共享内存增长时偶发让整个页面崩溃或卡死（上一轮盒内 curl/git 的一组约四分之一；改了结束 Worker 的时机和内存增长的处理之后少了：那一轮 14 遍没有出现，之后的 22 遍里 2 遍），一页能同时持有的共享内存按上限算额度，多个 box 并存或一个页面里长时间起很多进程时会内存不足（同一组测试里两个 box 之后的大下载，22 遍里 2 遍）；WebKit 里程序自己代码的调用栈帧没有文件位置；WebCodecs 的 AV1 编码会让页面崩溃、VP9 画面不对。Firefox 的 `frame` 模式能用但终端输出慢（约 4 倍）；机器负载高时 Firefox 的内容进程会偶发崩溃（进程频繁起止、关掉一个 box 的时候；Firefox 里的原因没查清），现在进程的 Worker 晚 100 毫秒结束、关 box 时内核先收尾，同样负载下 30 遍测试从崩 10 遍降到 0 遍。各 Worker 读到的时钟相差几十微秒，进程读到的时间与内核给文件盖的时间可能前后差这么多。真正的 Safari（macOS、iOS）和各家的移动版没有测，WebKit 的结论只对 Playwright 的构建成立。细节和数字在 [architecture.md](architecture.md) 的“浏览器差异”。
- 文件系统在内存里，单个文件上限 2 GiB（外部存储上的文件不在内存里，不受此限）；持久化是按文件整体保存的，不保存属主，硬链接恢复成各自独立的文件。来自镜像的文件第一次使用时整份读入内存。镜像更新后，用户改过或删掉的系统文件会一直盖住新版本。
- **外部存储的限制**：挂载时读整棵目录树，挂载期间外部对目录的改动 box 看不到；不存权限、属主和时间（`chmod`、`chown`、`utimensat` 成功但不改，同 vfat），没有符号链接和硬链接；`rename` 不是原子的；页面选中的文件只读；同一个 OPFS 目录同时只能挂进一个 box；WebKit 的 OPFS 配额约 1000 MB，每个文件至少占约 1 MiB、大文件最多按两倍计，删掉的文件不退还用量；Firefox、Chromium 在 OPFS 上建大量小文件慢（每个几到几十毫秒）。
- **FFmpeg 的限制**：没有 AV1 的软件编码（留给浏览器的编码器，经 `/dev/webcodecs`）；不直接读 https 地址（`curl -sL … | ffmpeg -i -` 可用，`http://` 直接可用）；程序 26.9 MB（gzip 9.2 MB），第一次运行时下载；没有汇编优化，所以比原生慢（视频解码单线程约 2.2–2.8 倍，VP9 编码约 3.6–4.5 倍，音频 1.7–3.4 倍）；程序的内存随用随长（小任务 28–50 MiB），只有 WebKit 里内核在多线程进程（ffmpeg、git 等）起第一个线程时把它的内存一次增长 256 MiB（躲开 WebKit 在多线程进程内存增长时的卡死与崩溃）；浏览器的编码器旋钮少（没有 B 帧、lookahead 之类），各家还有自己的毛病（WebKit 的 VP8、VP9 不按码率，AV1 会让页面崩溃；Firefox 解码给 RGB、没写颜色的流颜色不对）；线程数默认取浏览器报告的核数，限核的容器里 Firefox、WebKit 报的是宿主的核数，软件 VP8 编码会因线程过多而慢一个量级（用 `-threads` 指定）。

## 路线图

目标是功能与 BrowserPod 对等。把 2026-11-16 之前完成的全部工作记作 1 份，剩余工作量粗估 1–1.5 份。
当前方向：能跑真实命令行程序的沙箱已经成形；Node.js 在推进（项目所有者 2026-11-16 决定继续做），现在能装包、联网、开线程，并能照官方文档建一个 Vite 项目、在预览里边改边看。

| 模块 | 进度 | 工作量 |
| --- | --- | --- |
| 内核补全：`epoll`、pty、`inotify`、内存回收，以及 BusyBox 暴露的缺口（`sendfile`、IPC、挂载、内核日志等） | 已完成 | 0.5 份 |
| 工具链与真实工具：LLVM ≥ 21 + wali-musl，BusyBox、bash、git、curl | 已完成（curl、git 含 HTTP/2；没有 HTTP/3） | 1–1.5 份 |
| 文件系统：可按块加载的镜像、覆盖层、OPFS 持久化 | 镜像、按块加载、缓存、覆盖层和整盘持久化已完成；OPFS 可作为外部存储挂载，没有用作根文件系统的持久化后端 | 0.5–1 份 |
| 出站网络：DNS、可自托管的网关（TCP，UDP 按端口放行） | 已完成（Wisp 协议）；没有免网关的 `fetch` 网络 | 0.5–1 份 |
| Portal：流式响应、WebSocket、公网中继 | 已完成；中继要自己部署，没有托管服务 | 0.5–1 份 |
| Node.js：用户的 JS 跑在浏览器引擎上，内置模块实现在本内核之上 | 已做约 1.4 份：npm（真实 registry）、https 与 crypto、fetch（含 Brotli、Zstandard）、worker_threads、`node:wasi`、Vite 8 与 create-vite 的七个模板、vitest、dgram 与 `dns.resolve*`、TLS 会话复用、esbuild 与 Rollup 的替身（Vite 5–7、tsx、tsup）、预览里的前端路由、Firefox 与 WebKit 里与 V8 相容的调用栈、http2（nghttp2，含 gRPC）；还缺调试器、原生插件 | 还需约 0.2–0.4 份 |
| 隔离：把 box 放进专用源的 iframe，网络由 CSP 限定 | 已完成（三种浏览器都验证过）；Portal 页面不受网络策略约束 | 约 0.2 份 |
| Python | 已完成（CPython 3.14，含 pip 和 `multiprocessing`） | 约 0.5 份 |
| Firefox / Safari 验证、打包发布 | Firefox 全部通过（负载高时内容进程的偶发崩溃已缓解）；WebKit（Playwright 的构建）的速度和 npm 的 HTTPS 已补齐，剩多线程程序偶发崩溃与内存额度；真正的 Safari、移动端没测；打包发布到 npm 按项目所有者的决定以后再说 | 还需约 0.2 份 |
| 媒体：WebCodecs、ffmpeg、大文件 | `/dev/webcodecs`、外部存储的挂载（本地文件、OPFS）、FFmpeg 的移植和它里面由 WebCodecs 支撑的编解码器都已完成 | 约 0.5 份 |

- 不做 Rust 工具链：要把整个编译器搬进浏览器。
- 中继（`relay/`）和网关（`gateway/`）都要自己部署在一台有公网地址的机器上；中继还需要一个专用域名和通配证书。
