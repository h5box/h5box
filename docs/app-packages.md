# 应用包：设计

> 状态：设计与原型（2026-11-24），**没有实现**。做法用户已定（下一段）：应用包与网页窗口一样同源，经 Portal 从盒里的文件给。原型在
> [prototypes/app-packages/](../prototypes/app-packages/README.md)（不起盒，量的是选型时比的几种做法）；“实测”一节是那时量的原样，里面不透明源的
> 各行是没选的做法的记录。网页窗口这一层（已做）见 [desktop.md](desktop.md)“网页窗口”。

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
- **与 `Link` 的网页窗口共用**：窗口、盖板与键盘的交接、开不开的那道门（`web.links`）、截图与输入。应用包多出来的只有登记（清单）、从文件给
  内容、装。

为什么是同源（“实测”的“方案对比”(a)），不是每个窗口一个不透明源（(b-inline)、(b-locked)，原来推荐的）：用户定的。信任边界是盒子，frame 的源算
盒子里面，包不必比盒里的服务给的页面（`Link`，用 frame 时默认就开）关得更紧；同源下包是普通的网页，不用装时拼文档、不用经脚本要文件，写包的
（多半是 agent）不用学一套限制。代价在“安全”。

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

- **盖板**：Chromium 的 frame 模式下没画东西的盖板接不住（同源的 (a) 也一样，三轮都是）；产品的浏览器步骤里网页窗口同样的盖板在 Chromium 的
  frame 模式接得住，差别没查清。画一点、或改成 iframe 不接指针事件，原型里三家都接得住。
- **指针捕获**：页面模式三家 13/13；Chromium 的 frame 模式只 3/13（拖过 iframe 的移动到了 iframe 里），同源的 (a) 也一样：现在的网页窗口在 Chromium
  的 frame 模式下拖窗口拖过它会断（产品的浏览器步骤只拖了一下，没露出来）。原型里试过“按下时让 iframe 不接指针事件”，反倒丢了捕获（本机 Chromium 页面模式 1/13），
  没找到办法，留给第 1 步。
- **抢键盘**：页面自己 `focus()` 抢得到键盘，不透明源也一样，页面没被点过（没有用户激活）也一样（Chromium、WebKit 两种模式，Firefox 页面模式）。
  为网页窗口做的三条（desktop.md“网页窗口”的“键盘交接”）对应用包的效果：
  - 载入时的自聚焦：“开的时候没键盘的窗口，页面载入完才显示”不靠够得着页面，照样挡得住（量过的是同源的网页窗口、Firefox 页面模式的浏览器步骤；
    不透明源推断相同，没量）。
  - 载入之后脚本再 `focus()`：Chromium、WebKit 里屏幕收到 `focusout`，拿得回（同源量过，不透明源推断相同）；Firefox 不给屏幕的文档事件，同源时听
    页面自己的窗口，不透明源的窗口够不着——标准脚本可以报，但页面能把它去掉。推断：Firefox 里不透明源的包载入之后能悄悄拿走键盘；“没键盘的
    窗口的 iframe 设 `inert`”一类的挡法没量。

### 4. 装与登记（验的两点）

- 盒里有 `unzip`（演示镜像：Info-ZIP 6.00）；Node 里 50 个文件的包在盒里解开 `real 0.02s`，`box.exec()` 来回 75 ms（本机一次）。
- `DecompressionStream('deflate-raw')` 三家页面里都有；约 0.86 MB 的文本（压到 2.6 KB，很好压）五次各 1.2–2.1 ms。真包的压缩比、Worker 里有没有
  都没量。

## 安全

包里的页面是盒里来的内容，权限按盒里的程序算（用户定的）。它与承载屏幕的文档同源，够得着的同 `Link` 的网页窗口；下表的“实测”都是
[desktop.md](desktop.md)“网页窗口”的“安全”里量的。

| | 页面模式（屏幕在嵌入页） | frame 模式（屏幕在盒的 frame） |
| --- | --- | --- |
| 承载屏幕的文档 | 嵌入页：读得到、改得了（实测 `parent.document` 可读） | Chromium 碰不到（frame 的文档带 Document-Isolation-Policy，实测 `SecurityError`）；Firefox、WebKit 碰得到（实测可读：内核的连接、屏幕、给嵌入方的控制端口都在那里） |
| 这个源的存储、Service Worker | 嵌入页的源的，读写得到 | frame 的源的：IndexedDB、Cache（镜像缓存、卷的存放处若在那里）读写得到，能注销 Portal 的 SW；共用这个源的别的 box 也够得着 |
| 出网 | 普通网页：不受盒的网络规矩管，只受嵌入方给 Portal 追加的 CSP 管（[architecture.md](architecture.md) 的 Portal 一节） | 同左 |
| 盒（文件、命令） | 经屏幕调盒，同盒里的程序（内核照常管；经它起的命令不带嵌入方的授予） | 同左；Firefox、WebKit 里还拿得到嵌入方用这个盒的那一层（见下） |
| 开不开 | 默认不开（`EACCES`），嵌入方的 `web.links` 说可以才开 | 默认开，嵌入方的 `web.links` 可以说不 |
| 别的包、别的网页窗口 | 同源，互相够得着（包之间不设墙是定了的） | 同左 |
| 用户的键盘 | 窗口有键盘时才有；页面自己抢键盘由屏幕拿回（同网页窗口） | 同左 |

- **用 frame 时默认开、同源，是用户定的**（2026-11-24）：frame 的源算盒子里面。后果要让嵌入方知道：嵌入方交给 frame 的东西，盒里的页面在
  Firefox、WebKit 里都可能拿到——碰得到 frame 的文档就拿得到内核的连接与给嵌入方的控制端口，那是嵌入方用这个盒的一层（例如给命令授予写权限、
  不经上限与审计；这半句按接口推的，没逐项验：发版前验一遍，写进给嵌入方的说明）。要对盒里的内容设防的，在嵌入方自己一侧把关，或用
  `web.links` 说不。
- **不用 frame 时**：页面在嵌入页的源上。盒里的程序能改写包的文件（装好之后也能），所以“嵌入方装的”不成其为一种信任：门在打开的时候
  （`web.links`，每次问），`install()` 只是拆包。这是用户定的“不用 frame 时默认只有嵌入方能装”的落法，同 `Link`。
- **存储**：这个源的 `localStorage`、IndexedDB 是共用的（所有的包、盒里服务的页面，用 frame 时还有 h5box 自己的），不在盒的卷、快照、上限里。
  包要留的东西经 `files` 存进盒里。
- **垫片与页面在同一个文档里**：页面能改它、冒充它说的话（标题、截图、用户的输入）。屏幕把这些都当页面说的：截图当不可信的图（同
  `capturePortal()`）、“用户在操作”只延长 agent 的等待（一直冒充就让 agent 一直等：拒绝服务，盒里的程序本来就能让桌面没法用）、标题只当文本放。

## 接口（只定形状）

**页面一侧**：`window.h5box`，在按需载入的那份脚本里（页面第一次用到，或屏幕要截图、合成输入时载入），只经 `postMessage` 与屏幕说话；屏幕认
消息只认那个 iframe 的 `contentWindow`。

```ts
interface H5BoxPage {
  readonly app: { id: string; name: string };
  // 盒：每个包都有，权限同盒里的程序（整个盒的文件；命令不带嵌入方的授予，照常记审计、算上限）
  files: { read(path: string): Promise<Uint8Array>; write(path: string, data: Uint8Array | string): Promise<void>; list(dir: string): Promise<string[]> };
  run(command: string, options?: { cwd?: string }): Promise<{ code: number; stdout: string; stderr: string }>;
}
// 屏幕一侧（h5box 内部，不公开）：页面说的标题、用户的输入（trusted 的按下、键、滚轮）、截图的结果；屏幕说的合成输入、截图请求
```

`Link` 的页面给不给 `window.h5box`：第 5 步定（同源、同一个垫片，给了也不多出权限）。

**嵌入方**：`box.display.install(blob | Uint8Array, { replace? }): Promise<AppInfo>`（拆包、校验、放进 `~/.local/share/h5box/apps/<id>/`，回登记出的程序；
不是信任的凭据）。开不开仍是 `attach(el, { web: { links } })` 那一个函数：包来问时带条目与地址，没有端口。`AppInfo.type` 多一种 `'Package'`，带
`entry: string`。

**agent**：桌面工具不变：`launch` 起它（`desktop_look` 的 `apps` 列 `Package`），截图里有它的内容，`desktop_input` 的点击落在它的窗口上时由屏幕转给
页面里的脚本合成（坐标换成页面的 CSS 像素）。合成不了的（见“实测”的合成输入一表）照实回答模型。

## 装与登记

这一节主要是读代码后给的方案，原型只验了两点（解包的两种办法）。

- **放在哪**：系统的 `/usr/share/h5box/apps/<id>/`（打进镜像，`mkrootfs` 的 `--extra`），用户的 `~/.local/share/h5box/apps/<id>/`（家目录挂卷时
  随卷走，同 `~/.local/share/applications`）。一个包一个目录（解开的），目录名是清单的 `id`。`.h5app` 文件放进 `~/.local/share/h5box/apps/` 时由
  h5box 解开成目录（解开之后删掉 zip）。
- **清单**：JSON，必填 `id`（反向域名，`[a-z0-9.-]`，至多 128 字符）、`name`、`entry`；可选 `name@<lang>`、`icon`（包里的 PNG 或 SVG）、
  `version`、`comment`。不认的键忽略并记日志（同 `.desktop` 的“不认的键”）。至多 16 KiB。
- **怎样变成 `AppInfo`**：`apps.ts` 的登记在读 `applications` 目录之外再读这两个目录（每个子目录一个 `manifest.json`），`type: 'Package'`、`id` 是清单的
  `id`、`file` 是清单的路径；同 ID 先后照 XDG 的次序（用户的盖住系统的）。图标走已有的 `icon()`（绝对路径那一支）。
- **看变化**：`BoxFiles.watch(dirs)` 现有的“条目变了”的路能复用：把两个 apps 目录加进看的目录（inotify 看目录里名字的来去与写，已经按“不在的看最近
  的上级”处理）；包目录里的文件改了不重新登记（只看 `manifest.json` 所在的那层，推断够用：装与卸都是目录的来去）。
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

1. **登记与打开**：`Package` 类型（读两个 apps 目录的清单、看变化、图标）；Portal 的 SW 多一条路由，从盒里的文件给包的文件（带垫片与 Portal 的
   头）；`launch()` 在网页窗口里开，过 `Link` 的那道门（用 frame 时默认开，不用时嵌入方说了才开）。
2. **agent 看得见**：网页窗口（`Link` 与 `Package`）的内容画进 `screenshot()`/`capture()`（复用 `capturePortal()` 的重画）；标题随页面。
3. **agent 操作得了、用户的输入算数**：注入的输入落在网页窗口上时转给页面里按需载入的脚本合成；页面里 trusted 的输入报给仲裁。
4. **装**：`.h5app` 的拆包与校验、`box.display.install()`、拖入、agent 放进目录。
5. **盒的接口**：`window.h5box` 的 `files`、`run`（每个包都有，同盒里的程序；没有清单的核对，也没有装时的同意）。
6. **内置程序**（文件管理、文本编辑、看图）做成应用包（desktop.md 的第 3 步）。

## 实现时定的（可以反悔）

- 开不开的那道门包与 `Link` 共用 `web.links`（同一种风险：盒里的页面开成窗口）。名字对包不贴切，发版前可以改。
- 包的地址的形状、SW 向盒要文件走哪条消息、`Content-Type` 的表、垫片里加多少。
- 截图里的图片：原型的同源做法在 Firefox 里经 SW 的 SVG 图片没画进去（“实测”2）；产品的 `capturePortal()` 有没有同样的问题，第 2 步先量。
- 盖板：第 1 步改成“没键盘的网页窗口的 iframe 不接指针事件、按在窗口元素上”（原型三种结构里都接得住；没画东西的盖板在原型的 Chromium frame 模式
  接不住、在产品的浏览器步骤里接得住，差别没查清）。
- Chromium 的 frame 模式下拖窗口跨过 iframe 会断：原型里量到的（指针捕获 3/13），产品里还没复现过；先在产品的浏览器步骤里复现，再修（原型里试的
  一种办法不成）。
