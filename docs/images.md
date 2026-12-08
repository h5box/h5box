# 按清单打镜像

`boot({ rootfs })` 和 `h5box --rootfs` 用的根文件系统镜像由 `tools/mkrootfs.mjs` 打出。镜像里有哪些程序，由一个**程序目录**
决定：release 的程序包 `h5box-apps-<版本>` 解开就是一个，仓库里是 `demo/apps/`（不入库）。镜像的格式见
[architecture.md](architecture.md) 的“根文件系统镜像”，默认系统的布局（BusyBox 的链接、登录文件等）见同一文件的
“默认系统”；这里只讲怎样挑程序、缺了文件会怎样、怎样装 Python 包，以及怎样放进自己的文件。

## 用法

命令行（`npm run build:rootfs -- …` 相同）：

```sh
node tools/mkrootfs.mjs <out.h5img> [--apps <目录>] [--programs <名字,…>] [--extra <目录>:<镜像里的路径>]…
                       [--wheels <名字,…>] [--first <镜像里的路径>]…
node tools/mkrootfs.mjs --help
```

- 只给输出文件：只有自带的 toolbox（约 230 KiB）。
- `--apps <目录>`：目录里的每个文件都进镜像。
- `--programs a,b,c`：只挑这几个（连同它们要的文件，见下），不必先拷一个只放了部分程序的目录。要和 `--apps` 一起给。
- `--wheels numpy,pyyaml`：把这几个 Python 包装进镜像（程序目录的 `wheels/` 里的 wheel），见“Python 包”。要和 `--apps` 一起给。
- `--extra <目录>:<镜像里的路径>`：自己的文件，可重复，见“放自己的文件”。
- `--first <镜像里的路径>`：这个文件（或目录连同里面的文件）排在数据区最前，可重复、按给的次序，见“启动要读的排最前”。
- 退出码：0 写好了（有警告时打在 stderr，`mkrootfs: warning: …`）；1 打不出来（名字不认识、点名的程序缺它离不开的文件，
  stderr 一行说明；Python 包的错误见“Python 包”）；2 用法不对（没有或多于一个输出文件、未知选项、`--programs` 或 `--wheels`
  没有 `--apps`、`--extra` 的目录或路径不对）。

Node 里，在仓库的检出里（`tools/` 不随 `dist/` 发布；类型在 `tools/mkrootfs.d.mts`）：

```js
import { buildRootfs } from './tools/mkrootfs.mjs';
const r = await buildRootfs('box.h5img', { appsDir: 'h5box-apps-0.1.0', programs: ['busybox', 'node', 'npm'] });
// r: { entries, size, bytes, warnings, ... }；onWarning: (message) => … 可以边打边收
```

`rootfsEntries(options)` 只给条目（交给 `tools/mkimage.mjs` 的 `buildImage`、`writeImage`，见“放自己的文件”的第二种做法），
加完自己的文件之后再接 `fontCacheEntries(entries)`（装了 matplotlib 时它的字体缓存，见“Python 包”）；`appFiles(appsDir, programs)` 只给挑中的文件和警告。

## 镜像的摘要：交给 `boot()`

打出的镜像是格式版本 3：每块带 SHA-256。镜像的**摘要**是它的头和索引（文件开头到索引结束）的 SHA-256，嵌入方把它交给
`boot()`，box 读到的每个字节就都追得到它：缓存在浏览器里的头、索引和块，box 所在的源上的 JS（box 里的 JavaScript 程序、
Portal 预览页）写得到，改了它们，以后起的 box 就会跑被改过的程序；给了摘要，改过的会被发现、丢掉、从服务器重取，服务器上的
也不是这个镜像就启动失败（[snapshots.md](snapshots.md)“格式与完整性”）。

- 命令行：`mkrootfs` 写好后多打一行 `sha256 <64 个十六进制数字>`（`tools/mkimage.mjs` 也是）；Node 里 `buildRootfs()` 的结果有
  `sha256`。`npm run build` 打演示镜像时也打出它。
- 事后核对：`node tools/mkimage.mjs --check box.h5img` 读整份、核对每一块并打印摘要；`--check --sha256 <摘要> box.h5img`
  像给了摘要的 box 那样核对，不是这个镜像就退出码 1。
- 不用我们的工具：摘要盖住的长度 N 是头里偏移 16 与 24 的两个 u64（小端，索引的位置与长度）之和，
  `N=$(od -An -tu8 --endian=little -j16 -N16 box.h5img | awk '{print $1 + $2}'); head -c "$N" box.h5img | sha256sum`
  （集成测试里与工具算出的逐字核对）。我们写的镜像里 N 也等于数据区的起点。
- 交给 box：

  ```js
  const box = await boot({ rootfs: 'https://sandbox.example/box.h5img', rootfsSha256: 'e032018d…', frame });
  // 再挂一个：await box.mountImage(url, { sha256 });  快照：boot({ rootfs, rootfsSha256, snapshot, snapshotSha256 })
  ```

  摘要写在嵌入方的代码里或向自己的服务器要，**不要**存在 box 所在的源上（那里的 JS 能把它连同镜像一起换掉）；用 frame 时
  嵌入页面在另一个源上，它的存储也行。64 个十六进制数字，大小写都收，别的写法 `EINVAL`。
- 版本 1、2 的镜像（v0.1.0 的 `mkimage` 打的）块只有 CRC-32，给了摘要就以 `EINVAL` 拒绝：用这里的工具重打一遍。反过来，
  v0.1.0 的 box 读不了版本 3 的镜像（`unsupported version 3`），镜像与 `dist/` 要一起换。
- 同样的输入仍得到逐字节相同的镜像（见“可复现”），所以摘要也一样：同一套程序目录在哪里打都是同一个值。

## 名字与依赖

**名字就是程序目录里文件名去掉扩展名**：`node`（`node.jsexe`）、`npm`（`npm.tar.gz`）、`python3`（`python3.wasm`）、
`python3-lib`、`git`、`git-remote-http`、`busybox`、`bash`、`curl`、`ca-certificates`（`.crt`）、`tlsproxy`、`tzdata`、
`file-magic`……认的扩展名是 `.wasm`、`.jsexe`、`.tar.gz`、`.crt`（`node-native.wasmlib` 只是构建 `node.jsexe` 的输入，不算）。
`node.jsexe` 旁边的 `node-amaro.js`（`npm run build:node` 一起生成）随 node 进镜像，放 `/usr/lib/h5box/`（不在 require 的路径上）：
可选，只有直接跑 `.ts` 才要（擦类型的 amaro，3.7 MB），没有它跑 `.ts` 报 `ERR_NO_TYPESCRIPT`，别的照常；不跑 `.ts` 的 box 不下载它。
写了目录里没有的名字报错，并按字母序列出目录里有的。不用 `tools/userland.mjs` 登记表的条目做名字：登记表只管按需的 GNU
工具，git、Python、Node.js 都不在里面；文件名对谁都一样，`ls` 一下就知道有哪些。

挑一个名字时，下面两张表里它要的文件一起带上（递归）：

| 需要（没有就跑不起来） | |
|---|---|
| `npm.tar.gz` | `node.jsexe` |
| `python3.wasm` | `python3-lib.tar.gz`（标准库、pip） |
| `python3-lib.tar.gz` | `python3.wasm` |
| `git-remote-http.wasm` | `git.wasm` |
| `foot.wasm`、`fonts-office.tar.gz` | `foot-data.tar.gz`（基础字面、fontconfig 配置） |

| 想要（没有时程序在，少一部分功能） | |
|---|---|
| `git.wasm` | `git-remote-http.wasm`（HTTP(S) 传输）、`ca-certificates.crt` |
| `curl.wasm`、`python3.wasm`、`node.jsexe` | `ca-certificates.crt` |
| `file.wasm`、`tput.wasm` | `file-magic.tar.gz`、`terminfo.tar.gz`（登记表里的 `data`） |
| `wordcraft.wasm`、`wordcraft-cli.wasm` | `foot-data.tar.gz`、`fonts-noto-sans-sc.tar.gz`、`fonts-office.tar.gz` |
| `gridcraft.wasm`、`deckcraft.wasm`、`pdfcraft.wasm`、`cadcraft.wasm` | `fonts-noto-sans-sc.tar.gz`、`fonts-office.tar.gz`（经上表再带 `foot-data.tar.gz`） |

不自动带上的，要用就自己写上：

- `wl-copy`、`wl-paste` 用于盒内剪贴板，只有 `--programs` 点名才安装。用前要启用显示，参见 [剪贴板](display.md#剪贴板)。
- `wordcraft`、`wordcraft-cli` 按名字安装，并带上上表的字体数据。可用 `box.display.launch('wordcraft.desktop')` 启动桌面版。合一程序包（不含独立的 `wordcraft-cli.wasm`）里，点名 `wordcraft` 或 `wordcraft-cli` 都会安装 `wordcraft.wasm`，并在镜像内建立符号链接 `/usr/bin/wordcraft-cli -> wordcraft`；旧程序包（含独立 `wordcraft-cli.wasm`）照旧按两个文件安装（详见 [craft-onebin.md](craft-onebin.md)）。
- `gridcraft`、`gridcraft-cli` 同样按名字安装，合一程序包里点名任一名字都安装 `gridcraft.wasm` 并建立 `/usr/bin/gridcraft-cli -> gridcraft`（旧程序包照旧按独立文件安装）；桌面版直接读字体文件、不用 fontconfig，旧独立 CLI 不要字体。办公字体层仍“需要”
  `foot-data`：层里的 `conf.d` 与缓存只有在它的 `fonts.conf` 下才有用；把这条依赖挪到 WordCraft 上会让缺 `foot-data` 的
  程序目录里 WordCraft 的镜像多出这层（原先连同警告略去），所以不挪，GridCraft、DeckCraft 与 PdfCraft 的镜像因此多 410 KB 的 `foot-data`。
- `deckcraft`、`deckcraft-cli` 同 GridCraft，按名字安装并在镜像内建立 `/usr/bin/deckcraft-cli -> deckcraft`（`box.display.launch('deckcraft.desktop')` 启动“演示”），不内嵌中文字体，依赖上表的 `fonts-noto-sans-sc.tar.gz` 与 `fonts-office.tar.gz`（详见 [craft-onebin.md](craft-onebin.md)）。
- `pdfcraft`、`pdfcraft-cli` 同样按名字安装，点名任一名字都安装 `pdfcraft.wasm` 并建立 `/usr/bin/pdfcraft-cli -> pdfcraft`（`box.display.launch('pdfcraft.desktop')` 启动“PDF”），带上 `fonts-noto-sans-sc.tar.gz` 与 `fonts-office.tar.gz`（经上表再带 `foot-data.tar.gz`）；桌面版与 CLI 均直接读这两个字体层（不用 fontconfig），无内嵌字体的中文 PDF 可正常渲染与导出 PNG。
- `cadcraft`、`cadcraft-cli` 同样按名字安装，点名任一名字都安装 `cadcraft.wasm` 并建立 `/usr/bin/cadcraft-cli -> cadcraft`（`box.display.launch('cadcraft.desktop')` 启动“CAD”），带上 `fonts-noto-sans-sc.tar.gz` 与 `fonts-office.tar.gz`（经上表再带 `foot-data.tar.gz`）；桌面版与 CLI 均直接读这两个字体层（不用 fontconfig），图纸 SHX 字体走纯 Rust 解析器与内置 `CADCraft Stroke`，中文标签与界面直接命中 `NotoSansSC-Regular.otf`。
- `busybox` 或 `bash`：没有它们 `/bin/sh` 是 toolbox 的小 shell，agent 的 shell 会话起不来（`ShellSession` 要 bash 或 BusyBox），
  npm 的脚本也只能跑最简单的。
- `tlsproxy`：fetch 网络（`boot({ network: { fetch } })`）上的 HTTPS 由它终结（[fetch-network.md](fetch-network.md)）；
  经 Wisp 网关或直连时用不着。
- `tzdata` 等纯数据。

## 目录里有什么，镜像里就有什么

不给 `--programs` 时整个目录进镜像；给了，就当目录里只有挑中的那些。之后同一套规则：

| 情形 | 镜像里 | 提示 |
|---|---|---|
| 没有 `node.jsexe` | 没有 node、npm、npx，也没有原生包的替身（`/usr/lib/node`、`/usr/lib/h5box`） | — |
| 有 `npm.tar.gz`、没有 `node.jsexe` | 不解包 npm | 警告：`npm.tar.gz is left out: it needs node.jsexe` |
| 有 `python3.wasm`、没有 `python3-lib.tar.gz` | 没有 python3（没有标准库起不来，以前会装上一个跑不起来的） | 警告 |
| 有 `python3-lib.tar.gz`、没有 `python3.wasm` | 不解包 | 警告 |
| 有 `git-remote-http.wasm`、没有 `git.wasm` | 不装（以前会装进 `/usr/bin`，没有链接） | 警告 |
| 有 `git.wasm`、没有 `git-remote-http.wasm` | git 在，只能用本地与 ssh 仓库（ssh 仓库没有实测）：https 克隆报 `'remote-https' is not a git command` | 警告 |
| 有 HTTPS 客户端（curl、git、python3、node）、没有 `ca-certificates.crt` | 照装，没有 `/etc/ssl/certs/ca-certificates.crt` | 警告：经网关或直连的 HTTPS 验不了服务器证书；fetch 网络自带本次启动的 CA，不受影响 |
| 有 `file.wasm`、`tput.wasm`，没有它们的数据 | 照装 | 警告 |
| 既没有 BusyBox 也没有 bash（目录不空时） | toolbox 是整个用户态 | 警告 |
| 被点名的程序缺“需要”表里的文件（`--programs python3`，目录里没有 `python3-lib.tar.gz`） | 不写镜像 | 错误，退出码 1 |
| 不认识的名字 | 不写镜像 | 错误，列出目录里有的名字 |

规则是：缺了就跑不起来的，不装、警告；缺了只少一部分的，照装、警告；嵌入方明确点名却做不到的，报错。不认识的文件
（别的扩展名）不理会。没有程序目录或目录不存在时与只给输出文件相同，不警告。

## 桌面条目与图标

程序目录里与程序同名的 `<名>.desktop`、`<名>.svg`、`<名>.png`（不是程序，上面的名字表里没有它们）随那个程序进镜像，同程序本身的规则：整个目录进镜像
时随整个目录，`--programs` 点名时只随点了名的（foot、LVGL 这类点名才进的程序，它们的条目也点名才进）。`tools/mkrootfs.mjs` 的 `desktopEntries`：

| 程序目录里 | 镜像里 |
| --- | --- |
| `<名>.desktop` | `/usr/share/applications/<名>.desktop`（desktop file ID 就是 `<名>.desktop`）；不是 `NoDisplay=true` 的，另有 `/etc/skel/Desktop/<名>.desktop` 链到它（新家目录的桌面图标，[desktop.md](desktop.md)“默认的桌面图标”） |
| `<名>.svg` | `/usr/share/icons/hicolor/scalable/apps/<名>.svg` |
| `<名>.png` | 按 PNG 头里的大小：正方形进 `/usr/share/icons/hicolor/NxN/apps/<名>.png`，别的进 `/usr/share/pixmaps/<名>.png` |

- 程序包里带它们的：foot（发布包自带的 `foot.desktop`，`build-foot.sh` 放进输出目录；图标 `foot.svg`、`foot.png` 是本项目自己画的）与示例程序
  （`tools/toolchain/desktop/` 的条目与通用图标）；本项目的这些由 `node tools/toolchain/desktop.mjs <程序目录>` 放进去。从程序包 `apps-dk1` 起
  （foot 的图标自 `apps-dk1b` 起是自己画的）。演示镜像里只有 `sdl3-demo` 有。
- 条目的 ID 不叫 `<名>.desktop` 的（反向域名）、要几种尺寸的图标：放进程序的数据包（解在 `/` 的 `.tar.gz`，同 `foot-data.tar.gz`），路径照它们自己的安装。
- 嵌入方的程序：`--extra` 放到 `/usr/share/applications`、`/usr/share/icons/hicolor/…`；默认的桌面图标放 `/etc/skel/Desktop`（合并进 mkrootfs 放的）。
  不带这几个文件的程序目录打出的镜像与以前逐字节相同。

## 启动要读的排最前

镜像的数据区默认按树的次序排：每个目录先排自己的文件、再排子目录（`/bin` 在最前，所以 `boot()` 的第一次读带回 shell 的开头）。
第一次读是 256 KiB（`HEAD_PROBE`），头与索引之后剩下的几十到一百多 KiB 随它回来，不再单独请求；启动时要读的文件若排在这一段里，就不为它们
多一个往返。`--first <路径>`（`buildImage` 与 `buildRootfs` 的 `first: [路径, …]`）把这些路径排到数据区最前，按给的次序，目录按树的次序展开；
其余仍照树的次序跟在后面，不给时与以前逐字节相同，给了同样的输入也逐字节相同。镜像里没有的路径：`buildImage` 抛错，`mkrootfs`（`buildRootfs`）当警告、略过
（程序包里没有那个程序时它的条目就不在）。

- 索引里多一个 `warm`：数据区开头这么多字节（`first` 排下的那些）是启动要读的。挂载（`mountImage`）之后，内核对第一次读没带回来的那部分
  **立即**去要，不等哪个文件被打开，也不拖住 `boot()`；全在第一次读里时没有一个请求。老内核读新镜像照常（不认的键丢掉），只是不提前要。
- 演示站的桌面镜像（`scripts/build.mjs` 的 `DESKTOP_FIRST`）用 `/usr/share/applications` 与 `/usr/share/icons/hicolor`：桌面启动时 `box.display.apps()`
  读的桌面条目、`attach()` 时读的图标，共约 4.5 KB（以前是镜像里相隔很远的两块，132,631 B 与 45,343 B，各一个往返，在 `boot()` 完成之后；
  排最前以后在第一次读里，两个请求没有了）。别的页面照样做：先跑一遍看启动时读了哪些文件（`box.display.apps()` 之后看 `readDirectory`、
  服务器日志里的 Range），再把它们的路径给 `first`。
- 快照导出（`exportSnapshot()`）的次序由快照自己定，不受这个影响。

## 可复现

同样的输入得到逐字节相同的镜像：条目按路径排序，时间都取 `$SOURCE_DATE_EPOCH`（没有就是 2000-01-01 00:00:00 UTC，946684800，`tools/image-epoch.mjs` 的 `IMAGE_EPOCH`；`--extra` 的文件也是），宿主上的
路径与属主不进镜像；打镜像时做的 matplotlib 字体缓存定了哈希种子，也逐字节相同（见“Python 包”）。
`--programs` 挑出来的，与把同样的文件（连同带上的）放进一个目录再打，结果也逐字节相同。浏览器按块缓存，换一个只差几个程序的
镜像，没变的块仍可能命中。

## 例子：只带 Node.js 和 npm

```sh
node tools/mkrootfs.mjs box.h5img --apps h5box-apps-0.1.0 --programs node,npm
# mkrootfs: warning: neither busybox.wasm nor bash.wasm: /bin/sh is the toolbox's small shell, ...
# rootfs: 2795 entries, 23376 KiB -> 5912 KiB box.h5img
# sha256 aec4cde1…（64 个十六进制数字，随目录里的文件而定）
```

- 带上了 `node.jsexe`（目录里有 `node-amaro.js` 就连它）、`npm.tar.gz` 和 `ca-certificates.crt`（node 想要）。内容 22.8 MiB，镜像 5.8 MiB（6,054,382 字节，
  版本 3 的块表比 v0.1.0 打的多约 3 KiB），打一次约 2 秒；box 按块按需下载，用不到的不下。
- box 里的命令：`/usr/bin` 下 `node`、`npm`、`npx`，以及给模型的提示桩（`sudo`、`apt`、`apt-get`、`apt-cache`、`aptitude`、
  `yum`、`dnf`、`apk`、`pacman`、`zypper`、`brew`、`snap`、`docker`、`docker-compose`、`podman`、`systemctl`、`service`）；
  `/bin` 下 toolbox 与它的 37 个命令（`sh`、`ls`、`cat`、`grep`、`curl`、`httpd` 等）。`/etc/h5box/agent.md` 按这些写。
- node、npm 要 `boot({ jsExecutables: true })`（[architecture.md](architecture.md) 的 Node.js 一节）。

给 agent 用时加上 BusyBox（会话与 npm 的脚本要一个像样的 `/bin/sh`），走 fetch 网络时再加 `tlsproxy`：

```sh
node tools/mkrootfs.mjs box.h5img --apps h5box-apps-0.1.0 --programs busybox,node,npm,tlsproxy
```

`busybox,node,npm` 是 3112 个条目、内容 25.0 MiB、镜像 6.6 MiB（6,880,093 字节），`/usr/bin` 191 项，`/bin`、`/sbin`、
`/usr/sbin` 共 187 项（BusyBox 的 applet）；`node --version` 是 v26.13.1，`npm --version` 是 11.20.0。

## Python 包

程序包里的 `wheels/`（release 的程序包将带上编好的 numpy、pandas、Pillow、lxml、PyYAML、regex、MarkupSafe、kiwisolver、contourpy、matplotlib，
Rust 写的 jiter、pydantic-core、rpds-py，与纯 Python 的 python-dateutil、six、pydantic、annotated-types、typing-extensions、typing-inspection、
cycler、fonttools、packaging、pyparsing：
[toolchain.md](toolchain.md) 的“C 扩展”）不是程序，不进镜像；`--wheels`（函数里是 `wheels: ['numpy']`）点名要的包，像盒里的 pip 那样装进
`/usr/lib/python3.14/site-packages`：

```sh
node tools/mkrootfs.mjs box.h5img --apps h5box-apps --wheels numpy,pyyaml
node tools/mkrootfs.mjs box.h5img --apps h5box-apps --wheels pandas   # 连同它要的 numpy、python-dateutil、six（wheels/ 里有）
node tools/mkrootfs.mjs box.h5img --apps h5box-apps --wheels pillow,lxml   # 图片与 XML；python-docx、openpyxl 只要 lxml
node tools/mkrootfs.mjs box.h5img --apps h5box-apps --wheels matplotlib   # 画图，连同它要的十个（numpy、Pillow、kiwisolver 等）
node tools/mkrootfs.mjs box.h5img --apps h5box-apps --wheels pydantic,pydantic-core,annotated-types,typing-extensions,typing-inspection
```

- 名字按 pip 的规则比较（`PyYAML`、`pyyaml`、`py_yaml` 是一个）；每个名字在 `wheels/` 里要恰好有一个 wheel。用 `--programs` 挑程序时
  python3 自动带上。
- 装法同 pip：wheel 里的文件进 `site-packages`，`<名字>.data/` 的 scripts 进 `/usr/bin`（`#!python` 换成 `/usr/bin/python3.14`）、
  headers、data 各归其位，`console_scripts` 照 pip 的模板生成脚本（numpy 的 `f2py`、`numpy-config`）；`.dist-info` 里加
  `INSTALLER`（`mkrootfs`）、`REQUESTED`，`RECORD` 改写成装好的文件（相对 `site-packages`）。所以盒里 `pip list` 列出它（`-v` 时安装者
  是 mkrootfs），`pip install numpy` 说已满足，`pip uninstall numpy` 卸得干净。
- `.pyc` 随 wheel 来：`build.sh` 编出的 wheel 带模块的 unchecked-hash `.pyc`（同 `python3-lib.tar.gz`，测试的除外），装进镜像后第一次
  `import` 不用再编、盒里不写 `.pyc`：Node 里新盒第一次 `import numpy` 约 0.8 s（不带时 1.6–1.9 s），`import pandas` 约 2.7 s（不带时
  6.8–7.5 s）。不带 `.pyc` 的 wheel（`PYC=no` 编的，或别处来的）照装，第一次 `import` 时 Python 自己写进盒里（numpy 约 2 MB、89 个文件，
  浏览器里随 box 的改动存进 IndexedDB）。数字见 [dynamic-loading.md](dynamic-loading.md) 的“第 4 步”。纯 Python 的包（pydantic、
  matplotlib 要的 cycler 等）取 PyPI 上发布的 wheel，`build.sh` 同样加上 `.pyc`，别的条目原样：Node 里新盒第一次
  `from pydantic import BaseModel` 约 0.9 s（不带时 1.6–1.7 s，第一次写进盒里 46 个 `.pyc`）。
- 只认盒子用得了的 wheel（`tools/wheels.mjs` 的 `check`）：扩展没预处理、标签不是盒里 pip 认的、`RECORD` 对不上文件的，打镜像时
  报错、退出码 1，不留到盒里才发现；两个包有同一个文件、名字在 `wheels/` 里没有或有几个、镜像里没有 Python，也是错误。包要的别的包
  （`Requires-Dist`，带条件的按盒里的环境算：pandas 要 numpy 写成 `python_version >= "3.14"` 的条件，`tzdata` 只在 win32、emscripten
  上要）`wheels/` 里有的一并装上，连同它们要的，像 pip 装依赖那样（不写 `REQUESTED`）：`--wheels pandas` 带上 numpy、python-dateutil、
  six；`wheels/` 里也没有的才警告（pip 会去取，镜像只装给了的）。
- 一个进程至多装 255 个库（[dynamic-loading.md](dynamic-loading.md) 的第 7 步；`h5box-toolchain:d7l` 之前编的 `python3.wasm`，如
  `apps-d6.tgz` 及以前的程序包里的，63 个）：numpy 与 pandas 54 个，Pillow 常用的 3 个（全部 5 个），lxml 常用的 3 个（全部 7 个）；四个包
  一起常用的部分 60 个，扩展全部 import 是 66 个；超出的那个 `import` 得 `ImportError`。带新 `python3.wasm` 的程序包要配同一版起的 dist：
  旧 dist 上它 import 不了任何扩展（“dynamic loading is not set up in this program”）。
  `import matplotlib.pyplot` 8 个（连 numpy 的 2 个、Pillow、kiwisolver），存一张 PNG 9 个，画等高线、三角剖分再加 3 个；再加 pandas 61 个、
  `lxml.etree` 63 个，再画等高线、三角剖分是 64、66 个（旧的 `python3.wasm` 到这里就超了）。
- **matplotlib 的字体缓存随镜像带上**：装了 matplotlib（点名的，或作为依赖带上的）时，所有文件（`--extra` 的在内）就位之后，`mkrootfs`
  用镜像自己的 python3 在 Node 里的内核上 import 一次 `matplotlib.font_manager`，把它写的 `/root/.cache/matplotlib/fontlist-v3.11.0.json`
  放进镜像（`fontCacheEntries`；只有自带字体时 26,961 字节）。matplotlib 只看缓存的版本号，缓存里的字体文件不见了才重建，所以 HOME 是
  `/root` 的进程第一次 `import matplotlib.pyplot` 直接读它、不再扫字体：Node 里新盒第一次 3,140–3,434 ms（不带时 4,199–4,576 ms，同一台机器
  各 5 次）；浏览器里第一次 import 不再读字体文件，少取约 2.9 MiB（工作站：128 → 116 个请求、17.28 → 14.42 MiB；用时见
  [dynamic-loading.md](dynamic-loading.md) 第 5 步的 matplotlib 一段）。matplotlib 把字体文件收在 set 里、顺序随哈希种子变，做缓存时定
  `PYTHONHASHSEED=0`，同样的输入仍得到逐字节相同的镜像。
  代价（演示的程序加 `--wheels matplotlib`，本机）：打镜像 19.8 s → 25.6 s，镜像多 3 个条目（缓存与 `/root/.cache`、`/root/.cache/matplotlib`
  两个目录）、36,313 字节（72,945,919 → 72,982,232）。HOME 不是 `/root` 的进程（或设了 `MPLCONFIGDIR`、`XDG_CACHE_HOME` 的）用不上它，
  第一次 import 时照旧自己建一份。做不出来时（python3 起不来、import 出错）警告 `matplotlib: no font cache in the image (a box makes it on its first import): …`、不放缓存、
  镜像照打：缺了它 matplotlib 照常用，只是每个新盒第一次 import 慢一些，同“缺了只少一部分的，照装、警告”。没装 matplotlib 的镜像（演示的
  numpy、pandas 也是）与以前逐字节相同。
- 没有 `--wheels` 时镜像不变：与加这个选项之前的 mkrootfs 对同一个程序目录打出的镜像逐字节相同。
- pandas 的时区读系统的 `/usr/share/zoneinfo`（程序包的 `tzdata.tar.gz`；整个目录进镜像时就有，用 `--programs` 挑程序时把 `tzdata` 写上），
  不要 tzdata 包。python-dateutil 的 `tz.gettz()`（pandas 的 `"dateutil/…"` 时区）也读这份数据：`tzdata.tar.gz` 是 `zic -b fat` 编的，
  到 2037 年都对，2038 年起它给全年标准时间（只读 32 位的那一段）；标准库的 zoneinfo 没有这个年限（[dynamic-loading.md](dynamic-loading.md)
  的“第 4 步”）。用 slim 数据的旧程序包（`apps-d4p-pyc.tgz` 及以前）里 `tz.gettz()` 把每个时区都当成 UTC。

各包让演示的镜像（`demo/apps` 是 apps-w15 的程序）大多少（压缩后的镜像字节、条目；内容是解开的字节）：

| `--wheels`（wheel 带 `.pyc`；括号里是不带的） | 镜像多 | 条目多 | 内容多 |
|---|---|---|---|
| regex | 351,364（261,021） | 20（16） | 1,479,818（1,227,732） |
| markupsafe | 21,675（14,781） | 19（16） | 56,608（27,138） |
| pyyaml | 208,013（121,077） | 50（30） | 763,241（500,503） |
| numpy | 6,451,384（4,988,314） | 1,242（1,044） | 24,812,604（20,785,947） |
| 四个 | 7,032,992（5,377,663） | 1,331（1,106） | 27,112,271 |
| numpy、pandas、python-dateutil、six | 18,752,020（13,423,669） | 3,353（2,807） | 75,210,303（60,603,773） |
| 七个 | 19,304,923（13,815,649） | 3,442（2,869） | 77,509,970 |
| pillow | 1,822,679（1,186,204） | 220（122） | 5,369,667（3,740,153） |
| lxml | 1,778,275（1,626,725） | 138（109） | 6,151,201（5,806,016） |
| pillow、lxml | 3,588,887 | 358 | 11,520,868 |
| jiter（Rust） | 196,029 | 15 | 601,284 |
| pydantic、pydantic-core（Rust）、annotated-types、typing-extensions、typing-inspection | 2,038,244 | 178 | 7,469,302 |
| 同上（纯 Python 的四个带 `.pyc`） | 3,008,734 | 295 | 10,017,575 |
| matplotlib 连同它要的十个 | 24,826,894 | 3,323 | 78,192,184 |
| 其中 numpy、pillow、kiwisolver、contourpy、python-dateutil、six | 9,177,211 | 1,594 | 33,156,333 |
| 其中 cycler、fonttools、packaging、pyparsing | 4,061,688（1,348,370） | 910（480） | 12,951,233（5,911,540） |

（pillow、lxml 三行与最后四行是在 apps-d5 的程序上量的：镜像 48,118,929 字节、3,441 个条目；同样量 numpy 是 6,450,367，与上表差 0.02%。
最后三行的 python-dateutil、six 带 `.pyc`；纯 Python 的包加上 `.pyc` 之前，matplotlib 连同它要的十个多 21,996,441 字节、2,870 个条目。）

镜像按块按需下载：没 `import` 的包不花流量。索引变长（四个包 77,662 字节，原来 60,993），仍在第一个请求的 256 KiB 里：Chromium 里
启动到 shell 的用时与请求（2 个、0.89 MiB）、第一个请求（`bytes=0-262143`）与不带包的镜像相同；`python3 -c pass` 之后第一次
`import numpy` 取 45 个请求、5.03 MiB，之后不再取（`tests/e2e/steps/46-wheels.mjs`）。带 numpy 与 pandas 的镜像同样（启动 2 个请求、
0.95 MiB，第一个请求不变），第一次 `import pandas` 取 115 个请求、11.25 MiB。这几个数是不带 `.pyc` 的 wheel 量的；带上之后读 `.pyc` 而不读
`.py`，第一次取得多一些（本机 Chromium：numpy 47 个、5.49 MiB，pandas 136 个、14.14 MiB）。带 pydantic 一族的镜像同样（启动 2 个请求、
0.88 MiB），第一次 `import pydantic` 并用一个模型取 33 个请求、4.20 MiB（本机 Chromium）。最后两行是 apps-d5 的程序量的（不带包的镜像
48,118,929 字节、3,441 个条目），只看差。

## 放自己的文件

嵌入方自己的文件（Node 模块、字体、配置）有两种放法，都是正式支持的用法；同样的输入打出的镜像逐字节相同（唯一的差别见第二种）。

**一、`--extra` 或 `buildRootfs` 的 `extra`**：

```sh
node tools/mkrootfs.mjs box.h5img --apps h5box-apps-0.1.0 --programs busybox,node,npm \
  --extra box-files/node_modules:/node_modules --extra box-files/fonts:/usr/share/fonts/truetype/myapp
```

```js
import { buildRootfs } from './tools/mkrootfs.mjs';
const r = await buildRootfs('box.h5img', {
  appsDir: 'h5box-apps-0.1.0',
  programs: ['busybox', 'node', 'npm'],
  extra: [
    { from: 'box-files/node_modules', to: '/node_modules' },
    { from: 'box-files/fonts', to: '/usr/share/fonts/truetype/myapp' },
  ],
  onWarning: (w) => console.warn(w),
});
// r.sha256 交给 boot({ rootfsSha256 })；r.warnings 同 onWarning 收到的
```

- `<目录>:<镜像里的路径>` 在第一个冒号处拆（与 `tools/mkimage.mjs` 的 `<hostdir>[:<guest dir>]` 共用 `splitDirSpec`）。这里路径
  必须写，漏了是用法错误（退出码 2）：`mkimage` 那样默认放到 `/`，一个字体目录就摊在根下了。真要放到根下写 `:/`。
- 放在系统之后，多个按给的顺序，合并的规则同 `cp -r`：同一路径上后来的文件替换先前的；目录合并，系统里已有的目录保留
  自己的权限位，新目录取宿主目录的（`mktemp -d` 建的目录是 0700，放进去之后 box 里不是 root 的进程进不去，先 `chmod 755`）。
  替换了系统里已有的东西时逐条警告，免得写错的路径悄悄盖掉 `/bin` 里的程序；命令行打在 stderr，退出码仍是 0：

  ```
  mkrootfs: warning: extra: box-files/etc/profile replaces the system's file /etc/profile
  mkrootfs: warning: extra: box-files/bin/sh replaces the system's symlink /bin/sh
  mkrootfs: warning: extra: box-files/srv/www replaces the system's directory /srv/www and everything in it
  ```

- 属主一律 0（与 `entriesFromDirectory` 相同），时间与系统其余条目一样取 `SOURCE_DATE_EPOCH`；权限位、符号链接、硬链接照宿主。
- 宿主目录不存在或不是目录、镜像里的路径不是绝对路径（或带 `..`）：命令行退出码 2，函数抛错，什么都不写。消息写明是哪一个：
  `extra: box-files/fonts: no such directory`、`extra: box-files/a.ttf is not a directory`、
  `extra: usr/share/fonts (for box-files/fonts) is not an absolute path in the image (without "..")`，命令行漏了路径是
  `extra: box-files/fonts names no path in the image (write <dir>:<path>)`。

**二、自己拼：`rootfsEntries` + `entriesFromDirectory` + `writeImage`**。要在条目上多做些什么（过滤、改权限、生成文件）时用；
不做这些时与上面逐字节相同（`tests/integration/rootfs.test.ts` 核对），但没有替换系统文件的警告，合并进系统已有的目录时
目录的权限位也取后来的（宿主目录的），所以只在这些宿主目录的权限位与系统的相同（通常都是 0755）时才逐字节相同：

```js
import { entriesFromDirectory, writeImage } from './tools/mkimage.mjs';
import { fontCacheEntries, rootfsEntries } from './tools/mkrootfs.mjs';
import { imageSeconds } from './tools/image-epoch.mjs';
const mtime = imageSeconds() * 1000; // buildRootfs 也这样取：$SOURCE_DATE_EPOCH，没有就是 IMAGE_EPOCH
const entries = [
  ...(await rootfsEntries({ appsDir: 'h5box-apps-0.1.0', programs: ['busybox', 'node', 'npm'], onWarning: console.warn })),
  ...entriesFromDirectory('box-files/node_modules', '/node_modules', { mtime }),
  ...entriesFromDirectory('box-files/fonts', '/usr/share/fonts/truetype/myapp', { mtime }),
  { path: '/etc/myapp.json', data: '{"lang":"zh"}\n', mode: 0o644 }, // 条目的写法见 tools/mkimage.mjs 开头
];
entries.push(...(await fontCacheEntries(entries, { onWarning: console.warn }))); // 最后；没装 matplotlib 时什么也不加
const r = writeImage('box.h5img', { entries, mtime }); // 只要字节：buildImage({ entries, mtime }).image
```

- `{ mtime }` 两处都要给：`entriesFromDirectory` 不给时条目带宿主文件自己的时间，换一台机器或重新检出，镜像和摘要就变了。
- `fontCacheEntries(entries, { onWarning })` 放在加完所有文件之后（`buildRootfs` 与命令行也是）：它用这些条目起一个内核、跑镜像里的 python3，
  返回要追加的条目（matplotlib 的字体缓存，见“Python 包”；没装 matplotlib 时是空的，不起内核）。在它之后才加的字体不在缓存里，matplotlib
  也不会自己发现（它只按版本号认缓存），所以字体要在它之前加。
- 这些函数的签名与条目的写法不随意改：`rootfsEntries`、`fontCacheEntries`、`appFiles`、`buildRootfs`（`tools/mkrootfs.d.mts`），
  `entriesFromDirectory`、`splitDirSpec`、`buildImage`、`writeImage`（`tools/mkimage.d.mts`）。要改会写在这一节。`tools/` 不随 `dist/` 发布，
  在仓库的检出里用。v0.4.0 加了 `fontCacheEntries`，`buildImage`、`writeImage` 加了可选的 `level`（块的 deflate 级别，默认 9；0 不压缩，
  `fontCacheEntries` 用它打一份只看一次的镜像）。

**Node 模块放哪里**（box 里实测：Node v26.13.1，演示镜像加 `--extra`，`h5box --rootfs <镜像> --js-executables` 的登录 shell，
`/etc/profile` 不设 `NODE_PATH`）：

| 放在 | `require('名字')` | `import` / `import()` |
| --- | --- | --- |
| `/node_modules/<名字>` | 任何目录下都找到 | 任何目录下都找到 |
| `/usr/lib/node_modules/<名字>` | 要 `NODE_PATH=/usr/lib/node_modules` | 找不到，给了 `NODE_PATH` 也一样（`ERR_MODULE_NOT_FOUND`） |
| `/usr/lib/node/<名字>`（Node 的全局文件夹 `$PREFIX/lib/node`） | 找到 | box 里找到（为原生包的替身加的兜底，原生 Node 不找）。替身放在这里，别放 |

- 测的是只有 CommonJS 的包、只有 ES 模块的包（`"type": "module"`）和真实的 `yaml`、`diff`、`pako`；脚本放在 `/opt/probe` 与
  `/home/user/deep/er/dir`，`node -e` 在 `/root`、`/tmp`、`/` 下；静态 `import` 与 `import()` 结果相同。`require` 一个 ES 模块也行。
- 用 `/node_modules`：它是任何目录往上找 `node_modules` 的最后一站，项目自己的 `node_modules` 里有同名包时用项目的。
  放 `/usr/lib/node_modules` 就只能 `require`，并且跑 node 的环境要带 `NODE_PATH`（`box.exec` 的 `env`，或登录 shell 读的
  `/etc/profile.d/*.sh`，它也可以用 `--extra` 放进去）。

**CJK 字体层**（浏览器能力第二批，[display.md](display.md)“输入法”）：中日文字要的字体不在默认的镜像里，做成一个按需的层
`fonts-noto-sans-sc`：Noto Sans SC 2.004 的常规体（`NotoSansSC-Regular.otf`，8,331,336 字节；GB 18030 的汉字与假名，没有韩文）与它的许可
（SIL OFL 1.1），`/etc/fonts/conf.d/65-noto-sans-sc.conf`（它的目录；`monospace`、`sans-serif`、`serif` 在 DejaVu Sans Mono 之后回落到它；粗体
由常规加粗，foot 的截图核对过），以及 fontconfig 给它的目录做好的缓存（目录日期 `IMAGE_EPOCH`，foot 起动时不读字体目录、不写缓存）。`tools/toolchain/fonts-cjk.mjs` 从
noto-cjk 的发布包（`18_NotoSansSC.zip`，钉住 sha256，取出的两个文件也逐个核对）做出数据包 `fonts-noto-sans-sc.tar.gz`（7,209,006 字节，放程序包），
`--image` 再出同样内容的镜像（7,244,782 字节）；同样的输入两次逐字节相同。两种用法：

```sh
node tools/mkrootfs.mjs box.h5img --apps h5box-apps --programs busybox,bash,foot,fonts-noto-sans-sc   # 打镜像时并进去（点名才带）
mkdir layer && tar -xzf h5box-apps/fonts-noto-sans-sc.tar.gz -C layer && node tools/mkimage.mjs fonts.h5img layer --mtime 946684800
```

```js
await box.mountImage('https://example.com/fonts.h5img', { sha256: '<mkimage 打印的摘要>' });   // 已起的 box 上挂；之后起的 foot 就有中文
```

- 挂上只读头与索引（Chromium 本机 6–10 ms）；字体在第一次要画中文时整份读入（一个请求，约 6.9 MB），之前不下载。数字见 display.md“数字”。
- 要 apps-g10 起的 `foot-data.tar.gz`（它的 `fonts.conf` 读 `conf.d`）；更早的 foot 数据包不读这份配置，foot 找不到这个字体。
- 层的目录日期要与缓存做时的相同，即 `IMAGE_EPOCH`（上面的 `--mtime 946684800`，或镜像的 `SOURCE_DATE_EPOCH` 不设；`fonts-cjk.mjs --image` 出的就是这个日期）：
  缓存里记着它那个目录的日期，fontconfig 只认日期相同的；不同时它照 foot-data 的说明重读那个目录、往 `/var/cache/fontconfig` 写缓存（没量）。
  默认时间在 11-30 由 0 换成 `IMAGE_EPOCH`（1980 年之前的文件日期，Python 的 `zipfile` 不收，盒里的标准库因此打不进 zip），
  三个数据包（`foot-data`、`fonts-noto-sans-sc`、`fonts-office`）的缓存同时按新日期重做；换一个 `SOURCE_DATE_EPOCH` 或旧的 `--mtime 0` 的层，缓存就对不上。
- matplotlib：打镜像时并进去的（`--programs …,fonts-noto-sans-sc --wheels matplotlib`），`mkrootfs` 做的字体缓存里就有它（下面的“字体”）：
  `rcParams['font.family'] = ['Noto Sans SC', 'DejaVu Sans']` 画中文标题不警告、画出的是字（Node 里的盒，看过 PNG；只用 DejaVu Sans 时四个
  “Glyph … missing” 的警告、画成方框）。运行中挂上的不在镜像的缓存里，用前 `fontManager.addfont('/usr/share/fonts/noto-sans-sc/NotoSansSC-Regular.otf')`（这条没验证）。

**文档字体层**（`fonts-office.tar.gz`，3,714,631 字节）：在 `/usr/share/fonts/office/` 安装 Carlito、Caladea
和 Liberation Sans、Serif、Mono，每个字族有常规、加粗、斜体、粗斜体及原样保留的 OFL-1.1 文本。
`/etc/fonts/conf.d/65-office-fonts.conf` 在所求字族未装时用度量兼容的替代字体。

| 文档所求字族 | 系统替代字体 |
| --- | --- |
| Calibri | Carlito |
| Cambria | Caladea |
| Arial | Liberation Sans |
| Times New Roman | Liberation Serif |
| Courier New | Liberation Mono |

从 craft-fonts 的 `26a79230872f9b2acd3dd68500677e294350ab94` 做源归档，再用 fontconfig 2.18.4
在盒内生成 6 份缓存。生成方法同 CJK 层，镜像取默认时间（`IMAGE_EPOCH`）时可直接用这些缓存。

```sh
node tools/toolchain/fonts-office.mjs out/foot demo/apps
node tools/mkrootfs.mjs box.h5img --apps demo/apps --programs busybox,wordcraft,wordcraft-cli
```

也可单独点名 `fonts-office`。点名 WordCraft 或 CLI 时，镜像会带上可用的办公字体、CJK 层和
`foot-data` 的 fontconfig 基础配置。只取配置和字体也能使用这些层，无需安装 foot 程序。

工作站用盒内的 fontconfig 核对了表中五个别名。装层时分别命中对应字体文件，卸掉这层时
五个查询均回落到 DejaVu Sans Mono。另用 WordCraft 打开一份逐行指定这五个字族的 DOCX。
装层后缺字体提示从 5 项降到 0，显示出相应的衬线、无衬线和等宽字形。两次生成的字体层逐字节相同。

| 浏览器 | 装层后首帧（ms） | 不装层首帧（ms） |
| --- | ---: | ---: |
| Chromium 153 | 2,532–2,754 | 2,366–2,566 |
| Firefox 155 | 2,070–2,192 | 1,875–1,976 |

从 `box.exec` 前量到有文档标题和有效画面，每个组合跑两次，次序反转。
比较两棵只差办公字体层的镜像，两边均用同一份桌面程序和简中界面子集。这组在修改光标重画前测量。

**字体**：`--extra fonts:/usr/share/fonts/truetype/<名字>`（Debian 的布局）。镜像里没有 fontconfig 工具（没有 `fc-list`、`fc-cache`），
用字体的程序按路径读，例如把路径或读出的字节交给生成文档的库。matplotlib 只自带 DejaVu、STIX 等西文字体，中日韩的字画成方框并警告
`Glyph … missing from font(s) DejaVu Sans`。它的字体缓存记着 `/usr/share/fonts/` 及其子目录、`~/.fonts`、`~/.local/share/fonts` 里的字体；
镜像带的那份是 `mkrootfs` 放完 `--extra` 之后做的（见“Python 包”），所以 `--extra` 放进去的 `.ttf`/`.otf` 都在里面，用时写
`rcParams["font.family"] = ["<字体名>", "DejaVu Sans"]`（缺的字退回后者）。缓存做好之后才有的字体（盒里装的、写进去的，自己拼条目时在
`fontCacheEntries` 之后加的）matplotlib 不会自己发现，要 `matplotlib.font_manager.fontManager.addfont(<路径>)`（或删掉缓存，下次 import 重建）。
验证过：一个现造的字体经 `--extra` 放在 `/usr/share/fonts/truetype/boxextra/`，新盒第一次 import 就用镜像带的缓存（不重建）、`findfont` 找得到它、
用它画“中文”不警告（`tests/integration/wheels.test.ts`）；matplotlib 的 `check()` 走 `addfont` 与 `~/.fonts` 两条路，像素与原生相同。缓存在
`$MPLCONFIGDIR`，没设时 `~/.cache/matplotlib/fontlist-v3.11.0.json`（只有自带字体时 26,961 字节）：HOME 是 `/root` 的进程用镜像带的这份，
HOME 是别处的进程第一次 `import matplotlib.pyplot` 时自己建一份（Node 里约 1 s）。

**下载多少**：box 按块按需下载（块 256 KiB）：启动时取头和索引，之后读到哪块取哪块，加进去的文件不读就不下，只让索引变大。读入内存的未改动镜像文件另受内存缓存上限约束（`boot({ imageCacheBytes })`，默认 64 MiB，见 [limits.md](limits.md)）。
实测：Chromium、`scripts/serve.mjs`，照 `tests/e2e/image-bench.mjs` 的做法从空缓存启动演示页到 shell 的提示符，各三次，数字三次相同：

| 镜像 | 条目 | 镜像大小 | 启动到 shell 下载的 |
| --- | --- | --- | --- |
| `demo/apps` 的全部程序 | 6126 | 50.6 MiB | 930.7 KiB（3 个 Range 请求） |
| 同上，加 7.3 MiB：`yaml`、`diff`、`pako` 共 2.7 MiB 放 `/usr/lib/node_modules`，两个各 2.4 MB 的字体（不可压缩） | 6606 | 55.7 MiB | 936.3 KiB（3 个） |

多出的 5.7 KiB 全在索引里（多 480 个条目）；取数据块的那个请求两边都是 140,705 字节。字体等到被读时才下，各约 2.3 MiB。

## 测试

`tests/integration/rootfs.test.ts` 的 “an image of some programs”：用假文件的目录逐条核对上表（装与不装、警告的原文）、
`programs` 带上依赖、不认识的名字与缺需要时的错误；命令行的 `--help`、各种用法错误的退出码 2、打不出时的 1 与 stderr、
成功时的警告与摘要的一行；有 `demo/apps` 时，`busybox,node,npm` 打两次、与只放了这些文件（符号链接）的目录打出的镜像
sha256 相同。“an embedder's own files: extra”：后来的文件替换先前的、目录合并（与系统的目录也是）、属主 0、时间取镜像的，
替换系统里的文件、符号链接、目录各一条警告的原文；0700 的宿主目录合并进 `/`、`/etc` 时它们的权限位不变而新目录是 0700；`buildRootfs({ extra })` 与 `rootfsEntries` + `entriesFromDirectory` +
`writeImage` 打出的镜像逐字节相同（用宿主文件自己的时间则不同）；目录不存在、不是目录、路径不是绝对路径的错误原文；命令行的
`--extra` 重复给、与函数同样的摘要、警告在 stderr 而退出码 0、四种错误（含漏了路径）退出码 2。“the image's digest”：`buildRootfs` 结果里的摘要与 `od`、`head`、`sha256sum` 算出的相同；`mkimage --check`
对版本 3 与 v0.1.0 写的版本 1、2 的输出；`--sha256` 对上、对不上（退出码 1，stderr 带两个值）、钉版本 1（`EINVAL`）、写法
不对、缺值（退出码 2）。Python 包：程序目录里的 `wheels/`（连同名字像程序的目录）不改变镜像；`--wheels` 用造出来的 wheel
（`tests/unit/wheel-forge.ts`）核对装到哪里、python3 自动带上、缺包的警告、六种错误的原文、`--wheels` 没有 `--apps` 的退出码 2；
`tests/unit/wheels.test.ts` 核对 `installEntries` 的路径、权限、脚本与 `RECORD`；`tests/integration/wheels.test.ts` 用程序包里真的
wheel 打镜像（`buildRootfs`，`extra` 带一个现造的字体），启动后直接 `import` 并跑各包的检查，`pip list -v`、`pip install`、`pip uninstall` 认得它们；
新盒第一次 `import matplotlib.pyplot` 用镜像带的字体缓存（没有“generated new fontManager”，文件的时间仍是镜像的），缓存里有那个字体
（`findfont` 找得到，用它画字不警告），`rootfsEntries` + `fontCacheEntries` 再做一次逐字节相同，只装 numpy、pandas 时什么也不加。
`rootfs.test.ts` 核对没装 matplotlib 时 `fontCacheEntries` 什么也不加、做不出来时警告的原文。
`tests/integration/desktop.test.ts` 核对桌面条目与图标：演示镜像里有 `sdl3-demo` 的条目与 `/etc/skel/Desktop` 的链接、没有点名才进的 foot 与 LVGL 的；
点名 foot 的镜像里 `foot.desktop`、`hicolor/48x48/apps/foot.png`、`scalable/apps/foot.svg` 与链接都在（程序包里没有这几个文件时那一组带原因跳过）。
