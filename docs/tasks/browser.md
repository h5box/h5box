# 任务书：盒里的浏览器——页面宿主、桌面浏览器应用与原版 playwright-cli

> 2026-12-03 写，交给接手的人独立完成（不连工作站）。分 4 段（第 0 到第 3 段），按顺序做，每段做完交一次（见“交付”）。全部做完，
> 主会话把结论并进 [desktop.md](../desktop.md)、[architecture.md](../architecture.md) 与 [status.md](../status.md)，删掉这份任务书。

## 目标与用户定下的（12-03）

- 场景：① AI 在盒里写网站，自己打开、操作、截图来测；② AI 写的应用装好，给用户在桌面上用。
- 用浏览器的是**盒里的程序**（盒外的 agent 经 `box.run` 调同样的命令）。命令就用**原版 `playwright-cli`**，不做 MCP。
- **桌面上要有一个浏览器应用**。截图**近似即可**。**先只保 Chromium**：Firefox、WebKit 里做不到的跳过并写明原因，但不许把桌面弄坏。
- **不在盒里放浏览器引擎**：同盒里的 Node 一样，原版的程序与库照跑，只换掉最底下那层；页面由宿主浏览器自己渲染。

## 总体做法（主会话的提议；第 0 段量完可以改，改了在交付里写清理由）

```
盒里    playwright-cli / Playwright（原版，跑在盒里的 Node 上）
          │ 启动“chromium”，--remote-debugging-pipe：fd 3/4 上 NUL 分隔的 JSON，讲 CDP
盒里    冒充 Chromium 的可执行文件（新做）
          │ 盒里已有的通道（盒里的 Unix socket，或显示的协议；不新开系统调用）
屏幕    页面宿主（新做，按需载入）：管浏览器上下文与标签页，把 CDP 翻成对页内代理的请求
          │ postMessage / MessageChannel
页面    页内代理（新做，Portal 往 HTML 响应里注入）：执行脚本、远程对象表、合成输入、DOM 截图、控制台、导航与网络事件
桌面    浏览器应用（新做）＝页面宿主看得见的一面：标签页、地址栏、前进后退刷新；有头的会话在里面是标签页，无头的是不显示的标签页
```

## 先读

`AGENTS.md`、`src/agent/AGENTS.md`、`src/nodejs/AGENTS.md`；[desktop.md](../desktop.md) 的“网页窗口”（含“安全”“测试与数字”）、
“agent 怎样用桌面”、“再加一种外壳自己画的窗口要改的地方”；[architecture.md](../architecture.md) 的 Portal 与“Node.js（原型）”；
`src/display/webwin.ts`、`src/portal/`（`sw.ts`、`routing.ts`）、`src/frame/`；[testing.md](../testing.md) 的“命令”与“怎样加测试”。

## 环境（全新云端容器）

1. `npm install`；照 README 把 v0.8.0 release 的程序包 `h5box-apps-0.8.0.tar.gz` 解进 `demo/`。
2. `node tools/nodejs/fetch-fixtures.mjs`；`npm run build:node`；`npm run build`。
3. playwright-cli 与它用的 playwright-core：先核对 npm 上的包名与版本（主会话记得是微软的 `@playwright/cli`、命令叫 `playwright-cli`，
   以 npm 上的为准），钉版本与 sha256，照 `tools/nodejs/fetch-fixtures.mjs` 的做法当夹具下载，**不进仓库**。
4. 盒外装一份同版本的 playwright-cli 与 Playwright 自带的 Chromium，用来录对照。
5. 测试命令照 testing.md；单步 `STEP_FILES=<文件> npm run test:e2e`；合入前 `npm run regress -- --plan` 与 `npm run regress`
   （affected）。Firefox、WebKit 由主会话跑。

## 第 0 段：先量清楚（约 1–2 天）

1. **录 CDP**：盒外用真 Chromium 把下面第 1 段“验收”里的命令序列跑一遍，把 Playwright 发的方法、用到的参数字段、收的事件录下来
   （`DEBUG=pw:protocol`，或自己在管道上包一层）。这份“必需清单”就是第 1 段的范围，放进交付。
2. **Playwright 在 Linux 上怎么找浏览器**：playwright-cli 默认用哪个 channel 与路径、怎样经配置或环境变量指定；定下冒充的可执行文件放哪，
   使 `playwright-cli open http://localhost:5173` 不带额外参数就能用。
3. **盒里的 Node 能不能照 Playwright 的方式起子进程**：stdio 的第 3、4 个是管道、NUL 分隔的大消息、子进程退出与管道关闭的先后。
4. **原型量三件事**（各给数字与做法）：
   - **页面死循环**：网页窗口里 `while (true) {}`，Chromium 里盒里的桌面（屏幕、外壳）与嵌入页各自还动不动；frame 模式下 frame 与嵌入页
     不同站、同站各量一次，不用 frame 也量。红线：**盒里的东西不能拖垮嵌入页**；拖垮盒里的桌面要写清楚，并给出办法与代价。
   - **后台标签**：不显示的 iframe（`display: none`、`visibility: hidden`、移出视口、透明、1×1）里 `requestAnimationFrame`、计时器、
     `load` 事件各怎样；选一种不被节流的“无头”做法。
   - **DOM 截图**：用 SVG `foreignObject` 一类的办法把典型页面（Vite 的模板、带网络字体、canvas、图片）画进 canvas，量耗时，与真截图比，
     记下走样的类别。
5. 交第 0 段的报告。死循环那一条若要改总体做法（例如页面得换到别的站点上），**停下等主会话回话**再开第 1 段。

## 第 1 段：页面宿主、冒充 Chromium、桌面浏览器应用（约 2–3 周）

要做：

- **页内代理**：Portal 只给浏览器应用打开的页面往 HTML 响应里注入一个同源脚本（用路径或标记区分，别的网页窗口不变）；同源的子 iframe
  同样注入；导航后重新接上。
  - 远程对象：每个执行上下文一张表（objectId → 值）；`Runtime.evaluate`、`callFunctionOn`、`getProperties`、`releaseObject`、
    `addBinding`；`consoleAPICalled`、`exceptionThrown`、执行上下文的建与销；`Page` 的帧树、生命周期事件、`navigate`、`reload`、历史。
  - Playwright 的隔离世界（`Page.createIsolatedWorld`）在页面里造不出来：用主世界里的闭包近似，写进已知限制（页面改了内置对象的原型会影响它）。
  - **合成输入**：鼠标按坐标落到 `elementFromPoint`，补齐 pointer、mouse、聚焦、click 的次序；键盘的 keydown、keypress、keyup 加上文字插入
    （`execCommand('insertText')` 一类，让框架的受控输入收得到）；Enter 提交表单、Tab 移焦点、Backspace 删字这些默认动作要补；
    `Input.insertText`；`DOM.setFileInputFiles`。合成事件不是可信事件，做不到的写进已知限制。
  - `Page.captureScreenshot`：第 0 段选的 DOM 截图，视口与整页两种，近似。
  - 网络：Portal 的 Service Worker 看得到每个请求，给出 playwright-cli 的 network 命令要的 `Network.*` 事件。
- **页面宿主**：浏览器上下文与标签页的生命期，`Target.*`（建与关页面、自动附着、会话 id）、`Browser.*`。只认盒自己的服务（同网页窗口：
  `localhost` 等，经 Portal）；别的地址给一页说明，不出网。没接上页面（无头、Node）或没 `enablePortals()` 时报清楚的错误。
- **冒充的 Chromium**：盒里的可执行文件，认 Playwright 启动时给的参数（`--remote-debugging-pipe`、`--headless`、`--user-data-dir` 等，
  不认的忽略并记下），把 fd 3/4 上的 CDP 转给页面宿主；进程退出或 `Browser.close` 时关掉它的标签页。几个盒里程序同时用时互不相干。
- **桌面浏览器应用**：外壳自己画的窗口（照 desktop.md 那一节），标签页、地址栏（显示盒里的地址）、前进、后退、刷新、关标签；桌面图标与启动器条目。
  有头的会话在里面开标签页，用户看得到，也能接手点和打字；无头的不显示。
- **屏幕截图**（`screenshot()`、agent 的 `desktop_look`）：浏览器应用与网页窗口里的内容能用同一个 DOM 截图放进图里就放；做不到维持现在的占位色。

不做：盒外的网站（出网、改写代理）；Firefox、WebKit 的保证；`--remote-debugging-port`（有余力再做）；扩展、下载管理、打印、PDF。

验收（Chromium；浏览器步骤与集成测试都要有）：

- 盒里起一个站（程序包里现成的 http 服务，或 `npx vite`），`playwright-cli` 的 `open`、`snapshot`、`click`、`fill`、`press`、`screenshot`、
  `console`、`network`、开关与列标签页、`close`，结果的形状与盒外真 Chromium 一样（快照的文字一致，截图近似）。
- 原版 `@playwright/test` 在盒里跑一个小测试文件（导航、点击、填表、断言文字、截图，三五个用例）全过。
- 有头时桌面浏览器应用里出现这个标签页，用户在里面点、打字照常；无头时不显示。
- 页面死循环不拖垮嵌入页（第 0 段的结论落地）；页面卡死或崩掉时 Playwright 收到相应的错误，不是一直等。
- 首屏包不变大：`display.js` ≤ 47 300、`desktop.js` ≤ 28 000（测试构建、gzip -9，现值见 status.md）；页面宿主、浏览器应用、页内代理都按需载入，
  各自的体积写进交付。热路径（按键、指针、每帧）不加开销；没开浏览器时不多载一个字节。

## 第 2 段：pywebview 的 h5box 后端，与“装成桌面应用”（约 1 周）

- pywebview 原样用 pip 装（纯 Python），加一个 h5box 平台后端（与它自带的 winforms、cocoa、gtk、qt 后端同样的接口），`PYWEBVIEW_GUI=h5box`
  或在盒里自动选中。支持：`create_window`（url 与 html）、`start()`（含 `http_server=True`）、`evaluate_js`、`js_api` 与 `expose`
  （页面里 `window.pywebview.api.*` 回 Promise）、标题、大小、移动、最小化、全屏、关闭、`loaded`／`closed` 等事件、`create_file_dialog`
  （接桌面的选择框）。窗口用页面宿主，不带地址栏与标签页。
- 先确认盒里 Python 的线程撑得住 pywebview（界面循环在主线程，用户函数在另一个线程）；撑不住先报主会话。
- **装成桌面应用**：一个应用＝一个桌面条目加它的后端命令；点图标起后端、等页面能开再开窗口，关掉最后一个窗口停后端，再点切到已有的窗口。
  第 3 段的网页应用用同一套。
- 验收：一个 pywebview 示例（计数器、经 `js_api` 读写盒里的文件、文件对话框）在盒里装好、从桌面图标打开、用、关；同一份代码在真电脑上
  能跑（写说明即可，不用测）。

## 第 3 段之前：playwright-cli 命令提速（约 2–3 天）

- 第 1 段量出：盒里每条命令 2.2–2.8 s（盒外 0.6–1.2 s），其中 `require(coreBundle.js)` 占 1.8–2.0 s，每条命令都重新载入一遍。
  AI 测一个网站要发几十条命令，这是场景①里最大的差距。
- 先量这 1.8–2.0 s 在读文件、编译、执行上各占多少；再试让盒里 Node 载入大模块时用上浏览器的代码缓存（或别的办法让第二次起得快），
  目标是 `snapshot` 一条接近 1 s。只动盒里 Node 的模块载入，不改 playwright。分支 `feat/browser-cli`（从 `feat/browser-2` 拉）。
- 验收：`snapshot`、`click` 改前改后的分解写进 `docs/browser.md`；Node 相关的集成测试与步骤全过；首屏的包不变大。

## 第 3 段：网页应用装成桌面应用（约 1 周）

用户定（12-04）：第 3 段为的是**让 AI 写的应用能装给用户用**，不做 Electron 兼容（等有现成的 Electron 程序要跑再说）。AI 写应用的默认做法：
前端网页加 Web App Manifest；要读写盒里的文件、跑命令，就带一个 Node 或 Python 的后端。同一个应用放到盒外，用浏览器也能开。

- **装与卸**：盒里一条命令（做进 `h5box-webapp`，不加新程序）把一个应用目录装成桌面应用，也能卸掉。清单是 `manifest.json` 或
  `manifest.webmanifest`（也从 `index.html` 的 `<link rel="manifest">` 找），用其中的 `name`／`short_name`、`icons`、`start_url`、`display`、
  `scope`；后端写在清单里 h5box 自己的字段（例如 `"h5box": { "exec": "node server.js", "port": 3000 }`，浏览器会忽略不认识的字段）。
  装好就是第 2 段的桌面条目（`SingleMainWindow=true`）加清单里的图标，起停照第 2 段那一套。
- **没有后端的应用**：盒里直接把目录当静态网站开，不为它起 Node 或 Python（起它们要几秒）。
- **数据**：两个应用的 localStorage、IndexedDB 不能互相看见（盒里的网页现在同一个源，见 architecture.md 的“隔离的源”）。先查清再给方案，
  例如在应用窗口里按应用分开 localStorage 并存进盒里的文件（这样跟着卷与快照走），IndexedDB 按应用改库名；做法与代价写进交付，拿不准先报主会话。
- **应用自己的 Service Worker**：注册失败时应用照常能用，Portal 的 SW 不受影响；不做离线缓存。
- **给 AI 的说明**：`docs/browser.md` 写“怎样写一个能装的应用”（目录、清单、后端、数据放哪、先用 playwright-cli 测再装）；agent 的环境说明里
  提到这条命令。
- 不做：Electron、Neutralino 一类的兼容层，原生菜单与托盘，推送通知，应用商店与自动更新。
- 验收：两个示例应用——纯前端的待办（用 localStorage 存数据）、带 Node 后端读写盒里文件的——在盒里装好，从桌面图标打开（没有地址栏，
  标题与图标取自清单），再点就切到已有的窗口，关掉后后端进程结束，卸掉后图标消失；两个应用的数据互不可见，数据放在哪、刷新后在不在写清楚
  并测到；Chromium 与 Firefox 都跑；量出从点图标到页面能用的时间。同一个目录在盒外用任意静态服务器加浏览器能开（写说明即可，不用测）。

## 边界与规矩

- **边界不能松**：页面是盒里的东西（同 desktop.md“网页窗口”的“安全”）；新的通道只转发 CDP 与应用的消息，不给页面或盒里的程序开新的出口；
  嵌入方的开关照旧（不用 frame 时网页窗口要 `web.links` 明说才开，浏览器应用同样）。
- **取舍**：性能、体积、兼容优先于盒内的加固；盒里的东西不能拖垮外面的页面。
- **第三方**：playwright-cli、Playwright、pywebview 都在盒里运行时装，不进仓库；要把第三方代码打进 h5box 自己的产物
  （例如截图用的库）先停下问主会话（许可、体积、NOTICE）。
- 不改 `AGENTS.md`、`README.md`、`NOTICE`、`docs/status.md`、`docs/testing.md`（要加的文字放进交付）；设计与手册写进新的 `docs/browser.md`
  （照 desktop.md 的写法：是什么、怎样用、结构、安全、测试与数字、已知限制）。
- **提交**：只在自己的分支（`feat/browser-<段号>`）上，不推 `main`；中文 `type:简短说明`，第二行空，正文每行 `- ` 开头；不带 `Co-Authored-By`，
  不写任何工具、助手或模型的名字，不写人名、邮箱、临时目录的路径。
- 实测与推断分开写；时间写东八。不在已知偶发清单里的失败，查到根因或给出与改动无关的证据，不贴“偶发”了事。

## 交付（每段一次）

- 分支名与头的提交；`npm run regress` 各道的过／败／跳过；新加的测试文件。
- `docs/browser.md` 的这一段；给主会话的文字：status.md、testing.md 要加的几行与已知限制。
- 体积：`display.js`、`desktop.js` 与新的按需脚本，改前改后的值。
- 没做成的、拿不准的、与本任务书不同的做法及理由。
