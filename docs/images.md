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
# rootfs: 2795 entries, 23376 KiB -> 5912 KiB box.h5img
# sha256 aec4cde1…（64 个十六进制数字，随目录里的文件而定）
```

- 带上了 `node.jsexe`、`npm.tar.gz` 和 `ca-certificates.crt`（node 想要）。内容 22.8 MiB，镜像 5.8 MiB（6,054,382 字节，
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

## 测试

`tests/integration/rootfs.test.ts` 的 “an image of some programs”：用假文件的目录逐条核对上表（装与不装、警告的原文）、
`programs` 带上依赖、不认识的名字与缺需要时的错误；命令行的 `--help`、各种用法错误的退出码 2、打不出时的 1 与 stderr、
成功时的警告与摘要的一行；有 `demo/apps` 时，`busybox,node,npm` 打两次、与只放了这些文件（符号链接）的目录打出的镜像
sha256 相同。“the image's digest”：`buildRootfs` 结果里的摘要与 `od`、`head`、`sha256sum` 算出的相同；`mkimage --check`
对版本 3 与 v0.1.0 写的版本 1、2 的输出；`--sha256` 对上、对不上（退出码 1，stderr 带两个值）、钉版本 1（`EINVAL`）、写法
不对、缺值（退出码 2）。
