# 宿主命令：由嵌入方实现的命令

> 现状：嵌入方经 `boot({ commands, maxCommandCalls })`（Node 为 `bootH5Box`）与 `box.registerCommand`/`unregisterCommand`/`commands()` 把自身函数注册成盒内普通命令，在 `/usr/local/bin/<名>` 放 `#!/bin/toolbox hostcmd` 桩并经 `/dev/hostcmd`（字符设备 10:241）与嵌入方通信；不新增内核调用，WALI 适配层与通道头零改动。完整接口、上下文类型、返回值换算、设备记录格式与服务方法以源码为准：[`src/kernel/hostcmd.ts`](../src/kernel/hostcmd.ts)、[`src/api/hostcmd.ts`](../src/api/hostcmd.ts)、[`src/shared/hostcmd.ts`](../src/shared/hostcmd.ts)、[`src/kernel/service.ts`](../src/kernel/service.ts)、[`userland/toolbox.c`](../userland/toolbox.c)（`cmd_hostcmd`）。精简 box（`LiteBox`）复用 `api/hostcmd.ts` 但在不流式、16 MiB 输出上限、`isTTY` 等处有差异，见 [lite.md](lite.md)；给模型的说明与 bash 超时衔接见 [agent.md](agent.md)。本文只记设计取舍、跨模块约定、踩坑、安全边界、实测数字与已知限制。

## 设计取舍、跨模块约定与坑

- **为何做成真实小进程而非特殊拦截**：注册即放可执行桩由 `/bin/toolbox hostcmd` 运行（`tools/mkrootfs.mjs` 在每个镜像都保留 `/bin/toolbox`，带 BusyBox 亦然），因此 `PATH` 查找、管道、重定向、`$(…)`、`timeout(1)`、作业控制、信号、资源上限与审计记录天然成立。`/usr/local/bin` 在默认 `PATH` 中排在 `/usr/bin`、`/bin` 前面，可盖过镜像同名命令（注销恢复），按绝对路径调用不受影响；桩用 `PR_SET_NAME` 把 `comm` 设为命令名（`ps`/`box.processes()` 显示它），`/proc/<pid>/cmdline` 保持 Linux 脚本展开形式。
- **不覆盖已有文件与易失桩生命周期（`MemFile.volatileUntilChanged`）**：
  - `/usr/local/bin/<名>` 已有非桩文件（用户放的、`pip`/`npm -g` 装的或快照带来的）时，`registerCommand` 拒 `EEXIST` 不动原文件；`boot({ commands })` **仅对 `EEXIST` 跳过并打 warn**（浏览器经 `console.warn` 打 `[h5box] host command <名> is not registered: …`，Node 经 `platform.log`），其余错（如非法名 `EINVAL`、外部存储 `EOPNOTSUPP`）照常令启动失败。
  - 桩标记 `volatile = volatileUntilChanged = true`：不进检查点与导出层，回滚保留；**程序就地改写桩**（`write`/`truncate`）后变为普通文件，此后进检查点与导出、注销不删、再注册 `EEXIST`。**坑**：盒内改写或删除桩文件不会自动从内核/页面已注册表移出，`box.commands()` 仍列该名、直调 `toolbox hostcmd <名>` 仍能触发处理函数，须显式 `unregisterCommand`；仅被删除而未被占位时再次 `registerCommand` 会重建桩。
- **注册时机、`clone()` 与宿主差异**：
  - **页面与 frame**：处理函数不进 frame（仅名字与说明经 link 到内核 Worker），两种模式下处理函数均在**嵌入页面**跑。浏览器 `boot()`（含 `clone()`）先挂镜像与快照层再注册 `commands`；`clone()` 继承启动时的 `commands`（同一组函数，用 `ctx.box` 区分）与 `maxCommandCalls`，不带运行时注册的。
  - **Node 宿主坑（`src/node/index.ts`）**：`bootH5Box` 同步注册在先（早于 `mountImage`），而 `mountImage` 会覆盖同路径非挂载点文件——若事后 `mountImage`（**含 Node 侧 `box.clone()`**，其先调 `bootH5Box` 再挂镜像与快照层）挂入的层里含有 `/usr/local/bin/<名>`，会直接顶掉桩文件，但 `box.commands()` 与注册表里仍保留该名（`PATH` 走层里的文件，直调 `toolbox hostcmd` 仍调处理函数）。
- **按需读 stdin 与双向背压**：
  - 处理函数不读 `stdin`，桩就一字节也不读 `fd 0`，不吃掉终端提前敲给下一条命令或管道后续程序的数据；后台作业读终端 stdin 照常 `SIGTTIN`；读错视为 EOF。
  - **桩 `poll` 设备优先于 `fd 0`**：既保证处理函数等 stdin 期间写的提示/进度立刻发出，也保证处理函数未等完 `stdin.read()` 即返回 `EXIT` 时（内核取消挂起的读请求并排队 `EXIT`）桩直接收 `EXIT` 而不去消耗 `fd 0`。
  - 嵌入方将每次 `write()` 拆成 ≤64 KiB（`HOST_COMMAND_PIECE`）的独立切片副本（防止 subarray 视图把整块 backing buffer 克隆进内核 Worker）并按序串行发 `stdout`/`stderr`；内核合并相邻同类小块至 64 KiB，未取走超 `HIGH_WATER`（256 KiB）时挂起 `write()` 直到桩读走。正常流式传输下内核每调用至多约 320 KiB，不读的下游经管道反压挡住处理函数（集成测试断言处理函数交出 ≤1 MiB）。
- **中止机制与重入约定**：
  - 中止只靠桩进程退出关闭 `/dev/hostcmd`（未收到 `EXIT` 即发 `hostcmd-end`），触发 `ctx.signal`（`H5BoxError`，`ECANCELED`，`reason.message` 标明信号、退出码或自关设备），与 Worker 是否复用无关（勿挪进进程 Worker）。Ctrl-C、`kill`、`box.kill`/`terminate`、超时、`timeout(1)`、命令组 `cpuMs`、`SIGPIPE`（忽略 `SIGPIPE` 写失败时桩同 `cat` 退 1）、默认 `processes: 'kill'` 的回滚（`processes: 'keep'` 不杀）、`box.shutdown()` 与 `onFailure`（如 frame 消失，二者 `reason` 均为 `the box was shut down`）均触发中止；中止后读写被拒、返回值与抛错忽略。Ctrl-Z 只暂停进程不中止（输出满时 `write()` 等着，`fg` 恢复）。
  - 滞留不返的处理函数令桩睡在可被信号打断的 `read(/dev/hostcmd)`，可被 Ctrl-C/超时终止。
  - **事件微任务派发（防重入死锁）**：`HostCommandHost.event()` 经 `queueMicrotask` 运行（对同步派发事件的 Node `LocalLink` 尤为关键），处理函数与 `abort` 监听可安全调用 `ctx.box`（含再调宿主命令、读写文件）。
- **并发上限为何立即失败而非排队**：默认 `maxCommandCalls = 32` 按“嵌入方未回答的已发起调用”计；超限直接 `EAGAIN`（桩报提示退 126）。若改排队，几个不返回的处理函数会让后续所有调用无声挂死；立即失败让脚本与 agent 可明确重试。注销（`unregisterCommand`）后进行中调用照常跑完，新调用在 PATH 报 127（直调 `toolbox hostcmd` 退 127；若撞上页面删 handler 与内核注销间的竞态同样退 127）。
- **与上限、审计、agent 及协议硬约束**：
  - 处理函数耗时不计入盒内 CPU（桩只占 1 进程/任务与少量线性内存），墙上时长靠 `timeoutMs` 管；审计照常记桩的 `exec`/`exit`（`argv` 为 `/bin/toolbox hostcmd /usr/local/bin/<名> …`），与 `ctx.cmd` 对齐（`exec`/`run` 为正 pid，shell 会话命令为负，无/辅助进程为 `null`）。
  - `readAgentNotes`/`withAgentNotes`/`kit.notes()`（含远程与 MCP）只列出**带 `description`** 的命令，不带说明的不对模型宣传（适合静默拦下 `git`/`gh`）。
  - **设备协议暗坑**：改 `/dev/hostcmd` 记录格式须同步改 `userland/toolbox.c` 并重编 `userland/bin/toolbox.wasm`（当前 ~103 KiB）。一次 `read()` 返回完整记录（缓冲不够回 `EINVAL`）；`write()` 可分多次拼一条但**不可单次写入多条记录**（`EINVAL`）；内核解码前必须 `.slice()` 复制共享内存视图（浏览器 `TextDecoder` 拒绝直接解码 `SharedArrayBuffer` 视图），字符串走 `decodeOsBytes` 保留开头 UTF-8 BOM。

## 安全边界

- **PATH 桩不是门禁**：盒内任何进程可直接跑 `/bin/toolbox hostcmd <名>` 或直开 `/dev/hostcmd` 调用已注册命令（只有嵌入方能注册）。不想让沙箱用的能力切勿注册。
- **输入不可信、输出回沙箱**：`argv`、`stdin`、`env` 来自沙箱（可能受提示注入影响）；处理函数须自做校验、鉴权、限流与确认。写出的内容盒内程序都能读，凭据留在处理函数内勿原样写回；box 的 `env`（可能含用户令牌）会随调用送到嵌入方，不需要的勿记日志或转发。
- **`ctx.env` 无原型（[security/kernel-review.md](security/kernel-review.md) X3，随 K3 修）**：以 `Object.create(null)` 构造，盒内设的 `__proto__`/`constructor`/`toString` 都是普通变量，不会遮蔽原型方法；处理函数里没有 `ctx.env.hasOwnProperty`，须用 `Object.hasOwn(ctx.env, …)`、`in` 或 `{ ...ctx.env }`。
- **主线程与 frame**：处理函数跑在嵌入方线程，同步重活会卡住页面，须用异步。`boot({ frame })` 不改变上述任何一条（处理函数仍以嵌入页面权限运行）。
- **未解决的内存上限绕过（[security/kernel-review.md](security/kernel-review.md) K8、[limits.md](limits.md)）**：`/dev/hostcmd` 缓冲不计入 `limits.memoryBytes`，且 `maxCommandCalls` 仅在收到完整 `CALL` 记录后检查——恶意程序可开多个 fd 各写未满 `MAX_CALL`（4 MiB）的残缺记录（每次写入整份复制），绕过并发与内存上限（K8 复现：64 fd × 4032 KiB 致宿主内存 +253 MiB，未修）。

## 数字

测试与基准：`tests/unit/hostcmd.test.ts`、`tests/integration/hostcmd.test.ts`、`tests/integration/workers.test.ts`（复验复用开关等价：60 次连调［`928f4e48` 自原 300 次缩减］+ 10 次信号结束 + 5 次 `hang | hang` 整组 `SIGKILL`）、`tests/e2e/steps/87-host-commands.mjs`（含演示页 `notify` 与 8 MiB 吞吐）；单次调用延迟对照已移入独立脚本 `tests/e2e/misc-bench.mjs --only hostcmd`（`08fd6f9d`）。

**单次调用延迟**（`0792e7a`，Worker 复用后，中位数 / 平均；每次调用成本几乎就是起一个小进程，设备本身仅 `open` + 写 `CALL` + 读 `EXIT` 三次调用与两条消息，与 `/bin/true` 相当，进程启动分解见 [process-start.md](process-start.md)）：

| 场景 | 复用（默认） | 关掉复用 |
| --- | --- | --- |
| Chromium 页面与 frame，嵌入方直接调 | 2.0–2.3 ms（p95 2.9–4.0 ms） | 7.1–8.3 ms |
| Chromium，`sh` 循环里调 | 3.8–4.4 ms | 10–11 ms |
| Node 宿主，嵌入方直接调 | 1.4 ms | 22 ms |
| Node 宿主，`sh` 循环里调 | 5.3 ms | 34 ms |

**流式吞吐**（`70d3e17`，4 核容器，当时 toolbox 85 KB；浏览器为 Chromium 157 四轮范围）：

- Node 50 MiB 从一个宿主命令流到另一个：`0.48–0.54 s`（`tests/integration/hostcmd.test.ts`）。
- Chromium 8 MiB 到 `wc -c` / 流过两个宿主命令：页面 `134–159 / 139–230 ms`，frame `133–177 / 165–211 ms`（`tests/e2e/steps/87-host-commands.mjs`）。

**浏览器验证**：`87-host-commands.mjs` 在 Chromium、Firefox 与 Linux WebKit 均通过（`e7bce88`、`7ff9a5b`）；延迟与吞吐仅在 Chromium 与 Node 量过，真 Safari 与移动浏览器未测。

## 已知限制与未做

- 不传窗口大小（`TIOCGWINSZ`），`isTTY` 只区分 stdin/stdout/stderr 是否终端；不传其他 fd；处理函数不能向进程发信号（仅退出码）。
- 名字不能以 `-` 开头或含 `/`（校验正则见 `src/shared/hostcmd.ts`）；`/usr/local/bin` 须在 memfs 内（外部挂载报 `EOPNOTSUPP`）。
- **远程通道注册（未做）**：后端 agent 注册“服务器侧实现的宿主命令”尚未实现。预留落点：页面 `serveToolkit` 注册转发处理函数（内核与桩零改动），在远程协议 v1 内加可选 `hostcmd.{register,call,stdin,end,read,write,exit}`（页面 `allow.commands` 白名单把关，数据走现有 `DATA` 帧与额度）；断线时进行中调用写错退出 255，重连由服务器重注册；服务器侧照样将输入视为不可信并鉴权。
