# listen-backlog 报告

分支 `task/listen-backlog`（从 `origin/main` 843adff 开）。提交：

| 提交 | 内容 |
| --- | --- |
| `fix:监听队列照 Linux…` | `src/kernel/net/socket.ts`（内核，单独一个提交）、新测试 `tests/integration/listen-backlog.test.ts` |
| `fix:盒里 Node 的连接遇队列满的 EAGAIN…` | `src/nodejs/bindings/stream.ts` 一行，测试加盒里 Node 一例 |
| `docs:写明盒里监听队列的语义` | `docs/architecture.md` |

## 先核实的

- **Rust std 传的 backlog**：本机 rustc 1.97（x86_64-unknown-linux-gnu）编一个同时 `UnixListener::bind`、`TcpListener::bind` 的小程序，
  `strace -e listen` 得 `listen(3, -1)`、`listen(4, 128)`。即 **`UnixListener` 传 -1，`TcpListener` 传 128**（任务书说两个都是 -1，
  TCP 那个不对）。盒里的 Rust（nightly 2026-11-17，`wasm32-wali-linux-musl`，`target_os = "linux"`）走同一个 cfg；
  `tools/toolchain/rust/patches/rust-std-*.patch` 没碰 listen。所以改前受害的是 Rust 写的 **UNIX 域**服务（队列 1），
  Rust 的 TCP 服务原来是 128。
- **盒里收到的值**：`tests/programs/bin/net.wasm` 的导入是 `(import "wali" "SYS_listen" (func (param i32 i32) (result i64)))`，
  i32 到 JS 是有符号数；`SYS_listen: (fd, backlog) => n(K.listen, fd, backlog)` 原样转给 `h[K.listen]`，内核
  `Math.max(1, Math.min(-1 || 1, 4096))` = 1。运行时也核了：新测试 `listen(-1)` 一例在改前的树上输出
  `0 0 0 -111 -111 …`（bind、listen 各 0，第一个连接 0，其余全 `ECONNREFUSED`）。
- **真实 Linux 的行为**（这台容器的内核 6.18，`net.core.somaxconn` = 4096；Python + ctypes 直接调 `listen`/`connect`，
  脚本不入库，内容就是下面各项）：

  | 情形 | Linux |
  | --- | --- |
  | UNIX 域 `listen(-1)`，300 个非阻塞 connect | 全 0 |
  | UNIX 域 `listen(2)`，5 个非阻塞 | `0 0 0 -11 -11` |
  | UNIX 域 `listen(0)`，2 个非阻塞 | `0 -11` |
  | TCP `listen(2)`，4 个非阻塞 | `-115 ×4`；第 4 个在对方 accept 一个之后约 1.0 s 可写，`SO_ERROR` 0 |
  | 阻塞，0.3 s 后对方 accept 一个 | UNIX 域 0.3 s 后 0；TCP 1.0 s 后 0（等 SYN 重传） |
  | 阻塞，0.3 s 后监听者关闭 | UNIX 域 0.3 s 后 -111；TCP 1.0 s 后 -111 |
  | 阻塞，0.3 s 后来信号（处理函数没有 SA_RESTART） | 两种都 -4；再调一次阻塞的 connect，对方 accept 后 0 |
  | `SO_SNDTIMEO` 100 ms | UNIX 域 0.10 s 后 -11，再调一次还是 -11；TCP 0.10 s 后 **-115** |

## 设计

全在 `socket.ts`，等待照现有的 `WaitQueue` / `sleepOn` / `block()`，没有新机制。

1. **取值与判满**：`listen()` 里 `Math.min(backlog >>> 0, SOMAXCONN)`（4096）；`enqueue()` 在队列里的连接**多于** limit 时才拒。
   0 就是能排 1 个（同 Linux 的 `sk_ack_backlog > sk_max_ack_backlog`、`unix_recvq_full`）。对监听中的套接字再 `listen()` 改大，
   叫醒等着的连接（同 `unix_listen`）。
2. **等空位的队列**：监听者上一个按需建的 `roomWait`（第一个要等的连接建它，平时是 null，不给每个套接字多一个对象）。
   叫醒它的：`accept()` 取走一个且队列不再满、`listen()` 改大、监听者关闭（`release()`）。
3. **UNIX 域 connect**（`connectUnix`）：循环里按名字找监听者（每次醒来重新找，同 Linux 的 `restart`）、`enqueue`；满了：
   非阻塞 `EAGAIN`，阻塞的 `block(task, roomWait, SO_SNDTIMEO 的期限)`——超时 `EAGAIN`、信号 `EINTR`（`SYS_connect` 本来在
   `RESTARTABLE` 里，`SA_RESTART` 时运行时自动重调，重调就是重新找、接着等）、监听者关了醒来找不到 → `ECONNREFUSED`。
   等的时候**调用持有套接字**（`ref()`，结束时 `unref()`），同 Linux 的 fdget：别的线程这时 close 了描述符，套接字不会在等待中被释放，
   醒来照样连上再随 `unref()` 关掉（对方读到 EOF）。不持有的话，醒来会把一个已释放的套接字排进队列，accept 到的那头永远读不到 EOF。
   醒来后若别的线程已把它连上或让它监听，回 `EISCONN` / `EINVAL`。
4. **盒里自己连自己的 TCP**（`connectInside`）：满了就把套接字置成 `connecting`（`rx.writers = 1`、`connectPending`），在后台等
   `[监听者的 roomWait, 自己的 changeWait]`，有空位就 `enqueue` 并叫醒 `changeWait`；监听者没了（按地址重新找不到）则
   `SO_ERROR = ECONNREFUSED`、退回 `bound`/`new`、叫醒读者与 poll；套接字关了（`release()` 叫醒 `changeWait`）就退出。
   这样**复用了出站连接现成的那一套**：阻塞的 `waitConnected`（信号打断时连接在后台继续，重调接着等）、非阻塞 `EINPROGRESS`
   → 再调 `EALREADY` → 完成后报一次结果 → `EISCONN`、poll 在 `connecting` 时报 0 / 失败报 `POLLERR`、`SO_ERROR`。
   于是**非阻塞的 TCP 也做了**，没有退回“维持现状”。连上之前的 `send` 照 Linux 的 `sk_stream_wait_connect` 等它（非阻塞 `EAGAIN`），
   `recv` 因 `rx.writers = 1` 等着或 `EAGAIN`（原来在这个状态会读到 EOF）。
5. **宿主连进来**（`connectFromHost`）：看了调用方——
   - `KernelService.hostConnection`（Portal 的 `connectPort`、`httpOpen`）：null 就抛 `ECONNREFUSED`“nothing is listening on port”，
     页面一阵并发请求（例如一页几十个资源）超过程序的 backlog 就有请求失败，报的原因还不对；
   - `backend-kernel.ts` 的 `connectInside` → `fetch.ts` 的 `terminate()`：null 当作“TLS 终结进程没了”，**停掉它再起一个**
     （停的时候它手上的连接也断了）。tlsproxy 用 mbedTLS 的 `mbedtls_net_bind`（backlog 取 `MBEDTLS_NET_LISTEN_BACKLOG`，
     上游是 10，没在本机核源码），每个连接 fork 一次，盒里程序一阵并发 HTTPS 就可能撞上。

   宿主不能阻塞页面，这两个入口又都是同步的（返回编号或连接），改成异步要动对外接口；把宿主的套接字也做成 `connecting` 也不行：
   `HostConnection.shutdown()` 在没连上时会被 `ENOTCONN` 吞掉，服务器永远等不到 EOF。所以取的做法是：**宿主的连接不受程序的
   backlog 限制，队列满了照样排进去，至多 4097 个**（`enqueue` 的 `limit` 传 `SOMAXCONN`）。效果等于 box 外的客户端一直重发 SYN
   直到程序 accept；上限与原来一样每个监听者 4096 级，没有新的无界路径。程序能看出来的差别只有“队列里的连接比 backlog 多”。
6. **盒里 Node**（`src/nodejs/bindings/stream.ts`）：非阻塞 connect 现在可能得 `EAGAIN`（UNIX 域满了）。libuv 的 `uv_pipe_connect2`
   把管道的 connect 错误一律放进 `delayed_error`、在回调里报；绑定原来只把 `ECONNREFUSED` 等几个放进“回调里报”的集合，
   `EAGAIN` 不在就同步返回，`net.connect()` 返回时套接字已经 `destroyed`。把 `-11` 加进那个集合（一行）。

## 验收

### 新测试 `tests/integration/listen-backlog.test.ts`（17 条）

手写 WAT 用 binaryen 汇成小程序（照 `reuse.test.ts`）：服务器绑定、`listen(N)`、自己连 K 个非阻塞的并打印每个结果，之后按终端输入
`a`（accept）、`c`（关监听者）、`q`；客户端阻塞 connect（可选 SIGUSR1 处理函数带不带 `SA_RESTART`、`SO_SNDTIMEO`），打印每次结果。
“在等”由输出不再变化且线程的通道状态是 `ST_REQUEST`（在内核里）判定。每条结束时核对 `kernel.net.sockets` 回到开始时的个数
（没有留下的 Socket），“进程被杀”一条另核监听者的 `roomWait` 里没有等待者（把 `connectInside` 改成不等 `changeWait` 时这条会失败，试过）。

`node --test tests/integration/listen-backlog.test.ts`，改后：`# pass 17  # fail 0`；3 份同时跑、连跑两轮，6/6 全过。

改前（`origin/main` 的工作树放进同一个测试文件；`node.jsexe` 用的是本分支编的，与改前只差 EAGAIN 那一行，改前的内核不回 EAGAIN，不影响）：`# pass 0  # fail 17`，原样摘要：

| # | 测试 | 改前（失败输出） | 改后 |
| --- | --- | --- | --- |
| 1 | UNIX 域 `listen(-1)` 排 300 个 | `+ '0 0 0 -111 -111 … ready\n'` | 300 个全 0 |
| 2 | TCP `listen(-1)` 排 300 个 | `+ '0 0 0 -111 -111 … ready\n'` | 300 个全 0 |
| 3 | UNIX 域 `listen(2)` 5 个、`listen(0)` 2 个 | `+ '0 0 0 0 -111 -111 -111 ready\n'` | `0 0 0 -11 -11`、`0 -11` |
| 4 | TCP `listen(2)` 4 个，第 4 个后来连上 | `+ '0 0 0 0 -111 -111 ready\n'` | `0 0 0 -115`，第 4 次 accept 拿到它 |
| 5 | UNIX 域：满了阻塞等，accept 一个后成功 | `the connect() does not wait; output: "connecting\n-111 \n"` | `0` |
| 6 | UNIX 域：信号打断 `EINTR`，再调等到成功 | `… "connecting\n-111 -111 \n"` | `sig -4 0` |
| 7 | UNIX 域：`SA_RESTART` 接着等 | `… "connecting\n-111 \n"` | `sig 0` |
| 8 | UNIX 域：等着时监听者关闭 | `… "connecting\n-111 -111 \n"` | `-111 -111`（是等过之后的） |
| 9 | UNIX 域：等着的进程被杀，不留等待者，下一个照样等到 | `… "connecting\n-111 \n"` | 过 |
| 10–14 | TCP 的同上五条 | 同上（`-111`） | 同上 |
| 15 | UNIX 域 `SO_SNDTIMEO` 100 ms | `waiting for /connecting\n-11 -11 \n/; output so far: "connecting\n-111 -111 \n"` | `-11 -11`，≥ 190 ms（两次各等 100 ms） |
| 16 | 宿主连满了的端口 | `the host is refused` | 两个都排进去，accept 三次都拿到 |
| 17 | 盒里 Node：UNIX 域满了、TCP 满了 | `+ 'unix: destroyed at once: false\n' + 'unix: ECONNREFUSED connect\n' + 'tcp: ECONNREFUSED\n'` | `unix: destroyed at once: false` / `unix: EAGAIN connect` / `tcp: waiting`，accept 后 `tcp: connected` |

第 17 条只有内核改动、没改绑定时是 `unix: destroyed at once: true`（同步报错，套接字当场被销毁），这就是第二个提交的理由。

### 其余命令

- `npm run typecheck`：通过（无输出）。
- `npm test` 的单元部分 `npm run test:unit`：`# tests 1354  # pass 1353  # fail 0  # skipped 1`。集成部分按回归计划跑了够得着的
  102 个文件（下面），计划外的 36 个没跑。
- `npm run regress -- --plan`：类型检查；单元 14 个文件；集成 102 个文件；Chromium、Firefox 两道浏览器步骤全跑（`socket.ts` 打进 `kernel.worker.js`）。
  云端跑的结果见下一节；**Firefox 一道没跑**（云端容器没有 Firefox，照 testing.md 在工作站跑）。

云端的 `npm run regress -- --lane typecheck,unit,integration` 与 `--lane e2e:chromium`（本分支 da2a989；`demo/apps` 只有这棵树编的
`node.jsexe`、`npm.tar.gz`，没有程序包，`fetch-fixtures` 取过夹具）：

| 道 | 过 | 失败 | 跳过 | 说明 |
| --- | --- | --- | --- | --- |
| typecheck | 1 | 0 | 0 | |
| unit（14 个文件） | 360 | 0 | 0 | |
| integration（102 个文件） | 572 | 2 | 54 | 跳过的都是缺程序包（BusyBox、python3、wordcraft、wgpu 等） |
| e2e:chromium | 173 | 3 | 11 | Chromium 153.0.8010.12 |

失败的 5 条都是云端缺程序包，与本改动无关：

- `nodejs-child-process.test.ts` “inherits blocking stdio pipes across chained child processes”（`1 !== 0`，链上的 `grep` 退出码）、
  `nodejs-misc.test.ts` WebStorage 一条（`Storage is not defined`：webstorage 靠程序包里 Node 原生库的 SQLite）。
  在 `origin/main` 的树上单跑这两个文件，失败的是同样两条（各 `# pass 4  # fail 1`），本分支也是。
- Chromium 的 `60-vite`、`65-vite-react`：`exec: npm: not found`；`77-volumes`：`sh: tar: command not found`。
  镜像构建日志：`demo rootfs: warning: neither busybox.wasm nor bash.wasm: /bin/sh is the toolbox's small shell`。都在连网之前就停了。

与本改动直接相关、在云端**整组跳过、没跑到**的（要程序包，请在工作站跑）：`display.test.ts`、`desktop.test.ts`（宿主的 UNIX 域监听者，
Wayland 与会话总线）、`fetchnet.test.ts`（TLS 终结走 `connectFromHost`）、`nodejs-http2`、`nodejs-tls`、`outnet-http`、`curl`、`git-http`。
跑到了的网络相关文件全过：`net` 3、`listen-backlog` 17、`nodejs-net` 5、`nodejs-http` 4、`nodejs-dgram` 3、`nodejs-dns` 3、
`nodejs-workers` 19、`portal` 11、`outnet` 23（条数）。**Firefox 一道没跑**（云端没有 Firefox）。

### 性能：1000 次本地 UNIX 域连接

盒里一个进程循环 1000 次 `socket → connect → accept → close ×2`（backlog 128，队列从不满），`CLOCK_MONOTONIC` 量整个循环。
`origin/main` 与本分支两棵树轮流各起 10 个内核，每个先丢 3 次预热再量 5 次（共各 50 次）。脚本在 scratchpad，不入库。

| 树 | 50 次中位数 | 各内核的中位数（ms） |
| --- | --- | --- |
| 改前 | 57.8 ms | 52.3 59.5 55.5 55.1 58.8 60.7 50.9 **182.5** 58.5 57.2 |
| 改后 | 55.3 ms | 54.6 55.5 54.4 57.7 **189.1** 49.1 58.9 56.7 50.6 50.2 |

两边各有一个内核整轮慢到 ~185 ms（改前、改后都出现，是这台 4 核容器的抖动，去掉它们是 57.2 / 54.4 ms）。没变慢。
不满时的路径只多了：UNIX 域一层 async 函数、`accept` 一次比较、`send` 一次状态比较。

## 与 Linux 仍不同的（都写进了 architecture.md）

- **TCP 有了空位当即连上**，Linux 要等下一次 SYN 重传（重传在第 1、3、7 秒……；上表实测约 1.0 s）。
- **TCP 一直没空位就一直等**，Linux 重传约 127 秒后 `ETIMEDOUT`。
- **TCP 的 connect 不看 `SO_SNDTIMEO`**（Linux 到时回 `EINPROGRESS`、连接继续）；出站的连接原来也不看，没改。
- 盒里 TCP 非阻塞 connect 队列没满时当场回 0，Linux 对环回也是 `EINPROGRESS`（上表）：原有的差别，没动（任务书要求不满时行为不变）。
- UNIX 域等待中被信号打断：Linux 没设 `SO_SNDTIMEO` 时是 `ERESTARTSYS`（`SA_RESTART` 才重来），设了是 `EINTR`、不重来；盒里一律按
  `SA_RESTART` 决定重来，重来时 `SO_SNDTIMEO` 从头算。
- 正在连（`connecting`）的盒里 TCP 套接字上调 `shutdown()` 得 `ENOTCONN`，Linux 是中止连接、返回 0；出站的连接原来就这样，没改。
- `WaitQueue.wake()` 叫醒全部等着的，Linux 的 `peer_wait` 是独占地叫醒一个；结果一样，多几次空醒。
- 宿主的连接可以超出程序的 backlog（见设计 5），这是有意的。

## 没核实的、拿不准的

- **4096 的上限没跑满**：每个套接字的接收缓冲一建就是 256 KiB，排满 4097 个连接要约 8194 个套接字、2 GiB，测试里不做；
  上限由代码（`Math.min(backlog >>> 0, SOMAXCONN)`）与 Linux 的同一条规则保证。
- tlsproxy 的 backlog 是 10 是凭 mbedTLS 上游的 `MBEDTLS_NET_LISTEN_BACKLOG`，没在本机核源码；fetch 网络在并发 HTTPS 下被重启的
  情形是读代码推出来的，没复现（这次的改动让它不再发生：宿主的连接不会因队列满被拒）。
- `docs/handover.md` 第 3 节“内核的监听队列有两处与 Linux 不同（待修）”、第 11 节“盒里监听队列满时 connect 立刻被拒”两处是主会话的交接，
  我没改，合入时请一并更新。办公程序 `ctl` 连不上就删套接字的返工项，盒里这边的起因（满了立刻被拒）已不存在，但程序自己的做法仍要按返工单改。
- `src/kernel/net/unix-host.ts` 的宿主监听者 `listen(4096)` 现在能排 4097 个（注释写的是 SOMAXCONN，仍对），没改。
