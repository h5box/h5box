# h5box

**AI浏览器沙箱底座的基础设施——一台可嵌进产品页面、人和 AI 共用的电脑。**
它在浏览器标签页里直接跑无需服务器的 Linux 兼容内核，盒内可运行编译成 WebAssembly 的真实 Linux 程序（另支持可选的 AArch64 Linux 程序，默认关）、内嵌桌面，以及处理文档、表格、演示、PDF 的办公程序。
外部 AI agent 可经 shell、文件与桌面工具、MCP 或办公程序的命令行控制通道执行命令、读写文件并驱动桌面程序，与用户共享同一桌面（用户输入优先）。

[English](README.md)

编译成 WebAssembly 的 Linux 程序在页面里作为真正的进程运行：有 `fork`/`execve`、管道、信号、线程、POSIX 文件系统、终端和套接字，
全部在用户的浏览器里完成。一个 **box** 就是一个内核实例，连同它的文件系统、进程和终端。

![开发者视图：shell、管道、box 里的 HTTP 服务器以及它的 Portal 预览](docs/demo.png)

- **程序以 WebAssembly 在浏览器的 JIT 上跑**，不逐条解释指令：C、C++、Rust 程序用上游 LLVM 与 Rust 工具链按开放的
  [WALI](https://github.com/arjunr2/WALI) ABI 编译（WASI preview1 程序也直接跑），计算类的活是 WebAssembly 的速度。
- **小**：运行时三个脚本约 770 KB（brotli 约 230 KB）；默认的 BusyBox 系统启动只读镜像约 1 MB。大程序（Python、FFmpeg）第一次用到才下。
- **不要服务器**：内核、文件系统、进程都在页面里。HTTPS 经浏览器的 `fetch()` 出网，TLS 在盒里终结；页面注入的密钥不进盒。
  别的 TCP、UDP 流量才要可选的 WebSocket 网关。
- **为 AI agent 做的沙箱**：模型循环在 box 外（嵌入方的页面或后端），box 执行命令、改文件：保持状态的 shell 会话、文件工具、MCP、
  资源上限、审计记录、检查点与回滚、宿主命令。
- **Apache-2.0**，浏览器产物只用宽松许可的代码。

它是自己用 TypeScript 写的内核，不是 Linux 本身：跑不了现成的 x86 二进制，程序要重编成 WebAssembly；release 附带编好的程序包（见下）。
AArch64 的 Linux 程序可以经可选的翻译运行（`boot({ arm64: true })`，默认关，见 [docs/arm64-jit.md](docs/arm64-jit.md)），慢一些。

## 快速开始

需要 Node.js ≥ 22.18。

```bash
npm install
npm run build
npm run serve
```

打开 <http://localhost:8080/> 是一台浏览器里的电脑：文件资源管理器、任务管理器、记事本都在，装了程序包时还有终端与办公程序；
主文件夹存在浏览器里，刷新后还在（地址末尾加 `#reset` 清空重来；`?lang=zh`／`?lang=en` 换语言）。
<http://localhost:8080/dev.html> 是开发者视图：终端加进程、文件、Portal 与活动面板。

也可以不用浏览器，直接在本机终端里进入 box：

```bash
node bin/h5box.mjs
```

### 程序包

不装时，box 里只有自带的工具箱：一个简易 shell 加三十多个命令（输入 `help` 列出）。[v0.10.0 的 release](https://github.com/h5box/h5box/releases/tag/v0.10.0)
的附件 `h5box-apps-0.10.0.tar.gz` 装上后有 BusyBox、bash、GNU coreutils、grep、sed、awk、make、git、curl、Python 3.14 与 pip 及 23 个编好的包
（numpy、pandas、matplotlib、Pillow、lxml 等）、sqlite3、FFmpeg、ripgrep、fd、jq、vim、lua、OpenSSH 客户端，图形程序（终端、办公程序、
SDL、raylib、Dear ImGui、OpenGL ES 与 WebGPU 示例）和中文字体。许可见包里的 `THIRD-PARTY.md` 与 [docs/third-party-programs.md](docs/third-party-programs.md)。

```bash
tar -xzf h5box-apps-0.10.0.tar.gz -C demo --strip-components=1 h5box-apps-0.10.0/apps
npm run build
```

包里的 Node.js 运行时（`node`、`npm`）是实验性的，默认关闭：在桌面页或开发者视图的地址加 `?node=1` 才能运行（原因见下文“浏览器与限制”）。

## 嵌进页面

```ts
import { boot } from './dist/h5box.js';

const box = await boot({ rootfs: '/rootfs.h5img' });
const term = await box.createTerminal(xterm);            // 接上一个 xterm.js 实例
await box.run('/bin/sh', [], { terminal: term, cwd: '/root' });
const r = await box.exec('ls /usr/bin | wc -l');          // { stdout, stderr, exitCode, ... }
```

页面要跨源隔离（`Cross-Origin-Opener-Policy: same-origin`、`Cross-Origin-Embedder-Policy: require-corp`），且是安全上下文（https 或 localhost）。
做不到时，`boot({ frame })` 把 box 放进专用源的 iframe，`boot({ fallback: 'lite' })` 给一个受限的 JavaScript shell。
要部署的文件、缓存、CSP 与预载见 [docs/embedding.md](docs/embedding.md)。

## 当 agent 的沙箱

页面向嵌入方的后端发起连接，在这条连接上提供 box 的工具；模型循环在后端直接调用，或经 MCP 调用。

```ts
import { boot } from 'h5box';
import { AgentToolkit, serveToolkit, webSocketTransport } from 'h5box/agent';

const box = await boot({ rootfs: '/rootfs.h5img', limits: { memoryBytes: 1 << 30 } });
const kit = new AgentToolkit(box, { cwd: '/root' });
serveToolkit(kit, () => webSocketTransport('wss://backend.example/agent'), {
  credential: () => fetch('/agent-token').then((r) => r.text()),
  allow: { tools: ['shell', 'read', 'write', 'search'], read: ['/root', '/tmp'], write: ['/root'] },
});
```

模型循环与 box 在同一个页面、Claude／OpenAI／通用函数工具的适配、桌面工具见 [docs/agent.md](docs/agent.md)；
后端、MCP 服务器与协议见 [docs/agent-remote.md](docs/agent-remote.md)。

## 性能

同一个脚本，box 跑在 Node 22 里，对照同一台机器上的原生 Linux（4 核 Xeon，2026-12-08；两边都是 GNU 工具，box 里的 awk 是 gawk、
原生的是 mawk；毫秒，各跑 3 遍取中位数）：

| 命令 | 原生 | h5box |
| --- | ---: | ---: |
| `seq 1000000 \| gzip \| gunzip \| md5sum` | 256 | 857 |
| `dd if=/dev/zero bs=1M count=200 \| sha256sum` | 259 | 1,771 |
| `awk` 循环 300 万次 | 85 | 672 |
| `seq 300000 \| sort -r \| md5sum` | 47 | 205 |
| 连着起 500 次 `/bin/true`（fork、exec、wait） | 589 | 2,577 |
| `dd` 写 200 MiB 到 `/tmp` | 93 | 983 |
| `dd` 500 MiB 过管道 | 423 | 3,071 |

计算付的是 WebAssembly 的代价；起进程、管道和小 I/O 走内核跨 Worker 的通道（一次系统调用往返约 3 µs），是慢的那一边。
启动耗时与下载体积见 [docs/status.md](docs/status.md#性能与已知限制)。

## 浏览器与限制

- Chromium、Firefox 上全部测试通过；WebKit（Playwright 的 Linux 构建）只作记录；真正的 Safari 与移动端没测过。
- 沙箱的边界是 WebAssembly：程序只能调用内核给它的导入。JavaScript 可执行文件（实验性的 Node.js 运行时）不在边界内，默认关闭。
- Chromium 里同时约 120 个进程；进程之间不共享内存（`MAP_SHARED` 是各自的副本）。
- agent 最常用的 477 条命令里 435 条输出与 Ubuntu 一致（91%，[docs/compat.md](docs/compat.md)）。

完整的已知限制与路线图见 [docs/status.md](docs/status.md)。

## 文档

[docs/README.md](docs/README.md) 是全部文档的目录。先看 [docs/status.md](docs/status.md)（能做什么、限制、数字）和
[docs/architecture.md](docs/architecture.md)。在仓库里开发以 [AGENTS.md](AGENTS.md) 为准。

## 许可

[Apache-2.0](LICENSE)。仓库里的第三方材料见 [NOTICE](NOTICE)。
