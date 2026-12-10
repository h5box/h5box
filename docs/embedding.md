# 嵌进自己的页面

把 box 放进嵌入方的页面：要部署哪些文件、页面要满足的条件、缓存与预载。接口的用法见各专题手册（[README](README.md) 有总目录），
完整示例见 [`demo/desktop.ts`](../demo/desktop.ts)（桌面，只用公开接口）与 [`demo/main.ts`](../demo/main.ts)（开发者视图）；
Node 里的用法见 [`src/node/index.ts`](../src/node/index.ts)。

## 最小的例子

```ts
import { boot } from './dist/h5box.js';

const box = await boot({ rootfs: '/rootfs.h5img' });
const term = await box.createTerminal(xterm);            // 接上一个 xterm.js 实例
await box.run('/bin/sh', [], { terminal: term, cwd: '/root' });
```

`rootfs` 是根文件系统镜像，`npm run build` 生成 `demo/rootfs.h5img`；自己打镜像见 [images.md](images.md)。

## 页面要满足的条件

- 页面必须跨源隔离，响应头要带 `Cross-Origin-Opener-Policy: same-origin` 和 `Cross-Origin-Embedder-Policy: require-corp`。
  还得是安全上下文：`https`，或本机的 `localhost`。别的 `http` 地址（局域网地址）上，响应头发对了浏览器也不隔离，`boot()` 照样以 `EOPNOTSUPP` 拒绝，消息里会写明。
- 用 `boot({ frame })` 且 frame 页面带 `Document-Isolation-Policy` 时，Chromium 137 起嵌入页面可以不隔离；不满足时 `boot()` 以 `code === 'EOPNOTSUPP'` 拒绝。
  `boot({ frame })` 时镜像由 frame 去取：`rootfs` 的相对地址按嵌入页面解析，frame 跨源取不到会报 `EIO`，镜像要放在 frame 那个源上、写完整地址。
  frame 模式的做法与边界见 [architecture.md](architecture.md)“隔离的源”。
- 拿不到共享内存时，`boot({ fallback: 'lite' })` 回退到精简 box（[lite.md](lite.md)）。
- 站点的 Content-Security-Policy 如果不允许 `blob:` worker，给 `boot()` 传 `cacheWorkerScript: false`。

## 要部署的文件

- `dist/` 里的文件放在同一目录（`lite.*` 只在回退时加载，`frame.*` 只在 `boot({ frame })` 时用，`display.bus.js` 只在盒里程序连会话总线时加载）；`portal.sw.js` 放在站点根路径。
- `.js` 用 brotli（或 gzip）发，启动要的三个脚本约 830 KB，brotli 压成约 245 KB；镜像的 Range 响应不要再压缩（块本身已压缩）。
- `dist/` 放在带版本号的路径下（或带内容哈希查询参数 `?v=...`），对静态脚本与资源发 `Cache-Control: public, max-age=31536000, immutable`，第二次访问即可免去逐个 304 重新验证；入口 HTML、`portal.sw.js` 与未传摘要的 `.h5img` 必须发 `Cache-Control: no-cache`（镜像同一地址换内容时，启动要向服务器核对头和索引）。
- 若把构建期生成的镜像摘要传给 `boot({ rootfs, rootfsSha256 })`（如 `demo/desktop.ts`），二次访问时内核直接从 Cache API 校验并读取已钉住的头和索引，连首读 304 也可省去；**注意**：内嵌构建期 `rootfsSha256` 的脚本若未带版本号路径或 `?v=<hash>`，**禁止**对其启用长缓存（`--cache` / `--cache-immutable`），否则重部署新 `.h5img` 时旧脚本与新镜像摘要失配会直接报 `EIO`；本地单独重打 `desktop.h5img` 后也须重跑 `scripts/build.mjs` 同步更新摘要。
- 本地静态调试服务器 `node scripts/serve.mjs` 默认发 `no-cache`（便于开发与测试），传 `--cache` 对静态资源发 `public, max-age=3600`（带 `?v=...` 或 `--cache-immutable` 发 `immutable`，HTML / `*.sw.js` / `*.h5img` 始终保持 `no-cache`；仅在脚本路径已版本化时使用）。
- 启动的体积与耗时见 [status.md](status.md) 的“嵌入方启动成本”。

## 显示的预载

页面要把 box 的显示接上来（`box.display.attach()`）时，给 `boot()` 传 `preload: 'display'`（桌面用 `'desktop'`）：
启动的同时就去要显示的脚本（`display.js`、`screen.js`，桌面再加 `shell.js`、`desktop.js`）和画师的 Worker，`attach()` 时不用再一个等一个。
它只是提示，什么都不启用，失败不算错。页面的 `<head>` 里再给 `screen.js`、`shell.js`、`desktop.js` 各加一行
`<script type="module" async src="dist/screen.js"></script>`，这三个就和页面自己的脚本一起请求（[`demo/index.html`](../demo/index.html)）。
不要写成 `<link rel="modulepreload">`：WebKit 里预载没下成的那一份会被以后每次重载直接拿去用，重载救不回来。

## 安全边界

沙箱的边界是 WebAssembly：box 里的 WebAssembly 程序只能调用内核给它的导入，碰不到页面。不在这条边界内的有 JavaScript 可执行文件
（Node.js 运行时，所以默认关闭）和经 Portal 交付、与嵌入页面同源的页面；要把 box 与嵌入页面隔开，用 `boot({ frame })`。
已知限制见 [status.md](status.md)“已知限制”。
