# 快照：检查点、回滚与克隆

> 现状：提供内存检查点与就地回滚（`box.snapshot`/`restoreSnapshot`/`dropSnapshot`/`listSnapshots`）、`.h5img` v3 差异层导出与启动（`exportSnapshot`、`boot({ rootfs, rootfsSha256, snapshot, snapshotSha256 })`）及克隆（`box.clone`），全部经内核服务层实现，不增 kcall。完整接口与实现见 [`src/kernel/snapshot.ts`](../src/kernel/snapshot.ts)、[`src/kernel/fs/image.ts`](../src/kernel/fs/image.ts)、[`src/kernel/fs/imagefs.ts`](../src/kernel/fs/imagefs.ts)、[`src/kernel/packer.web.ts`](../src/kernel/packer.web.ts)、[`src/shared/image-head.ts`](../src/shared/image-head.ts)、[`src/api/h5box.ts`](../src/api/h5box.ts)、[`src/index.ts`](../src/index.ts)、[`src/node/index.ts`](../src/node/index.ts)。agent 检查点工具见 [agent.md](agent.md)“给模型的检查点（默认关）”，远程 `snapshot.*` 见 [agent-remote.md](agent-remote.md)，镜像构建与摘要提取见 [images.md](images.md)，持久卷见 [volumes.md](volumes.md)。本文只记设计取舍、跨模块约定、暗坑、实测数字与已知限制。

## 范围、取舍与暗坑

- **只管根文件系统、不含进程态**：挂载点及其下（`/dev`、`/proc`、`/sys`、外部存储、tmpfs、持久卷、`local` 子目录）、`/tmp`、`/run` 与易失文件均不在快照内（建点不记、回滚不动、导出既不写内容也不写 whiteout）。唯一例外是导出顺带打包非卷的 `local` 子目录（见下文）。
- **易失文件与基础系统约定**：
  - 易失判断唯一入口为 `snapshot.ts` 的 `isVolatile`（`VOLATILE_PATHS` 或 `MemFile.volatile`）：fetch 网络每次启动扩充的 CA 恒为 `volatile`（导出不写也不写 whiteout，让下层原文件透出留待下次启动扩充）；宿主命令桩 `/usr/local/bin/<名>` 标 `volatile = volatileUntilChanged = true`，被程序就地写/截短后转为普通文件进检查点与导出（[host-commands.md](host-commands.md)）。
  - 内核启动生成的 `/etc/hostname`、`/etc/hosts`、`/etc/resolv.conf` 等经 `markBaseSystem` 标为基础，未改过不进导出，**防止把本次启动的主机名与网络配置钉死在快照里**。
- **检查点、COW 与回滚缓存细节**：
  - 每 box 上限 `MAX_SNAPSHOTS = 64`（超限 `ENOSPC`），由页面、模型工具与远程服务端共用；`exportSnapshot(null)` 与 `clone()` 用的临时快照不计入。
  - 写时复制按**整文件**（`MemFile.freeze`/`reserve`），仅首改复制；`setContents` 与加载器装入直接换缓冲不拷。镜像中未改过的文件（无论是否已读入内存）在检查点里只留加载器；回滚时（`MemFile.thaw`）**仅对检查点后改过的文件退回按需加载**，一直未改且仍在内存缓存（`imageCacheBytes`）里的直接保留，回滚末调 `trimCache()`。
- **导出层、并行压缩与克隆陷阱**：
  - 导出总是相对“基础”（`markBaseSystem` + 已挂普通镜像，不含层）的单层 `.h5img` v3，**不链式叠加**（从层启动再导出仍重打单层）；硬链接任一名字改动即写出全部名字，内容仍属基础镜像的改名/改权文件只写下层引用 `b` 不复制字节；套接字不导出。
  - 层强绑定它记下的全部基础镜像（缺一 `EINVAL`）；升级基础镜像时旧快照须配旧镜像不可变 URL 或重建。
  - 默认 `compress: true` 供存储/传输，克隆用 `compress: false`（快约 7–10×）。浏览器经 `packer.web.ts` 开至多 `min(4, 核数 − 1)` 个 `blob:` 辅助 Worker 跑 `CompressionStream`（空闲 10 s 退出，CSP 禁 `blob:` Worker 时自动退回内核线程），Node 走 libuv 线程池 `zlib.deflateRaw`，导出期间内核照常应答；编码每 16 MiB（`FOLD_BYTES`）折进 Blob 控内存。
  - `box.clone(overrides)` 仅支持 `boot()` / `bootH5Box()` 启动的 box：按原序和原钉定摘要重挂全部普通镜像（含后续 `mountImage` 挂入的），再挂不压缩当前层；挂载（含卷）、进程、检查点与运行时 `registerCommand` 不克隆。浏览器 `clone()` 忽略 `overrides` 中的 `rootfs`/`rootfsSha256`/`snapshot`/`snapshotSha256`/`fallback`；Node `bootH5Box` 先注册 `commands` 后挂层，若层含 `/usr/local/bin/<名>` 会顶掉宿主命令桩（[host-commands.md](host-commands.md)）。克隆共享 URL 镜像的 Cache API 与 Blob 镜像/快照层的 Blob，但各 box 独享 16 MiB 解压 LRU、已读文件内容与 inode 元数据（2.2 万项约 10 MiB）。
  - 精简 box（`LiteBox`）对快照/克隆/挂镜像一律 `EOPNOTSUPP`，启动忽略 `rootfs`/`snapshot`/`*Sha256`（但非法或未配对应镜像的 `*Sha256` 仍在 `boot()` 回退前即报 `EINVAL`，见 [lite.md](lite.md)）。

### 回滚时进程怎么办

刻意采用**就地放回同一批 inode + 默认 `processes: 'kill'`**，放弃 Linux 式“换一棵新树、旧进程留旧树”（btrfs 换子卷 / overlayfs 丢 upper 再 `umount -l`）：后者让 agent shell 留在脱离的树里、与新查找不一致且多占一份旧树内存；就地放回让 cwd、挂载与 inotify 继续有效。

- **`processes: 'kill'`（默认）**：先向除 init 外的运行中进程发 `SIGKILL`；agent shell 靠 `/tmp` 下的状态文件（不受回滚影响）在下一条命令重开，回到原目录并保留导出变量（未导出变量、函数、别名与旧后台任务丢失）。
- **`processes: 'keep'` 暗坑**：已开 fd 与 cwd 指向同一批 inode、立即可见快照内容（快照后新建且仍开着的文件脱树但仍可读写），文件锁因 inode 未换继续持有，但**进程内存态仍是旧的**——编辑器缓冲、构建缓存、已开 SQLite 连接之后写回会覆盖或写坏回滚结果；shell 的 cwd 若不在快照里则成已删目录；开发服务器可经 inotify 感知改动。
- **挂载点、链接数与审计约定**：回滚后若检查点之后新建的挂载点上级目录被滚掉，由 `keepMountPoints()` 补回路径；随后 `countLinks()` 扫 `rootfs` 整棵树（含 `/tmp`、`/run` 与易失文件）重算真实 `nlink` 再回收（修 [security/kernel-review.md](security/kernel-review.md) K9，防止 `/tmp` 另有硬链接的文件变 `nlink === 0` 逃逸计费）。审计只记一条 `rollback`，不逐条记文件事件（[audit.md](audit.md)）。

### 记账

与 [limits.md](limits.md) 的 `fsBytes`/`fsFiles` 共用同一本账（基础镜像与快照层下层不计）：

- 建检查点不增费；首次 COW 或删除被检查点持有的文件/节点时，旧字节与已删节点转入 `rootfs.retained`/`retainedFiles`（`box.usage().box.snapshotBytes`/`snapshotFiles`，`df`/`df -i` 计作已用），防“建→打点→删→再建”绕过上限，放不下即 `ENOSPC` 且原文件不变。
- 放掉或回滚时扫全部检查点（含导出在途 `passing`）与整棵 `rootfs`（含 `fs.orphans` 已删仍开文件，修 K9）重算并退还无人持有的字节与节点，耗时约同建点一次；回滚只会减少或持平总额，**不会因配额失败**。
- 导出期间冻结的 `local` 子目录若并发被改，COW 副本暂计 `localFs.retained`（算入 `fsBytes`，不计入 `snapshotBytes`），待全部并发导出结束后由 `letGo()` 退还。

### `local` 子目录

`local`（如 `node_modules`）是目录挂载里的内存 tmpfs（[local-dir.md](local-dir.md)），不进检查点是因为 `package.json`/锁文件在用户磁盘上、回滚改不动，单独退回 `local` 反而失配；导出带上它让新 box 挂回同目录时免重跑 `npm install`（锁文件变动由包管理器自行调和）：

- **永远导出当下态**：无论传哪个检查点 `id`，写入 `index.local` 的都是导出开始那一刻各根挂载 `ExtFs`（不含子目录 bind 挂载）下现有的 `local` 目录；导出期间 `freeze()` 冻结，并发写入先 COW 并在导出完退还。
- **按挂载路径接回、每棵只接一次**：路径按挂载时规范路径比对（去 `.`/`..`，不跟符号链接，换路径不接）；磁盘有同名目录在列出时接，磁盘没有在读或建父目录时接，文件惰性按需读且不计 `fsBytes`/`fsFiles`（至首改）；接过即消费，删掉再 `mkdir` 得空目录（适配 `npm ci`）。
- **未接走顺延与 `localVolume` 互斥**：未挂目录或 `local` 规则不匹配时，存下的树留在内核并在下次导出原样带入新层。配了 `localVolume` 的挂载（[volumes.md](volumes.md)“目录挂载的 local 子目录（`localVolume`）”）既不进快照导出也不接快照里的树（卷为唯一来源；未接走的照旧由下次导出带下去）。

## 格式与完整性

基础三段布局、256 KiB 分块与缓存总表见 [architecture.md](architecture.md#根文件系统镜像) 与 [隔离的源](architecture.md#隔离的源)“启动时读、同源 JS 写得到的东西”；构建与 CLI 校验见 [images.md](images.md#镜像的摘要)。本节记层格式、校验边界、缓存语义与代价。

- **版本 3、层键与兼容边界**：
  - 仅写版本 3：块表每块 `[存储长, 64 位小写 hex SHA-256]`（早期 50.6 MiB / 650 块演示镜像索引 71,602 → 91,824 B，每块多 ~31 B，改用 base64（~29 B）相比 hex 仅省 7%，故用十六进制与 `sha256sum` 统一；现行演示索引与 `DESKTOP_FIRST` 均落在首读 `HEAD_PROBE = 384 KiB` 内）；头 u32 存索引 SHA-256 前 4 字节（给定摘要时 `digest === sha` 已完整校验头+索引全字节，跳过冗余的 `indexCheck` 二次 SHA-256）。v1/v2（CRC-32）只读不写，CRC-32 代码仅留给旧缓存与 v0.1.0 快照；v0.1.0 box 读不了 v3（`unsupported version 3`）。
  - **层的判定与扩展键**：v3 索引有 `lower`（且必配等长 `lowerSha256`）即为层（v2 恒为层、v1 恒非层）；层项扩展五键：`w`（whiteout）、`q`（不透明目录）、`k`（保留下层属性目录）、`b`（下层引用）、`x`（分段引用，持久卷用，快照导出不写，见 [volumes.md](volumes.md)），索引另可含 `local`（各树独立硬链接键、禁层键）与 `warm`（启动预读，快照不写，见 [images.md](images.md)）。
  - **摘要与密码学前提**：摘要是头 + 存储形式索引的 SHA-256，从而连带钉住 `dataOffset`、每块 SHA-256 及层内 `lowerSha256`——只给 `snapshotSha256` 即钉住整条镜像栈。内核与导出走 `crypto.subtle.digest`（`mkimage` 用 `node:crypto`）：box 依赖的跨源隔离仅安全上下文可用，故凡能启动必有 `crypto.subtle`（Chromium 153 实测 `http://<非回环>` 上 COOP/COEP 失效，无 SAB 亦无 `crypto.subtle`）；SAB 视图先 `.slice()`。
- **结构核对与硬上限（K15、K16、K25 已修）**：挂载前验文件总长、索引校验和与全树——存储及解压索引均 ≤ 64 MiB、项数（含 `x` 段）与块表条数均 ≤ 500,000、深度 ≤ 2048、`chunkSize` ≤ 4 MiB；流式拉取 `inflate`（首片及 >32× 膨胀率按 1 KiB 拉取）在块到原始大小 + 1 B（`EIO`）或索引到 64 MiB + 1 B（`EINVAL`）时立即中止防解压炸弹（K16）；硬链接后续项严格只允许 `{n, i}` 两键，首项落在保留挂载点被跳过时后续项不铺（K25）；内核入口同步把关 `symlink` 目标 < 4096 B（`ENAMETOOLONG`）与 `mknod` 设备号取无符号低 32 位，防导出快照重挂 `EINVAL`（K15）。解码与拷贝按 6 ms 时间片让出宏任务。
- **给摘要 vs 没给摘要的校验、缓存与故障语义**：
  - **参数与版本检查顺序**：摘要须 64 位十六进制（大小写均可，余或无对应镜像在 `boot()` 起内核前即 `EINVAL`）。给 v1/v2 镜像传摘要时，**先比头+索引摘要（不符 `EIO`），匹配后再因块无 SHA-256 报 `EINVAL`**；钉定层的下层为 v1/v2 同报 `EINVAL`。挂 v3 层无论是否给层摘要，均验已挂下层实际摘要等于 `lowerSha256`（不符 `EINVAL`）；因此服务器上基础下层被换时，给了 `rootfsSha256` 在挂下层即报 `EIO`（带双摘要），只给 `snapshotSha256`（或未给下层摘要）则延至挂层时报 `EINVAL`。
  - **给了摘要**：首取验过后把裸头+索引存入 Cache API `/.h5box-image/pinned/<sha256>?<URL>`（**只认正文、无视响应头**，文件长取头内字段）。下次挂载先查它，重算 SHA-256 匹配即用、**不为头发请求**（非 frame 页 `boot()` 查到该键存在亦跳过预取；若被篡改/截断内核删之回源重取）。**暗坑**：服务器换镜像而摘要未换时，缓存启动不问服务器，到首次读块才以 `EIO: <url> changed on the server; reload`（长度变）或 `EIO: image chunk N is corrupt`（长度巧合相同）暴露。
  - **没给摘要**：头与索引**不进 Cache API**，每次 `fetch(…, { cache: 'no-cache' })` 重验（非 frame 页由 `boot()` 并行预取 206 交内核按同口径验；frame 模式不预取）；同源 JS 写不进 HTTP 缓存，故只防改本地缓存，**此时信的是服务器、钉不住服务器——服务器换镜像即跑新的**。Chromium 走 HTTP 缓存回 304 零字节；**Firefox 仅开区间 `bytes=0-` 走 HTTP 缓存、不缓存闭区间 `bytes=0-262143`（工作站 FF 155 实测，`2da3268` `run.mjs` 重载步 206 / 262,144 B），WebKit `NetworkCache` 不存 Range 响应（读源码推断，未实测）**，故二者未给摘要时每次启动均重下首读 256 KiB（正确性不受影响；给了摘要免此开销）。Cache API 仅存存储形式的块与空正文 `head?<URL>`（`X-Image-Id`，镜像换版时清旧块与旧 `pinned/`，被改只多删多读）。
  - **读块、重试与旧 CRC**：v3 块在缓存/前缀/源三条路均先验 SHA-256 再解压；缓存块不符静默丢弃重取（首块记 warn），源块不符那次读 `EIO: image chunk N is corrupt` 不崩 box。网络失败与 5xx/429/408 经 `HttpSource` 退避 100 / 300 / 1000 ms 重试 3 次（共约 1.4 s，`kernel.stopped` 提前中断）后报 `EIO`；ETag/总长变化、404、416 立即 `EIO`。旧 CRC-32 对 GF(2) 仿射，补 4 B 即可伪造（`tests/unit/image-forge.ts`），v1/v2 缓存块仍可被同源脚本替换。
  - **本源快照与剩余风险**：存在 OPFS/IDB 的导出快照（均按 `Blob.slice()` 按需读、不整份入内存）须传 `snapshotSha256` 且把摘要存在 box 源外（frame 模式下放嵌入页，非 frame 写进代码或服务端；内存检查点仅在内核 Worker 内存、同源 JS 碰不到，克隆用的不压缩导出亦只经内存 Blob 交接，均不需摘要；持久卷由清单防损坏而不防改存放处，不可用摘要钉死，见 [volumes.md](volumes.md)）。剩余项：同源脚本改 Cache `h5box-portal-clients` 理论上可在 SW 重启后把内核 Worker 请求导去某 box 端口，但客户端 id 随机、页面拿不到，给了摘要亦 `EIO`；另见下方 K26。
- **完整性与重验代价实测**（4 核容器，`tests/e2e/integrity-bench.mjs`）：
  - **SHA-256 vs 旧 CRC-32**（Chromium 153，3 次中位数范围；演示镜像 50.6 MiB / 650 块，大镜像 50 MiB / 200 块不可压缩）：启动到 shell 空缓存 `140–149` → `137–152`（无摘要）/ `128–149 ms`（有摘要），满缓存 `131–138` → `122–132` / `141–150 ms`（交替跑 `118–144` / `119–132 ms`）；读遍 50 MiB 空缓存 `681–711` → `667–743` / `670–771 ms`，满缓存 `321–334` → `313–350` / `324–359 ms`——全在轮间波动内。单块 256 KiB：Cr Worker `crypto.subtle` 0.17 ms（~1.5 GB/s，快于 JS CRC-32 0.21 ms）；Node 串行 0.28 / 并发 0.17 ms（CRC-32 0.29 ms）；90 KiB 索引 < 0.1 ms；200 MiB 导出估算增 0.1–0.2 s（未实测）。
  - **HTTP 缓存重验 vs Cache API vs 每次重下 256 KiB**（11-27 `da943bc0` 实测，**早于 11-30 `50c5537c` 的 `pinned/` 头缓存与非 frame 页面并行预取**；Chromium 158，54.2 MiB / 597 块 / 索引 99,576 B 代用镜像，2 轮交替中位数范围，每格为“没给摘要 / 给了摘要”；“每次重下”为原型 5 次中位数，同脚本改前依次 148/137、131/122、215/206 ms）：

| 启动到 shell | 改前（头在 Cache API） | 改后（11-27 HTTP 缓存重验） | 每次重下 256 KiB（FF/WK 模型） |
| --- | --- | --- | --- |
| 缓存空 / 缓存满 | 161–163 / 141–158；140–154 / 139–155 ms | 145–152 / 147–149；129–149 / 148–150 ms | 141 / 141；142 / 136 ms |
| 缓存满，40 ms / 10 Mbit/s | 207–218 / 210–218 ms | 194–217 / 203–211 ms | 422 / 418 ms |
| 缓存满时服务端发包（当时有无摘要均同） | 304，0 B | 304，0 B | 206，262,144 B |

该次 11-27 实测中，Chromium 满速与限速下均与改前分不出来（读 50 MiB 同：空缓存 586–647 → 532–631 ms，满缓存 305–316 → 289–319 ms）；**`50c5537c` 后现行差异**：给了摘要且缓存命中走 `pinned/` 零头请求（非 frame 页并跳过预取），未给摘要仍走 HTTP 重验（非 frame 页随 `boot()` 并行预取 206）。完全断网因 Worker 脚本 `no-cache` 约 2 ms 失败，仅镜像服务器断连现经 3 次重试约 1.4 s 后 `EIO`（加重试前实测约 50 ms）。

## 安全边界

- **导出层即明文敏感数据**：含根文件系统内全部私钥（`~/.ssh`）、令牌（`~/.npmrc`、`~/.git-credentials`、`.env`）、历史与数据库，**不加密**；“不在内”不是脱敏过滤器，不想带走的放挂载或 `/tmp`。
- **外部快照等同外部根文件系统**：可替换 `/bin` 与 `/etc/profile`，信任度同基础镜像；格式核对防坏索引伤内核，摘要只保证“与记摘要时同一份”，二者均不保证内容可信。
- **非安全擦除**：放掉检查点后旧缓冲等 GC 回收。
- **agent 与远程权限**：模型检查点默认关、只见自身（默认上限 `max = 10` 挤最旧、不可导出，见 [agent.md](agent.md)）；远程服务端只碰得到自己经 `snapshot.take` 建的 ID，对页面自建 ID 逐字答 `ENOENT: no snapshot <id>`（不暴露存在性），但 `snapshot.restore` 不受 `allow.read`/`allow.write` 限制（见 [agent-remote.md](agent-remote.md)）。全局 64 上限共用：模型或服务端占满后页面也建不了新的（页面可删任意一个）。

## 数字

测试与基准：`tests/unit/snapshot.test.ts`、`tests/unit/image.test.ts`、`tests/unit/security-sec-fsbytes.test.ts`、`tests/integration/snapshot.test.ts`、`tests/integration/security-sec-fsbytes.test.ts`、`tests/e2e/steps/82-snapshots.mjs`、`tests/e2e/steps/12-image-integrity.mjs`；基准夹具 `tests/e2e/snapshot-fixture.mjs`（演示镜像 + `/root/project` 300 源文件 ~2 MiB + `node_modules` 20,000 文件 200 MiB，deflate ~3.6:1，共 27,685 inode），Node `tests/integration/snapshot-bench.ts`、Chromium `tests/e2e/snapshot-bench.mjs`（4 核容器单次运行；Cr 内核堆为 GC 后 `Runtime.getHeapUsage`，浏览器为全部进程 `RssAnon + RssShmem`）：

| 操作 | Node | Chromium |
| --- | --- | --- |
| 准备（启动、解 tar、git 提交）/ 原 box 读遍 `node_modules` | 3.6 s（327 MiB，缓冲倍增约 1.6×）/ 3.5 s | 4.2–4.5 s（内核堆 320 MiB）/ 3.4–4.0 s |
| 建检查点：全新 / 无改 / 改 12 文件 | 32–43 ms（+7.4 MiB）/ 25–35 ms（0 新）/ 27–32 ms（17 条，+0.2 MiB） | 23–29 ms（两个共 +4.8 MiB）/ 26–33 ms / 11 ms（17 条） |
| 检查点后首次追加 64 MiB（COW）/ 再追加 | 72 / 27 ms | 61–77 / 10 ms |
| 回滚 12 文件 / 回滚重装 `node_modules` + git 分支 | 47–54 ms / 41 ms（42,943 处改动） | 32–57 ms / 27–32 ms（堆 325 MiB，重装份已放掉） |
| 导出：压缩 / 不压缩 | 3.3 s（60.9 MiB）/ 0.42–0.51 s（203 MiB） | 5.6 s（60.9 MiB，box 调用最慢 39 ms；内核线程压缩时 12.2 s）/ 0.48–0.66 s（203 MiB，两 Blob 仅多 52–63 MiB，大 Blob 落盘） |
| 从导出启动到 shell（压缩 / 不压缩） | 219 / 214 ms（挂层 ~0.1 s，+38 MiB） | 209–219 ms（新内核堆 33.5 MiB，浏览器 +47 不压缩 / +107 MiB 压缩） |
| 之后 `git status` / 读遍 `node_modules`（压缩 / 不压缩） | 210–240 ms / 6.9 / 4.9 s（+222 MiB） | 186–258 ms / 6.4–6.6 / 4.7–4.8 s（内核堆到 216 MiB） |
| 克隆（不压缩导出 + 启动）到 shell | 0.61–0.65 s | 0.75–0.76 s（新内核堆 33 MiB，浏览器 +188–206 MiB 含 Blob） |

## 已知限制与未做

- **整文件 COW 与全树扫描**：首改大文件须整份复制（64 MiB ~60 ms、内存暂翻倍至检查点释放，按块 COW 需改 memfs 结构）；建点与回滚均扫整棵树（~3 万 inode ~30 ms），不随改动量缩减。
- **导出压缩耗时与非链式层**：压缩导出慢约 7–10×（故克隆不压缩）；层只叠在基础镜像上，不支持链式叠加。
- **克隆未做零复制**：克隆间已读文件内容不共享。两条备选路（各估 1–2 天，待真实并行 agent 负载再定）：① 多 box 共用内核 Worker（共享缓冲区 + 现有 COW，~30–50 ms，代价是系统调用串行与消息路由改写，Node 几近现成）；② 内容入 SAB 切片共享（代价是视图不可交 `TextDecoder`/`WebAssembly.compile`/`Blob`，整块须等全部 box 不用才释放）。
- **`local` 边界**：不进检查点、导出按当下态、按挂载路径接回（换路径不接）、与 `localVolume` 互斥。
- **待修审查项（[security/kernel-review.md](security/kernel-review.md)）**：**K26**（`ChunkCache.get` 先整份 `arrayBuffer()` 入内存再验 SHA-256，且 32 块并发，同源脚本往 `/.h5box-image/<id>/<n>` 写超大项可致内核 Worker OOM，属 DoS 非篡改，清站点数据恢复）；**K27**（运行中 `mountImage` 未做 `keepMountPoints`，可能顶掉已有挂载点的上级目录，使后续写入误落内存且卸载 `EINVAL`）。
- **未实现**：远程协议 `snapshot.export`（层字节经 `DATA` 回传给服务器，再以 URL 启动）。
