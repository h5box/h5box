# h5box

**在浏览器标签页里运行的 Linux 兼容内核。** 编译成 WebAssembly 的 Linux 程序可以作为真正的进程在页面里运行：有 `fork`/`execve`、管道、信号、线程、文件系统、终端和套接字，全部在用户的浏览器里完成，不需要服务器端沙箱。

目标是做一个与 [BrowserPod](https://browserpod.io) 功能对等的独立实现。一个 **box** 就是一个内核实例，连同它的文件系统、进程和终端。

box 也可以当外部 AI agent 的执行沙箱：模型循环跑在别处，命令和文件操作交给 box 执行（`box.exec`、`h5box/agent` 的 shell 会话与文件工具，或经页面发起的远程通道、MCP 从服务器调用），见 [`docs/agent.md`](docs/agent.md)。

![演示页面：shell、管道、box 内的 HTTP 服务器以及它的 Portal 预览](docs/demo.png)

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

打开 <http://localhost:8080/> 是一台浏览器里的电脑：桌面上有此电脑、回收站，文件资源管理器、任务管理器、记事本都在，装了程序包时还有终端、文字处理与电子表格；主文件夹存在浏览器里，刷新后还在（地址末尾加 `#reset` 按回车，问过之后清空重来；`?lang=zh`／`?lang=en` 换语言）。
开发者视图在 <http://localhost:8080/dev.html>：终端加进程、文件、Portal 与活动面板。两个页面都认 `?net=<网关>`、`?relay=<中继>`、`?proxy=`、`?dns=`、`?fetch=`；`?node=1`、`?frame=`、`?shell=bash` 等只在开发者视图上。

也可以不用浏览器，直接在本机终端里进入 box：

```bash
node bin/h5box.mjs
```

## 附带的程序包

不装时，box 里只有自带的工具箱：一个简易 shell 加三十多个命令（在 shell 里输入 `help` 列出）。预编译的程序包 `h5box-apps-0.8.0.tar.gz` 是 [v0.8.0 的 GitHub release](https://github.com/h5box/h5box/releases/tag/v0.8.0) 的附件（没有重编程序的 release 不重复附带：v0.2.0 用的是 v0.1.0 的那一个），装上后有 BusyBox、bash、GNU 用户态（coreutils、grep、sed、find、awk、tar、make 等）、git、curl、Python 3.14 与 pip、sqlite3、FFmpeg、ripgrep、fd、jq、vim、lua 和 OpenSSH 客户端，图形界面的程序（终端 foot，文字处理 WordCraft 与电子表格 GridCraft（界面上叫“文档”“表格”，各有桌面版与命令行版），SDL3、LVGL、raylib、Dear ImGui、eframe 的示例，OpenGL ES 与 WebGPU 的示例，剪贴板命令 `wl-copy`、`wl-paste`）与中文、办公字体层，以及给盒里的 Python 编好的 23 个第三方包（numpy、pandas、matplotlib、Pillow、lxml、pydantic 等，在 `wheels/` 里；打镜像时用 `mkrootfs --wheels` 按清单装，见 [`docs/images.md`](docs/images.md)）。各程序的许可见附件里的 `THIRD-PARTY.md` 与 [`docs/third-party-programs.md`](docs/third-party-programs.md)；对应源码附件 `h5box-apps-0.8.0-source.tar` 目前不随 release 发布（仍是内部版本）。

把附件放在仓库根目录，解进 `demo/apps/`（原有的文件保留，同名的替换），再重新构建：

```bash
tar -xzf h5box-apps-0.8.0.tar.gz -C demo --strip-components=1 h5box-apps-0.8.0/apps
```

```bash
npm run build
```

包里的 Node.js 运行时（`node`、`npm`）是实验性的，默认关闭：开发者视图的地址加 `?node=1` 才能运行（`/dev.html?node=1`）（原因见下文“浏览器与安全”）。

## 在页面里使用

```ts
import { boot } from './dist/h5box.js';

const box = await boot({ rootfs: '/rootfs.h5img' });
const term = await box.createTerminal(xterm);            // 接上一个 xterm.js 实例
await box.run('/bin/sh', [], { terminal: term, cwd: '/root' });
```

- `rootfs` 是根文件系统镜像，`npm run build` 生成 `demo/rootfs.h5img`。
- 页面必须跨源隔离，响应头要带 `Cross-Origin-Opener-Policy: same-origin` 和 `Cross-Origin-Embedder-Policy: require-corp`。
  还得是安全上下文：`https`，或本机的 `localhost`。别的 `http` 地址（局域网地址）上，响应头发对了浏览器也不隔离，`boot()` 照样以 `EOPNOTSUPP` 拒绝，消息里会写明。
  用 `boot({ frame })` 且 frame 页面带 `Document-Isolation-Policy` 时，Chromium 137 起嵌入页面可以不隔离；不满足时 `boot()` 以 `code === 'EOPNOTSUPP'` 拒绝。
  `boot({ frame })` 时镜像由 frame 去取：`rootfs` 的相对地址按嵌入页面解析，frame 跨源取不到会报 `EIO`，镜像要放在 frame 那个源上、写完整地址。
- `dist/` 里的文件放在同一目录（`lite.*` 只在回退时加载，`frame.*` 只在 `boot({ frame })` 时用，`display.bus.js` 只在盒里程序连会话总线时加载）；`portal.sw.js` 放在站点根路径。
- 部署建议：`.js` 用 brotli（或 gzip）发，启动要的三个脚本 718 KB，brotli 压成约 215 KB；镜像的 Range 响应不要再压缩（块本身已压缩）。
  `dist/` 放在带版本号的路径下、发长缓存（`immutable`），第二次访问就不用逐个重新验证；`portal.sw.js` 与镜像不要这样缓存（镜像同一地址换内容时，启动要向服务器核对头和索引）。
  启动的体积与耗时见 [`docs/status.md`](docs/status.md) 的“嵌入方启动成本”。
- 站点的 Content-Security-Policy 如果不允许 `blob:` worker，给 `boot()` 传 `cacheWorkerScript: false`。
- 页面要把 box 的显示接上来（`box.display.attach()`）时，给 `boot()` 传 `preload: 'display'`（桌面用 `'desktop'`）：
  启动的同时就去要显示的脚本（`display.js`、`screen.js`，桌面再加 `shell.js`、`desktop.js`）和画师的 Worker，`attach()` 时不用再一个等一个。
  它只是提示，什么都不启用，失败不算错。页面的 `<head>` 里再给 `screen.js`、`shell.js`、`desktop.js` 各加一行
  `<script type="module" async src="dist/screen.js"></script>`，这三个就和页面自己的脚本一起请求（[`demo/index.html`](demo/index.html)）。
  不要写成 `<link rel="modulepreload">`：WebKit 里预载没下成的那一份会被以后每次重载直接拿去用，重载救不回来。
- 完整示例见 [`demo/desktop.ts`](demo/desktop.ts)（桌面，只用公开接口）与 [`demo/main.ts`](demo/main.ts)（开发者视图）；Node 里的用法见 [`src/node/index.ts`](src/node/index.ts)。

## 浏览器与安全

- Chromium、Firefox 上全部测试通过；WebKit（Playwright 的 Linux 构建）只作记录；真正的 Safari 与移动端没测过。已知限制见 [`docs/status.md`](docs/status.md)。
- 沙箱的边界是 WebAssembly：box 里的 WebAssembly 程序只能调用内核给它的导入，碰不到页面。不在这条边界内的有 JavaScript 可执行文件（Node.js 运行时，所以默认关闭）和经 Portal 交付、与嵌入页面同源的页面；要把 box 与嵌入页面隔开，用 `boot({ frame })`（见 [`docs/architecture.md`](docs/architecture.md) 的“隔离的源”）。

## 文档

- [`AGENTS.md`](AGENTS.md)：项目导航、目录、架构图、约束，开发时以它为准。
- [`docs/architecture.md`](docs/architecture.md)：架构说明、开发与测试方法。
- [`docs/status.md`](docs/status.md)：功能现状、已知限制、路线图。

## 许可

[Apache-2.0](LICENSE)。仓库里的第三方材料见 [NOTICE](NOTICE)。
