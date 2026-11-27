# Node.js 测试兼容结果：fs 道（fs / path / readline / url）

> 对应任务书：`docs/tasks/compat-node-tests.md`（fs 道）。
> 测试版本：Node.js v26.13.1 `test/parallel`，默认参数（2 路并行、30 秒超时、1 GiB 堆上限、BusyBox 根文件系统），宿主 Node v22.23.5（V8 12.4）。
> 另有 3 个 `fs` 超大内存测试（`test-fs-readfile.js`、`test-fs-promises-file-handle-readFile.js`、`test-fs-readfilesync-utf8-sizes.js`）在运行器 `TOO_BIG` 名单中未跑。

## 前后通过率

### 正式 `.js` 测试（`node tools/nodejs/run-node-tests.mjs --areas fs,path,readline,url`）

| 领域 | 改前 通过/失败/跳过 | 改前通过率 | 改后 通过/失败/跳过 | 改后通过率 | 救回 |
| --- | --- | --- | --- | --- | --- |
| fs | 227 / 37 / 14 | 86% | 250 / 14 / 14 | 95% | +23 |
| path | 16 / 0 / 1 | 100% | 16 / 0 / 1 | 100% | 0 |
| readline | 21 / 0 / 0 | 100% | 21 / 0 / 0 | 100% | 0 |
| url | 13 / 2 / 0 | 87% | 15 / 0 / 0 | 100% | +2 |
| 合计 | 277 / 39 / 15 | 88% | 302 / 14 / 15 | 96% | +25 |

通过率按实际运行数（不含跳过）计算。改后无回退（0 个原通过用例转失败）。

### 补充 `.mjs` 测试（同参数临时运行 `test-fs-*.mjs` 与 `test-readline-*.mjs`，`path`/`url` 无 `.mjs`）

| 领域 | 改前 通过/失败/跳过 | 改前通过率 | 改后 通过/失败/跳过 | 改后通过率 | 救回 |
| --- | --- | --- | --- | --- | --- |
| fs (`.mjs`) | 39 / 63 / 2 | 38% | 96 / 6 / 2 | 94% | +57 |
| readline (`.mjs`) | 1 / 0 / 0 | 100% | 1 / 0 / 0 | 100% | 0 |
| 合计 (`.mjs`) | 40 / 63 / 2 | 39% | 97 / 6 / 2 | 94% | +57 |

## 失败分类计数

### 正式 `.js` 测试（改前 39 → 改后 14）

| 分类 | 改前 | 改后 | 说明 |
| --- | --- | --- | --- |
| 运行时缺口 | 24 | 0 | 全部修清（其中 `test-fs-promises.js` 原失败于 `access` mode 校验，修后推进至宿主 V8 栈帧格式差异，改后计入测试宿主） |
| 内核缺口 | 4 | 2 | 修掉 2 处（`/proc` 创建报 `ENOENT`、已删除目录创建报 `ENOENT`）；剩余 2 处为设计边界（`/proc/self/maps`、非 UTF-8 文件名） |
| 测试宿主 | 5 | 6 | 5 个为宿主 V8 12.4 缺 `using` 语法；1 个（`test-fs-promises.js`）为宿主 V8 12.4 异步栈帧 `Function.rejects` 与 v26 期望 `assert.rejects` 不一致 |
| 不支持且不打算 | 5 | 5 | `v8.queryObjects`、`--expose-gc`（2）、`--expose_externalize_string`、`--permission` 权限模型 |
| 测试不适用 | 1 | 1 | `test-fs-rmSync-special-char-additional-error.js` 依赖非 root 拒绝 `0o555` 目录删除 |
| C 侧 | 0 | 0 | 无 |

### 补充 `.mjs` 测试（改前 63 → 改后 6）

| 分类 | 改前 | 改后 | 说明 |
| --- | --- | --- | --- |
| 运行时缺口（本道 `fs`） | 57 | 0 | `fs.cp` / `fs.cpSync` 与 `COPYFILE_FICLONE_FORCE` 全部修清 |
| 运行时缺口（别道 `module`/`misc`） | 5 | 5 | `esm.ts` 的 CJS 命名导出提取未识别 `../common/watch.js` 的 `skipIfNoWatch` |
| 不支持且不打算 | 1 | 1 | `test-fs-glob-no-follow-symlink-globstar.mjs` 子进程测 `--permission` 权限模型 |
| 其余类别 | 0 | 0 | 无 |

## 本道修复与救回明细

1. **内核 `src/kernel/fs/procfs.ts`**（独立内核提交）：`ProcDir` 覆写 `create`/`mkdir`/`mknod`/`symlink`/`link` 返回 `ENOENT`（对齐 Linux），配合 `mkdirp` 防死循环救回 `test-fs-mkdir-recursive-enoent.js`（+1 `.js`）。
2. **内核 `src/kernel/fs/memfs.ts`**（独立内核提交）：`MemDir.add`/`made`/`rename` 在目录 `nlink === 0` 时返回 `ENOENT`（对齐 Linux），救回 `test-fs-mkdir.js`（+1 `.js`）。
3. **Node `fs` 基础绑定与循环**（`src/nodejs/bindings/fs.ts`、`index.ts`、`loop.ts`）：`constants` null 原型、`access`/`copyFile` 校验与 `COPYFILE_FICLONE_FORCE` (`ENOTSUP`)、`copyFile` 报错带 `dest`、`scandir` syscall、`FSReqCallback` 延迟执行/`cancel()`/`async_hooks`/无值 1 参回调、`statfs` 8 字段（补 `frsize`）、`mkdirp` 对已有文件报 `EEXIST`、空写跳过 `write(2)` 与非空写满、`SIGXFSZ` 默认忽略、`ReadFileJob` 按 512 KiB 交回 `FileHandle`、`WriteFileJob` 构造时快照缓冲字节；救回 13 个 `.js`（`test-fs-close.js`、`test-fs-constants.js`、`test-fs-copyfile.js`、`test-fs-error-messages.js`、`test-fs-negative-zero.js`、`test-fs-promises-file-handle-{aggregate,close,op}-errors.js`、`test-fs-promises-file-handle-sync.js`、`test-fs-stat-abort-test.js`、`test-fs-stat-cancel-inflight.js`、`test-fs-statfs.js`、`test-fs-write-sigxfsz.js`）并推进 `test-fs-promises.js` 越过原失败点，另救回 2 个 `.mjs`（`COPYFILE_FICLONE_FORCE` 相关）。
4. **`readdirRecursive`、`StatWatcher` 与活跃句柄追踪**（`src/nodejs/bindings/fs.ts`、`stream.ts`、`core.ts`、`loop.ts`）：广度优先且跟随目录符号链接的四元组 `[names, types, counts, dirs]`、`uv_fs_poll` 状态机（首轮异步、初始 `ENOENT` 与增删变化、忽略 `atime`）、`Loop`/`HandleWrap` 活跃句柄表与 `process.getActiveResourcesInfo()`；救回 6 个 `.js`（`test-fs-readdir-recursive-tree.js`、`test-fs-readdir-types.js`、`test-fs-readdir-types-symlinks.js`、`test-fs-watchfile.js`、`test-fs-watchfile-bigint.js`、`test-fs-watch-recursive-linux-directory-watchers.js`）。
5. **文件型 `Blob`**（`src/nodejs/bindings/blob.ts`、`index.ts`）：实现 `createBlobFromFilePath` 与文件片段读取（`slice`、按块 `pread`、`size/mtime/ctime/ino` 变更检测报 `NotReadableError`）；救回 `test-fs-openAsBlobSync.js`（+1 `.js`）。
6. **`fs.cpSync` 与 `fs.cp` 绑定**（`src/nodejs/bindings/fs.ts`）：实现 `cpSyncCheckPaths`、`cpSyncOverrideFile`、`cpSyncCopyDir` 与异步 `CpDirJob`；救回 `test-fs-cp-sync-dereference.js`（+1 `.js`）与 55 个 `.mjs`（`test-fs-cp-*` 实跑 88/88 通过、1 跳过）。
7. **`url.pathToFileURL` 与 `isInsideNodeModules`**（`src/nodejs/bindings/url.ts`、`core.ts`）：补齐 Windows UNC 主机名校验/终结符/忽略字符与 WHATWG 路径百分号编码；`isInsideNodeModules` 临时抬升 `stackTraceLimit` 且不把 `h5box:` 绑定帧计入 `frameLimit`；救回 `test-url-pathtofileurl.js` 与 `test-url-parse-deprecation.js`（+2 `.js`，`url` 达 100%）。

8. **合入时**（主会话审查）：定时器绑定的 `getLibuvNow` 先更新循环时间（照 `Environment::GetNowUint64()`；原来一轮里晚设的定时器按旧时间提前到点，慢一些的机器上 `test-readline-interface.js`、`test-readline-promises-interface.js` 因 crlfDelay 败）；文件型 Blob 的变更检测只比大小与 mtime（与 node 的 FdEntry 一致，chmod 不算）。

## 剩余失败清单（逐条）

### 正式 `.js` 剩余 13 条

> 11-27 CPython fs 道合入时：内核按 PEP 383 保留非 UTF-8 的名字，fs 绑定的 Buffer 路径与 buffer/ucs2 名字按原字节，
> `test-fs-readdir-ucs2.js` 由败转过；四个领域复跑 `.js` 303/13/15，无回退。

| 测试 | 原因 | 分类 |
| --- | --- | --- |
| `parallel/test-fs-existssync-memleak-longpath.js` | 调用 `v8.queryObjects()`（`_queryObjects is not a function`） | 不支持且不打算 |
| `parallel/test-fs-filehandle.js` | 依赖 `--expose-gc` 触发终结器警告，且用到 `RegExp.escape`（宿主 V8 12.4 亦无） | 不支持且不打算 |
| `parallel/test-fs-promises-file-handle-dispose.js` | 宿主 Node 22（V8 12.4）不支持 `using` 声明语法（`Unexpected identifier 'openHandle'`） | 测试宿主 |
| `parallel/test-fs-promises-file-handle-writer.js` | 宿主 Node 22（V8 12.4）不支持 `using` 声明语法（`Unexpected identifier 'fh'`） | 测试宿主 |
| `parallel/test-fs-promises-readfile-buffer-option.js` | 宿主 Node 22（V8 12.4）不支持 `using` 声明语法（`Unexpected identifier 'handle'`） | 测试宿主 |
| `parallel/test-fs-promises.js` | 宿主 Node 22（V8 12.4）异步栈帧为 `at async Function.rejects`，测试断言 `/at async assert\.rejects/`（放宽该正则后整文件通过） | 测试宿主 |
| `parallel/test-fs-read-empty-buffer.js` | 宿主 Node 22（V8 12.4）不支持 `using` 声明语法（`Unexpected identifier 'filehandle'`） | 测试宿主 |
| `parallel/test-fs-read-offset-null.js` | 宿主 Node 22（V8 12.4）不支持 `using` 声明语法（`Unexpected identifier 'filehandle'`） | 测试宿主 |
| `parallel/test-fs-readdir-recursive-permission.js` | 依赖 `--permission --allow-fs-read=...` 权限模型拒绝访问（`permission` 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-fs-readfile-one-roundtrip.js` | 断言 `/proc/self/maps` 长度 > 4096；盒内 JS/Wasm 进程无 ELF VMA 映射，`/proc/self/maps` 返回空串（其余分块/中止/`async_hooks` 用例均通过） | 内核缺口 |
| `parallel/test-fs-rmSync-special-char-additional-error.js` | `chmod(dir, 0o555)` 后断言 `rmSync` 报 `EACCES` 且未跳过 root；盒内为 uid 0，按 Linux 语义成功删除导致 `finally` 内 `chmod` 报 `ENOENT` | 测试不适用 |
| `parallel/test-fs-write-reuse-callback.js` | 依赖 `--expose-gc`（`globalThis.gc is not a function`） | 不支持且不打算 |
| `parallel/test-fs-write.js` | 依赖 `--expose_externalize_string` 验证 V8 字符串外部化 | 不支持且不打算 |

### 补充 `.mjs` 剩余 6 条

| 测试 | 原因 | 分类 |
| --- | --- | --- |
| `parallel/test-fs-glob-no-follow-symlink-globstar.mjs` | 子进程测 `--permission --allow-fs-read=...` 拒绝越权读取（非权限模型的 `glob`/`globSync` 断言均通过） | 不支持且不打算 |
| `parallel/test-fs-promises-watch-ignore-function.mjs` | 加载 `../common/watch.js` 报缺命名导出 `skipIfNoWatch`（`esm.ts` 的 CJS 导出扫描未覆盖） | 运行时缺口（别道：`module`/`misc`） |
| `parallel/test-fs-promises-watch-ignore-glob.mjs` | 同上，加载 `../common/watch.js` 报缺命名导出 `skipIfNoWatch` | 运行时缺口（别道：`module`/`misc`） |
| `parallel/test-fs-promises-watch-ignore-invalid.mjs` | 同上，加载 `../common/watch.js` 报缺命名导出 `skipIfNoWatch` | 运行时缺口（别道：`module`/`misc`） |
| `parallel/test-fs-promises-watch-ignore-mixed.mjs` | 同上，加载 `../common/watch.js` 报缺命名导出 `skipIfNoWatch` | 运行时缺口（别道：`module`/`misc`） |
| `parallel/test-fs-promises-watch-ignore-regexp.mjs` | 同上，加载 `../common/watch.js` 报缺命名导出 `skipIfNoWatch` | 运行时缺口（别道：`module`/`misc`） |

### 测试集之外的差别

- `copyFile` 带 `COPYFILE_FICLONE_FORCE`（npm 负载 pm 道审查时对照原生 Node）：libuv 先开源文件、再建目标（`EXCL` 时报 `EEXIST`、
  目标父目录不存在报 `ENOENT`），FICLONE 失败才报 `ENOTSUP`，并删掉目标（已有的目标也会被截断后删掉）。盒里核对源文件后直接报
  `ENOTSUP`：目标已存在或父目录不存在时报的错不同，已有的目标保留。没有负载依赖这两点，要不要照做待定。

## C 侧问题

无（本道全部测试未发现需重编 C 程序、原生库或 BusyBox 才能修复的问题）。

## 建议 `misc` 道对 `tools/nodejs/run-node-tests.mjs` 的改动

- 将 `'fs'` 与 `'readline'` 加入 `MJS_AREAS`（目前仅含 `'sqlite'`）：v26.13.1 的 `test-fs-cp-*`（89 个）、`test-fs-glob-*`、`test-fs-promises-watch-ignore-*` 等共 104 个 `fs` 测试与 1 个 `readline` 测试均为 `.mjs`；纳入后可覆盖这些用例（当前 `fs` `.mjs` 96/6/2 = 94%，`readline` `.mjs` 1/0/0 = 100%；`path` 与 `url` 目前无 `.mjs` 测试）。
- `misc` 道修 `src/nodejs/bindings/esm.ts` / `modules.ts` 对 `test/common/watch.js` 的多行 `module.exports = { ... }` 命名导出提取后，剩余 5 个 `test-fs-promises-watch-ignore-*.mjs` 可继续验证。
