# h5box

**在浏览器标签页里运行的 Linux 兼容内核。** 未经修改的 Linux 程序编译成 WebAssembly 后，可以作为真正的进程在页面里运行：有 `fork`/`execve`、管道、信号、线程、POSIX 文件系统、终端和 TCP 套接字，全部在用户的浏览器里完成，不需要任何服务器端沙箱。

目标是做一个与 [BrowserPod](https://browserpod.io) 功能对等、但完全开源的实现。

一个 **box** 就是一个内核实例，连同它的文件系统、进程和终端；一个页面里可以启动多个。

![演示页面：shell、管道、box 内的 HTTP 服务器以及它的 Portal 预览](docs/demo.png)

## 现在能做什么

| 能力 | 状态 |
| --- | --- |
| 进程：`fork`、`execve`、`wait4`、进程组/会话、`#!` 脚本 | ✅ |
| 线程：`pthread` 所需的线程创建 + futex | ✅ |
| 信号：handler、屏蔽字、默认动作、`EINTR`/`SA_RESTART`、`SIGCHLD`、`SIGPIPE`、定时器 | ✅ |
| `setjmp`/`longjmp`（包括跨 `fork`） | ✅ |
| 文件系统：内存 FS、`/dev`、`/proc`、软/硬链接、权限、挂载点、`mmap` | ✅ |
| 终端：行规程（规范/原始模式、回显、`^C` `^Z` `^D`）、作业控制、窗口大小 | ✅ |
| 网络：box 内的 TCP / UNIX 套接字、`poll`/`select` | ✅ |
| Portal：把 box 里监听的端口暴露成页面可访问的 URL（可放进 iframe） | ✅（同源） |
| 持久化：`/root`、`/home` 跨刷新保留（IndexedDB） | ✅ |
| JS API：`boot` / `run` / 终端 / 文件 / `fetch` / `onPortal` | ✅ |
| 出站网络（访问互联网）、Node.js 引擎、`epoll`、pty | ❌ 见[路线图](#路线图) |

已在 Chromium 中实际跑通的真实程序：**Lua 5.4、SQLite 3.45、Vim**（来自 WALI 项目的预编译二进制，未做任何修改），以及本仓库自带的 shell 和 30 多个核心工具。

## 快速开始

需要 Node.js ≥ 22.18。

```bash
npm install
```

```bash
npm run build
```

```bash
npm run serve
```

打开 <http://localhost:8080/>，你会得到一个交互式 shell。可以试试：

```bash
ls -l /bin
```

```bash
seq 1 20 | grep 1 | sort -r | head -n 3
```

```bash
httpd /srv/www &
```

最后一条命令会在 box 里启动一个 HTTP 服务器，右侧 “Portals” 面板里会出现它的地址和实时预览。

想试真实世界的程序，可以拉取 WALI 项目预编译好的 Lua、SQLite、Vim、Bash（下载后会自动做 asyncify 预处理，放进 `demo/apps/`，不进版本库）：

```bash
npm run fetch:apps
```

```bash
npm run build
```

之后在 shell 里就能直接运行 `lua`、`sqlite3 /root/test.db`、`vim /root/a.txt`。

也可以不用浏览器，直接在本机终端里进入 box：

```bash
node bin/h5box.mjs
```

## 用法

### 浏览器

页面必须是 cross-origin isolated（`SharedArrayBuffer` 的要求），即响应头要带：

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

`dist/` 里的 `h5box.js`、`kernel.worker.js`、`process.worker.js` 要放在同一目录下；`portal.sw.js` 要放在站点根路径（Service Worker 的作用域由它的 URL 决定）。

`process.worker.js` 只会下载一次：每个进程都从它的内存副本（`blob:` URL）启动，所以启动进程不需要再访问网络，也不依赖服务器的缓存配置。如果站点的 Content-Security-Policy 不允许 `blob:` worker，需要在 `worker-src` 里加上 `blob:`，或者给 `boot()` 传 `cacheWorkerScript: false`；后一种情况下每启动一个进程都会请求一次该脚本，应让服务器允许缓存它。

```ts
import { boot } from './dist/h5box.js';

const box = await boot({
  rootfs: '/rootfs/manifest.json', // 根文件系统清单，文件内容按需懒加载
  storageKey: 'my-app',            // 可选：/root 和 /home 跨刷新保留
});

// 终端：接上一个 xterm.js 实例，然后启动 shell
const term = await box.createTerminal(xterm);
const exitCode = await box.run('/bin/sh', [], { terminal: term, cwd: '/root' });

// 不带终端：采集输出
let out = '';
const proc = box.run('/bin/sh', ['-c', 'ls /bin | wc -l'], {
  onStdout: (data) => (out += new TextDecoder().decode(data)),
});
await proc;          // 退出码（被信号杀死时为 128 + 信号号）
await proc.kill();   // 默认 SIGTERM

// 文件
await box.createDirectory('/home/user/project', { recursive: true });
const file = await box.createFile('/home/user/project/main.txt', 'utf-8');
await file.write('hello\n');
await file.close();
const text = await box.readFile('/home/user/project/main.txt', 'utf-8');

// Portal：box 里的服务器 → 页面可以访问的 URL
await box.enablePortals({ serviceWorkerUrl: '/portal.sw.js' }); // 该脚本需放在站点根路径
box.onPortal(({ port, url }) => { iframe.src = url; });
const res = await box.fetch(8080, { path: '/' }); // 也可以不经 Service Worker 直接请求
```

完整示例见 [`demo/main.ts`](demo/main.ts)。

### Node.js

同一套 API 也能在 Node 里用（进程跑在 `worker_threads` 里），测试套件就是这么跑的：

```ts
import { bootH5Box, installFile } from './src/node/index.ts';

const { box, kernel } = bootH5Box();
installFile(kernel, 'userland/bin/toolbox.wasm', '/bin/toolbox');
kernel.symlink('toolbox', '/bin/sh');
const code = await box.run('/bin/sh', ['-c', 'echo hi > /tmp/x; cat /tmp/x']);
```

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

   预处理只在程序用到 `fork` 或 `setjmp` 时才改动二进制（用 Binaryen 的 Asyncify）。注意：编写本仓库时所用的环境装不了 LLVM 21，这条路径本身没有在这里验证过；验证过的是用它产出的二进制（见下一条）。

3. **现成的二进制**：`npm run fetch:apps` 拉取 WALI 项目预编译的 lua、sqlite3、vim、bash。前三个已在 Chromium 里验证；**bash 尚未验证**。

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
- **信号**在系统调用边界递送给 handler；默认动作（终止、停止）由内核直接执行，所以死循环的进程也能被 `SIGKILL`/`^C` 杀掉。
- **文件系统**（`src/kernel/fs/`）：VFS + 内存文件系统 + devfs + procfs。根文件系统由清单描述，文件内容第一次打开时才下载。
- **Portal**（`src/portal/sw.ts`）。Service Worker 拦截 `/__portal__/<box>/<端口>/…`，转给拥有该 box 的页面，页面再对 box 的 TCP 端口发起 HTTP 请求。通过 Portal 加载的文档里用绝对路径引用的资源也会被路由回同一个 Portal。
- **持久化**（`src/kernel/persist.ts`）。定期比较 `/root`、`/home` 与上次保存的状态，把差异写进 IndexedDB，启动时恢复。

## 与 BrowserPod 的对照

BrowserPod 是 Leaning Technologies 的闭源产品（运行时从其 CDN 加载，许可禁止自托管和逆向）。下表按它公开的博客和文档整理；本项目是独立实现，没有使用它的任何代码。

| | BrowserPod | h5box（本仓库） |
| --- | --- | --- |
| 内核 | Wasm 写的内核（CheerpOS），加载进每个 Worker，系统调用是直接函数调用 | TypeScript 内核，独立 Worker，共享内存通道 |
| 用户态 ABI | 自有编译目标 `wasm32-browserpod-linux(-musl)` | WALI 开放规范，上游 LLVM / Rust 工具链 |
| 进程与线程 | 每个进程/线程一个 Worker | 相同 |
| fork | 编译器插桩 + 异常展开 + 内嵌 Wasm 解释器 | Binaryen Asyncify（预处理步骤） |
| 文件系统 | ext2 块设备镜像，按块流式加载，OPFS/IndexedDB 缓存 | 内存 FS + 按文件懒加载 + IndexedDB 持久化 |
| 出站网络 | fetch 网络（受 CORS 限制）/ Edge 网络（付费代理，支持 TCP） | **未实现**，只有 box 内 loopback |
| Portal | 公网随机域名（Cloudflare）+ 本地 | 同源 Service Worker；公网分享需要中继服务，**未实现** |
| Node.js | 有：Node 的 C++ 编译成 Wasm，JS 跑在浏览器自己的引擎上 | **未实现** |
| Shell 与工具 | bash、git、BusyBox、curl 等 | 自带简易 shell 和工具；Lua / SQLite / Vim 已验证 |
| Python / Rust / Go | Rust 已支持，Python 预览，Go 计划中 | **未实现** |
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

下载体积（构建产物已压缩，括号里是 gzip 后的传输大小）：

| 内容 | 体积 |
| --- | --- |
| 运行时的三个脚本 | 149 KiB（52 KiB） |
| 启动到 shell 就绪：再加文件清单和 `toolbox` | 206 KiB（71 KiB） |

根文件系统里的其他文件在第一次打开时才下载。

已知限制：

- **同时存在的进程数约 120 个。** Chromium 每个页面最多允许约 123 个 WebAssembly 内存（每个内存固定占用一大段地址空间，与大小无关）。超过后 `fork`/`execve` 返回 `ENOMEM`，已有进程不受影响。
- **连续快速启动上百个进程会短暂失败。** 已退出进程的内存要等浏览器垃圾回收后才释放，所以进程即使是一个接一个运行的，也会累计到上面的上限：shell 里每条外部命令占两个内存（`fork` 一个，`execve` 一个），一口气执行 60 条以上就可能遇到 `ENOMEM`，约 1 秒后恢复。
- **信号 handler 只在系统调用边界执行。** 纯计算的循环收不到自己安装的 handler（默认动作不受影响，仍能被杀死）。
- **`fork`/`setjmp` 需要预处理。** 没经过 `prepare-wasm` 的二进制调用 `fork` 会得到 `ENOSYS`，`longjmp` 会终止进程；在信号 handler 里 `fork`/`setjmp` 不支持。
- **没有出站网络。** `connect()` 到 box 之外的地址返回 `ENETUNREACH`，也没有 DNS。
- **尚未实现**：`epoll`、`eventfd`、`timerfd`、pty（`/dev/ptmx`）、`inotify`、WASI 程序（加载时明确拒绝）。未实现的系统调用返回 `ENOSYS`。
- Portal 响应是整体缓冲的，不支持流式响应和 WebSocket。
- 只在 Chromium 里验证过，Firefox / Safari 未测试。
- 文件系统在内存里，单个文件上限 2 GiB；持久化是按文件整体保存的。

## 路线图

按优先级排列：

1. **工具链与发行版**：提供带 LLVM ≥ 21 + wali-musl 的构建容器，从源码构建 BusyBox、bash、coreutils、git，产出一份完整的根文件系统。
2. **出站网络**：HTTP 层走页面的 `fetch`；可自托管的 TCP-over-WebSocket 网关；DNS。
3. **更多内核对象**：`epoll`、`eventfd`、`timerfd`、pty，让基于 libuv 的服务器能跑。
4. **Node.js 引擎**：用户的 JS 直接跑在浏览器引擎上，Node 的内部绑定（`fs`、`net`、`child_process`…）实现在本内核的系统调用之上。这是 BrowserPod 的招牌功能，也是工作量最大的一项。
5. **性能**：读写直接拷贝进程内存（内核已经持有它）、进程内快速路径、加载时自动 asyncify 并缓存、退出后复用 Worker。
6. **文件系统**：块设备 / ext2 镜像或 OPFS 后端，覆盖层。
7. **公网 Portal**：反向隧道中继，流式响应，WebSocket。
8. WASI 程序支持；Python、Rust；Firefox / Safari 验证。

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

- `npm test`：33 个单元测试 + 36 个集成测试。集成测试在 Node 里启动真实内核，运行 `tests/programs/` 里的 C 程序（文件系统、进程、信号、setjmp、mmap、线程、套接字）和自带的 shell，包括模拟终端上的交互会话。
- `npm run test:e2e`：用 Playwright 在 Chromium 里打开演示页，像用户一样在终端里敲命令，并测试 JS API、Portal（含 iframe）、跨刷新的持久化，以及 worker 脚本每次启动只下载一次。需要本机已安装 Playwright 和 Chromium。如果执行过 `npm run fetch:apps`，还会额外跑 Lua、SQLite、Vim。
- 改了 `userland/` 或 `tests/programs/` 下的 C 代码后，用 `npm run build:programs` 重新编译（需要 clang 和 wasm-ld）。编译产物已提交，所以不改 C 代码就不需要 clang。
- 调试时给内核传 `trace: true` 可以打印每一次系统调用。
- 构建产物默认是压缩过的，并附带 source map；需要可读的输出时用 `node scripts/build.mjs --no-minify`。

## 目录结构

```
src/
  kernel/      内核：进程、信号、VFS、tty、管道、套接字、内存管理、加载器、持久化
  runtime/     进程 Worker：Wasm 实例化、WALI 适配层、fork/setjmp/exec 的控制流
  shared/      内核与进程共用：系统调用通道、编解码、ABI 常量、errno
  wasm/        Wasm 二进制解析与改写
  api/         对外 API（H5Box、Terminal、Process、文件句柄）
  portal/      Portal 的 Service Worker
  node/        Node 宿主
userland/      自带的 shell 和核心工具（C），以及无 libc 运行时头文件
tests/         单元测试、集成测试、浏览器端到端测试、C 测试程序
tools/         asyncify 预处理、C 程序构建、根文件系统打包、应用下载
demo/          演示页面
```

## 参考与说明

- BrowserPod：[发布说明](https://labs.leaningtech.com/blog/browserpod-annoucement)、[1.0](https://labs.leaningtech.com/blog/browserpod-10)、[2.0](https://labs.leaningtech.com/blog/browserpod-20)、[架构深入](https://labs.leaningtech.com/blog/browserpod-deep-dive)、[Rust 支持](https://labs.leaningtech.com/blog/browserpod-rust)、[文档](https://browserpod.io/docs/overview)
- WALI：[仓库](https://github.com/arjunr2/WALI)、[规范](https://wasm-thin-kernel-interfaces.github.io/WALI/specification/)
- 本仓库尚未选择开源许可证。构建工具依赖 Binaryen、esbuild、TypeScript；演示页面使用 xterm.js。
