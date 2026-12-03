# 盒里的浏览器：页面宿主、桌面浏览器应用与原版 playwright-cli

> 任务书：[tasks/browser.md](tasks/browser.md)。现状：**第 0 段（先量清楚）做完**（2026-12-03，东八）；第 1–3 段没开始。
> 本文先只有第 0 段的结论与数字；第 1 段起照 [desktop.md](desktop.md) 的写法补“是什么、怎样用、结构、安全、测试与数字、已知限制”。

## 这是什么（计划）

盒里的程序（以及经 `box.run` 调同样命令的盒外 agent）用**原版 `playwright-cli`** 打开、操作、截图盒里自己的网站；桌面上有一个
浏览器应用。盒里不放浏览器引擎：Playwright 照原样跑在盒里的 Node 上，起的“Chromium”是一个冒充的可执行文件，它把 fd 3/4 上的
CDP 交给屏幕里的页面宿主，页面由宿主浏览器自己渲染，页内代理（Portal 注入）执行脚本、合成输入、DOM 截图。总图见任务书。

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

看录音得出的（实测）：

- 页面上的活几乎全是 `Runtime.callFunctionOn`（对 Playwright 注入脚本的对象调函数）。注入脚本经 `Runtime.evaluate` 送进**每个新的
  执行上下文**（主世界与 `Page.createIsolatedWorld` 建的隔离世界各一份，约 346 KB 与 13.6 KB）；`snapshot` 的 YAML 由它在页里算出，
  所以只要页面的 DOM 一样，快照的文字就一样。
- 任务书列的 `Runtime.getProperties`、`addBinding`、`exceptionThrown`、`Page.reload`、`DOM.setFileInputFiles` 这两份录音里**没有**
  （`reload`、上传文件、`page.exposeBinding` 不在验收序列里）；第 1 段仍照任务书做，按这张表定先后。
- `console` 那条 404 的 favicon 错误来自 `Log.entryAdded`，不是 `consoleAPICalled`；`requests`／`request <n>` 显示的头来自两个
  `ExtraInfo` 事件。playwright-cli 没有 `network` 命令，是 `requests` 与 `request <n>`（任务书写的 network 即此）。
- `Target.setAutoAttach` 带 `waitForDebuggerOnStart: true`：新页面停着，等 Playwright 发完初始化（`Page.enable`、
  `Runtime.enable`、`addScriptToEvaluateOnNewDocument` 等）再 `Runtime.runIfWaitingForDebugger`。
- 有头无头都发 `Browser.getWindowForTarget`、`Browser.setWindowBounds`（视口大小）与 `Emulation.setDeviceMetricsOverride`。

### 2. Playwright 在 Linux 上怎样找浏览器，冒充的放哪

实测（读 `playwright-core` 的代码并在盒里验证）：

- **playwright-cli**：浏览器默认 `chromium`、channel 默认 `chrome`，Linux 上即 **`/opt/google/chrome/chrome`**；channel 是 chrome
  时开 Chromium 沙箱（不加 `--no-sandbox`）。改用别的：环境变量 `PLAYWRIGHT_MCP_EXECUTABLE_PATH`（另有 `PLAYWRIGHT_MCP_BROWSER`、
  `_HEADLESS`、`_USER_DATA_DIR`、`_CONFIG` 等）或配置文件。
- 结构：命令（客户端）起一个脱离的守护进程 `node playwright-core/lib/entry/cliDaemon.js <会话>`，等它的标准输出里出现
  “Daemon listening on”，之后经 Unix socket 说话；登记在 `~/.cache/ms-playwright/daemon/<哈希>/`；守护进程起浏览器。
  命令每次还会用 shell 起 `npm view` 查新版本，`NO_UPDATE_NOTIFIER=1` 或 `CI=1` 关掉。
- 起浏览器的参数（录下的）：`--remote-debugging-pipe --no-startup-window --headless --user-data-dir=<临时目录> --hide-scrollbars
  --mute-audio --blink-settings=… --disable-blink-features=AutomationControlled`，外加三十来个 `--disable-*`、
  `--enable-features=…`；`Target.createBrowserContext` 建上下文。
- **`@playwright/test`**：默认用 Playwright 自己下载的浏览器：`$PLAYWRIGHT_BROWSERS_PATH`（没有时 `~/.cache/ms-playwright`）下的
  `chromium_headless_shell-<修订号>/chrome-headless-shell-linux64/chrome-headless-shell`（无头）与
  `chromium-<修订号>/chrome-linux64/chrome`（有头），修订号写在 `playwright-core/browsers.json`（这一版 1255），带 `--no-sandbox`。
- **定下（第 1 段照做）**：盒里放 `/opt/google/chrome/chrome`（`playwright-cli open http://localhost:5173` 不带参数就用它）；
  另在 `~/.cache/ms-playwright/` 下按所装版本的修订号放两个同样的入口并写 `INSTALLATION_COMPLETE`，`@playwright/test` 不改配置也能用
  （修订号随 Playwright 版本变：入口按 `browsers.json` 现找，或由冒充的程序在第一次运行时补齐）。实测：放在
  `/opt/google/chrome/chrome` 的桩被盒里原版 playwright-cli 的守护进程照默认路径起来了（下一节）。

### 3. 盒里的 Node 能不能照 Playwright 的方式起子进程

实测（`boxpipe/`，`node bin/h5box.mjs --js-executables`，Node 宿主）：`spawn(node, [child], { stdio: ['ignore', 'inherit',
'inherit', 'pipe', 'pipe'] })` 给出 fd 3、4（盒里是一对 socketpair，`src/nodejs/bindings/process.ts`），NUL 分隔的消息照常。

| 往返 | 盒里 | 盒外（同一脚本） |
| --- | --: | --: |
| 第一条小消息 | 129–142 ms | 50 ms |
| 100 KB | 17 ms | 2.9 ms |
| 回 5 MB | 2.1–2.2 s | 347 ms |
| 来回各 4 MB | 2.85 s | 259 ms |
| 200 条小消息挨个等 | 每条 1.3–1.8 ms | 0.27 ms |
| 200 条一起发 | 11–27 ms | 3 ms |

（大消息的数字被脚本里 O(n²) 的 `Buffer.concat` 放大了，盒里盒外同一写法，只看比例。Playwright 最大的一条是 346 KB。）

- 先后：盒里子进程正常退出时父进程看到 fd 4 的 `end` → `exit` → `close` → fd 4 的 `close`；盒外是 fd 4 的 `close` 在 `exit` 之前。
  父进程 `end()` fd 3 时子进程收到 `end`；`SIGKILL` 报成 `signal: 'SIGKILL'`。Playwright 两种先后都认（下一条里它正常收尾）。
- **原版 playwright-cli 在盒里**：把 `@playwright/cli` 的安装复制进盒（`--copy`），`/opt/google/chrome/chrome` 放桩
  （`fake-chrome-stub.js`：只答 `Browser.getVersion`、`Target.createBrowserContext`、`Browser.close`，别的回错误）。
  `playwright-cli open http://localhost:5173`：客户端起守护进程、Unix socket 接上、守护进程按默认路径起桩、fd 3/4 上
  `Browser.getVersion` → `Target.setAutoAttach`（桩回错）→ `Browser.close`，命令以 Playwright 的协议错误退出（码 1），`list`
  随后说没有浏览器；整条链在盒里走通。耗时：盒里 `node -e` 191 ms，`playwright-cli --version` 2.8 s（盒外 0.56 s），`open`
  到桩被起来 5.7 s（盒外 1.16 s），桩里的 CDP 来回 45 ms，出错到命令退出 0.27 s。
- 拿不准：盒外同一条 `open` 出错后要 31 s 才退出，盒里不用（推断是这台主机出网受限，守护进程退出前有一个连不上的请求等到超时；没查）。

### 4. 原型

#### 页面死循环

做法（`probe-loop.mjs`）：嵌入页上 `boot()`、`display.attach(容器, { desktop: true, web: { links: () => true } })`、
`enablePortals()`，盒里 `httpd` 给一页 `loop.html`（载入 1.5 s 后 `while (true) {}`），经 `.desktop` 的 `Type=Link` 条目开成网页窗口；
循环开始后量：嵌入页的计时器（每 50 ms 一跳）、frame 文档（即盒里的桌面：frame 模式下屏幕与网页窗口的 iframe 都在 frame 的文档里）
的计时器与 `requestAnimationFrame`、嵌入页调 `box.exec('echo hi')`、从嵌入页关掉这个窗口、再开同一服务的另一页。变体 “dip”：
探针改写 `portal.sw.js`，导航的响应多一个 `Document-Isolation-Policy: isolate-and-require-corp`。frame 跨站＝嵌入页
`127.0.0.1`、frame `localhost`；同站＝`localhost` 的两个端口。“noiso”＝嵌入页自己不带 COOP/COEP。

完整 Chromium 159 的结果（实测，12-03 08:56–09:06）：

| 场景 | 网页窗口的页面在哪个进程 | 嵌入页 | 盒里的桌面 | `box.exec` | 关窗、再开一页 |
| --- | --- | --- | --- | --- | --- |
| 不用 frame（现状） | 与嵌入页同一个 | **卡死** | 卡死（同一文档） | 超时 | 做不了，整页一直卡着 |
| 不用 frame ＋ DIP | 自己的 | 20 跳/s | rAF 照常 | 163 ms | 关得掉，新页照常 |
| frame 跨站（现状） | 自己的（frame 源的站点） | 20 跳/s | 20 跳/s，rAF 照常 | 142 ms | 关得掉，新页照常 |
| frame 跨站、嵌入页不隔离 | 同上 | 20 跳/s | 20 跳/s | 143 ms | 同上 |
| frame 跨站 ＋ DIP | 与 frame 的文档同一个 | 20 跳/s | **卡死** | 180 ms | 关了窗仍卡（同一进程），新页不显示 |
| frame 同站（现状） | 与嵌入页同一个 | **卡死** | 20 跳/s | 超时（经嵌入页） | 做不了 |
| frame 同站、嵌入页不隔离 | 与嵌入页同一个 | **卡死** | 20 跳/s | 超时 | 做不了 |
| frame 同站 ＋ DIP | 与 frame 的文档同一个 | 20 跳/s | **卡死** | 157 ms | 关了窗仍卡，新页不显示 |

- “哪个进程”由 `Target.getTargets` 里网页窗口是不是单独的 iframe 目标、以及 `ps` 里吃满一个核的渲染进程判断；关窗后那个进程从
  `ps` 里消失（不用 frame ＋ DIP、frame 跨站两种），即关掉 iframe 就结束了死循环。
- 内核在 Worker 里，从没被拖住：`box.exec` 超时的几种都是因为它经嵌入页的主线程发出。
- DIP 的值换成 `isolate-and-credentialless` 结果相同（frame 同站、不用 frame 两种复测）。
- 页面在死循环前一刻 `postMessage` 的消息在所有场景里都没送到（推断：跨进程的消息也要等发它的任务结束才发出）；载入时发的都到了。
- **Playwright 的 headless shell 不做站点隔离**：同一组探针在它上面“frame 跨站”也卡死嵌入页（[architecture.md](architecture.md)
  “浏览器差异”早有记录）。第 1 段的死循环测试必须用完整的 Chromium（`channel: 'chromium'`）。

结论与办法：

1. **不用 frame**：浏览器应用打开的页面（只这些，或者顺带所有网页窗口，见下）由 Portal 加 DIP 就进了自己的进程；同源，不要新的源，
   嵌入页与桌面都不受影响。代价：页面成了跨源隔离的文档（`crossOriginIsolated` 为真），子资源要 CORP——Portal 给的响应本来都带
   `Cross-Origin-Resource-Policy: cross-origin`，盒外的子资源若没有 CORP 会被拦（用 `isolate-and-credentialless` 则只是不带凭据）；
   屏幕够不着页面的 DOM（`webwin.ts` 本就容忍），页面宿主与页内代理只经 `postMessage`／`MessageChannel` 说话（本来的计划）。
2. **frame 跨站**（architecture.md 推荐的部署）：现状就行，**不能**加 DIP（加了页面反而进 frame 的进程，拖死桌面）。
3. **frame 同站**（architecture.md 不推荐的部署）：两种都不完美。不加 DIP 拖死嵌入页（越红线）；加 DIP 嵌入页无事，但桌面一直卡到
   重新载入（内核与 `box.exec` 照常）。要两头都保住，页面得放到第三个源上——这就是任务书说的“换到别的站点”。**提议**：这种部署下
   也加 DIP（守住红线，桌面卡死写进已知限制并给出“frame 放到别的站点”的建议），不另开源；frame 由 `location.ancestorOrigins`
   判断嵌入页与自己是否同站。这一条要主会话定。
4. **现有的网页窗口**在“不用 frame”与“frame 同站”时已经会被一个死循环的页面拖死嵌入页（上表第一、六行，与浏览器应用无关）。
   同样加 DIP 就能修；改不改、何时改由主会话定（会改变网页窗口页面的隔离状态）。
5. 卡死的察觉：页面宿主与页面不在一个进程，宿主自己发心跳给页内代理，几秒不回就当它卡死，给 Playwright `Inspector.targetCrashed`
   与对未完成调用的错误，并能关掉标签页结束那个进程。同一个源的盒里页面（标签页、网页窗口）在同一个进程里，一个卡死其余一起卡
   （推断，按进程模型；没单独量）。
6. Firefox、WebKit 没有 DIP（WebKit 也不做站点隔离），不用 frame 时页面死循环必然拖死嵌入页（推断，没量；任务书只保 Chromium）。

#### 后台标签（不显示的 iframe）

做法（`probe-hidden.mjs`）：一页里九种摆法的 iframe，各自数 `requestAnimationFrame`、`setInterval(16)`、`setTimeout(0)` 与 `load`；
Playwright 默认关掉的三个节流开关（`--disable-background-timer-throttling`、`--disable-backgrounding-occluded-windows`、
`--disable-renderer-backgrounding`）打开。完整 Chromium 159，每秒次数（实测）：

| iframe 的摆法 | 同源（同进程） | 同源 ＋ DIP（另一进程） | 跨站（对照） |
| --- | --- | --- | --- |
| 正常显示 200×150 | 60 / 62 / 236 | 415 / 62 / 236 | 295 / 62 / 238 |
| `display: none` | 60 / 62 / 237 | 417 / 62 / 237 | **1 / 2 / 5** |
| `visibility: hidden` | 60 / 62 / 238 | 418 / 62 / 238 | 297 / 63 / 239 |
| 移出视口（left: -10000px） | 60 / 63 / 240 | 419 / 62 / 239 | **1 / 3 / 5** |
| `opacity: 0` | 60 / 63 / 240 | 419 / 63 / 239 | 298 / 63 / 239 |
| 1×1 | 60 / 63 / 240 | 420 / 62 / 239 | 298 / 63 / 239 |
| 0×0 | 60 / 63 / 241 | 421 / 63 / 239 | 298 / 63 / 239 |
| `clip-path: inset(50%)` | 60 / 63 / 240 | 420 / 62 / 240 | **3 / 2 / 5** |
| 压在别的元素下面 | 60 / 63 / 241 | 421 / 63 / 240 | 298 / 63 / 240 |

（三个数依次是 rAF、`setInterval(16)`、`setTimeout(0)`；`load` 都在 100–370 ms 内到；`visibilityState` 都是 `visible`。）

- 同源的 iframe（加不加 DIP）无论怎样藏都不被节流；跨站的 iframe 在 `display: none`、移出视口、被裁掉时降到每秒一两次——又一条
  不把页面放到别的站点上的理由。
- 另一进程里的 rAF 每秒四百上下是 headless 没有垂直同步的结果（推断）；有头时随屏幕刷新。
- **选定**：无头的标签页＝屏幕里一个**照视口大小**、`visibility: hidden` 的 iframe（不接指针、不进 Tab 顺序，页面的视口与布局与
  可见时一样，截图尺寸对得上）。不用 `display: none`、1×1、0×0：页面的视口跟着变成 0 或 1，布局与快照都不对。
- 没量：嵌入页整个标签在浏览器后台时，浏览器对整页（含 Worker 外的一切）节流，这对所有盒里页面一样，不是本功能特有的。

#### DOM 截图

做法（`probe-shot.mjs`）：SnapDOM 3.7.1（`portal.capture.js` 已打包的那一份，MIT，不新增第三方代码），与 `capture-draw.ts`
同样的选项（`clip` 为视口、`scale: 1`、`dpr: 1`、不缓存），画成 canvas，与 `page.screenshot()` 逐像素比。视口 800×600，
五个页面：Vite 模板（深色、SVG 与 PNG 图标）、网络字体（`@font-face` 加系统无衬线与中文）、canvas（2D 渐变与圆、WebGL 清屏）、
图片（重复背景、圆角加阴影、滤镜、旋转、内联 SVG）、表单与表格。

| 页面 | SnapDOM 第一次 | 之后五次中位数 | 真截图 | 差得多的像素（照现在的画法） | 差得多的像素（根元素 `flow-root`） | 平均差（后者） |
| --- | --: | --: | --: | --: | --: | --: |
| vite | 109–138 ms | 45–50 ms | 42–56 ms | 0.10 % | 0.10 % | 0.05 |
| font | 208–244 ms | 63–69 ms | 37–50 ms | 6.00 % | 0.77 % | 0.27 |
| canvas | 130–133 ms | 47–53 ms | 60–77 ms | 1.37 % | 1.37 % | 1.31 |
| images | 107–123 ms | 46–50 ms | 37–45 ms | 11.89 % | 0.12 % | 0.05 |
| form | 112–117 ms | 48–50 ms | 43–55 ms | 3.56 % | 1.18 % | 0.80 |

（“差得多”＝某个通道差超过 32；平均差是 0–255 上三通道的平均。三次运行的范围。）

走样的类别（实测，对着差异图看）：

1. **body 的上边距丢了**：照现在的画法，整页内容往上移了 body 的 `margin-top`（20、24 px 的页面就移 20、24 px，按位移对齐后差异
   降到 0.04–0.98）。画的时候给根元素 `display: flow-root`（根元素本来就是块格式化上下文，页面自己的布局不变）就对了，见上表。
   推断 `box.capturePortal()` 现在的图有同样的位移（同一个库、同样的选项）；第 1 段修 `capture-draw.ts` 时一起修。
2. 文字的抗锯齿略有不同：每个字的边缘一圈浅差，不影响读。
3. 原生控件的外观：文本框边框画成内凹的样子，`textarea` 右下角的拖拽柄没了，表格行高差一两个像素。
4. canvas：内容照抄（2D 与 `preserveDrawingBuffer: true` 的 WebGL），整体偏 1–2 px。不带 `preserveDrawingBuffer` 的 WebGL
   画布会是空的（推断，SnapDOM 读不到已交换的缓冲）。
5. 没出现的：阴影、滤镜、旋转、重复背景、内联 SVG、网络字体（字体文件同源可取）都对。滚动条 Playwright 本来就隐藏
   （`--hide-scrollbars`）。跨源且不带 CORS 的图片会缺（SnapDOM 的已知行为，盒里的页面经 Portal 同源，一般碰不到）。

- 耗时：800×600 一张约 50 ms（第一次 110–240 ms，字体要内联），与真截图同一量级；整页截图按面积增长，没量。
- 选定：`Page.captureScreenshot` 用 SnapDOM（复用 `portal.capture.js` 的画法与按需载入），加上第 1 类的修正；视口与整页两种。

### 第 0 段之后：第 1 段的范围与做法

总体做法不变（原版 Playwright ＋ 冒充的 Chromium ＋ 页面宿主 ＋ Portal 注入的页内代理）。按上面的结果调整的：

- 进程隔离按部署分（死循环一节的 1–3 条）；第 3 条要主会话先定。
- 必需清单以第 1 节两张表为准；注入脚本每个上下文 346 KB，页内代理用 `eval`／`new Function` 执行它——页面自己的 CSP 不许
  `unsafe-eval` 时执行不了（真 CDP 不受页面 CSP 管）。办法待定：浏览器应用打开的页面由 Portal 去掉或放宽它的 CSP（只影响盒里页面
  自己，不碰盒的边界），或写进已知限制。
- 隔离世界照任务书用闭包近似；`executionContextCreated` 给出 `auxData: { frameId, isDefault, type: 'isolated' }` 的假上下文。
- 冒充的可执行文件放 `/opt/google/chrome/chrome` 与 Playwright 下载目录里的两个入口（第 2 节）。
- 无头标签页用视口大小、`visibility: hidden` 的 iframe；截图用 SnapDOM 加根元素 `flow-root`。
- 盒里 Playwright 的启动成本：`open` 到浏览器被起约 5.7 s（盒外 1.2 s），之后每个 CDP 来回 1–2 ms 级。

### 第 0 段审过后定的（12-03）

1. frame 与嵌入页同站：Portal 的页面也加 DIP，守住嵌入页；盒里的桌面卡到重新载入，写进已知限制，推荐 frame 跨站部署。frame
   发现自己与嵌入页同站时在控制台警告一次。不另开源。
2. 现有的网页窗口在“不用 frame”“frame 同站”两种部署下也加 DIP，值用 `isolate-and-credentialless`；frame 跨站维持不加。
   这是第 1 段第一个单独的提交。不用 frame 时要实测：加了之后盒里的页面还碰不碰得到嵌入页的 DOM。
3. CSP：Portal 只对自动化会话打开的标签页放宽——在 `script-src`（没有就改 `default-src`）里加 `'unsafe-eval'` 与页内代理脚本的
   哈希，其余指令不动；用户自己开的标签页与网页窗口不改。差异写进已知限制。

另外要在第 1 段量的：同源两个标签页一个死循环时只关它能不能停住（停不住就定收场办法）；卡死察觉用心跳加
`Inspector.targetCrashed`；盒里 `open` 的 5.7 s 花在哪（载入 playwright-core、守护进程、起冒充的程序、第一次建上下文）；
`box.capturePortal()` 是否也有上移（有就单独修）。

### 已知限制（第 0 段看到的）

- 部署成 frame 与嵌入页同站时，死循环的页面要么拖死嵌入页、要么拖死桌面（见上）；推荐的跨站部署没有这个问题。
- 同一个源的盒里页面共用一个进程，一个死循环其余一起卡（推断）。
- Firefox、WebKit：不用 frame 时死循环拖死嵌入页（推断）。
- DOM 截图近似：文字抗锯齿、原生控件外观、WebGL 画布有差别。

### 数字一览（第 0 段）

| 项 | 值 |
| --- | --- |
| 验收序列的 CDP | 453 条、2.0 MB、最大 346 KB；方法 39 种、事件 23 种（`@playwright/test` 另加 3 种方法、3 种事件） |
| 盒里 fd 3/4 往返 | 小消息 1.3–1.8 ms，100 KB 17 ms |
| 盒里 `playwright-cli open` 到起浏览器 | 5.7 s（盒外 1.16 s） |
| 死循环 | 不用 frame ＋ DIP、frame 跨站：嵌入页与桌面 20 跳/s，`box.exec` 142–163 ms |
| 不显示的同源 iframe | 不节流（rAF 60/s、计时器照常） |
| DOM 截图 800×600 | 约 50 ms（第一次 110–240 ms），修正后差异 0.1–1.4 % 的像素 |

### 第 0 段交付（12-03 09:20，东八）

- 分支 `feat/browser-0`，提交 `36037a9` `docs:盒里浏览器第 0 段的测量与探针`；没改代码，`npm run regress` 的计划是“nothing to run”
  （改动都在 `docs/` 与 `prototypes/`）。探针在 `prototypes/browser/`，手动跑，用法见那里的 README。
- 给 status.md 的一行（建议）：盒里的浏览器第 0 段：录了 playwright-cli 验收序列与 @playwright/test 的 CDP 必需清单；原版
  playwright-cli 在盒里走到起浏览器；死循环（不用 frame 时网页窗口会拖死嵌入页，加 DIP 可解；frame 跨站无事）、后台 iframe
  节流、DOM 截图（约 50 ms，body 上边距的位移可修）有数字；🔬 测量（完整 Chromium 159；Firefox、WebKit 没量）。
- 给 testing.md 的：第 0 段不加步骤；第 1 段的死循环步骤得用完整 Chromium（`channel: 'chromium'`）——Playwright 的 headless
  shell 不做站点隔离，跑出来的结果不代表真浏览器。
- 体积：没改代码；当时 `display.js` gzip -9 是 46 893、`desktop.js` 是 27 211（`npm run build` 的产物）。
- 拿不准的：盒外 `playwright-cli open` 出错后要等 31 s 才退出（推断是这台主机出网受限，定了不查）；任务书列的
  `Runtime.getProperties`、`addBinding`、`Page.reload`、`DOM.setFileInputFiles` 在验收序列里没出现，第 1 段照样做。

## 第 1 段：Portal 隔离（DIP，先行的单独提交）

- **做法**：Portal 的 Service Worker URL 多一个 `?isolate=1`（`src/portal/protocol.ts` 的 `portalWorkerUrl` / `portalWorkerPolicy`，
  值为 `PORTAL_ISOLATION = 'isolate-and-credentialless'`）。打开时 `sw.ts` 的 `boxResponse()` 对每个盒内响应加
  `Document-Isolation-Policy: isolate-and-credentialless` 并去掉盒里服务器自己送的同名头；`Policy` 应答带 `isolate: boolean`
  （旧版 `portal.sw.js` 缺省该字段，`client.ts` 的 `inForce` 对旧 worker 仍只比对 `csp`，不超时）。
- **哪些部署加**：
  - 不用 frame（页面模式，`src/api/h5box.ts`）：加。
  - frame 跨站（`src/frame/frame.ts` + `src/frame/site.ts`）：不加（维持原样，避免网页被放进 frame 自己的进程）。
  - frame 同站：加，并在控制台警告一次（建议把 frame 部署在独立站点上）。同站判断先看协议与主机名（端口不算，IP 与单标签名如
    `localhost` 自成一站，末尾两段不同则跨站），仅在末尾两段相同的域名间用一次即设即删的 `SameSite=Strict` cookie 问浏览器。
- **不用 frame 时的 DOM 边界实测（Chromium 159，完整 Chromium 与 Playwright headless shell 一致）**：
  - 盒里页面读 `parent.document`、`top.document`、`parent.location.href` 全抛 `SecurityError`，不再碰得到嵌入页的 DOM（此前可直读）。
  - 嵌入页读 Portal iframe 的 `contentDocument` 为 `null`、读 `contentWindow.document` 抛 `SecurityError`（`postMessage` 与
    `box.capturePortal()` 照常）。这是对嵌入方的公开行为变化：在 Chromium 页面模式下，嵌入方不再能用脚本直接碰自己放的 Portal 预览
    iframe 的 DOM；`tests/e2e` 里 4 处直接读预览 DOM 的步骤（`run.mjs`、`40-portal-streams`、`42-portal-routing`、`45-python`）
    在 Chromium 上改为经 Playwright 的 frame 读，Firefox／WebKit 保持原样。
- **网页窗口焦点（`src/display/webwin.ts`）**：加了 DIP 后，Chromium 页面模式下网页窗口的页面也在独立进程，`inert` 设不进去；而且在
  `window.blur` 的微任务里调用 `focus()` 拿回焦点时，Chromium 的跨进程焦点切换尚未落定，本地 `activeElement` 虽已改回嵌入页输入
  框，后续按键仍进 iframe，且 `setTimeout(0)` 那次检查因 `shadow.activeElement` 已空而跳过（此前 42 键被抢 27 键）。改为对
  `contentDocument` 不可达的隔离 iframe 跳过微任务、交由 `setTimeout(0)` 拿回，与 frame 模式一致：在抢焦点的那一瞬至多漏 1 键，
  之后按键全部留在嵌入页输入框。
- **测试**：单元 `tests/unit/frame.test.ts`（同站判断与 cookie 探测）、`tests/unit/portal.test.ts`（`?isolate=1` 与 DIP 头，屏蔽服务
  器同名头）；浏览器 `tests/e2e/steps/56-portal-isolation.mjs`（页面模式 DOM 隔离＋死循环不拖垮嵌入页＋关窗后恢复；跨站 frame 无
  DIP 无警告；同站 frame 警告一次＋带 DIP＋死循环不拖垮嵌入页）与 `99-display-webwin.mjs`。

