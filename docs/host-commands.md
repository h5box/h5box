# 宿主命令：由嵌入方实现的命令

嵌入方可以把自己的能力做成 box 里的普通命令：注册一个名字，box 里执行它时，argv、环境变量、工作目录和 stdin 交给嵌入方的一个函数，函数写回 stdout、stderr 和退出码。脚本和 agent 的 shell 像调用程序一样调用它：问用户一个问题、在页面里打开预览、用页面持有的凭据调后端、调模型、读写剪贴板，或者拦下 `git`、`gh`、`open` 这类名字换成自己的实现。

先说清楚几点：

- **这是从沙箱通到嵌入方的口子。** box 里任何进程都能调用已注册的命令，argv、stdin、环境变量都是不可信输入。鉴权、限流、确认由处理函数自己做（见“安全边界”）。
- **命令在 box 里是一个真实的小进程**（toolbox 的 `hostcmd` 桩），所以 PATH 查找、管道、重定向、`$(…)`、`timeout`、作业控制、信号、资源上限与计量、审计记录都照常成立。
- **处理函数跑在嵌入方**：页面模式和 frame 模式（`boot({ frame })`）下在嵌入页面里，Node 宿主（`bootH5Box`）下在宿主进程里。
- **只有嵌入方能注册**；box 里的程序不能注册命令。

## 用法

```ts
const box = await boot({
  rootfs,
  commands: {
    // 只给一个函数：返回值就是输出（原样，不补换行）
    hello: (ctx) => `hello ${ctx.argv[1] ?? 'world'}\n`,
    // 带一句说明：agent 的环境说明会列出它
    'ask-user': {
      description: 'Asks the user a question and prints the answer: ask-user QUESTION',
      run: async (ctx) => {
        const answer = await showDialog(ctx.argv.slice(1).join(' '), { signal: ctx.signal });
        return `${answer}\n`;
      },
    },
    upper: async (ctx) => (await ctx.stdin.text()).toUpperCase(),
  },
  maxCommandCalls: 32, // 同时进行的调用至多几个，默认 32
});

await box.registerCommand('open', { description: 'Opens a file of the box in the page: open PATH', run: openInPage });
await box.unregisterCommand('open');
box.commands(); // [{ name: 'hello' }, { name: 'ask-user', description: '…' }, …]
```

Node 里是 `bootH5Box({ commands, maxCommandCalls })`，返回时命令已经在 PATH 上。`boot()` 在挂好镜像（与快照的层）之后、返回之前注册，所以第一个进程起来时它们就在。

### 处理函数拿到什么（`HostCommandContext`）

| 字段 | 说明 |
|---|---|
| `name` | 注册的名字 |
| `argv` | 参数，`argv[0]` 是名字 |
| `env` | 环境变量（对象，不带原型：盒里起什么名字都是变量本身，`__proto__`、`constructor` 也是。`ctx.env.hasOwnProperty(…)` 这类继承来的方法没有，用 `Object.hasOwn(ctx.env, …)`、`name in ctx.env` 或先展开 `{ ...ctx.env }`；kernel-review.md K3） |
| `cwd` | 进程的工作目录 |
| `pid` | 进程号 |
| `cmd` | 所属命令，与审计事件的 `cmd` 同值：`box.exec()`/`box.run()` 返回的 pid；shell 会话里的一条命令是负数；没有时为 `null`。用来把一次调用和审计流、agent 的工具调用对上 |
| `stdin` | `read()`（一次至多 64 KiB，`null` 是结束）、`text()`、`bytes()`（读到结束）、`readable`（`ReadableStream`，拉一次读一次）、`isTTY` |
| `stdout`、`stderr` | `write(text 或 bytes)`：box 有空位时兑现；`writable`（`WritableStream`，例如 `res.body.pipeTo(ctx.stdout.writable)`）；`isTTY` |
| `signal` | `AbortSignal`，进程先于处理函数结束时触发（见“结束与中止”） |
| `box` | 这个 box。处理函数可以反过来用它跑命令（包括再调一个注册命令）、读写文件，不会死锁 |

### 返回什么

| 返回 | 结果 |
|---|---|
| 不返回值 | 退出码 0 |
| 数字 | 退出码（`& 0xff`；不是整数时为 1） |
| 字符串或 `Uint8Array` | 原样写到 stdout（不补换行），退出码 0 |
| `{ stdout?, stderr?, exitCode? }` | 各自写出，退出码默认 0 |
| 抛错 | stderr 写 `<名字>: <消息>`，退出码 1；错误对象带非零整数 `exitCode` 时用它 |

处理函数结束之前写的输出都先送到，进程再退出。中止之后的写入、读取被拒绝，返回值和抛错被忽略。

## 语义

**在 box 里是什么。** 注册 `x` 就是在 `/usr/local/bin/x` 放一个两行的脚本：`#!/bin/toolbox hostcmd` 和一行注释（`cat $(which x)` 能看出它是什么）。于是 `x a b` 跑的是 `toolbox hostcmd /usr/local/bin/x a b`；桩把 comm 设成 `x`，`ps`、`box.processes()` 显示 `x`，`/proc/<pid>/cmdline` 是上面那一行（同 Linux 对脚本的做法）。每个镜像都有 `/bin/toolbox`（`tools/mkrootfs.mjs`），带 BusyBox 的也一样。

**同名。** `/usr/local/bin` 在 PATH 里排在 `/usr/bin`、`/bin` 前面，所以注册 `git`、`ls` 会盖过镜像里的同名命令；注销后原来的又露出来。按绝对路径（`/usr/bin/git`）调用的不受影响。

**不覆盖别人的文件。** `/usr/local/bin/<名字>` 已经有一个不是它的桩的东西（用户放的、`pip`、`npm -g` 装的，或者快照带来的）：

- `registerCommand` 以 `EEXIST` 拒绝，原来的文件不动；
- `boot({ commands })` 里的这个名字跳过并记一条 warn（浏览器里在控制台，`[h5box] host command x is not registered: …`；Node 里经平台的 `log`），其他命令照常注册，`box.commands()` 只列真正注册上的。

**桩只属于这次启动。** 它不进检查点、不进导出的快照；回滚保留它。从导出的快照或 `box.clone()` 起的 box，由它自己的 `commands` 再注册（`clone()` 带上 boot 时的 `commands`，同一组处理函数，用 `ctx.box` 区分；运行时注册的不带）。程序就地改写桩（`cp mytool /usr/local/bin/x`、`echo … > /usr/local/bin/x`）之后，它就是一个普通文件：进检查点与导出，注销时不删它，再注册这个名字会 `EEXIST`（`MemFile.volatileUntilChanged`）。

**stdin 按需读。** 处理函数不读，桩就一个字节也不从 stdin 读：终端上提前敲给下一条命令的输入、管道里给后面的程序的数据，都留在原处。处理函数读一次，桩就读一次（至多 64 KiB）交给它；读到结束（或读出错）之后 `read()` 一直给 `null`。stdin 是终端而命令在后台时，读它会照常 `SIGTTIN`。

**输出有背压。** 每次 `write()` 拆成至多 64 KiB 的块逐块送；box 里等着桩取走的超过 256 KiB 时，`write()` 等到桩取走再兑现。桩把数据写进 stdout，管道满了它就停在写上，于是一个不读的下游会一路挡住处理函数，内存里不攒（几十 MiB 流过时，每个调用在内核里至多约 320 KiB）。同一个调用的 stdout 与 stderr 按写的先后送出。处理函数在等 stdin 时写的东西（提示、进度）照常先出去。

**结束与中止。** 进程先于处理函数结束时，`ctx.signal` 触发，`reason` 是 `H5BoxError`（`code` 为 `ECANCELED`），消息写明怎么结束的，例如 `x ended before its handler did: killed by SIGINT`。包括：

- 终端上的 Ctrl-C，`kill`，`box.kill`/`box.terminate`；
- `box.exec` 的 `timeoutMs` 与 `signal`，agent 工具的超时（它们结束整条命令）；
- 命令组的 CPU 上限；`timeout(1)`；
- 下游关掉管道（`SIGPIPE`）；忽略了 `SIGPIPE` 的写失败时，桩同 `cat` 报 `write error` 退出 1；
- 回滚检查点（先结束所有进程）；
- `box.shutdown()`（`reason` 的消息是 `the box was shut down`）。

Ctrl-Z 只是让进程停下，调用照常进行（输出写不出去时处理函数的 `write()` 等着），`fg` 之后继续。

**处理函数一直不返回。** box 里的进程停在读设备上，这个等待可以被信号打断：Ctrl-C、`kill`、超时都能结束它，随即 `ctx.signal` 触发。

**注销与再注册。** `unregisterCommand` 删掉桩（还是它的桩时）；正在进行的调用照常跑完。之后在 PATH 上找不到它（shell 报 command not found，127）；直接 `toolbox hostcmd x` 得到 `x: not a command of this box's host application (any more)`，127。再注册同一个名字换掉处理函数与说明，桩不动。

**同时进行的调用有上限。** 默认 32 个（`maxCommandCalls`），按“嵌入方还没回答的调用”数；再多一个的调用立即失败：桩报 `x: too many calls to the host application are in progress; try again later`，退出 126。选失败而不是排队：box 里一个程序可以开很多描述符各发一条调用，上限保证嵌入方同时只跑这么多个处理函数；排队的话，几个一直不返回的处理函数会让后来的调用都无声地挂住，失败则当场说清原因，脚本和 agent 可以稍后重试。

**与 box 里其他东西。**

- 资源上限：桩是普通进程，计进进程数、任务数和内存（toolbox 很小）；它几乎不用 CPU。处理函数在嵌入方花的时间不算 box 的 CPU，墙上时间用 `timeoutMs` 管。
- 审计：桩的 `exec`/`exit` 照常记录（`argv` 是 `/bin/toolbox hostcmd /usr/local/bin/x …`）；`ctx.cmd` 与这些事件的 `cmd` 相同。
- 处理函数里用 `ctx.box`：事件在一个微任务里处理，不在发出它的内核调用之中，所以处理函数（以及它的 abort 监听）可以随意调用 box 的方法。

**给 agent。** `readAgentNotes(box)`、`withAgentNotes(box, …)`、`AgentToolkit.notes()`（以及远程通道与 MCP 给出的环境说明）在镜像的说明之后附一节 “Commands of the host application”，列出**带 `description` 的**命令；不带说明的（例如拦截 `git` 的替身）不对模型宣传。见 [agent.md](agent.md)。

## 两种宿主

- **页面与 frame**：处理函数是函数，不进 frame；只有名字和说明经 link 到内核 Worker。内核的事件本来就发给嵌入方（frame 模式下是嵌入方的 port），嵌入方的调用也直达内核，所以两种模式的路径相同，处理函数都在嵌入页面里跑。
- **Node**：`LocalLink` 同步派发事件，处理函数在宿主进程里跑；`bootH5Box` 同步注册。

## 协议

`/dev/hostcmd`（字符设备 10:241，`src/kernel/hostcmd.ts`）：每次 open 是一次调用。记录是 8 字节头（u32 类型、u32 长度，小端）加数据；读一次给一条完整的记录（缓冲放不下是 `EINVAL`，同 inotify），写可以分几次拼成一条。

| 方向 | 类型 | 数据 |
|---|---|---|
| 程序 → 设备 | `CALL` 1 | u32 argc、u32 envc、u32 tty（1 stdin、2 stdout、4 stderr 是终端），然后 argc + envc 个 NUL 结尾的串，`argv[0]` 是名字。未注册：`ENOENT`；调用太多：`EAGAIN` |
| 程序 → 设备 | `STDIN` 2 | 回答 `READ`：读到的字节；0 字节是结束 |
| 设备 → 程序 | `READ` 1 | u32：至多读这么多 stdin |
| 设备 → 程序 | `OUT` 2、`ERR` 3 | 写到 stdout、stderr 的字节（相邻的同类小块合并到 64 KiB） |
| 设备 → 程序 | `EXIT` 4 | u32：以它退出 |

桩（`userland/toolbox.c` 的 `hostcmd`）：`open(O_CLOEXEC)`，用 `TCGETS` 判断三个标准流是否终端，写 `CALL`，然后循环读记录：`OUT`/`ERR` 写到 fd 1/2；`READ` 时 `poll` 设备与 fd 0，设备有记录先处理，否则读一次 fd 0 回 `STDIN`；`EXIT` 照码退出。不装信号处理，信号按默认动作。

服务层（`KernelService`）：`hostCommandRegister`、`hostCommandUnregister`、`hostCommandList`、`hostCommandMaxCalls`、`hostCommandRead`、`hostCommandWrite`、`hostCommandExit`；事件 `hostcmd`（一次调用）与 `hostcmd-end`（进程先结束了）。设备关闭时嵌入方还没回答，就是 `hostcmd-end`；内核挂着的读写以 `ECANCELED` 拒绝。没有新的内核调用，WALI 适配层与通道头都没动：数据就是 `read`/`write` 的字节。

## 安全边界

- **box 里任何进程都能调用。** PATH 上的文件不是门禁：直接 `toolbox hostcmd x`、自己打开 `/dev/hostcmd` 都能调。不想让 box 里的代码用的能力，就不要注册成命令。
- **输入不可信。** argv、stdin、环境变量来自沙箱里的代码（可能是模型写的，可能被它读到的网页、文件引导过）。处理函数要校验参数；有副作用的操作（花钱、发消息、改用户的数据）要自己鉴权、限流，必要时问用户。
- **输出进沙箱。** 处理函数写出的东西 box 里的程序都能读，不要把凭据原样写回去。用页面持有的凭据调后端时，凭据留在处理函数里，只把结果交回。
- **环境变量会交给嵌入方。** box 里设的环境变量（可能有用户放进去的令牌）随调用到处理函数；不需要的不要记录、转发。
- **并发与耗时。** 同时进行的调用有上限（默认 32）；每个处理函数在嵌入方的线程上跑，同步的重活会卡住页面，请用异步。
- **frame 模式**不改变上面任何一点：处理函数在嵌入页面里，以嵌入页面的权限运行。

## 数字

**Worker 复用之后**（0792e7a；`tests/integration/workers.test.ts` 与浏览器步骤里量的，见 [process-start.md](process-start.md) 的“压力测试”）：

| 每次调用（中位数 / 平均） | 复用（默认） | 关掉复用 |
|---|---|---|
| Chromium 页面与 frame，嵌入方直接调 | 2.0–2.3 ms（p95 2.9–4.0 ms） | 7.1–8.3 ms |
| Chromium，`sh` 循环里调 | 3.8–4.4 ms | 10–11 ms |
| Node 宿主，嵌入方直接调 | 1.4 ms | 22 ms |
| Node 宿主，`sh` 循环里调 | 5.3 ms | 34 ms |

与起一次 `/bin/true` 相当。复用开、关两个 box 里各连调 300 次、被 SIGTERM/SIGKILL/SIGINT 结束 10 次、`hang | hang` 整组被 SIGKILL 5 次：每次调用恰好到处理函数一次，被结束的都中止，中止原因两边一样（中止靠桩进程退出时关掉 `/dev/hostcmd` 的描述符，与 Worker 是否复用无关）。

**复用之前**（70d3e17，本机 4 核容器；浏览器的数是四轮——带与不带 `demo/apps` 的全套各一轮、单跑两轮——的范围）：

| | Node 宿主 | Chromium 157，页面 | Chromium，frame |
|---|---|---|---|
| 嵌入方经 `box.exec(['x'])` 调一次（平均 / p95） | 与 `/bin/true` 相同，约 50 ms（起 Worker） | 9.6–13.2 / 13.7–18.9 ms | 9.8–11.3 / 12.7–16.3 ms |
| 同样起 `/bin/true`（BusyBox 的；只有 toolbox 时是 toolbox 的） | | 11.6–12.4 / 16.1–18.2 ms（toolbox 的 10.3 / 14.5 ms） | 11.5–13.0 / 15.5–19.3 ms（toolbox 的 10.2 / 18.3 ms） |
| BusyBox 的 shell 里连着调 50 次，每次 | — | 17.3–18.8 ms（`/bin/true` 19.0–20.2 ms） | 16.4–17.9 ms（`/bin/true` 17.7–19.5 ms） |
| 50 MiB 从一个宿主命令流到另一个 | 0.48–0.54 s | — | — |
| 8 MiB 到 `wc -c` / 流过两个宿主命令 | — | 134–159 / 139–230 ms | 133–177 / 165–211 ms |

- 一次调用的成本基本就是起一个进程：桩（85 KB 的 toolbox）比 BusyBox 的 `/bin/true` 还便宜一点；设备本身是三个系统调用（open、写 `CALL`、读 `EXIT`）和两条消息。Node 宿主里那时起进程慢（约 50 ms），Worker 复用之后降到上面的 1.4 ms。
- 不读输出的下游挡住处理函数时，处理函数交出去的不超过 1 MiB（测试断言：管道、桩手里的一条记录和内核的队列）。

## 远程通道（以后）

服务器上的 agent 注册“由服务器实现的命令”第一期不做，位置已经留好：页面 API 只是一个处理函数，远程注册就是页面的 `serveToolkit` 注册一个转发的处理函数，内核与桩不用改。要加的是：

- 协议（版本 1 之内的可选操作）：`hostcmd.register`（服务器→页面，只认页面 `allow.commands` 名单里的名字）；`hostcmd.call`、`hostcmd.stdin`、`hostcmd.end`（页面→服务器）；`hostcmd.read`、`hostcmd.write`、`hostcmd.exit`（服务器→页面）；数据走现有的 DATA 帧和额度。
- 断线：进行中的调用 stderr 写一行“与服务器的连接断了”、退出 255；重连之后由服务器重新注册。
- 文档：远程注册的命令同样是不可信输入的入口，服务器一侧照样鉴权。

## 限制

- 窗口大小（`TIOCGWINSZ`）不交给处理函数；`isTTY` 只说三个标准流是不是终端。
- 处理函数不能向进程发信号或改它的退出方式（只有退出码）；要结束，就返回。
- 一次调用只有 stdin、stdout、stderr 三个流，不传其他描述符。
- 名字限于 `[A-Za-z0-9_][A-Za-z0-9._+-]*`（至多 128 个字符），不能以 `-` 开头、不能带 `/`。
- `/usr/local/bin` 要在 box 的内存文件系统里（那里挂了外部存储时注册失败）；`/bin/toolbox` 要在（每个镜像都有）。
- 浏览器步骤在三种浏览器都过：工作站上 `^87-` 在 Firefox、WebKit 各 3 步全过（e7bce88），整套回归（7ff9a5b）里 Firefox 250/250、WebKit 的这一组也过；上面的数字只在 Chromium 与 Node 里量过。

## 测试

- `tests/unit/hostcmd.test.ts`：设备的记录（分几次写的 `CALL`、不合协议的写入、缓冲太小）、输出合并与拆分、水位、按需 stdin、`EXIT` 之后、未回答就关闭时的 `hostcmd-end`、调用数上限；嵌入方一侧对着假的 link：返回值与抛错、拆块与顺序、只在要时读 stdin、中止之后拒绝写入并忽略结果、注册失败保留原处理函数、boot 时跳过被占的名字。
- `tests/integration/hostcmd.test.ts`（Node）：只用 toolbox 的镜像跑 argv、环境、cwd、`cmd` 与审计一致、退出码与抛错、按需 stdin（管道与终端上提前敲的输入）、终端上的 `isTTY` 与 Ctrl-C、不读的下游挡住处理函数（不超过 1 MiB）、50 MiB、等 stdin 时输出、kill / 超时 / abort / terminate / CPU 上限 / SIGPIPE / 回滚 / 关闭 box 时中止、`ps`、处理函数里用 `ctx.box`、运行时注册与注销、盖过镜像的同名命令、不覆盖别的文件、桩不进导出而改写后进、boot 时跳过被占的名字、调用数上限、给模型的说明；带 BusyBox 与 bash 的镜像（没有 `demo/apps` 时跳过）跑 `$(…)` 与管道、`timeout 1`、bash 的作业控制（Ctrl-Z、`fg`、Ctrl-C）、agent 的 bash 工具与它的超时。
- `tests/e2e/steps/87-host-commands.mjs`（三种浏览器）：演示页的 `notify`；页面模式与 frame 模式各起一个 box，跑参数与管道、stdin、抛错、运行时注册、8 MiB 两个方向、超时触发 `AbortSignal`、处理函数里再调命令，并量上表的数字。
