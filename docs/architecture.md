# 架构说明

## 架构

```
 页面主线程                    内核 Worker                         进程 Worker × N
┌───────────────┐ postMessage ┌───────────────────────┐ 系统调用通道  ┌────────────────────┐
│ H5Box API     │◄───────────►│ KernelService          │◄────────────►│ ProcessRuntime      │
│ xterm.js      │             │ └ Kernel               │ (SAB+Atomics) │ ├ WALI 适配层       │
│ Service Worker│             │   VFS · tty · pipe     │               │ └ Wasm 实例         │
│ (Portal)      │             │   net · signal · mm    │◄─ 共享线性内存 ┤   一个进程或线程    │
└───────────────┘             └───────────────────────┘               └────────────────────┘
```

- **内核**（`src/kernel/`）是单线程 TypeScript，跑在独立的 Worker 里，不依赖浏览器 API，所以同一份代码也能在 Node 里跑。
- **同步系统调用**（`src/shared/channel.ts`）。每个线程有一块 `SharedArrayBuffer` 通道：进程写入请求后 `Atomics.wait` 阻塞，内核处理完再唤醒。阻塞式的 Linux 代码因此不用改。内核侧用 `Atomics.waitAsync` 等门铃，并在有活动时短暂自旋，一次往返约 3 µs。
- **ABI 适配**（`src/runtime/wali/`）在进程 Worker 里把 `wali.SYS_*` 翻译成内核调用。内核只处理普通数据（字符串、数字、对象），不知道任何内存布局，以后加别的 ABI（如 WASI）不用动内核。
- **加载时改写**（`src/wasm/module.ts`）。每个程序的线性内存被改成“共享的导入内存”，由内核创建并持有，这是 `fork`（复制内存）、线程（多个实例共用内存）和 `mmap`（内核驱动增长）的基础；函数表和可变全局变量被导出，用于调用信号 handler、给 fork 出的子进程恢复栈指针。只改接口段，不碰代码。
- **fork**。Wasm 不能复制调用栈。`fork()` 触发 Asyncify 把栈展开保存到线性内存，内核把整块内存复制给新 Worker，父子双方再各自“倒带”回到调用点。
- **setjmp/longjmp**。`setjmp` 保存一份展开后的栈快照；`longjmp` 用 JS 异常把栈展开到顶，再用快照倒带回 `setjmp` 处。Lua 的 `pcall`/`error` 就是靠它工作的。
- **execve**。展开当前程序，在同一个 Worker 里实例化新镜像，pid 不变。
- **内存回收**（`src/kernel/mempool.ts`）。浏览器每页只能同时持有约 120 个 Wasm 内存，退出进程的内存要等 GC 才释放，所以内核把用完的内存放进一个小池（≤ 8 个、合计 ≤ 128 MiB、单个 ≤ 64 MiB），清零后给下一次 spawn、execve、fork 用（`maximum` 相同才复用；fork 的子进程大小与父进程一致）。能否复用由通道的 DEAD 标记判定：进程死亡时内核把各线程的通道状态换成 DEAD；线程只有在系统调用返回或本地等待（futex、sleep）结束时用 CAS 回到 IDLE 才会重入用户代码，CAS 失败就永久阻塞。死亡时每个线程都在系统调用或本地等待里，内存才可复用，否则交给 GC。池里没有合适的且新建失败时，最多重试 2 秒再报 `ENOMEM`。
- **信号**在系统调用边界和循环头（见[信号送达不做系统调用的线程](#信号送达不做系统调用的线程)）递送给 handler；默认动作（终止、停止）由内核直接执行，所以死循环的进程也能被 `SIGKILL`/`^C` 杀掉。
- **文件系统**（`src/kernel/fs/`）：VFS + 内存文件系统 + devfs + procfs。根文件系统是一个镜像文件，文件内容第一次打开时才按需下载（见下一节）。
- **Portal**（`src/portal/sw.ts`）。Service Worker 拦截 `/__portal__/<box>/<端口>/…`，转给拥有该 box 的页面，页面再对 box 的 TCP 端口发起 HTTP 请求。通过 Portal 加载的文档里用绝对路径引用的资源也会被路由回同一个 Portal。
- **持久化**（`src/kernel/persist.ts`）。定期比较 `/root`、`/home` 与上次保存的状态，把差异写进 IndexedDB，启动时恢复。

## 根文件系统镜像

一个根文件系统发布为一个 `*.h5img` 文件。启动只读它的头和索引；文件内容在第一次打开时整块读出，只下载用到的部分。

**格式**（`src/kernel/fs/image.ts` 开头有完整说明）。三段，整数小端：

- 头，48 字节：魔数 `\x89h5img\r\n`、版本 1、索引和数据区的位置与长度。
- 索引：raw deflate 压缩的 JSON。`root` 是目录树，每项用短键（`n` 名字、`m` 含类型的 st_mode、`u`/`g` 属主、`t` mtime 毫秒、`s`/`o` 普通文件的大小和在内容流中的偏移、`l` 符号链接目标、`r` 设备号、`c` 子项按名字排序、`i` 硬链接键：同键的项是同一个 inode，只有树序第一项带属性）；`chunks` 是块表（每块存储长度和 CRC-32）；`id` 是内容的 SHA-256 前 128 位，用作缓存键。
- 数据区：所有普通文件内容按“目录先放自己的文件、再递归子目录”的顺序拼成内容流（同一目录的文件相邻，相同内容只存一次），切成 256 KiB 的块，每块单独 raw deflate，压缩后不更小就原样存放（存储长度等于原长即为未压缩）。
- 支持普通文件、目录、符号链接、硬链接、字符/块设备、FIFO；套接字不入镜像。读入时校验全部字段（名字、类型、范围、深度 ≤ 2048、块表与数据区长度一致），损坏或截断的镜像在挂载前以 `EINVAL` 拒绝；块的 CRC 不符或解压失败时那次读以 `EIO` 失败。

**构建**：`tools/mkimage.mjs`（库函数 `buildImage`/`writeImage`/`entriesFromDirectory` 加命令行），输入是宿主目录和/或条目列表，后者覆盖前者。同样的输入（且同一 zlib）得到逐字节相同的输出；宿主目录默认属主记为 0，`--mtime`（默认取 `SOURCE_DATE_EPOCH`）统一时间。`tools/mkrootfs.mjs` 用它生成演示用的 `demo/rootfs.h5img`，所有时间取 `SOURCE_DATE_EPOCH`（未设置时为 0），所以内容不变时镜像 id 不变，浏览器里缓存的块继续有效。

**读取**（`image.ts`）：`ImageSource` 有两种实现：`HttpSource`（Range 请求；服务器忽略 Range 回 200 时改为整份下载后从内存读；每个响应都核对 ETag 和总长，文件在服务器上变了就报错要求刷新）和 `BytesSource`（内存中的字节，Node 与测试用）。`ImageReader`：

- 第一次读取 64 KiB：头和（通常）整个索引；索引更大时再读一次剩余部分。这次读到的数据区开头留着，后面读块时不再请求这部分。
- 读文件时算出覆盖的块；内存里有的直接用，正在取的等同一个 Promise，其余的先查持久缓存，再把相邻的缺块合成一个 Range 请求。解压用 `DecompressionStream('deflate-raw')`。
- 解压后的块放在按字节计的 LRU 里（默认 16 MiB）。
- 持久缓存是 Cache API（缓存名 `h5box-images`，经 `Platform.openCache` 注入，Node 下没有）：压缩块存在 `<镜像源>/.h5box-image/<id>/<块号>`；头和索引连同 ETag 存在 `…/head?<镜像 URL>`，下次用 `If-None-Match` 重新验证，304 时直接用缓存的索引。镜像换了版本时，旧 id 的块在后台删除。

**挂载**（`src/kernel/fs/imagefs.ts`）：按索引直接构造 memfs 的目录、符号链接、设备节点，普通文件成为懒加载文件，加载器从镜像读出整个文件。镜像项替换同路径的已有项，目录合并，`/dev`、`/proc` 挂载点不动。memfs 仍是可写层：镜像里的文件可以照常改写、删除、改名、新建。每个镜像 inode 记下它在镜像里的位置（目录 + 名字）和 mode、mtime、size。

**持久化**：同步时跳过位置和这三项都没变的镜像项（下次启动会随镜像回来），所以没改过的镜像文件既不写进 IndexedDB，也不会因为同步而被加载；改名、chmod、touch 或改写过的镜像文件照常保存（必要时先加载）。删除和改名用 whiteout 记住，见[默认系统与持久化覆盖层](#默认系统与持久化覆盖层)。

**API**：浏览器 `boot({ rootfs: 'rootfs.h5img' })`；任意时刻 `box.mountImage(url | bytes)` 再挂一个镜像（返回 id、项数、内容大小、耗时）；Node 下 `mountImage(kernel, bytes)`（`src/node/index.ts`），命令行 `h5box --image file.h5img`。`box.installFiles()`（按 URL 懒加载单个文件）保留。`scripts/serve.mjs` 支持 Range、ETag 和 304。

**测量**：`npm run build && node tests/e2e/image-bench.mjs`（Chromium，`scripts/serve.mjs`）。演示镜像（26 个文件，10.6 MiB → 3.4 MiB）冷启动到提示符 2 个请求 78 KiB，刷新后 1 个 304、0 字节；生成的镜像（10 036 个文件、10 698 项，70 MiB → 36 MiB）挂载 53–75 ms（含取索引），冷启动 3 个请求 165 KiB，读树深处一个小文件 1 个请求（一个块），刷新后同样只有 1 个 304。

**限制**：文件第一次使用时整份读入并常驻内存（大文件没有部分读取）；没有独立的 overlay 文件系统，改动不会写回镜像。

## 能运行什么程序

内核实现的是 **WALI**（[WebAssembly Linux Interface](https://github.com/arjunr2/WALI)）：每个 Linux 系统调用是一个名为 `wali.SYS_<name>` 的 Wasm 导入，结构体布局与 x86-64 Linux 一致（指针为 32 位）。这是一个开放规范，LLVM（≥ 21，`wasm32-unknown-linux-muslwali` 目标）和 Rust（tier 3 `wasm32-wali-linux-musl`）上游都已支持，所以不需要自己维护编译器。

三种拿到可运行程序的方式：

1. **无 libc 的小程序**（本仓库的测试程序和自带 userland 就是这样写的）。包含 [`userland/include/wali.h`](userland/include/wali.h)，用任意带 wasm32 目标的 clang 即可编译：

   ```bash
   npm run build:programs
   ```

2. **带完整 libc（musl）的真实软件**。用 WALI 工具链（LLVM ≥ 21 + [wali-musl](https://github.com/arjunr2/wali-musl)）编译，然后做一次预处理：

   ```bash
   node tools/prepare-wasm.mjs in.wasm out.wasm
   ```

   预处理用 Binaryen 给用到 `fork` 或 `setjmp` 的程序做 Asyncify，并在所有程序的循环头加信号检查（见[信号送达不做系统调用的线程](#信号送达不做系统调用的线程)）。注意：编写本仓库时所用的环境装不了 LLVM 21，这条路径本身没有在这里验证过；验证过的是用它产出的二进制（见下一条）。

3. **现成的二进制**：`npm run fetch:apps` 拉取 WALI 项目预编译的 lua、sqlite3、vim、bash。前三个已在 Chromium 里验证；**bash 尚未验证**。

## 开发与测试

```bash
npm run typecheck
```

```bash
npm test
```

```bash
npm run test:e2e
```

- `npm test`：单元测试和集成测试。集成测试在 Node 里启动真实内核，运行 `tests/programs/` 里的 C 程序（文件系统、进程、信号、setjmp、mmap、线程、套接字）和自带的 shell，包括模拟终端上的交互会话。
- `npm run test:e2e`：用 Playwright 在 Chromium 里打开演示页，像用户一样在终端里敲命令，并测试 JS API、Portal（含 iframe）、跨刷新的持久化、根文件系统镜像的按需下载与刷新后走缓存，以及 worker 脚本每次启动只下载一次。需要本机已安装 Playwright 和 Chromium。如果执行过 `npm run fetch:apps`，还会额外跑 Lua、SQLite、Vim。
- 改了 `userland/` 或 `tests/programs/` 下的 C 代码后，用 `npm run build:programs` 重新编译（需要 clang 和 wasm-ld）。编译产物已提交，所以不改 C 代码就不需要 clang。
- 调试时给内核传 `trace: true` 可以打印每一次系统调用。
- 构建产物默认是压缩过的，并附带 source map；需要可读的输出时用 `node scripts/build.mjs --no-minify`。

## 参考与说明

- BrowserPod：[发布说明](https://labs.leaningtech.com/blog/browserpod-annoucement)、[1.0](https://labs.leaningtech.com/blog/browserpod-10)、[2.0](https://labs.leaningtech.com/blog/browserpod-20)、[架构深入](https://labs.leaningtech.com/blog/browserpod-deep-dive)、[Rust 支持](https://labs.leaningtech.com/blog/browserpod-rust)、[文档](https://browserpod.io/docs/overview)
- WALI：[仓库](https://github.com/arjunr2/WALI)、[规范](https://wasm-thin-kernel-interfaces.github.io/WALI/specification/)
- 本仓库以 Apache-2.0 许可发布（见 `LICENSE` 和 `NOTICE`）。构建工具依赖 Binaryen、esbuild、TypeScript；演示页面使用 xterm.js。

## Portal：流式响应、原始连接与 WebSocket

**内核侧**（`src/kernel/net/http.ts`，`KernelService` 的 portal 段）。宿主连到 box 的 TCP 端口（`NetStack.connectFromHost`）后得到一个流，用编号指代：`connectPort(port)` 是原始连接，`httpOpen(port, req)` 发出一个请求、`httpHead(id)` 等响应头；之后 `streamRead`（空数组表示结束）、`streamWrite`、`streamShutdown`（半关闭）、`streamClose`。`HostConnection` 是宿主这一端：读在关闭时立即返回，写等到 box 收下为止。`HttpExchange` 按 Content-Length、chunked（含扩展和 trailer）或“读到连接关闭”去掉正文的分帧；HEAD、204、304 没有正文，跳过 1xx 中间响应，没被要求却回 101 时报错；正文一结束就关连接，所以 keep-alive 的服务器也不会让请求挂住。请求里逐跳头（Connection、Upgrade、Host 等）不转发，固定带 `Accept-Encoding: identity` 和 `Connection: close`，请求体仍整体发送。

**背压**：内核只在页面要数据时才从套接字读（每次至多 64 KiB），所以服务器最多领先读者一个套接字接收缓冲（256 KiB）加一次读，写满后在 `write` 里阻塞。读者取消、fetch 被中止或 iframe 关闭时页面调用 `streamClose`，服务器随后读到 EOF 或写得到 `EPIPE`。注意 Chromium 的 `fetch()` 即使脚本不读也会把响应体全部读进内存（对普通网络服务器同样如此，实测 64 MiB），所以经 SW 的 `fetch()` 里，服务器只在浏览器这一侧不再收时才停下；`box.fetch` 的流没有这个问题。

**页面侧**（`src/portal/client.ts`）。`box.fetch(port, { stream: true, signal })` 在响应头到达时返回，`body` 是按需拉取的 `ReadableStream`；不带 `stream` 时结果与以前相同（整份正文，30 秒超时，错误码不变），只是改为在同一条流上读完。`box.connect(port)` 返回 `{ readable, writable, closed, close() }`：关闭 `writable` 是半关闭，取消 `readable` 或中止 `writable` 关闭整个连接，两端都结束时自动释放。被丢弃且没读完的响应体由 `FinalizationRegistry` 兜底关闭。

**Service Worker 协议**（`src/portal/protocol.ts`、`sw.ts`）。SW 不再把请求广播给所有页面，而是先问“谁拥有 box X”（每个窗口一个 MessageChannel，拥有者回 `owner`，10 秒无人认领回 502），再在该通道上发 `fetch`。拥有者把响应体作为可转移的 `ReadableStream` 交回（不能转移流的浏览器退回整体字节），SW 再经一个 `highWaterMark: 0` 的中转流交给浏览器，背压和取消因此一路传到内核；`event.waitUntil` 让 SW 活到正文结束，请求的 `signal` 中止时 SW 发 `cancel`。

**WebSocket**（`src/portal/websocket.ts`）。`BoxWebSocket` 在任意字节流上实现 RFC 6455 客户端和浏览器的 `WebSocket` 接口：握手（Sec-WebSocket-Key/Accept，SHA-1 用 `crypto.subtle`，子协议协商，拒绝未请求的扩展）、带掩码的帧、文本（严格 UTF-8）与二进制（`binaryType` blob/arraybuffer）、分片重组（中间可夹控制帧）、自动回 pong、关闭握手（关闭码与原因校验，服务器 5 秒不回应按 1006 处理）、`bufferedAmount`。不支持扩展（无压缩）。`box.webSocket(port, path, protocols, { headers })` 把它接在 `box.connect` 上。

**WebSocket shim**（`src/portal/shim.ts`）。SW 看不到 WebSocket，所以它给经 Portal 导航得到的 HTML 文档（`mode: navigate` 且 `text/html`）在开头插入 `<script src="<SW 脚本自身>" data-h5box-portal="<box>/<端口>">`：放在 BOM、空白、注释和 doctype 之后，不改变文档模式；同一个脚本在页面里运行时不注册 SW，而是替换 `window.WebSocket`。同源 URL（即 Portal 文档自己的服务器，含 `/__portal__/<box>/<端口>/…` 形式和相对路径）改走 box：shim 把一个 MessagePort 发给 SW，SW 找到拥有者后把端口转交，拥有者打开 `box.connect` 并把 `readable`/`writable` 转移给文档，之后 SW 不再参与；握手带 `Origin` 和 `document.cookie`。其他 URL 交给浏览器原生的 WebSocket，`instanceof WebSocket` 对两者都成立。文档在用连接期间持有一个 Web Lock（名字随请求交给拥有者，拥有者也去申请它）：WebSocket 关闭或文档消失（iframe 被移除、导航离开）时浏览器释放锁，拥有者随即关闭连接。MessagePort 的关闭和 `pagehide` 都不可靠（实测 Chromium 里被移除的 iframe 的连接不会因此关闭），所以用锁。CSP 头里有 nonce 时插入的脚本带上同一个 nonce。

shim 不覆盖的情况：文档创建的 Worker（里面仍是原生 WebSocket）；不是 HTML 的入口（SVG、PDF、经 `fetch` 取回再写入的 HTML、`srcdoc`、`about:blank` 和 `document.write` 出来的文档）；CSP 既不允许本源脚本也没有 nonce 的页面；在 shim 运行前保存了 `WebSocket` 引用的代码不存在（shim 是文档的第一个脚本）。HttpOnly cookie 和服务器经 Portal 设置的 cookie 不会出现在握手里（SW 构造的响应不能设置 cookie，这是 Portal 原有的限制）。

**测试服务器**：toolbox 的 `httpd` 除静态文件外提供 `/_stream`（chunked，可调块数、间隔、大小）、`/_events`（SSE，读到关闭为止）、`/_bytes`（带 Content-Length 的大下载）、`/_ws`（WebSocket 回显，另有 `/ping`、`/frag`、`/close`、`/bye` 几个测试命令），`delay=` 参数模拟长轮询；这些端点各由一个 fork 出的子进程服务，日志里记下连接是正常结束还是被客户端断开。`httpd` 忽略 SIGPIPE，客户端断开不再杀死服务器。测试：`tests/integration/portal.test.ts`（Node，含用内核套接字写的异常服务器）、`tests/unit/portal.test.ts`（shim 插入位置）、`tests/e2e/steps/40-portal-streams.mjs`（Chromium）。

## 默认系统与持久化覆盖层

**镜像里的系统**（`tools/mkrootfs.mjs`，`npm run build` 写出 `demo/rootfs.h5img`）随 `demo/apps` 里有什么而定：

- 每个镜像都有 `/bin/toolbox`。没有 BusyBox 时 toolbox 就是整个用户态：`/bin/<applet> -> toolbox`，与以前相同，新克隆的仓库照样能构建、启动、通过全部测试。
- 有 BusyBox 时：二进制在 `/bin/busybox`；构建时在 Node 里起一个内核运行 `busybox --list-full`（约 0.3 秒），得到每个 applet 及其目录，不保存列表副本；每个 applet 像 `busybox --install -s` 那样成为 `/bin`、`/sbin`、`/usr/bin`、`/usr/sbin` 下指向 `/bin/busybox` 的符号链接（1.36.1 共 350 个），`/bin/sh` 是 ash。toolbox 只保留自己的名字，它的命令用 `/bin/toolbox httpd …` 调用。
- 其余程序装到 `/usr/bin/<名字>`；另有 `/usr/bin/busybox -> /bin/busybox`，所以每个可选程序都能在 `/usr/bin` 找到。
- bash：`/bin/bash -> /usr/bin/bash`、`/etc/bash.bashrc`（提示符等）、`/root/.bashrc`（只转读 bash.bashrc：本仓库编译的 bash 没有定义 `SYS_BASHRC`，交互式非登录 shell 只读 `~/.bashrc`）。
- git：`/usr/libexec/git-core/git-{upload-pack,receive-pack,upload-archive} -> /usr/bin/git` 和空的 `/usr/share/git-core/templates`，即 `tools/toolchain/build-git.sh` 开头说的最小布局；`/bin/sh` 是 BusyBox，所以 `"$@"` 能正确传递。
- 登录文件：`/etc/profile`（含 sbin 的 PATH、`PAGER=less`、`umask 022`、彩色提示符 `root@h5box:~# `、bash 登录时转读 bash.bashrc、`/etc/profile.d/*.sh`）；`/etc/shells` 按实际有的 shell 生成。`/etc/motd` 与演示页的快捷命令随配置变化（BusyBox 时是 `httpd -fvv -p 8080 -h /srv/www &` 和 `wget -qO- localhost:8080`）。`/etc/passwd`、`hosts` 等仍由内核在启动时生成。

**谁从它启动**：演示页的终端运行登录 shell：有 BusyBox 时是 `/bin/sh -l`（ash），带 `?shell=bash` 时是 `/bin/bash -l`，否则是 toolbox 的 `sh`（它不接受选项）。`h5box --rootfs demo/rootfs.h5img` 只用这个镜像启动（不再预装 toolbox），没有命令时同样进入登录 shell。集成测试用 `tests/integration/helpers.ts` 的 `bootRootfs()`（`apps: false` 得到只有 toolbox 的镜像），原有的 `boot()` 行为不变。

**下载量**：BusyBox 成为 shell 后，冷启动要下载它：3 个请求共约 845 KiB（原来 2 个请求约 78 KiB），刷新后仍只有一个 304。`/bin/busybox`、`/bin/toolbox` 与 `/etc` 在内容流里相邻，shell 和登录文件落在同一段连续的块里。

**持久化覆盖层**（`src/kernel/persist.ts`）：

- 下层是启用持久化那一刻文件系统里已有的一切：内核生成的基础系统和已挂载的镜像（`boot()` 先挂镜像、再启用持久化、再恢复）。按路径记下每一项的 inode 及其 mode、mtime、size。每次启动都会先重建出同样的下层。
- 同步时遍历持久化的树：与下层同一路径上是同一个 inode 且属性未变的项跳过；启用之后才挂载的镜像里，位置没变（父目录也在原位）且未改的项也跳过；其余的与上次保存的状态比较，变了才写。下层有、现在没有的路径记一条 whiteout（`kind: 'whiteout'`）；父目录也不在、或已不是目录时不记，由父目录那一条覆盖。
- 恢复时记录按路径长度排序。每条记录先移走新系统在该路径上的东西（目录仍是目录、文件仍是单链接文件时除外，文件原地改写，不动父目录的时间），whiteout 只做删除；目录的时间最后统一设置，所以恢复后马上同步不会写任何东西。
- 于是删除、改名（旧路径一条 whiteout、新路径一条普通记录）、文件、目录、符号链接之间的类型变化、删掉目录再建一个同名目录，都能跨重启保留。
- `persist: ['/']` 持久化整棵树，只存与下层的差异：跳过其他挂载（`/dev`、`/proc`、tmpfs、bind）和 `/tmp`、`/run`（`VOLATILE_PATHS`；显式列为根时照常保存），嵌套的根合并成一个。没动过的系统同步出 0 条记录，也不加载任何镜像文件。在 Node 里测得：带 BusyBox 的演示系统一次同步约 0.5 ms，再加一个一万个文件的镜像约 10 ms，启用时记下层分别约 1 ms 和 9 ms。演示页用的是 `['/']`。
- `boot()` 的默认仍是 `/root`、`/home`：嵌入方会发布新镜像，整树覆盖层会让用户碰过或删掉的系统文件一直盖住新版本，而这里没有包管理器来调和；家目录就像容器的数据卷，最符合“镜像 + 用户数据”的预期。演示页的镜像和页面一起发布，访客可以清除站点数据重来，所以选择整树，让它表现得像一台机器。
- 存储格式向后兼容：旧数据库没有 whiteout，照常加载。

**限制**：属主不保存；硬链接恢复成各自独立的文件；镜像更新后记录仍按路径套上去，新镜像已没有的路径上的 whiteout 在下次同步时丢弃，用户改过的文件会盖住新镜像的版本；启用之后才挂载的镜像，其中的删除不会被记住（下次启动再挂载时它会放回来）。

- 本仓库尚未选择开源许可证。构建工具依赖 Binaryen、esbuild、TypeScript；演示页面使用 xterm.js。

## 出站网络

box 里的程序（curl、git，BusyBox 的 `wget`、`nc`、`telnet`、`nslookup`）不改代码就能连外部主机、解析域名。浏览器开不了 TCP，所以内核不直接联网，而是把连接交给创建内核时给定的**网络后端**（`src/kernel/net/backend.ts`：按主机名或地址加端口建 TCP 连接，带双向的量控）。三种实现：

- **Wisp 客户端**（`src/kernel/net/wisp.ts`，浏览器和 Node 通用）：线上协议是 [Wisp](https://github.com/MercuryWorkshop/wisp-protocol) v1.2，内核的全部 TCP 连接复用一个 WebSocket。照规范自己实现（报文很小）；`@mercuryworkshop/wisp-js` 是 LGPL，不进内核产物。能对接任何符合 v1 的服务器。
- **直连**（`src/node/net.ts`，Node 宿主）：`node:net` 建连接、`node:dns` 解析名字，按同一套目的地策略过滤，命令行和测试不用网关也能联网。
- **无**：默认，与以前一样，只有 box 自己的地址可达，`connect()` 到别处返回 `ENETUNREACH`。

**地址**（沿用 QEMU 用户态网络的布局，`addr.ts`）：box 是 10.0.2.15；10.0.2.2 是后端所在的机器，连它等于连那台机器的 127.0.0.1（网关默认拒绝回环）；10.0.2.3 是 box 的 DNS 服务器。回环和 box 自己的地址留在 box 内。只有 IPv4：AF_INET6 连外部返回 `ENETUNREACH`，AAAA 查询回答空记录。不支持外部 UDP 和 ICMP（`ping` 不可用）；UDP 只能发往 10.0.2.3:53。

**名字在 box 外解析**（`dns.ts`）：Wisp 服务器自己解析 CONNECT 里的主机名，所以 DNS 服务器不查名字，而是给每个名字分配一个替身地址（198.18.0.0/15，保留给基准测试、不会被路由），A 查询回答它；`connect()` 到替身地址时内核把它换回名字发出去，字面地址原样发出。PTR 查询返回对应的名字，AAAA 回答空，其他类型 `NOTIMP`，`localhost` 按 RFC 6761 答 127.0.0.1，字面地址答它自己。这样对禁止 UDP 或禁止直接用地址的 Wisp 服务器也能用，服务器上按主机名的过滤照样有效；直连后端走同一条路。代价：不存在的名字要到连接时才失败；替身地址只在本内核里有意义，约 13 万个用完后按最近最少使用复用。有后端时 `/etc/resolv.conf` 写 `nameserver 10.0.2.3`。UDP 和 TCP 的 53 端口都能用，UDP 回答超过 512 字节截断并置 TC。报文编解码自己写：现成的库依赖 Node 的 Buffer。

**套接字语义**（`socket.ts`、`outbound.ts`）：阻塞 `connect` 等后端答复，可被信号打断（连接在后台继续，SA_RESTART 重启后接着等）；非阻塞返回 `EINPROGRESS`，进行中再调返回 `EALREADY`，完成后 poll/epoll 报可写，`SO_ERROR` 取出错误，再调一次 `connect` 报告一次结果，然后是 `EISCONN`。连接被重置时先读完已到的数据，再报一次错误，之后读到 EOF、写得到 `EPIPE`。`getsockname` 给 10.0.2.15 和临时端口，`getpeername` 给程序连的地址（替身地址也一样）；常见选项照收（不生效）。

**Wisp 的限制与应对**：
- 没有“已连接”确认：`connect()` 在 CONNECT 发出后就成功；目标拒绝、不可达等随后作为套接字错误出现（`SO_ERROR`、下一次读）。关闭原因映射：0x41、0x48 → `EPERM`，0x42 → `EHOSTUNREACH`，0x43、0x47 → `ETIMEDOUT`，0x44 → `ECONNREFUSED`，0x02 → 正常结束（EOF），0x01、0x03、0x49 在流有过数据或额度之前算连接失败（`ECONNREFUSED`），之后算 `ECONNRESET`；握手阶段 0x04、0xc0–0xc2 → `EACCES`；WebSocket 连不上 → `ENETUNREACH`，中途断开 → 所有流 `ECONNRESET`，下次连接重开。
- 没有半关闭：`shutdown(SHUT_WR)` 只在 box 内生效（之后写得到 `EPIPE`），对端收不到 FIN，靠对端 EOF 才回应的协议不能用。
- CLOSE 会丢掉服务器还没写出的数据：box 关闭套接字时，若最近写过数据，CLOSE 推迟到最后一次写之后 1 秒再发。
- 只有客户端到服务器方向有量控：按 CONTINUE 给的额度（以报文个数计，每个 DATA 至多 32 KiB）发送，额度用完写者阻塞或得到 `EAGAIN`。服务器到客户端方向，box 没读走的数据按流暂存（每流先放进 256 KiB 的接收缓冲）；有 `WebSocketStream`（Chromium）时，各流暂存合计超过 4 MiB 就停止读 WebSocket，读走一半后再继续，内存有界，代价是所有流一起等最慢的读者；只有普通 `WebSocket`（Node、Firefox、Safari）时无法反压，暂存没有上限。
- 不用 Wisp v2（INFO、扩展、密码认证）：客户端不发 `Sec-WebSocket-Protocol`，即请求 v1；认证用协议建议的 URL 路径前缀。

**直连后端**的流控是真实的：每流最多投递 256 KiB 未读数据，超出就暂停 socket；写缓冲不超过 256 KiB。它能报告连接成功与否，错误码直接来自操作系统（`ECONNREFUSED`、`ETIMEDOUT` 等），名字解析失败为 `EHOSTUNREACH`。

**网关**（`gateway/`）：`@mercuryworkshop/wisp-js` 的服务端（LGPL-3.0，只是网关的依赖）外加默认安全的检查：
- 令牌是 URL 路径前缀（`ws://主机:端口/<令牌>/`，常数时间比较），路径不对在 WebSocket 建立前就以 404 拒绝（也就没有 wsproxy 端点）；命令行未给令牌时生成随机令牌，打印含令牌的 URL。
- 带 `Origin` 头的请求只接受白名单里的来源（默认一个也不接受）；不带的（非浏览器）只需令牌。
- 目的地：wisp-js 先解析名字，检查解析出的地址（回环、私有、链路本地、CGNAT、保留、组播等），再连这个地址，不再解析，所以指向私有地址的公网名字同样被拒（0x48）。网关自己的目的地套接字再用 `src/node/netpolicy.ts` 查一次，补上库的列表漏掉的 NAT64、IPv4 转换地址等（这时报 0x03），并加连接超时（30 秒）和空闲超时。`--allow-private` 放开私有类（测试要连回环）。可选端口白名单 `--ports`。UDP 关闭。
- 限制：同时打开的 WebSocket 总数（256）和每个客户端地址的数目（16），每个 WebSocket 的流数（64），WebSocket 和连接空闲 10 分钟关闭（不发保活 ping）。
- wisp-js 的已知问题与处理：流数上限少算一个（已加一）；它自带的 TCP 套接字在对端关闭时会清空尚未转发的数据（已用自己的套接字类代替）；连接失败一律报 0x03，对端重置也报 0x02（box 里看到的是 EOF）。它的设置是进程级的，一个进程只能跑一种配置的网关。

**API**：浏览器 `boot({ network: { wisp: 'wss://主机/令牌/' } })`（相对 URL 按页面解析）；Node `createKernel({ network })`，`network` 可以是 `{ wisp }`、`'direct'`、`{ direct: true, allowPrivate, ports, lookup }` 或任何 `NetBackend`；命令行 `h5box --net direct [--net-allow-private]` 或 `h5box --net wss://主机/令牌/`；网关 `node gateway/main.ts --origin https://… [--allow-private] [--ports 80,443]`；演示页加 `?net=<网关 URL，含令牌>` 就给 box 接上网络。内核停止时关闭后端的 WebSocket。

**测试**：`tests/unit/wisp.test.ts`（客户端对手工报文：握手、额度、关闭原因、多流交错、接收窗口、延迟 CLOSE、重连、`WebSocketStream` 停读）、`tests/unit/gateway.test.ts`（令牌路径、来源、策略、解析后检查、流数与连接数、空闲）、`tests/unit/netpolicy.test.ts`、`tests/unit/dns.test.ts`；`tests/integration/outnet.test.ts` 分别经进程内 wisp-js 网关和直连后端跑 `tests/programs/outnet.c`（阻塞与非阻塞连接、双向大流量、背压、本地半关闭、重置、错误码、手工 DNS 查询与按名字连接），有 BusyBox 时跑 `wget`、`nc`、`nslookup`；`tests/integration/outnet-http.test.ts` 让 box 里的 curl 和 git 经两种后端跑 `http-cases.ts` 的全部用例，服务器在另一个 box 里，端口桥接到本机回环（`http-box.ts` 的 `outsideServers`）；浏览器步骤 `tests/e2e/steps/40-outbound.mjs` 另起一个连 Wisp 网关的 box，两类检查都做。

**限制**：见上面 Wisp 的各条；没有外部 UDP、ICMP、IPv6；`SO_RCVTIMEO`/`SO_SNDTIMEO`、`SO_LINGER` 只记录不生效；`/proc/net` 不显示 eth0 和默认路由；外部主机不能主动连进 box（那是 Portal 的事）。

## 公网 Portal 与中继

Portal 原本只在拥有 box 的页面里可达（SW 同源转发、`box.fetch`、`box.connect`、`box.webSocket`）。**中继**（`relay/`，任何人都可以部署）给端口一个谁都能打开的公网地址：页面显式分享一个端口，访客打开 `https://<id>.<中继域名>/`，连接经中继和页面送进 box。

**线上协议**（`src/portal/tunnel.ts`）。页面对中继保持一个 WebSocket（每个中继一个，承载这个 box 在该中继上的全部分享）。二进制消息是 Wisp v1 报文（编解码在 `src/shared/wisp.ts`，内核的 Wisp 客户端也用它），角色反过来：中继接受访客连接，为每个连接开一个流（CONNECT，host 字段是分享的 id，port 是 box 里的端口）；页面把流接到 box 的那个端口（`connectPort` 等流接口，与 `box.connect` 相同）。两端都是 h5box 自己的，所以与 Wisp 有三处不同：
- **双向额度**：两边一开始都在流 0 上发 CONTINUE（每个新流的初始额度，16 个包），之后接收方等发送方用完全部额度、且收到的都已交出去，再发 CONTINUE(流, 16)；发送方的额度设为该值（Wisp 的“剩余缓冲”语义）。只在对方用完时补额度，才不会把在途的包算错：接收方任何时候最多攒一份额度（16 × 32 KiB = 512 KiB），多了算协议错误。没有额度就不从端点读，所以哪一边读得慢，另一边的写者就停下，页面、内核、中继都没有无界缓冲。代价是每个流每个往返最多 512 KiB（页面到中继往返 50 ms 时约 10 MB/s）。
- **半关闭**：空的 DATA 表示这个方向结束（相当于 FIN，不占额度）；两个方向都结束并交付后，两边各自忘掉这个流，不发 CLOSE。
- **CLOSE 立即中止**整个流（双向、丢弃排队的数据），原因码沿用 Wisp。违反协议（坏报文、超额度、未知类型、对不接受连接的一方发 CONNECT）关闭整个 WebSocket。

文本消息是 JSON 控制消息：页面发 `{type:'share', secret, port}`，中继回 `{type:'shared', id, url}` 或 `{type:'refused', id, reason}`；`unshare` 撤销；同一 id 被另一个连接认领时中继给原连接发 `unshared`；页面每 30 秒发 `ping`，75 秒听不到中继任何消息就断开重连。中继每 30 秒发 WebSocket ping，没回 pong 的页面被断开。

**id 与重连**：id = SHA-256(“h5box share id” + 密钥) 的前 160 位，32 个小写 base32 字符（一个 DNS 标签）。只有持有密钥的页面能算出并认领这个 id；WebSocket 断开后页面按 1、2、4…30 秒退避重连，用同一密钥重新注册，URL 不变；中继发现同一 id 由另一个连接注册时转给新连接（重新加载的页面、或中继还没察觉旧连接已断）。发给中继的不是分享的密钥本身，而是以它为键对中继主机名做的 HMAC-SHA-256，所以同一个密钥用在两个中继上，一个中继也冒领不了另一个中继上的 URL。

**API**：`const share = await box.share(port, { relay: 'wss://中继/令牌/', secret? })`，得到 `{ port, url, secret, state, onStatus(listener), close() }`；`state` 是 `online`、`offline`（连接断了、正在重连）或 `closed`（`close()`，或被另一个持有同一密钥的页面认领）。不给 `secret` 时随机生成，`share.secret` 可以保存下来，下次（比如重新加载后）传入就得到同一个 URL；至少 22 个字符。端口没有服务器监听时分享照样存在，访客得到 502。Node 里 `bootH5Box()` 得到的 `box.share` 完全相同（用 Node 22 自带的 WebSocket）。`box.shutdown()` 关闭全部分享。演示页加 `?relay=<中继 URL，含令牌>` 后每个 Portal 旁边有 share 按钮，分享后显示公网 URL，再按一次停止；不带参数时与以前一样。

**中继**（`relay/server.ts`，命令行 `relay/main.ts`）只监听一个端口。每个连接先读第一个请求的头（最多 16 KiB、10 秒），按 Host 路由：`<id>.<域名>` 是分享，头和之后的所有字节原样经隧道双向转发，keep-alive、chunked、流式响应、SSE、WebSocket 升级都不需要中继理解；未知 id 回 404。其他 Host 是控制端点：`/<令牌>/` 上的 WebSocket，检查与网关相同（路径令牌常数时间比较、浏览器 Origin 白名单、总数与每地址连接数，代码在 `src/node/guard.ts`，网关和中继共用），其余请求 404。坏请求 400，头太大 431，超时 408，超限 503；box 拒绝连接或页面断开时，若还没给访客回过任何字节，回 502 并说明原因，否则直接断开。访客连接断了（重置、空闲超时）而流正在等额度时，中继主动中止这个流，页面随即关掉 box 里的连接。中继自己从不发起连接，不是代理。日志只记 id 的前 6 个字符，令牌只在启动时打印一次。

**默认限制**：页面连接 256 个、每地址 16 个；每个页面连接 8 个分享；访客连接共 512 个（含还在发请求头的），每个分享 64 个；访客连接空闲 10 分钟关闭；WebSocket 消息最大 32 KiB + 5 字节；页面侧每个隧道最多 256 个流。中继内存上界约为每个访客连接 64 KiB（预读）+ 512 KiB（待写），默认上限下最坏约 300 MiB，小机器调低 `--max-connections`。

**安全属性**：
- 分享必须显式发起，一个端口一个分享；页面只把流接到自己分享的端口，中继（哪怕不可信）也连不到 box 里别的端口（CONNECT 的 id 或端口不符一律以 0x41 拒绝）。中继返回的 URL 必须是 http: 或 https:。
- 每个分享是独立的源：浏览器的同源策略把分享彼此隔开，也把它们和中继的控制端点隔开；访客浏览器里的 cookie、localStorage、Service Worker 都按分享分开（这是 SW Portal 做不到的，box 里的服务器设置的 cookie 也照常生效）。
- 令牌（URL 路径前缀）防止陌生人用你的中继发布内容；浏览器只接受白名单里的来源；不带 Origin 的客户端（Node）只需令牌。
- box 看到的访客地址都是 10.0.2.2（宿主），中继不添加 `X-Forwarded-For`（它不改写请求）。

**部署**：
- 用一个**专用域名**（不要用主站的域名或其子域）：`relay.example` 和 `*.relay.example` 都解析到中继。分享的内容由任何持令牌的人决定，钓鱼、恶意内容都会挂在这个域名下，运营者要为此负责（滥用处理、令牌只给可信的人、Origin 白名单）。
- **cookie 与公共后缀列表**：在列表收录之前，`<id>.relay.example` 上的页面可以设置 `Domain=relay.example` 的 cookie，它会发给所有其他分享（cookie 注入、会话固定），所有分享也同属一个“站点”（SameSite 挡不住分享之间的请求）。正式部署应把域名提交到 Public Suffix List 的私有段（github.io、ngrok 等的做法）；同源策略本身不受影响。
- **TLS 二选一**：一是中继直接提供（`--tls-cert`、`--tls-key`，证书覆盖 `relay.example` 和 `*.relay.example`，通配证书要用 DNS-01 验证申请），ALPN 只协商 http/1.1，因为 HTTP/2 会让浏览器把证书覆盖的多个分享合并到一条连接上，而中继按连接路由；二是放在 TLS 代理后面，代理必须按 TCP 转发（每个客户端连接对应一条上游连接，如 HAProxy `mode tcp`、nginx `stream`、云负载均衡的 TCP 监听），或用 HTTP 反向代理但关闭上游 keep-alive（连接池会把不同分享的请求塞进同一条上游连接）并关闭响应缓冲。代理后面所有页面是同一个地址，要调大 `--max-per-client`；`--public-url https://relay.example` 告诉中继对外的地址。
- **没有路径模式**（`https://relay.example/<id>/`）：那样所有分享同源，任何一个分享的脚本都能读其他分享的内容、cookie 和存储，还能注册作用域覆盖别人的 Service Worker，而且 box 里的服务器大多假设自己在根路径。所以只做子域名模式。
- 本地试用：`node relay/main.ts --origin http://127.0.0.1:8080`，打印控制 URL；Chromium 把 `*.localhost` 解析到回环，分享地址 `http://<id>.localhost:8091/` 直接可用。

**测试**：`tests/unit/tunnel.test.ts`（内存里的两端：双向流与半关闭、双向额度、中止与拒绝、协议错误、id）、`tests/unit/relay.test.ts`（按 Host 路由、控制端点的令牌/来源/连接数、分享数与每分享连接数、坏请求与超大请求、认领与重连、两侧慢读者、中途断开的 WebSocket 和访客、心跳、TLS 与 ALPN）、`tests/unit/share.test.ts`（页面侧对真中继和恶意中继：URL 与密钥、只连分享的端口、502、拒绝与连不上、被认领、断线重连保持 URL）；`tests/integration/share.test.ts`（真内核：toolbox httpd 的页面、chunked、SSE、64 MiB 慢读下载、WebSocket 回显，内核套接字上的 POST 服务器，有 BusyBox 时它的 httpd 作为第二个分享，关闭后与未知 id 的 404）；浏览器步骤 `tests/e2e/steps/45-relay.mjs`（演示页 `?relay=` 的 share 按钮，另一个浏览器上下文从分享自己的源加载页面、流式响应和 WebSocket 回显，关闭后 404）。

**限制**：页面必须一直开着（后台标签页的计时器被节流，心跳按最慢每分钟一次设计）；只有 HTTP/1.1；访客连接空闲 10 分钟被断开（暂停很久的下载也算）；box 看不到访客地址；吞吐受每往返 512 KiB 的额度限制；页面关闭后 URL 失效，重新打开并传入同一 `secret` 才恢复。

## 信号送达不做系统调用的线程

以前 handler 只在线程进入内核（从系统调用返回）时运行，进程停止也只在那里生效：不做系统调用的循环收不到被捕获的信号（Lua 的 `while true do end` 不理 ^C），^Z 停不下它，定时器在它里面不响。现在每个循环头都检查一次。

**检查**（`tools/prepare-wasm.mjs`，加在 Asyncify 之后）。每个循环 `(loop $L body)` 改写成：

```
(loop $outer                                   ;; 原来的节点
  (block $done (result T)
    (block $poll
      (br $done (loop $L                       ;; body 里的跳转仍然指向 $L
        (br_if $poll (i32.atomic.load8_u (global.get $signal_word)))
        body)))
    (call $signal_poll)
    (br $outer)))                              ;; 回到 $L 的开头
```

热路径上只有一次全局变量读、一次单字节原子读和一个不跳的分支。取信号的调用放在内层循环之外：循环里只要有调用（哪怕从不执行），V8 就会少把循环里的值留在寄存器里，把检查写成循环体开头的 `if (word) call` 时 BusyBox 的 `sha256sum`、`gzip` 慢 13–18%，一个小解释器循环慢 25–45%。单字节读不需要对齐检查，是最便宜的原子读；原子读保证引擎不会把它提到循环外面。没有跳转指向的循环只执行一次，不加。导入是 `h5box.signal_word`（不可变 i32 全局变量，本线程信号字的地址）和 `h5box.signal_poll`（无参数、无返回值），名字在 `src/wasm/module.ts`。

**信号字**（`src/kernel/sigpoll.ts`）在进程自己的线性内存里：带检查的镜像启动时，内核在它的 mmap 区映射一页，每个线程占一个 4 字节的槽（第一个空槽；一页 1024 个，不够再映射一页），地址经 `StartMessage.signalWord` 交给该线程的实例，不假定固定地址。内核让它等于“本线程有未阻塞的待处理信号，或者进程已停止”，在 `recalcSignals`、停止、继续和每个新实例启动时（spawn、execve、线程、fork 复制内存之后）更新：

- 多线程：每线程一个字，阻塞了某个信号的线程不会因为它反复进内核；进程级信号被别的线程取走后，其余线程的字在它们下一次 `sig_take` 时清零。
- fork：子进程的内存是父进程的副本，这几页的位置随之继承（fork 钩子）；复制之后内核重写子进程的字，因为复制带过来的是父进程的值。
- execve：新内存（新建，或由 MemoryPool 清零过），重新映射。进程退出后内核不再写它的内存，所以回收复用的内存不会被写到。
- 没有检查的程序（没有这两个导入）不映射、不写，行为与以前完全相同；JS 进程之类没有 `signalPoll` 的镜像同样不受影响。

**运行时**（`src/runtime/process.ts`）。`signal_poll` 走从系统调用返回时的同一条路：`deliverSignals()` 用 `sig_take` 取信号、调用 handler、`sig_done`；进程停止时内核不处理它的请求，`sig_take` 一直等到 SIGCONT，^Z、SIGSTOP 因此停得住计算中的线程。handler 里的 `longjmp`/`siglongjmp` 和在系统调用处一样，用 JS 异常穿过 `signal_poll` 回到 `setjmp`（BusyBox ash 的 SIGINT handler 就是这样回到提示符的）。实例正在启动（start 函数）或 Asyncify 正在倒带时不能取信号，而检查之后还会回到循环头：这时运行时把自己的字清零让循环走下去，并记下这件事；下一个导入返回时（倒带总在 fork/setjmp 的导入里结束）照常 `deliverSignals()`，其中的 `sig_take` 让内核把字重新设好。

**预处理**：默认给 `prepare-wasm` 处理的每个二进制都加（包括不需要 Asyncify 的），`--no-signal-poll` 不加；`build-programs.mjs` 编出的自带程序都带检查。幂等：已有 `h5box.signal_poll` 导入就不再加，已经 Asyncify 过的二进制可以原地升级（步骤见 `docs/toolchain.md`）。Binaryen 不认识的指令（如异常处理的 `try_table`）会让这一步报错，这时用 `--no-signal-poll`。

**代价**（Node 22 与 Chromium，4 核机器上同时有别的负载，新旧交替各跑 7 轮取中位数，噪声约 ±5%）：

| 负载 | Node：墙钟 / CPU | Chromium：墙钟 / CPU |
| --- | --- | --- |
| BusyBox `sha256sum` 32 MiB | +2.9% / +10% | +4.8% / −1.5% |
| BusyBox `gzip -c` 32 MiB | +3.5% / +2.0% | +3.7% / +6.4% |
| Lua：3000 万次 `for` 循环 | −0.7% / −2.7% | +7.5% / +1.0% |
| Lua：`fib(32)`，以函数调用为主 | +10.5% / +9.1% | −0.9% / +1.4% |
| bash：5 万次 `while` | +4.6% / +1.0% | +7.4% / +7.2% |
| ash：3000 次 `while` | +6.3% / 0% | +2.6% / +6.5% |
| `git gc`，git 测试的 1000 个文件、50 次提交的仓库 | −0.1% / −2.4% | 未测 |
| `/opt/tests/bench`（系统调用为主） | 在噪声内 | 在噪声内 |

比较的是同一份二进制加检查前后（加检查前的那份经过同样的 Binaryen 读写，体积不变）；CPU 是整个 Node 进程或浏览器各进程的 CPU 时间，含内核 Worker。典型的代价是 0–5%，与噪声同量级。最坏的是解释器的分派循环：每执行一条虚拟机指令都要过一次循环头，Lua 以函数调用为主的代码在 Node 里慢约 10%（单独复测 15 轮，最快一轮 +11%），Chromium 里没有测出来。检查写成循环体开头的 `if` 时，同样的 `sha256sum`、`gzip` 慢 13–18%，所以用上面的结构。代码体积：每个循环约 24 字节，第三方程序 +1.8%（Lua）到 +4.1%（BusyBox），vim +1.9%、git +2.3%、bash +2.9%、curl +3.1%；自带的小程序循环密，+15–22%（toolbox 69.6 KB → 82.0 KB）。预处理多花约 1 秒（git 约 4 秒）。由此默认对所有程序打开：慢几个百分点，换来任何程序都能被 ^C、^Z 和定时器打断；在意这点性能、又不需要在计算中途收信号的程序用 `--no-signal-poll`。

**延迟**：从另一个进程或线程发出信号到计算中的线程进入 handler，Node 里中位数 0.3–0.5 ms、最大 3–9 ms，Chromium 里中位数 0.15–0.7 ms、最大 0.5–7 ms（`tests/programs/spin.c` 每次运行各测 20 次并打印；最大值出现在机器忙的时候）。时间几乎都花在两次跨 Worker 的内核往返上（发送方的 `kill` 和接收方的 `sig_take`），检查本身是纳秒级的。定时器照常：20 ms 的 `setitimer` 10 次共 201–207 ms，`alarm(1)` 1000–1001 ms。

**测试**：`tests/programs/spin.c`（无 libc）在自旋循环里测 handler（并报延迟）、`setitimer` 和 `alarm` 的时间、从 handler `siglongjmp` 出来（带与不带信号掩码）、SIGSTOP/SIGTSTP 停住自旋的子进程和 SIGCONT 恢复（`waitpid(WUNTRACED)`、`WCONTINUED`）、`tgkill` 给自旋的线程而另一个线程在睡、进程级信号由没阻塞它的自旋线程取走、fork 之后和 execve 之后的自旋子进程；`tests/integration/sigpoll.test.ts` 跑它，原地升级 `musl-hello.wasm`（唯一不带检查提交的程序）并运行，在终端上测程序捕获 ^C，有 `demo/apps` 时测 Lua 的 ^C 和 BusyBox ash、bash 的 ^C、^Z、`fg`、`timeout`；浏览器步骤 `tests/e2e/steps/50-signal-poll.mjs` 在演示页的终端上做同样的事。

**限制**：检查只在循环头，不含循环的一长段代码（以及单条耗时的 `memory.copy`、`memory.fill`）执行完才会收到信号，但这样的代码很快就会结束或进入循环。信号字的那页和其他匿名映射一样在程序的地址空间里，程序自己 `munmap` 它或用 `MAP_FIXED` 盖住它时，内核仍会往那里写一个字节。
