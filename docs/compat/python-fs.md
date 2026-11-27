# CPython 3.14.10 测试集兼容报告：fs 道

> 对应任务书：[docs/tasks/compat-python-tests.md](../tasks/compat-python-tests.md)（`fs` 道）。
> 测试环境：Node.js v22.23.5、2 vCPU / 7.8 GiB RAM、`h5box-apps-0.5.0.tar.gz`（CPython 3.14.10，`[Clang 23.1.4]`，`wasm32-linux-muslwali`）。

## 一、获取与挂载 `Lib/test` 的做法（供后续各道复用）

### 1. 程序包核实

解开 v0.5.0 release 附件 `h5box-apps-0.5.0.tar.gz` 到 `demo/apps/` 并执行 `npm run build` 后，在盒内核实：

```sh
node bin/h5box.mjs --rootfs demo/rootfs.h5img sh -c 'python3 -VV; python3 -c "import test.support"'
```

- 解释器版本：`Python 3.14.10 (main, Oct 25 2026, 17:12:00) [Clang 23.1.4 (https://github.com/llvm/llvm-project ...)] on linux`。
- `import test.support` 报 `ModuleNotFoundError: No module named 'test'`：程序包内的 `python3-lib.tar.gz` 按 `tools/toolchain/build-python.sh` 的 `--disable-test-modules` 构建，**不含 `test` 包与 `_testcapi` 等测试扩展**。

### 2. 下载与核对同版本 `Lib/test`（放盒外，不入库）

CPython 3.14.10 源码包遵循 **PSF License Version 2**（见压缩包内 `LICENSE`），不得提交进本仓库，统一解在仓库外目录（例如 `/tmp/h5box-py/`）：

```sh
mkdir -p /tmp/h5box-py/out
curl -fL https://www.python.org/ftp/python/3.14.10/Python-3.14.10.tar.xz \
  -o /tmp/h5box-py/Python-3.14.10.tar.xz

# 校验和与 tools/toolchain/build-python.sh 中钉住的一致
echo "de414a57119abef52784d8993e341d53aed635fc2b05c2607d9f98a2c5b72032  /tmp/h5box-py/Python-3.14.10.tar.xz" | sha256sum -c -

# 只解出 LICENSE 与 Lib/test（1,666 个文件，38 MiB，0 个符号链接，含 13 个可执行夹具）
tar -xJf /tmp/h5box-py/Python-3.14.10.tar.xz -C /tmp/h5box-py \
  Python-3.14.10/LICENSE Python-3.14.10/Lib/test
```

### 3. 放进盒里：统一用 `--copy`，不要用 `--mount ...:ro`

实测对比（单跑 `test_stat`）：

| 方式 | `test_stat` 总耗时 | 文件模式与可执行位 | `.pyc` 缓存 |
| --- | ---: | --- | --- |
| `--copy /tmp/h5box-py/Python-3.14.10/Lib/test:/usr/lib/python3.14/test` | **5.4 s** | 完整保留（如 `archivetestdata/*` 13 个可执行文件） | memfs 可写，`-j2` 多进程复用 `.pyc` |
| `--mount /tmp/h5box-py/Python-3.14.10/Lib/test:/usr/lib/python3.14/test:ro` | 18.1 s | 外部挂载不保留原执行位/链接覆盖 | 只读无法写 `.pyc`，每次重编译 |

结果输出目录仍用 `--mount /tmp/h5box-py/out:/out`，使 junit XML 与日志直接落盒外。

### 4. 常用运行命令与注意事项

```sh
# 1) 列出盒内全部 538 个测试模块，按道筛出清单
node bin/h5box.mjs --rootfs demo/rootfs.h5img \
  --copy /tmp/h5box-py/Python-3.14.10/Lib/test:/usr/lib/python3.14/test \
  --mount /tmp/h5box-py/out:/out \
  sh -c 'python3 -m test --list-tests > /out/all-tests.txt'

# 2) 按清单 2 路并行跑整条道（注意控制内存与 2 核调度，--timeout 建议 300~600）
node bin/h5box.mjs --rootfs demo/rootfs.h5img \
  --copy /tmp/h5box-py/Python-3.14.10/Lib/test:/usr/lib/python3.14/test \
  --mount /tmp/h5box-py/out:/out \
  sh -c 'python3 -m test -j2 --timeout 300 --junit-xml /out/<道>.xml --fromfile /out/<道>-list.txt'

# 3) 单个模块详细复现（-j1）
node bin/h5box.mjs --rootfs demo/rootfs.h5img \
  --copy /tmp/h5box-py/Python-3.14.10/Lib/test:/usr/lib/python3.14/test \
  sh -c 'python3 -m test -v test_os -m "*pattern*"'
```

使用 `-j2` 时的注意点：
- `regrtest -j2` 的子 worker 的 stdout 是管道而非 tty，且可能占用额外 fd，导致极少数依赖 tty 或空闲连续 fd 的用例跳过（如 `test_os` 中 `test_closerange`、`TermsizeTests.test_does_not_crash` 在 `-j2` 跳过，单独 `-j1` 通过）。
- 在 2 vCPU 容器下 `-j2` 与内核线程争用 CPU，对毫秒级实时性有硬阈值的用例（如 `TimerfdTests` 的 1 ms 阈值）可能偶发超差，复现排查时应以空闲下的 `-j1` 复核。

---

## 二、fs 道前后对照

`fs` 道共 10 个模块，均在 `python3 -m test --list-tests` 中逐字存在。基线与修复后均以同一命令（`-j2 --timeout 300`）完整跑完，无超时、崩溃或整盒卡住。

> 注：`test_zipfile` 内包含 1 条模块级跳过 `unittest.loader.ModuleSkipped`（`test_zipfile._path.test_complexity` 因未安装第三方库 `big_o` 跳过），junit 统计计入总运行 2,779 条。

| 模块 | 基线（运行 / 通过 / 失败 / 错误 / 跳过） | 修复后（运行 / 通过 / 失败 / 错误 / 跳过） | 通过变化 | 备注 |
| --- | --- | --- | ---: | --- |
| `test_fcntl` | 12 / 8 / 0 / 0 / 4 | 12 / 8 / 0 / 0 / 4 | +0 | 全过 |
| `test_glob` | 24 / 22 / 0 / 0 / 2 | 24 / 22 / 0 / 0 / 2 | +0 | 全过 |
| `test_mmap` | 53 / 40 / 1 / 0 / 12 | **53 / 41 / 0 / 0 / 12** | **+1** | 全过（修 `msync` 对齐与 flags） |
| `test_os` | 385 / 307 / 5 / 0 / 73 | **385 / 312 / 3 / 0 / 70** | **+5** | 剩 2 条 musl `fpathconf` + 1 条 `-j2` 负载敏感 `timerfd`；单跑 `-j1` 为 **316P / 2F / 0E / 67S** |
| `test_pathlib` | 1369 / 941 / 0 / 25 / 403 | **1369 / 966 / 0 / 0 / 403** | **+25** | 全过（修 `FICLONE` +22、`AF_UNIX` UTF-8 +3） |
| `test_posix` | 180 / 133 / 4 / 3 / 40 | **180 / 139 / 0 / 2 / 39** | **+6** | 耗时从 1m50s 降至 17s；剩 `test_makedev`（musl）与 `test_pipe2_c_limits`（缺 `_testcapi`） |
| `test_shutil` | 225 / 169 / 0 / 0 / 56 | 225 / 169 / 0 / 0 / 56 | +0 | 全过 |
| `test_stat` | 22 / 16 / 0 / 2 / 4 | **22 / 18 / 0 / 0 / 4** | **+2** | 全过（修 `AF_UNIX` UTF-8 +2） |
| `test_tempfile` | 121 / 111 / 0 / 0 / 10 | 121 / 111 / 0 / 0 / 10 | +0 | 全过 |
| `test_zipfile`（含 1 条模块级跳过） | 388 / 384 / 0 / 1 / 3 | 388 / 384 / 0 / 1 / 3 | +0 | 剩 `test_write_python_package`（镜像 `mtime=0` < 1980） |
| **合计（`-j2`）** | **2779 / 2131 / 10 / 31 / 607**（4/10 模块全过，3m53s） | **2779 / 2170 / 3 / 3 / 603**（**7/10 模块全过**，2m46s） | **+39** | 消除 35 条确定性失败/错误，另有 4 条由跳过变为通过；总时长降 67s |

---

## 三、本次修复清单（TypeScript 内核与 WALI 层）

每类修复单独提交，均附带回归测试（[tests/integration/python-fs.test.ts](../../tests/integration/python-fs.test.ts)，以及相关单元测试 [tests/unit/codec.test.ts](../../tests/unit/codec.test.ts)、[tests/unit/mm.test.ts](../../tests/unit/mm.test.ts)）：

| 序号 | 提交说明 | 涉及文件 | 救回测试 |
| ---: | --- | --- | --- |
| 1 | `fix:ioctl 的 FICLONE/FICLONERANGE/FIDEDUPERANGE 按 Linux 返回 EOPNOTSUPP` | `src/shared/abi.ts`、`src/kernel/sys/fs.ts` | **22**（`test_pathlib` 的 22 条 `Path.copy()` 用例） |
| 2 | `fix:AF_UNIX 套接字的文件路径按 UTF-8 编解码` | `src/runtime/wali/structs.ts` | **5**（`test_stat` 2 条 + `test_pathlib` 3 条 `socket` 用例） |
| 3 | `fix:路径与文件名按 PEP 383 surrogateescape 保留非 UTF-8 字节` | `src/shared/codec.ts`、`src/runtime/mem.ts`、`src/runtime/wali/structs.ts`、`src/runtime/wali/syscalls.ts`、`src/kernel/fs/file.ts` | **1**（`test_os.Pep383Tests.test_listdir`） |
| 4 | `fix:readv/writev/preadv/pwritev 校验 iovec 数量与 32 位 ssize_t 溢出` | `src/runtime/wali/syscalls.ts` | **4**（`test_posix` 4 条 `test_*v_overflow_32bits`；同时消除阻塞内核近 2 分钟的 2 GiB 循环读写） |
| 5 | `fix:msync 校验地址页对齐与 flags 参数` | `src/shared/abi.ts`、`src/runtime/wali/syscalls.ts`、`src/kernel/sys/misc.ts`、`src/kernel/mm.ts` | **1**（`test_mmap.MmapTests.test_flush_return_value`，`test_mmap` 全过） |
| 6 | `fix:xattr 系统调用先校验路径与描述符，并补齐 lremovexattr/fremovexattr` | `src/runtime/wali/syscalls.ts` | **1**（`test_os.OSErrorTests.test_oserror_filename`） |
| 7 | `fix:sched_getaffinity/sched_setaffinity 对负 pid 返回 ESRCH` | `src/kernel/sys/admin.ts` | **1**（`test_posix.PosixTester.test_sched_getaffinity`） |
| 8 | `feat:RegularFile.seek 支持 SEEK_DATA 与 SEEK_HOLE` | `src/kernel/fs/file.ts` | **1**（`test_posix.PosixTester.test_fs_holes`，跳过 → 通过） |
| 9 | `feat:实现 splice(2) 系统调用` | `src/shared/abi.ts`、`src/shared/kcalls.ts`（`splice: 198`）、`src/kernel/sys/sendfile.ts`、`src/kernel/kernel.ts`、`src/runtime/wali/syscalls.ts` | **3**（`test_os` 3 条 `test_splice*`，跳过 → 通过） |

> 共享内核文件变动提示：新增了 kcall 编号 `K.splice = 198`（`src/shared/kcalls.ts`，在空余号段 `198–199` 中取 `198`），并在 `src/kernel/kernel.ts` 中注册 `installSpliceSyscall(this)`；其余共享入口涉及 `src/shared/abi.ts`、`src/shared/codec.ts`、`src/runtime/wali/{structs,syscalls}.ts`。

---

## 四、剩余失败/错误与全部跳过归类计数（修复后 `-j2`）

### 1. 剩余失败与错误（3 失败 + 3 错误 = 6 条）

| 类别 | 数目 | 用例 |
| --- | ---: | --- |
| **libc / 解释器构建**（`platform.libc_ver()` 未识别 `muslwali`） | 3 | `test_os.TestInvalidFD.test_fpathconf_bad_fd`、`test_os.TestInvalidFD.test_pathconf_negative_fd_uses_fd_semantics`、`test_posix.PosixTester.test_makedev` |
| **缺 `_testcapi`**（`--disable-test-modules`） | 1 | `test_posix.PosixTester.test_pipe2_c_limits` |
| **镜像时间戳**（`mkrootfs.mjs` 默认 `SOURCE_DATE_EPOCH=0`） | 1 | `test_zipfile.test_core.PyZipFileTests.test_write_python_package` |
| **偶发 / 负载敏感**（`-j2` 调度延迟超出 1 ms 阈值；`-j1` 通过） | 1 | `test_os.TimerfdTests.test_timerfd_ns_TFD_TIMER_ABSTIME` |

### 2. 全部跳过归类（合计 603 条）

| 大类 | 细分类 | 数目 | 涉及模块与说明 |
| --- | --- | ---: | --- |
| **不适用**（575） | Windows 专属 | 453 | `test_pathlib`(352)、`test_os`(50)、`test_shutil`(34)、`test_mmap`(8)、`test_tempfile`(4)、`test_glob`(2)、`test_stat`(2)、`test_zipfile`(1)（含 Windows 路径类、NTFS/junction、Win32 console、`O_TEXT`、原生 C `os.spawnv`） |
| | macOS / BSD 专属 | 49 | `test_posix`(26)、`test_shutil`(10)、`test_os`(5)、`test_pathlib`(3)、`test_stat`(2)、`test_tempfile`(2)、`test_fcntl`(1)（弱链接、`lchmod`/`chflags`/`O_EXLOCK`/`O_SHLOCK`/`F_GETPATH`、`sendfile` headers/trailers） |
| | 其他平台 / 降级回退分支 | 30 | `test_pathlib`(24)、`test_os`(4)、`test_shutil`(1)、`test_tempfile`(1)（已有 `link`/`symlink`/`readlink`/`dir_fd` 的回退分支、`os.urandom` 不占 fd、非 CPython Tier 1–3、`*NIX buildbots` 固定跳过） |
| | 测试运行参数 / 外部依赖 / `-j2` 环境 | 19 | `-X warn_default_encoding` 未开：`test_pathlib`(12)、`test_zipfile`(1)；`walltime` 资源未开：`test_posix`(1)；未装 `big_o`：`test_zipfile._path.test_complexity`(1)；`-j2` 非 tty：`test_os`(1)、`test_shutil`(1)；`-j2` fd 占用：`test_os`(2)（`-j1` 下 3 条 `test_os` 均通过） |
| | 盒内默认 root / 单用户单组 | 18 | `test_shutil`(7)、`test_pathlib`(6)、`test_tempfile`(3)、`test_os`(2)（`CAP_DAC_OVERRIDE`、需要非 root 或多用户/多组） |
| | 32 位 wasm32 / memfs 大文件上限 | 6 | `test_mmap`(4，含 5.6 GiB 稀疏文件 `0x14FFFFFFF`)、`test_os`(2，需 `INT_MAX < PY_SSIZE_T_MAX`) |
| **内核未实现**（14） | xattr（memfs 不存储扩展属性） | 12 | `test_pathlib`(6)、`test_shutil`(3)、`test_os`(3)：`setxattr` 返回 `EOPNOTSUPP` |
| | Linux namespace | 1 | `test_posix.NamespacesTests.test_unshare_setns`：缺少 `/proc/self/ns/uts` |
| | dnotify（已废弃） | 1 | `test_fcntl.TestFcntl.test_fcntl_64_bit`：缺少 `fcntl(F_NOTIFY)` |
| **libc / 解释器构建**（11） | musl `sched_*` 返回 `ENOSYS` | 8 | `test_posix` 8 条 `requires POSIX scheduler API` |
| | 缺 `preadv2`/`pwritev2` 标志 | 2 | `test_posix`：`test_preadv_flags`（缺 `RWF_HIPRI`）、`test_pwritev_flags`（缺 `RWF_SYNC`） |
| | `pidfd_open` 未进入 WALI 导出 | 1 | `test_posix.PosixTester.test_pidfd_open`：调用返回 `ENOSYS` |
| **缺 `_testcapi`**（3） | `--disable-test-modules` | 3 | `test_fcntl`：`test_fcntl_bad_file_overflow`、`test_flock_overflow`；`test_os`：`ForkTests.test_fork_warns_when_non_python_thread_exists` |
| **合计** | | **603** | |

---

## 五、剩下的每条问题（非“不适用”项逐行清单）

### 剩余失败 / 错误（6 条）

1. `test_os.TestInvalidFD.test_fpathconf_bad_fd` — **失败（libc / 解释器构建）**：musl 的 `fpathconf()` 忽略 fd 直接返回常量（`255`），因 `linked_to_musl()` 误判为 `False` 未按 musl 跳过。
2. `test_os.TestInvalidFD.test_pathconf_negative_fd_uses_fd_semantics` — **失败（libc / 解释器构建）**：同上，`os.pathconf(-1, "PC_NAME_MAX")` 在 musl 下不校验 fd。
3. `test_posix.PosixTester.test_makedev` — **错误（libc / 解释器构建）**：`posix.major(-1)` 报 `OverflowError: can't convert negative int to unsigned`；musl 的 `dev_t` 为无符号且无 `NODEV`，测试代码 `test_posix.py:782` 依赖 `not support.linked_to_musl()` 才跳过。
4. `test_posix.PosixTester.test_pipe2_c_limits` — **错误（缺 `_testcapi`）**：用例直接 `import _testcapi`（未加 `requires_module` 守卫），报 `ModuleNotFoundError`。
5. `test_zipfile.test_core.PyZipFileTests.test_write_python_package` — **错误（镜像时间戳）**：打包 `/usr/lib/python3.14/email/*.py` 时文件 `mtime=0`（1970-01-01），触发 `ValueError: ZIP does not support timestamps before 1980`。
6. `test_os.TimerfdTests.test_timerfd_ns_TFD_TIMER_ABSTIME` — **偶发失败（负载敏感）**：`-j2` 下误差 3.82 ms > 1 ms 阈值；空闲单跑 `-j1` 通过（见第七节）。

### 内核未实现导致跳过（14 条）

- **xattr（12 条）**：`test_os.ExtendedAttributeTests.{test_fds,test_lpath,test_simple}`、`test_shutil.TestCopy.{test_copy2_xattr,test_copyxattr,test_copyxattr_symlinks}`、`test_pathlib.test_pathlib.{PathTest,PosixPathTest,PathSubclassTest}.test_copy_{dir,file}_preserve_metadata_xattrs`。memfs 与外部挂载未实现扩展属性存储，`setxattr` 返回 `EOPNOTSUPP`（`listxattr`/`getxattr` 在校验路径与 fd 后返回 0 / `ENODATA`）。
- **Linux namespace（1 条）**：`test_posix.NamespacesTests.test_unshare_setns`（无 `/proc/self/ns/uts` 及 `unshare`/`setns`）。
- **dnotify（1 条）**：`test_fcntl.TestFcntl.test_fcntl_64_bit`（无已废弃的 Linux `F_NOTIFY`）。

### libc / 解释器构建导致跳过（11 条）

- **musl `sched_*`（8 条）**：`test_posix.PosixTester.{test_bug_140634,test_get_and_set_scheduler_and_param,test_sched_param,test_sched_rr_get_interval}`、`test_posix.{TestPosixSpawn,TestPosixSpawnP}.{test_setscheduler_only_param,test_setscheduler_with_policy}`。
- **`preadv2`/`pwritev2` 标志（2 条）**：`test_posix.PosixTester.{test_preadv_flags,test_pwritev_flags}`。
- **`pidfd_open`（1 条）**：`test_posix.PosixTester.test_pidfd_open`。

### 缺 `_testcapi` 导致跳过（3 条）

- `test_fcntl.TestFcntl.{test_fcntl_bad_file_overflow,test_flock_overflow}`、`test_os.ForkTests.test_fork_warns_when_non_python_thread_exists`。

---

## 六、交回主会话的 C / libc / 解释器构建与镜像清单

### 1. `platform.libc_ver()` 在 `wasm32-linux-muslwali` 下返回 `('', '')`（影响 3 条失败/错误）

- **现象**：盒内 `platform.libc_ver()` 返回 `('', '')`，导致 `test.support.linked_to_musl()` 返回 `False`（`is_wasm32` 只认 `emscripten`/`wasi`，`linux` 分支走 `platform.libc_ver()` 扫描 ELF 解释器或 `ld-musl` 字串，静态 `.wasm` 二进制扫描不到）。因此 CPython 测试里专门为 musl 写的跳过守卫失效，引发 3 条失败/错误：
  - `test_os.TestInvalidFD.test_fpathconf_bad_fd`
  - `test_os.TestInvalidFD.test_pathconf_negative_fd_uses_fd_semantics`
  - `test_posix.PosixTester.test_makedev`
- **最小复现**：
  ```sh
  node bin/h5box.mjs --rootfs demo/rootfs.h5img python3 -c '
  import os, platform, posix
  print("libc_ver:", platform.libc_ver())          # 输出: ('', '')
  print("fpathconf:", os.fpathconf(99999, "PC_NAME_MAX"))  # 输出: 255（musl 不发系统调用）
  posix.major(-1)                                  # OverflowError: can'\''t convert negative int to unsigned
  '
  ```
- **定位与建议改法**：在 `tools/toolchain/patches/python-wali-platform.patch` 中给 `Lib/platform.py` 的 `libc_ver()` 补一条判断（与该补丁中 `Lib/sysconfig/__init__.py` 同一写法）：当 `getattr(sys.implementation, "_multiarch", "") == "wasm32-linux-muslwali"` 时返回 `('musl', '<musl 版本>')`。**注意**：`Lib/test/support/__init__.py:3339` 会执行 `tuple(map(int, version.split('.')))`，版本号必须是点分数字（如 `'1.2.5'`，与工具链所用的 `wali-musl` 版本一致），不能是空串。

### 2. musl 的 `sched_getscheduler` / `sched_setscheduler` 等直接返回 `ENOSYS`（影响 8 条跳过）

- **现象**：盒内内核已实现 `SYS_sched_getscheduler` / `SYS_sched_setscheduler` / `SYS_sched_getparam` / `SYS_sched_setparam` / `SYS_sched_rr_get_interval`（见 `src/kernel/sys/admin.ts`），但 `--trace` 证实调用 `os.sched_getscheduler(0)` 时完全没有进入内核，直接返回 `OSError(38, 'Function not implemented')`。
- **最小复现**：
  ```sh
  node bin/h5box.mjs --rootfs demo/rootfs.h5img python3 -c 'import os; os.sched_getscheduler(0)'
  # OSError: [Errno 38] Function not implemented
  ```
- **定位与判断**：上游 musl 有意在 `src/sched/sched_getscheduler.c` 等函数中直接返回 `-ENOSYS`（因 Linux 系统调用按 tid 而 POSIX 定义按 pid）。`python3.wasm` 导入表里出现 `SYS_sched_*` 只是来自 `wali-musl` 的通用 `syscall()` 分发表。属 musl 上游有意行为，建议维持现状，不为此改 musl。

### 3. `wali-musl` / CPython 构建缺少 `pidfd_open` 与 `preadv2`/`pwritev2`（影响 3 条跳过）

- **现象**：
  - `os.pidfd_open` 存在（因头文件有 `__NR_pidfd_open`），但调用 `os.pidfd_open(os.getpid())` 返回 `ENOSYS`；检查 `python3.wasm` 导入表不含 `SYS_pidfd_open`（`wali-musl` 的 `syscall()` 分发表无此项）。
  - `os.RWF_SYNC`、`os.RWF_HIPRI` 不存在；`python3.wasm` 导入表仅有 `SYS_preadv`/`SYS_pwritev`，无 `SYS_preadv2`/`SYS_pwritev2`。
- **最小复现**：
  ```sh
  node bin/h5box.mjs --rootfs demo/rootfs.h5img python3 -c '
  import os
  print("RWF_SYNC:", hasattr(os, "RWF_SYNC"), "RWF_HIPRI:", hasattr(os, "RWF_HIPRI"))
  os.pidfd_open(os.getpid())
  '
  # RWF_SYNC: False RWF_HIPRI: False
  # OSError: [Errno 38] Function not implemented
  ```
- **定位与判断**：需工具链侧（`wali-musl` 与 WALI ABI）补充 `SYS_pidfd_open`、`SYS_preadv2`/`SYS_pwritev2`，再由内核对应实现；优先级低。

### 4. `--disable-test-modules` 缺少 `_testcapi`（影响 1 条错误 + 3 条跳过）

- **现象**：`tools/toolchain/build-python.sh` 使用 `--disable-test-modules`，未编译 `_testcapi`。除 3 条带守卫跳过外，`test_posix.PosixTester.test_pipe2_c_limits` 未做守卫直接 `import _testcapi` 导致报错。
- **最小复现**：
  ```sh
  node bin/h5box.mjs --rootfs demo/rootfs.h5img python3 -c 'import _testcapi'
  # ModuleNotFoundError: No module named '\''_testcapi'\''
  ```
- **定位与判断**：若需要完整跑 CPython 测试集，可考虑将测试扩展打包为独立的可选镜像层（不放进默认程序包以控制体积）；否则维持现状即可。

### 5. `demo/rootfs.h5img` 默认 `mtime = 0`（1970-01-01）触发 `zipfile` 1980 年下限（影响 1 条错误）

- **现象**：`test_zipfile.test_core.PyZipFileTests.test_write_python_package` 把标准库 `/usr/lib/python3.14/email` 打进 zip，因为 `tools/mkrootfs.mjs:614` 在未设 `SOURCE_DATE_EPOCH` 时把镜像文件时间戳统一设为 `0`（1970-01-01），`ZipInfo.__init__` 在默认 `strict_timestamps=True` 下抛出 `ValueError: ZIP does not support timestamps before 1980`。
- **最小复现**：
  ```sh
  node bin/h5box.mjs --rootfs demo/rootfs.h5img python3 -c '
  import os, email, zipfile
  print("mtime:", os.stat(email.__file__).st_mtime)   # 0.0
  with zipfile.PyZipFile("/tmp/t.zip", "w") as z:
      z.writepy(os.path.dirname(email.__file__))       # ValueError: ZIP does not support timestamps before 1980
  '
  ```
- **实测验证**：盒内将 `/usr/lib/python3.14/email` 下文件 `touch -d 2026-01-01` 后，`test_write_python_package` 当即通过（`test_zipfile` 全过）。
- **定位与判断**：`tests/integration/wheels.test.ts` 与 `tests/integration/rootfs.test.ts` 明确断言未设 `SOURCE_DATE_EPOCH` 时镜像 `mtime` 为 `0` 以保证确定性哈希，故本次未改默认值。若后续希望盒内任意标准库文件都能直接被 `zipfile`（及 `wheel`/`pip` 打包）默认写入，可由主会话评估将 `mkrootfs.mjs` 默认 `SOURCE_DATE_EPOCH` 改为固定常数 ≥ `315532800`（如 `1980-01-01T00:00:00Z` 或发版时间戳）并同步更新上述两条测试断言。

---

## 七、偶发与负载敏感项

1. **`test_os.TimerfdTests.test_timerfd_ns_TFD_TIMER_ABSTIME`**（及同类 `test_timerfd_TFD_TIMER_ABSTIME`）：
   - **现象**：修复后 `-j2` 整道中报 `AssertionError: 3820093 not less than 1000000`（3.82 ms > 1 ms）；另一轮与其它任务并发时 `-j1` 下也出现过 3.55 ms / 6.07 ms 超差；**空闲状态下单独 `-j1` 跑完整 `test_os`，全部 12 条 `TimerfdTests` 通过**（`Ran 385 tests in 34.651s`，仅剩 2 条 musl `fpathconf` 失败）。
   - **根因实测**：该用例先在进程 Worker 中读 `clock_gettime_ns(CLOCK_REALTIME)`（走 `BoxRealtime`，使用进程 Worker 自己的 `performance.timeOrigin`），再发系统调用到内核 Worker 的 `TimerFile.settime(TFD_TIMER_ABSTIME)`（使用内核 Worker 的 `performance.timeOrigin`）与 `timerfd_gettime_ns`，并硬性要求两次读数差值 `< 1 ms`（`limit_error = 1_000_000 ns`）。在空闲盒内连续测 10 次 `next_expiration_ns - 1e9`：
     - 实测值（ms）：`[-1.264, -0.363, -0.32, -0.326, -0.631, -0.271, -0.424, -0.51, -0.445, -0.388]`。
     - 首次冷调用即 `-1.264 ms`（略超 1 ms），预热后稳定在 `-0.27 ~ -0.63 ms`：包含 Node `worker_threads` 间未对齐的 `performance.timeOrigin` 固有微差（`src/shared/channel.ts` 中 `< FOLLOW_MS = 100 ms` 不移动，实测约 0.3~0.9 ms）与两次 SAB 往返开销；当 2 核容器同时跑 `-j2` 两个 Python 进程加内核线程时，被操作系统抢占 3~6 ms 即触发超差。
   - **判断**：属时钟模型已知精度边界与 2 核并发调度开销，不是 `timerfd` 逻辑错误，不调整 `BoxRealtime` 对齐阈值。
2. **`test_os.TimerfdTests.test_timerfd_ns_interval`**：
   - 基线 `-j2` 中偶发失败一次（`AssertionError: 4 != 1`），原因是当时同批并行的 `test_posix` 正在触发 `writev` 2 GiB 溢出循环阻塞单线程内核近 2 分钟，导致 `timerfd` 读出累计 4 次到期。修复 `readv`/`writev` 溢出后，后续整道 `-j2` 与单跑 `-j1` 均稳定通过。

---

## 八、合入时的审查、复测与修复（11-27）

- **复测**（合入 main 后的树，同一命令 `-j2 --timeout 300`）：2779 条 过/败/错/跳过 2171/2/3/603，与上表一致；多过的 1 条是
  第七节的 `TimerfdTests` 负载敏感项这次通过。`test_mmap`、`test_pathlib`、`test_stat` 全过，`test_posix` 8 秒跑完（2 个错误同上）。
- **对照真实 Linux 6.18**（同一段 Python 在原生 tmpfs 与盒里各跑一遍）：FICLONE、xattr、sched 亲和性、msync、readv/writev 的
  IOV_MAX 与零长度向量都一致。`SEEK_HOLE` 在盒里总是文件尾（memfs 不记空洞，手册允许的最简实现）；`/proc` 的文件报 `EINVAL`。
  readv/writev 的总长超过 `SSIZE_MAX` 时盒里报 `EINVAL`，Linux 截到 `MAX_RW_COUNT` 做短读写（只在单个进程内存里凑出 2 GiB 以上的向量时可见）。
- **合入时修的**：`splice` 先取走输入管道的数据再写，被信号打断、输出读端已关、超过 `RLIMIT_FSIZE` 时这些字节就丢了（Linux 留在管道里），
  `len` 为 0 与未知 flags 的处理也与 Linux 不同；`removexattr` 一族报 `ENODATA`（原 `EOPNOTSUPP`）；PEP 383 的名字在 inotify、`/proc`
  （环境变量因此在新进程里被改）、符号链接的 `st_size`、Node 宿主目录、`installTree`、`tools/mkimage.mjs` 与盒里 Node 的 fs 绑定这些出口
  上原来仍按 UTF-8 编码；只收文本名字的外部存储（OPFS、目录句柄）现在对这种名字报 `EINVAL`。各有回归测试。
- **第六节 5 的镜像时间，评估后不改**：标准库与 wheel 的 `.pyc` 都是 unchecked-hash，盒里把 `/usr/lib/python3.14` 全部 `touch` 成
  2000-01-01 后 `python3 -c pass` 不重编、不写 `.pyc`，`test_write_python_package` 的打包随之通过；但程序包里的字体数据包
  （`foot-data`、`fonts-noto-sans-sc`、`fonts-office`）带的 fontconfig 缓存是按目录日期 0 做的（`tools/toolchain/font-caches.mjs`），
  镜像换成别的时间 fontconfig 会重读字体、另写缓存。要改，得同时把这些缓存按新日期在工作站重做，交项目所有者定。
