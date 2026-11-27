# 包管理器兼容矩阵（pm 道）

> 2026-11-27，分支 `compat/npm-pm`。范围：npm（workspaces、`npm ci`、`npm exec`/`npx`、`npm create`、`npm link`/`pack`）、pnpm 10/11/12（workspace、硬链接与符号链接、`catalog:`、`dlx`/`pnpx`、`create`）、Yarn 1 Classic 与 Yarn 4 Berry（PnP、workspaces、linkers、PnP 下替身与 Vite 8 构建）、Corepack。

## 总结与测试环境

- **环境**：参考端为 Ubuntu 24.04 原生 Node `v22.23.5` / npm `12.2.2`；盒内为演示镜像 `demo/rootfs.h5img`（Node `v26.13.1` / npm `11.20.0`，`jsExecutables: true`，Node 宿主 `DirectBackend` 直连网络）。
- **结论**：主流程矩阵 **23/23 通过**（修复前 **11/23 通过、2/23 部分、10/23 失败**），另记 2 条边界场景（`pnpm@12.0.0–12.9.0` 归类为 `上游只发原生二进制`；`@pnpm/wasm` 遇 `NODE_EXTRA_CA_CERTS` 为上游 Wasm HTTP 客户端限制）。
- **C 侧问题**：本道未发现需要重编 C 程序或原生库才能修复的问题。
- **耗时**：修复后盒内相对原生 Node 约 **1.9×–6.5×**（`pnpm@12` 运行 `@pnpm/wasm` 含首次 Wasm 初始化与 npm/Vite 流程，较原生 Rust 二进制慢，但完整可用）。

## 兼容矩阵

状态记为修复后结果；“修复前”标出定位时最初的表现。“耗时”为同一套脚本在盒内与原生 Node 端到端实测（含冷缓存安装与首次替身下载）。

| # | 项目与版本 | 命令 / 步骤 | 修复前 | 修复后 | 盒里耗时 | 原生耗时 | 倍率 | 原因与归类 |
|---|---|---|---|---|--:|--:|--:|---|
| 1 | npm `11.20.0`（原生 `12.2.2`） | workspaces：`npm install`、`run --workspaces`、`run -w`、`exec -w`、`ls --workspaces`（含冲突版本 `is-number@6/7` 与 ESM `exports`） | 通过 | 通过 | 7.6 s | 3.5 s | 2.2× | — |
| 2 | npm `11.20.0` | `npm ci`（清删多余文件 + 锁文件失配报 `EUSAGE`） | 通过 | 通过 | 2.7 s | 1.0 s | 2.6× | — |
| 3 | npm `11.20.0` | `npm exec --yes cowsay@1.6.0` / `npx --yes --package=cowsay@1.6.0` | 通过 | 通过 | 7.7 s | 4.1 s | 1.9× | — |
| 4 | npm `11.20.0` | `npm create vite@9.4.0 app -- --template vanilla --no-interactive` | 通过 | 通过 | 2.8 s | 1.2 s | 2.4× | — |
| 5 | npm `11.20.0` | `npm create --yes astro@latest` / `next-app@latest` / `svelte@latest -- --help`（脚手架调用机制） | 通过 | 通过 | 13.5 s | 5.9 s | 2.3× | — |
| 6 | npm `11.20.0` | `npm link` + `npm pack` + 在另一项目 `npm link <pkg>` 并 `require` | 通过 | 通过 | 4.0 s | 1.7 s | 2.3× | — |
| 7 | pnpm `10.34.9`（纯 JS CJS） | `npm install -g pnpm@10.34.9` && `pnpm --version` | 通过 | 通过 | 8.1 s | 3.2 s | 2.6× | — |
| 8 | pnpm `10.34.9` | workspace（`workspace:*`）：`install`（默认 `auto` 硬链接 `nlink=2` + 符号链接）、`-r run`、`--filter`、`--frozen-lockfile`、`store status` | 部分 | 通过 | 18.0 s | 3.7 s | 4.9× | **运行时缺口**（已修）：`fs.copyFile` 原忽略 `COPYFILE_FICLONE_FORCE` 静默复制，导致 `auto` 误以为支持 reflink 而全量拷贝（`nlink=1`）；改为返回 `ENOTSUP` 后回落硬链接（`nlink=2`） |
| 9 | pnpm `11.29.0`（纯 JS ESM） | `npm install -g pnpm@11.29.0` && `pnpm --version` | 通过 | 通过 | 11.9 s | 3.0 s | 4.0× | — |
| 10 | pnpm `11.29.0` | workspace：`install`（默认 `auto` 硬链接 `nlink=2` + 符号链接）、`-r run`、`--filter`、`add --filter`、`--frozen-lockfile`、`dlx cowsay@1.6.0` | 部分 | 通过 | 52.2 s | 8.1 s | 6.5× | 同 #8（**运行时缺口**，已修）；注：pnpm 11+ 读取 `pnpm_config_registry` / `~/.config/pnpm/rc`，不读 `npm_config_registry` |
| 11 | pnpm `12.23.0`（`latest`，Rust 原生） | `npm install -g pnpm@12.23.0` && `pnpm --version` + `spawnSync('/usr/bin/pnpm', ['--version'])` | 失败 | 通过 | 14.3 s | 4.0 s | 3.6× | **缺替身 + 运行时缺口**（已修）：无 `linux-wasm32` 二进制，`install.js` 与 `bin/pnpm.mjs` 均为 ESM 且占位脚本无 `#!`；新增 ESM 替身钩子、替身表转交官方 `@pnpm/wasm@12.23.0`（MIT），及 `child_process.spawn` 无 shebang 文本脚本回退 `/bin/sh` |
| 12 | pnpm `12.23.0`（经 `@pnpm/wasm` 替身） | workspace（`catalog:` + `workspace:*`）：`install`（硬链接 `nlink=2` + 符号链接）、`-r run`、`--filter`、`add --filter`、`--frozen-lockfile`、`store status`/`prune` | 失败 | 通过 | 39.5 s | 1.4 s | 27.4× | 同 #11（已修）；含 `@pnpm/wasm` 自身 Wasm 启动与多次子命令开销 |
| 13 | pnpm `12.23.0`（经 `@pnpm/wasm` 替身） | `pnpx cowsay@1.6.0` + `pnpm create vite@9.4.0` + Vite 8 `pnpm run build` | 失败 | 通过 | 95.8 s | 3.8 s | 25.0× | 同 #11（已修）；`pnpx` 占位脚本转入 `pnpm dlx`，Vite 8 同时验证了 `lightningcss` 替身 |
| 14 | Yarn 1 `1.22.22` | `npm install -g yarn@1.22.22` && `yarn --version` | 通过 | 通过 | 4.9 s | 1.3 s | 3.8× | — |
| 15 | Yarn 1 `1.22.22` | workspaces：`yarn install`、`workspaces info`、`workspace @ws/b run`、`--frozen-lockfile` | 通过 | 通过 | 11.2 s | 2.0 s | 5.7× | — |
| 16 | Yarn 1 `1.22.22` | `yarn create vite app --template vanilla --no-interactive` + `yarn install` + `yarn build`（Vite 8） | 通过 | 通过 | 71.2 s | 12.3 s | 5.8× | 注：Yarn 1 的 `yarn create` 语法不接受 `@version`，不带版本号正常 |
| 17 | Yarn 1 `1.22.22` | `yarn set version stable`（升级至 `.yarn/releases/yarn-4.19.0.cjs`） && `yarn --version` | 通过 | 通过 | 11.9 s | 2.4 s | 5.0× | 若宿主环境对 GitHub 有私有代理 MITM，需 `--net-allow-private` + `NODE_EXTRA_CA_CERTS` |
| 18 | Yarn 4 `4.19.0`（`@yarnpkg/cli-dist`） | `npm install -g @yarnpkg/cli-dist@4.19.0` && `yarn --version` | 通过 | 通过 | 4.7 s | 1.5 s | 3.1× | — |
| 19 | Yarn 4 `4.19.0`（PnP） | `yarn init -2` + `"type": "module"` 项目装 `is-number`/`chalk`/`express@5.1.0`（`.pnp.cjs`/`.pnp.loader.mjs`/`.zip`）+ `--immutable` + CJS/ESM/`createRequire`/`require(esm)`/`import.meta.resolve`/`worker_threads` | 失败 | 通过 | 25.9 s | 7.9 s | 3.3× | **运行时缺口 + 宿主网络**（已修）：① `modules.ts` `nearestPackage` 未在 `/node_modules` 停下，导致 `.zip/node_modules/<pkg>` 误继承根项目 `"type": "module"`；② `DirectBackend` 单边缘 IP 并发打 `registry.yarnpkg.com` 触发 30 s SYN 超时，改为同族多地址轮转后稳定 2–4 s |
| 20 | Yarn 4 `4.19.0`（PnP） | workspaces（`workspace:*`）：`yarn install`、`workspaces foreach -A run`、`workspace @ws/b run` | 通过 | 通过 | 9.5 s | 2.1 s | 4.4× | — |
| 21 | Yarn 4 `4.19.0`（PnP） | `"type": "module"` 项目冷缓存替身（`esbuild`、`rollup`、`lightningcss`）+ **Vite 8 `yarn build`** | 失败 | 通过 | 43.5 s | 14.8 s | 2.9× | **运行时缺口 + 缺替身**（已修）：① 同 #19 `nearestPackage` 边界；② `standins.cjs` `ensure()` 继承了 Yarn PnP 的 `NODE_OPTIONS` 导致内嵌 npm 慢 15×/超时，改为清除 `NODE_OPTIONS`；③ PnP 替换 `Module._resolveFilename` 不查 `/usr/lib/node`，在 `FILES` 补 `lightningcss/node/index.js` 回落 |
| 22 | Yarn 4 `4.19.0`（dlx / create / linkers） | `yarn dlx cowsay@1.6.0`、`yarn create vite@9.4.0`、`nodeLinker: node-modules`、`nodeLinker: pnpm` | 失败（偶发） | 通过 | 14.3 s | 3.6 s | 3.9× | 修复前 `yarn dlx cowsay` 受同 #19 并发连接单 IP 限速影响偶发 30 s 超时；修复后稳定通过 |
| 23 | Corepack `0.36.0` | `enable`/`disable`、`packageManager` 自动切换（`yarn@1.22.22`、`yarn@4.19.0`、`pnpm@10.34.9`、`pnpm@11.29.0`、`pnpm@12.23.0` + `pnpx`）、`use`、`pack`、`hydrate` + `COREPACK_ENABLE_NETWORK=0` 离线运行 | 失败 | 通过 | 53.1 s | 14.1 s | 3.8× | **运行时缺口 + 缺替身**（已修）：① `crypto.ts` `Hash` 在流 `_flush()` 后二次 `digest()` 抛 `Hash#digest() has already been called`，缓存首次摘要对齐 Node `Hash::HashDigest`；② `pnpm@12.23.0` 经 Corepack 缓存路径（无 `/node_modules/`）命中新 ESM 替身转交 `@pnpm/wasm` |
| — | pnpm `12.0.0–12.9.0`（边界） | `npm install -g pnpm@12.0.0` && `pnpm --version` | 失败 | 失败（明确报错） | — | — | — | **上游只发原生二进制**：上游自 `12.9.1` 才发布 `@pnpm/wasm`，之前 12.x 版本无 Wasm 构建，替身以 `H5BOX_STANDIN_UNAVAILABLE`（404）明确提示 |
| — | `@pnpm/wasm` `12.23.0`（边界） | 设 `NODE_EXTRA_CA_CERTS=<path>` 时运行 `pnpm install` / `pnpm dlx` | 失败 | 失败（上游限制） | — | — | — | **上游限制**：`@pnpm/wasm`（面向 WebContainers 编译的 Rust/Wasm）主动拒绝自定义 TLS 根证书（`Custom TLS trust roots is unavailable in WebContainers`）；不设 `NODE_EXTRA_CA_CERTS` 时通过 |

## 修复清单与救回的项目

按救回面从大到小排列：

1. **Node 加密 `Hash`/`Hmac` 绑定缓存已结束的摘要**（`src/nodejs/bindings/crypto.ts`，`运行时缺口`）
   - 根因：Corepack 下载校验时将响应流 pipe 进 `crypto.createHash()`（流结束 `_flush()` 调句柄 `digest()`），随后再调 `hash.digest('hex')`；原绑定直接二次调用 `@noble/hashes` 的 `digest()` 抛出 `Hash#digest() has already been called`。Node 源码 `Hash::HashDigest` 专门缓存首份摘要以支持该用法。
   - 救回：**Corepack 0.36.0** 全流程，以及经 Corepack 激活的 **Yarn 1 / Yarn 4 / pnpm 10–12**。

2. **Node 模块 `nearestPackage` 在 `/node_modules` 边界停止遍历**（`src/nodejs/bindings/modules.ts`，`运行时缺口`）
   - 根因：`nearestPackage` 原仅跳过 `node_modules/package.json` 却继续向上查找，导致 Yarn 4 PnP `.yarn/cache/*.zip/node_modules/<pkg>/`（原始内核 syscall 无法读入 `.zip` 内 `package.json`）及无 `package.json` 的包在 `"type": "module"` 根项目下被误判为 ESM，触发 `ERR_REQUIRE_CYCLE_MODULE` 或空导出。Node `node_modules.cc` `TraverseParent` 遇 `node_modules` 立即终止遍历。
   - 救回：**Yarn 4 PnP** 下所有 `"type": "module"` 项目（含 **Vite 8**、`esbuild`、`rollup` 等 CJS 包加载）。

3. **Node `fs.copyFile` 支持 `COPYFILE_FICLONE_FORCE` 返回 `ENOTSUP`**（`src/nodejs/bindings/fs.ts`，`运行时缺口`）
   - 根因：`copyFile` 原忽略 `COPYFILE_FICLONE_FORCE`（4）直接全量拷贝，导致 pnpm 10/11 默认 `auto` 导入模式探针误判文件系统支持 CoW reflink，退化为整包字节复制（`nlink = 1`）。改为先校验源存在、`COPYFILE_EXCL`（`EEXIST`）与目标父目录存在（`ENOENT`），再返回 `UV_ENOTSUP`。
   - 救回：**pnpm 10 / 11** 默认 `auto` 模式的硬链接存储去重（`nlink = 2`）。

4. **Node `child_process.spawn` 对无 shebang 文本脚本回退 `/bin/sh`**（`src/nodejs/bindings/process.ts`，`运行时缺口`）
   - 根因：pnpm 12 的占位可执行文件（`pnpm`/`pn`/`pnpx`/`pnx`）刻意不写 `#!`，依赖 POSIX shell 或 glibc `execvp(3)` 遇 `ENOEXEC` 回退 `/bin/sh`。原 `spawn()` 直接返回 `ENOEXEC`。改为对前 256 字节无控制字符/`0x7f` 的文本脚本重试 `/bin/sh`，ELF 等原生二进制仍返 `ENOEXEC`。
   - 救回：**pnpm 12** 占位脚本被 Node `child_process.spawn`/`spawnSync`（非 shell 模式）直接调用。

5. **ESM 替身钩子 + 替身表补齐（共用文件 `src/nodejs/standins.cjs` 单独提交）**（`src/nodejs/bindings/modules.ts`、`src/nodejs/bindings/esm.ts`、`src/nodejs/standins.cjs`，`运行时缺口` + `缺替身`）
   - 运行时：`standinFileKey` 先查 `/node_modules/`，未命中时对 `FILES` 键后缀核对同根 `package.json` 的 `name`（覆盖 Corepack 缓存目录）；`ModuleWrap` 构造时对 `file:` URL 调 `standins.esm(key, filename)` 替换源码。
   - 替身表：
     - `ensure()` 清除子进程 `NODE_OPTIONS`，避免 Yarn PnP 的 `--require .pnp.cjs --import .pnp.loader.mjs` 拖慢或破坏内嵌 npm；
     - `FILES['lightningcss/node/index.js']` 在 PnP 不查 `/usr/lib/node` 时回落到 `lightningcss-wasm/wasm-node.cjs`（完整导出 `transform`/`bundle`/`Features`/`browserslistToTargets`/`composeVisitors`）；
     - `FILES['pnpm/install.js']` 与 `FILES['pnpm/bin/pnpm.mjs']` 按 `native-binary.mjs` 识别 pnpm 12+，自动安装官方 MIT 许可的 `@pnpm/wasm@<version>` 并转入 `dist/pnpm.mjs`，pnpm 10/11 原样执行。
   - 救回：**pnpm 12（latest）**（npm 全局/本地安装、`pnpm`/`pnpx`、Corepack `packageManager: pnpm@12.x`）与 **Yarn 4 PnP** 冷缓存替身及 **Vite 8 构建**。

6. **Node 宿主 `DirectBackend` 多地址同族轮转**（共用文件 `src/node/net.ts` 单独提交）
   - 根因：`DirectBackend.destination()` 原固定返回 `allowed[0]`；Yarn 4 并发拉包（如 `yarn add express@5.1.0`）瞬间向 `registry.yarnpkg.com` 单个 Cloudflare 边缘 IPv4 发 25–32 个 TLS 握手，易触发 SYN 丢包并卡满 30 s 超时报 `ERR_SOCKET_CLOSED_BEFORE_CONNECTION`。改为在首选地址族的策略放行地址间轮转。
   - 救回：**Yarn 4**（及高并发包管理器）在 `--net direct` 下拉取多依赖项目时的连接稳定性。

## C 侧问题、上游原生二进制与已知限制

- **C 侧问题清单**：无。
- **上游只发原生二进制**：
  - `pnpm@12.0.0–12.9.0`：上游自 `12.9.1` 起发布 `@pnpm/wasm`，此前的 12.x 版本没有 Wasm 构建，首次运行时以 `H5BOX_STANDIN_UNAVAILABLE` 明确报错。
- **已知限制 / 边界**：
  - `@pnpm/wasm` 不支持 `NODE_EXTRA_CA_CERTS`（见矩阵末行）；需要自签代理 CA 的内网环境可改用纯 JS 的 `pnpm@11.x` 或 `npm`/`yarn`。
  - Yarn 4 PnP 下 `.pnp.cjs` 替换了 `Module._resolveFilename` 而不查 `/usr/lib/node`：`FILES` 与 `EXECUTABLES` 替身（`esbuild`、`rollup`、`lightningcss`、`better-sqlite3`、`@swc/core`、`sass-embedded`）在 PnP 下均可用，其余仅挂在 `PACKAGES` 表的原生包（如 `oxc-parser`、`@parcel/watcher`）在 PnP 下需切 `nodeLinker: node-modules` / `pnpm` 或在 `FILES` 补入口。
  - Yarn 4.19.0 默认 `npmMinimalAgeGate`（1 天）会隔离无 `time` 字段的本地简易 registry 包；离线测试 registry 需在 `.yarnrc.yml` 设 `npmMinimalAgeGate: 0`。

## 离线回归夹具与测试

- 夹具：`tests/fixtures/pm/`（`pnpm@11.29.0`、`yarn@1.22.22`、`@yarnpkg/cli-dist@4.19.0`、`corepack@0.36.0`、`create-vite@9.4.0`、`lightningcss@1.33.0`、`rollup@4.68.4`、`chalk@5.4.1`、`is-number@7.0.0`、`is-odd@3.0.1`、`picocolors@1.1.1`）与 `tests/fixtures/pm-wasm/`（`pnpm@12.23.0`、`@pnpm/wasm@12.23.0`），仅提交 `package.json` 与 `package-lock.json`，由 `node tools/nodejs/fetch-fixtures.mjs` 自动发现。
- 集成测试：`tests/integration/nodejs-pm.test.ts`（经 `node-apps.ts` 盒内 `REGISTRY` 全离线运行，缺程序或夹具时跳过并写明原因），覆盖 4 项运行时原语、npm workspaces/`ci`/`create`、pnpm 11/12 替身与离线报错、Yarn 1/4 PnP + linkers + 冷缓存替身、Corepack 切换与 `pack`/`hydrate`。
- 单元测试：`tests/unit/netpolicy.test.ts` 补充 `DirectBackend.destination()` 同族地址轮转测试。
