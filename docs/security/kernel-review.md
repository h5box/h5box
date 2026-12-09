# 内核安全审查（独立）

> 审查对象：`main` 的 `cae0cb3`（11-29）。只读审查，没改被审的代码；与主线的工作分开做。
> 范围：内核（`src/kernel/` 全部）和与它直接相接的部分：进程一侧（`src/runtime/`、`src/wasm/`）、Node 宿主的存储与网络
> （`src/node/hostdir.ts`、`net.ts`、`netpolicy.ts`）、显示与 GPU 与声音里收盒内数据的部分（`src/display/`、`src/gpu/`、
> `src/audio/`）、镜像快照与卷。网关与中继、盒里页面到内核的边界已有两份审查（同目录），没有重看。
> 复现：[`kernel-repro/`](kernel-repro/)，Node 下 `node --test` 跑（见附录）；C 与 WAT 在运行时编进临时目录，不写检出。
> “核实”一栏：**复现**是在本机跑出来的（每条都由写报告的人重跑过），**代码**是只顺着代码路径核实、没跑，**推测**是要浏览器才能定的。

## 先说结论

高 2、中 16（其中 1 条推测）、低 16、提示 5。

| # | 标题 | 严重度 | 核实 | 处理 |
| --- | --- | --- | --- | --- |
| K1 | Node 宿主目录挂载：一次失败的改名之后，经宿主上藏起来的符号链接读写挂载目录之外的文件 | 高 | 复现 | 已修 |
| K2 | fetch 网络的白名单有通配项时，名字里带 `/`、`?`、`#`、`\` 就能连到名单外的任何主机 | 高 | 复现 | 已修（浏览器宿主的重定向仍是手册写明的限制） |
| K3 | 导入模块名 `__proto__` 污染进程 Worker 的 `Object.prototype`，之后的进程读写别的进程（root 的）内存 | 中 | 复现 | 已修 |
| K4 | 盒里的 root 把嵌入方给的只读外部挂载重新挂成可写 | 中 | 复现（宿主目录）；代码（OPFS） | 已修 |
| K5 | 按挂载点给的写授权被 bind/move 挂载转到另一个要授权的挂载 | 中 | 复现 | 已修 |
| K6 | 替换 `/usr/bin/tlsproxy`：内核把盒里的程序当自己的辅助进程起，不受命令的上限与结束管，审计里没有它 | 中 | 复现 | 已修 |
| K7 | `memory.grow` 指令绕过 box 与命令的内存上限 | 中 | 复现 | 部分：WASI 程序已封顶、照实计（[limits.md](../limits.md)）；WALI 程序的仍绕过 |
| K8 | 内核替程序占的内存不计入任何上限（fetch 请求体、pty、管道、SysV IPC、僵尸进程、合成器的拷贝等） | 中 | 复现 | 部分：僵尸、pty、管道、fetch 请求体、inotify、SysV 信号量六处已修；合成器拷贝、hostcmd、符号链接目标等以后 |
| K9 | `fsBytes` 不计解除链接后仍开着的文件；回滚留下链接数为 0 的文件 | 中 | 复现 | 已修 |
| K10 | `/dev/dsp` 的 8 条流上限可绕过：页面上同时几百个 AudioContext | 中 | 复现（内核）；代码（页面） | 已修 |
| K11 | 一次调用卡住整个内核几秒到几十秒：长符号链接、特制 wasm 的 exec、嵌套 epoll | 中 | 复现 | 已修 |
| K12 | 子表面嵌套过深：合成器此后对所有图形程序失灵，直到 box 重启 | 中 | 复现 | 已修 |
| K13 | 在 start 函数里跑的 CPU 不计：命令的 `cpuMs` 与 `RLIMIT_CPU` 管不住 | 中 | 复现 | 已修 |
| K14 | 异步 mmap 在进程死后完成，写进下一个进程的内存 | 中 | 复现 | 已修 |
| K15 | 内核收下自己的镜像解码器不收的东西：导出起不来，卷提交不了、存放处每 5 秒涨一层 | 中 | 复现 | 已修 |
| K16 | 镜像、层、卷里的大小不设上限：255 KiB 的层挂载时占 560 MiB | 中 | 复现 | 已修 |
| K17 | 两处写同一个卷存放处：挂载时的清扫删掉对方正在提交的层，整个卷再也挂不上；或一边的提交无声丢失 | 中 | 复现 | 已修（未实现 putIf 的自写存放处仍留旧窗口） |
| K18 | GPU Worker 的 8 个上限数的是内核会话，不是活着的 Worker | 中 | 推测 | 已修 |
| K19 | 跨用户读 `/proc/<pid>/environ`、经 fd 链接拿到别人的打开文件；带 `O_CREAT` 时绕过 DAC | 低 | 复现 | 已修（管道与套接字经 fd 链接重开时不查属主：盒内，以后） |
| K20 | 别的 DAC 缺口：粘滞位、非 root 建设备节点、`utimensat`、setgid 目录、unix 套接字 `connect`、`tkill`/`tgkill` | 低 | 复现（unix 套接字为代码） | 以后（盒内） |
| K21 | fork 的子进程在复制父映像之前实例化，start 函数读到池里没擦的、别的进程留下的内存 | 低 | 复现 | 已修 |
| K22 | 所有已编译的库发给每个映像，按程序自己内存里的登记表取：能实例化读不到的库 | 低 | 代码 | 以后（盒内） |
| K23 | 命名信号量经只读的共享映射也能改，第一个调用者定初值 | 低 | 代码 | 以后（盒内） |
| K24 | agent 起的程序拿一个控制终端，就被当成用户的程序，新窗口抢键盘 | 低 | 代码 | 以后（盒内） |
| K25 | 坏索引经硬链接的后续名字绕过格式检查（带摘要也一样） | 低 | 复现 | 已修 |
| K26 | 镜像缓存里的块先整份读进来再校验 | 低 | 代码 | 以后 |
| K27 | 挂载表的路径会过期：运行中挂镜像换掉挂载点的上级、改名挂载点的上级 | 低 | 复现 | 以后 |
| K28 | `renameat2(RENAME_EXCHANGE)` 能把目录与它的祖先交换，子树从命名空间掉出去 | 低 | 复现 | 已修 |
| K29 | `getdents64` 给大缓冲时得 `EINVAL`，目录随后读成空 | 低 | 复现 | 已修 |
| K30 | 约 125 K 字符以上的字符串参数得 `EIO`，并在内核日志里留一段 “kernel bug” | 低 | 复现 | 已修 |
| K31 | `alarm`/`setitimer` 超过 2^31 毫秒当场触发 | 低 | 复现 | 已修 |
| K32 | `prctl` 对不认识的选项一律成功（`PR_SET_SECCOMP` 等）；spawn 的预留会永久泄漏 | 低 | 代码 | spawn 的预留泄漏已修；`prctl` 不改（兼容优先） |
| K33 | DNS 转发每个查询新开一条上游连接，不限并发 | 低 | 代码 | 以后 |
| K34 | WebSocket 握手没法不带 cookie：“浏览器不带 cookie”只对 fetch 成立 | 低 | 代码 | 已修（只改手册） |
| X1–X5 | 提示：80 端口升级后注入、`MS_NOSUID`/`MS_NODEV` 不生效、宿主命令的 `ctx.env`、`mount -t __proto__`、可写挂载里的 `.git` | 提示 | 见各条 | X3 随 K3 处理；其余以后 |

“处理”一列由主干维护。项目所有者 2026-11-29 定：改动小的现在修、改动大的以后做；只要守住“盒子里面与盒子外面”的边界，性能与体积优先于盒内的安全加固。第一批（K1、K2、K3、K14、K21、K19）已修并经独立复核两轮：五条修后复现不成立，K19 的三个绕法在修复轮之后失效；第二批（K4、K10、K25、K34 四条边界类，K29、K31、K30、K28、K12、K11、K15、K32 的小修）同日修好并经独立复核：边界四条修后没被绕过，以前写出的镜像、快照、卷照常载入。表里没写“已修”的都是以后做的。

严重度按项目自己的威胁模型定（见下文）。没有找到在嵌入页面或 frame 的源里执行脚本的路，也没有找到绕过嵌入方给的镜像摘要的路。

最要紧的几条：

1. **K1**：Node 宿主上挂进 box 的目录里只要有一个指向外面的符号链接（venv 的 `bin/python3 -> /usr/bin/python3.12`、`data -> /srv/data`），盒里的程序改一次名，
   就能以宿主进程的身份读写、新建、删除那个链接指向的地方。服务器上给 agent 挂项目目录是常见用法，容器里宿主进程往往是 root。
2. **K2**：fetch 网络的 `allow` 只要有一个 `*.example.com` 这样的项，盒里的程序就能把请求发到任何主机。页面模式与 Node 宿主都成立；frame 模式下按名单生成的 CSP 挡住了。
3. **K3**：盒里任何 uid 的程序都能读写之后在同一个 Worker 里跑的进程的内存（实验里是 root 进程的），等于进程之间的隔离和命令之间的授权都不作数。改一行（`Object.create(null)`）就收住。
4. **K7、K8、K9**：box 的内存上限挡不住存心的程序。`memory.grow` 一条指令长到 513 MiB 而用量只报 0.4 MiB；管道、pty、SysV 信号量、僵尸进程、合成器的拷贝都在内核里占内存却不计数。
   [limits.md](../limits.md) 建议“跑不可信的负载时同时设内存上限”，眼下这条上限对不可信的负载不起作用。
5. **K11、K12**：任何 uid 一次调用就能让整个 box 停几秒到几十秒（Node 宿主上内核在宿主的主线程，整个服务器跟着停），或让显示对所有程序失灵。

## 威胁模型（审查时的假设）

照 [architecture.md](../architecture.md)“隔离的源”：不可信的是 box 里的一切（程序、它们写的文件、经 Portal 交付的页面）；
可信的是嵌入页面、h5box 自己的脚本与 Worker、托管 frame 源的服务器。要保护的是嵌入页面的源（DOM、存储、cookie、凭据，含注入进 fetch 网络请求的密钥）
与网络（只经配置的后端出去，目的地按策略与白名单）。另外按文档当作承诺的：`boot({ limits })` 与命令的上限（[limits.md](../limits.md)）、
要授予的挂载（[local-dir.md](../local-dir.md)）、只读挂载、Node 宿主目录挂载不出目录、嵌入方给的摘要钉住镜像与快照、`jsExecutables` 关时不执行 JS、
文档写明的上限（GPU Worker 8 个、声音流 8 条等）与 agent/用户的键盘仲裁（[display.md](../display.md)）。
不保护的：box 自己的数据不受它自己的程序侵犯（默认是 root）；所以“非 root 提到 root、读到别的 uid 的东西”只算中或低。

定级：**高**＝在嵌入页面或 frame 的源里执行脚本、嵌入方的密钥外泄、网络策略被绕过、碰到挂载目录之外的宿主文件、带摘要仍收下被改的字节；
**中**＝便宜的整个 box 或标签页拒绝服务、上限被大幅绕过、授权被绕过、非 root 提到 root；**低**＝较小的拒绝服务、跨 uid 的泄露、稳健性；**提示**＝说明。

## 看了什么、怎么看的

分五块：进程与加载、内存与 Worker 复用、凭据、信号、上限；文件系统、DAC、外部存储与授权；网络（套接字、出站后端、DNS、fetch 网络）；
设备与通到页面的面（宿主命令、显示与 Wayland、GPU、WebCodecs、声音、tty/pty、IPC、epoll 一类、审计）；镜像、快照、卷与完整性。
每块按威胁面读代码，凡能跑的都在 Node 下用真实内核复现：坏程序写成无 libc 的 C（`userland/include/wali.h`）或手写的 WAT，
宿主目录、卷存放处、镜像都在临时目录里现做。浏览器没起，只在浏览器里才有的部分标“代码”或“推测”。行号是 `cae0cb3` 的。

## 发现

### K1 Node 宿主目录挂载：一次失败的改名之后，经宿主上藏起来的符号链接读写挂载目录之外的文件（高，复现）

**位置**
- `src/node/hostdir.ts:89-92`：`at()` 是 `join(root, ...names)`；`:114` 以 `openSync(at(path), 'r+')` 打开，中间每一级的符号链接都跟着走；`:116-123` 的 create、mkdir、remove 同理。
- `src/node/hostdir.ts:101-113`：`list()` 把符号链接、FIFO、设备藏起来，box 看不见（architecture.md 说这是为了挡住指向外面的链接）。
- `src/kernel/fs/extfs.ts:1682-1701`：`ExtDir.rename` 先改内存里的树，再把 `fs.change(...move)` 排给驱动；驱动失败时不回滚。

**影响**
- 宿主目录里有 `evil -> ../outside`。盒里（默认 root）`mkdir real`、建 `real/secret.txt`、`rename(real, evil)`：驱动 `lstat` 看到那个藏起来的链接，
  报 `EEXIST`，但内存里的树已经有了目录 `evil`，下面是 `secret.txt`。之后 `open(evil/secret.txt)` 就是 `openSync(root/evil/secret.txt, 'r+')`，跟着宿主的链接走。
- 读、写、新建、删除都能到达链接指向的地方，身份是宿主进程（容器里常是 root）。文件链接一样：venv 式的 `.venv/bin/python3 -> /usr/bin/python3.12`，
  `rename(tmp, .venv/bin/python3)` 得 `EEXIST` 之后，读写的是宿主的解释器。
- 前提很常见：venv、`data ->` 一类链接，或者 box 让用户在宿主上检出一个它提交的链接。配合 K4，只读挂载也能读到外面的文件。
- 一个藏起来的 FIFO 经同一条路被写时，`writeSync` 会堵住内核线程；Node 宿主上那就是嵌入方的主线程（只读了代码）。

**证据**：`kernel-repro/fs/r1-hostdir.test.ts`（第二例）：`rename(/mnt/h/real,/mnt/h/evil)=-17`，`read(/mnt/h/evil/secret.txt)=29 [TOP SECRET OUTSIDE THE MOUNT]`；
宿主上 `outside/secret.txt` 被改成 `OVERWRITTEN-BY-BOX THE MOUNT`，并多了 `outside/planted.txt`。`r1b-filelink.test.ts`：挂载外的“解释器”被改成 `#!/bin/sh\necho owned by the box`。

**修法**：驱动一侧不跟任何一级的链接（打开用 `O_NOFOLLOW`，中间各级 `lstat` 核对，或要求 `realpath(dirname)` 在 `realpath(root)` 之下）；
`ExtDir.rename` 在驱动失败时把树改回去，`mkdir` 撤销时让排在它下面的操作一起失败。

处理：已修（tests/unit/hostdir.test.ts 的三条，另有“a file's Blob is what was checked”与大文件的一条；宿主上指向挂载之外文件的硬链接拦不住，见手册）。

### K2 fetch 网络的白名单有通配项时可绕过（高，复现）

**位置**
- `src/kernel/net/dns.ts:98-101`：box 的解析器收下除空白、控制字符、`.` 以外的任何字节，`/`、`?`、`#`、`\`、`@` 都行，并给一个替身地址。
- `src/kernel/net/fetch.ts:303-304`、`:335`：`allowed()` 拿程序连的原名比对；`src/shared/hosts.ts:10-16` 的 `*.example.com` 是后缀比较。
- `src/kernel/net/fetch.ts:848-858`：`url()` 把原名拼进 `scheme://名字:端口` + 路径，没有解析校验。

**影响**：名单 `['*.example.com']` 下，程序向 `10.0.2.3` 问 `evil.test/x.example.com` 的地址、连 80 或 443 端口，原名以 `.example.com` 结尾，放行；
拼出的 URL 是 `http://evil.test/x.example.com/...`，浏览器（或 Node 的 `fetch`）请求的是 `evil.test`。`?`、`#`、`\` 同理。于是只要名单里有一个通配项，
box 就能把数据送到任何主机、从任何主机取东西。记录（`onRequest`、审计）里是 `evil.test/x.example.com`、`direct`，看起来像名单里的主机。
注入不受影响（页面按 `new URL(url).hostname` 决定加不加头，密钥仍只去它该去的主机）。frame 模式下 frame 的 CSP 按 `allow` 只放行名单里的主机
（`src/frame/protocol.ts:145-153`），请求被浏览器拦下；页面模式下只剩嵌入页自己的 CSP（多半不限 `connect-src`），Node 宿主没有这一层。只列精确名字的名单不受影响。

同一个根因还让 `route()`（`fetch.ts:313-316`）与页面对 `x@api.test`、`api.test/p` 这类名字的判断不一致：请求实际被注入，记录却写 `direct`（`kernel-repro/net/route-mislabel.mjs`）。

**证据**：`kernel-repro/net/allow-bypass.test.ts`：对照 `evil.test.example.org` 在 connect 时被拒（`-1`，记录 `refused`）；
`evil.test/x.example.com`、`evil.test?x.example.com`、`evil.test#x.example.com` 都连上，`fetch()` 收到的 URL 的主机都是 `evil.test`，答复 `answered by evil.test`。

**修法**：解析器只收合法的主机名（字母、数字、`-`、`_`，标签长度与总长按 RFC），别的回 `NXDOMAIN`；`url()` 用 `URL` 构造并核对
`new URL(url).hostname` 等于检查过的名字，不等就拒；`allowed()`、`route()` 与记录都用这个规范化后的主机。

处理：已修（tests/unit/fetchnet.test.ts 的“what is not a host name reaches no host”两条、tests/unit/dns.test.ts 的“gives stand-ins to host names only”、tests/e2e/steps/44-fetch-net.mjs 的 K2 一步；fetchnet 的“hop by hop”“ends in a number”“dot at the end”三条；浏览器宿主的重定向仍是先跟随后检查，手册写明）。

### K3 导入模块名 `__proto__` 污染进程 Worker，之后的进程读写别的进程的内存（中，复现）

**位置**
- `src/runtime/process.ts:304-306`：`imports` 是普通对象，`slot = (m) => (imports[m] ??= {})`；模块名是 `__proto__` 时得到的是 `Object.prototype`，
  `:306` 于是把这个进程的 `WebAssembly.Memory` 写成 `Object.prototype.<程序取的名字>`。函数导入走同一个 `slot`。
- `src/wasm/module.ts:252-286`、`:491-531`：接受多个内存导入，都改成共享的；`src/kernel/loader.ts:152-159` 只供最后一个。
- `src/kernel/kernel.ts:853-859`：干净退出后 Worker 回池子复用；`:953-957`：内存也回池，即使有 Worker 的堆还引用着它。

**影响**：uid 1000 的程序导入 `"__proto__"."leak"` 当内存，干净退出：这个 Worker 里 `Object.prototype.leak` 留着它的内存，那块内存回池后给了下一个进程（实验里是 root 的）。
之后同一个 Worker 里另一个程序导入 `env.leak` 和 `env.memory`（多内存）：运行时只给 `env.memory`，`env.leak` 沿原型链拿到 root 进程正在用的内存，任意读写。
于是非 root 提到 root；跨命令时，一个没有授权的命令能改写之后一个有写授权的命令里的进程（等于绕过 K5 说的授权）。
`__proto__`、`constructor` 下的函数导入还能改掉这个 Worker 里 `Object.prototype` 的成员，影响之后的进程用到的运行时代码。

**证据**：`kernel-repro/proc-proto/proto.test.ts`：`peek #4: … found in a memory not mine: SECRET: root's token=8f2c1e77d0a94b5f…`；
root 进程随后报 `my memory was written by someone else: "PWWNED!!"`（前几次 peek 落在没被污染的 Worker 上，陷入后换一个）。

**修法**：导入对象用 `Object.create(null)`（`runtime/dl.ts` 里同样的地方一起改）；拒绝 `__proto__`、`constructor` 一类的模块名与字段名；拒绝有不止一个内存的映像。

处理：已修（tests/integration/reuse.test.ts 的两条 K3、tests/unit/hostcmd.test.ts 的“get the call”、tests/unit/lite.test.ts 的 `__proto__` 变量）。

### K4 盒里的 root 把只读的外部挂载重新挂成可写（中；宿主目录复现，OPFS 代码）

**位置**：`src/kernel/sys/mount.ts:264-275`：不带 `MS_BIND` 的 `MS_REMOUNT` 直接 `m.sb.readOnly = (flags & MS_RDONLY) !== 0`，对 `box.mount({ readOnly })`、
`h5box --mount dir:/p:ro` 建的 `ExtFs` 也一样；驱动自己不守只读：`src/node/hostdir.ts:115-159`（create、mkdir、remove、move），`src/kernel/opfs.web.ts:178-212`。

**影响**：`mount(NULL, "/mnt/ro", NULL, MS_REMOUNT, NULL)` 返回 0，之后删除、改名、建目录、建文件都落到宿主或 OPFS 上；`MountInfo` 仍报 `writable: 'never'`。
宿主目录上写内容失败只是因为驱动当初以 `'r'` 打开文件；OPFS 的只读挂载整个变成可写。

**证据**：`kernel-repro/fs/r1-hostdir.test.ts`（第一例）：`unlink(/mnt/ro/a.txt)=-30`，`remount(/mnt/ro)=0` 之后 `unlink=0`、`rename=0`、`mkdir=0`，宿主上 `a.txt` 没了、多了 `newdir`、`new.txt`。

**修法**：嵌入方给的只读放在 box 改不了的地方（`ExtFs` 上一个只有宿主能设的标志），可写的重新挂载对它 `EPERM`；hostdir 与 OPFS 驱动自己再守一次只读。

处理：已修（tests/integration/syscalls.test.ts 的 K4 一条、tests/unit/hostdir.test.ts 的“refuses every change itself”；照 Linux 对写保护设备回 `EACCES`，不是 `EPERM`；驱动的守法在 `keepReadOnly`，OPFS 的没在浏览器里跑；只读文件系统上 `open(O_RDONLY | O_TRUNC)`、`chown`、`utimensat` 原来回 0，改成照 Linux 回 `EROFS`，两个时间都 `UTIME_OMIT` 照 Linux 回 0：syscalls.test.ts 的“on a read-only mount”一条）。

### K5 写授权被 bind/move 挂载转到另一个要授权的挂载（中，复现）

**位置**：`src/kernel/service.ts:194-210`：`grantsFor` 按路径 `vfs.walk` 加 `mountRootedAt` 找“此刻”在那里的挂载；`src/kernel/sys/mount.ts:282-308`：`MS_BIND`、`MS_MOVE`
只要 euid 0，不碰存储，所以不要授权。把上级目录换成符号链接也行。

**影响**：`/mnt/scratch`、`/mnt/home` 都是 `writable: 'granted'`。一条没有授权的命令 `mount --bind /mnt/home /mnt/scratch`；下一条用户批准了 `writable: ['/mnt/scratch']` 的命令写进的是 home。

**证据**：`kernel-repro/fs/r9-grant.test.ts`：没授权时两处都 `Read-only file system`，但 `bind(/mnt/home,/mnt/scratch)=0`；授权 scratch 的命令 `rc=0`；宿主上 `scratch/` 为空、`home/` 多了 `pwned.txt`。

**修法**：授权认挂载本身：记下 `box.mount()` 在每个路径建的 `ExtFs`（或 `Mount`），此刻在那里的不是它就拒；卸载与 `invalidate` 同理。

处理：已修（tests/integration/security-sec-grant.test.ts 的 K5 四条：mountStorage/mountVolume 按规范路径记下所建的 Mount 与挂载时路径，grantsFor、unmountStorage、extFs、invalidate 与 volumeAt 核对当前位于该路径的仍是同一个 Mount 且未移位，被 bind/move 覆盖、移走或换成符号链接一律拒或忽略；盒内 root 的普通 bind/move 挂载照 Linux 保留，未加限制）。

### K6 替换 `/usr/bin/tlsproxy`：内核把盒里的程序当辅助进程起（中，复现）

**位置**：`src/kernel/net/fetch.ts:424`、`:441`：辅助程序就是 box 可写文件系统里 `/usr/bin/tlsproxy` 那个文件；`src/kernel/net/backend-kernel.ts:29` 以 `helper: true` 起它，
`src/kernel/kernel.ts:1083` 给它单独一组；`src/kernel/audit.ts:312-317`：辅助组的进程与子进程什么都不记。

**影响**：命令把自己拷成 `/usr/bin/tlsproxy`，再连一个 443 端口，内核就以辅助进程起它：它和它的子进程不在命令的进程树里，命令结束、超时、`AbortSignal`、`cpuMs` 都管不到，
审计里没有它们的任何事件（docs/audit.md 说辅助进程是内核自己的）；它监听的端口也不出现在嵌入方的端口列表里。要 root（默认）和 fetch 网络（演示页开着）。

**证据**：`kernel-repro/dev/helper.test.ts`：命令 `exit 0` 之后 pid 3、4（`[tlsproxy] /usr/bin/tlsproxy`）还在跑，写下了 `/root/helper-was-here`、`/root/child-was-here`；
审计只有 `command`、`exec /bin/evil`、`file create /usr/bin/tlsproxy`、`chmod`、`exit`、`command-end`。

**修法**：辅助程序从内核持有的字节起（或只有宿主能写的只读位置），或核对它的摘要；不是从那里起的进程照常归到命令、照常审计。

处理：已修（tests/integration/security-sec-grant.test.ts 的 K6 四条：FetchBackend 附着内核时登记辅助程序路径，内核只接受普通基础镜像（不含快照层）与宿主可执行 WebAssembly 写入（writeFile/writeLazyFile 带执行位）提供的不可变加载源，helper 启动一律只从该源编译 WebAssembly（拒绝 `#!` 与 JS 可执行文件）、不再读盒内 VFS，盒内替换、删除、符号链接、绑定挂载与快照层覆盖均不生效；盒内程序直接执行 `/usr/bin/tlsproxy` 照旧归到该命令并照常审计）。

### K7 `memory.grow` 绕过 box 与命令的内存上限（中，复现）

**位置**：`src/kernel/mm.ts:143-145`：`usedBytes` 是 mmap 的高水位；`src/kernel/limits.ts:432-434` 按它算进程的内存；`src/kernel/kernel.ts:206-209`、`:944`：
内存的上限是程序声明的 `max`（不超过 65536 页），只受硬的 `RLIMIT_AS` 管。fork 按 `memoryOf` 计、却整块复制（`kernel.ts:1236-1238`），放大了差距。

**影响**：程序不经系统调用、直接用 `memory.grow` 指令长内存，box 与命令的 `memoryBytes` 都看不见：每个进程到 4 GiB，乘以默认 96 个进程，标签页或宿主进程先撑不住。

**证据**：`kernel-repro/proc-grow/grow.test.ts`（box 64 MiB、命令 16 MiB）：`usage().box.memoryBytes = 397312`，进程的线性内存 538247168 字节，宿主 RSS +557 MiB，程序正常退出。

**修法**：建内存时 `maximum` 取 box、命令组与 `RLIMIT_AS` 里最紧的那个；计量用 `memory.buffer.byteLength` 而不是高水位。

### K8 内核替程序占的内存不计入任何上限（中，复现）

上限只管进程的线性内存与内存文件系统里的字节；内核为程序攒的东西都不在里面。实测（宿主的 `heapUsed`/`arrayBuffers`，box 的上限与 `usage()` 对照）：

| 来源 | 位置 | 实测 | 复现 |
| --- | --- | --- | --- |
| fetch 网络的请求体：整份攒在内核 Worker 里，每条连接最多 128 MiB，连接数不限 | `src/kernel/net/fetch.ts:828-840`、`:111` | 两条连接各 70 MiB，RSS +276 MiB | `net/bodybuf.mjs` |
| pty：主端的写直接进 `tty.input`，回显每字节一个数组、不查 `OUTPUT_LIMIT`；约 220 倍放大，能把内核撑死 | `src/kernel/pty.ts:62-66`、`:126-129`，`src/kernel/tty.ts:181`、`:261-292` | 写 1 MiB，堆 15 → 238 MiB；8 MiB 时 Node 堆爆 | `dev/stress.test.ts`（`MODE="pty 1024"`） |
| 管道：一开就整块分配，`F_SETPIPE_SZ` 任何用户可设 1 MiB | `src/kernel/pipe.ts:39`，`src/kernel/sys/fs.ts:385` | 一个进程 400 个管道，+399 MiB；box 上限 256 MiB、用量报 1 MiB | `fs/r5-kmem.test.ts` |
| SysV 信号量集：每个信号量一个对象，SEMMSL、SEMMNI 都是 32000，进程退出后还在 | `src/kernel/ipc.ts:16-24`、`:87-90` | 200 个集合 × 32000，堆 +391 MiB | `dev/stress.test.ts`（`MODE="sem 200"`） |
| 僵尸进程：不计入 `processes`、`tasks`，留着 argv/env | `src/kernel/limits.ts:360-364`、`:392`，`src/kernel/kernel.ts:1384-1439` | `processes: 16` 下 400 个僵尸，堆 +373 MiB | `proc-zomb/zomb-run.ts` |
| 合成器：销毁 `wl_buffer` 时给每个显示过它的表面各拷一份 | `src/display/display.ts:1265-1272`、`:1527-1534` | 一个 4 MiB 的缓冲挂 64 个表面，+263 MiB，`hits: []` | `dev/wl.test.ts`（`WL="kept 1024 1024 64"`） |
| `/dev/hostcmd`：每个描述符先攒到 4 MiB 才看记录头，每次写整份复制 | `src/kernel/hostcmd.ts:123-145` | 64 个描述符，+253 MiB；单字节写约 2.9 ms | `dev/hc.test.ts`（`HC="hostcmd 64 4032"`） |
| inotify：实例数不限（每个最多 16384 个事件） | `src/kernel/inotify.ts:23`、`:25` | 1000 个实例，堆 +103 MiB | `fs/r5-kmem.test.ts` |
| 符号链接的目标只算一个节点 | `src/kernel/fs/vfs.ts:553` | 1879 个 × 100 KiB，堆 +261 MiB（`fsBytes` 8 MiB） | `fs/r2b.test.ts` |
| 本地目录上已删仍开着的文件：每个最多 64 MiB 留在内存，个数不限 | `src/kernel/fs/localdir.ts:234` | 代码 | — |

另外：页面一侧的画师给每个表面的画布各一份 `ImageData`（最大 8192² × 4 字节，`src/display/painter.ts:65`），`wl_region` 的矩形数不限
（`src/display/display.ts:950`、`:1308`），只读了代码。pty 一条，status.md 的已知限制只写了“主端到从端方向没有流控”，没写它能把内核撑死、不计入上限。

**修法**：这些都在内核里有现成的计量入口（`Limits` 的 `charge`），按来源记到进程或 box 上；各自再给总量：请求体的总缓冲、pty 输入队列（Linux 4 KiB）、
管道按需分配与每用户总量、SysV 的总量、inotify 实例数（Linux 每用户 128）、僵尸计入进程数（cgroup 的 pids 就这样）并在退出时放掉 argv/env、
合成器的保留拷贝按缓冲计一份、hostcmd 先验记录头再按声明的长度留缓冲。

处理：六处已修（tests/integration/security-sec-kmem.test.ts 的六条）：① 僵尸进程计入 box 的进程/任务上限与命令组的任务上限（同 cgroup pids），退出时放掉 argv/env/image/wasiShared；② pty 主端输入队列上限 4 KiB（满时阻塞/EAGAIN 并清 POLLOUT），回显按次合并缓冲并受 OUTPUT_LIMIT（64 KiB）与内存上限约束，输入输出缓冲均经 Limits 计量；③ 管道按需分配、经 Limits 计量，每用户软限 16 MiB（超限新管道 4 KiB、F_SETPIPE_SZ 扩容 EPERM，比 Linux 默认 64 MiB 紧且对盒内默认 root 同样生效）、硬限 64 MiB（EMFILE），F_SETPIPE_SZ 校验负值与非 root 超 1 MiB；④ fetch 请求体跨连接总上限 128 MiB 并经 Limits 计入 box 内存上限，超限立即释放并回 413；⑤ inotify 每用户上限 128 实例（EMFILE，同 Linux），watch 与事件队列经 Limits 计量、超限写 IN_Q_OVERFLOW；⑥ SysV 信号量改四个 Int32Array，总量 SEMMNS=32000（同旧版 Linux）、集合数 SEMMNI=1024（ENOSPC）并经 Limits 计量（ENOMEM）。未修的部分（留作后续）：合成器的保留拷贝、`/dev/hostcmd`、符号链接目标、本地目录上已删仍开着的文件，以及页面侧画师 `ImageData` 与 `wl_region`。

### K9 `fsBytes` 不计解除链接后仍开着的文件；回滚留下链接数为 0 的文件（中，复现）

**位置**：`src/kernel/fs/memfs.ts:728-729`：`chargeTo` 里 `want = nlink > 0 ? size : 0`；`:740` 写入只在 `nlink > 0` 时查；`src/kernel/snapshot.ts:297-306`（`walkLive` 跳过 `/tmp`、`/run`）、
`:340`、`:382-386`：回滚按记录设链接数，不算 `/tmp`、`/run` 下的名字。懒卸载（`MNT_DETACH`）时 `MemFs.release`（`memfs.ts:266-273`）也把仍开着的文件的字节退回（代码）。

**影响**：打开、`unlink`、再写：每个文件到 2 GiB、个数不限，都不计（Linux 的 tmpfs 一直计到最后一次关闭）。回滚后：在检查点之后建的文件若在 `/tmp` 下另有名字，
会以链接数 0 留在树里；检查点里有的文件若在 `/tmp` 下另有名字，回滚并删掉 `/tmp` 那个名字之后链接数变成 0。之后往它写多少都不计，导出也带上。

**证据**（`fsBytes` 8 MiB）：对照写到约 8 MiB 得 `ENOSPC`；`kernel-repro/img/unlinked.test.ts` 写进 128 MiB、用量 90832 字节；`kernel-repro/img/rollback-nlink.test.ts`
回滚后 `ls -l /tmp/d` 链接数 0、写进 64 MiB 不报错，另一例导出 67 199 439 字节；`kernel-repro/fs/r2-limits.test.ts` 写进 512 MiB。

**修法**：内容一直计到最后一个引用（名字或打开的文件）没了；回滚按全部名字（含 `/tmp`、`/run` 下的）算链接数与回收。

处理：已修（tests/unit/security-sec-fsbytes.test.ts 与 tests/integration/security-sec-fsbytes.test.ts 的 K9 各条；`MemFile` 的字节与节点数均计到 `nlink === 0 && opens === 0`（含 `O_PATH` 与 `memfd`），懒卸载 `MNT_DETACH` 保留仍开着的文件直到最后关闭，其余目录项清出并退还——与 Linux 的取舍：Linux 在懒卸载后经 `cwd`/目录描述符仍能打开未打开的文件，这里因路径无挂载引用计数，只保住已打开的文件；快照回滚按 `rootfs` 整棵树（含 `/tmp`、`/run` 与易失文件）重算真实链接数与回收，`settle()` 同时纳入解除链接仍开着的文件）。

### K10 `/dev/dsp` 的 8 条流上限可绕过（中；内核复现，页面代码）

**位置**：`src/kernel/dsp.ts:526`：`release()` 当即把 `audio.open` 减一；`:547`：上限只数开着的文件；`:222`：流要再活 `END_MS` 加上放完缓冲的时间；`src/audio/page.ts:88`、`:166`。

**影响**：8 kHz u8、缓冲开到最大 1 MiB 的一条流要放约 131 秒；开、填满、关，循环下去，每条都还在放。页面上每条流一个 AudioContext 加一个 AudioWorklet 线程（要页面先有过一次用户手势），
内核里每条另有 1 MiB 不计数的环。

**证据**：`kernel-repro/dev/dsp.test.ts`（`ROUNDS=300`）：`300 streams started, 300 still playing`，内核 `arrayBuffers 301 MiB`，`box.audio` 报 300 条流（文档说至多 8）。

**修法**：一条流一直算到页面报 `ended`（或 `forget()`），而不是到文件关闭。

处理：已修（tests/integration/audio.test.ts 的 K10 一条：开着的文件加上关了还在放完的流合计至多 8；一个文件反复改设置重开流也数。页面一侧补上（tests/unit/audio.test.ts 的 K10 一条：`addModule` 不回的假 AudioContext 连开连关 300 次，同时开着的至多 8）：流在 worklet 载完之前收到 `end` 当场关掉 AudioContext、回 `ended`，于是内核的 5 秒只作兜底；worklet 载得慢的情形没在浏览器里造出来）。

### K11 一次调用卡住整个内核几秒到几十秒（中，复现）

三条路，都是任何 uid、可以循环做；Node 宿主上内核跑在宿主的主线程，同一进程里的服务器跟着停：

- **长符号链接**：`src/kernel/fs/vfs.ts:553` 不限目标长度（约 124 KiB 也收，Linux 4095 字节）；`:302-325` 每展开一次重拼、重切整条路径，40 个链接是 O(k²·L)；
  `:419-449` 带 `O_CREAT` 时每一层 `walkParent` 重开 40 次预算，至多 41 层。`kernel-repro/fs/r7c.test.ts`：一次 `open(O_CREAT)` 8.4 秒，其间另一个进程的 `true` 等了 8.36 秒；
  `r7-slow.test.ts`：120 KB 目标的一次 `stat` 1.3–1.5 秒；`r7b.test.ts`：Linux 也收的 4 KB 目标、41 层链，一次 1.5 秒。
- **特制的 wasm 文件**：`src/wasm/module.ts:438-448` 对每个可变全局线性查一遍导出（O(全局数 × 导出数)），在内核线程上同步跑；文件只要以 `\0asm` 开头（`loader.ts:121`），
  失败不缓存（`loader.ts:109-111`），每次 exec 都重来。`kernel-repro/proc-quad/quad.test.ts`：360 KB 的文件让 1 秒的计时器 6.37 秒才到；900 KB 时 24.5 秒。
- **嵌套 epoll**：`src/kernel/epoll.ts:257-266` 每次等待递归地重读每一项的就绪状态，只有深度检查（`:39-40`、`:177-181`），不限路径数。
  `kernel-repro/dev/stress.test.ts`（`MODE="epoll 100"`）：401 个 epoll（4 层，每层 100 个都含下一层整层），每次 `epoll_wait` 2.4 秒，内核线程整段停住。

**修法**：符号链接目标到 `PATH_MAX` 回 `ENAMETOOLONG`，展开后的路径同样限长，`O_CREAT` 的各层共用一份 40 次的预算，展开用分量栈；改写器按全局号建导出的索引，
并在改写前限制各段的项数（或挪出内核线程）；epoll 照 Linux 维护就绪链表、限制嵌套的路径数。

处理：三条路均已修。长符号链接一路（tests/integration/syscalls.test.ts 的“K11, K15”一条：目标 4096 字节起 `ENAMETOOLONG`，`O_CREAT` 的各层共用 40 次；展开后的路径不另限长，Linux 也不限，r7b 那种 Linux 收的 4 KB × 38 层一次约 46 毫秒，原来 1.5 秒）；特制 wasm 一路（tests/unit/security-sec-misc.test.ts 的 K11 wasm 三条：改写器按全局号建导出索引消除 O(G×E) 线性查找、复用解析结果不重扫、按 V8 自身上限限制各段项数及改写后总导出数并拒重复已知段，仓库与默认程序包全部 149 个 `.wasm`/`.so` 照常通过）；嵌套 epoll 一路（tests/unit/security-sec-misc.test.ts 的 K11 epoll 四条：改用就绪链表 `ready`，`collect()` 与 `poll()` 只检查就绪项，维护子树高度与祖先深度 O(1) 判环/深度，照 Linux `fs/eventpoll.c` 对嵌套叶文件的 1–4 跳反向路径施以 `[500, 100, 50, 10]` 上限回 `EINVAL`，补齐 timerfd/socket/pipe/signalfd/pidfd 的边缘唤醒）。

### K12 子表面嵌套过深：合成器此后对所有图形程序失灵（中，复现）

**位置**：`src/display/display.ts:1348-1357`：`get_subsurface` 不限深度；`:1468-1474`：`tree()` 递归；`src/display/client.ts:117-121`、`:261-270`：`drop()` 不防异常，
先置 `dead`，再调 `onDestroy`（里面 `refresh()` → `tree()` 再抛），之后的对象、连接与 `host.gone()` 都跳过，留下一个幽灵窗口。

**影响**：一个客户嵌到六七千层，`tree()` 栈溢出；此后每次 `refresh()` 都抛，后来的每个正常程序一映射窗口就被以内部错误断开，直到 box 重启。
与 display.md“合成器自己的异常也只按 implementation 断开那个客户”不符。

**证据**：`kernel-repro/dev/chain.test.ts`（`DEPTH=7000`）：攻击的客户在 6000 层后 `error 3`；`windows() failed: … Maximum call stack size exceeded`；之后三个 `wlwin`
都是 `configure 0 0 | mapped | enter | configure 0 0 | error 1 3`；日志里 `unhandledRejection: RangeError at Display.tree`。

**修法**：限制子表面嵌套（如 64–128 层）；`tree()` 改成迭代；`drop()` 里每个 `onDestroy`、`close`、`gone` 都包在 `try/finally` 里。

处理：已修（tests/unit/display.test.ts 的两条 K12：一条链上至多 64 个表面，从上往下建、先建下面再挂上去都拒，`no_memory` 断开那个客户；`drop()` 里一个对象收尾出错，其余照样销毁、`gone` 照样到。嵌套有了上限，`tree()` 不改成迭代）。

### K13 在 start 函数里跑的 CPU 不计（中，复现）

**位置**：`src/kernel/acct.ts:79-81` 只在 `t.started` 之后计时间；`started` 在 `'started'`/`'instantiated'` 消息时才置（`kernel.ts:891-900`），
而这两条消息在 `new WebAssembly.Instance` 跑完 start 函数之后才发（`runtime/worker-main.ts:116-120`）。每个新线程、fork 的子进程、新进程都重新实例化。

**影响**：线程在 start 函数里自旋，命令的 `cpuMs` 与 `RLIMIT_CPU` 都管不住，直到墙上时钟的超时；`SIGKILL` 与超时照样有效。

**证据**：`kernel-repro/proc-cpu/cpu.test.ts`（`cpuMs: 300`）：对照（在 `thread_main` 里自旋）1.5 秒内被 `SIGKILL`；start 函数里自旋的，1.5 秒时组的 `cpuMs` 才 15，
跑到 3 秒的超时，宿主 CPU 用了 6.1 秒。`rlimit.test.ts` 对 `RLIMIT_CPU` 同样。

**修法**：从发出 StartMessage 起算，或由运行时在实例化之前就报“在跑”。

处理：已修（tests/integration/security-sec-misc.test.ts 的 K13 三条：主线程、spawn 出的线程、fork 出的子进程在 start 函数里自旋都计入 CPU，受命令 `cpuMs` 与 `RLIMIT_CPU` 约束；Worker 在 `rt.load()` 实例化之前就报 `started` 并带 `tid` 防复用串号，`exec` 发消息前同步置 `task.started`，Worker 本身的启动时间仍不计）。

### K14 异步 mmap 在进程死后完成，写进下一个进程的内存（中，复现）

**位置**：`src/kernel/sys/misc.ts:28-36`：`await prepareMap` 之前取了 `mm`，之后照样 `mm.mmap`，不看任务是不是已经退出；`src/kernel/fs/extfs.ts:2064-2078` 的读是异步的；
`src/kernel/kernel.ts:841-842`、`:953-957`：在内核调用里的线程算“安静”，内存回池。违背 AGENTS.md“内核异步写进程内存时置 `Mm.reusable = false`”。

**影响**：映射 Blob/File 挂载、本地目录挂载（浏览器里盒里可写，内容由攻击者定）或改名中“停放”的外部存储文件时，读要等一会儿；这期间进程退出、内存回池给了下一个进程（可以是 root 的），
读完后文件内容与补零写在攻击者用 `MAP_FIXED` 选的地址上。要赶上新进程启动的时机。

**证据**：`kernel-repro/proc-mmrace/mmrace.test.ts`（`DELAY_US=2000`，慢的 Blob 挂载代替磁盘上的 File）：`late mmap done after 514 ms -> 0x171000 task exited=true`；
root 进程报 `my memory at 0x171000 changed under me: "ATTACKER-CONTROLLED-BYTES-FROM-A"`。

**修法**：`await` 之后若 `task.exited` 或 `proc.mm !== mm` 就 `NO_REPLY`；或者有异步映射在途时置 `mm.reusable = false`。

处理：已修（tests/integration/reuse.test.ts 的 K14 一条）。

### K15 内核收下自己的镜像解码器不收的东西（中，复现）

**位置**：`src/kernel/fs/vfs.ts:552-553`：`symlink` 只拒空目标；`:533-547`：`mknod` 不查设备号（2^64−1 存成 −1）；`src/kernel/fs/imagefs.ts:468-469` 原样写进索引；
`src/kernel/fs/image.ts:337`、`:341`：解码时拒长于 4095 的目标、不是安全无符号整数的设备号；`src/kernel/fs/volume.ts:658-662`：提交先存层、再经 `checkIndex` 读回；
`:673-683`：失败的路上不删已经存下的层。

**影响**：普通程序（符号链接一例不要 root）就能让：`exportSnapshot()` 成功、给出摘要，`clone()` 或 `boot({ snapshot })` 却以 `EINVAL` 失败，嵌入方要到恢复备份时才知道；
卷的每次提交都读回失败，`sync()`、`unmount()` 失败，关页面就丢改动；每次重试（约 5 秒）在存放处多留一整层，直到下次挂载才清，超过卷的 `size` 与 box 的上限。

**证据**：`kernel-repro/img/mknod.test.ts`：`export ok … clone failed: EINVAL: not a valid h5img image: bad device number of dev-big`；`longlink.test.ts`：6000 字节的目标 `bad target of longlink`；
`mknod-vol.test.ts`：`sync: EINVAL … bad device number of node`；`mknod-vol2.test.ts`（4 MiB 待提交）：`5.6 s: 3 layers, 8.0 MiB` → `11.2 s: 4 layers, 12.0 MiB` → `16.8 s: 5 layers, 16.0 MiB`。

**修法**：在系统调用处照 Linux 的上限拒（目标 ≥ 4096 字节 `ENAMETOOLONG`，解码器存不下的设备号拒）；存层之前就核对索引；提交失败时删掉已经存下的层。

处理：已修（系统调用处的一半同上那条测试：符号链接目标照 Linux 按字节数到 4096 拒，`mknod` 的设备号照 Linux 取低 32 位——Linux 的参数是 `unsigned int`，不拒——镜像总存得下；卷提交一半见 `tests/unit/security-sec-volume.test.ts` 的 K15 三条：编层前即以 `checkImageTree`、`checkExtents` 核对索引与引用，提交在 `put` 层之后失败则删掉刚存的层——若清单写入本身报错则先读回确认清单未引用它才删，防丢失应答时毁卷）。

### K16 镜像、层、卷里的大小不设上限（中，复现）

**位置**：`src/kernel/fs/image.ts:231-234`：`inflate` 不限输出；`:852`：索引整份解压、解析之后才有任何上限；`:261`：`chunkSize` 只要大于 0；`:744-755`：解完才比大小。

**影响**：一个特制的层（比如别人分享的快照，嵌入方按它自己的摘要钉住）或卷存放处里的一条，让内核按文件大小的约 1000 倍分配内存，都不计入任何上限：
索引后面跟 256 MiB 空白的 255 KiB 卷层，挂载时峰值 +561 MiB（约 2 MiB 的层就是约 4 GiB，标签页多半崩）；`chunkSize` 256 MiB 的 261 KiB 镜像（带摘要），
读一个 1 字节的文件 +593 MiB，同一块里别的小文件每个都再解一次；默认 256 KiB 的块，三个各 199 KiB 的块在比大小之前解成 600 MiB。索引的项数也不限，镜像里的节点不计入 `fsFiles`。

**证据**：`kernel-repro/img/bomb.test.ts`、`bomb2.test.ts`（数字同上）。

**修法**：流式解压并设硬上限（块到原始大小加 1 字节即失败，索引一个固定上限如 64 MiB）；`checkIndex` 限制 `chunkSize`（如 ≤ 4 MiB）与项数。

处理：已修（tests/unit/security-sec-fsbytes.test.ts 与 tests/integration/security-sec-fsbytes.test.ts 的 K16 各条：`inflate()` 改为按需拉取小分片（首片与高膨胀率 >32× 时 1 KiB，正常 16 KiB）的流式解压，块到原始大小 + 1 字节即中断报 `EIO`，索引到 64 MiB + 1 字节即中断报 `EINVAL`；`decodeHeader` 同步拦截超过 64 MiB 的存储索引与偏移；`checkIndex` 限制 `chunkSize` ≤ 4 MiB、项数（含 `x` 分段）与块表数 ≤ 500 000，`encodeImage` 与 `tools/mkimage.mjs` 同限 `chunkSize` ≤ 4 MiB；卷 `manifest` 限 ≤ 1 MiB、层数 ≤ 256；已核对仓库自带镜像与夹具均远在上限内。注：未把镜像节点计入 `fsFiles`，镜像层沿用只读下层不计 `fsFiles` 的既有口径）。

### K17 两处写同一个卷存放处会毁掉整个卷（中，复现）

**位置**：`src/kernel/fs/volume.ts:371-374`：挂载时删掉刚读到的清单里没有的每个 `layer-*`；`:663-666`：先 `checkWriter()` 再存清单，不是比较交换；`:669-671`：合并后删旧层。

**影响**：同一个存放处在两处挂着、又没有共用的 Web Lock（另一台设备、同一目录上的两个 Node 进程、两个 key 指同一处）：
(a) A 存下新层、还没存清单时 B 挂载，B 的清扫删掉 A 的新层；A 的核对照样通过，写出指向已删层的第 2 代清单、报成功，又因为合并删了旧层——存放处只剩清单，之后谁都挂不上（`EIO`），数据全没；
(b) 两边都通过核对，后存的清单赢，另一边的提交无声丢失，两边的卸载都不报错。[volumes.md](../volumes.md) 说这种并发“靠提交前核对清单发现”。

**证据**：`kernel-repro/img/volrace.test.ts`：`A's commit: ok; … manifest gen 2 … layers [layer-7acdfd68]` → `later mount: refused: EIO: volume "later": layer-7acdfd68… is missing`；
`volrace2.test.ts`：`B commit: ok`、`A commit: ok`、`B unmounted without error` → 之后挂载 `cat: /data/b.txt: No such file or directory`。

**修法**：挂载时不清扫（或只清超过宽限期的层）；清单的更新做成比较交换（存放处接口加条件写）。

处理：已修（`tests/unit/security-sec-volume.test.ts` 的 K17 八条，以及 `tests/unit/volume.test.ts` 的断步测试更新：`openVolume` 挂载时不再清扫未进清单的层，改为提交条件写清单前 `list()`、条件写成功后再清扫；`VolumeStore` 新增可选条件写 `putIf(name, data, expected)`，已在 `hostDirVolumeStore`（`.lock-<name>` 锁文件 + 比对 + 原子改名）、`indexedDbVolumeStore`（单读写事务内同步比对字节并升级旧 `Blob` 清单）、`serveStore`/`portStore` 与测试 `MemoryStore` 实现；仓库没有 OPFS 的卷存放实现，浏览器侧是 IndexedDB，工作站未起真实浏览器跑它，仅读代码并以严格事务假 IndexedDB 做单测；自写 4 方法存放处未实现 `putIf` 时兼容退回 `checkWriter` + `put`，留有旧窗口且不清扫未知孤层；`docs/volumes.md` 已同步更新）。

### K18 GPU Worker 的上限数的是内核会话（中，推测）

**位置**：`src/kernel/gpu.ts:196` 数 `sessions`；exec、退出时会话当即删掉（`kernel.ts:984`、`gpu.ts:226-231`）；`src/gpu/gles.ts:538` 的 `serve()` 一次抽空整个环（最多 16 MiB 命令），
`src/gpu/worker.ts:78` 的 `TURN_MS` 只在两次 `serve()` 之间看。

**影响**：环里先塞满慢的同步命令（大量绘制后接 `glReadPixels`/`glFinish`），旧 Worker 要抽空才处理 `close`，旧内存还拿着、环还读得到；新映像又起一个。反复做就超过 8 个；
Chromium 活着的 WebGL 上下文约 16 个，再多嵌入页自己的上下文会丢。另：`src/api/display.ts:62` 的 `worker.onerror` 把出错的 GPU Worker 从登记里删掉，box 失败时 `remove()` 就不结束它（代码）。

**修法**：`serve()` 里也看时间预算与待处理的控制消息；会话一直算到 Worker 报 `closed`。

处理：已修（tests/unit/security-sec-misc.test.ts 的 K18 三条：`Gpu` 另计 `live` 集合，涵盖已释放但尚未报 `closed` 的 Worker，`connect()` 满 8 个时若仅有正在关闭的 Worker 短等至多 100 ms、超时或全为活跃会话回 `EBUSY`，不再超 8 个；`RingReader.lost` 察觉内核 `loseRing()` 后立刻停读环，`GlesContext.serve()` 与 `GpuSession.serve()` 按 `TURN_MS` 时间预算让出事件循环使 `close` 控制消息及时处理；`pageScreens` 的 `worker.onerror` 不再把出错 Worker 从集合里删掉，只在收到 `'closed'` 时删，box 失败时 `remove()` 照常终止它；真浏览器下的 `worker.ts` 事件循环与真实 WebGL 上下文未在本轮单跑浏览器验证，留待合批门槛覆盖）。

### K19 跨用户读 `/proc/<pid>/environ`、经 fd 链接拿到别人的打开文件（低，复现）

**位置**：`src/kernel/fs/procfs.ts:389-391`（`environ`、`environ.wali` 0444，不看属主）、`:394-395`（cwd、root）、`:436-441`（fd）；`src/kernel/fs/vfs.ts:304-318`、`:458`：
链接后面没有路径的文件原样返回、不检查；`:430-431`：带 `O_CREAT` 时 `openThroughSymlink` 在任何检查之前返回链接到的文件（有路径的也一样）。

**影响**：uid 1000 读 root 进程的环境（嵌入方给命令的密钥在里面）；经 `/proc/<pid>/fd/N` 读写 root 的管道；root 的 0600 文件，按路径、按 fd 链接 `O_RDWR` 都 `EACCES`，
`O_RDWR|O_CREAT` 却打开成功并写入。

**证据**：`kernel-repro/fs/r3-dac.test.ts`：`SECRET_TOKEN=sk-root-only-123`、`[ROOT PIPE SECRET]`、root 随后读到 `[INJECTED-BY-UID-1000]`、0600 文件末尾多了 `INJECTED-BY-UID-1000`；
`kernel-repro/proc-cred/environ.test.ts`：`API_TOKEN=sk-live-0123456789`。

**修法**：这些 `/proc` 项要求同 uid 或 root（`environ` 0400）；经链接打开时按请求的方式对 inode 重新做 DAC 检查，不直接交出别的进程的打开文件。

处理：已修（tests/integration/syscalls.test.ts 的 K19 两条；经 fd 链接打开没有路径的文件按请求新开，套接字比 Linux 宽：只给不多于原来的；管道与套接字重开时不查属主，属盒内之事，以后再做）。

### K20 别的 DAC 缺口（低；复现，unix 套接字为代码）

- 粘滞位不查：`src/kernel/fs/vfs.ts:368-373`；uid 1000 在 `/tmp` 里删掉、改名盖掉 root 的文件都成功（root 之后从可预测的 `/tmp` 路径运行代码时被换掉）。
- 非 root 能建字符、块设备节点（`vfs.ts:533`），设备按设备号打开（`kernel.ts:485`）：uid 1000 `mknod(/tmp/kmsg2, c 1 11)` 后写入；对别人的 `/dev/pts/N`（`c 136 N`）同样可读写。
- `utimensat` 设显式时间只要写权限（`src/kernel/sys/fs.ts:223`；Linux 要属主）；setgid 目录下新建的不继承组与 setgid 位（`src/kernel/fs/inode.ts:131-134`）。
- unix 套接字 `connect` 不查套接字文件的写权限（`src/kernel/net/socket.ts:418-421` → `kernel.ts:560-565`；Linux 的 `unix_may_send`）。
- `tkill`/`tgkill` 不查权限（`src/kernel/sys/process.ts:106-113`），`tgkill` 也不核对 tgid（`src/runtime/wali/syscalls.ts:977-978`）：uid 1000 `kill(2, SIGSTOP)` 得 `EPERM`，`tgkill(2, 2, SIGKILL)` 却结束了 root 的进程。

证据：`kernel-repro/fs/r3-dac.test.ts`、`fs/r11-mknod.test.ts`、`proc-cred/cred.test.ts`。修法：照 Linux 补上这几处检查（`mayKill` 用到 `tkill`、`tgkill`）。

### K21 fork 的子进程读到池里没擦的内存（低，复现）

**位置**：`src/kernel/kernel.ts:1160-1167`、`:1212-1225`：带主动数据段的映像，父映像在 `'instantiated'` 之后才复制；`src/kernel/mempool.ts:208-214`、`:223`：`copy=true` 取的内存不擦。
实例化时 start 函数就在旧字节上跑，还能做系统调用。

**证据**：`kernel-repro/proc-leak/leak.test.ts`：uid 1000 等一个 root 进程退出后 fork，`LEAK: SECRET: root's private key 0123456789abcdef-the-`，约 30 MiB 都是旧内容。

**修法**：`!imageFirst` 时在发 `'fork'` 之前把 `[0, stale)` 清零。

处理：已修（tests/integration/reuse.test.ts 的 K21 一条）。

### K22 所有已编译的库发给每个映像（低，代码）

`src/kernel/dl.ts:166-171` 的 `modules()` 返回内核持有的全部模块，`kernel.ts:1018` 放进 StartMessage；`src/runtime/dl.ts:745-752` 的重放按程序自己内存里登记表的内容 id 取，
`:797-800` 命中缓存就不再问内核。程序伪造 `__h5box_dl_registry` 里一项、写上 root 的库的 id（小的顺序号），下一次系统调用时那个库就被实例化进它的内存，含数据段：能用读不到的库（如 0600 的 `.so`）。
修法：只发这个进程持有的模块，或重放时向内核确认持有。

### K23 命名信号量经只读映射也能改（低，代码）

`src/kernel/sys/psem.ts:63-72` 的 `semAt()` 认任何共享映射，第一次调用按调用者给的 `init` 建计数；`src/kernel/mm.ts:431-434` 的 `sharedFileAt()` 不看 `writable`；`/dev/shm` 不查冲突（`mm.ts:266`）。
只有读权限（`sem_open` 0644）的进程能 post、wait、定初值。修法：要求可写的映射，初值取文件里的字节。

### K24 agent 起的程序经控制终端冒充用户的窗口（低，代码）

`src/display/display.ts:2096-2100` 的 `agentClient()` 在进程有终端时返回 false，`:2071` 的 `map()` 据此决定窗口拿不拿键盘；`src/kernel/display.ts:256-258` 的 `terminal` 就是 `p.ctty !== null`；
`setsid()` 后打开一个 pty 从端就有了（`kernel.ts:523-529`）。agent 起的程序这样做之后映射窗口，窗口压到上面、在用户打字时抢走键盘，与 display.md“agent 的新窗口不拿键盘”不符。
修法：“用户的”认嵌入方建的终端，或终端所在会话的首进程不在 agent 的组里。

### K25 坏索引经硬链接的后续名字绕过格式检查（低，复现）

`src/kernel/fs/image.ts:288-292`：已见过的键直接返回；`src/kernel/fs/imagefs.ts:252`、`:358`：`/dev`、`/proc` 下的名字先被跳过、键没登记；`:366-372`：之后同键的条目当新条目整棵铺上，不经检查
（`..`、`a/b`、空名、重名、字符串的 mode、负 uid、非字符串的链接目标都能进来）。带摘要挂载时：mount 抛原始的 `TypeError`（树已铺了一半）、内核日志 “kernel bug”、`ls` 进程以 `BigInt(NaN)` 崩。
违背 [snapshots.md](../snapshots.md)“安全边界”里格式检查挡住坏索引的说法。证据：`kernel-repro/img/hardlink-bypass.test.ts`。
修法：后续名字必须恰是 `{n, i}`（同空白项）；第一个名字被跳过的键不铺。

处理：已修（tests/unit/snapshot.test.ts 的 K25 一条：后续名字多一个键就 `EINVAL`；第一个名字没铺的键，后续名字本来就落到铺树的 `default` 分支不铺，没另加代码）。

### K26 镜像缓存里的块先整份读进来再校验（低，代码）

`src/kernel/fs/image.ts:541-548`（`res.arrayBuffer()`）、`:678`（一次请求的块同时读）、`:683-691`（先验、再丢）。同源的脚本（页面模式下也包括盒里的 Portal 页面）能在
`/.h5box-image/<id>/<n>` 下放超大的条目（id 在 `X-Image-Id` 里看得到），每次启动都先整份读进内核 Worker 才被摘要丢掉；读崩了就丢不掉，之后每次启动都崩，直到清站点数据。
architecture.md 把塞满缓存只算作“多读几次”。修法：读正文之前先拿响应的大小与索引里这一块存储的长度比。

### K27 挂载表的路径会过期（低，复现）

- 运行中的 `mountImage` 能换掉挂载点的上级目录（`src/kernel/fs/imagefs.ts:252` 只保留挂载点本身，`:342-345` 的 `place()` 丢掉旧子树；回滚用 `keepMountPoints` 修过这一情形，`mountImage` 没有）：
  宿主目录挂在 `/mnt/project` 之后挂一个 `/mnt` 是指向 `/tmp` 的链接的镜像，本该写到宿主的落进了内存，`/proc/mounts` 仍列着，卸载 `EINVAL`（`kernel-repro/img/mountparent.test.ts`）。
- 改名挂载点的上级目录：`src/kernel/fs/vfs.ts:144-169` 把 `Mount.path` 存成字符串，`:199-205` 按它比；`rename(/mnt, /mnt2)` 之后两种路径都卸不掉，嵌入方的卸载与授权也失效，存储一直开着（`kernel-repro/fs/r4-vfs.test.ts`）。

修法：下面有挂载的目录在改名、被替换时 `EBUSY`（或保留它，像 `keepMountPoints`）。

### K28 `renameat2(RENAME_EXCHANGE)` 交换目录与它的祖先（低，复现）

`src/kernel/fs/memfs.ts:385-392` 交换分支不查祖先关系，`src/kernel/fs/vfs.ts:647` 只查一个方向。`renameat2(/tmp/a/b/c, /tmp/a, RENAME_EXCHANGE)` 成功，`/tmp/a` 成了空的 `c`、`/tmp/a/b` 没了，
那棵子树的节点与字节一直计着（Linux `EINVAL`）。证据：`kernel-repro/fs/r4-vfs.test.ts`、`r4b.test.ts`。修法：任一方是另一方的祖先就拒。

处理：已修（tests/integration/syscalls.test.ts 的 K28 一条；在 `Vfs.rename` 补上交换时另一个方向的祖先检查，各文件系统共用）。

### K29 `getdents64` 给大缓冲时目录读成空（低，复现）

`src/kernel/fs/file.ts:288-321` 边编答复边推进目录位置；答复超过 1 MiB 的通道时 `kernel.ts:800-802` 把编码溢出变成 `EINVAL`；适配层不截 `count`（`src/runtime/wali/syscalls.ts:719-722`）。
20000 个文件的目录、900 KiB 的缓冲：`-22`，之后一项也读不到。证据：`kernel-repro/fs/r8-dents.test.ts`。修法：按通道能装下的截 `count`（或像 inotify 那样按字节打包），答复装得下才推进位置。

处理：已修（tests/integration/syscalls.test.ts 的 K29 一条；内核把 `count` 截到 `MAX_IO_BYTES` 的四分之一，一项编码不到记录的 3 倍，答复总装得下，于是位置也不会越过没送出的项）。

### K30 长字符串参数得 `EIO` 并刷内核日志（低，复现）

`src/shared/codec.ts:254`：全 ASCII 的字符串用 `String.fromCharCode.apply`，约 125 K 字符以上超过 V8 的参数个数上限抛 `RangeError`（本机 Node 22：130000 抛、100000 不抛），
整个调用成了 `EIO`，日志里一段 “kernel bug” 的栈。`execve` 一个 125–128 KiB 的参数（Linux 允许到 128 KiB）因此失败；任何程序每调用一次就在嵌入方的日志里留一段栈。
证据：`kernel-repro/fs/r2b.test.ts`（`symlink #0 -> -5` 与日志）。修法：分段解码。

处理：已修（tests/unit/codec.test.ts 的 K30 一条；长于 64 K 的 ASCII 走 UTF-8 解码，内核的消息解码与进程一侧的 `Mem.cstr` 同修；短串的路径不变，解码 100 万条消息前后都在 0.7–0.8 秒的噪声里）。

### K31 `alarm`/`setitimer` 超过 2^31 毫秒当场触发（低，复现）

`src/kernel/sys/signal.ts:99-116` 直接 `setTimeout(valueMs)`，不像 `wait.ts`、`timerfd.ts` 那样截断。`alarm(3000000)`（35 天）当即 `SIGALRM` 结束进程；带间隔时每 1 毫秒一次。
证据：`kernel-repro/proc-alarm/alarm.test.ts`（Node 报 `TimeoutOverflowWarning … set to 1`）。修法：照 `wait.ts` 分段（`MAX_TIMER_MS`）。

处理：已修（tests/integration/syscalls.test.ts 的 K31 一条；`armTimer` 照 `wait.ts` 分段，2^31 毫秒以内的计时器照旧一段）。

### K32 `prctl` 一律成功；spawn 的预留泄漏（低，代码）

- `src/kernel/sys/process.ts:203-213`：除了 `PR_SET_NAME`/`PR_GET_NAME` 都返回 0。`PR_SET_SECCOMP`、`PR_SET_NO_NEW_PRIVS` 假装生效，以此自我收窄权限的程序（sshd 的 privsep 一类）就在没有收窄的情况下继续；
  `PR_SET_PDEATHSIG` 收下但不起作用。修法：没做的选项回 `EINVAL`。
- `src/kernel/kernel.ts:1282-1316`：`spawnChild` 在 `startTask` 之后 `child.fds.install`（`:1310`）可能抛 `EBADF`（描述符号超过父进程的 `RLIMIT_NOFILE` 软限），这时任务、进程与字节的预留和装上的文件引用都永久泄漏，
  反复做会耗尽任务上限。只有 JS 可执行文件走得到 `K.spawn`。修法：`startTask` 之前验 `fds`，或任何抛出都 `giveBack`。

处理：spawn 的预留泄漏已修（tests/integration/syscalls.test.ts 的两条 K32：越过 `RLIMIT_NOFILE` 的描述符 `EBADF`，同 Linux 的 posix_spawn；检查挪到载入程序等各个 `await` 之后、按那时的上限，载入期间被 `prlimit` 调低也把预留还回去，此后的步骤不再抛；fork、exec、线程与宿主的 spawn 没有“预留之后会抛”的路）。`prctl` 不认识的选项一律成功**不改**：改成 `EINVAL` 可能弄坏现在能跑的程序，兼容优先；代价是 `PR_SET_NO_NEW_PRIVS`、`PR_SET_SECCOMP` 这类自我收窄只是假装生效，属盒内之事，不碰盒子的边界。

### K33 DNS 转发不限并发（低，代码）

`src/kernel/net/dns.ts:260-304`：每个转发的查询（MX、TXT、SRV 等）新开一条到上游的 TCP 连接，5 秒超时，不排队。经网关时受网关的流数上限；Node 直连后端、配了 `dns` 时，
盒里狂发 UDP 查询就在宿主上开出大量连接。修法：每个上游限制在途查询数，相同的查询合并。

### K34 WebSocket 握手带 cookie（低，代码）

`fetch()` 一律 `credentials: 'omit'`（`src/kernel/net/fetch.ts:917`），但 `WebSocket` 没有这个选项（`fetch.ts:390-395`、`:1016-1018`），握手带上浏览器给目标源的 cookie。
[fetch-network.md](../fetch-network.md)“安全边界”第一条“浏览器不带 cookie……打不开用户在别处登录的会话”对 WebSocket 不成立。frame 模式下内核在 h5box 的专用源上，第三方 cookie 多被浏览器挡掉；
页面模式下 box 本来与嵌入页同源（已知）。剩下的是用户登录了的第三方站点，取决于浏览器的第三方 cookie 策略，没在浏览器里验。修法：文档写明只对 fetch 成立；要不带 cookie 就要求有 `allow`，或经网关。

处理：只改文档（fetch-network.md“安全边界”：不带 cookie 只对 fetch 成立，WebSocket 由浏览器定，嵌入方用 `allow` 或网关；代码不变）。

### 提示

- **X1**：安全页面上，80 端口的明文请求被升级成 HTTPS（`src/kernel/net/fetch.ts:856`）后照样注入：密钥仍只发给那个主机、而且是加密的，不是漏洞；“只在 HTTPS 上注入”实际是“发出去的请求是 HTTPS 就注入”，文档可补一句。
- **X2**：`MS_NOSUID`、`MS_NODEV` 在卷与外部存储的挂载上只出现在 `/proc/mounts` 里，不起作用；卷或层里的设备节点按设备号开内核设备。exec 不认 setuid，眼下没有提权。硬链接没有上限（无 `EMLINK`），名字不计数。
- **X3**：宿主命令的 `ctx.env` 是普通对象（`src/api/hostcmd.ts:111-118`）：盒里给 `constructor`、`toString`、`hasOwnProperty` 这样的键会盖住嵌入方处理函数用到的原型方法，`__proto__` 被悄悄丢掉；用 `Object.create(null)` 或 `Map`。
  `mount -t __proto__`（或 `constructor`、`toString`）得 `EIO` 并记一段 “kernel bug”（`src/kernel/sys/mount.ts:311` 的 `FILESYSTEMS` 是普通对象），该是 `ENODEV`（`kernel-repro/fs/r10-proto.test.ts`）。
- **X4**：可写挂载里的 `.git/config`（`core.fsmonitor`、`sshCommand`）与 `.git/hooks` 盒里改得了，宿主上的 git 或编辑器之后会运行盒里定的命令，`git status` 就会触发 `core.fsmonitor`。
  [local-dir.md](../local-dir.md)“安全边界”只提醒了删除；不是内核的毛病，值得写进去。
- **X5**：镜像的 `HttpSource` 整份缓冲响应，第二次读索引的长度取自尚未校验的头：恶意的镜像服务器能让内核分配大块内存（只是服务器能做的拒绝服务）。

## 看过、没发现问题的

- **在页面或 frame 的源里执行脚本**：`src/` 里没有 `innerHTML`、`eval` 一类（Node.js 运行时之外）；图标与 SVG 预览是 `<img>` 里的 `data:`，文字走 `textContent`，下载是用户发起的 octet-stream；
  网页窗口的地址由嵌入方给、只认 `^https?://`，Portal 地址规范化后留在 `/__portal__/<box>/<端口>/` 下；Wayland 的实现按协议名查、`bind` 走 `Map`；GPU 与 WebGPU 的解码只按生成的表调用、只作用于程序自己的对象。
- **`jsExecutables` 关着时**：只有当前文件头的 `SCRIPT_MAGIC` 能建脚本映像，`#!` 链（4 层）落到同一处，`dlopen` 只编 WebAssembly，跑过脚本的 Worker 不复用，Node 的代码缓存只给脚本用。
- **镜像与快照的完整性**：摘要覆盖头与索引，解压、解析之前就核；钉了摘要时拒版本 1、2（作下层也拒）；块在网络、前缀、缓存三条路上都先验再解，只缓存验过的；
  `X-Image-Id` 校验过，`dropChunks` 删不到别的镜像；架构文档里启动时读本源存储的表逐行与代码一致；层的 `lowerSha256` 按读到的比；`clone()` 用原来的摘要重挂底层。
- **fetch 网络的注入**：按连接的真实目的地选路，不看 `Host` 头、SNI、HTTP/2 的 `:authority`、绝对形式的请求目标；`CONNECT` 回 501；注入的请求 `redirect: 'manual'`，不跟随；注入与处理函数的主机不走代理；
  `checkEmbedderHosts` 正确拒绝名单外与重叠的配置。
- **Node 直连后端的目的地策略**：连的就是查过的地址（不二次解析，没有 DNS 重绑定）；`BlockList` 正确处理 IPv4 映射、`::`、`0.0.0.0`、NAT64、十进制与十六进制写法。
- **程序面对的解析器**：ClientHello、WebSocket 帧、DNS 查询、HTTP 请求头与流水线在 20 万次随机与构造输入下不崩不卡；Wisp 客户端对坏帧有防备；Wayland 的线格式、长度、字符串结尾、描述符计数与每客户上限都守住；
  `wl_shm` 的读与借都在映射或文件之内，并发改写只得到花的像素。
- **剪贴板与键盘**：box 只从真实的粘贴事件拿到数据；写系统剪贴板要焦点进程、屏幕焦点与 `userActivation.isActive`；键盘监听只在屏幕上。
- **授权的写路径**：打开写、截断、`fallocate`、各种写、`sendfile`/`copy_file_range`/`splice`、`chmod`/`chown`/`utimes`/`access(W_OK)`、两端的改名、链接、`mknod`、共享映射回写、
  继承或传来的描述符都查；收回的次序对。（被绕过的是“授权给了哪个挂载”，见 K5。）
- **进程与凭据**：通道状态机（DEAD、RELEASED、停放）、被杀线程的 Worker 不复用、没有循环头检查的程序照样被 `SIGKILL`/超时结束；execve 的失败点都在不可回头之前；
  exec 与 spawn 从池里取的内存先擦；setuid 一族、`kill()` 的权限、`prlimit`、spawn 的 uid、setpgid 的会话检查；并发 fork 的预留；`KILL`/`STOP` 挡不住；init 忽略一切信号。
- **其它**：`SCM_CREDENTIALS` 非 root 冒充被拒；辅助进程的端口 box 绑不走；WebCodecs 的平面范围与步长按进程内存查、复制时 `Mm.hold`、32 个会话的上限；声音的环由内核持有、不给程序；
  SysV IPC 的权限与属主检查同 Linux；`klog` 有界；审计的 `note()` 拒内核事件类型并强制 `source`、`pid`；文件名 `__proto__`、`constructor` 在内存文件系统、宿主挂载与 `/proc` 里都正常（都用 `Map`）；
  路径的每一级都查搜索权限；目录改进自己的后代、硬链接目录、删除或改名挂载点都被拒；叠加挂载至多 64 层；符号链接环得 `ELOOP`。

## 修的先后（建议）

1. K1、K2、K3：各自改动小、影响大（宿主文件、网络策略、进程隔离），先修，各带回归测试。
2. K4、K5、K6：嵌入方给的保护（只读、授权、审计与命令的边界）被盒里的 root 自己拆掉。
3. K7 与 K8 的僵尸、pty、管道、fetch 请求体：上限对不可信负载真正起作用，[limits.md](../limits.md) 的建议才成立。
4. K11、K12、K15、K16、K17：整个 box 卡住、显示失灵、备份与卷的数据丢失。
5. 其余按方便。

## 附录：复现

都在 Node 下跑，要 `npm ci` 之后的检出、Node ≥ 22.18、带 wasm32 目标的 clang（≥ 18；`CLANG=` 可指定）。每个脚本第一次用到时把同目录的 `*.c`、`*.wat` 编进系统临时目录
（`kernel-repro/lib.ts`，与 `tools/build-programs.mjs` 同样的参数，再过 `tools/prepare-wasm.mjs`），宿主目录、卷存放处、镜像也都现做在临时目录里，不写检出。
有的脚本故意吃内存（`img/bomb*.test.ts` 约 1 GiB，`dev/stress.test.ts` 的 `pty`、`sem`），一次跑一个。脚本只打印现象、不断言修没修好：
`dev/chain.test.ts`、`dev/wl.test.ts`、`dev/hc.test.ts` 以 ✖ 结束是因为内核的异常或没关的句柄逃出了测试（chain 那条正是 K12 本身），看打印的输出。

```bash
cd docs/security/kernel-repro/fs && node --test --test-reporter=spec r1-hostdir.test.ts
```

| 条目 | 脚本（`kernel-repro/` 下） | 看什么 |
| --- | --- | --- |
| K1 | `fs/r1-hostdir.test.ts`（第二例）、`fs/r1b-filelink.test.ts` | `read(/mnt/h/evil/secret.txt)=29 [TOP SECRET OUTSIDE THE MOUNT]`，宿主 `outside/` 被改、多了 `planted.txt` |
| K2 | `net/allow-bypass.test.ts`、`net/route-mislabel.mjs` | `fetch() was asked for` 的主机是 `evil.test`；对照被拒 |
| K3 | `proc-proto/proto.test.ts` | `found in a memory not mine: SECRET: …`，root 进程报 `PWWNED!!` |
| K4 | `fs/r1-hostdir.test.ts`（第一例） | `remount(/mnt/ro)=0` 之后 `unlink=0`，宿主上 `a.txt` 没了 |
| K5 | `fs/r9-grant.test.ts` | 宿主 `home/` 多了 `pwned.txt` |
| K6 | `dev/helper.test.ts` | 命令结束后 pid 3、4 仍在，审计里没有它们 |
| K7 | `proc-grow/grow.test.ts` | `usage().box.memoryBytes` 约 0.4 MiB，线性内存 513 MiB |
| K8 | `net/bodybuf.mjs`；`dev/stress.test.ts`（`MODE="pty 1024"`、`MODE="sem 200"`）；`fs/r5-kmem.test.ts`；`proc-zomb/zomb-run.ts`（`N=400 KIB=900`）；`dev/wl.test.ts`（`WL="kept 1024 1024 64"`）；`dev/hc.test.ts`（`HC="hostcmd 64 4032"`）；`fs/r2b.test.ts` | 宿主内存涨，box 的用量不变 |
| K9 | `img/unlinked.test.ts`、`img/rollback-nlink.test.ts`、`fs/r2-limits.test.ts` | 写进去的超过 `fsBytes`，用量不变 |
| K10 | `dev/dsp.test.ts`（`ROUNDS=300`） | `300 streams started, 300 still playing` |
| K11 | `fs/r7-slow.test.ts`、`fs/r7b.test.ts`、`fs/r7c.test.ts`；`proc-quad/quad.test.ts`；`dev/stress.test.ts`（`MODE="epoll 100"`） | 别的进程、计时器跟着停几秒 |
| K12 | `dev/chain.test.ts`（`DEPTH=7000`，约 40 秒） | 之后的 `wlwin` 都 `error 1 3` |
| K13 | `proc-cpu/cpu.test.ts`、`proc-cpu/rlimit.test.ts` | start 函数里自旋的跑到超时 |
| K14 | `proc-mmrace/mmrace.test.ts`（`DELAY_US=2000`） | `changed under me: "ATTACKER-CONTROLLED-BYTES-FROM-A"` |
| K15 | `img/mknod.test.ts`、`img/longlink.test.ts`、`img/mknod-vol.test.ts`、`img/mknod-vol2.test.ts` | `clone failed: EINVAL`；存放处的层数随时间涨 |
| K16 | `img/bomb.test.ts`、`img/bomb2.test.ts` | 峰值 RSS 数百 MiB |
| K17 | `img/volrace.test.ts`、`img/volrace2.test.ts` | `later mount: refused: EIO`；`b.txt` 不见了 |
| K19 | `fs/r3-dac.test.ts`、`proc-cred/environ.test.ts` | 别的 uid 的环境与文件 |
| K20 | `fs/r3-dac.test.ts`、`fs/r11-mknod.test.ts`、`proc-cred/cred.test.ts` | 见条目 |
| K21 | `proc-leak/leak.test.ts` | `LEAK: SECRET: root's private key …` |
| K25 | `img/hardlink-bypass.test.ts` | `TypeError`、`kernel bug`、`ls` 崩 |
| K27 | `img/mountparent.test.ts`、`fs/r4-vfs.test.ts` | `host has new.txt: false`；卸载失败 |
| K28 | `fs/r4-vfs.test.ts`、`fs/r4b.test.ts` | `lstat(/tmp/a/b)=-2` |
| K29 | `fs/r8-dents.test.ts` | `entries seen: 0 of 20000` |
| K30 | `fs/r2b.test.ts` | `symlink #0 -> -5` 与日志 |
| K31 | `proc-alarm/alarm.test.ts` | 当即 `signal 14` |
| X3 | `fs/r10-proto.test.ts` | `kernel bug in mount: TypeError: type.make is not a function` |

修好之后这些脚本只能说明修之前的样子，照先前两份审查的做法删掉，由修复提交里的回归测试守着。
