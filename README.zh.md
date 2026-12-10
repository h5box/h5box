# h5box

[English](README.md) · [v0.10.0 发布页](https://github.com/h5box/h5box/releases/tag/v0.10.0) · [文档目录](docs/README.md)

**h5box 是跑在浏览器标签页里的 Linux 兼容内核与人机共享桌面。**<br>
让 AI 有一台能动手的电脑，人随时看得见、接得过来。

盒子里直接跑真实的 Linux 用户态程序（shell、Python、Node、git、桌面与办公创作程序），不需要服务器。AI 和人都能看见、都能操作同一台电脑（用户输入优先）；边界就在盒子里面和盒子外面，轻量和性能优先。

| 开发者视图（`/dev.html`） | 浏览器桌面（`/`） |
| :---: | :---: |
| ![开发者视图：shell、管道、盒内 HTTP 服务器及其 Portal 预览](docs/demo.png) | ![浏览器桌面：桌面图标、任务栏与在标签页中运行的办公演示程序](docs/deckcraft-box-desktop-zh.png) |

## 快速开始

需要 Node.js ≥ 22.18。

```bash
npm install
npm run build
npm run serve
```

- <http://localhost:8080/> —— 浏览器桌面（文件资源管理器、任务管理器、记事本；装了程序包后还有终端、内置浏览器与 7 款办公和创作程序）。主文件夹持久保存在浏览器里（地址末尾加 `#reset` 清空重来，`?lang=zh` / `?lang=en` 切换语言，见 [docs/desktop.md](docs/desktop.md)）。
- <http://localhost:8080/dev.html> —— 开发者视图：终端加进程、文件、Portal 与活动面板。

也可以不用浏览器，直接在本机终端里进入 box：

```bash
node bin/h5box.mjs                               # 自带工具箱 shell（无需先构建）
node bin/h5box.mjs --rootfs demo/rootfs.h5img    # 使用 `npm run build` 构建的完整镜像
```

### 程序包与发布件

不装程序包时，box 里只有自带的工具箱：一个简易 shell 加 36 个命令（输入 `help` 列出）。从 [v0.10.0 发布页](https://github.com/h5box/h5box/releases/tag/v0.10.0) 下载 `h5box-apps-0.10.0.tar.gz`，解压到 `demo/apps` 后重新构建 `demo/rootfs.h5img` 与 `demo/desktop.h5img`：

```bash
tar -xzf h5box-apps-0.10.0.tar.gz -C demo --strip-components=1 h5box-apps-0.10.0/apps
npm run build
```

程序包包含的内容：

- **命令行与运行时**：BusyBox、bash、GNU coreutils/grep/sed/awk/make、git、curl、sqlite3、FFmpeg、ripgrep、fd、jq、vim、lua、OpenSSH 客户端，Python 3.14（含 `pip` 及 numpy、pandas、matplotlib、Pillow、lxml、pydantic 等 23 个预编包），以及实验性 Node.js 运行时（`node`、`npm`，默认关闭；浏览器演示地址加 `?node=1` 或命令行加 `--js-executables` 开启，原因见[浏览器与限制](#浏览器与限制)）。
- **桌面、办公与创作程序**：`foot` 终端、7 款桌面与命令行合一并支持 `ctl` 控制的程序（文档、表格、演示、PDF、三维建模、CAD、图像编辑）、图形示例（SDL、raylib、Dear ImGui、OpenGL ES、WebGPU）以及中文与办公字体。

[v0.10.0 发布页](https://github.com/h5box/h5box/releases/tag/v0.10.0) 同时提供：`h5box-dist-0.10.0.tar.gz`（预构建的 Apache-2.0 浏览器运行时，约 2.32 MB，可直接托管、无需从源码构建）、`h5box-apps-0.10.0-source.tar`（copyleft 及同程序共链组件的对应源码）与 `SHA256SUMS`。完整清单与许可详见包内 `THIRD-PARTY.md`、[docs/third-party-programs.md](docs/third-party-programs.md) 与 [docs/releases/v0.10.0.md](docs/releases/v0.10.0.md)。

## 特点

- **真实 Linux 进程直接在 WebAssembly JIT 上跑**：一个 **box** 就是一个运行在 Worker 里的 TypeScript 内核实例，提供 `fork`/`execve`、管道、信号、线程、POSIX 文件系统、终端和套接字。C、C++、Rust 程序用上游 LLVM 与 Rust 工具链按开放的 [WALI](https://github.com/arjunr2/WALI) ABI 编译（[WASI preview1](docs/wasi.md) 程序也直接运行），不逐条模拟 CPU，计算类工作就是 WebAssembly 的速度。不跑现成 x86 二进制；AArch64 Linux 程序可经可选翻译运行（`boot({ arm64: true })`，默认关闭，见 [docs/arm64-jit.md](docs/arm64-jit.md)）。
- **人机共享桌面**：内置 Wayland 子集合成器、桌面外壳、盒内浏览器（支持 Playwright 与 `pywebview`，见 [docs/browser.md](docs/browser.md)）、串口（Web Serial → `/dev/ttyUSB*`，见 [docs/serial.md](docs/serial.md)）和合一办公创作程序。外部 AI agent 把模型循环留在盒外，通过 shell、文件与桌面工具、MCP 或 `ctl` 动手操作，用户输入始终优先（[docs/agent.md](docs/agent.md)、[docs/craft-onebin.md](docs/craft-onebin.md)）。
- **轻量、按需下载**：核心运行时三个脚本约 830 KB（brotli 约 245 KB）；默认 BusyBox 系统启动只读镜像约 1 MB。大程序（Python、FFmpeg、办公程序）第一次用到才下载并缓存到浏览器（[docs/images.md](docs/images.md)）。
- **不需要服务器**：内核、文件系统、进程和 Portal 预览全部在标签页内完成。`boot()` 默认关闭出网；按需开启 `network: { fetch: true }` 即可免网关走浏览器 `fetch()` 访问 HTTP(S) 与 WebSocket（TLS 在盒内终结，页面注入的 API 密钥不进盒，见 [docs/fetch-network.md](docs/fetch-network.md)），别的 TCP/UDP 流量可配可选的自托管 Wisp 网关。
- **边界清晰，Apache-2.0**：沙箱边界在盒子里面和盒子外面——WebAssembly 程序只能调用内核给它的导入，需要与嵌入页完全分源隔离时用 `boot({ frame })`。仓库源码与浏览器发布件为 Apache-2.0，只用宽松许可依赖；第三方程序独立放进根文件系统镜像（[NOTICE](NOTICE)）。

## 嵌进页面

`dist/` 来自 `npm run build` 或 GitHub Releases 的 `h5box-dist-0.10.0.tar.gz`（目前仅发 GitHub Release，未发布到 npm）：

```ts
import { boot } from './dist/h5box.js';

const box = await boot({ rootfs: '/rootfs.h5img' });
const r = await box.exec('ls /usr/bin | wc -l');             // { stdout, stderr, exitCode, ... }

// 接上一个终端（xterm.js）
const term = await box.createTerminal(xterm);
await box.run('/bin/sh', [], { terminal: term, cwd: '/root' });

// 或者把共享桌面挂载到页面容器（配 desktop.h5img 可用全部桌面应用）
await box.display.enable();
await box.display.attach(el, { desktop: true });
```

页面需要跨源隔离（`Cross-Origin-Opener-Policy: same-origin`、`Cross-Origin-Embedder-Policy: require-corp`）且处于安全上下文（`https` 或 `localhost`）。做不到时，`boot({ frame })` 把 box 放进专用源的 iframe，`boot({ fallback: 'lite' })` 回退到受限的 JavaScript shell。部署文件、缓存、CSP 与预载见 [docs/embedding.md](docs/embedding.md)（显示与桌面接口见 [docs/display.md](docs/display.md)、[docs/desktop.md](docs/desktop.md)）。

## 当 AI agent 的沙箱

模型循环留在 box 外（你的页面或后端）；box 负责执行命令、读写文件和操作桌面，并提供资源上限、审计记录、检查点与回滚、宿主命令。

```ts
// 在仓库检出内或配置了 import map 时，也可写作 'h5box' 与 'h5box/agent'。
import { boot } from './dist/h5box.js';
import { AgentToolkit, serveToolkit, webSocketTransport } from './dist/agent.js';

const box = await boot({ rootfs: '/rootfs.h5img', limits: { memoryBytes: 1 << 30 } });
const kit = new AgentToolkit(box, { cwd: '/root' });
serveToolkit(kit, () => webSocketTransport('wss://backend.example/agent'), {
  credential: () => fetch('/agent-token').then((r) => r.text()),
  allow: { tools: ['shell', 'read', 'write', 'search'], read: ['/root', '/tmp'], write: ['/root'] },
});
```

同页模型循环、Claude / OpenAI / 通用函数工具适配与桌面工具见 [docs/agent.md](docs/agent.md)；后端 Hub、MCP 服务器、多用户边车与协议见 [docs/agent-remote.md](docs/agent-remote.md)；办公与创作程序 `ctl` 见 [docs/craft-onebin.md](docs/craft-onebin.md)。

## 性能

同一个脚本，box 跑在 Node 22 里，对照同一台机器上的原生 Linux（4 核 Xeon，2026-12-08；两边都是 GNU 工具，box 里的 awk 是 gawk、原生的是 mawk；毫秒，各跑 3 遍取中位数）：

| 命令 | 原生 | h5box |
| --- | ---: | ---: |
| `seq 1000000 \| gzip \| gunzip \| md5sum` | 256 | 857 |
| `dd if=/dev/zero bs=1M count=200 \| sha256sum` | 259 | 1,771 |
| `awk` 循环 300 万次 | 85 | 672 |
| `seq 300000 \| sort -r \| md5sum` | 47 | 205 |
| 连着起 500 次 `/bin/true`（fork、exec、wait） | 589 | 2,577 |
| `dd` 写 200 MiB 到 `/tmp` | 93 | 983 |
| `dd` 500 MiB 过管道 | 423 | 3,071 |

计算付的是 WebAssembly 的代价；起进程、管道和小 I/O 走内核跨 Worker 通道（一次系统调用往返约 3 µs），是慢的那一边。可复现基准套件见 [bench/README.md](bench/README.md)；启动耗时与下载体积见 [docs/status.md](docs/status.md#性能与已知限制)。

## 浏览器与限制

- **浏览器支持**：Chromium、Firefox 上全部测试通过；WebKit（Playwright 的 Linux 构建）只作记录；真正的 Safari 与移动端尚未测试。启用了 Wasm SIMD128 的特性（可选 ARM64 翻译、FFmpeg 与部分创作程序）需要 Chrome 91 / Firefox 89 / Safari 16.4 及以上版本。
- **沙箱边界**：WebAssembly 将盒内程序限定在内核导入之内；需要把 box 与 Portal 页面和嵌入页彻底分源隔离时，使用 `boot({ frame })`。实验性 Node.js（`jsExecutables`）跑在浏览器 JS 引擎上、不在 WebAssembly 边界内，默认关闭。
- **进程与内存**：Chromium 里同时约 120 个进程（单 box 默认上限 96 进程 / 256 任务）；进程之间不共享内存（`MAP_SHARED` 是各自副本）。
- **命令兼容**：agent 最常用的 477 条命令里 435 条输出与 Ubuntu 一致（91%，[docs/compat.md](docs/compat.md)）。

完整的已知限制与路线图见 [docs/status.md](docs/status.md)。

## 文档

[docs/README.md](docs/README.md) 是全部文档的总目录。推荐先看 [docs/releases/v0.10.0.md](docs/releases/v0.10.0.md)（v0.10.0 发布说明）、[docs/status.md](docs/status.md)（能力、限制与数字）、[docs/architecture.md](docs/architecture.md)（架构说明），在仓库里开发以 [AGENTS.md](AGENTS.md) 为准。

## 许可

仓库源码与浏览器运行时（`h5box-dist`）采用 [Apache-2.0](LICENSE)。仓库里的第三方材料见 [NOTICE](NOTICE)。程序包 `h5box-apps` 中的第三方程序保留各自许可（[docs/third-party-programs.md](docs/third-party-programs.md)）。
