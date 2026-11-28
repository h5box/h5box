# 应用包：设计

> 状态：“分步”的第 1 步**登记与打开**已做（2026-11-24）：`AppInfo.type` 的 `'Package'`、Portal 的 SW 从盒里的文件给包的文件、`launch()`
> 在网页窗口里开（“做法”的“第 1 步怎样做的”、“装与登记”、“实现时定的”）；其余各步仍是设计。做法用户已定（下一段）：应用包与网页窗口一样同源，
> 经 Portal 从盒里的文件给。原型在 [prototypes/app-packages/](../prototypes/app-packages/README.md)（不起盒，量的是选型时比的几种做法）；“实测”一节是
> 那时量的原样，里面不透明源的各行是没选的做法的记录。网页窗口这一层（已做）见 [desktop.md](desktop.md)“网页窗口”。

**已定的（用户 2026-11-24）**：应用包的权限就等于盒里任何一个程序的权限，信任边界是盒子而不是包；frame 模式下网页窗口默认开，应用包用同源；
用 frame 时用户拖入、agent 放进目录都能装，不用 frame 时默认只有嵌入方能装；嵌入方给网址的程序暂不做。所以清单不声明能力，装与用都没有逐包的
同意，包与包之间不设墙。

## 这是什么，能做什么，怎么用

**应用包**是用网页做的程序：一个 zip（扩展名 `.h5app`），里面一个清单 `manifest.json`（名字、图标、入口页）加网页代码。装进盒的文件系统后它是
一个登记的程序：桌面上有图标、启动器里有它，双击或 `launch()` 开在网页窗口里，与 Wayland 的窗口一起叠放、进任务栏。内容由 h5box 从盒里的文件
直接给（Portal 的 Service Worker 多一条路由），不要盒里起 HTTP 服务。它是普通的网页：多个文件、相对地址、模块之间的 `import`、样式里的地址、
Worker 都照常，不用打包。页面里有 Portal 给每个页面都插的垫片（`portal.sw.js`），经它与一份按需载入的脚本：

- **agent 看得见、操作得了**：截图里有窗口的内容（页面自己重画，同 `capturePortal()`），agent 的点击、打字在页面里合成；
- **用户在窗口里的操作算用户的**（仲裁的安静期照常，agent 让着）；
- 标题随页面；读写盒里的文件、跑命令经屏幕调盒：每个包都有，权限同盒里的程序，不声明也不问。

前两条对 `Link` 的网页窗口（盒里的服务给的页面）同样做得到：两种窗口同一个源、同一个垫片，差别只在内容是文件给的还是服务给的。

```json
{
  "id": "org.example.notes",
  "name": "Notes", "name@zh-CN": "笔记",
  "icon": "icon.svg",
  "entry": "index.html"
}
```

| 谁 | 怎么装 | 怎么开 |
| --- | --- | --- |
| 用户（用 frame 时） | 把 `.h5app` 拖到桌面上（拖入的文件本来就经只读的 Blob 挂载进盒，见 display.md“拖入”；拖到桌面空处就装，是“分步”第 4 步） | 桌面图标、启动器 |
| agent（用 frame 时） | 把 `.h5app` 或解开的目录放进 `~/.local/share/h5box/apps/`（往目录里写文件，同放 `.desktop`） | 工具的 `launch`，id 是清单的 `id` |
| 嵌入方（两种模式） | `box.display.install(blob)`（只是拆包、放进目录；形状见“接口”） | `box.display.launch(id)` |
| 不用 frame 时 | 放进目录的都登记、都列得出，开不开由嵌入方说：同 `Link` 的那道门（`attach()` 的 `web.links`，没给就不开，`EACCES`），见“安全” | 同上 |

## 做法

**包的文件由 Portal 的 SW 按地址从盒里的文件给；页面与网页窗口的页面一样同源、一样带垫片。**

- **地址**：`/__portal__/<盒>/app/<id>/<包里的路径>`（端口的位置上是 `app`），入口是清单的 `entry`。SW 收到请求，向持有这个盒的页面（或 frame）
  要这个文件（内核按 `<apps 目录>/<id>/<路径>` 读），按扩展名给 `Content-Type`，其余同 Portal 给盒里服务的响应：COEP、CORP、嵌入方追加的 CSP
  （`enablePortals({ csp })`）、HTML 里插垫片。
- **页面里的脚本分两份**：每个 Portal 页面都有的垫片只加认得出自己、转消息的那一点（它长一个字节，每个页面都付）；页面的接口
  （`window.h5box`）、合成输入、截图都在按需载入的脚本里（同 `portal.capture.js` 的做法）。
- **与 `Link` 的网页窗口共用**：窗口、激活与键盘的交接（iframe 何时不接指针事件、页面自己拿的键盘怎样还回去）、开不开的那道门（`web.links`）、截图与输入。应用包多出来的只有登记（清单）、从文件给
  内容、装。

为什么是同源（“实测”的“方案对比”(a)），不是每个窗口一个不透明源（(b-inline)、(b-locked)，原来推荐的）：用户定的。信任边界是盒子，frame 的源算
盒子里面，包不必比盒里的服务给的页面（`Link`，用 frame 时默认就开）关得更紧；同源下包是普通的网页，不用装时拼文档、不用经脚本要文件，写包的
（多半是 agent）不用学一套限制。代价在“安全”。

**第 1 步怎样做的**（代码：`src/display/packages.ts`，`apps.ts`、`display.ts` 里的调用处；`src/portal/` 的 `protocol.ts`、`sw.ts`、`client.ts`）：

- **SW 里“端口或包”是一种形状**：`protocol.ts` 的 `Portal`（`{ box, port }` 或 `{ box, app }`），名字是 `<盒>/<端口>` 或 `<盒>/app/<id>`
  （`portalName()`，地址里 `__portal__/` 之后的那段，`portalAt()` 反过来读）。`parse()`、记住的客户表（连同存在 Cache 里的那份）、垫片的属性
  （`data-h5box-portal="<盒>/app/<id>"`）、`installRouting(名字)`、WebSocket 垫片都用它：frame 里文档的地址去了前缀之后（`routing.ts`），包里的相对
  地址、绝对路径（`/x.js`）、CSS 里的地址按发请求的客户端回到这个包，导航按带前缀的 referrer 或文档自己补回的前缀；SW 被浏览器停过再起来也认得
  （客户表从 Cache 读回）。第 2 步的截图经同一张表找包的文档：表里的值说得出是哪个包。
- **谁读文件、走哪条消息**：SW 照旧先问“谁持有这个盒”，再在那条通道上发 `fetch`，带 `app` 而不带 `port`（`FetchOp`）。持有盒的页面（或 frame，
  `client.ts`）向显示要（`box.display` 的内部调用 `appFile`，在内核的 Worker 里，`packageFile()`）：按登记的结果找这个 id 的包（`Apps.package()`，
  与 `apps()`、`launch()` 同一份登记，页面一侧不另写目录的规则），解析路径、读文件，回 `FetchReply` 的头（状态、`Content-Type`、
  `Cache-Control: no-store`、`Content-Length`）与正文。至多 1 MiB 的文件整个带回（显示读一次，一次往返）；更大的只回它在盒里的路径，页面用内核
  的文件句柄（`open`，`read` 每次 64 KiB，`close`）把它流给 SW：读者要时才读，读完、取消、被丢弃（`FinalizationRegistry`）时关句柄。之后同端口的
  响应走 `forward()` 那条路：嵌入方的 CSP、COEP、CORP，子资源再加 `no-store`，HTML 的导航插垫片，正文经中转流。`Content-Type` 的表在
  `display.js` 里，不进 `portal.sw.js`。
- **打开**：`launch(<id>)` 与 `Link` 同一条路（`display.ts` 的 `launch()`、`askLink()`、`openWeb()` 原样）：问嵌入方（`webAsk`，没有 `port`），
  嵌入方的 `box.display` 按 `web.links` 定开不开（frame 里没给 `web.links` 就开，页面里不开，`EACCES`），回 Portal 的地址
  `<Portal 的根>/app/<id>/<entry>`；网页窗口载入它（`webwin.ts` 没改）。窗口的 `app` 是包的 `id`，标题是清单的 `name`，`url` 是入口页在盒里的
  `file:` 地址；任务栏、启动器的图标经 `icon(<id>)` 取清单的 `icon`。有包的网页窗口开着时显示一直看着登记（`watch('web')`），包的每个请求用看着的
  那份，不重读全部条目。
- **往返与体积**：开一个包的窗口与开 `Link` 的问答一样（`webAsk`、`webAnswer`，不多一次）；之后包里每个至多 1 MiB 的文件是页面与内核之间一次往返
  （`appFile`；`Link` 的每个请求是 `httpOpen`、`httpHead`、至少两次 `streamRead`），更大的多 `open`、每 64 KiB 一次 `read`、读到头的一次与 `close`
  （单元测试按调用数核对）。本机 Chromium，`launch()` 到包的入口页报告（它先载完模块、样式、图、JSON 与一个 1.5 MiB 的文件，取三个不给的地址、
  连一次 WebSocket）：三轮，页面模式 203、137、127 ms，frame 模式 87、135、132 ms（第一轮还没有那个大文件）。`node scripts/build.mjs` 之后（字节，gzip 是
  `gzip -9`；之前是 f3e94b8）：`portal.sw.js` +124 / +69、`h5box.js` +752 / +249、`frame.js` +1 043 / +467、`kernel.worker.js` +53 / +18、
  `display.js`（按需）+6 234 / +2 298、`agent.desktop.js`（按需）+84 / +33；`webwin.js`、`screen.js`、`shell.js`、`desktop.js`、`agent.js`、
  `lite.js` 逐字节相同。

## 实测

工作站上 `h5box-playwright:1.63-all` 镜像里的 Chromium 153、Firefox 155、WebKit 26.6（Linux 构建），`run.mjs --rounds 3`：每种浏览器、模式、做法
开一个新的浏览器上下文，第一轮量全部，后两轮只量时间；本机 Chromium 153（4 核）另跑三轮，结论相同。模式有三种：页面、`frame`（h5box 的
frame 策略原样）、`frame-relaxed`（它加 `'unsafe-inline'`、`frame-src blob:`、`style-src`，只为看放宽了行不行，不是推荐；只在方案对比里提）；
下面的格子写“页面 / frame”。逐项的原始结果：`prototypes/app-packages/` 的 `run.mjs` 出 JSON，`tables.mjs` 出这些表。
真鼠标、真键盘那几项 Playwright 的 Firefox 送不进跨源的 iframe：Firefox 的 frame 模式那两格是“量不到”，不是“不行”。

### 方案对比

| 做法 | 载得进来（页面 / frame，三家） | 页面的源 | 子资源 | 首屏：到标准脚本、到 load（ms，三家三轮的范围，页面 / frame） | 多出的脚本 |
| --- | --- | --- | --- | --- | --- |
| (a) SW 按文件给，同源（现在的网页窗口） | ✓ / ✓ | 屏幕的源 | 全经 SW（三家 8–9 个） | 7–28、11–32 / 8–16、10–21 | 无 |
| (b) 同 (a)，入口页带 `sandbox` | ✗ / ✗：文档是 SW 给的，但它的脚本、样式、图片都没经 SW、到了服务器（三家） | — | 不经 SW | — | 无 |
| (b0) (b) 不带 COEP、CORP | 页面：Chromium、Firefox 载不进（Firefox 报 SW 的错），WebKit 载进了；frame：同 | — | — | — | 无 |
| **(b-inline) SW 给一个拼好的整文档，带 `sandbox`** | ✓ / ✓（三家） | `null` | 拼在里面；别的经消息要（本源 `blob:` 脚本三家 ✓） | 6–34、7–37 / 7–11、8–20 | 标准脚本 |
| (b-locked) 同上，加 h5box 的策略（`connect-src 'none'` 等） | ✓ / ✓（三家） | `null` | 同上 | 5–14、7–17 / 6–12、7–14 | 标准脚本 |
| (c-inline) 宿主拼 `srcdoc`，`sandbox="allow-scripts"` | ✓ / ✗：frame 的策略不许内联脚本，`srcdoc` 继承它（三家；放宽后 ✓） | `null` | 拼在里面 | 4–11、5–15 / — | 标准脚本、宿主的拼装 |
| (c-blob) 同上，文件是宿主建的 `blob:` | ✗ / ✗：不透明源的文档用不了别的源建的 `blob:` 地址（Chromium 记 “Not allowed to load local resource”，三家都没跑） | — | — | — | — |
| (c-blobdoc-inline) 文档是宿主建的 `blob:` | ✓ / ✗：`frame-src` 不许 `blob:`（三家） | `null` | 拼在里面 | 6–10、6–13 / — | 标准脚本、宿主的拼装 |

（首屏的数是原型里内存里的几 KB 的包，不含从盒里读文件、拼文档的时间：那两段没量。）

### 1. 内容怎么给、关不关得进不透明源

- **不透明源的文档发的请求不经 SW**，三家、两种模式都是：(b) 的入口页由 SW 给了（导航仍经 SW，`resultingClientId` 有），它的 `std.js`、样式表、
  脚本、ES 模块、图片全到了服务器（服务器记下了 5 个 `/__app__/b/…`）。上一段量过的“`sandbox` 属性的 iframe 不经 SW”是导航本身就不经；这里
  导航经、子资源不经。
- **策略**：(b-inline) 的文档策略来自 SW 的响应，不继承 frame 的（frame 的策略不许内联脚本，它照样跑了内联的脚本，三家）；`srcdoc` 与 `blob:` 文档
  继承 frame 的（不放宽时内联脚本被拦，`blob:` 的 iframe 被 `frame-src` 拦，三家）。
- **COEP**：页面模式下嵌入页带 `COEP: require-corp`；SW 的响应带 COEP 与 `CORP: cross-origin`（同 Portal）就载得进来，不带时 Chromium、Firefox 载不进，
  WebKit 载进了（推断：WebKit 对子文档的 COEP 没照规范查）。`srcdoc`、`blob:` 文档继承，不用头。
- **够得着什么**（`b-inline`，三家两种模式一样）：父文档、`top`、IndexedDB、Cache、`localStorage`、cookie、`navigator.serviceWorker` 全是 `SecurityError`；
  `fetch` 嵌入页的源与 frame 的源（CORS 放行的地址）都 200；`b-locked`（加 `connect-src 'none'`）两个都被拦。同源的 (a) 什么都够得着（Chromium
  的 frame 模式有 DIP，父文档是 `SecurityError`；Firefox、WebKit 读得到）。
- **子资源**：拼进去的样式、图片（`data:`）、普通脚本、内联的 ES 模块三家都 ✓；相对地址的动态 `import()`、`fetch`、`new Worker()` 三家都失败
  （不透明源、地址落在别处）；在页面自己的源里建的 `blob:` 脚本三家都 ✓（标准脚本的 `load()` 就靠它）。

### 2. 标准脚本能做到什么

**截图**（SnapDOM 3.7.1，经 `load()` 向屏幕要，在页面里画成画布；载入脚本 ms + 画 ms，第一轮）：

| 做法 | Chromium | Firefox | WebKit |
| --- | --- | --- | --- |
| (a) 同源 | 8+41 / 9+42 | 20+36 / 20+41，**图片没画**（经 SW 的 SVG 没内联进去） | 8+281 / 9+117 |
| (b-inline) | 10+34 / 11+35 | 17+32 / 17+29 | 9+126 / 7+103 |
| (b-locked) | 10+36 / 10+37 | 17+33 / 17+29 | 9+111 / 8+104 |

不透明源里三家都画得出（400 × 309，PNG 约 11–14 KB，图片与标题都在图里）；`connect-src 'none'` 不影响（图片已是 `data:`）。字体没量（包里没有
网页字体）。SnapDOM 是 301 770 字节（gzip -9 102 886），按需向屏幕要，不随每个页面载入。

**合成输入**（`b-inline`，三家两种模式，第一轮；`isTrusted` 全是 `false`）：

| 动作 | 结果 |
| --- | --- |
| 按钮（pointerdown、mousedown、up、click） | 处理函数照跑（三家） |
| 链接（click） | 跟了（`#target`，三家）；`srcdoc` 里相对地址落在嵌入页的地址上，点了就离开包（本机 Chromium 实测离开、iframe 里载入了嵌入页） |
| 输入框：只发 keydown、keypress、keyup | 没打进字（三家） |
| 输入框：`execCommand('insertText')` | 打进字，发出的 `input` 事件 `isTrusted` 是 `true`（三家） |
| 输入框：设 `value` | 值变了，没有 `input` 事件（三家）：框架的受控输入框收不到 |
| 选择：`setSelectionRange` / 合成的 ctrl+a | 前者选了；后者什么也没做（三家）：快捷键只到页面自己的处理函数 |
| `contenteditable`：`insertText` | 打进字（三家） |
| 滚动：合成的 wheel / `scrollBy` | Chromium、Firefox 不滚、WebKit 滚了（76、75、59 像素）；`scrollBy` 三家都滚 |
| 拖动：合成的 pointer、mouse 事件 | 没有 `dragstart`（三家）：HTML 拖放合成不了 |
| 输入法：合成的 composition 事件 / `insertText('中')` | 前者没进字；后者进了（三家） |
| `<select>`：合成的 mousedown / 设 `value` 加 `change` | 前者看不出打没打开；后者值变了、`change` 一次（三家） |
| 要用户激活的：写剪贴板、全屏、`window.open` | 剪贴板 `NotAllowedError`、全屏 `TypeError`（权限策略不给）、`window.open` 回 `null`（Firefox 抛 `InvalidAccessError`），三家 |

所以标准脚本合成输入的办法：点按用合成的 pointer、mouse、click 事件；打字用 `insertText`（落在有焦点的可编辑元素上）；滚动用 `scrollBy`（滚指针下最近的
能滚的元素）；拖动只能给页面自己的 pointer 处理函数（HTML 拖放不行）；快捷键只到页面自己的 keydown；要用户激活的一律不行，照实告诉 agent。

**用户在窗口里的操作报给仲裁**：标准脚本在捕获阶段听 trusted 的 pointerdown、keydown、wheel，报给屏幕；真鼠标点进页面、打一个键，屏幕三家都收到
`pointerdown`、`keydown`（Firefox 的 frame 模式量不到）。

**标题**：页面改 `document.title`，标准脚本的 `MutationObserver` 报给屏幕，三家都收到（`Package: renamed`）。

### 3. 键盘与窗口（隔离的 iframe 下）

| 项（`b-inline`；(a) 同源的与它逐项相同） | Chromium 页面 / frame | Firefox 页面 / frame | WebKit 页面 / frame |
| --- | --- | --- | --- |
| 没画东西的盖板接住真鼠标的按下 | 1 / **0**（按下进了页面） | 1 / 量不到 | 1 / 1 |
| 画了一点的盖板（`rgba(0,0,0,0.01)`） | 1 / 1 | 1 / 量不到 | 1 / 1 |
| 盖板换成“iframe 不接指针事件”，按在窗口元素上 | 1 / 1 | 1 / 量不到 | 1 / 1 |
| 屏幕按下时的指针捕获，13 次移动（10 次在 iframe 上）收到几次 | 13 / **3** | 13 / 量不到 | 13 / 13 |
| `frame.focus()` 之后的键进页面；拿回（先让 iframe 失焦再聚焦屏幕）之后回屏幕 | ✓ ✓ / ✓ ✓ | ✓ ✓ / 量不到 | ✓ ✓ / ✓ ✓ |
| 没被点过的页面自己 `focus()`（之前的按下都在屏幕上，页面没有用户激活）之后的键 | 进了页面 / 进了页面（本机一轮） | 进了页面 / 量不到 | 进了页面 / 进了页面（工作站一轮） |
| 被点过之后页面自己 `focus()` 之后的键 | 进了页面 / 进了页面 | 进了页面 / 量不到 | 进了页面 / 进了页面 |

- **盖板**：Chromium 的 frame 模式下没画东西的盖板接不住（同源的 (a) 也一样，三轮都是）；产品里同样的盖板接得住（本机 Chromium 的 frame 模式各 5 次：
  单独的窗口画出来之后点、刚加上就点 5/5、5/5，被 foot 盖住一角时 5/5、3/5），差别没查清。画一点、或改成 iframe 不接指针事件，原型里三家都接得住；
  产品已改成后者（desktop.md“网页窗口”的“激活”，同样四种 5/5、5/5、5/5、4/5）。
- **指针捕获**：页面模式三家 13/13；Chromium 的 frame 模式只 3/13（拖过 iframe 的移动到了 iframe 里），同源的 (a) 也一样。产品里也成立（desktop.md
  “测试与数字”的“拖过 iframe”：Chromium 的 frame 模式拖网页窗口的边往里缩、拖它的标题栏，20 次移动屏幕收到 0、2 次，松开进了页面）：网页窗口的
  页面在另一个进程里，捕获留不住到它上面的移动。原型里试过“按下时让 iframe 不接指针事件”，反倒丢了捕获（本机 Chromium 页面模式 1/13）；产品里同样
  的做法（屏幕上有键按着时所有网页窗口的 iframe 不接指针事件）没丢：页面模式 20/20，frame 模式 19/20（按下后紧接着的那一次进了页面）。
- **抢键盘**：页面自己 `focus()` 抢得到键盘，不透明源也一样，页面没被点过（没有用户激活）也一样（Chromium、WebKit 两种模式，Firefox 页面模式）。
  为网页窗口做的三条（desktop.md“网页窗口”的“键盘交接”）对应用包的效果：
  - 载入时的自聚焦：“开的时候没键盘的窗口，页面载入完才显示”不靠够得着页面，照样挡得住（量过的是同源的网页窗口、Firefox 页面模式的浏览器步骤；
    不透明源推断相同，没量）。
  - 载入之后脚本再 `focus()`：Chromium、WebKit 里屏幕收到 `focusout`，拿得回（同源量过，不透明源推断相同）；Firefox 不给屏幕的文档事件，同源时听
    页面自己的窗口，不透明源的窗口够不着——标准脚本可以报，但页面能把它去掉。推断：Firefox 里不透明源的包载入之后能悄悄拿走键盘。
  - 键盘在嵌入方自己的元素上时页面拿走它（产品里量的，desktop.md“网页窗口”的“键盘交接”）：三家的页面模式、Chromium 的 frame 模式都拿得走，Firefox 的 frame 模式焦点进了 frame（键去了哪里量不到），WebKit 的 frame 模式打字时拿不走、停下时拿得走；
    现在由屏幕或嵌入方一侧的 `h5box.js` 还回去。挡法量了不管用的：iframe 设 `inert`、`allow="focus-without-user-activation 'none'"`（Chromium）。

### 4. 装与登记（验的两点）

- 盒里有 `unzip`（演示镜像：Info-ZIP 6.00）；Node 里 50 个文件的包在盒里解开 `real 0.02s`，`box.exec()` 来回 75 ms（本机一次）。
- `DecompressionStream('deflate-raw')` 三家页面里都有；约 0.86 MB 的文本（压到 2.6 KB，很好压）五次各 1.2–2.1 ms。真包的压缩比、Worker 里有没有
  都没量。

## 安全

包里的页面是盒里来的内容，权限按盒里的程序算（用户定的）：**盒里的页面至多有盒里一个程序的权限**，多出来的算洞。它与承载屏幕的文档同源，
够得着的同 `Link` 的网页窗口，也同嵌入方自己放的 Portal 预览。不用 frame 时那是嵌入页的源：盒里的页面读得到、改得了嵌入页（实测
`parent.document` 可读），所以默认不开（`web.links`）。用 frame 时是 frame 的源，下表是那里量的。

**frame 模式下盒里的页面够得着什么**（622628b 之后）。量法：同一个嵌入页里两个 frame 模式的盒共用一个 frame 源，探测页开成每个盒的网页窗口，
嵌入页另放一个 Portal 预览，探测页自己跑，结果报给顶层页面（浏览器步骤 `56-frame-reach.mjs`）。Chromium 153 本机，Firefox 155、WebKit 26.6
在工作站，各至少两轮。镜像缓存与 SW 两行是单独的一次性探测，三家各一轮。

| 项 | Chromium（frame 的文档带 DIP） | Firefox、WebKit |
| --- | --- | --- |
| 同步碰 frame 的文档（网页窗口用 `parent`，预览用 `top.frames[i]`） | `SecurityError`，两个盒的都碰不到 | 碰得到，两个盒的都碰得到 |
| 经 frame 的文档调内核（替换 frame 那一侧的 `Worker.prototype.postMessage`，再让 frame 调一次内核，就拿到它的 Worker） | 无从下手 | 只剩 frame 自己调的那些：Portal 的流（只认 frame 自己开的）、只读的 `open`/`read`/`close`、`display` 的屏幕操作与包的文件。其余都 `EACCES`：写文件、`spawn`（带不带授予都一样）、读审计、写审计 note、挂载、卸载、`startCommand`、快照、宿主命令、`fetchReply`、以写方式 `open`、`display` 的 `webAnswer`/`watch`/`input`/剪贴板。要授予的挂载没被写，嵌入方的流也没被 frame 的通道关掉 |
| 同上，修之前（0f034c2） | 同上 | 都成了：带授予的 `spawn` 写进了嵌入方源上的 OPFS 目录，审计读得到、note 写得进，快照、挂载都做成了，嵌入方的响应被关掉。步骤在 Firefox 败（门槛道）、WebKit 败（记录道） |
| frame 的控制端口（替换 `MessagePort.prototype.postMessage`，等下一个 `pong`） | 无从下手 | 拿得到，见下面“仍剩下的” |
| 这个源的存储 | Cache（`h5box-images`、`h5box-portal-clients`）读写得到；OPFS、IndexedDB 能用 | 同左（WebKit 里非持久的上下文没有 OPFS） |
| 改写镜像缓存：把镜像 A 缓存的头与索引换成镜像 B 的，留着 A 的 ETag，B 的块已在缓存里 | 当时同一个源上下一次不带摘要启动 A，读到的是 B 的文件；带 `rootfsSha256` 时丢掉那份、重读，读到 A。11-27 起头与索引不进缓存、每次向服务器要：给不给摘要都读到 A（步骤 `12-image-integrity`，Chromium 158 本机） | 当时同左；改后待工作站的步骤 `12-image-integrity` |
| Portal 的 SW | 看得见它的注册；用同一个 `portal.sw.js` 换个查询串重新注册，成了，此后 Portal 的响应不再带嵌入方的 CSP（嵌入方的 `onLog` 有没有那句被换掉的 `warn` 没量）；注销也成了，之后新开的 Portal 页拿到的是服务器的 404（`box.fetch` 不经 SW，照常）。用盒里服务给的脚本注册不成：取脚本的请求不经 SW，到了服务器（404） | 同左 |
| 冒充“持有这个盒”的页面（SW 来问时说“是我”，再答一个假的响应） | 抢到一部分：两轮里本盒的请求 4/10、1/10，另一个盒的 2/10、2/10 | 0/10（两轮，真的持有者每次都先答） |
| `FrameOptions.allow`（给了全屏、写剪贴板） | 网页窗口里两样都有（同源的子 frame 继承了 frame 的）；嵌入页自己放的预览两样都没有 | 网页窗口里有全屏；写剪贴板查不了（没有 `featurePolicy`） |

不论用不用 frame，下面几条都一样：

- **出网**：盒里的页面是普通网页，不受盒的网络规矩管，只受嵌入方给 Portal 追加的 CSP 管（[architecture.md](architecture.md) 的 Portal 一节）。
- **开不开**：页面模式默认不开（`EACCES`），嵌入方的 `web.links` 说行才开；frame 模式默认开，`web.links` 可以说不。
- **别的包、别的网页窗口**：同源，互相够得着（包与包之间不设墙，是定了的）。
- **用户的键盘**：同网页窗口（[desktop.md](desktop.md)“网页窗口”的“键盘交接”）。

**修后仍剩下的**（量到的标出浏览器，推出来的标“推断”）：

- **同一个盒里**：Firefox、WebKit 里碰得到 frame 文档的盒里页面，还能冒充 frame 一侧：
  - 冒充屏幕：给合成器送输入（算用户的，agent 让着）；拖动、关闭窗口；起登记的程序（Link 与包仍要过 `web.links`）；拖入文件（只读地挂在
    `/run/user/0/drop/<n>`，那里要授予时不收）；看屏幕上的像素与打进 frame 的键（推断）。
  - 拿到 GPU、声音的端口，冒充 GPU Worker 或听声音（推断）。
  - 经控制端口给嵌入方发假的 `failed`：盒被当成坏了关掉，是拒绝服务。发假的 `keyboard`（`taken`）：嵌入方把焦点还给自己的元素（推断）。
  - 重载 frame、卸掉屏幕：拒绝服务（推断）。
- **同一个 frame 源上的别的盒**：
  - Firefox、WebKit 里上一条对它们同样成立。
  - 三家都共用这个源的存储与 SW：镜像缓存里的块能被删掉、塞满（只是多读；版本 1、2 的镜像的块还换得掉），SW 能被注销，Portal 的 CSP 能被换掉或去掉；
    Chromium 里能冒充持有者截走别的盒的 Portal 请求，答什么都行（量到的）；请求的正文在同一条消息里，推断也看得到。

**看着像门、其实不是门的**（安全审查 F1、F2、F8，`docs/security/page-kernel-boundary-review.md`）：
- `Link` 的页面、端口预览“不给 `window.h5box`”：同源的它们能把开着的包窗口导航成自己的页，或直接调它的 `h5box.files`，
  就以页面的身份（root 的权限、审计里 pid 0、不受命令的上限）读写盒里的文件；Firefox、WebKit 里经 frame 的文档 `launch` 一个包，
  不必谁先开着。默认盒里的程序本来就是 root，多出来的是归属与上限；依赖盒里 uid 隔离的嵌入方要注意。根治是分源（往后放）。
- 包页面里子框架的 `EOPNOTSUPP`：同源的子框架能直接调 `parent.h5box.files`，垫片的拒绝只挡照着接口调的。
- `blob:` 导航：页面能把自己的 iframe 导航到造出来的 `blob:` 文档，它不经 SW、没有垫片，窗口身份不变（不多给什么）；它是否继承
  Portal 的 CSP 没在浏览器里验。Portal 的 CSP 本来也不是边界（上面“防不了”一条）。

**给嵌入方的建议**：

- **当成什么**：把盒里的页面当成盒里的程序，再加上 Firefox、WebKit 里冒充用户操作这个盒的屏幕（上一段）。嵌入方专属的调用（授予、审计、
  挂载、快照、宿主命令、网络的回答）它调不到。
- **防不了盒里内容的机制**：frame 文档的 CSP 管不到盒里的页面；嵌入方追加的 Portal CSP 也挡不住存心的页面（能重新注册 SW，见上表）。同源上的
  Cache、IndexedDB、OPFS、SW 注册，盒里的页面都写得到。DIP 只在 Chromium 里挡住 frame 的文档。
- **开关**：
  - 不同用户、不同信任域的盒用不同的 frame 源（`<id>.sandbox.example`，[architecture.md](architecture.md)“部署”）。同一个源上的盒互相够得着。
  - 给镜像的摘要（`rootfsSha256`，快照与 `mountImage` 同理）：不给时信的是服务器（同源的页面换不掉缓存里的镜像，[snapshots.md](snapshots.md)“格式与完整性”）；
    给了连服务器与 SW 的那条推断（同一节“剩下的”）也钉住。版本 1、2 的镜像重新写成版本 3。
  - `enablePortals({ csp })` 带 `worker-src 'none'`（或只放 `blob:`）：盒里的页面就注册不了 SW，换不掉 CSP；注销仍挡不住。
  - 不让盒里的页面在 frame 的源上跑：`web.links` 一律回 false，并且不放 Portal 预览。

**以后的方向**（没做；项目所有者 11-27 定往后放，部署要求太高）：把盒里的页面与控制面（frame 的文档、存储、SW）分到不同的源；让 SW 认得出谁持有一个盒，不再问所有窗口。

- **用 frame 时默认开、同源，是用户定的**（2026-11-24）：frame 的源算盒子里面，盒里的页面在那里能做的就是上面这些。
- **不用 frame 时**：页面在嵌入页的源上。盒里的程序能改写包的文件（装好之后也能），所以“嵌入方装的”不成其为一种信任：门在打开的时候
  （`web.links`，每次问），`install()` 只是拆包。这是用户定的“不用 frame 时默认只有嵌入方能装”的落法，同 `Link`。
- **路由上不另设门**（第 1 步）：包的地址（`/__portal__/<盒>/app/<id>/…`）与某个端口的地址一样，同源的页面都取得到（嵌入页、frame 的文档、
  盒里别的页面与包），不带令牌、不看是谁取；门只在 `launch()` 开窗口时（`web.links`）。这不多给什么：取得到的是登记了的包的文件，它们本来就是
  盒里的程序能读能写的；路径出不了包的目录（解码之后不许空段、`.`、`..`、NUL），包里的符号链接照盒里文件的规矩跟（指到包外的文件也给：
  包的权限本来就等于盒里的程序）。
- **存储**：这个源的 `localStorage`、IndexedDB 是共用的（所有的包、盒里服务的页面，用 frame 时还有 h5box 自己的），不在盒的卷、快照、上限里。
  包要留的东西经 `files` 存进盒里。
- **垫片与页面在同一个文档里**：页面能改它、冒充它说的话（标题、截图、用户的输入）。屏幕把这些都当页面说的：截图当不可信的图（同
  `capturePortal()`）、“用户在操作”只延长 agent 的等待（一直冒充就让 agent 一直等：拒绝服务，盒里的程序本来就能让桌面没法用）、标题只当文本放。

## 接口（只定形状）

**页面一侧**：`window.h5box`，在按需载入的那份脚本里（页面第一次用到，或屏幕要截图、合成输入时载入），只经 `postMessage` 与屏幕说话；屏幕认
消息只认那个 iframe 的 `contentWindow`。`files` 是第 5 步做了的（2026-11-27，“第 5 步怎样做的”），`run` 与 `app.name` 还没做：

```ts
interface H5BoxPage {                          // 冻结的；只在包的页面里有
  readonly app: { id: string };                // 清单的 id
  // 盒：每个包都有，权限同盒的 root（整个盒的文件；要授予的挂载只读，照常记审计、算上限）。路径都是绝对的
  files: {
    read(path: string, o?: { offset?: number; length?: number }): Promise<Uint8Array>;
    blob(path: string, o?: { type?: string }): Promise<Blob>;           // 整个文件，分块读，块放在 Blob 里
    write(path: string, data: string | Uint8Array | ArrayBuffer | Blob, o?: { append?: boolean; exclusive?: boolean }): Promise<void>;  // 建或截断；分块写
    //   exclusive：只新建（O_EXCL，首块），那里已有任何东西（含悬空链接）EEXIST；与 append 同给 EINVAL
    list(dir: string): Promise<FileEntry[]>;   // 不跟符号链接，不含 . 与 ..，至多 10 000 项
    stat(path: string): Promise<FileEntry>;    // 跟符号链接
    mkdir(path: string, o?: { recursive?: boolean }): Promise<void>;
    rename(from: string, to: string): Promise<void>;                     // 也跨目录；跨文件系统 EXDEV
    remove(path: string, o?: { recursive?: boolean }): Promise<void>;    // 目录要 recursive（否则 EISDIR）
    copy(from: string, to: string, o?: { recursive?: boolean }): Promise<void>;  // 在盒里复制；to 已有 EEXIST，目录要 recursive，进自己 EINVAL
  };
  // run(command: string, options?: { cwd?: string }): Promise<{ code: number; stdout: string; stderr: string }>;   以后
}
interface FileEntry {
  name: string; type: 'file' | 'directory' | 'symlink' | 'other'; size: number; mode: number; mtimeMs: number;
  target?: string; targetType?: 'file' | 'directory' | 'other' | 'missing';   // 符号链接的
}
// 失败是 H5BoxError（name 'H5BoxError'、code 'ENOENT' 之类、errno 数字），同嵌入方的 H5BoxError
// 屏幕一侧（h5box 内部，不公开）：页面说的标题、用户的输入（trusted 的按下、键、滚轮）、截图的结果；屏幕说的合成输入、截图请求
```

`Link` 的页面不给 `window.h5box`（第 5 步定的，理由见“第 5 步怎样做的”）。

**嵌入方**：`box.display.install(blob | Uint8Array, { replace? }): Promise<AppInfo>`（拆包、校验、放进 `~/.local/share/h5box/apps/<id>/`，回登记出的程序；
不是信任的凭据；第 4 步）。开不开仍是 `attach(el, { web: { links } })` 那一个函数：包来问时带条目与地址，没有端口。第 1 步做了的：

```ts
interface AppInfo {
  type: 'Application' | 'Link' | 'Package';   // 第三个值：按 type 分开的代码要认它
  id: string;                                  // 包：清单的 id（'org.example.notes'）
  name: string; comment?: string;              // 包：name（按 lang 取 name@<lang>）、comment
  icon?: string;                               // 包：图标在盒里的绝对路径（icon() 认它，icon(<id>) 也给它）
  entry?: string;                              // 包：入口页，包里的路径
  file: string;                                // 包：清单在盒里的路径
  categories: string[]; mimeTypes: string[];   // 包：空的
  // …其余同 desktop.md
}
type WebLink =                                 // web.links 被问的：分得清链接与包
  | { type: 'Link'; app: string; url: string; port: number }
  | { type: 'Package'; app: string; url: string; port?: undefined };   // url：入口页的 file: 地址
// WindowInfo：包的网页窗口 kind 'web'、app 是包的 id、url 是入口页的 file: 地址、title 是清单的 name
```

**agent**：桌面工具不变：`launch` 起它（`desktop_look` 的 `apps` 列 `Package`，那一行说它是网页、开在网页窗口里：第 1 步做了），截图里有它的内容，`desktop_input` 的点击落在它的窗口上时由屏幕转给
页面里的脚本合成（坐标换成页面的 CSS 像素）。合成不了的（见“实测”的合成输入一表）照实回答模型。

## 装与登记

放在哪、清单、怎样变成 `AppInfo`、看变化是第 1 步做了的（`packages.ts` 的 `parseManifest()`、`scanPackages()`，单元 `tests/unit/packages.test.ts`、
集成 `tests/integration/desktop.test.ts` 的“application packages”一组）；解包与上限是第 4 步的方案，原型只验了解包的两种办法。

- **放在哪**：系统的 `/usr/share/h5box/apps/<id>/`（打进镜像，`mkrootfs` 的 `--extra`），用户的 `~/.local/share/h5box/apps/<id>/`（家目录挂卷时
  随卷走，同 `~/.local/share/applications`）。一个包一个目录（解开的），目录名是清单的 `id`，不等的不登记。`.h5app` 文件放进
  `~/.local/share/h5box/apps/` 时由 h5box 解开成目录（解开之后删掉 zip；第 4 步）。
- **清单**：UTF-8 的 JSON 对象，至多 16 KiB；必填 `id`（`[a-z0-9.-]`，1 到 128 个字符）、`name`、`entry`；可选 `name@<lang>`（BCP 47 或 POSIX 的
  语言，按 `.desktop` 的次序找：`zh-CN` 先 `zh_CN` 再 `zh`）、`icon`（包里的 PNG 或 SVG）、`version`、`comment`。都是至少一个字符的字符串；`entry`、
  `icon` 是包里的相对路径（不以 `/` 起头，没有空段、`.`、`..`、NUL，至多 1024 个字符）；名字与说明报出时截到 256 个字符。认得的键值不对、语言认不出
  的 `name@…`，整份清单不登记，内核日志说一次为什么（`display: <包的目录> is left out: …`，同 `.desktop`）；不认的键忽略，日志说一次
  （`display: <清单>: <键> is no key of a manifest's: it is ignored`）。没有 `manifest.json`、它是目录、空的（大小 0：设备、管道也是，不读）、过 16 KiB
  的，同样不登记、日志说。这些都不从 `apps()` 抛出去，也不挡别的条目。
- **怎样变成 `AppInfo`**：登记在读 `applications` 目录与 `~/Desktop` 之后再读这两个目录（每个子目录一个 `manifest.json`，按名字的次序，两个目录合计
  至多 256 个子目录），`type: 'Package'`、`id` 是清单的 `id`、`file` 是清单的路径、`entry` 原样、`icon` 是图标在盒里的绝对路径、`categories`、
  `mimeTypes` 是空的；排在条目与启动器之后。同 ID 照 XDG 的次序（用户的盖住系统的；用户那份清单不对时不盖，系统的照样登记，同 `.desktop` 读不成的
  条目）。图标走已有的 `icon()`（绝对路径那一支）；`icon(<包的 id>)` 也给它（桌面的任务栏、启动器按 id 取）。
- **看变化**：`BoxFiles.watch(dirs)` 现有的“条目变了”的路：看的目录多了两个 apps 目录与每个包目录（inotify 看目录里名字的来去与写，不在的看最近的
  上级），所以包目录的来去、包目录那一层的写（`manifest.json`）重读一遍登记，内容真变了才说；包里别的文件改了也会重读，但登记不变、不说（子目录里的
  改动根本不看）。删掉目录即注销。“先建目录、后写清单”：重读之后看的目录多了的，再读一次（多出来的目录在读到它与开始看它之间写的，否则没人看见；
  对 `applications` 的子目录也一样）。
- **解包谁来做**（原型验了这两种）：
  - 盒里的 `unzip`：演示镜像里有 Info-ZIP 的 `unzip` 6.00（`/usr/bin/unzip`）；Node 里起盒、50 个文件的包，`unzip -o -q` 在盒里报 `real 0.02s`，
    `box.exec()` 从调用到回来 75 ms（本机一次）。但不是每个镜像都有它（BusyBox 的 `unzip` applet 没核对开没开）。
  - 宿主（显示一侧、内核的 Worker 里）：读 zip 的中央目录，`DecompressionStream('deflate-raw')` 解每一项。原型在页面里量：三种浏览器都有它
    （数见“实测”），不用带库。Worker 里有没有它没量（推断：三家的 Worker 都有 Compression Streams）。
  - 推荐宿主一侧：不依赖镜像里有什么，上限与校验（路径不出包、不跟符号链接、大小）在 h5box 自己的代码里一处做。
  - 不解压直接读 zip 不推荐：每次开窗口都要读整个中央目录，换来的只是少占一份盘。
- **上限**（推荐值，没有量过“够不够”）：包 32 MiB、文件 2 048 个、清单 16 KiB、单个文件 16 MiB；超了不装，回 `EFBIG`/`EINVAL` 并说哪一条。

## 分步

每一步能单独合入：

1. **登记与打开**（已做，2026-11-24）：`Package` 类型（读两个 apps 目录的清单、看变化、图标）；Portal 的 SW 多一条路由，从盒里的文件给包的文件
   （带垫片与 Portal 的头）；`launch()` 在网页窗口里开，过 `Link` 的那道门（用 frame 时默认开，不用时嵌入方说了才开）。
2. **agent 看得见**：网页窗口（`Link` 与 `Package`）的内容画进 `screenshot()`/`capture()`（复用 `capturePortal()` 的重画）；标题随页面。
3. **agent 操作得了、用户的输入算数**：注入的输入落在网页窗口上时转给页面里按需载入的脚本合成；页面里 trusted 的输入报给仲裁。
4. **装**：`.h5app` 的拆包与校验、`box.display.install()`、拖入、agent 放进目录。
5. **盒的接口**：`window.h5box` 的 `files`、`run`（每个包都有，同盒里的程序；没有清单的核对，也没有装时的同意）。`files` 已做（2026-11-27，
   “第 5 步怎样做的”），`run` 没做。
6. **内置程序**（文件管理、文本编辑、看图）做成应用包（desktop.md 的第 3 步）。
   文件管理已做（2026-11-27，“第 6 步：文件管理器”）：界面用 react-file-manager（11-27 调研，备选 SVAR File Manager），文件操作经
   `window.h5box.files`，不进 Wasm、不碰 fork 与 Asyncify。文本编辑、看图没做。
   终端里的文件管理器（调研的备选是 nnn）项目所有者 11-27 定不做。
   排除的：GTK、Qt 的（PCManFM、Thunar），mc（要 glib），lf（Go）。许可在采用前逐个对原文核对。

## 第 5 步怎样做的：`window.h5box.files`

- **哪里有**：垫片（`portal.sw.js`）在包的门户的每个文档里定义 `window.h5box`（`src/portal/app-stub.ts`，冻结、不可改写、不可枚举）；第一次调用时
  载入 `portal.app.js`（`src/portal/app.ts`，与垫片同一个 nonce，同 `portal.capture.js` 的载入）。`Link` 的页面没有：垫片不定义它，屏幕也不答。
- **一次调用的路**：页面 → `postMessage` 给父窗口（屏幕），消息带自己的 `MessagePort` → 屏幕（`webwin.ts` 的 `takeAppCall()`）只认某个网页窗口
  的 iframe 的 `contentWindow` 发来的、源对得上的，再问显示这个窗口是不是包的（`Display.packageOf()`：窗口开的是 `/usr/share/h5box/apps` 或
  `~/.local/share/h5box/apps` 里的入口页），不是的回 `EPERM` → 显示调用 `packageFiles`（带窗口号；不带窗口号的 `files` 是外壳自己的文件视图用的，[desktop.md](desktop.md)“文件窗口”）→ 内核 `PageFiles`（`src/kernel/page-files.ts`）→ 回答经那个端口回来
  （整个 `Uint8Array` 转移，不复制）。不经 iframe 的消息（屏幕自己的文档、别的窗口）不答。
- **权限**：同盒的 root：整个盒的文件。改动是内核自己的（审计里 pid 0，见 audit.md），算进盒的上限；要授予的挂载（local-dir.md）读得到、改不了
  （`EROFS`）：页面的改动带的是不持有任何授予的身份（`task.ts` 的 `pageCred()`），由 VFS 在它查没有授予的进程的同一处拒绝，所以经符号链接
  （包括指向挂载里还不存在的名字的）、或者中途被换成链接的目录，也进不去；指向挂载的链接本身在挂载外，改名、删除照常。跨挂载的 `rename` 是
  `EXDEV`（同 Linux，先于 `EROFS`）。递归删除先走一遍整棵树，下面有改不了的挂载就一个都不删。
- **大文件分块**：每块至多 1 MiB（`FILE_CHUNK`）。`read`、`blob` 一块一块要，`write` 一块一块送（第一块建或截断，其余追加），两边都不握着整个
  文件；`blob()` 把块放进 Blob（浏览器存，不占页面的内存）。内核每次调用重新打开文件，页面走了不留打开的东西。
- **错误**：`H5BoxError`，`code` 是 errno 的名字（`ENOENT`、`EEXIST`、`ENOTEMPTY`、`EISDIR`、`ENOTDIR`、`EXDEV`、`EROFS`、`EINVAL`、`ENAMETOOLONG`…），
  `errno` 是数，`message` 同内核的（`ENOENT: …`）。参数不对 `EINVAL`；`read`、`write` 只对普通文件（跟随符号链接之后；`write` 也可以是还没有的），目录 `EISDIR`，FIFO、设备等别的 `EINVAL`（否则调用会一直等着）；`write` 带 `exclusive` 而那里已有东西 `EEXIST`，`exclusive` 与 `append` 同给 `EINVAL`；路径要绝对、没有 NUL、至多 4096 个字符；不在屏幕里（页面直接打开）`EOPNOTSUPP`；包页面里的子框架也有 `window.h5box`，它调的是包的页面，由垫片答 `EOPNOTSUPP`（`refuseFrameCall()`）。
- **`Link` 的页面不给**：`Link` 的页面是盒里的服务给的，服务本来就在盒里、要文件自己读；给了它 `window.h5box`，盒里任何一个能起 HTTP 服务、
  被登记成 `Link` 的东西就多了一条经屏幕改整个盒的路，而且是以内核（pid 0、不受授予约束以外的限制）的身份。包是装进那两个目录的（装的人已经能
  写盒），所以给包不多出权限。两层都拦：垫片不定义，屏幕与显示都回 `EPERM`。
- **测试**：单元 `tests/unit/app-api.test.ts`（消息的形状与校验、页面一侧分块、屏幕的检查：别的源、`Link`、不是 iframe 的消息）、
  `tests/unit/display.test.ts` 的 `packageOf()`；集成 `tests/integration/page-files.test.ts`（八个操作、分块上限、错误码一张表、`EROFS` 与经符号链接的各条路、审计 pid 0）；
  浏览器 `tests/e2e/steps/99-display-files.mjs`（页面与 frame 两种模式，2.5 MiB 的读写）。

## 第 6 步：文件管理器

- **是什么**：`apps/files/`（源码），id `org.h5box.files`，名字“文件管理器”/“Files”，图标 `icon.svg`（本项目画的）。`npm run build` 出
  `dist/apps/org.h5box.files/`（`index.html`、`files.js`、`files.css`、`manifest.json`、`icon.svg`、`LICENSES.txt`；不提交），`mkrootfs --package <目录>` 把它放进
  `/usr/share/h5box/apps/<id>/`（不带 `.map`），演示镜像带它；`pack-dist` 的包里也有它。`LICENSES.txt` 由构建按 metafile 写（`scripts/licenses.mjs`）：
  h5box 的 Apache-2.0、打进去的每个 npm 包的许可原文、图标集的署名与“已修改”的说明、CC BY 4.0 全文，随包进镜像；漏记一个包，
  单元测试 `tests/unit/app-licenses.test.ts` 失败（`NOTICE` 没提到它则构建失败）。
- **界面**：react-file-manager 1.37.0（MIT）。它的上传本来是 XHR 发给一个地址，构建时换成写进盒（esbuild 的 `inject`，`apps/files/src/upload.ts`）；
  它的样式里的 Nunito Sans 字体去掉，用系统字体。
- **能做的**：从家目录开始，路径栏与上一级、侧栏的目录树；新建文件夹、改名、删除（先确认）、复制、剪切与粘贴（跨目录；同一目录里复制得
  “a (2).txt”；跨文件系统的移动复制再删）；上传（对话框选文件、拖文件到窗口上，大文件分块，进度、取消；首块以 `exclusive` 新建，撞名时换空闲的名字重试，从不覆盖已有文件，取消只删自己建的）；下载（分块读成 Blob；页面与 frame 两种模式都能下载：frame 的 sandbox 带 `allow-downloads`）；
  双击：图片、文本预览，别的下载；多选、排序、列表与网格；界面的语言随浏览器（中文、英文）；键盘：新建 Alt+Shift+N、改名 F2、复制 Ctrl+C、剪切 Ctrl+X、
  粘贴 Ctrl+V、删除 Delete、下载 Ctrl+D、上传 Ctrl+U、全选 Ctrl+A、刷新 F5。
- **没做的**：文件夹的下载（要打包）、“用什么程序打开”（等 desktop.md 第 3 步的 `MimeType`）、在盒里跑命令（`run`）、文件变了自己刷新（看的是
  上一次读的，F5 或操作之后重读）、权限与属主的显示与修改、符号链接只显示（双击指向目录的照目录进）。
- **数字**（`npm run build`，本机）：`files.js` 403 KB（gzip 123 KB），`files.css` 26 KB（gzip 5.1 KB），`LICENSES.txt` 47 KB，`portal.app.js` 3.2 KB（gzip 1.8 KB，只在
  包的页面第一次调用时载入）；演示镜像（`demo/rootfs.h5img`）从 248 KB 到 378 KB（解开多 419 KB）。打开到第一次画出：浏览器步骤量（`first-contentful-paint` 与列表出来，相对 `launch()`），
  工作站 11-27（门槛 adfa2a9）：Chromium 页面模式 139 / 198 ms、frame 模式 156 / 177 ms，Firefox 页面模式 358 / 412 ms。

## 实现时定的（可以反悔）

- 开不开的那道门包与 `Link` 共用 `web.links`（同一种风险：盒里的页面开成窗口）。名字对包不贴切，发版前可以改。
- **`web.links` 被问的**（第 1 步，公开类型的变化）：`WebLink` 是 `{ type: 'Link', app, url, port }` 或 `{ type: 'Package', app, url }`（`type` 同
  `AppInfo.type`，包的 `url` 是入口页的 `file:` 地址，没有 `port`）。原来只看 `port` 的回调对包拿到 `undefined`：按数比较的不放行（不开、`EACCES`），
  要开包得看 `type`。`WindowInfo.url` 对包也是那个 `file:` 地址。
- **与 `.desktop` 条目同 ID**：`.desktop` 的赢，包不登记，日志说一次。只有以 `.desktop` 结尾的包 id 撞得上（启动器的 id 是路径，包的 id 没有 `/`）。
- **地址与消息**：`/__portal__/<盒>/app/<id>/<路径>`；SW 发给持有盒的页面的 `fetch` 带 `app`（不带 `port`），页面向显示要（`appFile`），回 `FetchReply`
  的形状；内核里只多了 `displayCall` 转这一个调用的一支。垫片（`portal.sw.js`）只多认得 `app/<id>` 的那点（`portalAt()`、`portalName()`）与下一条。
- **WebSocket**：包没有端口。包的页面里，指向页面自己的源、不带端口前缀的地址（`new WebSocket('/ws')`，相对地址也是）与包的地址当即失败（`error`、
  `close` 1006：按代码，浏览器步骤只核对了 `error`），写明包没有服务器；写全某个端口的 Portal 地址（`/__portal__/<盒>/<端口>/…`）的照常连到那个端口，别的源交给浏览器的 WebSocket。
  “包连盒里的服务”不在第 1 步。
- **各回什么**：只认 `GET`、`HEAD`，别的 405（`Allow: GET, HEAD`）；没登记的 id、没有的文件、目录（包括包的根，没有索引页）、以 `/` 结尾却是文件的
  地址 404；解码之后有空段、`.`、`..`、NUL 或解不了码的 400；文件 200，`HEAD` 只有头（`Content-Length` 是文件的大小）。错误的正文是一行纯文本，
  说的是哪个包、哪个路径。查询串不看（`?v=2` 照样给那个文件）。不做 `Range`（整个文件，200）。
- **头**：`Content-Type` 按扩展名一张表（网页、脚本、样式、JSON、source map、wasm、SVG 与常见图片、字体、音视频、文本、PDF；文本类带
  `charset=utf-8`），不认的 `application/octet-stream`；`Cache-Control: no-store`（导航也带：文件随时会被改写，WebKit 的内存缓存不能给旧的）；
  `Content-Length` 在整个带回时。其余是 Portal 加的（嵌入方的 CSP、COEP、CORP）。
- **大文件**：至多 1 MiB 的整个带回（显示读一次），更大的经内核的文件句柄按 64 KiB 流（读者要时才读）。大小为 0 的（空文件，也是设备、管道）给空的
  正文，不读；登记读清单、`.desktop` 条目、图标时也一样（指向 `/dev/zero` 的图标原来会让内核一直读下去，单元测试核对不读）。不能转移流的浏览器（推断 WebKit 是这样，没有核对它走的是哪条路）照 Portal 原有的退路：页面先读完整个再交给 SW（同 `Link` 的响应，那里没有上限）。
- **登记读几遍**：有包的网页窗口开着时显示一直看着登记（`watch('web')`；`Link` 的窗口不算，它的行为不变），包的请求用看着的那份；没人看时每个请求重读一遍全部条目（只有不经窗口直接取包的
  地址时）。看着的那份在一阵变化之后 100 ms 才更新：刚放进去的包在这之前取不到、`launch()` 也找不到（同 `.desktop`）。
- 截图里的图片：原型的同源做法在 Firefox 里经 SW 的 SVG 图片没画进去（“实测”2）；产品的 `capturePortal()` 有没有同样的问题，第 2 步先量。
- 盖板与拖过 iframe：网页窗口已改成“没键盘的、或屏幕上有键按着时 iframe 不接指针事件，按在窗口元素上”（b168064，desktop.md“网页窗口”），包共用。
