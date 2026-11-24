# 应用包的原型

给 [docs/app-packages.md](../../docs/app-packages.md)（设计稿）量数用的。**不是产品代码**：不起盒，包的文件由宿主页从这里的 `www/pkg/` 读进内存，
当作 h5box 从盒里读出的；`src/` 里只读 `framePolicy()`（frame 的策略照它生成）。

## 有什么

| 文件 | 做什么 |
| --- | --- |
| `server.mjs` | 一个服务器两个源：`http://127.0.0.1:<端口>` 是嵌入页的，`http://localhost:<端口>` 是盒的 frame 的；头照 `scripts/serve.mjs`（嵌入页 COOP、COEP；frame 的文档 COEP、CORP、DIP），frame 的策略以 `<meta>` 加（`csp=relaxed` 时多放 `'unsafe-inline'`、`frame-src blob:`、`style-src`）。走到这个服务器的 `/__app__/…` 请求回 404 并记下（`GET /requests`）：它们绕过了 Service Worker |
| `www/embed.html` | 嵌入页。`mode=page`：屏幕所在的文档就是它；`mode=frame`：屏幕在另一个源上的 frame（`screen.html`，属性同 `boot()` 建的） |
| `www/host.js` | 屏幕一侧：拿着包、注册并回答 SW、按八种做法之一开包的入口页（见下表）、记下键、按下、指针捕获下的移动 |
| `www/proto.sw.js` | SW：`/__app__/<做法>/<路径>` 按文件给内容（问宿主页），并记下它看见的每个请求与发请求的客户 |
| `www/std.js` | 标准脚本：包的页面里第一个脚本，只经 `postMessage` 与宿主说话：探针、截图（SnapDOM，向宿主要）、合成输入、用户的输入与标题报给宿主 |
| `www/pkg/` | 一个小包：入口页、样式表、图片、普通脚本（带 Worker 与 `fetch`）、ES 模块（带动态 `import()`），全按相对路径 |
| `run.mjs` | Playwright：三种浏览器 × 三种模式（`page`、`frame`、`frame-relaxed`）× 每种做法，记下一切成一个 JSON |
| `summarize.mjs` | 把 JSON 逐条打出来 |
| `tables.mjs` | 从 JSON 出设计稿“实测”里的表 |
| `focus-probe.mjs` | 同源 iframe 里页面自己 `focus()` 时屏幕所在的文档听到什么、几种拿回的办法下一个键去了哪（网页窗口“拿回”的依据） |

| 做法 | 怎样 |
| --- | --- |
| `a` | SW 按文件给，页面与屏幕的文档同源（同现在的网页窗口） |
| `b` | 同 `a`，入口页的响应带 `Content-Security-Policy: sandbox allow-scripts`（不透明源） |
| `b0` | 同 `b`，响应不带 COEP、CORP |
| `b-inline` | 同 `b`，入口页是宿主把各文件内联进去拼成的一个文档 |
| `b-locked` | 同 `b-inline`，策略里另有 `default-src 'none'`、脚本与样式只许内联与 `blob:`、图与字体只许 `data:`、`blob:`、`connect-src 'none'` |
| `c-inline` | 宿主拼成一个内联的文档，放进 `sandbox="allow-scripts"` 的 iframe 的 `srcdoc` |
| `c-blob` | 同上，各文件是宿主建的 `blob:` 地址 |
| `c-blobdoc`、`c-blobdoc-inline` | 文档本身是宿主建的 `blob:` 地址（文件是 `blob:` 地址，或内联） |

## 怎样跑

```sh
# 在仓库根上（要 node_modules 里的 playwright 与 @zumer/snapdom；不提交它们）
node prototypes/app-packages/run.mjs --browsers chromium,firefox,webkit --rounds 3 --out results.json
node prototypes/app-packages/summarize.mjs results.json
node prototypes/app-packages/tables.mjs results.json      # 设计稿里的表
node prototypes/app-packages/server.mjs        # 只起服务器，手动看：打印嵌入页的地址
```

`--modes`、`--variants` 只跑其中几种。真鼠标、真键盘那几步要 Playwright 能把输入送进 iframe：它的 Firefox 送不进跨源的 iframe
（不透明源的页面、frame 里的一切），那些数在 Firefox 里量不到。

## 量到什么

结论与数字在设计稿 [docs/app-packages.md](../../docs/app-packages.md) 的“实测”：工作站的 Chromium 153、Firefox 155、WebKit 26.6（`h5box-playwright`
镜像）各三轮，本机 Chromium 153 三轮（时间取三轮，别的取第一轮）。每种做法开一个新的浏览器上下文：几种做法在一个页面里接连开时，前一种留下的
焦点与指针捕获会搅乱后一种的真输入（量过，结果不可用）。

`focus-probe.mjs` 三家各跑一次的结果：Chromium、WebKit 里屏幕先收到 `focusout`（iframe 当即或晚一个任务成为焦点），在那之后拿回，下一个键回到
屏幕；Firefox 里屏幕所在的文档什么事件也没有，页面自己的窗口有 `focus`，晚一个任务“先让 iframe 失焦再聚焦屏幕”就拿回，只聚焦屏幕不行；
在页面的 `focus` 事件里当场拿回，Chromium 里下一个键仍进页面（本机，探针的前一版量的，那一支后来去掉了）。另有一次性的量法没放进来：盒里 `unzip` 解一个 50 个文件的包（Node，结果在设计稿）。
