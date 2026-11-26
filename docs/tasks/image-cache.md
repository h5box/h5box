# 任务书：没给摘要时，镜像缓存不能被同源页面换掉

> 2026-11-27 写，交给接手的人独立完成。做完后把结果并进 [snapshots.md](../snapshots.md)“格式与完整性”、
> [app-packages.md](../app-packages.md) 的安全一节与 [status.md](../status.md)，删掉这份文件。

## 目标

- 没给摘要时（`boot({ rootfs })` 不带 `rootfsSha256`，`mountImage(url)` 不带 `sha256`），能写这个源的 Cache Storage 的页面，
  不能再让以后在这个源上起的盒跑另一个镜像。
- 给了摘要时的行为不变。
- 缓存满时的启动尽量不变慢：多花多少要量出来。

## 现状

- `src/kernel/fs/image.ts` 的 `openImageUrl`：镜像的头与索引存在 Cache Storage（`h5box-images`，见 `src/kernel/service.ts`），带服务器的
  ETag 与 `X-Image-Id`。再开时只用 `If-None-Match` 问服务器，回 304 就用缓存里的头与索引。块也存在这个缓存里，用前按索引里的 SHA-256 核对。
- 没给摘要时，头里那 4 个字节只防损坏。能写缓存的人把头、索引、块一起换成另一个合法镜像、ETag 照旧，服务器回 304，盒就跑换进去的程序。
  snapshots.md“没给摘要时”写了这一点；`tests/e2e/steps/12-image-integrity.mjs` 的第一步和 `tests/unit/image.test.ts` 现在实测的就是它。
- 谁能写：frame 模式下，同一个 frame 源上的别的盒与盒里的页面共用这个源的存储与 SW（app-packages.md 的安全一节）。
- 给了摘要时已经安全：头与索引不论来自缓存还是服务器，都先算摘要再用；缓存里的对不上就丢掉重取。

## 先读

- `CLAUDE.md`、`AGENTS.md`。
- snapshots.md“格式与完整性”（含启动的数），app-packages.md 的安全一节。
- `src/kernel/fs/image.ts`（`openImageUrl`、`HttpSource.readIfChanged`、块的缓存），`src/kernel/service.ts` 的 `mountImage`。
- `tests/e2e/steps/12-image-integrity.mjs`、`tests/unit/image.test.ts` 的“images pinned by SHA-256”。

## 要做的

1. **定做法**。先做最小原型比较，再定；这是可逆的技术决定，自己定，写清理由。候选：
   - 甲：没给摘要时也不信缓存里的头与索引，每次从服务器读（一个 Range）；块照旧从缓存取，按新读到的索引逐块核对。
   - 乙：头与索引不放 Cache Storage，交给浏览器的 HTTP 缓存重验，页面写不进 HTTP 缓存；块照旧。三家浏览器怎样缓存 Range 请求要核对。
   - 别的也行，例如把第一次读到的头与索引的摘要记在盒的源写不到的地方（嵌入方一侧）。
   - 比较这几项：缓存满时启动多花多少（口径同 snapshots.md 的启动表）；断网时还能不能起（先量现在能不能）；实现有多复杂；
     盒的源上的 SW 被换掉时各自还剩什么风险。剩下的风险如实写进文档，不夸大。
2. **实现**：删掉不再需要的代码，不留两套。
3. **测试**：把“没给摘要时换掉缓存照样跑”的两处，改成“跑的是服务器上的镜像”；补需要的单元测试。给了摘要的用例照旧过。
4. **文档**：snapshots.md“格式与完整性”（没给摘要时的行为、启动的数）；app-packages.md 的安全一节；status.md 去掉这一项。

## 不做

- 盒里页面与控制面分源（另一件事）。
- 不改镜像格式（`.h5img` 版本 3）；给了摘要的路径只在共用代码时才动。

## 验收

1. `12-image-integrity` 第一步的情形：没给摘要时，换掉缓存以后起的盒跑服务器上的镜像；给了摘要时同前。
2. 本机的单元、集成全过；本机 Chromium 跑镜像相关的浏览器步骤（至少 `12-image-integrity`）全过。
3. 启动的数：缓存满、缓存空两种，与改之前并列。

## 交付

- **提交**：在自己的分支上，格式照 CLAUDE.md（中文 `type:说明`，下面每行 `- 描述`）。
- **门槛**：这次不连工作站。Firefox、WebKit 本机没有就不跑；工作站上的门槛（Node、Chromium、Firefox）由主会话跑，再合入。
- **回报**：选了哪种、为什么；数字；剩下的风险；没做的。

## 规矩

- 许可与隐私：不用 BrowserPod 的代码或资源；文档与提交里不写个人信息。
- 先减后增：改完的读法只留一条路径。
