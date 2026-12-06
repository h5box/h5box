# 给 AI agent 用的执行沙箱

agent 的模型循环跑在 box 外面（嵌入方的应用或后端），box 只负责执行：模型发来工具调用，嵌入方交给 box 执行，再把结果交回模型。h5box 不调用任何模型 API，也不需要凭据。

分两层：

- **公共 API 的补充**（`h5box`、`h5box/node`）：`box.exec()`、进程的标准输入流、`box.kill()`/`box.terminate()`。
- **agent 模块**（`h5box/agent`，即 `dist/agent.js`，源码在 `src/agent/`，只依赖公共 API）：跨调用保持状态的 shell 会话、后台进程、文件工具、桌面工具（默认关），以及对接 Claude、OpenAI 和通用函数工具的适配层。

本文讲模型循环和 box 在同一个页面或同一个 Node 进程里的情形。模型循环在所有者的后端、box 在最终用户的浏览器里，或者要用 MCP 接入，见 [agent-remote.md](agent-remote.md)。

**页面拿不到共享内存时**（Firefox、Safari 里嵌入页面不能跨源隔离）：`boot({ fallback: 'lite' })` 给一个精简 box（[lite.md](lite.md)）。它是 JavaScript 模拟的 bash 加内存里的文件，没有真实程序，`box.mode` 为 `'lite'`。

- 下面的工具照常用：`new AgentToolkit(box)` 不用分支，bash 工具、文件工具、grep 与 glob、宿主命令、环境说明都在。
- 给模型的说明写明这是受限的 shell：有哪些命令，没有 git、python、node，不能联网、不能起服务。
- 检查点工具不交给模型：`genericTools(kit)`、MCP 自动去掉，Claude 用 `claudeTools({ checkpoints: kit })`；判断用 `kit.offersCheckpoints`。
- 后台任务（`kit.jobs`）以 `EOPNOTSUPP` 拒绝。
- 会话保留工作目录和变量，不保留函数和别名。

## 公共 API

### `box.exec(command, options)`

运行到结束，收集输出。`command` 是字符串时用 `/bin/sh -c` 运行；是数组时按 `PATH` 找程序，参数不经过 shell。

```ts
const r = await box.exec('make test', { cwd: '/root/proj', timeoutMs: 60_000 });
// { stdout, stderr, exitCode, signal, timedOut, aborted, truncated, pid, durationMs }
```

| 选项 | 说明 |
|---|---|
| `cwd`、`env` | 工作目录；`env` 叠加在 `box.env` 之上 |
| `stdin` | 字符串或字节。不给时标准输入是空的，读它的程序立即读到 EOF，不会挂住 |
| `timeoutMs` | 超时后结束这条命令起的整个进程树：先 SIGTERM（带 SIGCONT），`killGraceMs`（默认 2000）后对剩下的发 SIGKILL |
| `signal` | `AbortSignal`。中止时的处理同超时，结果里 `aborted: true`，不抛错 |
| `maxOutputBytes` | stdout、stderr 各自保留的字节数，默认 1 MiB。超出时保留前一半和后一半，中间换成一行 `[... N bytes omitted ...]`（按 UTF-8 字符边界切开） |
| `onStdout`、`onStderr` | 输出一到就回调，给的是全部输出，不受上限截断 |
| `encoding: 'buffer'` | stdout、stderr 以 `Uint8Array` 原样返回（二进制输出） |
| `shell` | 字符串命令用的 shell，默认 `/bin/sh` |
| `writable` | 写要授予的挂载（`box.mount(…, { writable: 'granted' })`）的挂载点：这条命令和它起的进程能改它们，到命令结束为止；结束时收回，授予期间写的在结果落定前写回，没能写回的列在 `writeBackErrors`（[local-dir.md](local-dir.md) 的“写要授予”）。不是外部存储的挂载点 `EINVAL` |

被信号结束时 `exitCode` 为 `null`，`signal` 是信号名（`'SIGKILL'`）。

命令里用 `&` 放到后台的子进程：命令正常结束时它们继续运行，超时或中止时一并结束。

### 进程控制

- `box.run(path, args, { openStdin: true })`：标准输入保持打开，用 `process.writeStdin(data)` 写入（管道满时等待），`process.closeStdin()` 后程序读到 EOF。不加 `openStdin` 时，程序读完 `stdin` 给的数据就到 EOF。
- `box.kill(pid, signal)`：同 kill(2)，pid 为负时发给进程组；没有这个进程时以 `ESRCH` 拒绝。
- `box.terminate(pid, { graceMs })`：结束一个进程，连同它的后代以及它领头的进程组：先 TERM，宽限期后 KILL，全部消失才返回。从宿主启动的进程各自是新会话和新进程组的首进程。
- `box.processes()` 的每一项多了 `pgid`、`sid`。
- `box.stopPortal(port, { graceMs })`：按端口停掉在监听的服务，连同起它的那条命令（会话里 `npm run dev &` 起的 npm、sh、node 一起，会话 shell 和别的服务不动）；`onPortal` 的 `pid` 是监听的进程。不要拿进程组号 `box.kill(-pgid)` 停会话里的后台服务：会话 shell 没有作业控制，后台任务都与它同组。见 [architecture.md](architecture.md) 的“按端口停服务”。

## agent 模块

```ts
import { AgentToolkit } from 'h5box/agent';
const kit = new AgentToolkit(box, { cwd: '/root', timeoutMs: 120_000, maxOutputChars: 30_000 });
```

`AgentToolkit` 持有一个 shell 会话（第一次用时启动）、后台进程和文件工具，把每个结果写成给模型看的文本（`{ content, isError }`）：

- 去掉终端转义序列；`\r` 刷新的进度条只保留最后一次的内容。
- 超过 `maxOutputChars`（默认 30000 字符，约 30 KB，可配置；公共 API 是每路 1 MiB）的输出保留头尾，注明省略了多少，并告诉模型怎样拿到其余部分：
  - 命令输出：重定向到文件（`cmd > /tmp/out.txt 2>&1`），再分段读（`sed -n '1,200p' /tmp/out.txt`）。
  - 读文件：用 offset 和 limit 分段读。
  - 搜索：缩小路径或 glob。
  - shell 会话每路只留一半，stdout 与 stderr 合起来不超过上限。
- 二进制输出不原样给出，而是说明有多少字节，并建议用 `od` 查看。
- 退出码不为 0 时在末尾写明 `Exit code N.`。
- 超时写明多久、被中断了；被中止时写明它起的进程都已结束、共几个（含后台的）；shell 被换掉时写明原因和保留了什么。
- 出错时以 `Error:` 开头说明原因，`isError: true`。

`kit.close()` 结束会话和所有后台进程。

另有：

- `kit.exec(command, options)`：同 `box.exec`。
- `kit.notes()`：环境说明，见下文。
- `kit.shell()`：取会话。会话被 `close()` 之后，下次使用时重开一个。
- `kit.checkpoint()`、`kit.rollback(id, { processes })`、`kit.dropCheckpoint(id)`、`kit.checkpoints()`：给嵌入方的检查点，同 `box.snapshot()` 等（[snapshots.md](snapshots.md)）。回滚默认先结束全部进程；会话下一条命令时在原目录、带着导出的变量重开，后台进程的结局是被信号 9 结束。

`AgentToolkit` 继承基类 `Toolkit`。给模型的文本都在基类里，它只要求子类提供 `files`、`jobs`、`shell()`、`exec()`、`close()` 和上面四个检查点方法。

- 适配层（Claude、OpenAI、通用工具、MCP）接受任何 `Toolkit`。检查点工具只在 `kit.offersCheckpoints` 时给出：`options.checkpoints` 开着，而且 box 能建检查点（精简 box 不能，[lite.md](lite.md)）。
- 跨连接使用远程 box 的 `RemoteToolkit` 也是一个 `Toolkit`（[agent-remote.md](agent-remote.md)），同样的调用给出逐字相同的结果。
- 工具出错时抛 `ToolError`。判断要用 `isToolError(err)`，`instanceof` 不行：`dist/agent.js` 与源码各有一份类，`isToolError` 两份都认。

### shell 会话（`ShellSession`）

语义同 Claude 的 bash 工具：工作目录、环境变量、shell 变量、函数、别名和后台任务（`&`）都在调用之间保留。

```ts
const sh = await ShellSession.start(box, { cwd: '/root' });
await sh.run('cd /tmp && export X=1 && f() { echo hi; }');
const r = await sh.run('pwd; echo $X; f');   // { output, stdout, stderr, exitCode, timedOut, aborted, truncated, restarted, durationMs, ended }
await sh.restart();                          // 干净的新 shell
await sh.close();
```

**实现方式**

- 跑的是交互式 bash（`--norc --noprofile --noediting -i`），没有 bash 时用 BusyBox 的 `sh -i`，标准输入是一条管道。
  - `--noediting` 关掉输入回显，`PS1`、`PS2`、`ENV` 置空。
  - 默认环境另有 `TERM=dumb`、`PAGER=cat`、`GIT_PAGER=cat`。
  - 只有 toolbox 的镜像起不了会话（toolbox 的 shell 没有 `.`、函数和 `trap`），`start()` 会报错说明。
- 每条命令写进会话目录（`/tmp/.h5box-agent/<id>/cmd.sh`），向 shell 发送 `. cmd.sh </dev/null; __h5box_mark N $?`：
  - 命令在 shell 自身里执行，所以状态保留。
  - 读标准输入的命令拿到 EOF，不会吃掉后面的命令。
  - 标记函数把带随机串的 `<<h5box:…:N:状态>>` 先打到 stdout、再打到 stderr；标记从输出里切掉。输出只按标记归属，不按时间猜：
    box 按写入的先后送出每一次写，这条命令写的都在两个标记之前，所以先到的那个（stdout 的，那一路被永久重定向时 stderr 的）就结束
    这条命令，另一个到了丢掉。两条命令之间到的（后台任务的）归下一条命令，停止一条命令期间的例外（见“中止”）。
  - 标记函数 `return` 原状态，所以下一条命令里的 `$?` 不变。
  - 每条命令结束时把 `export -p` 和 `$PWD` 存进会话目录。
- **这条命令起的进程**：每条命令开始时 `box.startCommand(shell)` 开一个组（结果里的 `cmd`），命令执行期间 shell 起的进程、
  以及它们再起的，都进这个组，之后怎样都不出组：放到后台的、`setsid` 另开会话的、双重 fork 后被 1 号进程收养的、`nohup` 的
  都在；别的命令、别的会话、`box.exec()`、`kit.jobs` 起的进程各在自己的组里，不会算进来。
- **写要授予的挂载**：`sh.run(cmd, { writable: ['/mnt/project'] })` 让这条命令的组，**和 shell 自己**在这条命令开着期间（重定向、内建命令是 shell 进程做的），能改这些挂载；`run()` 落定之前收回（`box.endCommand()`），授予期间写的那时已写回，没能写回的在结果的 `writeBackErrors` 里。下一条不带 `writable` 的命令对它们就是只读的，shell 自己留着的描述符也写不进去；这条命令留在后台的进程从此也写不进去。
- **超时**：
  1. 先像终端上按 ^C 那样向 shell 的进程组发 SIGINT。交互式 shell 丢掉这一行、回到读命令，状态 130，会话不受影响；没有作业控制时，后台任务忽略 SIGINT，**照样活着**（模型常把服务器放到后台再在前台等它，超时不该把服务器一起停掉）。
  2. shell 在 `killGraceMs`（默认 1000）内没回来（命令忽略 SIGINT）的，对这条命令的组发 TERM，再发 KILL。
  3. 仍不回应，或命令自己 `exit`、`exec` 掉了 shell 的，换一个新 shell：回到存下的目录、恢复导出的变量，并在 `restarted` 里说明缘由和丢掉了什么（未导出的变量、函数、别名、旧 shell 的后台任务）。
- **中止**（调用方的 `signal`，用户点了“停止”）：同样先发 ^C（等 shell 回来期间每 50 ms 对组里的进程再发一次，正在 fork 与 exec
  之间的进程会漏掉第一次），然后**无论 shell 回没回来**都结束这条命令的整个组：前台的、后台的、孙进程、脱离了 shell 的。
  shell 不换：工作目录、变量、函数、更早的命令留下的后台任务都在，下一条命令里 `$?` 是 130。随后让 shell 读两行（`jobs >/dev/null`
  和一个标记），它收掉这些进程、从作业表里删去（不然 ash 的 `jobs` 会在之后的命令里列出 “Terminated”）。从这条命令的标记到这个标记
  之间到的输出都归被中止的这条命令：结束进程的时候 shell 早已给出了标记，这时到的是那些进程最后的输出、shell 对它们说的话（BusyBox
  1.36 的交互式 ash 在等下一行时被信号打断读，就往 stdout 写一个换行：后台任务被结束、SIGCHLD 到达时 ash 若已在等下一行就会这样）。
  这样归属从发出 ^C 起算（超时也是，到会话停完这条命令为止），不等会话听到标记：内核一轮里接连处理几个进程的调用，shell 写标记和作业
  紧接着写的同一轮到，会话的代码还没再跑。bash 的 `( … ) &` 子 shell 收到 ^C 时往 stderr 写一个换行，时刻跟 shell 的标记无关，
  以前门槛的负载下偶尔这样跑进下一条命令。^C 若正赶上 bash 在 `wait_for` 里换 SIGINT 的处理函数（装上自己的、还没记下原来的），
  bash 会死于这个信号、会话只好换 shell：这是 bash 自己的竞争（源码那里的注释就这么说），h5box 在系统调用返回时才递送信号，窗口是
  一次调用等内核的时间，命令刚起来就中止时约 200 次碰上一次。box 的 bash 打了 `tools/toolchain/patches/bash-wait-for-sigint.patch`，
  换处理函数时先挡住 SIGINT。本机 Node 里结束 7 个进程（bash）或 5 个（ash）约 30–90 ms。
- 结果的 `ended`：停止这条命令时被结束的、它起的进程（`{ pid, comm }`）。中止时是全部；超时时只有前台的，后台的不在其中。
- `restart()`、`close()` 和换 shell 时，除了 shell 的进程组和后代，也结束它各条命令的组里还剩的进程（脱离了 shell 的也在内）。
- 两次命令之间后台任务的输出，归到下一条命令的输出开头，如同终端上看到的那样。
- 调用排队串行，同一时刻只有一条命令在跑。

### 后台进程（`Jobs`）

`kit.jobs` 或 `new Jobs(box)`。适合起服务器、跑长时间构建，过一会儿再来看（起的服务器也可以按端口停：上面的 `box.stopPortal()`）：

- `start(command)`：启动后台进程，标准输入为空。
- `read(id)`：读上次以来的新输出，未读部分每路保留头尾，默认 256 KiB。
- `wait(id, timeoutMs)`：等到结束或超时，再读输出。
- `kill(id)`：结束整棵进程树。
- `list()`、`forget(id)`、`killAll()`。

### 文件工具（`Files`）

`kit.files` 或 `new Files(box, { cwd })`。相对路径按 shell 会话当前的目录解析（`AgentToolkit` 里如此）。

| 方法 | 说明 |
|---|---|
| `read`、`readText` | 按行范围读（1 起算）。二进制文件和超过 16 MiB 的文件报错，并建议用命令读；`read` 带 `image` 时图片读成给模型的图（见“读图片”） |
| `write` | 整个写入，缺的目录一并建 |
| `replace` | 精确替换：匹配不到时报“没有匹配”，若去掉首尾空白能匹配也会指出；匹配多处时报次数和各处行号，除非 `replaceAll` |
| `insert` | 在第 N 行之后插入（0 为开头），行号越界时说明文件共几行 |
| `list` | 列目录，可指定深度和是否含隐藏项 |
| `info` | stat |
| `remove` | 删除文件；`recursive` 时连同目录里的一切 |
| `glob` | 按 glob 模式找文件（picomatch） |
| `grep` | 用 JavaScript 正则搜内容，可加文件名 glob、忽略大小写、上下文行、只列文件 |

**grep 和 glob 在宿主侧走树**，不加内核服务，也不调用 box 里的命令：

- 适配层经公共 API 一次一个 `readDirectory`、`stat`、`readFile` 地走树，匹配在嵌入方的线程上做。
- 内核只有一个线程。搜索若在内核里做，一次大搜索会卡住所有进程的系统调用；现在内核每次只处理一条很短的调用，进程的系统调用夹在中间照常得到服务。
- 不依赖镜像里有哪个 `grep`、`find`（toolbox 的 grep 没有 `-r`）。
- 正则是 JavaScript 语法，与 ripgrep 相近，模型熟悉。
- 通配是 ripgrep 风格：`*`、`**`、`?`、`[…]`、`[!…]`、`{a,b}`、`\` 转义；不支持扩展通配（`+(…)`、`@(…)`、`!(…)` 等），
  `( ) | + "` 都是普通字符（grep 的 `glob` 以 `!` 开头时是排除，同 `rg -g`）；模式最长 1024 个字符，超过报错。
  原因：picomatch 的扩展通配和正则分组遇到构造的文件名会回溯数秒（GHSA-fc5q-39xc-vjpf），匹配又跑在嵌入方的线程上。
- 通配的形状有上限（`files.ts` 的 `globShape`），超了报错并说明怎么拆。glob 工具与 grep 的 `glob` 用同一个检查：
  - 重复通配至多 2 个：每个 `**`、每个路径段里第一个之后的 `*` 各算一个（`*.test.*`、`**/node_modules/**` 正好 2 个）。
  - 花括号后面还有通配时，它的分支能以几种方式在同一位置匹配、并且都接得上后文，后面的匹配就要重做几遍。
    这个数乘以 4 的“重复通配个数”次方至多 16，即 2 个重复通配时只许 1 种。末尾的花括号（`*.{ts,tsx}`）不算。
    - 分支都是字面、花括号后面紧跟字面字符 X 时，短分支 c 与长分支 b 同时成立要求 c 是 b 的前缀且 b 在 c 之后的字符正是 X。
      所以 `**/{test,tests}/**/*.ts`、`**/{src,lib}/**` 只算 1 种，`{a,a}/`、`{a,a/b}/` 算 2 种。
    - 后面紧跟通配或另一个花括号时，只要一个分支是另一个的前缀就算（`{a,aa}*` 算 2 种）；分支里带通配时按分支数算。
  - 依据：箱子里的程序能造出 255 字符的文件名、4096 字符的路径，在这些路径上量一次失败匹配的最坏耗时。工作站（8 核，Playwright 1.63），
    冷 / 热，ms：

    | 模式 | Node 22 | Chromium 153 | Firefox 155 | WebKit 26.6 |
    |---|--:|--:|--:|--:|
    | `*a*a*b` | 7.1 / 1.1 | 1.2 / 1.1 | 8.8 / 8.2 | 1.9 / 1.4 |
    | `*a*/*a*/*b` | 8.9 / 8.8 | 10.3 / 9.8 | 8.4 / 8.3 | 12.7 / 11.6 |
    | `**/a/**/*b` | 8.4 / 8.3 | 9.7 / 9.4 | 8.2 / 8.2 | 47.0 / 32.0 |
    | `**/*/**/*b` | 9.2 / 8.7 | 11.1 / 8.9 | 8.2 / 8.1 | 44.9 / 31.9 |
    | `**/{a,ab}/**/*b` | 8.8 / 8.7 | 8.9 / 8.6 | 9.1 / 9.1 | 47.0 / 32.2 |
    | `**/{test,tests}/**/*b` | 2.5 / 2.4 | 2.4 / 2.2 | 2.1 / 2.0 | 18.2 / 14.2 |
    | `**/*.ts`（常用） | 0.05 / 0.01 | 0.04 / 0.01 | 0.04 / 0.01 | 0.20 / 0.04 |
    | `**/*a*a*b`（超限，被拒绝） | 15.7 / 15.3 | 17.1 / 18.4 | 13.3 / 13.3 | 35.1 / 22.5 |

    Chromium、Firefox 与 Node 同档，上限以内最慢 8–11 ms；WebKit 慢 4–5 倍（热约 32 ms、冷 45–47 ms），仍在 50 ms 的让出切片之内。
    再往上涨得很快（Node 22，4 核云端容器）：`*a*a*a*b` 约 0.6 s，`**/a/**/a/**/b` 约 4.8 s，真有歧义的 `**/{a,a}/**/*b` 约是
    `**/a/**/*b` 的两倍、被拒绝；那台机器上上限以内最慢的是 14–25 ms。picomatch 不展开花括号，正则的长度不随分支组数指数增长。
- 一次 glob 或 grep 至多走 10 秒（`ToolkitOptions.searchTimeMs` 或 `FilesOptions.searchTimeMs`，单调时钟）：到时间就停下，把已经找到的
  结果交给模型并注明“结果不完整、请缩小范围”（结果里的 `stoppedAfterMs`）。上限内的模式在很深的树上仍会逐层累加耗时
  （每个目录都要匹配一次），这一条兜住总时长。远程时搜索在页面上跑，用页面那个 toolkit 的设置。
  远程调用的超时（`callTimeoutMs`，默认 120 秒）若比页面一侧的 `searchTimeMs` 短，调用会先超时、拿不到部分结果，
  所以要让 `searchTimeMs` 小于它。
- 走树和逐个文件匹配时，每占用线程 50 ms 就让出一次事件循环（`walk.ts`），页面在搜索期间照常响应。
  让出用的是新的宏任务（Node 的 `setImmediate`，页面上一个用完就关的 MessageChannel），不用定时器：
  隐藏的页面里定时器至多每秒一次，远程时托着 box 的页面常在后台。

代价是文件内容要拷过 Worker 边界，因此：

- 不进 `/proc`、`/sys`、`/dev`，也不跟随符号链接。
- 跳过二进制文件和超过 4 MiB 的文件，结果数有上限（默认 200 条匹配、1000 个路径）。

默认跳过的内容与代码搜索工具一致（`src/agent/walk.ts`）：

- **`.gitignore`**：用 [ignore](https://github.com/kaelzhang/node-ignore)（git 的写法，含否定规则、只匹配目录的 `dir/`）解析。
  - 各级目录自己的 `.gitignore` 对其下生效，深的覆盖浅的。
  - 从仓库根（往上第一个含 `.git` 的目录）到搜索起点之间各级的 `.gitignore` 也生效。不在仓库里时，只用搜索范围内的。
  - 点名要搜的路径即使被忽略也照搜（同 rg）。
- **`node_modules`**：没有 `.gitignore` 时也跳过。
- **隐藏文件**：名字以 `.` 开头的不搜。`.git` 无论如何都不进。

开关：

- `hidden: true` 搜隐藏文件。
- `noIgnore: true` 不看 `.gitignore`，也不跳过 `node_modules`。
- glob 的模式本身点名了隐藏目录或 `node_modules` 时（`.github/**`、`node_modules/x/**`），会自动进去。
- 通用工具里两个开关叫 `hidden`、`no_ignore`。

**代价的测量**：`tests/e2e/agent-bench.mjs`，Chromium 153，本机 4 核容器。

- 测试树：每个目录 100 个文件，每个约 1 KB，1% 的文件含 `needle`，glob 的模式是 `**/*.ts`（四分之一的文件匹配）。
- 主线程停顿：页面主线程用 MessageChannel 计时器量到的最长停顿，同时记录 Chromium 报的 longtask。
- 内核调用：搜索进行期间每 20 ms 调一次由内核处理的 `box.processes()`，取最长的一次，看进程的系统调用要等多久。

| 方式 | 文件数 | glob | grep | BusyBox `find`（box 里） | BusyBox `grep -rn`（box 里） |
|---|---|---|---|---|---|
| 页面 | 5 千 | 11 ms | 170 ms | 182 ms | 377 ms |
| 页面 | 5 万 | 36 ms | 1590 ms | 659 ms | 2235 ms |
| frame | 5 千 | 5 ms | 211 ms | 193 ms | 308 ms |
| frame | 5 万 | 66 ms | 1854 ms | 692 ms | 2349 ms |

- 所有情形都没有 longtask（≥ 50 ms），主线程最长停顿 12 ms。
- 搜索期间内核调用最长 12 ms，空闲时 5–6 ms，BusyBox 搜索期间 6–10 ms：宿主侧的搜索没有卡住内核。
- 宿主侧 glob 比 box 里的 `find` 快一个数量级，因为只读目录、不读文件；grep 比 BusyBox 快约 30%。
- 所以 grep 和 glob 都留在宿主侧。

镜像里有 `rg` 时，这个脚本会自动加测 `rg --files` 和 `rg -n`。如果 5 万个文件的树上 `rg` 明显更快（两倍以上），再给 grep 加一条走 `rg --json` 的路，结果格式保持不变；没有 `rg` 时仍用现在的实现。

### 读图片

模型做网页、处理图片时要看自己产出的图（截图、画的图表、素材）。读文件的工具（通用的 `read_file`、Claude 的 `view`）读到
PNG、JPEG、WebP、GIF 时把图交给模型（`ToolOutput.images`），配一行文字；嵌入方不必另写读图的工具。实现在 `src/agent/image.ts`。

- **认图按文件开头的字节**，不看扩展名。SVG 是文本，照旧按行读；PDF 等别的二进制文件照旧报 `… is a binary file`。
  文字文件恰好以 `GIF89a` 之类开头的（看起来不像二进制），照旧当文本读。
- **宽高从文件头读**（PNG 的 IHDR，JPEG 的各种 SOF，WebP 的 VP8、VP8L、VP8X 三种，GIF 的逻辑屏幕），不信任别处给的数：
  缩出来的图、嵌入方 `resize` 给的图、远程页面传来的图，类型与宽高都从它们自己的字节读。
- **结构走一遍**：PNG 逐块核 CRC 到 IEND，JPEG 走到 EOI，GIF 走到尾块（只缺尾块字节的照收，浏览器也照显示），WebP 按 RIFF
  块走、VP8X 的画布须与图一致。截断或伪造文件头的报清楚的错，不把坏图交给模型的 API（坏图会让整个请求失败）：
  `Error: /root/a.png starts like a PNG image but is damaged (it is cut short); check it with a command such as file`。
- **那一行文字**（英文，同别的工具结果的风格）：路径、原图的类型与宽高、字节数；缩放、转换过的写明成了什么：
  - `/root/shot.png: a PNG image, 1280x800 pixels, 53412 bytes. The image is attached.`
  - `/root/big.png: a PNG image, 3200x2000 pixels, 3793644 bytes. It is attached scaled down to 1600x1000 pixels (PNG, 871769 bytes), to fit within 1600 pixels a side and 3750000 bytes.`
  - `/root/a.gif: a GIF image, 26x14 pixels, 1122 bytes, animated (3 frames). Its first frame is attached (GIF, 1053 bytes).`
  - `offset`、`limit`（Claude 是 `view_range`）对图片没有意义：给了就忽略，文字末尾说一句 `offset and limit do not apply to images and were ignored.`，不报错。
- **动图**：GIF 只给第一帧，按字节切（头、全局色表、第一帧连同它的图形控制块、尾块；去掉循环块），不用解码，Node 里也行。
  Claude 对动图只用第一帧，OpenAI 只收不动的 GIF。动图 WebP、少见的 JPEG（无损、分层、算术编码、非 8 位）模型的 API
  未必解得了，按“要转换”处理（见下）。

**选项**（`ToolkitOptions.images`）：

```ts
new AgentToolkit(box, { images: { maxSide: 1600, maxBytes: 3_750_000, resize } });   // 都可省
new AgentToolkit(box, { images: false });   // 完全照旧：图片也是 binary file
```

| 选项 | 默认 | 依据 |
|---|---|---|
| `maxSide` | 1600 | 长边像素。Claude 的长边上限 1568（4.7 起 2576），OpenAI 的 high 约 2048；再大也被模型一侧缩小，只多花字节。超过 20 张图的 Claude 请求每张限 3000 以内 |
| `maxBytes` | 3750000 | 一张图的字节；其 base64 为 5000000 字节，在最严的单图上限之内（Claude 在 Amazon Bedrock、Google Cloud 上是 base64 后 5 MB，Claude API 自己是 10 MB；OpenAI 只限整个请求） |
| `resize` | 无 | `(bytes, { maxSide, maxBytes }) => Promise<{ data, mimeType, width, height }>`：没有画布时（Node）由嵌入方缩图 |

**缩放**：长边超过 `maxSide`、字节超过 `maxBytes`，或要转换的，交给缩放器：

- 页面里（有 `createImageBitmap` 与 `OffscreenCanvas` 时）用浏览器自己的：整张解码（在浏览器的解码线程，按 EXIF 的方向转正），
  按位图的宽高缩到长边不超过 `maxSide`，先存成原类型（GIF 存 PNG；缩了或要转换时才存这一遍），仍超过字节数的改存 JPEG
  （先铺白底，透明处成白色；质量 0.85，再 0.7），还不行就每次缩到七成再存 JPEG，直到放得下。
- 解码前先看像素数：超过 `MAX_PIXELS`（8192×8192，约 6700 万；4800 万像素的手机照片放得下，解成 RGBA 不超过 256 MiB）的不解码，按“太大”处理，
  嵌入方的 `resize` 也不调。
- 浏览器解不了的（无损 JPEG 在 Chromium 153 里就是）报原因：`…, but it could not be converted here: the browser could not decode it (…); it may be damaged, or of a kind the browser cannot read`。
- 缩出来的图再核一遍（类型、宽高、字节都在上限内，静图），不合就报错，不交给模型。
- 页面没有这两样时（较旧的浏览器）同 Node：不超限的原样给，其余用 `resize` 或回文字。

三种浏览器都有 `createImageBitmap` 与 `OffscreenCanvas`（2D、`convertToBlob` 存 PNG、JPEG、WebP），工作站（Playwright 1.63）
`tests/e2e/steps/83-agent-images.mjs` 实测，`read_file` 一次的用时（含从 box 读文件），页面模式 / frame 模式，ms：

| 图 | Chromium 153 | Firefox 155 | WebKit 26.6 |
|---|--:|--:|--:|
| 3200x2000 截图样 PNG（页面自己编的，0.8–3.8 MB）→ 1600x1000 PNG | 135 / 133（866394 B） | 57 / 52（425651 B） | 249 / 156（466399 B） |
| 2400x1600 左半噪声、右半透明的 PNG（约 5.8 MB），`maxBytes` 1000000 → 1600x1067 白底 JPEG | 167 / 171（242809 B） | 162 / 169（270806 B） | 326 / 280（294718 B） |
| 动图 GIF（3 帧）→ 第一帧（按字节切） | 1 / 2 | 1 / 2 | 1 / 4 |
| 动图 WebP（2 帧）→ 静图（三者都存成 WebP） | 3 / 3 | 3 / 1 | 16 / 3 |
| 无损 JPEG（SOF3） | 解不了，报原因 | 同 | 同 |

**Node 宿主**没有画布：

- 不超限的原样给（动图 GIF 给第一帧）。
- 超限或要转换的回一段文字（`isError: true`），说多大、怎样用盒里的程序做一份能看的再读，命令按上限算好：
  `Error: /root/big.png: a PNG image, 3200x2000 pixels, 3793644 bytes: more than can be shown (at most 1600 pixels a side and 3750000 bytes), and this host cannot scale images. To see it, make a copy that can be shown with a program in the sandbox, if it has one (such as: ffmpeg -i '/root/big.png' -frames:v 1 -vf scale=1600:1000 '/tmp/big-view.png'), and read that.`
  镜像里有 ffmpeg 时这条命令能用（集成测试照它跑过）。
- 给了 `resize` 就用它。

**不是盒里文件的图**（嵌入方自己渲染的 PDF 页、画的图表）要按同样的规矩交给模型时，用 `toolImage()`，不必另写一份缩图：

```ts
import { toolImage } from 'h5box/agent';
const image = await toolImage(bytes, { maxSide: 1600, maxBytes: 3_000_000, name: 'page 3 of report.pdf' });   // 选项都可省
// image: ToolImage = { mimeType, data: Uint8Array, width, height }
```

- 做的事与读文件工具对图片文件做的相同（同一段代码）：不超限的原样返回（动图 GIF 给第一帧），超限或要转换的缩小或转换，缩出来的再核一遍；
  `maxSide`、`maxBytes` 的默认值同上表，`resize` 默认是页面的画布（Node 里没有，要自己给）。
- 给不了时抛 `ToolError`（`isToolError(e)`），消息以 `name`（默认 `the image`）开头：不是这四种图片（`page 3 is not a PNG, JPEG, WebP or GIF image`）、
  文件头像图片但坏了、超过 `MAX_PIXELS`、超限而这里没有能缩图的。消息里不带“用盒里的程序做一份再读”的建议（它不是盒里的文件）。
- `maxSide`、`maxBytes` 不是正整数时抛 `RangeError`。

**审计**：`tool`/`tool-end` 的摘要只有那一行文字，不放图片的字节。

**各适配怎样带图**（它们只产出结构，不调用模型的接口）：

- Claude（`runClaudeTool(s)`）：`tool_result.content` 在有图时是块数组，`view` 读到图片同样：
  ```ts
  { type: 'tool_result', tool_use_id, content: [
    { type: 'text', text: '/root/shot.png: a PNG image, …. The image is attached.' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: '<base64>' } } ] }
  ```
- OpenAI Responses（`runOpenAIToolCalls` 的 `function_call`）：`output` 在有图时是数组（`functionCallOutput()` 也可单独用）：
  ```ts
  { type: 'function_call_output', call_id, output: [
    { type: 'input_text', text: '/root/shot.png: …' }, { type: 'input_image', image_url: 'data:image/png;base64,…' } ] }
  ```
  依据：Responses API 参考的 `function_call_output.output`：字符串或 `input_text`、`input_image`、`input_file` 的数组
  （developers.openai.com/api/reference/resources/responses/methods/create）；函数调用指南“Formatting results”：返回图片或文件的函数
  可以给图片或文件对象的数组（developers.openai.com/api/docs/guides/function-calling）。`detail` 省略即 `auto`。
- 通用函数工具（Chat Completions 一类）：工具消息只能放文字（Chat Completions 参考：“For tool messages, only type `text` is
  supported”）。`runTool` 返回 `{ content, isError, images }`，`content` 照常放进 `role: 'tool'` 的消息；一轮的工具消息之后，
  `toolImagesMessage()` 把这一轮各个结果的图拼成紧随其后的一条 user 消息，每组图前写明是哪次调用、哪个文件（那一行文字）：
  ```ts
  const results = [];
  for (const call of msg.tool_calls) {
    const output = await runTool(kit, call.function.name, call.function.arguments);
    messages.push({ role: 'tool', tool_call_id: call.id, content: output.content });
    results.push({ id: call.id, output });
  }
  const images = toolImagesMessage(results);   // 没有图时为 null
  if (images) messages.push(images);           // { role: 'user', content: [text, text, image_url, …] }
  ```
- MCP（`createMcpServer`）：结果里在文字项后加 `{ type: 'image', data: '<base64>', mimeType: 'image/png' }`。

**远程**（[agent-remote.md](agent-remote.md)）：图在页面一侧读、缩（页面的浏览器解码），上限用服务器一侧 `RemoteToolkit` 的
`images`；字节经 DATA 帧传，服务器一侧按自己的上限从字节核对。页面不给图（旧版本，或页面 `images: false`）时，读图片照旧报
binary file，并加一句说明这个页面不给图、看不到。服务器一侧的 `resize` 不用（页面的 toolkit 自己有 `resize`）。

**精简 box**（`LiteBox`）同样可用：读文件走的是同一套公共 API。

### 给模型读的环境说明

镜像可以带 `/etc/h5box/agent.md`，写给模型看的环境说明（有什么命令、网络情况等）：

- `readAgentNotes(box)` 读出它，文件不存在时返回空串；box 有带说明的宿主命令时，后面再附一节列出它们（见下）。
- `withAgentNotes(box, systemPrompt)` 把它接在系统提示后面。
- 两者都可以传一个 `Toolkit` 代替 box，这时读的是它的 `notes()`：本地的读 `options.notesPath`，远程的由页面读。

### 写要授予的挂载：先问用户，再带授予跑这一条

把用户的项目挂成写要授予（[local-dir.md](local-dir.md) 的“写要授予”），模型的命令默认只能读；要改的那一条由嵌入方问过用户后带着授予跑。授予是嵌入方的决定，不是模型的参数：给模型的工具定义里没有它，适配层（`runClaudeTools`、`runOpenAIToolCalls`、`runTool`、MCP）跑的命令都不带授予，远程通道的服务器也带不了（[agent-remote.md](agent-remote.md)）。

```ts
await box.mount('/mnt/project', { type: 'directory', handle }, { writable: 'granted' });
const kit = new AgentToolkit(box, { cwd: '/mnt/project' });
// 模型调 bash 工具（Claude 的 tool_use）：先问用户这一条要不要改项目，允许了才带授予
const { command, restart } = block.input as { command?: string; restart?: boolean };
const allowed = command !== undefined && (await askUser(`允许这条命令改项目吗？\n${command}`)); // 嵌入方自己的界面
const out = await kit.bash(command ?? '', { restart, writable: allowed ? ['/mnt/project'] : undefined });
results.push({ type: 'tool_result', tool_use_id: block.id, content: out.content, is_error: out.isError });
// 直接用会话也一样：(await kit.shell()).run(command, { writable: ['/mnt/project'] })，结果是 ShellResult
```

- 没带授予的命令改挂载时，命令自己报 `Read-only file system`，模型看得到；环境说明（`/etc/h5box/agent.md`）里可以写一句“改项目要等用户允许”（[local-dir.md](local-dir.md) 的“给 agent 的说明”）。
- 授予期间写的没能写回（用户收回了权限、磁盘满）：`ShellResult.writeBackErrors`；bash 工具在输出后告诉模型哪个文件没存上，`isError: true`。
- 这条命令留在后台的进程（开发服务器、watch）在命令结束后写不进挂载，读照常。
- 文件工具（`kit.files`、`write_file`、`edit_file`、Claude 的文本编辑工具）走嵌入方的接口，不受授予限制：要让模型的改动都经用户允许，就别把它们交给模型，或者在执行它们之前同样问一次。
- 后台任务（`kit.jobs`）不带授予。

### 资源上限

模型写的命令可能失控（fork 炸弹、死循环、写满内存或磁盘）。上限分两层，怎样计量、默认值的依据、建议值和数字都在 [limits.md](limits.md)：

- **box 的上限**：`boot({ limits: { memoryBytes, processes, tasks, fsBytes } })`（Node 的 `bootH5Box` 同样）管全部进程的内存、进程数、进程加线程数和内存文件系统里的文件字节；到顶时只让分配、fork、写入失败，不杀进程。不设时只有进程 96、任务 256 两项，跑 agent 时请同时设 `memoryBytes`。
- **每条命令的上限**：`new AgentToolkit(box, { limits: { memoryBytes, tasks, cpuMs } })` 加在 bash 工具的每条命令和每个后台任务上（`box.exec` 的 `limits` 同样）；CPU 到顶时只杀这条命令起的进程，shell 和它的状态保留。远程工具集的 `limits` 只能收紧页面一侧的设置。
- **告诉模型**：上限起了作用时，工具结果在输出之后加一句说明（`limitNote`，例如 `The command was killed: it used more CPU time than its limit of 0.5 s.`），模型据此改命令；`box.exec` 的结果里是 `limitsHit`。

### 审计记录

`boot({ audit: true })` 的 box 记下每条命令起的进程、改的文件、连的地方（[audit.md](audit.md)）。在这样的 box 上，适配器（Claude、OpenAI、通用工具、MCP）为模型的每个工具调用加两条事件：`tool`（编号、工具名、参数摘要）和 `tool-end`（耗时、成败、结果摘要、跑过的命令的 `cmd`）。凭 `cmd` 能找到这次调用起的进程和改的文件。摘要各截到 1 KiB。`kit.auditNote(event)` 写 agent 自己的事件（例如一轮对话），`source` 为 `'page'`；远程工具集写的为 `'remote'`。没开审计的 box 上这些都不做，没有开销。
- **嵌入方看用量**：`box.usage()` 给出每个进程、每个命令组和整个 box 的用量；`box.onLimit(listener)` 在某个上限起作用时通知。

### 嵌入方自己的命令（宿主命令）

想让模型用上嵌入方的能力（问用户、在页面里打开预览、用页面持有的凭据调后端、调另一个模型），不必另加工具：把它注册成 box 里的命令（[host-commands.md](host-commands.md)），模型在 bash 工具里像调程序一样调用，管道、重定向、`$(…)`、超时都照常。

```ts
const box = await boot({ rootfs, commands: {
  'ask-user': { description: 'Asks the user a question and prints the answer: ask-user QUESTION', run: async (ctx) => `${await ask(ctx.argv.slice(1).join(' '), ctx.signal)}\n` },
} });
const kit = new AgentToolkit(box);
const system = await withAgentNotes(kit, 'You work in a Linux sandbox.'); // 列出带说明的命令
```

- 带 `description` 的命令写进给模型的环境说明（`readAgentNotes`、`withAgentNotes`、`kit.notes()`、远程与 MCP 的说明同样），不带的不宣传，适合拦下 `git`、`gh` 这类名字换成自己的实现。
- bash 工具的超时、中止结束这条命令时，处理函数的 `ctx.signal` 触发；`ctx.cmd` 与审计事件的 `cmd`、这次工具调用的 `tool-end` 里的 `cmds` 相同，可以把一次调用和工具调用对上。
- 参数、stdin、环境变量来自模型写的命令，是不可信输入：有副作用的处理函数要自己确认、鉴权、限流。

### 桌面工具（默认关）

box 开了显示（[display.md](display.md)）时，模型可以像人一样用桌面：列窗口、截图、键鼠、窗口操作、剪贴板、等窗口。外壳的窗口框、面板是
页面的 DOM，不在截图里、也点不到，所以模型不“点图标”，而是经窗口与程序做（列程序、按名字启动等桌面的程序登记合入后再接，见下）。工具在
`src/agent/desktop.ts`，打成单独的 `dist/agent.desktop.js`，第一次用到时才载入（见下面“不用时的开销与体积”）；它用的显示接口 `DisplayOps`
（本地的 `boxDisplay`、远程的 `RemoteDisplay`）在 `src/agent/display-ops.ts`，随 `agent.js`。

```ts
const kit = new AgentToolkit(box, { desktop: true });   // 或 { desktop: { maxSide: 1568, maxPixels: 1_150_000 } }
await box.display.enable();                              // 显示由嵌入方打开；工具不替它开
kit.offersDesktop;                                       // true：options.desktop 开着，而且有显示可用（精简 box 没有）
```

**三个工具**（`DESKTOP_TOOLS`，分成三个的理由：只看不动的 `desktop_look` 在 MCP 里标只读，客户可以免确认；键鼠一个工具、动作成列表，
一次调用做完一串；管理窗口与程序的放一起，参数各自简单）：

| 工具 | `action` / 参数 | 做什么 |
|---|---|---|
| `desktop_look` | `windows` | 窗口清单：编号、标题、`app_id`、位置大小（截图的像素）、状态、哪个有键盘。不截图，几十个 token |
| | `screenshot`（`window` 可选） | 整个屏幕或一个窗口的图，随图给窗口清单（截图里没有窗口框；整个屏幕的图里浏览器窗口带标题栏，它的标签页在那里） |
| | `wait`（`until`：`appears`、`closes`、`changes`；`window`、`title`（包含，不分大小写）、`app_id`；`timeout_ms` 默认 10000、至多 60000） | 等窗口出现、关掉、变化，用 `onWindows()`，不反复截图 |
| | `read_clipboard` | 剪贴板的文本 |
| | `apps` | 能起的程序（`box.display.apps()` 里 `type` 是 `Application`、不是 `noDisplay`、不是 `~/Desktop` 的启动器的）：id、名字、通用名、说明（盒里来的字一律加引号）、要不要终端 |
| `desktop_input` | `actions`：`move`、`click`、`double_click`、`triple_click`、`mouse_down`、`mouse_up`、`drag`（`x, y` 到 `to_x, to_y`）、`scroll`（`dx`、`dy` 格数）、`key`（`keys`：`"ctrl+s"`、`"Return"`；`repeat`）、`type`（`text`，任何文字：键盘在一个程序上、整段是可见 ASCII（0x20–0x7E）时由合成器逐键按（照顾 CapsLock），与键盘打字一样；含别的字符（中文、`\t`、`\n` 等）时程序启用了输入法就经输入法提交，否则只能 ASCII）、`wait`（`ms`）；`button`；`keys` 在 click、drag、scroll 上是按着的修饰键。`window`：坐标是那个窗口截图的像素；`screenshot: true`：做完再给一张图 | 依次做，一个动作是一批或几批（拖动：按下、四步、松开，间隔 15 ms）；非 `move`/`wait` 且后面还跟着非 `wait` 动作时带 `sync: true`：等程序应答并提交一帧（至多 500 ms）再发下一个，免得前后动作落进同一帧、被程序不按先后处理；经输入法提交了文字的等两次提交（GridCraft、WordCraft 用的 craft-libs 在输入法提交后的下一遍里吞掉回车、Esc、退格、Delete、空格）；动作后不重画的程序每个动作多等这 500 ms |
| `desktop_manage` | `launch`（`app`：`apps` 列的 id；`files`：给它打开的文件，盒里的绝对路径）、`run`（`command`）、`activate`、`close`、`maximize`、`minimize`、`restore`、`fullscreen`、`move`（`x, y`）、`resize`（`width, height`）、`write_clipboard`（`text`） | 起图形程序、窗口操作、写剪贴板 |

程序见 [desktop.md](desktop.md)：`apps` 在只读的 `desktop_look` 里，`launch` 给 id 与可选的 `files`（条目的 `%f`、`%F`；不给 `uris`、`env`）。

**网页窗口**（盒自己的服务给的页面的窗口，`Type=Link` 的条目开它，见 [desktop.md](desktop.md)“网页窗口”）：清单里叫 `web window`，没有
app_id、进程号是 0；截图里是一块占位，内容不在图里，单截它时回答显示的原话；注入的键鼠进不去（落到它下面的窗口或空处）。工具的说明里写了这一句。
`apps` 只列 `Application`，不列 `Link`。

**文件窗口**（桌面内置的文件资源管理器，用户开的，[desktop.md](desktop.md)“文件窗口”）：清单里叫 `File Explorer window`，写明它是内置的文件资源管理器、显示着哪个
目录（盒里来的字加引号）、截图里是空白块；同网页窗口，内容不在图里、注入的键鼠进不去，能 `activate`、最小化、移动、关掉。agent 开不了它，
`apps` 里也没有它：agent 用自己的文件工具。

**坐标只有一种说法**：模型看到的那张图的像素。整屏截图与窗口清单是同一套（没截过图也能按清单里的位置点）；带 `window` 的坐标是那个窗口
截图的像素（窗口挪了照样对，以它现在的位置为准）。工具把它换成输出像素（取像素的中点），**绑定出图那一刻的输出**：

- 换算随 `input()` 带上那一刻的 `output`，合成器在同一个任务里核对：输出变了（容器改了大小、`devicePixelRatio` 变了、接上或取下）就
  `ESTALE`，什么也不做，模型被告知 `The screen changed since you last looked (its size or scale): your positions no longer fit it. … Take a new screenshot, or list the windows, and work the positions out again.`，
  之后带坐标的动作要它先再看一次。
- 窗口截图之后那个窗口改了大小：`window 3 changed size since your screenshot of it: take a new one.`
- 没看过就给坐标：`look first: …`；出了图的范围：`… is off the screen, which is 1280x800 pixels as you see it`。

**图的大小**：默认缩到长边至多 1568、像素至多 115 万（`DESKTOP_MAX_SIDE`、`DESKTOP_MAX_PIXELS`），由合成器按方块平均缩小
（`box.display.capture()`，Node 里也行，不靠画布）。依据：Claude 的视觉文档（platform.claude.com，vision，2026-11-24 读，东八时间）标准档的长边
1568、视觉 token 至多 1568（`⌈宽/28⌉×⌈高/28⌉`），高分辨率档 2576、4784；computer use 的工具结果里超限的图被拒而不是缩小，普通的图超了会被
API 再缩一次、坐标就对不上；1568 与 115 万像素在两档里都原样收。OpenAI 的视觉文档（developers.openai.com，images-vision，同日读）：32 像素的块，
`high` 至多 2500 块、长边 2048，computer use 建议 `detail: "original"`。桌面的图带 `detail: 'original'`（`ToolImage.detail`），OpenAI 的两个适配
照它写；这个尺寸在 `high` 下也不会被缩。字节超过 `images.maxBytes` 时同读图片：页面里转 JPEG，Node 里要 `resize`。`images: false` 时不给图，
截图被拒并说明，清单照常。

**省 token**：

| | Claude（视觉 token） | OpenAI（块） |
|---|--:|--:|
| 一张 1280×800 的整屏（无头的默认输出，原样） | 1334 | 1000 |
| 1600×1000 的页面输出 → 1356×847 | 1519 | 1161 |
| 3840×2160（DPR 2 的大容器）→ 1430×804 | 1508 | 1170 |
| 三个工具的定义（`toolDefinitions('anthropic', DESKTOP_TOOLS)`） | 5538 个字符，约 1400 token（按 4 字符一 token 估，没有用分词器量） | 同 |
| 一次典型操作的结果（`Done: clicked at 150, 75; typed 2 character(s).` 加 `No window changed.`） | 约 70 个字符，约 20 token | 同 |

所以动作之后默认不回图：一张图是一次文字结果的六七十倍。结果里说做了什么、0.3 秒内窗口有什么变化（新窗口、关掉的、改了的、键盘到了哪个），
模型要看时自己加 `screenshot: true` 或单独截图。等窗口用 `wait`，起程序用 `launch` 或 `run`（它们等新窗口出现），都不用截图。

**用户优先**（[display.md](display.md)“输入的来源与仲裁”）：输入与窗口操作都带 `source: 'agent'`。被让掉时，模型得到能据此行动的文字，
`isError: true`，没做的不会悄悄丢：

- 用户按着键或按钮：`The user is using the desktop (they are holding a key or button): what they do comes first. Actions 2 to 3 were not done. Wait, then take a screenshot (things may have changed) before you try again; if they keep using it, ask them.`
- 安静期里：`… (they used it just now; wait at least 1.3 s) …`。
- agent 按着时用户接手：`The user took over the desktop while you held keys or buttons down (during drag): they were released for you. Action 2 was not done. Take a screenshot before you go on.`
- 已做的照样列出（`Done: …`），从被拒的那个起不做。

**起图形程序**：`desktop_manage` 的 `launch` 按 `apps` 列的 id 经 `box.display.launch()` 起（同用户双击桌面图标：环境一样，任务栏有
“正在启动”，窗口带 `app`），等新窗口出现（至多 `timeout_ms`），回答新窗口（不报 `launch()` 回的数：程序的是进程号，网页的程序是窗口号）；没出窗口时照实说（没有给嵌入方的“退出了”事件，不等它）；
没有这个 id、是链接、要终端而盒里没有 foot 等，回答显示的原话（没有的 id 还叫模型先列程序）。`run` 经后台任务起一条命令（`kit.jobs`，环境带
`box.display.info()` 的两个变量，桌面有语言时加上它的 `LANG`（`info().lang`，同 `launch`）），等新窗口出现或程序退出，回答新窗口或它的退出码与输出。会话的 shell 早于 `enable()` 起来时没有这两个
变量（`box.env` 只影响此后起的进程），`run` 不受影响；工具的说明也叫模型用 `launch`、`run` 而不是 bash。起程序不是键鼠，不被用户的输入拒绝
（见 display.md“输入的来源与仲裁”）。

**用户正在操作时起的程序**：`launch` 带 `source: 'agent'`（`DisplayOps.launch` 的第二个参数，远程的 `display.launch` 在页面一侧一律加上），`run`
的作业以 `jobs.start(command, { env, source: 'agent' })` 起（`Jobs.start` 拿到进程号就调 `box.display.started(pid, { source: 'agent' })`，远程时
也在页面一侧，早于程序能开窗口）。合成器据此把用户正在操作时开的新窗口放在用户的窗口下面、不给键盘（[display.md](display.md)“agent 起的新窗口”）。
新窗口都没拿键盘时回答多一行，本地与远程逐字相同：

- 用户在操作（问 `operator()`）：`It does not have the keyboard: the user is using the desktop, so it opened under the window they are in, which keeps the keyboard (what they type stays theirs). Before you type into it, activate it (desktop_manage, action activate, window 3): while they keep using the desktop that is refused and says how long to wait; if they go on, ask them.`
- 别的缘故：`It does not have the keyboard: activate it (desktop_manage, action activate, window 3) before you type into it.`

工具的定义不变（多出的只在这种回答里）。只有桌面工具的 `run` 带来源：模型经通用的 `jobs` 工具或 bash 起的图形程序认不出是 agent 的，照以前。

**各适配怎样开**：

- 通用函数工具：`genericTools(kit)` 多出三个，`runTool` 认它们；图片同读图片（Chat Completions 用 `toolImagesMessage()`，带 `detail`）。
- MCP：`createMcpServer(kit)` 在 `kit.offersDesktop` 时列出（或 `{ desktop: true }`）；`desktop_look` 标 `readOnlyHint`。
- Claude：`claudeTools({ desktop: kit })` 把三个作为自定义工具加上。`claudeTools({ desktop: kit, computer: true })` 换用 Claude 自带的
  computer use 工具集 `computer_toolset_20260801`（`CLAUDE_COMPUTER_TOOLSET`，`desktop_input` 不再给，`desktop_look`、`desktop_manage` 留着：
  清单、等待、窗口操作、起程序、剪贴板不在工具集里）。依据：platform.claude.com 的 computer-use-tool 文档（2026-11-24 读，东八时间）。`runClaudeTool(s)`
  只认 `toolset_name: 'computer'` 的块（同名的别的工具不会被当成它），回答都带回 `toolset_name`；17 个成员全做：`screenshot`、`zoom`（区域按
  整屏图的坐标给，图是那一块，坐标仍是整屏的）、`left_click`、`right_click`、`middle_click`、`double_click`、`triple_click`（`text` 是按着的修饰键）、
  `left_click_drag`、`mouse_move`、`left_mouse_down`、`left_mouse_up`、`cursor_position`（`X=…, Y=…`）、`scroll`（方向与格数）、`type`、`key`（含
  `repeat`）、`hold_key`（至多 300 秒，用户接手时提前松开并说明）、`wait`。同一批里一个失败（含被用户让掉）之后的成员不做，回文档规定的
  `Not executed: an earlier computer action in this turn failed.`（`CLAUDE_COMPUTER_HALT`）。旧的 `computer_20251124`（带 `display_width_px`）没做：
  文档说新模型在 Claude API 上只收工具集。
- OpenAI（Responses）：`tools` 里加 `OPENAI_COMPUTER_TOOL`（`{ type: 'computer' }`）。`runOpenAIToolCalls` 在 `kit.offersDesktop` 时执行
  `computer_call`：`actions`（旧的单个 `action` 也认）依次映射成上面的动作（`click` 的 `button` 中 `wheel`→中键、`back`/`forward`→侧键；`keys`
  数组按 `+` 连起来；`scroll` 的 `scroll_x`/`scroll_y` 按 100 一格（参考没写单位，照集成示例的除以 100）；`drag` 的 `path`；`wait` 一秒；`screenshot` 不另做），做完截整屏，
  回 `computer_call_output`，`output` 是 `{ type: 'computer_screenshot', image_url, detail: 'original' }`（`detail` 照指南的示例给，参考的结构里只列 `image_url` 与 `file_id`）。依据：developers.openai.com 的
  tools-computer-use、tools-computer-use-integration、Responses 的 create 参考（2026-11-24 读，东八时间）。参考里 `computer_call_output` 只有截图、
  `acknowledged_safety_checks` 与 `status`，没有放文字的地方：被拒或参数不对时动作停下，截图照回，工具的那段文字放在结果的
  `notes: [{ call_id, text }]` 里，由嵌入方决定要不要另发一条消息（没有自己编一条消息塞进 `input`）。带 `pending_safety_checks` 的
  `computer_call` 不执行，进 `unhandled`：问过用户后用 `runComputerCall(kit, call, { acknowledged })` 执行，回答带上 `acknowledged_safety_checks`。
- 远程：页面要在 `allow.tools` 里列出 `display`（默认没有），见 [agent-remote.md](agent-remote.md)；本地与远程的结果逐字相同。

**审计**：每个调用照别的工具记 `tool`/`tool-end`（Claude 工具集的成员记作 `computer.left_click` 这样的名字，OpenAI 的记作 `computer`）；
参数摘要里有模型打的字（`type` 的 `text`），与 bash 的命令一样。

**不用时的开销与体积**：不开 `desktop` 时工具集里没有它们，`AgentToolkit` 只多一个不调用的 `display` 对象；合成器在 agent 第一次调用之前不发
`operator` 消息、不起定时器，页面不建提示。工具的代码（`Desktop`：窗口清单、截图的换算、键名、动作、给模型的文字）在 `dist/agent.desktop.js`，
`kit.desktop()` 第一次被调（模型第一次用桌面工具）时才从 `agent.js` 旁边载入；不开桌面的人不下载它，精简 box 不会用到它。工具的定义
（名字、说明、JSON Schema）、各适配的映射与远程的 `display` 组留在 `agent.js`：建工具清单（`claudeTools`、`genericTools`、MCP）照旧是同步的。

| 字节（minify；`gzip -9 < 文件 \| wc -c`） | 桌面工具之前（140ce31，那时量的） | 合入后、拆之前 | 只拆执行（现在） | 连定义也拆（量过，没做） |
|---|--:|--:|--:|--:|
| `agent.js` | 141902；50366 | 182055；63981 | 158823；55965 | 154925；54868 |
| `agent.desktop.js` | — | — | 25089；9618 | 29644；11179 |

连定义也拆只再省 3899 字节（gzip 1099），却要让建工具清单的几个函数在开桌面时变成异步、每个适配跟着改，所以没做。拆下的块不与 `agent.js`
共用模块：它自带一份 `ToolError`、键表等（判断错误用 `isToolError`），两个合起来比拆前多 1857 字节（gzip 1602），只有用桌面的人下载这一份。

为此改了的接口（桌面工具在 v0.4.0 之后才有，没有发布过）：`Toolkit.desktop` 原是同步的取值，现在是 `kit.desktop(): Promise<Desktop>`（载入
并建好那份状态）；`h5box/agent` 不再导出 `Desktop`、`keyCodes` 的值（`Desktop`、`DesktopOptions`、`InputAction` 仍导出类型），`boxDisplay`、
`waitWindows`、`DESKTOP_MAX_SIDE`、`DESKTOP_MAX_PIXELS` 与 `DisplayOps` 等类型照旧。`agent.desktop.js` 要与 `agent.js` 放在一起（`pack:dist`
带着它；`agent.js` 里是 `import('./agent.desktop.js')`，嵌入方再打包时它会跟着进来）；Node 直接跑源码时载入的是 `desktop.ts`。载入失败时调用
以 `cannot load the desktop tools (…): agent.desktop.js goes next to agent.js` 失败，下次调用再试。

合入桌面工具时其余脚本的变化（相对 140ce31）：`h5box.js` 95153 → 95894（34617 → 34787）、`kernel.worker.js` 470445 → 470671（160653 → 160708）、
`process.worker.js` 不变、`lite.js` 26790 → 27469（10106 → 10243）；按需载入的 `display.js`、`screen.js` 见 [display.md](display.md)“操作提示”。

**限制**：动作之后看 0.3 秒的窗口变化，每次调用多这么久；`run` 等窗口时轮询后台任务的状态（每 100 ms）；`launch` 起的程序没出窗口就
退出时，模型要等到 `timeout_ms` 才知道没有窗口；`cursor_position` 报的是 agent
自己最后放指针的地方，用户动过之后不准；拖动是直线上的四步（`path` 给了就按它）；在 Node 里屏幕字节超过 `maxBytes` 时要 `resize`。

## 接到 Claude

Claude 的 bash 工具和文本编辑工具是 Anthropic 定义的工具：请求里只写类型和名字，不带 schema。

```ts
import { claudeTools, runClaudeTools } from 'h5box/agent';
claudeTools({ maxCharacters: 20000 });
// [{ type: 'bash_20250124', name: 'bash' },
//  { type: 'text_editor_20250728', name: 'str_replace_based_edit_tool', max_characters: 20000 }]
```

`runClaudeTools(kit, response.content)` 按顺序执行其中的 `tool_use`：

- 返回 `{ results, unhandled }`。`results` 是 `tool_result` 块，下一条 user 消息里一并交回；`unhandled` 是不属于这两个工具的调用，由你自己执行。
- 单个调用用 `runClaudeTool(kit, block)`；不是这两个工具时返回 `null`。

bash 工具：

- `{ command }` 在会话里执行，结果是 stdout 和 stderr 按到达次序合在一起。
- `{ restart: true }` 换一个干净的 shell。
- 超时、被中止或 shell 丢失时 `is_error: true`。非零退出码只写在文本里，不算出错。

文本编辑工具：

| 命令 | 说明 |
|---|---|
| `view` | 文件带 `cat -n` 式行号，`view_range` 为 `[起, 止]`，止为 -1 表示到文件末尾；`max_characters` 截断文件内容。目录列出两层，不含隐藏项。图片给图（上面的“读图片”） |
| `create` | 覆盖已有文件 |
| `str_replace` | `new_str` 可省略，省略即删除 |
| `insert` | 用 `insert_line`、`insert_text` |

文本编辑工具出错时 `is_error: true`。没有 `undo_edit`（这一版工具本来就没有）。

最小的循环（Node，`@anthropic-ai/sdk`。`MODEL` 由你决定；凭据留在后端，不要放进页面）：

```ts
import Anthropic from '@anthropic-ai/sdk';
import { bootH5Box } from 'h5box/node';
import { AgentToolkit, claudeTools, runClaudeTools, withAgentNotes } from 'h5box/agent';

const { box } = bootH5Box();            // 再挂上镜像：mountImage(kernel, …)
const kit = new AgentToolkit(box, { cwd: '/root' });
const client = new Anthropic();
const system = await withAgentNotes(box, 'You work in a Linux sandbox. Use the tools to complete the task.');
const messages: Anthropic.MessageParam[] = [{ role: 'user', content: task }];
for (;;) {
  const res = await client.messages.create({ model: MODEL, max_tokens: 16000, system, tools: claudeTools(), messages });
  messages.push({ role: 'assistant', content: res.content });
  if (res.stop_reason !== 'tool_use') break;          // 也要处理 refusal、max_tokens
  const { results } = await runClaudeTools(kit, res.content);
  messages.push({ role: 'user', content: results });   // 全部结果放在同一条消息里
}
await kit.close();
```

## 接到 OpenAI

Responses API 的工具声明：

- `OPENAI_SHELL_TOOL`：`{ type: 'shell', environment: { type: 'local' } }`。
- `OPENAI_APPLY_PATCH_TOOL`：`{ type: 'apply_patch' }`。

`runOpenAIToolCalls(kit, response.output)` 依次执行 `output` 里的调用，返回 `{ items, unhandled }`，`items` 是下一次请求的 `input`：

- `shell_call`：`action.commands` 在会话里依次执行，`timeout_ms` 作为每条命令的超时（可用 `maxTimeoutMs` 封顶）。每条命令给出 `{ stdout, stderr, outcome }`，`outcome` 是 `{ type: 'exit', exit_code }` 或 `{ type: 'timeout' }`；某条超时后，后面的命令不再执行。有 `max_output_length` 时按它截断，并在输出项里带回。
- `apply_patch_call`：`create_file` 和 `update_file` 的 `diff` 是 V4A 格式；`delete_file` 删除文件。成功时 `status` 为 `completed`；失败时为 `failed`，`output` 说明原因（如 `Invalid Context …` 及找不到的那几行）。
- `function_call`：执行通用工具，或 `OPENAI_APPLY_PATCH_FUNCTION`（Chat Completions 没有内置的 apply_patch，可用这个函数工具代替，参数 `input` 是整个补丁 `*** Begin Patch … *** End Patch`）。

V4A 的应用（`src/agent/patch.ts`）按公开格式自己实现。理由：官方的参考实现在 OpenAI 的 Agents SDK 里，单独引用会带进 OpenAI 客户端、zod 等；独立的小包都是单人维护的早期版本。具体规则：

对照的是两个公开实现的测试：

- Codex 的 apply_patch（github.com/openai/codex，`codex-rs/apply-patch` 的场景夹具、`file_update_tests.rs`、`parser.rs`，Apache-2.0）。
- Agents SDK 的 applyDiff（github.com/openai/openai-agents-js，`packages/agents-core/test/utils/applyDiff.test.ts`，MIT）。

只读其文本，未运行它们的代码；其中的边界情形用我们自己的短例写成了单元测试，每条注明对应的编号。规则如下：

- **新文件**：每行以 `+` 开头，写出的文件以换行结尾。文件已存在时覆盖，同 Codex。
- **上下文定位**：上下文从上一段之后找，依次尝试四种比较：原样、忽略行尾空白、忽略首尾空白、把 Unicode 标点读作 ASCII（Codex 的第四种）。
  - `*** End of File` 让上下文先在文件末尾找。
  - 上下文重复出现、又没有锚点时，取光标之后的第一处。
- **锚点**：
  - 单个找不到的 `@@ 行` 略过，这样 `@@ -1,2 +1,2 @@` 这类统一 diff 的头不会出错。
  - 叠在一起的多个锚点必须逐个找到，否则报 `Invalid Anchor`。第一个锚点可以是已经经过的行，用来在下一段重复写父级。
- **没有上下文的新增行**：没有锚点时加在文件末尾（两个实现在这里不同：SDK 加在光标处，我们随 Codex）；有锚点时紧接锚点之后。
- **行尾**：每行保留自己的行尾（`\r\n`、`\n`、`\r`）；新加的行用文件里最多的那种，持平时用 `\n`。文件末尾有无换行保持不变。
- **补丁的解析**：
  - 标记前后的空白、shell heredoc 包裹（`<<'EOF'`）、`*** Environment ID:` 都容忍。
  - 空补丁报错；没有改动也没有 `*** Move to:` 的 Update File 报错。只有 `*** Move to:` 而没有改动的，就是改名。
- **应用顺序**：多个文件依次应用，每个文件要么整个改成，要么不动；中途失败时前面的改动保留，结果里逐个说明（同 Codex 015）。

最小的循环（`openai` SDK，`MODEL` 由你决定）：

```ts
import OpenAI from 'openai';
import { OPENAI_APPLY_PATCH_TOOL, OPENAI_SHELL_TOOL, runOpenAIToolCalls, withAgentNotes } from 'h5box/agent';

const client = new OpenAI();
const instructions = await withAgentNotes(box, 'You work in a Linux sandbox.');
let input: unknown[] = [{ role: 'user', content: task }];
let previous: string | undefined;
for (;;) {
  const res = await client.responses.create({
    model: MODEL, instructions, input, previous_response_id: previous,
    tools: [OPENAI_SHELL_TOOL, OPENAI_APPLY_PATCH_TOOL],
  });
  const { items } = await runOpenAIToolCalls(kit, res.output);
  if (items.length === 0) break;
  previous = res.id;
  input = items;
}
```

## 通用函数工具

`GENERIC_TOOLS` 共七个，每个带 JSON Schema：`bash`、`read_file`、`write_file`、`edit_file`、`list_dir`、`glob`、`grep`。`toolDefinitions(format)` 把它们转成各家要的形状：

- `'openai-responses'`：`{ type: 'function', name, … }`。
- `'openai-chat'`：`{ type: 'function', function: {…} }`。
- `'anthropic'`：`{ name, description, input_schema }`。

`runTool(kit, name, args)` 执行一次调用。`args` 可以是对象或 JSON 字符串，先校验，参数不对时直接报错，不碰 box。返回 `{ content, isError }`，读到图片时另有 `images`（工具消息放不了图的 API 用 `toolImagesMessage()`，见“读图片”）。

### 给模型的检查点（默认关）

`new AgentToolkit(box, { checkpoints: true })`（或 `{ checkpoints: { max: 10 } }`）再给模型两个工具（`CHECKPOINT_TOOLS`）：

- `checkpoint`（`label` 可选）：记下 box 的文件，回答编号、文件与目录数、模型现有的检查点。模型的检查点最多留 `max` 个（默认 10），多出来时放掉最早的并说明。box 的检查点已满 64 个（页面的、服务器的算在一起）时回答 `ENOSPC` 的错误，要嵌入方放掉一些。
- `restore_checkpoint`（`id`）：只能回到模型自己建的检查点。回答撤销了多少处改动、结束了几个进程（服务、后台任务要重新起）、shell 会在原目录带着导出的变量重开、`/tmp`、`/run` 与挂载没动。

怎么交给模型：

- 通用工具：`genericTools(kit)` 在开着时多出这两个，`toolDefinitions(format, genericTools(kit))`；`runTool` 只在开着时认这两个名字。
- Claude：`claudeTools({ checkpoints: kit })` 在工具集提供它们时把它们作为自定义工具加在后面（写 `true` 则总是加），`runClaudeTool` 认它们。
- OpenAI：`runOpenAIToolCalls` 认这两个名字的 `function_call`；`tools` 里自己加上 `toolDefinitions('openai-responses', CHECKPOINT_TOOLS)`。
- MCP：工具集开着（或 `createMcpServer(kit, { checkpoints: true })`）时列出。
- 关着时这两个名字留给嵌入方自己的工具：Claude 与 OpenAI 的适配不接，通用工具答 unknown tool。

默认关的理由：回滚会结束 box 里所有进程（嵌入方自己起的服务也在内），检查点也占内存（之后改过的文件的旧内容），交不交给模型由嵌入方决定。

## 已知限制

- **不是终端。** 会话里的程序看到的 stdout 不是 tty，需要终端的程序（vim、less、top）不能在 bash 工具里用。stdio 全缓冲的程序，`output` 里 stdout 和 stderr 的先后可能与在终端上不同。
- **会话需要 bash 或 BusyBox。** 只有 toolbox 的镜像里，`ShellSession` 起不来，但 `exec` 和文件工具可用。
- **中断时的副作用。**
  - 交互式 shell 收到 SIGINT 时往 stderr 打一个换行，这个换行会出现在被中断命令的输出里。前台进程不是死于 SIGINT 时
    （忽略了 ^C、被 TERM 结束），bash 还会多打一行 `tcsetattr: Not a tty`（它想恢复终端，可这里没有终端），也只在这条命令的输出里。
  - 中止时 ash 作业表里已结束的记录一并删去：之后对更早、已自行结束的后台任务 `wait $pid` 拿不到它的状态。
  - 命令里 `trap '' INT` 之后，ash 有时等不回来，会话会被换掉；bash 正常。
  - 命令如果把 shell 自己的 stdout 或 stderr 永久重定向（`exec >file`），这一路的标记就收不到：只丢一路时不受影响（另一路的标记结束这条命令）；两路都丢时，要等到超时。
  - ash 在两条命令之间被信号打断读时写的那个换行（见“中止”）：后台任务在会话闲着时自己结束，它出现在下一条命令输出的开头（box 里
    实测 5 次都有，bash 没有）。真实 Linux 上的 ash 也这样（`shell/ash.c` 的 `preadfd()`；它装信号处理时不带 `SA_RESTART`）。会话不按内容去猜、不删它。
- **grep 和 glob 的范围。**
  - 不读 `.git/info/exclude` 和全局的 excludes 文件。
  - 读的文件要拷到嵌入方的线程上：在页面里搜 5 万个文件（约 50 MB）大约要 2 秒，期间页面主线程最长停顿约 12 ms（见上面的测量）。
  - grep 的正则是 JavaScript 的，没有防回溯：`(a+)+$` 这类在构造的行上、`\s+$` 这类在很长的行上会算很久，时间上限要等这一行算完才生效。
  - 镜像里按需下载的文件被读到时会触发下载，所以默认只在当前目录下搜。
- **文件工具只处理 UTF-8 文本**，读还认 PNG、JPEG、WebP、GIF 四种图。编辑会整文件重写（经 `writeFile`）。
- **图片的限制。** 超过 16 MiB 的图片与文本一样报太大（先看大小，不读开头）。动图 WebP 在 Node 里没有 `resize` 时不能给。
  浏览器解不了的 JPEG 种类（无损等）报错。
- **并发。** 一个会话同一时刻只跑一条命令，模型并行发来的多个 bash 调用会排队；文件工具可以并行。
- **沙箱的边界仍是 box。** 模型给的路径不必再限制在某个目录（box 外的东西本来就碰不到），但 box 里的一切它都能读写。
  - 出网与否由 `boot({ network })` 决定。
  - JS 可执行文件默认关闭。
  - 要隔离嵌入页面，用 `boot({ frame })`。

## 测试

- `tests/unit/agent.test.ts`：输出缓冲、标记扫描、精确替换与插入、V4A、给模型的文本、工具定义、模型给的通配（读法、回溯、长度与形状上限）、搜索的时间上限与让出事件循环。
- `tests/integration/agent.test.ts`：在 Node 里用演示镜像跑 exec、标准输入流、超时与进程树、大输出、二进制输出、会话保持、后台任务（超时后照样活着；中止时前台、后台、孙进程、`setsid`、双重 fork、`nohup` 的都结束且不留在进程表里，shell 的 pid、变量、函数、更早的后台任务不变，别的会话与 `box.exec()` 的不受影响；停止时被结束的后台任务最后的输出、不停地写的作业在标记前后写的都归被中止的命令、不进下一条；bash 与 ash 各一遍）、文件工具、两家适配层和通用工具。
- 写要授予的挂载上的会话、`box.exec` 与 bash 工具：`tests/integration/mount-grants.test.ts`、`tests/e2e/steps/76-mount-grants.mjs`（[local-dir.md](local-dir.md) 的“测试”）。
- 读图片：`tests/unit/agent-images.test.ts`（四种格式各两种以上真实编码器写的样图 `tests/images/`、各种 SOF、截断与伪造的文件头、像素数上限、
  `images: false`、offset/limit 的说明、动图第一帧、嵌入方的 `resize`；`toolImage()` 的原样、缩放、各种报错与上限的校验；各适配的结构与 user 消息；审计摘要；远程的逐项比对、DATA 帧、旧页面的退路），
  `tests/integration/agent-images.test.ts`（真内核：Node 下原样、超限的文字与其中的 ffmpeg 命令、`resize`；本地与内存连接、本机 WebSocket 逐项比对；旧页面），
  `tests/unit/lite.test.ts` 的精简 box 一条，`tests/e2e/steps/83-agent-images.mjs`（页面里缩图、透明 PNG 变白底 JPEG、动图、`toolImage()` 用画布缩一张不是文件的图，不用 frame 与 frame 模式各一遍）。
- `tests/e2e/agent-bench.mjs`（手动运行）：宿主侧 grep/glob 与 box 里的命令在页面模式和 frame 模式下的耗时、主线程停顿和内核调用延迟。
- `tests/e2e/steps/80-agent.mjs`：在页面里用 `dist/agent.js`，把写死的 Claude 与 OpenAI 工具调用交给演示的 box 执行，核对结果。
- 桌面工具：`tests/unit/agent-desktop.test.ts`（假的显示：只在开着且有显示时给出、模式是封闭的对象；缩放后的
  清单与点击换回输出像素的中点并带 `output`、窗口截图的坐标；没看先点、输出变了 `ESTALE` 之后旧图作废；用户按着、安静期、拖动中被接手的文字；
  键名；程序的列出（只列 `Application` 的筛法、引号）与 `launch` 的三种回答（新窗口、没出窗口、没有这个 id，都不报进程号）；网页窗口（`kind: 'web'`、进程号 0、没有 app_id）列作 `web window`、单截它时回答显示的原话；Claude 工具集的成员（含 `zoom` 的区域换算、`hold_key` 的按住与被接手时提前松开、`wait`）、`toolset_name`、别的工具集不接、一批里失败之后的停止文字；OpenAI 的 `computer_call` 与它的映射、`notes`、带安全检查的
  不执行、旧式的单个 `action`、`runComputerCall` 回带确认过的检查、函数工具的图带 `detail`）。`tests/integration/agent-desktop.test.ts`（Node，Python 客户）：不开时没有、没开显示时说明；早于显示的 shell
  里没有变量而 `run` 起的程序连得上；清单、整屏截图（像素核对）、点击打字组合键滚轮拖动按序到达且落在像素中点；出界、没看过的窗口、不认得的键、
  窗口挪了照样点中、改了大小被拒、打不出的中文；带输入法的客户收到“中文”的提交；Claude 工具集的截图与点击、OpenAI 的 `computer_call` 打到真实客户；`onOperator()` 订阅时先给一次当时的状态、agent 点击后给一次它与指针的位置；等出现、等不到、等关掉；剪贴板两个方向；列出盒里写的条目、按 id 起出窗口且窗口的 `app` 是它、没有的 id；审计里有记录；远程不放开时不给、放开后逐字相同；MCP 列出
  三个、只读的标注、截图是图。浏览器 `tests/e2e/steps/98-agent-desktop.mjs`（页面与跨源 frame）：1600×1000 的输出截成 1356×847、按图点到窗口
  正中（程序收到的位置在一个像素内）；提示出现（浏览器语言中文时是中文）、圈在 agent 的指针处、空闲后消失、`notice: false` 不建；Playwright 的
  真鼠标按着时 agent 被拒、松开后安静期内仍被拒、过后照常；agent 按着按钮时用户一动，程序先收到松开再收到用户的移动，agent 被告知用户接手了；
  用户点面板的按钮也开始安静期；桌面模式下点启动器、焦点在启动器上按键都算用户的输入（`operator()` 是 `user`、提示当即藏起、agent 被拒），
  只把焦点挪过去不算，没有按下的点击（辅助技术）算；改了容器大小之后旧图上的点击 `ESTALE`，重截一张（1313×875）后点中。
  提示也从页面的截图核对（顶部与指针处的橙色，出现与消失）。Playwright 的 Firefox 不往跨源 iframe 送鼠标事件、也进不了它的文档：frame 里真鼠标那几步跳过，提示只凭截图核对。
- 宿主命令的测试（含 agent 的 bash 工具调用它、给模型的说明）列在 [host-commands.md](host-commands.md) 的“测试”一节。
- 跨连接的工具与 MCP 的测试（`tests/unit/agent-remote.test.ts`、`tests/integration/agent-remote.test.ts`、`tests/e2e/steps/81-agent-remote.mjs`）列在 [agent-remote.md](agent-remote.md) 的“测试”一节。
