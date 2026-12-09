# 任务验收报告：AArch64 `libEGL.so.1` / `libGLESv2.so.2` 接现有 `/dev/gpu`（`arm64-gles`）

- 分支：`task/arm64-gles`（基线 `origin/main` `f76040a`）
- 结论：全部目标与验收项完成；无阻塞、无待决提问（无需 `questions.md`）。

---

## 1. 改动清单与提交拆分

共 4 个代码/测试提交（另加本报告提交），严格遵循“不改 `src/gpu/` 渲染逻辑、不改 `src/arm64/core/`、不改 `tests/programs/bin/gles-ring.wasm`、不改 `AGENTS.md`/`NOTICE`/`docs/status.md`/`docs/testing.md`、不入库 `.so` 与第三方二进制”的边界约束：

| 提交 | 说明 | 改动文件 |
| --- | --- | --- |
| `d25ee1a` | `fix:校验 AArch64 的 /dev/gpu ioctl 64 位地址与参数`（**独立提交**，便于与 `task/arm64-vulkan` 干净合并） | `src/arm64/syscalls.ts`、`src/kernel/gpu.ts`、`tests/unit/arm64-syscalls.test.ts`、`tests/unit/gpu.test.ts` |
| `df1dcd8` | `feat:适配 tools/toolchain/gles 支持 AArch64 LP64 与共享库可见性` | `tools/toolchain/gles/ring.c`、`h5ring.h`、`h5gl.h`、`gles2.c`、`egl.c` |
| `4533021` | `feat:新增 AArch64 libEGL/libGLESv2 交叉编译脚本 build-gles-arm64.sh` | `tools/toolchain/build-gles-arm64.sh` |
| `b3db5da` | `test:补充 AArch64 GLES/EGL Node 与浏览器端到端验收测试` | `tests/integration/arm64.test.ts`、`tests/e2e/steps/97-display-arm64-gl.mjs` |

### 体积硬红线核对（`pack-dist`）

`src/gpu/gles.ts`、`src/gpu/session.ts`、`src/gpu/worker.ts` **0 改动**；`dist/gpu.worker.js` 字节完全不变。

| 版本 | `release/h5box-dist-0.9.0.tar.gz` 字节数 | 增量 | SHA-256 |
| --- | ---: | ---: | --- |
| 基线（`origin/main` `f76040a`） | `2,266,085` | — | — |
| 仅 Commit 1 后（`d25ee1a`） | `2,266,275` | `+190 B` | — |
| 全部提交后（`b3db5da`） | `2,266,372` | `+287 B` (+0.013%) | `204427cad4b3d98b3fb003c51b4bbcfa89776a0e983e1a63aaf0f55e676a51db` |

增补字节全部来自 Commit 1 在 `src/arm64/syscalls.ts` 与 `src/kernel/gpu.ts` 加入的 `/dev/gpu` 64 位 `ioctl` 守卫逻辑。

---

## 2. 第 1 步：64 位（LP64）源码审计逐项结论

`tools/toolchain/gles/` 全部文件按 AArch64 LP64（`sizeof(void*) == sizeof(long) == sizeof(size_t) == sizeof(intptr_t) == 8`）逐条排查，且 WALI 32 位路径（`#ifdef __wasm__`、`UINTPTR_MAX == UINT32_MAX`）代码语义与环格式 100% 保持不变：

| 审计项 | 位置 | LP64 影响与处理结论 |
| --- | --- | --- |
| futex 睡眠与唤醒 | `ring.c` (`wake`, `h5_sleep_on`) | 原先 `wake()` 用 `__builtin_wasm_memory_atomic_notify`、`h5_sleep_on()` 用 WALI 专属 `wali.SYS_futex` import。`#ifndef __wasm__` 下改为标准 `syscall(SYS_futex, p, FUTEX_WAKE_PRIVATE, 1, NULL, NULL, 0)` 与 `syscall(SYS_futex, p, FUTEX_WAIT_PRIVATE, seen, &t, NULL, 0)`，并保存/恢复 `errno` 防止污染调用方（Linux 64 位 `struct timespec` 由内核 `arm64/syscalls.ts` 的 `futex` 转换）。 |
| 命令环地址与 `h5_begin` / `put_data` / `h5_offset_cmd` | `ring.c` | `get_ring()` 在 `UINTPTR_MAX > UINT32_MAX` 时显式校验 `(uintptr_t)mem <= UINT32_MAX`；`h5_begin()` 在计算 32 位 `words` 前校验 `bytes <= r->size && bytes <= (size_t)H5_RING_MAX_WORDS * 4` 防止 `size_t` 截断回绕；`put_data()` 与 `h5_offset_cmd()` 校验 64 位指针/偏移/长度不超过 `UINT32_MAX`。 |
| `glShaderSource` | `gles2.c` | `const GLchar *const *string` 在 C 层按本地 `const GLchar *`（8 字节指针）逐项解引用并计算总长、拼接后以扁平字节流走 `h5_data_cmd()` 写入环，无指针数组直传环的问题。 |
| `glVertexAttribPointer` / `glVertexAttribIPointer` | `gles2.c` | 绑定 VBO 时 `pointer` 为缓冲区偏移，未绑 VBO 时为客户端内存地址；增加 `bad_off((uintptr_t)pointer)`（绑 VBO 时上限 `INT32_MAX`）与 `bad_ptr(pointer)`（客户端数组时上限 `UINT32_MAX`）校验，避免静默截断为低 32 位。 |
| `glDrawElements` / `glDrawElementsInstanced` / `glDrawRangeElements` | `gles2.c` (`draw_elements`) | 绑 EBO 时校验 `bad_off((uintptr_t)indices)`，客户端索引数组时校验 `bad_ptr(indices)` 与总字节数 `bad_len(bytes)`。 |
| `glReadPixels` | `gles2.c` | 绑 `GL_PIXEL_PACK_BUFFER` 时校验 `bad_off((uintptr_t)data)`；客户端读回时校验 `bad_ptr(data)` 与 `bad_len(bytes)`；写回指针按 32 位地址传入 GPU Worker，经 `src/gpu/gles.ts` 在客体 4 GiB 内线性内存写入。 |
| `glTexImage2D` / `glTexSubImage2D` / `glTexImage3D` / `glTexSubImage3D` / `glCompressedTex*` | `gles2.c` (`pixels_cmd`, `glCompressedTex*`) | 像素解包缓冲区模式校验 `bad_off` + `bad_len`，客户端指针模式校验 `bad_ptr` + `bad_len`；大纹理（如 `gles2-demo` 的 256 KiB 棋盘格纹理）以 32 位指针跨环零拷贝供 GPU Worker 读取。 |
| `glBufferData` / `glBufferSubData` / `glBindBufferRange` | `gles2.c` | `GLsizeiptr` / `GLintptr` 在 LP64 为 64 位有符号整数；增加 `bad_off` / `bad_len` / `bad_ptr` 校验，负值或超界按 OpenGL ES 规范置 `GL_INVALID_VALUE`。 |
| `glMapBufferRange` / `glFlushMappedBufferRange` / `glUnmapBuffer` | `gles2.c` | 增加 `bad_off((uintptr_t)offset)`、`bad_off((uintptr_t)length)` 守卫；映射副本在客体堆上分配（`< 2^32`），`glUnmapBuffer`/`glFlushMappedBufferRange` 通过 `glBufferSubData` 回写，已在 `gles3-check` `mapped` 项实测通过。 |
| `GLsync` (`glFenceSync` / `glClientWaitSync` / `glWaitSync` / `glDeleteSync` / `glIsSync` / `glGetSynciv`) | `gles2.c` (`sync_name`) | `sync_name()` 在 64 位下若 `(uintptr_t)sync > UINT32_MAX` 返回 `UINT32_MAX`（无效句柄）而非截断别名低 32 位有效句柄，防止高 32 位垃圾值误命中有效同步对象。 |
| 查询类指针写入 | `gles2.c` (`glGetProgramiv`, `glGetShaderiv`, `text`, `active`, `glGetAttachedShaders`, `glGetShaderPrecisionFormat`, `get`) | 全部补齐 `bad_ptr` 校验，写回前拒绝高 32 位非零指针。 |
| `wl_egl_window` 与 `EGLNativeWindowType` | `egl.c` | AArch64 LP64 下 `sizeof(EGLNativeWindowType)` 无论是否定义 `-DWL_EGL_PLATFORM` 均为 8 字节，与 `sizeof(struct wl_egl_window *)` 完全一致（`_Static_assert` 通过），未改版发行版二进制 ABI 天然兼容；`wayland-egl-backend.h`（v3）结构体布局逐字段一致（64 字节）；`resize_callback` 已通过 `gles2-demo --resize` 实测三阶段全匹配。 |
| `EGLAttrib` 属性表 | `egl.c` | `EGLAttrib` 为 `intptr_t`（8 字节）；`eglGetSyncAttrib` 写入完整 64 位 `*value`，`eglGetPlatformDisplay`/`eglCreatePlatformWindowSurface`/`eglCreateSync` 不对 `EGLAttrib *` 做 32 位指针强转或截断。 |
| `wl_proxy_get_display` | `egl.c:477` | `wl_proxy_get_display()` 自 Wayland 1.23 起引入；增加 `#if WAYLAND_VERSION_MAJOR > 1 || (WAYLAND_VERSION_MAJOR == 1 && WAYLAND_VERSION_MINOR >= 23)` 守卫，WALI 与 Alpine v3.22（Wayland 1.23.1）完全不变，同时让 Debian 12 bookworm（Wayland 1.21.0）无未定义符号且零警告编译通过。 |
| 环 32 位 word 对齐与 `src/gpu/gles.ts` | `commands.h`, `ring.c`, `src/gpu/gles.ts` | 环命令头、参数、`h5_data_cmd` 内联与指针流严格按 32 位 word 对齐；h5box AArch64 客体地址空间全部位于 `[0x10000, 2^32)`，与 `src/gpu/gles.ts` 二进制协议 100% 兼容，**无需改动 `src/gpu/` 任何一行**。 |

---

## 3. 共享库拆分、符号可见性与单环架构选型

### 选型与依赖关系

- **`libGLESv2.so.2`**（`SONAME: libGLESv2.so.2`，软链 `libGLESv2.so`）：
  - 包含 `ring.o + gles2.o`；
  - `DT_NEEDED`：仅 `libc.musl-aarch64.so.1`（musl）或 `libc.so.6` + `ld-linux-aarch64.so.1`（glibc）；
  - 导出全部 **262** 个 `gl*` 符号（覆盖 Khronos `GLES3/gl3.h` 全部 **246/246** 必需入口 + 16 个扩展入口）以及**仅 13 个**供 `libEGL.so.1` 使用的内部胶水符号：`h5_connect`、`h5_begin`、`h5_end`、`h5_wait`、`h5_flush`、`h5_ring_id`、`h5_pos`、`h5_wait_tail`、`h5_current`（TLS）、`h5_gl_init`、`h5_gl_current`、`h5_gl_free`、`h5_gl_changes`。
- **`libEGL.so.1`**（`SONAME: libEGL.so.1`，软链 `libEGL.so`）：
  - 包含 `egl.o + procs.o + h5box-gpu-v1-protocol.o`；
  - `DT_NEEDED`：`libGLESv2.so.2`、`libwayland-client.so.0` + libc；
  - 导出全部 **46** 个 `egl*` 符号（覆盖 Khronos `EGL/egl.h` 全部 **44/44** EGL 1.5 入口 + `eglGetPlatformDisplayEXT` / `eglCreatePlatformWindowSurfaceEXT`）；
  - **不包含任何 `ring.o` 或 `gles2.o` 副本**，13 个 `h5_*` 符号全部为 `U`（未定义，运行时解析自 `libGLESv2.so.2`）。

### 可见性控制与单环保证

1. 编译阶段使用 `-fvisibility=hidden -DH5_SHARED`，并通过 `-DGL_APICALL=__attribute__((visibility("default"))) -DEGLAPI=__attribute__((visibility("default")))` 与 `H5_API` 宏仅将公开 API 与跨库胶水标为 default 可见性；其余内部符号（`h5_puts`、`h5_error`、`h5_connect_as`、`h5_data_cmd`、Wayland 协议表等）默认隐藏。
2. 链接阶段叠加 `--version-script`（`libGLESv2.map` / `libEGL.map`）与 `-Wl,-z,defs -Wl,--no-undefined` 双重把关，构建脚本自动用 `nm -D` 和 `readelf -d` 校验无泄漏符号、无缺失入口。
3. 进程内无论程序直接链接 `-lEGL -lGLESv2`，还是像 `eglinfo` / SDL2 / SDL3 那样只链 `libEGL.so.1` 或调用 `dlopen("libEGL.so.1", RTLD_LAZY | RTLD_LOCAL)` 再用 `eglGetProcAddress` 取 `gl*` 与 `egl*`，动态链接器都只加载一份 `libGLESv2.so.2`，从而保证**进程内单 `/dev/gpu` 连接、每线程单环**。跨库 `_Thread_local h5_current` 通过 `R_AARCH64_TLSDESC` 重定位在 musl 与 glibc 下均经 `dlopen-egl-check` 实测渲染并读回精确像素 `64,128,191,255`。

---

## 4. 第 2 步：交叉编译脚本与产物清单（`SHA256SUMS`）

脚本：`tools/toolchain/build-gles-arm64.sh [--libc musl|glibc] [out-dir]`
- 不依赖工作站 `sc3` 镜像：在普通 Linux 上使用 `clang + ld.lld`（musl）或 `aarch64-linux-gnu-gcc`（glibc）与 `wayland-scanner`，自动拉取并按 SHA-256 校验与 `build-gles.sh` 同提交的 Khronos 头文件及 Alpine v3.22 / Debian 12 sysroot；编译全程 `-O2 -fPIC -mno-outline-atomics -Wall -Wextra -Werror` 零警告。
- **musl 与 glibc 差异**：
  1. Alpine v3.22 使用 `wayland 1.23.1`（具备 `wl_proxy_get_display`）；Debian 12 bookworm 使用 `wayland 1.21.0`（无此符号，由 `egl.c` 版本宏守卫兼容，普通传入 `wl_display` 的 Wayland 程序完全一致）。
  2. glibc 产物符号版本需求上限为 `GLIBC_2.34`（`libGLESv2.so.2`）与 `GLIBC_2.17`（`libEGL.so.1`），兼容 Debian 12（`glibc 2.36`）及更新版本；Debian 的 `libwayland-client.so.0` 仍声明 `DT_NEEDED: libpthread.so.0`，盒内运行时需随 `libc6` 一起放入 `libpthread.so.0` 兼容桩。
  3. 需传入 `-mno-outline-atomics`，避免无 `libgcc`/compiler-rt 独立链接时引入 `__aarch64_ldadd4_*` / `__aarch64_cas4_*` 外联原子辅助符号；生成的 ARMv8.0 LL/SC 指令可被 h5box 的 AArch64 解释器与 JIT 直接执行。

### 产物路径、大小与 `SHA256SUMS`（本地位于 gitignored 的 `demo/apps/arm64-gles/`，未提交进仓库）

#### Alpine v3.22 musl（`demo/apps/arm64-gles/musl/`）

| 文件 | 大小（字节） | SHA-256 | 导出统计 |
| --- | ---: | --- | --- |
| `lib/libGLESv2.so.2` | `95,808` | `ff95d892f5014cde518136fa62195bad487aed09ecf1c0c0282e6fb7171c2b4d` | 262 `gl*` (GLES 3.0 246/246) + 13 `h5_*` |
| `lib/libEGL.so.1` | `77,672` | `1b6dc1d4a29c3de2bac6eb16ebf29cc075b52ef0f20de1dd163bc668f16610dd` | 46 `egl*` (EGL 1.5 44/44) |
| `bin/gles2-demo` | `34,816` | `c555039c2025db91997c1b0e1400eafd68dfb9157e03536cc7ad8bf68a4834b3` | 动态链接自检夹具 |
| `bin/gles3-check` | `34,584` | `3cbb5dab2d666f7b1cf526d19ff81523aa3c1d1e9e38d4eb362c6036d50e4c09` | 动态链接自检夹具 |

#### Debian 12 bookworm glibc（`demo/apps/arm64-gles/glibc/`）

| 文件 | 大小（字节） | SHA-256 | 导出统计 |
| --- | ---: | --- | --- |
| `lib/libGLESv2.so.2` | `149,528` | `ff83eb829cb4cce271264d79ba47d172a0c9a58b6e8a903d70ab137d5b64407f` | 262 `gl*` (GLES 3.0 246/246) + 13 `h5_*` |
| `lib/libEGL.so.1` | `153,112` | `a9eb395a9300c75ac6249f54c3d121b51414c54454cb260b9ba162a280243a30` | 46 `egl*` (EGL 1.5 44/44) |
| `bin/gles2-demo` | `76,920` | `c537954d927f6a47938580a96266b727e084861e3a578d5601ffa25e144d285e` | 动态链接自检夹具 |
| `bin/gles3-check` | `76,288` | `4f9ea70e2cecdb91db0d5ca4dd7038ebd7ad742bc7de3794a94f919bde00d4e6` | 动态链接自检夹具 |

---

## 5. 发行版原装 AArch64 包 `DT_NEEDED` 实查与运行记录

### 5.1 `DT_NEEDED` 实查

均**不直接依赖 `libGLdispatch.so.0`**（Alpine Mesa 未启用 libglvnd；Debian 应用只依赖 `libEGL.so.1` / `libGLESv2.so.2`）：

| 发行版与包 | 二进制 / 库 | `DT_NEEDED` | 说明 |
| --- | --- | --- | --- |
| Alpine v3.22 `mesa-utils-9.0.0-r6.apk` | `/usr/bin/eglinfo` | `libEGL.so.1`, `libc.musl-aarch64.so.1` | 全部 `gl*` 通过 `eglGetProcAddress` 动态获取；**已实测通过** |
| Alpine v3.22 `weston-clients-14.0.2-r1.apk` | `/usr/bin/weston-simple-egl` | `libwayland-client.so.0`, `libEGL.so.1`, `libwayland-egl.so.1`, `libGLESv2.so.2`, `libwayland-cursor.so.0`, `libc.musl-aarch64.so.1` | 纯 `xdg_wm_base`，无 `libdecor`；**已实测上屏、动画、resize、退出全过** |
| Alpine v3.22 `mesa-demos-9.0.0-r6.apk` | `/usr/bin/es2gears_wayland` | `libGLESv2.so.2`, `libwayland-egl.so.1`, `libwayland-client.so.0`, `libxkbcommon.so.0`, `libEGL.so.1`, `libdecor-0.so.0`, `libc.musl-aarch64.so.1` | Alpine `mesa-demos 9.0` 引入 `libdecor-0`（间接拉入 cairo/pango/glib/dbus），未再单独拉整套装饰库，同源程序改由 Debian 12 无 `libdecor` 版实测 |
| Alpine v3.22 `sdl2-2.32.8-r0.apk` / `sdl3-3.2.16-r0.apk` | `libSDL2-2.0.so.0` / `libSDL3.so.0` | `libc.musl-aarch64.so.1` | 运行时 `dlopen` `libwayland-client.so.0`、`libwayland-egl.so.1`、`libEGL.so.1`、`libGLESv2.so.2`（`dlopen` 路径已通过独立 `dlopen-egl-check` 实测） |
| Debian 12 `mesa-utils-bin_8.5.0-1_arm64.deb` | `/usr/bin/eglinfo.aarch64-linux-gnu` | `libEGL.so.1`, `libc.so.6`, `ld-linux-aarch64.so.1` | **已实测通过** |
| Debian 12 `mesa-utils-bin_8.5.0-1_arm64.deb` | `/usr/bin/es2gears_wayland.aarch64-linux-gnu` | `libGLESv2.so.2`, `libm.so.6`, `libwayland-egl.so.1`, `libwayland-client.so.0`, `libEGL.so.1`, `libc.so.6`, `ld-linux-aarch64.so.1` | 纯 `xdg_wm_base`，无 `libdecor`；**已实测上屏、齿轮转动、退出全过** |

### 5.2 未改版发行版程序真浏览器实测结果（Chromium 159 & Firefox 159）

- **Alpine `eglinfo`**：Wayland 与 Surfaceless 两个平台均成功初始化并输出 `EGL vendor string: h5box`、`EGL version string: 1.5 h5box`、`OpenGL ES profile version: OpenGL ES 3.0 (WebGL 2.0 (OpenGL ES 3.0 Chromium); h5box)` 与全部 6 个 EGLConfig，退出码 0，GPU Worker 干净退出。
- **Alpine `weston-simple-egl`**：映射 `250×250` Wayland 窗口，`box.display.screenshot()` 校验 `nonBlack=62500/62500`、`buckets=263`（非黑屏、彩色旋转三角形），连续截屏确认动画帧变化；`box.display.update(id, { width: 400, height: 300 })` resize 后更新为 `400×300`（`nonBlack=120000/120000`、`buckets=259`）；`box.display.close(id)` 后退出码 0，GPU Worker 关闭事件触发、无残留。
- **Debian 12 `es2gears_wayland` & `eglinfo`**：`eglinfo` 输出 `EGL vendor string: h5box` 退出码 0；`es2gears_wayland` 映射 `300×300` 窗口，截图 `nonBlack=90000/90000`、`buckets=39`，连续截屏确认齿轮旋转帧变化；关闭后退出码 0，GPU Worker 干净退出。

---

## 6. 全部验收命令与原样关键输出

### 6.1 构建、类型检查、体积与代码生成校验

```text
$ npm run build && npx tsc --noEmit && node scripts/pack-dist.mjs
npm notice run 'tsc' --noEmit
demo rootfs: 139 entries, 1263 KiB in a 335 KiB image, sha256 6694c5df9683a8bbda84fff6a0580e5f54f95bb69279ed877524ba862f8b8a6b
release/h5box-dist-0.9.0.tar.gz: 72 files, 2266372 bytes, sha256 204427cad4b3d98b3fb003c51b4bbcfa89776a0e983e1a63aaf0f55e676a51db

$ node tools/gen-gles.mjs --check
(exit 0)
```

### 6.2 交叉编译复现（musl + glibc）

```text
$ tools/toolchain/build-gles-arm64.sh --libc musl demo/apps/arm64-gles/musl
arm64-musl: libGLESv2.so.2 (95808 B), libEGL.so.1 (77672 B), gles2-demo (34816 B), gles3-check (34584 B), 3 s

$ tools/toolchain/build-gles-arm64.sh --libc glibc demo/apps/arm64-gles/glibc
arm64-glibc: libGLESv2.so.2 (149528 B), libEGL.so.1 (153112 B), gles2-demo (76920 B), gles3-check (76288 B), 6 s
```

### 6.3 单元测试与 `npm run regress -- --plan`

```text
$ node --test tests/unit/arm64-*.test.ts tests/unit/gpu.test.ts tests/unit/wall-clock.test.ts
# pass 502 / fail 0 (均在 Commit 1 及最终改动后通过，含新增 /dev/gpu ioctl 低地址/高 32 位/越界守卫单测)

$ npm run regress -- --plan
plan: affected, 12 changed path(s) since origin/main
  tools/toolchain/build-gles-arm64.sh: runs nothing (rule toolchain)
  tools/toolchain/gles/{egl.c,gles2.c,h5gl.h,ring.c}: runs nothing (rule toolchain)
  typecheck: all
  unit: 14 file(s)
  integration: 119 file(s)
  e2e:chromium: all
  e2e:firefox: all
  e2e-noapps:chromium: 1 step file(s): 97-display-arm64-gl.mjs
```

- 跑完 `regress --plan` 命中的全部 14 个单元测试：**313 passed, 1 failed**。唯一的 1 项失败是 `tests/unit/regress.test.ts` 中 `origin/main` 既有项：
  `'.github/workflows/arm64-order.yml'` 未登记在 `scripts/regress-plan.ts`（`origin/main` 提交 `1a987c0` 引入；因任务书禁止改动 `.github/`，本分支未越界修改）。本分支新增与改动的所有文件在 `regress.test.ts`、`wall-clock.test.ts`、`webgpu.test.ts`、`gpu.test.ts`、`arm64-*.test.ts` 中均 100% 通过。

### 6.4 Node 集成测试（WALI 回归 + AArch64 无 GPU 干净失败）

```text
$ node --test tests/integration/gles-ring.test.ts
# tests 5 / pass 5 / fail 0

$ node --test tests/integration/display*.test.ts
(pass, 无 fail；需 demo/apps 第三方程序的套件按预期跳过)

$ node --test tests/integration/arm64.test.ts (新增无 GPU 套件节选)
ok 16 - AArch64 EGL/GLES without GPU (musl): eglInitialize fails cleanly without hanging
  ok 1 - gles2-demo --pbuffer returns EGL_NOT_INITIALIZED (0x3001) and exits 3
  ok 2 - gles3-check returns EGL_NOT_INITIALIZED (0x3001) and exits 3
  ok 3 - unmodified distro eglinfo queries client extensions and handles eglInitialize failure cleanly
  ok 4 - dlopen("libEGL.so.1") + eglGetProcAddress resolves egl* and gl* and reports EGL_NOT_INITIALIZED cleanly
ok 17 - AArch64 EGL/GLES without GPU (glibc): eglInitialize fails cleanly without hanging
  ok 1 - gles2-demo --pbuffer returns EGL_NOT_INITIALIZED (0x3001) and exits 3
  ok 2 - gles3-check returns EGL_NOT_INITIALIZED (0x3001) and exits 3
  ok 3 - unmodified distro eglinfo queries client extensions and handles eglInitialize failure cleanly
  ok 4 - dlopen("libEGL.so.1") + eglGetProcAddress resolves egl* and gl* and reports EGL_NOT_INITIALIZED cleanly
```

- **既有基线环境现象说明**：在本云端 VM（Node `v22.23.5`）上，`tests/integration/arm64.test.ts` 原有的 `threads churn`（interpreted/translated 两项）返回 `signal: 11`。已通过临时 detached worktree 切回未改动的 `origin/main`（`f76040a`）复测确认：`origin/main churn: { status: 11, code: null, signal: 11, stdout: '', stderr: '' }`，与本分支无关；本分支 `arm64.test.ts` 其余 87 项全部通过。

### 6.5 真浏览器端到端验收（Chromium 159 / Firefox 159 / WebKit 27.2 / 无 `demo/apps`）

```text
$ NODE_PATH=/tmp/pw/node_modules STEP_FILES=97-display-arm64-gl.mjs node tests/e2e/run.mjs
chromium 159.0.8154.6
ok   page is cross-origin isolated and boots (550 ms)
  arm64 gles2-demo: glReadPixels=255,255,255,255 screenshot corner=0,64,128,255 center=255,246,213,255
ok   arm64 musl gles2-demo: multi-frame rendering, glReadPixels, screenshot() pixel match, key, resize, GPU worker exit (1626 ms)
ok   arm64 musl gles2-demo --resize: wl_egl_window resize_callback without eglMakeCurrent (1109 ms)
  arm64 musl gles3-check:
    gl OpenGL ES 3.0 (WebGL 2.0 (OpenGL ES 3.0 Chromium); h5box)
    ok samplers / textures3d / pixel-buffers / mapped / fences / queries / feedback / blocks / integers / local / vertex-arrays / binaries
    local glGetIntegerv 9.66 us, asked 301.50 us, glGetError 4.72 us
    vertex-arrays 1.829 us each at first, 1.097 us at the end (1 of 4)
    checks 12 failed 0
ok   arm64 musl gles3-check: all 12 OpenGL ES 3.0 checks pass on WebGL 2 (1671 ms)
  arm64 musl dlopen-egl-check: dlopen-ok egl=1.5 pixel=64,128,191,255 err=0x0 version=OpenGL ES 3.0 (WebGL 2.0 (OpenGL ES 3.0 Chromium); h5box)
ok   arm64 musl dlopen("libEGL.so.1") + eglGetProcAddress: single connection and per-thread ring across DSOs (885 ms)
  arm64 Alpine eglinfo: vendor=h5box, OpenGL ES profile version: OpenGL ES 3.0 (WebGL 2.0 (OpenGL ES 3.0 Chromium); h5box)
ok   arm64 unmodified Alpine eglinfo: reports h5box EGL 1.5 and OpenGL ES 3.0 via eglGetProcAddress (999 ms)
  arm64 Alpine weston-simple-egl (250x250): nonBlack=62500/62500 buckets=263
  arm64 Alpine weston-simple-egl resized (400x300): nonBlack=120000/120000 buckets=259
ok   arm64 unmodified Alpine weston-simple-egl: maps 250x250 Wayland+GLES window, renders, resizes, exits cleanly (1850 ms)
  arm64 Debian es2gears_wayland (300x300): nonBlack=90000/90000 buckets=39
ok   arm64 Debian 12 glibc: gles3-check, dlopen, unmodified eglinfo and es2gears_wayland render, resize and exit cleanly (3046 ms)
  5x SIGKILL passed; 6th gles2-demo rendered cleanly (corner=0,64,128,255, center=255,249,228,255)
ok   arm64 musl 5x consecutive SIGKILL: GPU worker exits each time, zero leak, 6th process renders normally (2119 ms)
ok   the process worker script is downloaded once per boot, not once per process (0 ms)
ok   no errors were logged to the browser console (0 ms)
chromium 159.0.8154.6: 11 passed, 0 failed, 26 skipped
```

补充跨浏览器与回归验证：
- **Firefox 159.0**（`BROWSER=firefox STEP_FILES=97-display-arm64-gl.mjs`）：**11 passed, 0 failed**，0 控制台错误（全部 musl / glibc / `weston-simple-egl` / `es2gears_wayland` / `gles3-check` / `dlopen` / 5× `SIGKILL` 均全过）。
- **WebKit 27.2**（`BROWSER=webkit STEP_FILES=97-display-arm64-gl.mjs`）：**4 passed, 0 failed**，确认无 Worker WebGL 2 时干净返回 `no-gpu 0x3001` 退出 3。
- **既有 AArch64 浏览器回归**（`STEP_FILES=52-arm64.mjs`）：**6 passed, 0 failed**。
- **无 `demo/apps` 回归**（移走 `demo/apps/arm64-gles` 跑 `STEP_FILES=97-display-arm64-gl.mjs`）：**3 passed, 0 failed**，按预期干净跳过。

---

## 7. 与并行分支 `task/arm64-vulkan` 的协同说明

1. **`/dev/gpu` 64 位 `ioctl` 守卫已独立拆分为 Commit 1（`d25ee1a`）**：
   - 仅改 `src/arm64/syscalls.ts`、`src/kernel/gpu.ts` 及对应两处单测，可直接 cherry-pick 或先合入 `main` 供 `task/arm64-vulkan` rebase，避免冲突。
   - `GPU_IOC_RING`（`0x4802`）已纳入 `IOCTL_POINTERS` 并在 `converted.ioctl` 校验 `[0x10000, mem.size - 64]` 与 `u32` 上界；`GPU_IOC_CONNECT`（`0x4801`）已拒绝高 32 位非零的 API 值；`GpuSession.ring()` 对 `descriptor.abi === 'arm64'` 强制 `0x10000` 下界。若 `task/arm64-vulkan` 新增 `GPU_API_VULKAN` 或扩展 `ioctl`，可沿用 `GPU_IOC_CONNECT` 整型参数校验与 `IOCTL_POINTERS` 指针守卫模式。
2. **AArch64 命令环复用**：
   - `tools/toolchain/gles/ring.c` 的 Linux `SYS_futex`（`FUTEX_WAIT_PRIVATE` / `FUTEX_WAKE_PRIVATE`）与 LP64 指针/长度截断保护已打通并经 Chromium/Firefox 实测（含高频 `gles3-check`、`weston-simple-egl`、`es2gears_wayland`、5× `SIGKILL`）。若 Vulkan ICD 共用 `ring.c` + `h5_connect_as()`，只需按需在版本脚本中决定是否暴露 `h5_connect_as` 或将其直接编入 Vulkan ICD 共享库。
   - 交叉编译经验：AArch64 动态库构建需带 `-mno-outline-atomics`，避免无 `libgcc` 的 musl 独立链接引入外联原子辅助符号。

---

## 8. 建议主会话合入时增补的文档文字

（本分支未修改 `AGENTS.md`、`docs/status.md`、`docs/testing.md`，以下片段供合入时酌情落盘。）

- **`docs/status.md`**（AArch64 节或 GPU/GUI 节）：
  > AArch64 共享库 `libEGL.so.1` 与 `libGLESv2.so.2`（`tools/toolchain/build-gles-arm64.sh`，支持 Alpine musl 与 Debian 12 glibc）将未改版的发行版 AArch64 Wayland + OpenGL ES 程序接入现有 `/dev/gpu` 命令环 → GPU Worker（WebGL 2）→ `h5box_gpu_v1` 零回读上屏并支持 `box.display.screenshot()`；已通过 Chromium 159 / Firefox 159 实测 `gles2-demo`、`gles3-check`（12/12）、`dlopen("libEGL.so.1")`、Alpine `eglinfo`/`weston-simple-egl`、Debian `eglinfo`/`es2gears_wayland` 与连续 5 次 `SIGKILL` 回收。

- **`docs/testing.md`**（浏览器步骤说明）：
  > `tests/e2e/steps/97-display-arm64-gl.mjs` 验收 AArch64 `libEGL.so.1` / `libGLESv2.so.2` 经 `/dev/gpu` 上屏、OpenGL ES 3.0、未改版发行版 Wayland+GLES 程序及连续 `SIGKILL` 清理；当 `demo/apps/arm64-gles/runtime-musl` 不存在时自动跳过（`e2e-noapps` 安全）。

- **`AGENTS.md`**（`tools/toolchain/` 条目）：
  > `tools/toolchain/build-gles-arm64.sh` 可在普通 Linux 上独立编出 AArch64 `libEGL.so.1` / `libGLESv2.so.2`（`--libc musl|glibc`）。
