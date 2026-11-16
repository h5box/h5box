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
| 出站网络：TCP 连接和域名解析，浏览器里经自托管的 Wisp 网关，Node 下可直连 | ✅（只有 TCP） |
| Portal：把 box 里监听的端口暴露成页面可访问的 URL（可放进 iframe），支持流式响应、SSE 和 WebSocket | ✅（同源；`frame` 模式下在专用源上） |
| 公网 Portal：`box.share` 显式分享一个端口，经自托管的中继得到公网地址（每个分享一个独立子域名） | ✅（要自己部署中继） |
| 隔离的源：`boot({ frame })` 把 box 放进专用源上的 iframe，box 里的 JavaScript 和 Portal 页面够不着嵌入页面，出网由 CSP 限定 | ✅（只在 Chromium 验证） |
| 持久化：默认 `/root`、`/home`，也可整盘；只保存与镜像的差异，删除和改名同样保留（IndexedDB） | ✅ |
| JS API：`boot` / `run` / 终端 / 文件 / `fetch` / `onPortal` | ✅ |
| 事件：`epoll`（水平与边沿触发）、`eventfd`、`timerfd` | ✅ |
| 伪终端（`/dev/ptmx`、`/dev/pts`）、`inotify` | ✅ |
| `sendfile`、`copy_file_range`、`signalfd`、UNIX 数据报套接字、System V 消息队列与信号量、POSIX 命名信号量 | ✅ |
| 系统管理：1 号进程、内核日志、挂载表与 `mount`/`umount`、`statfs`、主机名、盒内时钟、调度参数 | ✅ |
| 根文件系统镜像：单文件、按块压缩、按需下载、本地缓存 | ✅ |
| Python：CPython 3.14，带 ssl、sqlite3、pip | ✅ |
| Node.js：实验性原型，默认关闭（它不在沙箱内，见[已知限制](#性能与已知限制)） | 🧪 原型 |

已在 Chromium 中实际跑通的真实程序：**Lua 5.4、SQLite 3.45、Vim**（来自 WALI 项目的预编译二进制，未做任何修改），以及本仓库自带的 shell 和 30 多个核心工具。

用本仓库的工具链（`tools/toolchain`，LLVM 23 + wali-musl）从源码编译的 **BusyBox 1.36.1**（350 个 applet）已跑通，集成测试里有 172 项命令检查和 6 项终端交互：交互式 ash（行编辑、历史、补全、作业控制）、管道与脚本、`tar`、`awk`、`sed`、`find`、`vi`、`wget`、`httpd`、`df`、`pstree`、`dmesg`、`logger` 配合 `syslogd`、`mount`、`ipcs`、`chrt`、`top`，以及在伪终端上运行的 `script`。

**bash 5.3** 已跑通：脚本特性（数组与关联数组、`[[ ]]`、进程替换、trap、`set -euo pipefail`、extglob、coproc）和终端上的 readline 编辑、历史搜索、补全、作业控制。

**curl 8.23**（Mbed TLS 4.1，带 Mozilla 的 CA 证书包）已跑通：GET/POST、重定向、上传下载、HTTPS 证书校验（错的 CA 或主机名会被拒绝）。git 加上了 HTTP 传输，`http://` 和 `https://` 上的 `clone`、`fetch`、`pull`、`push` 可用。

同一套工具链编译的 **git 2.56.1** 也已跑通，本地操作全部可用：提交、分支、三种合并、`rebase`、`stash`、`blame`、从路径和 `file://` 克隆、本地仓库之间的 `fetch`/`pull`/`push`、`gc`。它需要 BusyBox 作 `/bin/sh`（自带的简易 shell 不展开 `"$@"`），以及 `/usr/libexec/git-core` 下三个指向 git 的链接。不含 ssh 传输，也没有依赖 Perl、Python、Tcl 的命令。在 Chromium 里对一个 1000 个文件的仓库：`add` 约 0.3–0.7 秒，一次 `commit` 约 0.15–0.2 秒，`status` 约 0.1 秒，`gc` 约 1 秒。

**出站网络**接通后，box 里的 curl 和 git 能访问 box 之外的服务器：同一组 HTTP/HTTPS 用例（证书校验、16 MiB 上传下载、git 的智能协议与哑协议、`push`）分别经直连后端和 Wisp 网关跑通，Node 和 Chromium 里都有。对真实互联网手工试过两次（不在自动测试里）。一次经开发容器的 HTTPS 代理（TLS 由代理重签）：box 里的 git 从 GitHub 克隆了本仓库，curl 取回了 example.com 的页面，pip 从 PyPI 安装了 requests 及其依赖。一次在没有 TLS 拦截的机器上经 Wisp 网关：curl（mbedTLS 加镜像自带的 Mozilla 根证书）校验通过了 example.com、PyPI、npm 和 GitHub 的证书链，git 经 https 克隆了一个公开仓库，Python 的 ssl（OpenSSL）校验通过并用 pip 装了包。BusyBox 的 `wget` 也经 https 取回了 example.com、GitHub 和 PyPI 的内容（它自带的 TLS 不校验证书）。

**Python 3.14**（CPython 3.14.10，OpenSSL 3.5、SQLite、pip）已跑通：标准库、`subprocess`、线程、`multiprocessing`（`Pool`、`Queue`、锁）、`asyncio`、套接字与 HTTPS、`pip install` 纯 Python 包、终端上的交互式 REPL（含 `^C` 打断死循环）。88 个扩展模块全部静态编入；没有 `ctypes`、`curses`、`readline`、`bz2`/`lzma`、tkinter。速度是原生 CPython 的 1/2 到 1/4。在 Chromium 里第一次启动约 0.7–1.2 秒（下载约 5.7 MiB），之后约 0.1–0.25 秒；加上它，演示镜像从 9.0 MiB 增到 26.4 MiB，但启动时的下载量几乎不变（文件按需下载）。

**Node.js（实验性原型）**：用户的 JavaScript 跑在浏览器自己的引擎上，内置模块用 Node v26 自己的 `lib/`（不改），它下面的内部绑定实现在本内核之上。已能跑 `npm --version`、从 registry 安装包（经 `http://`）、Express 5、TypeScript 的 `tsc`、ES 模块、`fetch`、`child_process`、Portal 上的 `http.createServer`。Node 自己的测试在 12 个领域（fs、net、http、stream、child-process 等共 1436 个）里通过 85%。CPU 密集代码与原生 Node 同速；运行时 4.4 MiB（gzip 1.0 MiB），只在第一次运行 node 时下载，`node -e 0` 约 0.1 秒。还没有 `tls`/`https`、大部分 `crypto`、`worker_threads`、Brotli、`http2`、`dgram`、原生插件。它不入库也不默认启用：先 `npm run build:node`，启动时再给 `jsExecutables: true`（演示页加 `?node=1`）。设计和缺口清单在 [architecture.md](architecture.md) 的“Node.js（原型）”。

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
| Node.js | 有：Node 的 C++ 编译成 Wasm，JS 跑在浏览器自己的引擎上 | 实验性原型：Node 自己的 JS 库跑在浏览器引擎上，绑定实现在本内核之上；没有 TLS、worker_threads，也没有与页面源的隔离 |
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
| 运行时的三个脚本 | 266 KiB（92 KiB） |
| 启动到 shell 就绪（只有自带 toolbox）：再加镜像的一个请求约 64 KiB | 约 330 KiB |
| 启动到 shell 就绪（BusyBox 默认系统）：再加镜像的三个请求约 870 KiB，主要是 shell 本身 | 约 1.1 MiB |

根文件系统是一个 `.h5img` 镜像：启动只取头和索引，文件在第一次打开时按 256 KiB 的压缩块下载并缓存；刷新后只发一个验证请求，不再下载数据。一万个文件的镜像挂载约 50–75 ms。

已知限制：

- **同时存在的进程数约 120 个。** Chromium 每个页面最多允许约 123 个 WebAssembly 内存（每个内存固定占用一大段地址空间，与大小无关）。超过后 `fork`/`execve` 最多等 2 秒，仍不够就返回 `ENOMEM`，已有进程不受影响。进程一个接一个运行没有数量限制：退出进程的内存会被回收复用；只有在运行用户代码时被杀死的进程，内存要等浏览器垃圾回收。
- **信号在系统调用边界和循环头取。** 经 `prepare-wasm` 处理的程序在计算中也能进 handler、被 `^Z` 停住、收到定时器信号，延迟约 0.2–0.7 ms；代价通常是 0–5% 的速度（解释器的分派循环最坏约 10%）和 2–4% 的体积。没有循环的长代码段和单条很慢的指令要执行完才取信号；没重新处理的旧二进制仍只在系统调用处取。
- **`fork`/`setjmp` 需要预处理。** 没经过 `prepare-wasm` 的二进制调用 `fork` 会得到 `ENOSYS`，`longjmp` 会终止进程；在信号 handler 里 `fork`/`setjmp` 不支持。`vfork` 等同 `fork`：父进程不等子进程 `exec` 或退出就继续运行，子进程改的内存父进程看不到，靠这两点的程序会出错。
- **出站网络只有 TCP，浏览器里必须有网关。** 没有外部 UDP、ICMP、IPv6（`ping`、`ntpd` 不可用）；没配网络后端时 `connect()` 到 box 之外返回 `ENETUNREACH`。域名在网关一侧解析，box 里看到的是 198.18.0.0/15 的替身地址，不存在的名字要到连接时才报错。经 Wisp 时没有半关闭（`shutdown(SHUT_WR)` 对端收不到），连接是否成功要到读写时才知道；下行流量只有 Chromium 能反压，其他浏览器里读得慢的连接会占用内存。外部主机不能主动连进 box。
- **进程之间不共享内存。** 各进程的内存相互独立：`MAP_SHARED` 映射是各进程自己的副本（可写的文件映射在 `msync`、`munmap` 和退出时把变了的字节写回文件，继承下来的匿名共享映射在 `fork` 后各自独立），`shmat` 返回 `EOPNOTSUPP`，`shm_open` 和 `sem_init(pshared)` 返回 `ENOSYS`，`PTHREAD_PROCESS_SHARED` 返回 `ENOTSUP`。命名信号量和经套接字传描述符由内核实现，不受影响。
- **尚未实现**：`splice`/`tee`、`SO_PEERCRED`、`AF_NETLINK`、`capget`、`memfd_create`、实时调度类、WASI 程序（加载时明确拒绝）。未实现的系统调用返回 `ENOSYS`。
- **报告的内存是个设定值。** `free`、`/proc/meminfo`、`sysinfo` 报告的总量默认 2 GiB，可用启动选项 `memory` 改；它不限制什么，各进程的内存各自增长到自己的上限。
- **BusyBox 里还不能用的**：`logread` 和 `syslogd -C`（要共享内存）、`ip` 系列（要 netlink）、`ifconfig`、`init`；需要设备的 `hwclock`、`lspci`、`fdisk`；需要 ICMP 或外部 UDP 的 `ping`、`ntpd`。`wget` 访问 https 用的是 BusyBox 自带的 TLS，不校验证书（要校验用 curl）。另有 58 个选项没有编进去（硬件、控制台、网卡相关）。
- **bash 的限制**：`time` 的 user 时间是近似值；`printf` 内建命令用 double 而不是 long double。
- **Python 的限制**：`multiprocessing` 里要共享内存的 `Value`、`Array`、`shared_memory`、`Barrier` 不能用，其余（三种启动方式下的 `Pool`、`Queue`、锁、`Manager`）可用；经 C 代码的深递归（很深的嵌套 JSON、递归的 `__repr__`）在浏览器里几百层就以 `SIGSEGV` 结束进程而不是抛 `RecursionError`，纯 Python 递归不受影响；没有 `ctypes`。
- **Node.js 原型不是沙箱。** WebAssembly 程序只能调用内核；JavaScript 可执行文件（Node 运行时就是一个）却在 Worker 里以嵌入页面的源的权限运行，box 里任何程序都能写一个再执行，从而读写这个源的存储、绕过出站网络策略直接联网。所以默认关闭，执行它得到 `EACCES`；用 `jsExecutables: true` 开启前，要么信任 box 里的内容，要么用 `boot({ frame })` 把 box 放进专用的源（[architecture.md](architecture.md) 的“隔离的源”）。JS 进程也没有内存上限。
- **近似实现**：`epoll` 的边沿触发可能比 Linux 多报（不会漏报），`EPOLLEXCLUSIVE` 不做互斥唤醒；`inotify` 对多个硬链接的文件只向第一个链接所在的目录报事件，`IN_DELETE_SELF` 在 `unlink` 时就发出；pty 主端到从端方向没有流控，最多 256 个终端。
- **挂载的近似**：bind 挂载的效果接近 rbind；只读 bind 只拦截创建文件和写方式打开；`nosuid`、`nodev`、`noexec` 只记录不生效。`signalfd` 读到的信号信息里没有发送者。
- Portal：请求体仍整体缓冲；经 Service Worker 的 `fetch()`，Chromium 会把响应体整份读进内存（`box.fetch` 的流是有界的）；页面内的 WebSocket 垫片不覆盖页面创建的 Worker、非 HTML 入口，以及既不允许本源脚本又没有 nonce 的 CSP；公网分享（`box.share`）要求页面一直开着，只有 HTTP/1.1，单个连接的吞吐受每个往返 512 KiB 的限制（往返 50 ms 时约 10 MB/s），box 里看不到访客的地址。`frame` 模式下 Portal 的 URL 只在嵌入页面的 iframe 里有效（浏览器按顶层站点给存储和 Service Worker 分区），而且 Portal 页面是普通网页，不受 frame 的网络策略约束：嵌入方自动加载它，box 里的程序就能借它任意联网。
- 只在 Chromium 里验证过，Firefox / Safari 未测试。
- 文件系统在内存里，单个文件上限 2 GiB；持久化是按文件整体保存的，不保存属主，硬链接恢复成各自独立的文件。来自镜像的文件第一次使用时整份读入内存。镜像更新后，用户改过或删掉的系统文件会一直盖住新版本。

## 路线图

目标是功能与 BrowserPod 对等。把 2026-11-16 之前完成的全部工作记作 1 份，剩余工作量粗估 2.5–3 份。
当前方向：能跑真实命令行程序的沙箱已经成形；Node.js 有了原型和评估，是否继续由项目所有者决定。

| 模块 | 进度 | 工作量 |
| --- | --- | --- |
| 内核补全：`epoll`、pty、`inotify`、内存回收，以及 BusyBox 暴露的缺口（`sendfile`、IPC、挂载、内核日志等） | 已完成 | 0.5 份 |
| 工具链与真实工具：LLVM ≥ 21 + wali-musl，BusyBox、bash、git、curl | 已完成；没有编 HTTP/2 | 1–1.5 份 |
| 文件系统：可按块加载的镜像、覆盖层、OPFS 持久化 | 镜像、按块加载、缓存、覆盖层和整盘持久化已完成；OPFS 未做 | 0.5–1 份 |
| 出站网络：DNS、可自托管的 TCP 网关 | 已完成（Wisp 协议）；没有 UDP 和免网关的 `fetch` 网络 | 0.5–1 份 |
| Portal：流式响应、WebSocket、公网中继 | 已完成；中继要自己部署，没有托管服务 | 0.5–1 份 |
| Node.js：用户的 JS 跑在浏览器引擎上，内置模块实现在本内核之上 | 原型已有（约 0.2 份）：npm、Express、tsc 能跑；还缺 TLS 与完整 crypto、worker_threads、http2、与页面源的隔离等 | 还需约 1.5–2 份 |
| Python | 已完成（CPython 3.14，含 pip 和 `multiprocessing`） | 约 0.5 份 |
| Firefox / Safari 验证、打包发布 | 未开始 | 0.5 份 |

- 不做 Rust 工具链：要把整个编译器搬进浏览器。
- 中继（`relay/`）和网关（`gateway/`）都要自己部署在一台有公网地址的机器上；中继还需要一个专用域名和通配证书。
