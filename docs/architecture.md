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
- **信号**在系统调用边界递送给 handler；默认动作（终止、停止）由内核直接执行，所以死循环的进程也能被 `SIGKILL`/`^C` 杀掉。
- **文件系统**（`src/kernel/fs/`）：VFS + 内存文件系统 + devfs + procfs。根文件系统由清单描述，文件内容第一次打开时才下载。
- **Portal**（`src/portal/sw.ts`）。Service Worker 拦截 `/__portal__/<box>/<端口>/…`，转给拥有该 box 的页面，页面再对 box 的 TCP 端口发起 HTTP 请求。通过 Portal 加载的文档里用绝对路径引用的资源也会被路由回同一个 Portal。
- **持久化**（`src/kernel/persist.ts`）。定期比较 `/root`、`/home` 与上次保存的状态，把差异写进 IndexedDB，启动时恢复。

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
- `npm run test:e2e`：用 Playwright 在 Chromium 里打开演示页，像用户一样在终端里敲命令，并测试 JS API、Portal（含 iframe）、跨刷新的持久化，以及 worker 脚本每次启动只下载一次。需要本机已安装 Playwright 和 Chromium。如果执行过 `npm run fetch:apps`，还会额外跑 Lua、SQLite、Vim。
- 改了 `userland/` 或 `tests/programs/` 下的 C 代码后，用 `npm run build:programs` 重新编译（需要 clang 和 wasm-ld）。编译产物已提交，所以不改 C 代码就不需要 clang。
- 调试时给内核传 `trace: true` 可以打印每一次系统调用。
- 构建产物默认是压缩过的，并附带 source map；需要可读的输出时用 `node scripts/build.mjs --no-minify`。

## 参考与说明

- BrowserPod：[发布说明](https://labs.leaningtech.com/blog/browserpod-annoucement)、[1.0](https://labs.leaningtech.com/blog/browserpod-10)、[2.0](https://labs.leaningtech.com/blog/browserpod-20)、[架构深入](https://labs.leaningtech.com/blog/browserpod-deep-dive)、[Rust 支持](https://labs.leaningtech.com/blog/browserpod-rust)、[文档](https://browserpod.io/docs/overview)
- WALI：[仓库](https://github.com/arjunr2/WALI)、[规范](https://wasm-thin-kernel-interfaces.github.io/WALI/specification/)
- 本仓库尚未选择开源许可证。构建工具依赖 Binaryen、esbuild、TypeScript；演示页面使用 xterm.js。
