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

打开 <http://localhost:8080/> 会得到一个交互式 shell。也可以不用浏览器，直接在本机终端里进入 box：

```bash
node bin/h5box.mjs
```

## 在页面里使用

```ts
import { boot } from './dist/h5box.js';

const box = await boot({ rootfs: '/rootfs.h5img' });
const term = await box.createTerminal(xterm);            // 接上一个 xterm.js 实例
await box.run('/bin/sh', [], { terminal: term, cwd: '/root' });
```

- 页面必须跨源隔离，响应头要带 `Cross-Origin-Opener-Policy: same-origin` 和 `Cross-Origin-Embedder-Policy: require-corp`。
  用 `boot({ frame })` 且 frame 页面带 `Document-Isolation-Policy` 时，Chromium 137 起嵌入页面可以不隔离；不满足时 `boot()` 以 `code === 'EOPNOTSUPP'` 拒绝。
- `dist/` 里的 `h5box.js`、`kernel.worker.js`、`process.worker.js` 放在同一目录；`portal.sw.js` 放在站点根路径。
- 站点的 Content-Security-Policy 如果不允许 `blob:` worker，给 `boot()` 传 `cacheWorkerScript: false`。
- 完整示例见 [`demo/main.ts`](demo/main.ts)；Node 里的用法见 [`src/node/index.ts`](src/node/index.ts)。

## 文档

- [`AGENTS.md`](AGENTS.md)：项目导航、目录、架构图、约束，开发时以它为准。
- [`docs/architecture.md`](docs/architecture.md)：架构说明、开发与测试方法。
- [`docs/status.md`](docs/status.md)：功能现状、已知限制、路线图。

## 许可

[Apache-2.0](LICENSE)。仓库里的第三方材料见 [NOTICE](NOTICE)。
