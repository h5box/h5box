# 盒里的浏览器：页面宿主、桌面浏览器应用与原版 playwright-cli

> 任务书：[tasks/browser.md](tasks/browser.md)。现状：**第 0 段（测量）与第 1 段（页面宿主、桌面浏览器应用与原版 `playwright-cli` / `@playwright/test`）已完成**（2026-12-03，东八）；第 2 段（pywebview）与第 3 段（轻量 Electron）未开始。

## 这是什么

让盒里的程序（以及经 `box.exec` / `box.run` 调同样命令的盒外 agent）能直接用**原版 `playwright-cli`** 与 **`@playwright/test`** 打开、操作、检查、截图盒里自己起的服务（`http://localhost:<端口>`），同时在桌面上提供一个可交互的**浏览器应用**。

盒里不塞任何浏览器引擎：Playwright 照原样跑在盒里的 Node.js 运行时上，它启动的“Chromium”是一个极小的冒充程序（`toolbox chrome`），把 fd 3/4 上 NUL 分隔的 CDP JSON 转发到内核虚拟 Unix 套接字，交给屏幕里的**页面宿主**；页面由宿主浏览器自己渲染，Portal 仅对浏览器/自动化标签页注入**页内代理**负责脚本执行、合成键鼠与 DOM 截图。**按需载入**：不用浏览器时不加载 `browser.host.js`、`desktop.browser.js`、`portal.agent.js`（0 字节、热路径零开销）。

## 怎样用

### 嵌入方

```ts
import { boot } from 'h5box';

const box = await boot({
  rootfs: '/demo/rootfs.h5img',
  jsExecutables: true, // 跑盒里的 Node / playwright-cli 需要打开
  // 推荐跨站部署 frame（见下方“安全”）；页面模式需配 web.links
  // frame: 'https://box.example.net/dist/frame.html',
});
await box.display.enable();
await box.display.attach(el, {
  desktop: { lang: 'zh-CN' },
  // 页面模式必须显式放行盒内地址；跨站 frame 模式不需要
  web: { links: () => true },
});
await box.enablePortals({ serviceWorkerUrl: '/dist/portal.sw.js' });
```

- **桌面浏览器应用**：用户在桌面双击“浏览器”图标、或从启动器打开、或经 `box.display.launch('browser.desktop')` 启动；窗口的 `kind` 为 `'browser'`。地址栏输入逻辑地址 `http://localhost:<端口>/…`，支持多标签页（`+`/`×`）、后退/前进/刷新。
- **屏幕截图合成**：`box.display.screenshot()` 与 `box.display.capture()`（全屏与单窗口）会把当前可见的浏览器窗口与网页窗口的 DOM 内容按叠放顺序（z-order）合成进 PNG，不再只显示灰色占位块。

### 盒里运行原版 Playwright

```sh
# 1. 启动盒里的待测服务（例如监听 127.0.0.1:5173）
node server.js &

# 2. 原版 playwright-cli（默认走 /opt/google/chrome/chrome，无头不弹桌面窗口）
playwright-cli open http://localhost:5173/
playwright-cli snapshot
playwright-cli click e4
playwright-cli fill e5 "Ada"
playwright-cli press Enter
playwright-cli screenshot --filename=/tmp/shot.png
playwright-cli console
playwright-cli requests
playwright-cli request 2
playwright-cli tab-new http://localhost:5173/page2.html
playwright-cli tab-list
playwright-cli tab-close 1
playwright-cli goto http://localhost:5173/page2.html
playwright-cli go-back
playwright-cli eval "document.title"
playwright-cli close

# 3. 有头模式：自动弹出桌面浏览器窗口，标签页带自动化圆点，用户可直接点击与打字
playwright-cli open --headed http://localhost:5173/

# 4. 原版 @playwright/test（不改 playwright.config，默认走 ~/.cache/ms-playwright/）
npx playwright test
```

- 盒的默认环境变量（`DEFAULT_ENV`）与 `/etc/profile` 会默认带上 `PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64`（若调用方在 `box.env` / 命令 `env` 中覆盖则以调用方为准），使原版 `@playwright/test` 在 `linux/wasm32` 下正常解析浏览器路径，同时不影响 `npm` 识别 `wasm32`。
- 冒充的 Chromium 入口默认已在镜像里就位：`/opt/google/chrome/chrome`（供 `playwright-cli` 默认 `channel: 'chrome'`）以及 `~/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome`、`~/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell`（附带 `INSTALLATION_COMPLETE`，供 `@playwright/test`）。若用户安装不同版本的 Playwright，可在对应修订号目录符号链接到 `/bin/toolbox`（或设为 `PLAYWRIGHT_MCP_EXECUTABLE_PATH=/opt/google/chrome/chrome`）。

## 结构

整个链路不新增任何 Linux 系统调用，只复用现有 `AF_UNIX` 套接字、Portal Service Worker 与显示通道：

1. **冒充的 Chromium（`userland/toolbox.c` 的 `chrome` applet，`src/shared/browser.ts`）**：
   - 支持 `--remote-debugging-pipe`（以及 `--headless` / `--headless=new` / `--user-data-dir` / `--window-size` / 忽略其余未知参数并 `console.debug` 记录）。
   - 连接内核虚拟 Unix 套接字 `/run/h5box/browser`，发启动参数握手（`open`）并等待宿主页就绪（`ready` 或带错误消息直接退出非零），随后在 fd 3/4 与套接字之间双向转发 NUL（`\0`）分隔的 CDP JSON 帧；`--remote-debugging-port` 报清晰错误退出。
2. **内核桥接（`src/kernel/browser.ts`，接入 `src/kernel/sys/net.ts`、`src/kernel/kernel.ts`）**：
   - 仅在盒内首次有进程 `connect('/run/h5box/browser')` 时按需懒安装虚拟 Unix 监听（不用浏览器时内核 0 套接字、0 文件节点、0 监听协程），并经 `MessagePort` 连向页面宿主（或 frame 宿主）。
   - 同时提供只读的 `readFile` 桥接，供页面宿主处理 `DOM.setFileInputFiles` 时从盒内文件系统读出上传文件字节。
3. **页面宿主（`src/browser/host.ts` → `dist/browser.host.js`，按需懒加载）**：
   - 接到第一个浏览器会话或用户打开桌面浏览器窗口时才由 `src/api/browser.ts`（或 `src/frame/frame.ts`）按需 `import()`。
   - 维护 CDP 会话、上下文（`Target.createBrowserContext` / `disposeBrowserContext`）、标签页、历史记录、URL 门禁、子 iframe 帧树、以及 Service Worker 上报的 `Network.*` 事件翻译。
   - **无头标签页**：挂在 `position: fixed; inset: 0; overflow: hidden; opacity: 0; pointer-events: none; z-index: -1` 的隐藏容器内（`aria-hidden="true"`、`tabIndex = -1`），按视口尺寸摆放，不改用 `visibility: hidden`（实测 Chromium 在 `visibility: hidden` 容器里会抑制 `requestAnimationFrame`，导致 Playwright 点击前的 `_checkElementIsStable` 永远卡住；改用 `opacity: 0` 后完整 Chromium 与 headless shell 下 3 帧 rAF 均在 28–30 ms 内完成）。
   - **有头标签页**：直接挂进桌面浏览器窗口的 `.br-stage` 容器，切换标签只改 `opacity`/`zIndex`/`pointerEvents`，绝不重新挂载 iframe（保留页面状态与计时器）。
   - **卡死察觉与恢复**：对活跃标签页每 1.5 s 发 `ping`、4.5 s 无 `pong` 判定渲染进程卡死；向所有受影响的同源标签页发 `Inspector.targetCrashed`、拒绝在途 CDP 调用，并把**该源全部浏览器 iframe 从 DOM 移除**以立刻终止卡死的 DIP 渲染进程（详见下方 `probe-tabs.mjs` 实测）。
4. **Portal 路由与页内代理（`src/portal/sw.ts`、`src/portal/client.ts`、`src/browser/agent.ts` → `dist/portal.agent.js`）**：
   - 新增两类路由前缀：`/__portal__/.tab/<tabId>/<box>/<port>/…`（用户标签页）与 `/__portal__/.auto/<tabId>/<box>/<port>/…`（自动化标签页），以及不走网络、由 SW 本地生成的 `.blank`（`about:blank`）和 `.blocked`（拦截说明页）。
   - 页内代理 `portal.agent.js` 仅注入已登记的浏览器/自动化标签页（及同源子 iframe），在文档最早时机通过 `window.parent.postMessage` 传递 `MessageChannel` 与宿主建立双向通道（兼容 DIP / 跨站隔离，无需宿主直接碰 DOM）。
   - 实现必需 CDP 子集：`Runtime.{evaluate,callFunctionOn,getProperties,releaseObject,releaseObjectGroup,addBinding}`（含 `console.*` 与未捕获异常捕获、闭包近似的隔离世界）、`Page.{createIsolatedWorld,getLayoutMetrics,captureScreenshot,reload,setInterceptFileChooserDialog}`、`DOM.{describeNode,resolveNode,getContentQuads,getBoxModel,scrollIntoViewIfNeeded,setFileInputFiles,focus}`、`Input.{dispatchMouseEvent,dispatchKeyEvent,insertText}`。
   - 截图复用 `portal.capture.js`（SnapDOM 3.7.1，按需载入），并已合入 `capture-draw.ts` 的根元素 `display: flow-root` 修正（解决 `body` 上边距丢失导致的整页上移）。
   - **两个关键兼容细节**：
     - 盒内 `node.jsexe` 会把 `async/await` 与 `eval` 重写为 `__h5box_ac`、`__h5box_eval`、`__h5box_ie`；Playwright 用 `Function.prototype.toString()` 把回调函数发到页面执行时会带上这些调用。`portal.agent.js` 在自动化标签页的 `globalThis` 上挂不可枚举的透传桩，使原版 Playwright 无需任何修改即可运行。
     - 跨站 frame 模式下，宿主页面的键盘守卫（`watchKeyboard`）会在无头标签页调用 `element.focus()` 抢走焦点时立刻 `iframe.blur()` 把焦点还给宿主，导致 iframe 内 `document.activeElement` 退回 `<body>`。页内代理通过监听 `focusin` 与包装 `HTMLElement.prototype.focus/blur` 跟踪 `lastFocused`，使 `Input.insertText` 与 `Input.dispatchKeyEvent` 仍准确落到目标控件上。
5. **桌面浏览器应用与屏幕截图合成（`src/display/browser.ts` → `dist/desktop.browser.js`，`src/display/page.ts`）**：
   - `desktop.browser.js` 只在打开浏览器窗口时按需加载，不增加常驻 `display.js`/`desktop.js` 负担。
   - 屏幕截图合成逻辑放在 `src/display/page.ts`（`screen.js`，frame 模式经 `FrameRequest` 的 `composite`/`captureWindow` 转发，且 `src/api/frame.ts` 按不可信 frame 原则仅接受 PNG 字节并重新校验），只在有可见的 `browser`/`web` 窗口时触发，按 z-order 仅替换其占位色块（`#3c4452`），保证被更高层窗口遮挡的区域不被覆盖。

## 安全

- **零出网 URL 门禁（`classifyBrowserUrl`，`src/shared/browser.ts`）**：
  - 只允许 `http://localhost:<port>/…`、`http://127.0.0.1:<port>/…` 与 `about:blank`；其余所有地址（`https://…`、非环回主机、`file://`、`javascript:`、`data:`、`chrome://` 等）均在发起任何网络请求之前被拦截，导航到本地生成的 `.blocked` 说明页，浏览器外发请求数为 0。
  - 页面内通过 Navigation API 拦截外链跳转并交回宿主门禁处理。
- **嵌入方门禁**：
  - 未调用 `box.enablePortals()` 时拒绝启动浏览器（`EOPNOTSUPP`）。
  - 页面模式（不用 frame）未配置 `display.attach(..., { web: { links } })` 或 `links` 拒绝时，拒绝打开页面/启动自动化浏览器（`EACCES`）；跨站 frame 模式按既有桌面规则默认放行盒内环回地址。
- **进程隔离（Document-Isolation-Policy，独立提交 `e56389d`）**：
  - Portal SW 支持 `?isolate=1` 参数（`PORTAL_ISOLATION = 'isolate-and-credentialless'`），打开时由 `boxResponse()` 给所有盒内响应加 `Document-Isolation-Policy: isolate-and-credentialless` 并屏蔽盒内服务器自己发的同名头。
  - **页面模式**：加 DIP；网页窗口与浏览器标签页进入独立渲染进程，页面死循环不拖垮嵌入页与桌面。实测（Chromium 159）：盒内页面读 `parent.document` / `top.document` / `parent.location.href` 均抛 `SecurityError`，嵌入页也无法直读 Portal iframe 的 `contentDocument`（`postMessage` 与 `box.capturePortal()` 照常）。
  - **跨站 frame 模式（推荐）**：不加 DIP（维持站点隔离，页面在 frame 源站点进程内，嵌入页不受死循环影响）。
  - **同站 frame 模式**：加 DIP 守住嵌入页，并在控制台警告一次建议改为跨站部署（见下方已知限制）。
- **最小范围 CSP 放宽（`relaxAutomationCsp`，`src/shared/browser.ts`）**：
  - Portal **仅对已向 SW 登记的自动化标签页（`.auto`）**放宽响应头的 `Content-Security-Policy`：只在 `script-src`（没有 `script-src` 时改 `default-src`）追加 `'unsafe-eval'` 与当前 `portal.agent.js` 字节的 SHA-256 哈希（若存在 `script-src-elem` 则只在其中追加代理脚本哈希，不加 `'unsafe-eval'`），其余所有指令（如 `worker-src 'none'`、`connect-src`、`img-src`、`frame-src` 等）原封不动。
  - **用户自己开的浏览器标签页（`.tab`）与普通网页窗口完全不改 CSP**。
- **frame 沙箱与表单**：`src/api/frame.ts` 的 `sandbox` 含 `allow-forms`（`allow-scripts allow-same-origin allow-downloads allow-forms`），使 frame 模式下的网页窗口与浏览器标签页里 `<form>` 提交给盒内服务和 `onSubmit`（如 React 表单）照常工作；同时 `src/frame/protocol.ts` 将 frame 文档自身的 CSP 由 `form-action 'none'` 改为 `form-action 'self'`，指向盒外地址的表单提交被拦截（零外发请求）。

## 测试与数字

### 测试清单

- **单元测试**：
  - `tests/unit/browser.test.ts`：URL 分类与拦截、`parseChromeArgs`、CSP 放宽规则（`script-src` / 回落 `default-src` / `script-src-elem` / 不动其余指令 / 幂等）等。
  - `tests/unit/portal.test.ts`：`?isolate=1` 与 DIP 头、屏蔽盒内服务器同名头、自动化/用户标签页路由、仅对已登记 `.auto` 标签页放宽 CSP、`.blank`/`.blocked` 本地页。
  - `tests/unit/frame.test.ts`：同站/跨站判断与 cookie 探测、`allow-forms` 沙箱与 `form-action 'self'` 策略。
  - `tests/unit/session-bus.test.ts` 与 `tests/unit/shell-files.test.ts`：打包体积上限守卫（`display.js <= 47 300 B`、`desktop.js <= 28 000 B`）。
- **集成测试**：
  - `tests/integration/browser.test.ts`：内核 `/run/h5box/browser` 按需懒安装桥接、冒充 `toolbox chrome` 经 fd 3/4 双向透传 NUL 帧（含 400 KB 大帧）、`readFile` 桥接、并发会话与关闭清理。
- **浏览器 e2e 测试**：
  - `tests/e2e/steps/55-frame.mjs`：验证 `frame.html` 的 `form-action 'self'` 拦截指向外部地址的表单提交（零请求）。
  - `tests/e2e/steps/56-portal-isolation.mjs`：完整 Chromium 159 下页面模式 DIP 隔离与 DOM 不可达、死循环不拖垮嵌入页并关窗恢复、跨站 frame 无 DIP 无警告、同站 frame 警告一次＋带 DIP＋死循环不拖垮嵌入页。
  - `tests/e2e/steps/99-display-browser.mjs`：零字节懒加载、桌面浏览器应用全功能（页面与跨站 frame 两种模式）、URL 门禁零出网、frame 模式表单（向盒内服务 POST、React 风格 `onSubmit`、外部 `action` 被拦零请求，浏览器标签页与网页窗口均验）、全屏与单窗口 DOM 截图合成（浏览器＋网页窗口）、安全门禁（`EACCES` / `EOPNOTSUPP`）、原版 `playwright-cli` 完整 18 条无头验收序列＋有头点击联动、原版 `@playwright/test` 5 用例（跨站 frame 模式）全过、跨站 frame 下严格 CSP 仅放宽自动化标签页（`worker-src 'none'` 仍生效，用户标签页与网页窗口 CSP 原封不动）、死循环下嵌入页响应＋心跳触发崩溃＋新会话恢复。
- **夹具**：`tests/fixtures/playwright/package.json` 与 `package-lock.json`（只入库 lockfile，按 `tools/nodejs/fetch-fixtures.mjs playwright` 获取，缺省时相关步骤跳过）。

### 产物体积（`gzip -9`，实测）

| 产物 | `main`（`dd6c189`） | 第 1 段后（`npm run build`） | 上限 / 说明 |
| --- | --: | --: | --- |
| `dist/display.js` | 46 893 B（测构建 47 179 B） | **46 895 B（测构建 46 868 B）** | ≤ 47 300 B（**余量 432 B**；见下方拆解） |
| `dist/display.png.js` | —（原在 `display.js` 内） | 870 B（raw 1 597 B） | 仅首次 `capture()`/`screenshot()` 按需载入 |
| `dist/desktop.js` | 27 211 B（测构建 27 436 B） | 27 761 B（测构建 27 736 B） | ≤ 28 000 B（通过） |
| `dist/screen.js` | — | 12 496 B（raw 34 737 B） | 含 `web`/`browser` 截图合成 |
| `dist/browser.host.js` | 新增（按需） | 10 285 B（raw 28 550 B） | 不用浏览器时 0 B 载入 |
| `dist/desktop.browser.js` | 新增（按需） | 3 662 B（raw 9 448 B） | 不用浏览器时 0 B 载入 |
| `dist/portal.agent.js` | 新增（按需） | 10 023 B（raw 28 384 B） | 仅注入浏览器/自动化标签页 |

- **`display.js` 体积拆解**：相对主干 `dd6c189`（测构建 136 557 B raw / 47 179 B gz-9），第 1 段仅在 `src/display/display.ts` 增加了 `browser` 窗口类型与 `openBrowser`/`openOnce`（+254 B raw / +86 B gz-9，增至 47 265 B）。随后将非首屏必需的 PNG 编码器 `src/display/png.ts`（仅在 `Display.capture()` 时调用）拆入按需加载脚本 `dist/display.png.js`（沿用 `display.bus.js` 相同的 `Platform.loadPng` / `importScripts` 懒加载），使 `display.js` 测构建降至 **46 868 B**（比主干小 311 B，距 47 300 B 上限留出 **432 B** 余量）。

### 同源双标签 / 同源网页窗口死循环（`prototypes/browser/probe-tabs.mjs` 与完整 Chromium 159 实测）

完整 Chromium 159、页面模式＋DIP 下：

1. **双标签页（Tab A 死循环 + Tab B）**：

| 阶段 | 嵌入页 | 标签页 B / 新标签页 | 卡死渲染进程（`ps`） |
| --- | --- | --- | --- |
| 死循环中 | 20 ticks/s | Tab B `TIMEOUT` | 单一 DIP 进程吃满一核（77.8% CPU） |
| **只关 Tab A** | 21 ticks/s | Tab B 与新开同源 Tab C 仍 `TIMEOUT` | **进程不退出**（87.6% CPU） |
| **关掉该源全部标签页** | 20 ticks/s | 随后新开 Tab D **144–171 ms** 即响应（20 ticks/s） | 卡死进程立即消失，起全新进程 |

2. **同时开着同源网页窗口（`Type=Link`）＋浏览器标签页死循环**：

| 处理方式 | `crashOrigin()` 后卡死渲染进程 | 网页窗口 | 随后新开浏览器标签页 / 重开网页窗口 |
| --- | --- | --- | --- |
| **仅移掉浏览器 iframe（改前）** | **不退出**（CPU 61.1% → 83.6% → 90.3%） | 仍在 DOM 且继续 `timeout` | **加载不了**（被拉进同一卡死进程） |
| **一并卸掉并关闭同源网页窗口（现行）** | **立即退出**（渲染进程数 4 → 3，卡死 PID 消失） | 同步卸 iframe 并关闭窗口 | 新标签页 **3 ms** 响应，重开网页窗口 **2 ms** 响应（全新 DIP 进程） |

结论：`src/browser/host.ts` 的 `crashOrigin()` 在心跳 4.5 s 超时后，除移除该源全部浏览器 iframe 并发 `Inspector.targetCrashed` 外，经 `onOriginCrash` 同步调用 `screen.crashWebWindows()`（`webwin.crashAll()`）卸掉并关闭桌面内同源的网页窗口，确保卡死渲染进程立即退出、后续新会话与重开的网页窗口都在全新渲染进程中秒级恢复。

### 盒内 `playwright-cli open` / `snapshot` / `click` 时间分解（实测）

环境：4 核云主机，Chromium 159 内跑完整 h5box 内核（`demo/rootfs.h5img`，`jsExecutables: true`，`@playwright/cli@0.1.25` / `playwright-core@1.66.0-alpha-2026-11-18`）：

1. **冷启动 `playwright-cli open`**：

| 阶段 | 盒内实测 | 盒外宿主机对照 | 占比 / 说明 |
| --- | --: | --: | --- |
| 裸 `node -e "1"` | 212–318 ms | — | 进程启动基准 |
| **1. 客户端载入 `playwright-core`**（`require(coreBundle.js)`） | **2.15–2.35 s**（`--version` 2.68–2.73 s） | 509–541 ms（`--version` 619–653 ms） | **~44–49%**；6.4 MB 打包体在 `node.jsexe` 下解析与 AST `await`/CJS 重写约 4.4× 慢于宿主 |
| **2. 启动守护进程 `cliDaemon.js`**（二次载入 `coreBundle.js`＋监听 Unix socket） | **2.3–2.9 s** | ~0.5 s | **~41–46%**；两份 `coreBundle.js` 串行载入合计 5.0–5.6 s，占 `open` 总耗时的 ~90% |
| **3. 起冒充的 Chromium**（`/opt/google/chrome/chrome` → 桥接 `ready`） | **11–62 ms**（首启 62 ms，热 11 ms） | — | **< 1%**；到收到 `Browser.getVersion` 仅隔 6–10 ms |
| **4. 首次建上下文＋建标签＋导航加载＋首次 `snapshot`** | **560–616 ms** | — | **~10%**（`createBrowserContext` 43–50 ms、`createTarget` 77–87 ms、导航到 `load` 285–322 ms、首次 `snapshot` 到退出 146–151 ms） |
| **冷启动 `playwright-cli open` 全程** | **5.56–6.21 s**（热缓存 4.86–5.02 s） | 1.93 s（全程，真 Chromium） | 两次冷启动实测 `5559 ms`、`6208 ms` |
| `@playwright/test` 5 用例整套（复用同一 worker） | 15.4 s（单个用例 0.40–0.76 s） | — | 无需每步重载 `coreBundle.js` |

2. **热守护进程下的单条 `playwright-cli snapshot` 与 `playwright-cli click`（对测试首页 `Test Home`）**：

| 阶段 | `snapshot`（盒内） | `click e4`（盒内） | 盒外宿主机对照 | 说明 |
| --- | --: | --: | --: | --- |
| **1. `node.jsexe` 启动＋CLI 入口到 `require(coreBundle.js)`** | **234–245 ms** | **233–245 ms** | ~50 ms | 其中裸 `node.jsexe` 启动 ~165 ms，CLI 引导 ~72 ms |
| **2. 客户端载入 `playwright-core`**（`require(coreBundle.js)`） | **1.83–2.03 s**（~86%） | **1.85–2.09 s**（常规 ~70%） | ~500 ms | 每次子命令新起 Node 进程均重新解析 6.4 MB `coreBundle.js` |
| **3. 连 `cliDaemon.js` Unix 套接字并发送请求** | **15–17 ms** | **16–18 ms** | < 5 ms | 复用已运行的守护进程，不再起守护进程或浏览器 |
| **4. CDP 往返＋页内执行** | **12–13 ms**（2 次 CDP 响应，间隔 4–5 ms） | **常规 121 ms**（30 次 CDP 响应）；偶发中段多出 **~1.0–1.1 s** 停顿 | ~50–70 ms | `click` 含定位、稳定检查、滚入视口、`getContentQuads`、`dispatchMouseEvent` |
| **5. `@playwright/cli` 动作后等待＋自动快照** | — | **~510–530 ms**（含 500 ms 等待＋2 次快照 CDP 3–16 ms） | ~520 ms | `@playwright/cli` 对变更动作内置 500 ms settle 等待再自动拍快照（盒外 `click` 比 `snapshot` 多 ~520 ms 同理） |
| **6. IPC 回包＋输出 stdout＋客户端退出** | **7–12 ms** | **7–16 ms** | < 10 ms | — |
| **单条命令全程（未改路径 3 次实测）** | **2.18–2.34 s**（`2183 / 2252 / 2282 / 2299 / 2307 / 2344 ms`） | **常规 2.69–2.83 s**（`2686 / 2814 / 2828 ms`）；含偶发 1 s 停顿时 **3.70–4.11 s**（`3748 / 3806 / 3703 / 4046 / 4105 ms`） | `snapshot` **602–628 ms**；`click` **1 121–1 203 ms** | 当前只记录基线，暂不优化 |

### `box.capturePortal()` 上边距修正（独立提交 `6ab6cd5`）

复测确认 `src/portal/capture-draw.ts`（SnapDOM）画带 `body { margin-top }` 的页面时整页上移了 `margin-top` 的距离；画前给根元素临时加 `display: flow-root`（原样式随后恢复）即消除位移，单测（`tests/unit/capture.test.ts`）与浏览器测试（`tests/e2e/steps/42-portal-capture.mjs`）均已验证。

## 已知限制

1. **同站 frame 部署的死循环**：`boot({ frame })` 若与嵌入页同站，Portal 会加 DIP 守住嵌入页，但死循环页面与 `frame.html` 落进同一进程，会导致**盒内桌面卡死直到重载**（`box.exec` 与内核照常）；frame 启动发现同站会在控制台警告一次，**建议把 frame 部署在独立站点上**。
2. **同源标签页与网页窗口共享渲染进程**：同一个源下打开的多个浏览器标签页与桌面网页窗口在 Chromium 中共用同一个 DIP 渲染进程；其中一个浏览器标签页死循环时，心跳超时会一并停止该源全部浏览器标签页并关闭同源桌面网页窗口以立即杀掉卡死进程（用户可点击“刷新”或重新打开）。若嵌入方自己在桌面之外另挂了同源的 Portal 预览 iframe，宿主无法代为卸载，也会拉住该渲染进程直到嵌入方移除该 iframe。
3. **自动化标签页的 CSP 差异**：真实 Chromium 的 CDP 执行不受页面 CSP 限制；本实现依赖页内代理脚本执行 Playwright 注入脚本，因此仅对自动化标签页在 `script-src`（无则 `default-src`）追加 `'unsafe-eval'` 与页内代理 SRI 哈希（其余指令不动，用户标签页与网页窗口不改）。若目标站点在测试中专门断言“`eval` 必须被 CSP 拦截”，在自动化标签页里会看到 `eval` 未被拦截。
4. **DOM 截图近似**：`Page.captureScreenshot` 与屏幕浏览器/网页窗口截图合成均基于 SnapDOM，文字抗锯齿、原生表单控件外观、以及未设 `preserveDrawingBuffer: true` 的 WebGL 画布与真浏览器截屏存在细微差异。
5. **隔离世界近似**：`Page.createIsolatedWorld` 通过闭包绑定近似，不隔离对 `window` / DOM 原型的修改。
6. **非 Chromium 浏览器**：Firefox 与 WebKit 不支持 DIP（WebKit 亦无站点隔离），页面模式下页面死循环仍会拖死嵌入页；第 1 段验收以 Chromium 为准。
7. **页面模式 DIP 对既有 Portal iframe 的影响**：Chromium 页面模式下加 DIP 后，嵌入页脚本不再能直接读取同源 Portal 预览 iframe 的 `contentDocument`（抛 `SecurityError`），盒内页面也再无法触碰嵌入页 DOM；`postMessage` 与 `box.capturePortal()` 不受影响。
8. **Playwright 启动成本与镜像体积**：`@playwright/cli` 与 `@playwright/test` 不内置进默认 rootfs，需用户按需安装并开启 `jsExecutables: true`；因 `coreBundle.js`（6.4 MB）在盒内 Node 每次冷加载约 2.2–2.3 s，`playwright-cli` 每次子命令约 2.8–3.2 s、冷 `open` 约 5.6–6.2 s，适合脚本化测试（`@playwright/test` 单用例 < 1 s）或交互排障。

---

## 第 0 段：测量（12-03）

环境（实测）：4 核云主机；h5box `main` 的 dd6c189；Playwright 自带的 Chromium 159.0.8154.6（`channel: 'chromium'`，完整的
Chromium、新 headless，有站点隔离）与 headless shell（同版本）；Google Chrome 158.0.8127.36；盒外的 Node 22.23。
`@playwright/cli` 0.1.25（npm 上的包名就是它，命令叫 `playwright-cli`），依赖钉死的 `playwright`、`playwright-core`
`1.66.0-alpha-2026-11-18`；`@playwright/test` 同版本。npm 上的完整性值（sha512，第 1 段的夹具照它核对）：

| 包 | integrity |
| --- | --- |
| `@playwright/cli@0.1.25` | `sha512-v1qjq3/ssK2lf9z/+Cu0gHGXm2uDgAQwq5fWPCBM1SxkJqcB0FOyvbbsTrpPn4j4WJey8bLTYT4tEB8o4FbwBw==` |
| `playwright@1.66.0-alpha-2026-11-18` | `sha512-otQ+PFujQwUSpcLjoZ1zocwpEEF/5WhsBKaOuZeRhJ3ifjyRJJskKeosaw55WYdJzwlmfugK7OMX/tey1ExhWQ==` |
| `playwright-core@1.66.0-alpha-2026-11-18` | `sha512-VQ60tKPjqhf/3tHJGKuQ8Qn6e28Ziorhpmh4DGBZThgQp5geZeyKmuoJF2o/OwQBs5K7LNkhxNbOclBoAicqPg==` |
| `@playwright/test@1.66.0-alpha-2026-11-18` | `sha512-iHMgqO4wvUtE9qSHKGrCEgSltSiDiBEzDdGO6pQxofYbEMQFCEyCPWXZg/ZIYk4GNkfZuaWQudJGvk4EbniyNg==` |

探针与录制器在 [prototypes/browser/](../prototypes/browser/README.md)，下面每个数字都能照那里重跑。

### 1. 必需清单：Playwright 讲的 CDP

做法：冒充浏览器的录制器 `rec-chrome.mjs` 照原参数起真 Chrome，转发 fd 3/4 并逐条记下。两份录音：

- **cli**：任务书第 1 段验收的命令序列（`run-cli.sh`：`open`、`snapshot`、`click`、`fill`、`press Enter`、`snapshot`、
  `screenshot`、`console`、`requests`、`request 2`、`tab-new`、`tab-list`、`tab-close`、`goto`、`go-back`、`eval`、`close`），
  对着 `site/`（计数按钮、表单、console 的 log/warn、`fetch('/api.json')`、到第二页的链接）。453 条消息、约 2.0 MB，
  最大的一条 346 KB。全部命令退出码 0。
- **test**：`pwtest/` 的五个 `@playwright/test` 用例（导航、点击、填表回车、截图、console 与 evaluate），真 Chrome 上全过。
  706 条、约 1.7 MB。

Playwright 发的方法（次数；“–”是这份录音里没有）：

| 方法 | cli | test | 用到的参数字段 |
| --- | --: | --: | --- |
| `Browser.close` | 1 | 1 |  |
| `Browser.getVersion` | 1 | 1 |  |
| `Browser.getWindowForTarget` | 2 | 5 |  |
| `Browser.setDownloadBehavior` | 1 | 5 | behavior, browserContextId, downloadPath, eventsEnabled |
| `Browser.setWindowBounds` | 2 | 5 | windowId, bounds.width, bounds.height |
| `DOM.describeNode` | 4 | – | objectId |
| `DOM.getContentQuads` | 1 | 3 | objectId |
| `DOM.resolveNode` | 4 | – | backendNodeId, executionContextId |
| `DOM.scrollIntoViewIfNeeded` | 1 | 3 | objectId |
| `Emulation.setDeviceMetricsOverride` | 2 | 5 | mobile, width, height, screenWidth, screenHeight, deviceScaleFactor, screenOrientation.{angle,type} |
| `Emulation.setEmulatedMedia` | 2 | 5 | media, features |
| `Emulation.setFocusEmulationEnabled` | 2 | 5 | enabled |
| `Emulation.setLocaleOverride` | – | 5 | locale |
| `Emulation.setUserAgentOverride` | – | 5 | userAgent, acceptLanguage |
| `Input.dispatchKeyEvent` | 2 | 2 | type, modifiers, windowsVirtualKeyCode, code, commands, key, text, unmodifiedText, autoRepeat, location, isKeypad |
| `Input.dispatchMouseEvent` | 3 | 9 | type, button, buttons, x, y, modifiers, force, clickCount |
| `Input.insertText` | 1 | 1 | text |
| `Log.enable` | 2 | 5 |  |
| `Network.enable` | 2 | 5 |  |
| `Page.addScriptToEvaluateOnNewDocument` | 2 | 5 | source（空串）, worldName |
| `Page.captureScreenshot` | 1 | 1 | format, clip.{x,y,width,height,scale}, captureBeyondViewport |
| `Page.createIsolatedWorld` | 2 | 5 | frameId, grantUniveralAccess, worldName |
| `Page.enable` | 3 | 9 |  |
| `Page.getFrameTree` | 2 | 5 |  |
| `Page.getLayoutMetrics` | 1 | 1 |  |
| `Page.getNavigationHistory` | 1 | – |  |
| `Page.navigate` | 3 | 5 | url, frameId, referrerPolicy |
| `Page.navigateToHistoryEntry` | 1 | – | entryId |
| `Page.setFontFamilies` | 2 | 5 | fontFamilies.{standard,fixed,serif,sansSerif,cursive,fantasy} |
| `Page.setInterceptFileChooserDialog` | 2 | – | enabled |
| `Page.setLifecycleEventsEnabled` | 2 | 5 | enabled |
| `Runtime.callFunctionOn` | 60 | 42 | functionDeclaration, objectId, arguments, returnByValue, awaitPromise, userGesture |
| `Runtime.enable` | 2 | 5 |  |
| `Runtime.evaluate` | 11 | 10 | expression, contextId |
| `Runtime.releaseObject` | 9 | 13 | objectId |
| `Runtime.runIfWaitingForDebugger` | 3 | 10 |  |
| `Target.closeTarget` | 1 | – | targetId |
| `Target.createBrowserContext` | 1 | 5 | disposeOnDetach |
| `Target.createTarget` | 2 | 5 | url, browserContextId |
| `Target.detachFromTarget` | 1 | 5 | sessionId |
| `Target.disposeBrowserContext` | – | 5 | browserContextId |
| `Target.setAutoAttach` | 3 | 6 | autoAttach, waitForDebuggerOnStart, flatten |

Playwright 收的事件：

| 事件 | cli | test | 字段 |
| --- | --: | --: | --- |
| `Inspector.detached` | 2 | 5 | reason |
| `Log.entryAdded` | 1 | 1 | entry |
| `Network.requestWillBeSent` | 7 | 12 | requestId, loaderId, documentURL, request, timestamp, wallTime, initiator, redirectHasExtraInfo, type, frameId, hasUserGesture |
| `Network.requestWillBeSentExtraInfo` | 4 | 12 | requestId, associatedCookies, headers, connectTiming, clientSecurityState, … |
| `Network.responseReceived` | 7 | 12 | requestId, loaderId, timestamp, type, response, hasExtraInfo, frameId |
| `Network.responseReceivedExtraInfo` | 4 | 12 | requestId, headers, statusCode, headersText, blockedCookies, … |
| `Network.dataReceived` | 8 | 13 | requestId, timestamp, dataLength, encodedDataLength |
| `Network.loadingFinished` | 7 | 12 | requestId, timestamp, encodedDataLength, encodedBodyLength |
| `Network.policyUpdated` | 5 | 11 |  |
| `Page.frameStartedNavigating` | 4 | 6 | frameId, url, loaderId, navigationType |
| `Page.frameStartedLoading` | 4 | 6 | frameId |
| `Page.frameNavigated` | 4 | 6 | frame, type |
| `Page.domContentEventFired` | 4 | 6 | timestamp |
| `Page.loadEventFired` | 4 | 6 | timestamp |
| `Page.frameStoppedLoading` | 5 | 11 | frameId |
| `Page.lifecycleEvent` | 47 | 61 | frameId, loaderId, name, timestamp |
| `Page.frameResized` | 1 | 5 |  |
| `Page.frameRequestedNavigation` | – | 1 | frameId, reason, url, disposition |
| `Page.frameScheduledNavigation` | – | 1 | frameId, delay, reason, url |
| `Page.frameClearedScheduledNavigation` | – | 1 | frameId |
| `Page.backForwardCacheNotUsed` | 1 | – | loaderId, frameId, … |
| `Runtime.executionContextCreated` | 16 | 22 | context |
| `Runtime.executionContextsCleared` | 8 | 12 |  |
| `Runtime.consoleAPICalled` | 8 | 18 | type, args, executionContextId, timestamp, stackTrace |
| `Target.attachedToTarget` | 3 | 10 | sessionId, targetInfo, waitingForDebugger |
| `Target.detachedFromTarget` | 3 | 10 | sessionId, targetId |

### 2. 盒里的 Node 起子进程与 fd 3/4 实测

实测（`boxpipe/`，`node bin/h5box.mjs --js-executables`，Node 宿主）：`spawn(node, [child], { stdio: ['ignore', 'inherit', 'inherit', 'pipe', 'pipe'] })` 给出 fd 3、4（socketpair），NUL 分隔消息照常。

| 往返 | 盒里 | 盒外（同一脚本） |
| --- | --: | --: |
| 第一条小消息 | 129–142 ms | 50 ms |
| 100 KB | 17 ms | 2.9 ms |
| 回 5 MB | 2.1–2.2 s | 347 ms |
| 来回各 4 MB | 2.85 s | 259 ms |
| 200 条小消息挨个等 | 每条 1.3–1.8 ms | 0.27 ms |
| 200 条一起发 | 11–27 ms | 3 ms |

### 3. 原型测量（死循环、后台 iframe、DOM 截图）

#### 页面死循环（`probe-loop.mjs`，完整 Chromium 159）

| 场景 | 网页窗口的页面在哪个进程 | 嵌入页 | 盒里的桌面 | `box.exec` | 关窗、再开一页 |
| --- | --- | --- | --- | --- | --- |
| 不用 frame（旧现状） | 与嵌入页同一个 | **卡死** | 卡死（同一文档） | 超时 | 做不了，整页一直卡着 |
| 不用 frame ＋ DIP（第 1 段现行） | 自己的 | 20 跳/s | rAF 照常 | 163 ms | 关得掉，新页照常 |
| frame 跨站（推荐，不加 DIP） | 自己的（frame 源站点） | 20 跳/s | 20 跳/s，rAF 照常 | 142 ms | 关得掉，新页照常 |
| frame 跨站、嵌入页不隔离 | 同上 | 20 跳/s | 20 跳/s | 143 ms | 同上 |
| frame 跨站 ＋ DIP | 与 frame 的文档同一个 | 20 跳/s | **卡死** | 180 ms | 关了窗仍卡，新页不显示 |
| frame 同站（旧现状） | 与嵌入页同一个 | **卡死** | 20 跳/s | 超时 | 做不了 |
| frame 同站 ＋ DIP（第 1 段现行） | 与 frame 的文档同一个 | 20 跳/s | **卡死** | 157 ms | 嵌入页不受影响；桌面卡到重载 |

- **Playwright 的 headless shell 不做站点隔离**：跨站死循环验证（`56-portal-isolation.mjs`）使用完整 Chromium（`channel: 'chromium'`）。

#### 后台标签（`probe-hidden.mjs`，完整 Chromium 159，每秒 rAF / `setInterval(16)` / `setTimeout(0)`）

| iframe 的摆法 | 同源（同进程） | 同源 ＋ DIP（另一进程） | 跨站（对照） |
| --- | --- | --- | --- |
| 正常显示 200×150 | 60 / 62 / 236 | 415 / 62 / 236 | 295 / 62 / 238 |
| `display: none` | 60 / 62 / 237 | 417 / 62 / 237 | **1 / 2 / 5** |
| `visibility: hidden`（单独 iframe） | 60 / 62 / 238 | 418 / 62 / 238 | 297 / 63 / 239 |
| `opacity: 0` | 60 / 63 / 240 | 419 / 63 / 239 | 298 / 63 / 239 |

注：第 1 段集成时实测发现，把无头 iframe 放进 `0×0` 且带 `visibility: hidden` 的隐藏容器时，Chromium 会把 iframe 的 rAF 压到 0（卡死 Playwright `_checkElementIsStable`）；最终改为 `position: fixed; inset: 0; opacity: 0; pointer-events: none; z-index: -1`，完整 Chromium 与 headless shell 下 rAF 均稳定保持 3 帧 / 28–30 ms。

#### DOM 截图（`probe-shot.mjs`，SnapDOM 3.7.1，800×600）

| 页面 | SnapDOM 第一次 | 之后五次中位数 | 真截图 | 差得多的像素（旧画法） | 差得多的像素（根元素 `flow-root`） | 平均差（后者） |
| --- | --: | --: | --: | --: | --: | --: |
| vite | 109–138 ms | 45–50 ms | 42–56 ms | 0.10 % | 0.10 % | 0.05 |
| font | 208–244 ms | 63–69 ms | 37–50 ms | 6.00 % | 0.77 % | 0.27 |
| canvas | 130–133 ms | 47–53 ms | 60–77 ms | 1.37 % | 1.37 % | 1.31 |
| images | 107–123 ms | 46–50 ms | 37–45 ms | 11.89 % | 0.12 % | 0.05 |
| form | 112–117 ms | 48–50 ms | 43–55 ms | 3.56 % | 1.18 % | 0.80 |

### 4. 第 0 段审后决定（12-03）

1. **frame 与嵌入页同站**：加 DIP 守住嵌入页，桌面卡到重载写进已知限制，建议 frame 跨站部署；frame 发现同站时在控制台警告一次，不另开源。
2. **既有网页窗口**：在“不用 frame”“frame 同站”两种部署下也加 DIP（`isolate-and-credentialless`），作为第 1 段第一个单独提交（`e56389d`）；frame 跨站维持不加。
3. **CSP**：Portal 只对自动化会话打开的标签页放宽（`script-src` 或回落 `default-src` 加 `'unsafe-eval'` 与页内代理脚本哈希，其余指令不动）；用户标签页与网页窗口不改。
4. **`box.capturePortal()` 上移问题**：实测确认后单独提交修复（`6ab6cd5`）。
5. **同源标签页死循环**：`probe-tabs.mjs` 实测单关死循环标签页停不住进程，改为心跳超时后关停该源全部标签页并发 `Inspector.targetCrashed`。
6. **盒里 `open` 耗时分解**：见上方“测试与数字”，暂不定优化目标。

### 5. 第 0 段交付记录（12-03 09:20，东八）

- 分支 `feat/browser-0`，提交 `36037a9` `docs:盒里浏览器第 0 段的测量与探针`（随后合并为 `3618dce`）。
- 网页窗口焦点修复记录（Commit 1 `e56389d`，`src/display/webwin.ts`）：加 DIP 后页面模式下网页窗口也在独立进程，`inert` 设不进去；在 `window.blur` 的微任务里调用 `focus()` 拿回焦点时跨进程焦点切换尚未落定，改为对 `contentDocument` 不可达的隔离 iframe 跳过微任务、交由 `setTimeout(0)` 拿回（与 frame 模式一致，至多漏 1 键，随后按键全部留在嵌入页输入框）。
