# 按清单打镜像

`boot({ rootfs })` 和 `h5box --rootfs` 用的根文件系统镜像由 `tools/mkrootfs.mjs` 打出。镜像里有哪些程序，由一个**程序目录**
决定：release 的程序包 `h5box-apps-<版本>` 解开就是一个，仓库里是 `demo/apps/`（不入库）。镜像的格式见
[architecture.md](architecture.md) 的“根文件系统镜像”，默认系统的布局（BusyBox 的链接、登录文件等）见同一文件的
“默认系统与持久化覆盖层”；这里只讲怎样挑程序、缺了文件会怎样。

## 用法

命令行（`npm run build:rootfs -- …` 相同）：

```sh
node tools/mkrootfs.mjs <out.h5img> [--apps <目录>] [--programs <名字,…>]
node tools/mkrootfs.mjs --help
```

- 只给输出文件：只有自带的 toolbox（约 230 KiB）。
- `--apps <目录>`：目录里的每个文件都进镜像。
- `--programs a,b,c`：只挑这几个（连同它们要的文件，见下），不必先拷一个只放了部分程序的目录。要和 `--apps` 一起给。
- 退出码：0 写好了（有警告时打在 stderr，`mkrootfs: warning: …`）；1 打不出来（名字不认识、点名的程序缺它离不开的文件，
  stderr 一行说明）；2 用法不对（没有或多于一个输出文件、未知选项、`--programs` 没有 `--apps`）。

Node 里，在仓库的检出里（`tools/` 不随 `dist/` 发布；类型在 `tools/mkrootfs.d.mts`）：

```js
import { buildRootfs } from './tools/mkrootfs.mjs';
const r = await buildRootfs('box.h5img', { appsDir: 'h5box-apps-0.1.0', programs: ['busybox', 'node', 'npm'] });
// r: { entries, size, bytes, warnings, ... }；onWarning: (message) => … 可以边打边收
```

`rootfsEntries(options)` 只给条目（交给 `tools/mkimage.mjs` 的 `buildImage`）；`appFiles(appsDir, programs)` 只给挑中的文件和警告。

## 名字与依赖

**名字就是程序目录里文件名去掉扩展名**：`node`（`node.jsexe`）、`npm`（`npm.tar.gz`）、`python3`（`python3.wasm`）、
`python3-lib`、`git`、`git-remote-http`、`busybox`、`bash`、`curl`、`ca-certificates`（`.crt`）、`tlsproxy`、`tzdata`、
`file-magic`……认的扩展名是 `.wasm`、`.jsexe`、`.tar.gz`、`.crt`（`node-native.wasmlib` 只是构建 `node.jsexe` 的输入，不算）。
写了目录里没有的名字报错，并按字母序列出目录里有的。不用 `tools/userland.mjs` 登记表的条目做名字：登记表只管按需的 GNU
工具，git、Python、Node.js 都不在里面；文件名对谁都一样，`ls` 一下就知道有哪些。

挑一个名字时，下面两张表里它要的文件一起带上（递归）：

| 需要（没有就跑不起来） | |
|---|---|
| `npm.tar.gz` | `node.jsexe` |
| `python3.wasm` | `python3-lib.tar.gz`（标准库、pip） |
| `python3-lib.tar.gz` | `python3.wasm` |
| `git-remote-http.wasm` | `git.wasm` |

| 想要（没有时程序在，少一部分功能） | |
|---|---|
| `git.wasm` | `git-remote-http.wasm`（HTTP(S) 传输）、`ca-certificates.crt` |
| `curl.wasm`、`python3.wasm`、`node.jsexe` | `ca-certificates.crt` |
| `file.wasm`、`tput.wasm` | `file-magic.tar.gz`、`terminfo.tar.gz`（登记表里的 `data`） |

不自动带上的，要用就自己写上：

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
| 有 `git.wasm`、没有 `git-remote-http.wasm` | git 在，只能用本地与 ssh 仓库：https 克隆报 `'remote-https' is not a git command` | 警告 |
| 有 HTTPS 客户端（curl、git、python3、node）、没有 `ca-certificates.crt` | 照装，没有 `/etc/ssl/certs/ca-certificates.crt` | 警告：经网关或直连的 HTTPS 验不了服务器证书；fetch 网络自带本次启动的 CA，不受影响 |
| 有 `file.wasm`、`tput.wasm`，没有它们的数据 | 照装 | 警告 |
| 既没有 BusyBox 也没有 bash（目录不空时） | toolbox 是整个用户态 | 警告 |
| 被点名的程序缺“需要”表里的文件（`--programs python3`，目录里没有 `python3-lib.tar.gz`） | 不写镜像 | 错误，退出码 1 |
| 不认识的名字 | 不写镜像 | 错误，列出目录里有的名字 |

规则是：缺了就跑不起来的，不装、警告；缺了只少一部分的，照装、警告；嵌入方明确点名却做不到的，报错。不认识的文件
（别的扩展名）不理会。没有程序目录或目录不存在时与只给输出文件相同，不警告。

## 可复现

同样的输入得到逐字节相同的镜像：条目按路径排序，时间都取 `$SOURCE_DATE_EPOCH`（没有就是 0），宿主上的路径不进镜像。
`--programs` 挑出来的，与把同样的文件（连同带上的）放进一个目录再打，结果也逐字节相同。浏览器按块缓存，换一个只差几个程序的
镜像，没变的块仍可能命中。

## 例子：只带 Node.js 和 npm

```sh
node tools/mkrootfs.mjs box.h5img --apps h5box-apps-0.1.0 --programs node,npm
# mkrootfs: warning: neither busybox.wasm nor bash.wasm: /bin/sh is the toolbox's small shell, ...
# rootfs: 2795 entries, 23376 KiB -> 5909 KiB box.h5img
```

- 带上了 `node.jsexe`、`npm.tar.gz` 和 `ca-certificates.crt`（node 想要）。内容 22.8 MiB，镜像 5.8 MiB（6,051,231 字节），
  打一次约 2 秒；box 按块按需下载，用不到的不下。
- box 里的命令：`/usr/bin` 下 `node`、`npm`、`npx`，以及给模型的提示桩（`sudo`、`apt`、`apt-get`、`apt-cache`、`aptitude`、
  `yum`、`dnf`、`apk`、`pacman`、`zypper`、`brew`、`snap`、`docker`、`docker-compose`、`podman`、`systemctl`、`service`）；
  `/bin` 下 toolbox 与它的 37 个命令（`sh`、`ls`、`cat`、`grep`、`curl`、`httpd` 等）。`/etc/h5box/agent.md` 按这些写。
- node、npm 要 `boot({ jsExecutables: true })`（[architecture.md](architecture.md) 的 Node.js 一节）。

给 agent 用时加上 BusyBox（会话与 npm 的脚本要一个像样的 `/bin/sh`），走 fetch 网络时再加 `tlsproxy`：

```sh
node tools/mkrootfs.mjs box.h5img --apps h5box-apps-0.1.0 --programs busybox,node,npm,tlsproxy
```

`busybox,node,npm` 是 3112 个条目、内容 25.0 MiB、镜像 6.6 MiB（6,876,681 字节），`/usr/bin` 191 项，`/bin`、`/sbin`、
`/usr/sbin` 共 187 项（BusyBox 的 applet）；`node --version` 是 v26.13.1，`npm --version` 是 11.20.0。

## 测试

`tests/integration/rootfs.test.ts` 的 “an image of some programs”：用假文件的目录逐条核对上表（装与不装、警告的原文）、
`programs` 带上依赖、不认识的名字与缺需要时的错误；命令行的 `--help`、各种用法错误的退出码 2、打不出时的 1 与 stderr、
成功时的警告；有 `demo/apps` 时，`busybox,node,npm` 打两次、与只放了这些文件（符号链接）的目录打出的镜像 sha256 相同。
