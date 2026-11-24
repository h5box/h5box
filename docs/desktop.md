# 桌面：程序登记、启动与外壳的桌面模式

> 状态：桌面第 1 步（2026-11-24）。盒里的程序按 freedesktop 的规范登记（`.desktop` 与图标），`box.display` 的四个公开方法列出、取图标、启动、
> 听变化；默认外壳多一个桌面模式：桌面上的启动器、任务栏（启动器、窗口按钮带图标、时钟）。只做电脑浏览器；网页做的窗口、文件管理在后面的
> 步骤（见“分步与以后”）；给 agent 的见“agent 怎样用桌面”。显示本身见 [display.md](display.md)。

## 这是什么，谁怎么用

- **用户**看到一台普通电脑的样子：桌面上的图标（双击或 Enter 打开），底部任务栏左边的启动器（全部程序）、中间每个窗口一个按钮、右边时钟。
  桌面上放什么由盒里的 `~/Desktop` 决定（往里放 `.desktop` 就多一个图标，删掉就少一个），同普通的 Linux 桌面。
- **嵌入方**：`attach(el, { desktop: true })` 打开桌面模式（默认关）；挑启动器里的程序与次序、换文字、换肤、给启动的程序加环境变量，都是
  选项（见“选项与样式”）。不用页面也能用：`box.display.apps()`、`icon()`、`launch()`、`onApps()` 在页面、frame、Node 三处一样。
- **agent**：同样的方法，经 agent 的桌面工具（见“agent 怎样用桌面”）：`apps()` 看有哪些程序，`launch()` 起一个、拿到进程号，`windows()` 里
  窗口的 `app` 说它属于哪个程序。

```ts
await box.display.enable();
const apps = await box.display.apps({ lang: 'zh-CN' });
// [{ id: 'foot.desktop', type: 'Application', name: 'Foot', genericName: 'Terminal', icon: 'foot', exec: 'foot',
//    categories: ['System', 'TerminalEmulator'], mimeTypes: [], file: '/usr/share/applications/foot.desktop' },
//  { id: '/root/Desktop/foot.desktop', …, desktop: true, file: '/root/Desktop/foot.desktop' }, …]
const icon = await box.display.icon('foot.desktop', { size: 96 });    // { type: 'image/svg+xml', data: Uint8Array, width: null }，没有是 null
const pid = await box.display.launch('foot.desktop');                 // 起来了就回进程号；{ files, uris, env } 见下
const stop = box.display.onApps((apps) => {}, { lang: 'zh-CN' });     // 变化合并着说；stop() 停
(await box.display.windows()).find((w) => w.pid === pid)?.app;        // 'foot.desktop'
await box.display.attach(el, { desktop: { lang: 'zh-CN' } });          // 桌面模式
```

| 方法 | 说明 |
| --- | --- |
| `apps({ lang? }): Promise<AppInfo[]>` | 程序：applications 目录里的条目（按 desktop file ID，先后见下）与 `~/Desktop` 里的启动器（`desktop: true`，`id` 是它在盒里的路径）。`lang` 是 BCP 47（`zh-CN`）或 POSIX（`zh_CN.UTF-8`），名字、通用名、说明取那种语言的（`Name[zh_CN]`），没有就取原样的；不给 `lang` 就是原样的。没 `enable()` 是 `ENODEV`，`lang` 不是字符串 `EINVAL` |
| `icon(名字或 id, { size? }): Promise<AppIcon \| null>` | 图标的图：主题里的名字、绝对路径、或程序的 id（取它的 `Icon`）。`size` 是要的像素（CSS 像素乘 `devicePixelRatio`，默认 48，1–1024 的整数，别的 `EINVAL`）。回 `{ type: 'image/png' \| 'image/svg+xml', data, width }`（SVG 的 `width` 是 null）；找不到、不是 PNG 或 SVG、过上限是 null |
| `launch(id, { files?, uris?, env? }): Promise<number>` | 照 `Exec` 起程序，**不经 shell**；`Terminal=true` 的在 foot 里起；起来了回进程号（窗口什么时候出来看 `windows()`/`onWindows()`）。没有这个程序、程序文件或 `Path` 的目录 `ENOENT`；`Terminal=true` 而盒里没有 foot 也是 `ENOENT`（消息说明）；`Type=Link` 是 `EOPNOTSUPP`（打开链接等网页窗口）；`files`、`uris` 与字段码对不上、参数不对 `EINVAL` |
| `onApps(listener, { lang? }): () => void` | 程序有变化（条目或启动器增、删、改，挂载变了）时，以 `apps({ lang })` 的样子调 `listener`；一阵变化静下来 100 ms 后合成一次说（一直不停时，从第一个变化起至多等 1 秒），订阅时不先调。返回的函数停止 |

类型从 `h5box` 与 `h5box/node` 导出：`AppInfo`、`AppIcon`、`AppsOptions`、`IconOptions`、`LaunchOptions`；`DesktopOptions`、`DesktopStrings` 只从 `h5box`。
`WindowInfo` 多一个可选的 `app`（见“窗口与程序”）。精简 box 的这四个方法与别的显示方法一样 `EOPNOTSUPP`。

```ts
interface AppInfo {
  id: string;                    // desktop file ID（'foot.desktop'），或 ~/Desktop 里启动器的路径
  type: 'Application' | 'Link';  // 以后网页做的程序可能是别的值：用到它的代码按 type 分开
  name: string; genericName?: string; comment?: string;   // 按 lang
  icon?: string;                 // Icon 的值
  exec?: string; path?: string; terminal?: true;          // Application
  url?: string;                                           // Link
  categories: string[]; mimeTypes: string[]; startupWMClass?: string;
  noDisplay?: true;              // 不进菜单（NoDisplay，或 OnlyShowIn/NotShowIn 不含 h5box）；launch() 照样起
  desktop?: true;                // ~/Desktop 里的启动器
  file: string;                  // 条目在盒里的路径
}
interface LaunchOptions { files?: string[]; uris?: string[]; env?: Record<string, string> }
```

## 登记：读哪些文件、认哪些键

照 freedesktop 的 [Desktop Entry Specification 1.5](https://specifications.freedesktop.org/desktop-entry-spec/1.5/) 与
[Icon Theme Specification 0.13](https://specifications.freedesktop.org/icon-theme-spec/0.13/)，各取一个子集（`src/display/desktop-entry.ts`、`apps.ts`，在
按需载入的 `display.js` 里，由内核一侧读盒里的文件，不起任何进程）。

- **目录与先后**：`~/.local/share/applications`、`/usr/local/share/applications`、`/usr/share/applications`（`$XDG_DATA_HOME` 与 `$XDG_DATA_DIRS`
  的默认值，盒里的变量不改它们），往下至多三层子目录。desktop file ID 是相对路径把 `/` 换成 `-`（`kde/org.foo.desktop` 是 `kde-org.foo.desktop`），
  同一个 ID 取先后靠前的那个；靠前的那个 `Hidden=true` 就当它删掉了，后面同 ID 的也不出来。**桌面**：`~/Desktop` 里的 `*.desktop`（只看这一层，
  符号链接照跟），各是一个启动器，`id` 是路径。家目录固定是 `/root`（盒里的程序都是 root）。
- **文件**：UTF-8；只读第一个组 `[Desktop Entry]`（前面可以有注释与空行），后面的组（`[Desktop Action …]`）不读；`键 = 值` 两边的空格去掉，同名的键
  后一个算（同 GLib）。值的转义 `\s \n \t \r \\`，列表以没转义的 `;` 分开、`\;` 是分号。读不成的文件（不是这个格式、没有 `Name`、`Application` 没有
  `Exec`、`Link` 没有 `URL`、`Exec` 写错）不进列表，内核日志说一次为什么（`display: … is left out: …`）。
- **语言**：`Name[zh_CN]` 这类，按规范的次序找 `lang_COUNTRY@MODIFIER`、`lang_COUNTRY`、`lang@MODIFIER`、`lang`，都没有用不带语言的；BCP 47 的
  文字子标签（`zh-Hans-CN` 的 `Hans`）不看。

| 认的键 | 怎样 |
| --- | --- |
| `Type` | `Application` 与 `Link`；`Directory`（菜单用的）不进列表，别的值也不进（日志说） |
| `Name`、`GenericName`、`Comment`、`Icon` | 按语言取，至多 256 个字符 |
| `Exec` | 引号与字段码照规范，见下；`Application` 必须有 |
| `Path`、`Terminal` | 工作目录（没有就是家目录）；`Terminal=true` 在 foot 里起 |
| `TryExec` | 绝对路径或在 PATH 里找；不在或不可执行就当没装这个程序（不进列表，同 GLib） |
| `NoDisplay`、`Hidden` | 前者：在列表里、`noDisplay: true`、不进启动器；后者：当它删掉了 |
| `OnlyShowIn`、`NotShowIn` | 这个桌面叫 `h5box`：`OnlyShowIn` 里没有它、或 `NotShowIn` 里有它，算 `noDisplay` |
| `Categories`、`MimeType` | 照实报出；按 MIME 的打开方式不做 |
| `StartupWMClass` | 窗口的 app_id 是它时，窗口算这个程序的 |
| `URL` | `Link` 的地址，照实报出；打开它等网页窗口那一步 |

不认的键（读进来不用）：`SingleMainWindow`（再点一次总是再起一个，见“外壳的桌面模式”）、`Keywords`（启动器还没有搜索）、`Actions` 与动作组（还没有右键菜单）、`DBusActivatable`（盒里没有 D-Bus；只有它没有
`Exec` 的条目不进列表）、`StartupNotify`（没有 `xdg_activation_v1`，启动反馈用进程号与窗口自己做）、`PrefersNonDefaultGPU`（只有一个 GPU）、
`Version`、`X-*` 扩展键。

**Exec**：先按字符串去转义，再按空白分参数；整个参数可以用双引号括起来，里面 `\"`、`` \` ``、`\$`、`\\` 是这几个字符；别的字符都照字面
（`$HOME`、`*`、`~`、`|` 不展开，没有 shell）。字段码：`%f`（一个文件）、`%F`（多个，单独成一个参数）、`%u`、`%U`（地址；文件给成 `file://`，
每段百分号编码）、`%i`（`--icon 图标`，单独成参数）、`%c`（名字）、`%k`（条目的路径）、`%%`；过时的 `%d %D %n %N %v %m` 去掉；别的是错的条目。
`files`、`uris` 给了而 `Exec` 没有对应的码、`%f`/`%u` 给了两个以上、`%f` 给了不是 `file://` 的地址：`EINVAL`（不像规范说的为每个文件各起一个：
一次 `launch()` 回一个进程号，要几个就调几次）。程序名不是绝对路径时在 PATH（`/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`）里找。

**环境**：`PATH`、`HOME=/root`、`USER=root`、`LANG=C.UTF-8`，加显示的两个变量（`XDG_RUNTIME_DIR`、`WAYLAND_DISPLAY`），再加 `launch()` 的 `env`。
不读 `box.env`（那是 `box.run()` 的）：外壳的启动与嵌入方的、agent 的走同一个 `launch()`，环境一样；桌面模式的 `env` 选项给外壳启动的程序。
标准输入是空的，标准输出不要，标准错误留最后一行（没出窗口就退出时用）。

**图标**（`icon()`）：
- 绝对路径：就是那个文件。名字：去掉 `.png`/`.svg`/`.xpm` 的扩展名（不少条目这样写），在 `~/.icons`、`~/.local/share/icons`、
  `/usr/local/share/icons`、`/usr/share/icons` 的 **hicolor** 主题里找，再到 `/usr/share/pixmaps`。
- 子集：只认 hicolor（没有别的主题、没有继承），不读 `index.theme`（镜像里没有它），按目录名定尺寸：`NxN`、`NxN@S`（N×S 像素）、`scalable`，下面的
  各个上下文目录（`apps` 等）都看。挑法：正好是要的大小的 PNG；没有就 SVG（随便缩放）；再没有就大小最近的 PNG（一样近取大的）。
- 只认 PNG（看文件头）与 SVG（`.svg` 且里面有 `<svg`）；XPM、SVGZ 不认。

**窗口与程序**（`WindowInfo.app`）：`launch()` 起的进程的窗口，就是那个程序的（进程号对上，`exec` 后不变）；从桌面上的启动器起的，若这个启动器
就是某个登记的程序自己的条目（文件名是它的 ID、内容相同：`/etc/skel/Desktop` 里的链接，或原样的拷贝），窗口算那个程序的（`foot.desktop`，不是
`/root/Desktop/foot.desktop`）：一个程序一个 id，不看是从哪里起的；改过内容或换了名字的启动器是它自己。别的窗口按 app_id 对：等于某个
条目 ID 去掉 `.desktop`、或它的 `StartupWMClass`，再不行不分大小写再比一次。都对不上就没有 `app`。只有登记读过（`apps()`、`onApps()`、
`launch()`、桌面模式）之后窗口才带 `app`：没人用时一个文件也不读，`windows()` 与以前逐字段相同。

**变化**：有人听（`onApps()`、桌面模式的页面）时，内核用 inotify 看各 applications 目录（与读到的子目录）、`~/Desktop`，不在的看它最近的上级
（`mkdir -p` 建出来也知道），另看挂载表（家目录挂上卷、tmpfs）；变了等它静下来 100 ms（一直不停时至多等 1 秒）重读一遍，内容真变了才说（`onApps()` 一次、页面一条消息）。
没人听时不看，`apps()` 每次重读。没看见的：符号链接指向的文件改了（它所在的 applications 目录本来就在看的除外）、目录挂载（本地目录、OPFS）在盒外的
改动（下一次重读时才有）。

## 默认的桌面图标：`/etc/skel/Desktop`

要留住文件，家目录就得挂卷（演示页的 `/root` 就是卷）；卷挂上后镜像里的 `/root` 被盖住（[volumes.md](volumes.md)），镜像里放的 `/root/Desktop` 就看不见。
所以默认图标不放在家目录里，放在 **`/etc/skel/Desktop`**：登记读到家目录还没有 `~/Desktop` 时（新的家目录），把它整个复制过去（符号链接照样是链接，
同 `useradd` 复制 `/etc/skel`），之后就是家目录自己的：用户删掉一个，卷里就没有了，下一次载入不会回来（集成测试：卷在 `enable()` 之前挂、在之后挂，
删掉一个再起一个盒，都核对）。整个 `~/Desktop` 删掉等于“恢复默认”，下次再复制。

- 为什么不是别的两种：系统一级的目录（每次都显示）用户删不掉；`.desktop` 里加一个“放桌面”的键不是规范的，第三方的条目不会有。
- 镜像里的 `/etc/skel/Desktop`：mkrootfs 给镜像里每个带桌面条目、不是 `NoDisplay` 的程序放一个链接（指向 `/usr/share/applications/<名>.desktop`），
  链接的好处是条目跟着镜像走（换了镜像，名字、图标随之变；程序没了，启动器自己消失）。嵌入方要别的默认图标，用 `--extra` 往 `/etc/skel/Desktop` 放
  （或自己拼条目时去掉不要的）。
- 演示镜像（程序包里不点名就进的那些）只有 `sdl3-demo` 带条目，桌面上就是它一个；点名 foot、LVGL、GL 与 WebGPU 的示例时它们也在。

## 怎样加程序

- **打进镜像**：程序包里与程序同名的文件随程序进镜像（与程序本身同一条规则：点名才进的程序，它的条目也点名才进），见 [images.md](images.md)
  “桌面条目与图标”：`<名>.desktop` → `/usr/share/applications/<名>.desktop`（与 `/etc/skel/Desktop` 的链接），`<名>.svg` →
  `/usr/share/icons/hicolor/scalable/apps/`，`<名>.png` → 按它的大小进 `/usr/share/icons/hicolor/NxN/apps/`（不是正方形进 `/usr/share/pixmaps/`）。
  别的文件名（反向域名的 ID）、多个尺寸，放进程序的数据包（解在 `/`，同 `foot-data.tar.gz`）。
- **foot**：用它发布包自带的 `foot.desktop`，一字不改：`build-foot.sh` 把它放进输出目录，随 `foot.wasm` 进程序包，以后重编自动带上。图标是本项目
  自己画的终端图标（`tools/toolchain/desktop/foot.svg` 与它 48 像素的 `foot.png`，在镜像里是 `scalable/apps/foot.svg`、`48x48/apps/foot.png`），
  `desktop.mjs` 在程序目录里有 `foot.wasm` 时放上；发布包自己的图标是 CC BY-SA 4.0，不带（见“用户定了的”）。`foot-server.desktop`、`footclient.desktop` 不带（那两个程序没编，带了是起不来的启动器）。foot 窗口的
  app_id 是 `foot`，对上 `foot.desktop`。
- **示例程序**（LVGL、raylib、Dear ImGui、SDL3、es2gears、三个 WebGPU 的与 Rust 的 wgpu）：`tools/toolchain/desktop/` 各一个最小的条目（中英两种
  名字），图标都是同一个通用的 SVG（`app.svg`，本项目的许可）；`node tools/toolchain/desktop.mjs <程序目录>` 给目录里有的程序放上。`sdl3-demo` 的
  `StartupWMClass` 是它的 app_id `org.h5box.sdl3-demo`。
- **运行时**：往盒里的 `~/.local/share/applications`（只给这个家目录）或 `/usr/share/applications` 写 `.desktop`，往 `~/Desktop` 放启动器；图标放
  `~/.local/share/icons/hicolor/…`。在听的人（桌面）约 100 ms 后就看到。

## 外壳的桌面模式

`attach(el, { desktop: true | DesktopOptions })`，默认关；`shell: false` 时不能开（`EINVAL`）。脚本 `desktop.js`（`src/display/desktop.ts`）与 `shell.js`
放在一起，要桌面时才载入（frame 模式下从 frame 的源上取），样式随它（构造的样式表）。关着时：不载入 `desktop.js`，外壳与以前逐像素相同（见“数字”）。

- **桌面**：`~/Desktop` 的启动器排成网格，从左上起先往下排；图标加名字（两行，过长省略），`title` 是说明。单击选中（高亮、`aria-current`），双击或
  Enter 启动，方向键在网格里移（上下是一列里的前后，左右跳一列），Home、End 到头尾；整个网格只有选中的那个在 Tab 次序里（roving tabindex）。按在
  桌面空处取消选中。不能拖动排列（以后）。
- **任务栏**（默认外壳的面板，高度 `--h5box-taskbar-height`，默认 40）：左边启动器按钮（`aria-haspopup="menu"`、`aria-expanded`），点开是全部
  `type` 为 `Application`、不是 `noDisplay` 的程序（带图标，按名字的语言次序排，不分组：现在程序少，分组要等有了分类的界面再说），上下键、
  Home/End 移，Enter 启动，Esc 关上并回到按钮，Tab 或按在外面也关上；按钮上按上、下键直接打开到末项、首项。中间是现有的窗口按钮，带程序的图标与
  本地化的名字（窗口属于哪个程序见上；不属于的用窗口标题和一个通用图标），`title` 是“名字 — 窗口标题”。右边时钟，按语言的时、分，`title` 是完整的
  日期；只在页面可见时有一个对准下一分钟的定时器。
- **启动中**：从点下去到它的第一个窗口出来（进程号对上，或同一个程序的 app_id）、进程退出、或 30 秒，任务栏里有一个“正在启动 某某…”的占位
  （`role="status"`），桌面图标变暗闪动（`aria-busy`）。这是显示发给页面的（任何人的 `launch()` 都算，agent 起的程序用户也看得见）。没出窗口就退出的，
  右下角给一句“某某 没有打开窗口就退出了（3）”，第二行是它标准错误的最后一行；内核日志也记一条。
- **再点一次**：起一个新的（终端、编辑器常要几个窗口，与多数桌面一样）。只该有一个窗口的程序再点时切过去（`SingleMainWindow`）留到有这样的
  程序时再做。
- **语言**：程序名按 `lang`（默认 `navigator.language`）；外壳自己的几条文字（桌面、程序、任务栏、启动中、失败、窗口框的四个按钮）给中文（`zh*`）
  与英文两套，`strings` 换任何一条。
- **键盘与无障碍**：都是真的 `<button>`；网格 `role="group"`、`aria-label` 是“桌面”，菜单 `role="menu"`/`menuitem`，任务栏 `role="toolbar"`、
  `aria-label` 是“任务栏”。Tab 能到：同现在的外壳，焦点在屏幕上时 Tab 归程序，从任务栏往回（Shift+Tab）到桌面的图标。
- **只经公开的接口**：列出、取图标、启动用的是 `apps`、`icon`、`launch` 这几个调用，窗口按钮照旧经 `update`、`close`（页面模式走嵌入页的内核链路，frame 模式走
  frame 文档自己的），与嵌入方的相同；“程序变了”“启动中”“没出窗口”是显示经屏幕的端口发给页面的（同布局消息），frame 的文档收不到内核发给嵌入方的事件。
- **给网页窗口留的位置**：`AppInfo.type` 是判别字段（以后多一种）；任务栏的窗口按钮由外壳按窗口建，桌面的东西只经 `decorate`（画一个按钮）与
  `tasks`（放按钮的那一块）接上，网页窗口的按钮以后放进同一块。

### 选项与样式

```ts
interface DesktopOptions {          // 经 postMessage 进 frame：只能是数据
  lang?: string;                    // 程序名与外壳文字的语言，默认 navigator.language
  apps?: string[];                  // 启动器列哪些程序（id）、什么次序；默认全部不是 noDisplay 的，按名字
  strings?: Partial<DesktopStrings>;// desktop、launcher、taskbar、empty、starting（{name}）、failed（{name}、{status}）、minimize、maximize、restore、close
  style?: Record<string, string>;   // 下表的自定义属性，设在屏幕上；键不是 --h5box-… 是 EINVAL
  env?: Record<string, string>;     // 外壳启动的程序多的环境变量（launch() 的 env）
}
```

| CSS 自定义属性 | 默认 | 管什么 |
| --- | --- | --- |
| `--h5box-desktop-background` | 深蓝的渐变 | 桌面（壁纸）：任何 `background` 的值，图要 `url(data:…)`（frame 的 CSP 只放行 `data:` 的图） |
| `--h5box-desktop-color` | `#fff` | 桌面图标的名字 |
| `--h5box-icon-size` | `48px` | 桌面图标的大小（网格随之变） |
| `--h5box-taskbar-height` | `40px` | 任务栏的高；接上时量一次交给显示（最大化让出它），之后改要重新 `attach` |
| `--h5box-taskbar-background`、`--h5box-taskbar-color` | 近黑、浅灰 | 任务栏与启动器菜单 |
| `--h5box-accent` | `#6aa8ff` | 选中、当前窗口、菜单项的高亮 |
| `--h5box-font` | `system-ui` 一族 | 桌面与任务栏的字体 |

页面模式下嵌入方也可以把它们写在容器（或它的祖先）上，经继承进屏幕的 shadow root（`:host { all: initial }` 不挡自定义属性）；frame 模式下嵌入页的
样式进不了 frame 的文档，只能用 `style` 选项。

## agent 怎样用桌面

第 5 步（“分步与以后”）：agent 的桌面工具（含列程序、按 id 启动）、输入的来源与仲裁、操作提示，细节在 [agent.md](agent.md)“桌面工具”与
[display.md](display.md)“输入的来源与仲裁”“操作提示”；这里只说它与桌面模式怎样相处。

- **agent 看到的是窗口，不是桌面**：它的截图是合成器画的输出（`capture()`：窗口叠在底色上）。桌面图标、任务栏、启动器菜单是页面的 DOM，不在
  图里；agent 的点击进合成器，落在那个位置的窗口或空处，到不了它们。所以 agent 不靠点图标、点任务栏起程序或切窗口。
- **起程序**：`desktop_look` 的 `apps` 列出盒里条目中能起的程序（`type` 是 `Application`、不是 `noDisplay`、不是 `~/Desktop` 的启动器；
  id、名字、通用名、说明，盒里来的字加引号）；`desktop_manage` 的 `launch` 按 id 经 `launch()` 起，等新窗口出来，回答新窗口（不报 `launch()` 回的数）。与用户双击图标走同一个
  调用：环境一样，任务栏同样有“正在启动”，窗口按钮带程序的图标，用户看得见 agent 起了什么。只给 id：`files`、`uris`、`env` 不给模型。没有登记的
  程序用 `run`（一条命令，经后台任务起）。起程序不是键鼠，不被用户的输入拒绝，新窗口照常拿键盘（与 `run` 相同）。
- **网页窗口**（用网页做的程序的窗口，另一步加）：agent 的清单里叫 `web window`，没有 app_id（进程号是 0，不靠它认）；截图里是一块
  占位，内容不在图里；注入的键鼠进不去（落到它下面的窗口或空处）。工具的说明里写明了；`apps` 不列网页的程序。对网页窗口的操作这一批不做。
- **切窗口**：`activate`、`minimize` 等经 `update()`，与任务栏的窗口按钮同一个调用，照仲裁的规则。窗口清单与截图同一套坐标。
- **用户优先**：用户点桌面图标、任务栏、启动器与它的菜单，焦点在它们上时按键，或只发点击（辅助技术），都是用户的输入（页面在屏幕的 shadow root 上捕获，见
  display.md“输入的来源与仲裁”的取舍）：开始安静期，agent 按着的先替它松开，“Agent 正在操作”的提示当即藏起。只把焦点挪过去、指针移过不算。
- **提示在桌面之上**：提示那一层（`z-index: 3`）叠在任务栏、启动器菜单与右下角的提示（2）之上，`pointer-events: none`，不挡用户点。

## 上限与安全

盒里的东西对页面不可信：

| 上限 | 值 | 超过时 |
| --- | --- | --- |
| 读的条目（applications 与桌面一共） | 512 | 后面的不读，日志一次 |
| 一个 `.desktop` 文件 | 64 KiB | 不读，日志一次 |
| applications 往下的子目录 | 3 层 | 更深的不看 |
| 名字、通用名、说明 | 256 个字符 | 截断 |
| 一个图标文件 | 512 KiB | 当没有（`null`），日志一次 |
| 等第一个窗口 | 30 秒 | 不再显示“启动中”（进程照跑） |

- 名字、说明只作文本放进页面（`textContent`、`title`），不拼 HTML；图标只作 `<img>` 的 `data:` 地址（PNG 看文件头，SVG 看内容），`<img>` 里的 SVG 不跑
  脚本、不取外部资源。嵌入页（不用 frame 时）的 CSP 要让 `img-src` 放行 `data:`，不放行时图标被拦、显示空白，名字照常（同客户画的光标）。
- `Exec` 只在盒里起程序，不经 shell，参数不展开；`Path` 只是盒里的目录。程序以 root 跑，同 `box.run()`。
- 桌面上的东西可以仿任何样子（同窗口的像素）：一个叫“设置”的启动器起的是什么，看的是盒里的文件。

## 数字

**体积**（`node scripts/build.mjs`，minify；gzip 是 `gzip -9`，字节；之前是合入之前的 8ed58f3，之后是 e1bd3a6）：

| 文件 | 之前 | 之后 | 增量 |
| --- | --: | --: | --: |
| `h5box.js` | 94 425 / 34 422 | 95 153 / 34 617 | +728 / +195（四个方法、`onApps` 按语言再取） |
| `kernel.worker.js` | 468 468 / 160 090 | 470 445 / 160 653 | +1 977 / +563（盒里文件的窄接口：列目录、stat、读、复制、inotify 看目录；`spawn`；挂载表变化的钩子；四个调用） |
| `process.worker.js`、`frame.js`、`agent.js`、`lite.worker.js` | | | 0（逐字节不变） |
| `display.worker.js`（按需） | 2 382 / 1 173 | 2 382 / 1 173 | 0（压缩后的变量名有别，22 个字节） |
| `display.js`（按需） | 88 364 / 30 142 | 101 980 / 35 453 | +13 616 / +5 311（登记、解析、图标、启动与等窗口） |
| `screen.js`（按需） | 19 300 / 7 455 | 20 073 / 7 704 | +773 / +249（载入桌面、转消息） |
| `shell.js`（按需） | 6 283 / 2 520 | 6 618 / 2 642 | +335 / +122（`labels`、`tasks`、`decorate` 三个口子） |
| `desktop.js`（新，按需，只在要桌面时） | — | 13 882 / 5 399 | |
| `lite.js` | 26 106 / 9 918 | 26 790 / 10 106 | +684 / +188（`BoxDisplay` 多了四个方法） |

- 三个核心脚本里多的是接口本身（`h5box.js`）与内核给显示的窄接口（`kernel.worker.js`）：登记要读盒里的文件、起进程，显示模块只经 `host.ts` 碰内核。
  不用显示的人只多下载这两样（约 0.8 KB gzip），一行也不执行。
- 登记放在 `display.js` 里而不另做一个按需的脚本：它约 5 KB gzip，开了显示才下载；另起一个脚本要在内核 Worker 的平台里多一个载入口（核心脚本又大一点），
  用桌面或 agent 的人还多一个请求。
- 演示镜像多了 `sdl3-demo` 的条目、图标与 `/etc/skel/Desktop` 的链接（三个文件与它们所在的目录）。

**用时**（“attach 到桌面画出来”：调 `attach()` 到桌面上每个图标的图都解码好之后的那一帧；“双击到窗口”：Playwright 双击 foot 的图标到 `windows()`
里有它的窗口）：

| 项 | 本机 Chromium 153（4 核，六轮） | 工作站 Chromium 153（门槛，各道同时跑，两轮） | 工作站 Firefox 155（同上） |
| --- | --- | --- | --- |
| `attach()` 到桌面画出来（两个启动器）：页面 / frame | 52–73 / 57–95 ms（其中列出程序 37–48 / 38–51 ms） | 47、73 / 53、63 ms | 51、98 ms / 够不着 frame，没量 |
| 双击 foot 到它的窗口：页面 / frame | 340–439 / 354–458 ms | 301、372 / 264、581 ms | 308、359 ms / — |
| Node（集成测试）：演示镜像里第一次 `apps()`（7 个程序，含复制 `/etc/skel/Desktop`） | 14.6、18.8 ms | 6.6、21.2 ms（集成那一道） | |
| Node：`launch('foot.desktop')` 到窗口 | 363、464 ms | 399、748 ms | |

WebKit 26.6 的记录轮（工作站，八个步骤文件同时跑）：`attach()` 到桌面画出来 299 / 487 ms，双击到 foot 的窗口 1 223 / 1 379 ms（页面 / frame）。
桌面出现不靠盒里起进程：列出与图标都是内核一侧读文件。双击到窗口的时间几乎都是 foot 自己起动（同 display.md“foot 的用时”）。

**关着时逐像素相同**：同一个嵌入页、同样的两个窗口（先后映射），b249512 的 `dist/` 与这一批合入之前的树（内容相当于 49d6829）的各截一张整页的图，Chromium 153 页面 DPR 1、DPR 2、
跨源 frame 三种都逐字节相同（本机三轮，一次性的核对，脚本不入库；两个窗口同时起时映射的先后不定，截图本来就会不同，所以让它们先后映射；浏览器步骤另核对关着时不载入 `desktop.js`、面板的标签与高度同以前）。

## 测试

- 单元 `tests/unit/desktop.test.ts`：组、注释、CRLF、后一个键算、四种坏文件；转义与列表；语言的次序与查找；`Exec` 的引号、转义、坏引号、未知字段码、
  `%F`/`%i` 不单独；字段码的展开（文件、地址、`file://` 互转与编码、`%i %c %k %%`、过时的码、三种 `EINVAL`）；登记（先后与 ID、子目录、Link、桌面的
  启动器、Hidden 盖住同 ID、TryExec、OnlyShowIn/NotShowIn、NoDisplay、读不成的条目与日志、上限）；`/etc/skel` 只给新家目录、删掉的
  不回来、链接失效的不出；图标（大小正好、SVG、最近的 PNG、`@2`、`~/.local` 靠前、pixmaps、路径、id、假 PNG、过大、坏参数）；启动（PATH、Path、
  家目录、环境、Terminal 进 foot、没有 foot、各种错）；等窗口（进程号、app_id、按 StartupWMClass、退出算失败）；桌面上的启动器起的窗口算谁的（链接、换名的拷贝、改过的）；看目录（订阅不说、变化合并（静下来 100 ms、一直不停时至多 1 秒）、
  没变不说、重新看、停了不看）。
- 集成 `tests/integration/desktop.test.ts`（Node）：演示镜像里 `enable()` 之前 `ENODEV`，列出与本地化，程序包的条目与 `/etc/skel` 的启动器，SVG 图标；
  `launch()` 的窗口带 `app`，别处起的按 `StartupWMClass`、对不上的没有 `app`；没出窗口就退出的日志（退出码与标准错误）；Terminal=true 没有 foot、
  Link、没有的程序、错的文件参数；`onApps()` 订阅不说、两个文件一次、桌面多了启动器、家目录挂 tmpfs。家目录挂卷：`enable()` 之前挂空卷有默认图标、
  删一个、下一个盒在 `enable()` 之后挂同一个卷（先看到镜像的默认、挂上后变成卷里的）；卷首次挂载时家目录没有桌面、之后再挂也有默认图标。
  foot（程序包带它的条目时）：在镜像里的位置、`/etc/skel` 的链接、条目原样、48 像素是 PNG、96 是 SVG、起 foot 的窗口是 `foot.desktop` 的、
  Terminal=true 的命令在 foot 里跑。
- 浏览器 `tests/e2e/steps/99-display-desktop.mjs`（点名 busybox、bash、foot、sdl3-demo 的镜像，跑完即删；程序包里没有 foot 的条目时带原因跳过）：
  关着时不载入 `desktop.js`、没有桌面的东西、面板同以前；页面与 frame 里两个启动器带图标与名字、双击 foot 出窗口与带图标的任务栏按钮、出窗口之前有
  “正在启动”、窗口框的按钮是中文；启动器点开、Esc、上下键、Enter 起 `sdl3-demo`；Shift+Tab 回到桌面、方向键、Enter；没出窗口的提示；四种坏选项
  `EINVAL`；嵌入方的选项（启动器只列 `apps` 里的、照它的次序，`strings` 换字，`--h5box-taskbar-height: 48px` 量成面板，最大化的窗口让出它）；
  DPR 2 下桌面图标取 96 像素（foot 是 SVG）。Playwright 的 Firefox 对跨源 frame 既不能执行也不送输入：那里核对页面截图里的壁纸、第一个启动器的图、
  任务栏，与 `apps()`、`launch()` 出的窗口带 `app`，其余带原因跳过。
- 工作站的门槛（按改动，程序包 apps-dk1）：合入的树 e1bd3a6 一轮没有一次全过。类型检查、单元 409、Chromium 452、无程序包的 Chromium 3（这一步带原因
  跳过）全过；集成 1185 过 1 败、Firefox 422 过 1 败。败的两条都不是桌面的测试：Next.js 的 `next dev` 有一个请求 30 s 没应答（负载下的时限，
  清单里的第 2 次）、`56-lite` 的页面定时器晚了 306 ms（上限 100 ms，没查清）；归类见 [testing.md](testing.md) 的清单。这两道单独复跑：
  集成 1186（跳过 2）、Firefox 423（跳过 18）全过。WebKit 26.6 在合入的树上只跑这个步骤文件：8 过、0 败、33 跳过。
  合入之前这一批在自己的树上跑的：内容相当于 49d6829 的一轮全过；再早的一轮（相当于 31bf0eb）只有
  Firefox 的 frame 一步败（够不着 frame 的文档），改成看像素之后过。WebKit 只跑显示的 15 个步骤文件的记录轮（相当于 49d6829，15 个分片
  8 个同时跑）：69 过、0 败、41 跳过（都是已有的原因：Worker 没有 WebGL 2 与 WebGPU、无头的窗口没有焦点锁不住指针）；这一步四步都过（页面与
  frame 的 DOM、键盘、DPR 2 都核对了）。加了“名字当文本”之后（相当于 1376707）只跑这个步骤文件：Chromium、Firefox、WebKit 各 8 过 0 败。
- 没测的：任务栏的时钟在页面不可见时不走表；“正在启动”的占位过 30 秒自己消失（测了的是出了窗口与进程退出这两种收场）；Firefox 里 frame 模式的
  桌面 DOM 与键盘（Playwright 够不着，只看了像素与接口）；`build-foot.sh` 只跑过新加的三行复制，没有整个重编 foot（程序包里的 foot.wasm 是原来的）；
  “关着时逐像素相同”是一次性的比对，不在回归里。

## 分步与以后

1. **这一步**：登记与启动的四个方法、窗口对上程序、外壳的桌面模式、程序的条目与图标。
2. **网页窗口与应用包**：用网页做的程序打成应用包——一个压缩包，里面是清单（名字、图标、入口页、声明要用的能力）与网页代码；装进盒里的
   文件系统后登记成程序（`AppInfo` 的另一种 `type`），在网页窗口里打开（iframe 的窗口，与 Wayland 的窗口一起叠放、进任务栏），内容由 h5box
   从盒里给，带一套标准接口。用 frame 时用户拖入、agent 放进目录都能装；不用 frame 时默认只有嵌入方能装（盒里给出的页面那时与嵌入页面
   同源）。嵌入方给一个网址当程序的形态暂不做：盒子优先的用户是 AI，agent 看不进跨源的页面。先做网页窗口这一层，再做应用包。
3. **内置程序，做成应用包**（文件管理、文本编辑、看图）：`~/Desktop` 里的普通文件与文件夹上桌面（这一步只认 `.desktop`）、双击按 `MimeType` 选程序打开、拖动排列与记住位置。
4. **第一批盒里的图形程序**：编辑器、看图、浏览文件等真正的程序（GTK、Qt 不在盒里）带它们自己的条目。
5. **给 agent 的工具**（已做，与网页窗口并行）：桌面工具（窗口、截图、键鼠、窗口操作、列程序、按 id 启动）、输入的来源与仲裁、页面上“agent 在操作”的
   提示（见“agent 怎样用桌面”）。

以后可加的：只该有一个窗口的程序再点时切过去（`SingleMainWindow`）、启动器的搜索（`Keywords`）与分类、右键菜单与 `Actions`、桌面图标拖动与位置、通知区、多桌面、触摸与手机布局、别的图标主题与 `index.theme`、
`Terminal=true` 用别的终端、DPR 变了重新取图标（现在接上时按当时的取）。

## 要用户定的

- 默认图标只在家目录还没有 `~/Desktop` 时复制一次：以后的版本内置了新程序，老用户的桌面上不会多出它的图标（启动器里有）；删掉整个 `~/Desktop`
  会恢复默认。要不要改成“新内置的程序给老用户的桌面补上”（得在家目录里记下给过哪些）。

用户定了的（11-24）：

- foot 的图标换成自己画的终端图标（8f3a273，程序包 `apps-dk1b` 起）。foot 发布包的图标是 CC BY-SA 4.0，不是 foot 的 MIT，不再带；经过见
  [third-party-programs.md](third-party-programs.md)。
- 内置程序（文件管理、文本编辑、看图）做成应用包，排在应用包能用之后；盒里的图形程序（上面的第 4 步）不为它们先做。
- 11-24：网页做的程序走应用包；用 frame 时用户与 agent 都能装，不用时默认只有嵌入方能装；嵌入方给网址的程序暂不做（见分步的第 2 步）。

先这样定了、可以改的：登记放在 `display.js` 里，不另做按需的脚本（见“数字”）；演示页没有屏幕，这一步没加“桌面”的入口，排在后面的候选里。
