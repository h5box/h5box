# CPython 3.14.10 测试集兼容报告：rest 道

> 对应任务书：[docs/tasks/compat-python-tests.md](../tasks/compat-python-tests.md)（`rest` 道）与 [docs/tasks/README.md](../tasks/README.md)“兼容道”。
> 测试环境：Node.js v22.23.5、`w10/apps-sc2b.tgz`（CPython 3.14.10，`[Clang 23.1.4]`，`wasm32-linux-muslwali`，OpenSSL 3.5.9，SQLite 3.54.1）。

## 一、范围与运行方式

### 1. 模块清单（共 461 项）

以盒内 `python3 -m test --list-tests` 全集 **538** 项为准，减去其余三道后互不相交：

- `fs` 道（10 项）：`test_os`、`test_posix`、`test_shutil`、`test_pathlib`、`test_tempfile`、`test_glob`、`test_stat`、`test_mmap`、`test_fcntl`、`test_zipfile`
- `net` 道（41 项）：`test_socket`、`test_ssl`、`test_socketserver`、`test_httpservers`、`test_urllib2_localnet`、`test_select`、`test_selectors` 及 `test.test_asyncio.*`（34 项）
- `proc` 道（26 项）：`test_subprocess`、`test_signal`、`test_threading`、`test_pty`、`test_multiprocessing_main_handling`、`test.test_multiprocessing_{fork,forkserver,spawn}.*`（12 项）、`test.test_concurrent_futures.*`（9 项）
- **`rest` 道（461 项）**：其余全部，包含 5 个拆分包（`test_free_threading` 48 项、`test_future_stmt` 5 项、`test_gdb` 5 项、`test_inspect` 1 项、`test_pydoc` 1 项）与 401 个顶层模块。

### 2. `Lib/test` 获取与运行命令

沿用 [python-fs.md](python-fs.md) 与 [python-net.md](python-net.md) 的做法：取与 `tools/toolchain/build-python.sh` 钉住校验和一致的 `Python-3.14.10.tar.xz`（SHA-256 `de414a57119abef52784d8993e341d53aed635fc2b05c2607d9f98a2c5b72032`），核实 `LICENSE` 为 **PSF License Version 2**，仅解出 `LICENSE` 与 `Lib/test` 放盒外（不入库）。启动时 `--copy <盒外 Lib/test>:/usr/lib/python3.14/test`、`--mount <盒外结果目录>:/out`。

因 `regrtest --fromfile` 会截断拆分包名（见 [python-net.md](python-net.md) 第一节），将 461 项拆为 11 批（拆分包直接传顶层包名，由 `regrtest` 自动展开），每批在独立盒内以完全一致的命令运行：

```sh
node bin/h5box.mjs --rootfs demo/rootfs.h5img \
  --copy <盒外 Lib/test>:/usr/lib/python3.14/test \
  --mount <盒外结果目录>:/out \
  sh -c 'python3 -m test -j2 --timeout 300 --junit-xml /out/<批>.xml <本批模块...>'
```

> 统计口径说明：JUnit XML 的 `<testsuite>` 属性（`tests`/`failures`/`errors`）统计含子测试（`subTest`）在内的全量失败/错误数；部分子测试失败在 CPython 的 `libregrtest/testresult.py` 中会生成空 `<testcase />` 占位符（共 11 处，涉及 `test_interpreters`、`test_pickle`、`test_struct`、`test_traceback`、`test_external_inspection`）。下表按 `<testsuite>` 汇总列运行/失败/错误、按 `<testcase>` 列通过与跳过（与 `regrtest` 终端汇总逐项一致）。

---

## 二、rest 道前后对照

基线（12 分 46 秒）与修复后（8 分 48 秒）全部 11 批 **461 个模块均完整跑完，0 超时、0 整盒卡死**。全部 461 模块明细见第九节。

### 1. 整体汇总

| 指标 | 基线 | 修复后 | 变化 |
| --- | ---: | ---: | ---: |
| 模块总数 | 461 | 461 | 0 |
| **模块通过（OK）** | **320** | **323** | **+3** |
| 整模块跳过（含 8 个 `resource_denied`） | 103 | 103 | 0 |
| 模块失败（含 2 个导入期未捕获异常） | 21 | 18 | -3 |
| 模块崩溃（`Exit code -11 (SIGSEGV)`） | 17 | 17 | 0 |
| 模块超时 / 整盒卡死 | 0 | 0 | 0 |
| XML 用例级通过（339 个出 XML 模块） | 30,334 | **30,341** | **+7** |
| XML `<testsuite>` 总运行 / 失败 / 错误 / 跳过 | 32,209 / 69 / 148 / 1,703 | **32,209 / 63 / 147 / 1,703** | **-6 败 / -1 错** |

### 2. 发生变化的模块（3 个模块由失败变为全过）

| 模块 | 基线（运行 / 通过 / 失败 / 错误 / 跳过） | 修复后（运行 / 通过 / 失败 / 错误 / 跳过） | 通过变化 | 备注 |
| --- | --- | --- | ---: | --- |
| `test_ioctl` | 10 / 8 / 2 / 0 / 0 | **10 / 10 / 0 / 0 / 0** | **+2** | 全过（修 `TCFLSH`/`TCXONC`） |
| `test_termios` | 21 / 17 / 4 / 0 / 0 | **21 / 21 / 0 / 0 / 0** | **+4** | 全过（修 `TCFLSH`/`TCXONC`） |
| `test_time` | 64 / 48 / 0 / 1 / 15 | **64 / 49 / 0 / 0 / 15** | **+1** | 全过（修动态 CPU 时钟 ID） |

---

## 三、本次修复清单（TypeScript 内核与 WALI 层）

每类修复单独提交，遵循“小而准、大改不做、体积与性能优先”，均附带回归测试（[tests/unit/tty.test.ts](../../tests/unit/tty.test.ts)、[tests/integration/python-rest.test.ts](../../tests/integration/python-rest.test.ts)），行为已在宿主真实 Linux 上逐项核对：

| 序号 | 提交说明 | 涉及文件 | 救回测试 | `h5box-dist` 字节变化 |
| ---: | --- | --- | --- | --- |
| 1 | `c5105c9e` `fix:补齐 TTY 与 PTY 的 TCFLSH 和 TCXONC 语义` | `src/kernel/tty.ts`、`src/kernel/pty.ts`、`tests/unit/tty.test.ts`、`tests/integration/python-rest.test.ts` | **6**（`test_termios` 4 例 + `test_ioctl` 2 例；两模块全过） | `2,111,962` → `2,112,476`（**+514 B**） |
| 2 | `9e47f381` `fix:clock_gettime 与 clock_getres 支持动态线程和进程 CPU 时钟 ID` | `src/kernel/acct.ts`、`src/kernel/sys/process.ts`、`src/runtime/wali/syscalls.ts`、`tests/integration/python-rest.test.ts` | **1**（`test_time.test_pthread_getcpuclockid`；`test_time` 全过） | `2,112,476` → `2,113,125`（**+649 B**） |

- **共享内核文件变动提示**：未新增任何 `kcalls.ts` 编号、未修改 `abi.ts`；动态 CPU 时钟 ID 经现有 `K.getrusage` 的可选第三参数传入内核，`SYS_clock_gettime` 仅在冷路径 `clockNow(clk) === null` 分支处理负时钟 ID，不改动 `CLOCK_REALTIME` / `CLOCK_MONOTONIC` 热路径。
- **热路径实测（机器空闲、`with-lock.mjs` 独占，改前 `main` 与改后轮流各 5 轮中位数）**：
  - `clock_gettime(CLOCK_MONOTONIC)` × 200,000：`80.75 ms`（范围 `80.6–81.3`）→ `82.41 ms`（范围 `76.8–88.4`，`+2.1%`，区间重叠）
  - `clock_gettime(CLOCK_REALTIME)` × 200,000：`90.75 ms`（范围 `88.1–101.7`）→ `93.03 ms`（范围 `87.8–95.8`，`+2.5%`，区间重叠）
  - PTY `select + write(64B) + read(64B)` × 3,000：`36.71 ms`（范围 `34.6–44.0`）→ `39.22 ms`（范围 `36.8–42.6`，`+6.8%`，完全落在改前波动区间内，5 轮中改后 2 胜 1 平）

---

## 四、剩余失败 / 崩溃与全部跳过归类计数（修复后）

### 1. 剩余非通过模块（18 失败 + 17 崩溃 = 35 个模块）

| 类别 | 模块数 | 失败 / 错误 / 崩溃数 | 涉及模块 |
| --- | ---: | --- | --- |
| **Wasm 宿主栈架构限制 / C 侧栈限** | **17** | 17 崩溃（SIGSEGV） | `test_ast`、`test_compile`、`test_copy`、`test_descr`、`test_dict`、`test_dictviews`、`test_exception_group`、`test_frame`、`test_isinstance`、`test_json`、`test_list`、`test_tuple`、`test_typing`、`test_userdict`、`test_userlist`、`test_xml_etree`、`test_xml_etree_c` |
| **缺 `_testcapi` / `_testinternalcapi`** | **6 (+1 部分)** | 37 败 + 115 错 + 2 导入异常 | `test_traceback`（89 错）、`test_monitoring`（36 败，级联）、`test_interpreters`（25 错）、`test_call`（1 错）、`test_class`（导入异常）、`test_getpath`（导入异常）、`test_sys.TestSysJIT.test_jit_is_active`（1 败） |
| **不适用（Wasm / 无跨进程内存）** | **5** | 8 败 + 29 错 | `test_external_inspection`（5 败 19 错）、`test_sys.TestRemoteExec`（2 败 8 错）、`test_remote_pdb`（2 错）、`test_audit.test_sys_remote_exec`（1 败）、`test_faulthandler`（2 败） |
| **C 侧 / WALI ABI 与打包补丁** | **6** | 16 败 + 1 错 | `test_struct`（8 败）、`test_sysconfig`（3 败）、`test_build_details`（2 败）、`test_pickle`（2 败）、`test_marshal`（1 错）、`test_platform`（1 败） |
| **要大改（不做）：memfs 2 GiB 文件上限** | **1** | 2 错 | `test_io`（`CIOTest`/`PyIOTest.test_large_file_ops`） |
| **合计** | **35** | **63 败 + 147 错 + 2 导入异常 + 17 崩溃** | 另有 1 处按随机种子抽样的 C 侧缺陷 `test_decimal`（见第六节第 4 项） |

### 2. 整模块跳过归类（合计 103 个模块）

| 大类 | 细分类 | 数目 | 说明 |
| --- | --- | ---: | --- |
| **不适用**（77） | 非 free-threading 构建（GIL 开启） | 48 | `test.test_free_threading.*` 全部 48 个子模块 |
| | 非 Linux 平台专属 | 11 | `test_android`、`test_apple`、`test_devpoll`、`test_kqueue`、`test_launcher`、`test_msvcrt`、`test_startfile`、`test_winapi`、`test_winconsoleio`、`test_winreg`、`test_wmi` |
| | 需 CPython 源码构建树 | 8 | `test.test_gdb.*`（5）、`test_asdl_parser`、`test_clinic`、`test_generated_cases` |
| | 默认未开启的测试资源（`resource_denied`） | 8 | `test_curses`、`test_peg_generator`、`test_smtpnet`、`test_urllib2net`、`test_urllibnet`、`test_winsound`、`test_xpickle`、`test_zipfile64` |
| | 非 Linux perf / dtrace 构建 | 2 | `test_dtrace`、`test_perf_profiler` |
| **缺测试扩展模块**（16） | `--disable-test-modules` | 16 | `test_bytes`、`test_capi`、`test_compileall`、`test_crossinterp`、`test_fileutils`、`test_import`、`test_opcache`、`test_optimizer`、`test_perfmaps`、`test_pkgutil`、`test_pyclbr`、`test_stable_abi_ctypes`、`test_thread_local_bytecode`、`test_type_cache`、`test_xxlimited`、`test_xxtestfuzz` |
| **盒里有意不含的模块**（10） | 构建时有意去掉 | 10 | `test_ctypes`、`test_dbm_gnu`、`test_dbm_ndbm`、`test_idle`、`test_readline`、`test_tcl`、`test_tkinter`、`test_ttk`、`test_ttk_textonly`、`test_turtle` |
| **合计** | | **103** | |

### 3. 用例级跳过归类（合计 1,703 条）

| 大类 | 细分类 | 数目 | 说明 |
| --- | --- | ---: | --- |
| **缺测试扩展模块**（926） | `--disable-test-modules` | 926 | `_testinternalcapi`、`_testcapi`、`_testmultiphase`、`_testlimitedcapi`、`_testbuffer`、`_testembed` 等 |
| **不适用**（630） | 非 Linux 平台专属 | 164 | Windows / macOS / BSD / iOS / Android / WASI / Emscripten |
| | 测试资源或参数未开 | 156 | `cpu`、`urlfetch`、`walltime`、`network`、`curses`、`-OO`、`-v`、耗时数小时用例 |
| | 无源码树 / 外部工具 / 可选包 | 75 | `tzdata`（30）、`Hypothesis`（18）、`generate-build-details`、`i18n`/`scripts`、`strace`、`csh`、浏览器等 |
| | CPython 测试集固有跳过 | 62 | 实现分支守卫、上游已知 skip、功能特性开关 |
| | 盒内默认 root（`CAP_DAC_OVERRIDE`） | 57 | root 权限与符号链接权限测试 |
| | 32 位 wasm32 或大内存（1–32 GiB） | 57 | 需 64 位平台或 1–32 GiB 内存 |
| | 构建选项不匹配 | 49 | 非 `Py_DEBUG` / `gettotalrefcount` / `trace-refs` / `free-threading` / 共享 `libpython` |
| | `-j2` 管道非 TTY | 10 | 依赖 stdin/stdout 为 TTY 或非忽略 SIGINT |
| **盒里有意不含的模块**（76） | 无 `libuuid`（`_uuid` C 扩展） | 67 | 纯 Python `uuid` 照常工作 |
| | 无 `ctypes`/`readline`/`ndbm`/FTS4 | 9 | `build-python.sh` 有意去掉或 SQLite 编 FTS5 |
| **libc / 解释器构建**（71） | 交叉编译未设 `ac_cv_working_tzset=yes` | 54 | `time` 缺 `tzset`（48 `tzset required` + 6 `has no attribute tzset`） |
| | musl 差异 / 精简 locale（`C.UTF-8`） | 17 | musl `bpo-46390`（9）、锁不可被信号打断（2）、IEEE 754 `fma`（1）、非 ASCII / 局部化小数点（5） |
| **内核未实现**（0） | — | **0** | 全部 1,703 条跳过中无 TypeScript 内核缺失项 |
| **合计** | | **1,703** | |

---

## 五、剩下的每条问题（非“不适用”项逐行清单）

### 1. 深度 C 递归触发宿主调用栈溢出崩溃（17 个模块，均为同源）

以下 17 处全部在上游带有 `@skip_wasi_stack_overflow()` 与 `@skip_emscripten_stack_overflow()` 装饰器，在盒内均以 `RangeError: Maximum call stack size exceeded`（`Exit code -11 (SIGSEGV)`）崩溃：

1. `test_ast.test_ast.AST_Tests.test_ast_recursion_limit` — 崩溃（Wasm 宿主栈）
2. `test_compile.TestSpecifics.test_compiler_recursion_limit` — 崩溃（Wasm 宿主栈）
3. `test_copy.TestCopy.test_deepcopy_reflexive_dict` — 崩溃（Wasm 宿主栈）
4. `test_descr.ClassPropertiesAndMethods.test_recursive_call` — 崩溃（Wasm 宿主栈）
5. `test_dict.DictTest.test_repr_deep` — 崩溃（Wasm 宿主栈）
6. `test_dictviews.DictSetTest.test_deeply_nested_repr` — 崩溃（Wasm 宿主栈）
7. `test_exception_group.DeepRecursionInSplitAndSubgroup.test_deep_split` — 崩溃（Wasm 宿主栈）
8. `test_frame.FrameLocalsProxyMappingTests.test_repr_deep` — 崩溃（Wasm 宿主栈）
9. `test_isinstance.TestIsInstanceIsSubclass.test_infinite_cycle_in_bases` — 崩溃（Wasm 宿主栈）
10. `test_json.test_recursion.TestCRecursion.test_endless_recursion` — 崩溃（Wasm 宿主栈）
11. `test_list.ListTest.test_repr_deep` — 崩溃（Wasm 宿主栈）
12. `test_tuple.TupleTest.test_hash_deeply_nested` — 崩溃（Wasm 宿主栈）
13. `test_typing.GenericTests.test_parameters_deep_recursion` — 崩溃（Wasm 宿主栈）
14. `test_userdict.UserDictTest.test_repr_deep` — 崩溃（Wasm 宿主栈）
15. `test_userlist.UserListTest.test_repr_deep` — 崩溃（Wasm 宿主栈）
16. `test_xml_etree.BadElementTest.test_deeply_nested_deepcopy` — 崩溃（Wasm 宿主栈）
17. `test_xml_etree_c.BadElementTest.test_deeply_nested_deepcopy` — 崩溃（Wasm 宿主栈）

### 2. C 侧 / WALI ABI 与打包补丁导致的失败/错误（17 条 + 1 处按随机种子偶现）

1. `test_struct.StructTest.test_issue98248`（8 子测试：`@L` 4 条、`@l` 4 条）— 失败（`Modules/_struct.c:325` 假定 `f->size <= SIZEOF_SIZE_T`，WALI `sizeof(long)=8 > sizeof(size_t)=4` 导致移位 UB、报错上限截断为 32 位）。
2. `test_pickle.CPicklerTests.test_c_pickler_attributes`（2 子测试：`bin`、`fast`）— 失败（`sys.maxsize + 1` 未溢出 64 位 `PyLong_AsLong`，仅发 `RuntimeWarning: Truncation of value to int` 而非 `OverflowError`）。
3. `test_marshal.BugsTestCase.test_recursion_limit` — 错误（`Python/marshal.c:46` 在 `__wasm__` 下编为 `MAX_MARSHAL_STACK_DEPTH=1500`，而测试按 `sys.platform == 'linux'` 测 2000）。
4. `test_platform.PlatformTest.test_libc_ver` — 失败（`python-wali-platform.patch` 在 `os.confstr('CS_GNU_LIBC_VERSION')` 之前直接返回 `('musl', '1.2.3')`，遮蔽了测试 mock）。
5. `test_build_details.CPythonBuildDetailsTests.test_platform` — 失败（`build-details.json` 写 `'linux-wasm32'`，而 `sysconfig.get_platform()` 经补丁返回 `'linux-wasm32-wali'`）。
6. `test_build_details.CPythonBuildDetailsTests.test_c_api` — 失败（镜像无 `Python.h`，头文件拆至 `python3-dev.tar.gz`）。
7. `test_sysconfig.MakefileTests.test_get_makefile_filename` — 失败（同上，无 `config-3.14-wasm32-linux-muslwali/Makefile`）。
8. `test_sysconfig.TestSysConfig.test_get_config_h_filename` — 失败（同上，无 `/usr/include/python3.14/pyconfig.h`）。
9. `test_sysconfig.TestSysConfig.test_srcdir` — 失败（同上，无 `config-3.14-wasm32-linux-muslwali/`）。
10. （按 `-u decimal` 或随机种子抽中 `quax531` 时复现）`test_decimal.CIBMTestCases.test_quantize`（`quax531`）— 失败（`Modules/_decimal/libmpdec/mpdecimal.h:183` 在 `CONFIG_32` 下 `#define _mpd_strtossize strtol`，WALI 64 位 `strtol` 解析 `1e-12345678903` 不设 `ERANGE` 而静默截断为 `int32_t` `+539222985`）。

### 3. 要大改、未做（2 条）

1. `test_io.CIOTest.test_large_file_ops` — 错误（`OSError: [Errno 27] File too large`，seek 至 `2**31` 写 3 字节触及 `memfs.ts:758` 2 GiB 上限）。
2. `test_io.PyIOTest.test_large_file_ops` — 错误（同上）。

### 4. 缺 `_testcapi` / `_testinternalcapi` 导致的失败/错误（154 条，均为 `--disable-test-modules`）

- `test_traceback.CExcReportingTests`（89 错）：调用 `from _testcapi import exception_print`。
- `test_monitoring`（36 败）：`TestCApiEventGeneration.setUp()` 先注册 `TEST_TOOL` 再导入 `_testcapi` 抛 `SkipTest`，`unittest` 不执行 `tearDown()`，遗留工具名导致后续 36 条测试 `setUp` 失败。
- `test_interpreters.test_api.TestInterpreterCall`（25 错）：调用 `_testinternalcapi.get_code_var_counts`。
- `test_call.TestRecursion.test_margin_is_sufficient`（1 错）：`_testinternalcapi` 为 `None`，无 `get_stack_pointer`。
- `test_class`（导入期异常）：模块顶层 `from _testinternalcapi import has_inline_values`。
- `test_getpath`（导入期异常）：无源码树 `Modules/getpath.py` 后退回 `from _testinternalcapi import get_getpath_codeobject`。
- `test_sys.TestSysJIT.test_jit_is_active`（1 败）：子进程脚本 `import _testcapi`。

### 5. libc / 解释器构建导致的跳过（71 条）

- `time.tzset` 缺失（54 条，跨 `test_time`、`test_datetime`、`test_email`、`test_strptime`、`test_zoneinfo` 等）：交叉编译未设 `ac_cv_working_tzset=yes`。
- musl 上游已知行为与 `C.UTF-8` locale（17 条）：`bpo-46390`（9）、锁不可被信号打断（2）、IEEE 754 `fma`（1）、locale / 小数点（5）。

---

## 六、交回主会话的 C / libc / 工具链清单

### 1. WALI `sizeof(long) == 8 > sizeof(size_t) == 4` 触发的三处 CPython 上游假设偏差

WALI 目标三元组 `wasm32-unknown-linux-muslwali` 指针与 `size_t` 为 32 位、`long` 为 64 位，破坏了 CPython C 代码中 `sizeof(long) <= sizeof(size_t)` 的隐含假设，影响 3 个模块：

1. **`Modules/_struct.c:325`（影响 `test_struct` 8 败）**
   - 现象：`struct.calcsize('@L') == 8` 且 `struct.pack('@L', 2**32)` 正常打包 8 字节，但越界报错输出 `'L' format requires 0 <= number <= 4294967295`（32 位范围）。
   - 根因：`range_error()` 写 `const size_t ulargest = (size_t)-1 >> ((SIZEOF_SIZE_T - f->size)*8);`，`SIZEOF_SIZE_T=4`、`f->size=8` 时右移 `-32` 位触发 UB（wasm32 掩码为 0），且按 `%zu`/`%zd` 打印。
   - 最小复现：
     ```sh
     node bin/h5box.mjs --rootfs demo/rootfs.h5img python3 -c 'import struct; print(struct.calcsize("@L")); struct.pack("@L", -1)'
     # 8
     # struct.error: 'L' format requires 0 <= number <= 4294967295
     ```
   - 建议改法：将 `ulargest` / `largest` 改为 `unsigned long long` / `long long`（`sizeof(unsigned long long) >= f->size`），按 `%llu` / `%lld` 格式化。

2. **`Modules/_decimal/libmpdec/mpdecimal.h:183`（影响 `test_decimal` `-u decimal` 或随机抽中 `quax531` 时 1 败）**
   - 现象：`CONFIG_32` 下解析超大负指数 `1e-12345678903` 时 `quantize` 报 `Inexact, Rounded` 而非 `InvalidOperation`。
   - 根因：`mpdecimal.h:182-183` 在 `CONFIG_32` 下 `typedef int32_t mpd_ssize_t; #define _mpd_strtossize strtol`。在 WALI 上 `strtol` 返回 64 位 `long`，`-12345678903` 不触发 `ERANGE`，赋给 32 位 `mpd_ssize_t` 截断为 `+539222985`。
   - 最小复现：
     ```sh
     node bin/h5box.mjs --rootfs demo/rootfs.h5img --copy <Lib/test>:/usr/lib/python3.14/test python3 -m test -u decimal -v test_decimal -m '*test_quantize*'
     # AssertionError: Raised [<class 'decimal.Inexact'>, <class 'decimal.Rounded'>] in quax531 ...
     ```
   - 建议改法：在 `Modules/_decimal/libmpdec/io.c` 的 `strtoexp()`（或 `mpd_strtossize` 包装）中增加 `val < MPD_SSIZE_MIN || val > MPD_SSIZE_MAX` 判定并置 `errno = ERANGE`。

3. **`Modules/_pickle.c` / `Objects/structmember.c`（影响 `test_pickle` 2 败）**
   - 现象：`setattr(_pickle.Pickler(io.BytesIO()), 'bin', sys.maxsize + 1)` 发 `RuntimeWarning: Truncation of value to int` 而不抛 `OverflowError`。
   - 根因：`sys.maxsize` 为 32 位 `2**31 - 1`，`T_INT` 成员的 `PyMember_SetOne` 调 64 位 `PyLong_AsLong()` 未溢出，只发截断警告（ILP32 上 `2**31` 溢出 `long`，LP64 上 `sys.maxsize+1 = 2**63` 也溢出 `long`）。属测试/数据模型固有差异，优先级低。
   - 最小复现：
     ```sh
     node bin/h5box.mjs --rootfs demo/rootfs.h5img python3 -c 'import _pickle, io, sys; p = _pickle.Pickler(io.BytesIO()); p.bin = sys.maxsize + 1'
     # RuntimeWarning: Truncation of value to int（无 OverflowError）
     ```

### 2. 深度 C 递归耗尽 V8 宿主调用栈（影响 17 个模块 SIGSEGV 崩溃）

- **现象**：全部 17 个带 `@skip_wasi_stack_overflow()` + `@skip_emscripten_stack_overflow()` 的深度 C 递归测试在盒内以 `RangeError: Maximum call stack size exceeded`（退出码 139）崩溃，未能先抛出 `RecursionError`。
- **最小复现**：
  ```sh
  node bin/h5box.mjs --rootfs demo/rootfs.h5img python3 -c 'x = {}; x["a"] = x; y = {}; y["a"] = y; x == y'
  # fatal: Maximum call stack size exceeded（退出码 139）
  ```
- **根因与建议**：CPython 3.14 用 `_Py_RecursionLimit_GetMargin()`（`Include/internal/pycore_pystate.h:341`）比较线性内存影子栈指针与 `c_stack_soft_limit`（默认 1 MiB 影子栈）。但在 Wasm + Asyncify 下，每个 C 帧同时消耗 V8 的宿主原生调用栈（约 984 KiB 且 Asyncify 放大帧体积），宿主栈先于 1 MiB 线性影子栈见底。可在 `build-python.sh` 补丁中针对 `__wasm__` 收紧 `c_stack_soft_limit` / `_PyOS_STACK_MARGIN`（或加回计数型 C 递归上限），即可让深度 C 递归干净地抛出 `RecursionError` 而不崩溃整个进程。

### 3. `tools/toolchain/patches/python-wali-platform.patch` 在 `platform.libc_ver()` 过早短路（影响 `test_platform` 1 败）

- **现象**：`test_platform.PlatformTest.test_libc_ver` mock `os.confstr('CS_GNU_LIBC_VERSION')` 返回 `'mock 1.0'`，但 `platform.libc_ver()` 直接返回 `('musl', '1.2.3')`。
- **最小复现**：
  ```sh
  node bin/h5box.mjs --rootfs demo/rootfs.h5img python3 -c 'import os, platform; os.confstr = lambda _: "mock 1.0"; print(platform.libc_ver())'
  # ('musl', '1.2.3')（期望 ('mock', '1.0')）
  ```
- **定位与建议改法**：`tools/toolchain/patches/python-wali-platform.patch:54-55` 将 `wasm32-linux-muslwali` 特判放在 `os.confstr('CS_GNU_LIBC_VERSION')` 之前；应移到 `os.confstr` 失败且扫描二进制也未找到 libc 之后（仅在 `executable == sys.executable` 且 `lib == ''` 时回退返回 `('musl', '1.2.3')`）。

### 4. `tools/toolchain/build-python.sh` 交叉编译未设 `ac_cv_working_tzset=yes`（影响 54 条跳过）

- **现象**：`hasattr(time, 'tzset')` 为 `False`，导致 `test_time`、`test_datetime`、`test_strptime`、`test_email` 等模块共 54 条测试跳过。
- **最小复现**：
  ```sh
  node bin/h5box.mjs --rootfs demo/rootfs.h5img python3 -c 'import time; print(hasattr(time, "tzset"))'
  # False
  ```
- **定位与建议改法**：CPython `configure:28301` 在 `$cross_compiling = yes` 时默认 `ac_cv_working_tzset=no`；musl 完整实现了 `tzset(3)`，在 `build-python.sh` 的 configure 参数中加 `ac_cv_working_tzset=yes` 即可（无需改内核）。

### 5. `build-details.json` 平台名与 `python3-dev.tar.gz` 拆分（影响 `test_build_details` 2 败、`test_sysconfig` 3 败）

- **现象**：`build-details.json` 的 `platform` 字段为 `'linux-wasm32'`，与补丁后的 `sysconfig.get_platform()`（`'linux-wasm32-wali'`）不一致；另因 `Python.h`、`pyconfig.h`、`config-3.14-wasm32-linux-muslwali/Makefile` 有意拆至 `python3-dev.tar.gz` 控体积，导致 4 条存在性测试失败。
- **最小复现**：
  ```sh
  node bin/h5box.mjs --rootfs demo/rootfs.h5img python3 -c 'import json, sysconfig; print(sysconfig.get_platform())'
  # linux-wasm32-wali（build-details.json 为 linux-wasm32）
  ```
- **建议**：`build-python.sh` 传 `_PYTHON_HOST_PLATFORM=linux-wasm32-wali`（或同步修 `Tools/build/generate-build-details.py`）对齐 `platform` 字段；头文件与 Makefile 继续留在 `python3-dev.tar.gz` 控体积。

### 6. `Python/marshal.c` 深度限制与 `test_marshal` 平台判断不一致（影响 `test_marshal` 1 错）

- **现象**：`test_marshal.BugsTestCase.test_recursion_limit` 报 `ValueError: object too deeply nested to marshal`。
- **最小复现**：
  ```sh
  node bin/h5box.mjs --rootfs demo/rootfs.h5img python3 -c 'import marshal; h=l=[]; [l.append([0]) or (l:=l[-1]) for _ in range(1600)]; marshal.dumps(h)'
  # ValueError: object too deeply nested to marshal
  ```
- **定位与判断**：`Python/marshal.c:46` 在 `#elif defined(__wasm__)` 下编译为 `MAX_MARSHAL_STACK_DEPTH = 1500`（防止 Wasm 栈溢出），而 `test_marshal.py:309` 仅判断 `sys.platform == 'wasi' or is_emscripten`，对 WALI（`linux`）测试深度 1998。属保护性限制，建议维持现状。

### 7. `--disable-test-modules` 缺测试扩展模块（影响 154 条失败/错误 + 16 整模块跳过 + 926 条用例跳过）

- 与 [python-fs.md](python-fs.md) 第六节第 4 项相同，默认程序包继续不带以控体积。

---

## 七、要大改、本次未做的清单

### 1. `memfs` 单文件 2 GiB 上限（影响 `test_io.CIOTest.test_large_file_ops`、`test_io.PyIOTest.test_large_file_ops` 2 条错误）

- **现象**：`f.seek(2**31); f.write(b"xxx")` 抛出 `OSError: [Errno 27] File too large`（`EFBIG`）。
- **根因**：`src/kernel/fs/memfs.ts:758` 显式限制 `if (end > 0x7fffffff) throw new KError(E.FBIG);`。`MemFile` 将文件内容存为单块连续 `Uint8Array`，既受 JS 连续内存分配与 32 位索引上限约束，也不支持稀疏空洞（在偏移 2 GiB 处写 3 字节若不改稀疏存储会直接分配 2 GiB 内存，撑爆浏览器标签页）。
- **要改哪里**：需要重构 `src/kernel/fs/memfs.ts` 的 `MemFile` 为稀疏分块/页表结构，并同步改造租约直读（`src/kernel/lease.ts` 依赖 `MemFile` 的连续缓冲 `reserve()`）、快照写时复制（`src/kernel/snapshot.ts`）、`SEEK_DATA`/`SEEK_HOLE`、持久卷导出与配额计量（`fsBytes`）。
- **估计多大**：跨存储、租约、快照、卷四个子系统，改动大且可能拖慢小文件读写热路径、增大 `kernel.worker.js` 体积；按“大改不做、体积与性能优先”原则不做。

---

## 八、慢模块（相对原生 CPython 3.14.10 ≥ 5 倍）与稳定性说明

### 1. 慢模块对比（`-j1`，机器空闲，同版本 CPython 3.14.10：盒内 wasm32 vs 同机原生 GCC 13.3）

整道 461 模块 **0 超时**。对耗时最长的 23 个模块（不含因 PEP 768 失败循环超时 30s×4 的 `test_external_inspection` 156.4 s）实测原生对照，其中 **≥ 5 倍** 的单列如下：

| 模块 | 原生 3.14.10（s） | 盒内 3.14.10（s） | 倍数 | 热点原因与能否小改 |
| --- | ---: | ---: | ---: | --- |
| `test_urllib2` | 1.74 | 42.08 | **24.1×** | `test_file` 占 40.06 s：无网络盒 `/etc/resolv.conf` 指向未监听的 `127.0.0.53`，musl 每次查询非本地域名超时 5 s（×8）；其余 83 条仅 ~2 s。属离线 DNS 正常超时，不改语义 |
| `test_urllib` | 0.96 | 8.33 | **8.7×** | `test_remote_authority` 占 5.01 s（同上，查询 `pythontest.net` 触发一次 5 s 离线 DNS 超时）；其余约 3.3 s |
| `test_cmd_line_script` | 2.42 | 16.86 | **7.0×** | 频繁 fork/exec `python3` 子进程（盒内起进程 ~50–100 ms vs 原生 ~10 ms，Wasm 实例化与 Worker 调度固有开销） |
| `test_hashlib` | 0.98 | 6.78 | **6.9×** | OpenSSL 3.5 以 `linux-generic32` 无汇编编译（与 [toolchain.md](../toolchain.md) 实测 sha256 约 5.5× 一致，C 侧无 SIMD 汇编） |
| `test_trace` | 1.29 | 8.60 | **6.7×** | 大量子进程启动（`TestCommandLine`） |
| `test_repl` | 1.81 | 11.03 | **6.1×** | 大量 PTY + `python3` 子进程交互启动 |
| `test_source_encoding` | 1.39 | 8.12 | **5.8×** | 频繁起 `python3` 子进程测试编码声明 |
| `test_calendar` | 2.25 | 12.17 | **5.4×** | 含多条子进程 CLI 测试 + 纯 Python 计算 |
| `test_regrtest` | —（原生 `-B` 无安装树失败快退） | 28.33 | — | 起数十个 `python3 -m test` 子进程（归入子进程启动密集类） |

> 对照：其余重负载模块均 **< 5 倍**（与 [toolchain.md](../toolchain.md) 纯计算 2–4× 一致）：`test_argparse`（4.7×，1.30 → 6.12 s）、`test_cmd_line`（4.6×，1.73 → 7.92 s）、`test_pickle`（4.1×，2.01 → 8.32 s）、`test_tarfile`（3.8×，6.05 → 23.11 s）、`test_pyrepl`（3.8×，2.15 → 8.21 s）、`test_support`（3.4×，2.34 → 7.87 s）、`test_unittest`（2.7×，2.98 → 8.00 s）、`test_pdb`（2.5×，7.61 → 18.91 s）、`test_queue`（1.6×，7.69 → 12.24 s）、`test_io`（1.5×，10.29 → 15.71 s）、`test_logging`（1.4×，13.50 → 19.31 s）、`test_venv`（1.4×，5.07 → 6.95 s）、`test_imaplib`（0.7×，21.95 → 16.43 s）。以上慢项均为离线 DNS 超时、无汇编 OpenSSL 或子进程启动固有开销，无适合 TS 小改的热点。

### 2. 稳定性与偶发说明

- 基线（11 批 461 模块）与修复后（11 批 461 模块）**均 0 超时、0 整盒卡死、0 计时类偶发失败**，前后除修复的 3 个模块（`test_termios`、`test_ioctl`、`test_time`）外其余 458 个模块结果逐项完全一致。
- **`test_decimal` 随机抽样说明**：默认不带 `-u decimal` 时 `test_decimal` 随机抽取 `.decTest` 用例，基线与修复后整道运行中均未抽中 `quax531` 而通过；单跑 `-j1` 某次随机种子抽中 `quax531` 时暴露上述第六节第 1.2 项的 `libmpdec` `strtol` 32 位截断缺陷（带 `-u decimal` 100% 必现）。

---

## 九、全部 461 个模块前后明细表

| 模块 | 基线（运行 / 通过 / 失败 / 错误 / 跳过） | 修复后（运行 / 通过 / 失败 / 错误 / 跳过） | 通过变化 |
| --- | --- | --- | ---: |
| `test.test_free_threading.test_bisect` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_bytes_object` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_capi` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_code` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_collections` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_context` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_cprofile` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_csv` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_datetime` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_dbm_gnu` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_dict` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_dict_watcher` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_enumerate` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_exceptions` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_frame` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_func_annotations` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_functions` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_functools` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_gc` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_grp` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_heapq` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_io` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_iteration` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_itertools` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_itertools_batched` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_itertools_combinatoric` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_list` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_methodcaller` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_mmap` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_monitoring` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_os` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_pickle` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_races` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_re` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_resource` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_reversed` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_set` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_slots` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_str` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_string_template_race` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_sys` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_threading` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_tokenize` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_type` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_types` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_uuid` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_weakref` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_free_threading.test_zip` | 整模块跳过（GIL enabled） | 整模块跳过（GIL enabled） | — |
| `test.test_future_stmt.test_future` | 23 / 23 / 0 / 0 / 0 | 23 / 23 / 0 / 0 / 0 | +0 |
| `test.test_future_stmt.test_future_flags` | 2 / 2 / 0 / 0 / 0 | 2 / 2 / 0 / 0 / 0 | +0 |
| `test.test_future_stmt.test_future_multiple_features` | 2 / 2 / 0 / 0 / 0 | 2 / 2 / 0 / 0 / 0 | +0 |
| `test.test_future_stmt.test_future_multiple_imports` | 1 / 1 / 0 / 0 / 0 | 1 / 1 / 0 / 0 / 0 | +0 |
| `test.test_future_stmt.test_future_single_import` | 3 / 3 / 0 / 0 / 0 | 3 / 3 / 0 / 0 / 0 | +0 |
| `test.test_gdb.test_backtrace` | 整模块跳过（test_gdb only works on source builds at the moment.） | 整模块跳过（test_gdb only works on source builds at the moment.） | — |
| `test.test_gdb.test_cfunction` | 整模块跳过（test_gdb only works on source builds at the moment.） | 整模块跳过（test_gdb only works on source builds at the moment.） | — |
| `test.test_gdb.test_cfunction_full` | 整模块跳过（test_gdb only works on source builds at the moment.） | 整模块跳过（test_gdb only works on source builds at the moment.） | — |
| `test.test_gdb.test_misc` | 整模块跳过（test_gdb only works on source builds at the moment.） | 整模块跳过（test_gdb only works on source builds at the moment.） | — |
| `test.test_gdb.test_pretty_print` | 整模块跳过（test_gdb only works on source builds at the moment.） | 整模块跳过（test_gdb only works on source builds at the moment.） | — |
| `test.test_inspect.test_inspect` | 363 / 356 / 0 / 0 / 7 | 363 / 356 / 0 / 0 / 7 | +0 |
| `test.test_pydoc.test_pydoc` | 121 / 112 / 0 / 0 / 9 | 121 / 112 / 0 / 0 / 9 | +0 |
| `test___all__` | 1 / 1 / 0 / 0 / 0 | 1 / 1 / 0 / 0 / 0 | +0 |
| `test__colorize` | 7 / 6 / 0 / 0 / 1 | 7 / 6 / 0 / 0 / 1 | +0 |
| `test__interpchannels` | 73 / 68 / 0 / 0 / 5 | 73 / 68 / 0 / 0 / 5 | +0 |
| `test__interpreters` | 69 / 66 / 0 / 0 / 3 | 69 / 66 / 0 / 0 / 3 | +0 |
| `test__locale` | 6 / 2 / 0 / 0 / 4 | 6 / 2 / 0 / 0 / 4 | +0 |
| `test__opcode` | 7 / 7 / 0 / 0 / 0 | 7 / 7 / 0 / 0 / 0 | +0 |
| `test__osx_support` | 16 / 0 / 0 / 0 / 16 | 16 / 0 / 0 / 0 / 16 | +0 |
| `test_abc` | 76 / 76 / 0 / 0 / 0 | 76 / 76 / 0 / 0 / 0 | +0 |
| `test_abstract_numbers` | 7 / 7 / 0 / 0 / 0 | 7 / 7 / 0 / 0 / 0 | +0 |
| `test_android` | 整模块跳过（Android-specific） | 整模块跳过（Android-specific） | — |
| `test_annotationlib` | 118 / 118 / 0 / 0 / 0 | 118 / 118 / 0 / 0 / 0 | +0 |
| `test_apple` | 整模块跳过（Apple-specific） | 整模块跳过（Apple-specific） | — |
| `test_argparse` | 1894 / 1845 / 0 / 0 / 49 | 1894 / 1845 / 0 / 0 / 49 | +0 |
| `test_array` | 893 / 851 / 0 / 0 / 42 | 893 / 851 / 0 / 0 / 42 | +0 |
| `test_asdl_parser` | 整模块跳过（test irrelevant for an installed Python） | 整模块跳过（test irrelevant for an installed Python） | — |
| `test_ast` | 崩溃（SIGSEGV） | 崩溃（SIGSEGV） | — |
| `test_asyncgen` | 85 / 85 / 0 / 0 / 0 | 85 / 85 / 0 / 0 / 0 | +0 |
| `test_atexit` | 8 / 3 / 0 / 0 / 5 | 8 / 3 / 0 / 0 / 5 | +0 |
| `test_audit` | 30 / 23 / 1 / 0 / 6 | 30 / 23 / 1 / 0 / 6 | +0 |
| `test_augassign` | 7 / 7 / 0 / 0 / 0 | 7 / 7 / 0 / 0 / 0 | +0 |
| `test_base64` | 41 / 41 / 0 / 0 / 0 | 41 / 41 / 0 / 0 / 0 | +0 |
| `test_baseexception` | 11 / 11 / 0 / 0 / 0 | 11 / 11 / 0 / 0 / 0 | +0 |
| `test_bdb` | 37 / 37 / 0 / 0 / 0 | 37 / 37 / 0 / 0 / 0 | +0 |
| `test_bigaddrspace` | 6 / 0 / 0 / 0 / 6 | 6 / 0 / 0 / 0 / 6 | +0 |
| `test_bigmem` | 166 / 165 / 0 / 0 / 1 | 166 / 165 / 0 / 0 / 1 | +0 |
| `test_binascii` | 93 / 76 / 0 / 0 / 17 | 93 / 76 / 0 / 0 / 17 | +0 |
| `test_binop` | 12 / 12 / 0 / 0 / 0 | 12 / 12 / 0 / 0 / 0 | +0 |
| `test_bisect` | 46 / 46 / 0 / 0 / 0 | 46 / 46 / 0 / 0 / 0 | +0 |
| `test_bool` | 31 / 31 / 0 / 0 / 0 | 31 / 31 / 0 / 0 / 0 | +0 |
| `test_buffer` | 95 / 15 / 0 / 0 / 80 | 95 / 15 / 0 / 0 / 80 | +0 |
| `test_bufio` | 4 / 4 / 0 / 0 / 0 | 4 / 4 / 0 / 0 / 0 | +0 |
| `test_build_details` | 17 / 7 / 2 / 0 / 8 | 17 / 7 / 2 / 0 / 8 | +0 |
| `test_builtin` | 147 / 140 / 0 / 0 / 7 | 147 / 140 / 0 / 0 / 7 | +0 |
| `test_bytes` | 整模块跳过（No module named '_testlimitedcapi'） | 整模块跳过（No module named '_testlimitedcapi'） | — |
| `test_bz2` | 102 / 101 / 0 / 0 / 1 | 102 / 101 / 0 / 0 / 1 | +0 |
| `test_c_locale_coercion` | 8 / 7 / 0 / 0 / 1 | 8 / 7 / 0 / 0 / 1 | +0 |
| `test_calendar` | 79 / 79 / 0 / 0 / 0 | 79 / 79 / 0 / 0 / 0 | +0 |
| `test_call` | 189 / 57 / 0 / 1 / 131 | 189 / 57 / 0 / 1 / 131 | +0 |
| `test_capi` | 整模块跳过（requires test modules） | 整模块跳过（requires test modules） | — |
| `test_cext` | 0 / 0 / 0 / 0 / 0（全跳过或模块内跳过） | 0 / 0 / 0 / 0 / 0（全跳过或模块内跳过） | +0 |
| `test_charmapcodec` | 4 / 4 / 0 / 0 / 0 | 4 / 4 / 0 / 0 / 0 | +0 |
| `test_class` | 导入异常（(uncaught exception)） | 导入异常（(uncaught exception)） | — |
| `test_clinic` | 整模块跳过（clinic directory could not be found） | 整模块跳过（clinic directory could not be found） | — |
| `test_cmath` | 33 / 32 / 0 / 0 / 1 | 33 / 32 / 0 / 0 / 1 | +0 |
| `test_cmd` | 5 / 5 / 0 / 0 / 0 | 5 / 5 / 0 / 0 / 0 | +0 |
| `test_cmd_line` | 79 / 66 / 0 / 0 / 13 | 79 / 66 / 0 / 0 / 13 | +0 |
| `test_cmd_line_script` | 49 / 49 / 0 / 0 / 0 | 49 / 49 / 0 / 0 / 0 | +0 |
| `test_code` | 37 / 28 / 0 / 0 / 9 | 37 / 28 / 0 / 0 / 9 | +0 |
| `test_code_module` | 18 / 18 / 0 / 0 / 0 | 18 / 18 / 0 / 0 / 0 | +0 |
| `test_codeccallbacks` | 44 / 44 / 0 / 0 / 0 | 44 / 44 / 0 / 0 / 0 | +0 |
| `test_codecencodings_cn` | 76 / 74 / 0 / 0 / 2 | 76 / 74 / 0 / 0 / 2 | +0 |
| `test_codecencodings_hk` | 19 / 19 / 0 / 0 / 0 | 19 / 19 / 0 / 0 / 0 | +0 |
| `test_codecencodings_iso2022` | 95 / 94 / 0 / 0 / 1 | 95 / 94 / 0 / 0 / 1 | +0 |
| `test_codecencodings_jp` | 133 / 133 / 0 / 0 / 0 | 133 / 133 / 0 / 0 / 0 | +0 |
| `test_codecencodings_kr` | 57 / 57 / 0 / 0 / 0 | 57 / 57 / 0 / 0 / 0 | +0 |
| `test_codecencodings_tw` | 19 / 19 / 0 / 0 / 0 | 19 / 19 / 0 / 0 / 0 | +0 |
| `test_codecmaps_cn` | 9 / 0 / 0 / 0 / 9 | 9 / 0 / 0 / 0 / 9 | +0 |
| `test_codecmaps_hk` | 3 / 0 / 0 / 0 / 3 | 3 / 0 / 0 / 0 / 3 | +0 |
| `test_codecmaps_jp` | 15 / 0 / 0 / 0 / 15 | 15 / 0 / 0 / 0 / 15 | +0 |
| `test_codecmaps_kr` | 9 / 0 / 0 / 0 / 9 | 9 / 0 / 0 / 0 / 9 | +0 |
| `test_codecmaps_tw` | 6 / 0 / 0 / 0 / 6 | 6 / 0 / 0 / 0 / 6 | +0 |
| `test_codecs` | 288 / 266 / 0 / 0 / 22 | 288 / 266 / 0 / 0 / 22 | +0 |
| `test_codeop` | 13 / 13 / 0 / 0 / 0 | 13 / 13 / 0 / 0 / 0 | +0 |
| `test_collections` | 116 / 115 / 0 / 0 / 1 | 116 / 115 / 0 / 0 / 1 | +0 |
| `test_colorsys` | 8 / 8 / 0 / 0 / 0 | 8 / 8 / 0 / 0 / 0 | +0 |
| `test_compare` | 16 / 16 / 0 / 0 / 0 | 16 / 16 / 0 / 0 / 0 | +0 |
| `test_compile` | 崩溃（SIGSEGV） | 崩溃（SIGSEGV） | — |
| `test_compileall` | 整模块跳过（No module named '_testmultiphase'） | 整模块跳过（No module named '_testmultiphase'） | — |
| `test_compiler_assemble` | 3 / 0 / 0 / 0 / 3 | 3 / 0 / 0 / 0 / 3 | +0 |
| `test_compiler_codegen` | 5 / 0 / 0 / 0 / 5 | 5 / 0 / 0 / 0 / 5 | +0 |
| `test_complex` | 38 / 37 / 0 / 0 / 1 | 38 / 37 / 0 / 0 / 1 | +0 |
| `test_configparser` | 383 / 378 / 0 / 0 / 5 | 383 / 378 / 0 / 0 / 5 | +0 |
| `test_contains` | 4 / 4 / 0 / 0 / 0 | 4 / 4 / 0 / 0 / 0 | +0 |
| `test_context` | 58 / 34 / 0 / 0 / 24 | 58 / 34 / 0 / 0 / 24 | +0 |
| `test_contextlib` | 91 / 91 / 0 / 0 / 0 | 91 / 91 / 0 / 0 / 0 | +0 |
| `test_contextlib_async` | 58 / 58 / 0 / 0 / 0 | 58 / 58 / 0 / 0 / 0 | +0 |
| `test_copy` | 崩溃（SIGSEGV） | 崩溃（SIGSEGV） | — |
| `test_copyreg` | 6 / 6 / 0 / 0 / 0 | 6 / 6 / 0 / 0 / 0 | +0 |
| `test_coroutines` | 100 / 97 / 0 / 0 / 3 | 100 / 97 / 0 / 0 / 3 | +0 |
| `test_cprofile` | 27 / 27 / 0 / 0 / 0 | 27 / 27 / 0 / 0 / 0 | +0 |
| `test_crossinterp` | 整模块跳过（No module named '_testinternalcapi'） | 整模块跳过（No module named '_testinternalcapi'） | — |
| `test_csv` | 134 / 130 / 0 / 0 / 4 | 134 / 130 / 0 / 0 / 4 | +0 |
| `test_ctypes` | 整模块跳过（No module named '_ctypes'） | 整模块跳过（No module named '_ctypes'） | — |
| `test_curses` | 整模块跳过（Use of the 'curses' resource not enabled） | 整模块跳过（Use of the 'curses' resource not enabled） | — |
| `test_dataclasses` | 280 / 279 / 0 / 0 / 1 | 280 / 279 / 0 / 0 / 1 | +0 |
| `test_datetime` | 1106 / 1018 / 0 / 0 / 88 | 1106 / 1018 / 0 / 0 / 88 | +0 |
| `test_dbm` | 32 / 31 / 0 / 0 / 1 | 32 / 31 / 0 / 0 / 1 | +0 |
| `test_dbm_dumb` | 27 / 27 / 0 / 0 / 0 | 27 / 27 / 0 / 0 / 0 | +0 |
| `test_dbm_gnu` | 整模块跳过（No module named '_gdbm'） | 整模块跳过（No module named '_gdbm'） | — |
| `test_dbm_ndbm` | 整模块跳过（No module named '_dbm'） | 整模块跳过（No module named '_dbm'） | — |
| `test_dbm_sqlite3` | 30 / 25 / 0 / 0 / 5 | 30 / 25 / 0 / 0 / 5 | +0 |
| `test_decimal` | 739 / 731 / 0 / 0 / 8 | 739 / 731 / 0 / 0 / 8 | +0 |
| `test_decorators` | 16 / 16 / 0 / 0 / 0 | 16 / 16 / 0 / 0 / 0 | +0 |
| `test_defaultdict` | 13 / 13 / 0 / 0 / 0 | 13 / 13 / 0 / 0 / 0 | +0 |
| `test_deque` | 82 / 80 / 0 / 0 / 2 | 82 / 80 / 0 / 0 / 2 | +0 |
| `test_descr` | 崩溃（SIGSEGV） | 崩溃（SIGSEGV） | — |
| `test_descrtut` | 8 / 8 / 0 / 0 / 0 | 8 / 8 / 0 / 0 / 0 | +0 |
| `test_devpoll` | 整模块跳过（test works only on Solaris OS family） | 整模块跳过（test works only on Solaris OS family） | — |
| `test_dict` | 崩溃（SIGSEGV） | 崩溃（SIGSEGV） | — |
| `test_dictcomps` | 10 / 10 / 0 / 0 / 0 | 10 / 10 / 0 / 0 / 0 | +0 |
| `test_dictviews` | 崩溃（SIGSEGV） | 崩溃（SIGSEGV） | — |
| `test_difflib` | 59 / 59 / 0 / 0 / 0 | 59 / 59 / 0 / 0 / 0 | +0 |
| `test_dis` | 145 / 123 / 0 / 0 / 22 | 145 / 123 / 0 / 0 / 22 | +0 |
| `test_doctest` | 73 / 73 / 0 / 0 / 0 | 73 / 73 / 0 / 0 / 0 | +0 |
| `test_docxmlrpc` | 9 / 9 / 0 / 0 / 0 | 9 / 9 / 0 / 0 / 0 | +0 |
| `test_dtrace` | 整模块跳过（CPython must be configured with the --with-dtrace option） | 整模块跳过（CPython must be configured with the --with-dtrace option） | — |
| `test_dynamic` | 11 / 11 / 0 / 0 / 0 | 11 / 11 / 0 / 0 / 0 | +0 |
| `test_dynamicclassattribute` | 12 / 11 / 0 / 0 / 1 | 12 / 11 / 0 / 0 / 1 | +0 |
| `test_eintr` | 1 / 0 / 0 / 0 / 1 | 1 / 0 / 0 / 0 / 1 | +0 |
| `test_email` | 1809 / 1802 / 0 / 0 / 7 | 1809 / 1802 / 0 / 0 / 7 | +0 |
| `test_embed` | 84 / 0 / 0 / 0 / 84 | 84 / 0 / 0 / 0 / 84 | +0 |
| `test_ensurepip` | 32 / 32 / 0 / 0 / 0 | 32 / 32 / 0 / 0 / 0 | +0 |
| `test_enum` | 1081 / 1077 / 0 / 0 / 4 | 1081 / 1077 / 0 / 0 / 4 | +0 |
| `test_enumerate` | 105 / 105 / 0 / 0 / 0 | 105 / 105 / 0 / 0 / 0 | +0 |
| `test_eof` | 6 / 6 / 0 / 0 / 0 | 6 / 6 / 0 / 0 / 0 | +0 |
| `test_epoll` | 10 / 10 / 0 / 0 / 0 | 10 / 10 / 0 / 0 / 0 | +0 |
| `test_errno` | 3 / 3 / 0 / 0 / 0 | 3 / 3 / 0 / 0 / 0 | +0 |
| `test_except_star` | 60 / 60 / 0 / 0 / 0 | 60 / 60 / 0 / 0 / 0 | +0 |
| `test_exception_group` | 崩溃（SIGSEGV） | 崩溃（SIGSEGV） | — |
| `test_exception_hierarchy` | 16 / 15 / 0 / 0 / 1 | 16 / 15 / 0 / 0 / 1 | +0 |
| `test_exception_variations` | 30 / 30 / 0 / 0 / 0 | 30 / 30 / 0 / 0 / 0 | +0 |
| `test_exceptions` | 113 / 98 / 0 / 0 / 15 | 113 / 98 / 0 / 0 / 15 | +0 |
| `test_extcall` | 1 / 1 / 0 / 0 / 0 | 1 / 1 / 0 / 0 / 0 | +0 |
| `test_external_inspection` | 25 / 0 / 5 / 19 / 3 | 25 / 0 / 5 / 19 / 3 | +0 |
| `test_faulthandler` | 48 / 36 / 2 / 0 / 10 | 48 / 36 / 2 / 0 / 10 | +0 |
| `test_file` | 36 / 36 / 0 / 0 / 0 | 36 / 36 / 0 / 0 / 0 | +0 |
| `test_file_eintr` | 18 / 18 / 0 / 0 / 0 | 18 / 18 / 0 / 0 / 0 | +0 |
| `test_filecmp` | 16 / 16 / 0 / 0 / 0 | 16 / 16 / 0 / 0 / 0 | +0 |
| `test_fileinput` | 57 / 57 / 0 / 0 / 0 | 57 / 57 / 0 / 0 / 0 | +0 |
| `test_fileio` | 100 / 97 / 0 / 0 / 3 | 100 / 97 / 0 / 0 / 3 | +0 |
| `test_fileutils` | 整模块跳过（No module named '_testinternalcapi'） | 整模块跳过（No module named '_testinternalcapi'） | — |
| `test_finalization` | 18 / 13 / 0 / 0 / 5 | 18 / 13 / 0 / 0 / 5 | +0 |
| `test_float` | 54 / 52 / 0 / 0 / 2 | 54 / 52 / 0 / 0 / 2 | +0 |
| `test_flufl` | 4 / 4 / 0 / 0 / 0 | 4 / 4 / 0 / 0 / 0 | +0 |
| `test_fnmatch` | 24 / 24 / 0 / 0 / 0 | 24 / 24 / 0 / 0 / 0 | +0 |
| `test_fork1` | 4 / 4 / 0 / 0 / 0 | 4 / 4 / 0 / 0 / 0 | +0 |
| `test_format` | 19 / 17 / 0 / 0 / 2 | 19 / 17 / 0 / 0 / 2 | +0 |
| `test_fractions` | 50 / 50 / 0 / 0 / 0 | 50 / 50 / 0 / 0 / 0 | +0 |
| `test_frame` | 崩溃（SIGSEGV） | 崩溃（SIGSEGV） | — |
| `test_frozen` | 3 / 3 / 0 / 0 / 0 | 3 / 3 / 0 / 0 / 0 | +0 |
| `test_fstring` | 95 / 94 / 0 / 0 / 1 | 95 / 94 / 0 / 0 / 1 | +0 |
| `test_ftplib` | 96 / 95 / 0 / 0 / 1 | 96 / 95 / 0 / 0 / 1 | +0 |
| `test_funcattrs` | 38 / 38 / 0 / 0 / 0 | 38 / 38 / 0 / 0 / 0 | +0 |
| `test_functools` | 325 / 325 / 0 / 0 / 0 | 325 / 325 / 0 / 0 / 0 | +0 |
| `test_gc` | 59 / 51 / 0 / 0 / 8 | 59 / 51 / 0 / 0 / 8 | +0 |
| `test_generated_cases` | 整模块跳过（cases_generator directory could not be found） | 整模块跳过（cases_generator directory could not be found） | — |
| `test_generator_stop` | 2 / 2 / 0 / 0 / 0 | 2 / 2 / 0 / 0 / 0 | +0 |
| `test_generators` | 59 / 58 / 0 / 0 / 1 | 59 / 58 / 0 / 0 / 1 | +0 |
| `test_genericalias` | 37 / 37 / 0 / 0 / 0 | 37 / 37 / 0 / 0 / 0 | +0 |
| `test_genericclass` | 22 / 21 / 0 / 0 / 1 | 22 / 21 / 0 / 0 / 1 | +0 |
| `test_genericpath` | 25 / 25 / 0 / 0 / 0 | 25 / 25 / 0 / 0 / 0 | +0 |
| `test_genexps` | 1 / 1 / 0 / 0 / 0 | 1 / 1 / 0 / 0 / 0 | +0 |
| `test_getopt` | 10 / 9 / 0 / 0 / 1 | 10 / 9 / 0 / 0 / 1 | +0 |
| `test_getpass` | 24 / 24 / 0 / 0 / 0 | 24 / 24 / 0 / 0 / 0 | +0 |
| `test_getpath` | 导入异常（(uncaught exception)） | 导入异常（(uncaught exception)） | — |
| `test_gettext` | 74 / 74 / 0 / 0 / 0 | 74 / 74 / 0 / 0 / 0 | +0 |
| `test_global` | 20 / 20 / 0 / 0 / 0 | 20 / 20 / 0 / 0 / 0 | +0 |
| `test_grammar` | 75 / 75 / 0 / 0 / 0 | 75 / 75 / 0 / 0 / 0 | +0 |
| `test_graphlib` | 17 / 17 / 0 / 0 / 0 | 17 / 17 / 0 / 0 / 0 | +0 |
| `test_grp` | 3 / 3 / 0 / 0 / 0 | 3 / 3 / 0 / 0 / 0 | +0 |
| `test_gzip` | 76 / 76 / 0 / 0 / 0 | 76 / 76 / 0 / 0 / 0 | +0 |
| `test_hash` | 30 / 30 / 0 / 0 / 0 | 30 / 30 / 0 / 0 / 0 | +0 |
| `test_hashlib` | 90 / 77 / 0 / 0 / 13 | 90 / 77 / 0 / 0 / 13 | +0 |
| `test_heapq` | 69 / 69 / 0 / 0 / 0 | 69 / 69 / 0 / 0 / 0 | +0 |
| `test_hmac` | 146 / 143 / 0 / 0 / 3 | 146 / 143 / 0 / 0 / 3 | +0 |
| `test_html` | 2 / 2 / 0 / 0 / 0 | 2 / 2 / 0 / 0 / 0 | +0 |
| `test_htmlparser` | 68 / 66 / 0 / 0 / 2 | 68 / 66 / 0 / 0 / 2 | +0 |
| `test_http_cookiejar` | 81 / 81 / 0 / 0 / 0 | 81 / 81 / 0 / 0 / 0 | +0 |
| `test_http_cookies` | 33 / 32 / 0 / 0 / 1 | 33 / 32 / 0 / 0 / 1 | +0 |
| `test_httplib` | 148 / 143 / 0 / 0 / 5 | 148 / 143 / 0 / 0 / 5 | +0 |
| `test_idle` | 整模块跳过（No module named 'tkinter'） | 整模块跳过（No module named 'tkinter'） | — |
| `test_imaplib` | 234 / 231 / 0 / 0 / 3 | 234 / 231 / 0 / 0 / 3 | +0 |
| `test_import` | 整模块跳过（No module named '_testmultiphase'） | 整模块跳过（No module named '_testmultiphase'） | — |
| `test_importlib` | 335 / 297 / 0 / 0 / 38 | 335 / 297 / 0 / 0 / 38 | +0 |
| `test_index` | 55 / 55 / 0 / 0 / 0 | 55 / 55 / 0 / 0 / 0 | +0 |
| `test_int` | 52 / 47 / 0 / 0 / 5 | 52 / 47 / 0 / 0 / 5 | +0 |
| `test_int_literal` | 6 / 6 / 0 / 0 / 0 | 6 / 6 / 0 / 0 / 0 | +0 |
| `test_interpreters` | 174 / 148 / 0 / 25 / 24 | 174 / 148 / 0 / 25 / 24 | +0 |
| `test_io` | 675 / 655 / 0 / 2 / 18 | 675 / 655 / 0 / 2 / 18 | +0 |
| `test_ioctl` | 10 / 8 / 2 / 0 / 0 | 10 / 10 / 0 / 0 / 0 | +2 |
| `test_ipaddress` | 211 / 211 / 0 / 0 / 0 | 211 / 211 / 0 / 0 / 0 | +0 |
| `test_isinstance` | 崩溃（SIGSEGV） | 崩溃（SIGSEGV） | — |
| `test_iter` | 57 / 57 / 0 / 0 / 0 | 57 / 57 / 0 / 0 / 0 | +0 |
| `test_iterlen` | 22 / 22 / 0 / 0 / 0 | 22 / 22 / 0 / 0 / 0 | +0 |
| `test_itertools` | 137 / 128 / 0 / 0 / 9 | 137 / 128 / 0 / 0 / 9 | +0 |
| `test_json` | 崩溃（SIGSEGV） | 崩溃（SIGSEGV） | — |
| `test_keyword` | 11 / 11 / 0 / 0 / 0 | 11 / 11 / 0 / 0 / 0 | +0 |
| `test_keywordonlyarg` | 11 / 11 / 0 / 0 / 0 | 11 / 11 / 0 / 0 / 0 | +0 |
| `test_kqueue` | 整模块跳过（test works only on BSD） | 整模块跳过（test works only on BSD） | — |
| `test_largefile` | 0 / 0 / 0 / 0 / 0（全跳过或模块内跳过） | 0 / 0 / 0 / 0 / 0（全跳过或模块内跳过） | +0 |
| `test_launcher` | 整模块跳过（test only applies to Windows） | 整模块跳过（test only applies to Windows） | — |
| `test_linecache` | 36 / 36 / 0 / 0 / 0 | 36 / 36 / 0 / 0 / 0 | +0 |
| `test_list` | 崩溃（SIGSEGV） | 崩溃（SIGSEGV） | — |
| `test_listcomps` | 66 / 66 / 0 / 0 / 0 | 66 / 66 / 0 / 0 / 0 | +0 |
| `test_lltrace` | 3 / 0 / 0 / 0 / 3 | 3 / 0 / 0 / 0 / 3 | +0 |
| `test_locale` | 66 / 63 / 0 / 0 / 3 | 66 / 63 / 0 / 0 / 3 | +0 |
| `test_logging` | 279 / 271 / 0 / 0 / 8 | 279 / 271 / 0 / 0 / 8 | +0 |
| `test_long` | 48 / 48 / 0 / 0 / 0 | 48 / 48 / 0 / 0 / 0 | +0 |
| `test_longexp` | 1 / 1 / 0 / 0 / 0 | 1 / 1 / 0 / 0 / 0 | +0 |
| `test_lzma` | 121 / 120 / 0 / 0 / 1 | 121 / 120 / 0 / 0 / 1 | +0 |
| `test_mailbox` | 378 / 378 / 0 / 0 / 0 | 378 / 378 / 0 / 0 / 0 | +0 |
| `test_marshal` | 79 / 64 / 0 / 1 / 14 | 79 / 64 / 0 / 1 / 14 | +0 |
| `test_math` | 89 / 85 / 0 / 0 / 4 | 89 / 85 / 0 / 0 / 4 | +0 |
| `test_math_property` | 2 / 0 / 0 / 0 / 2 | 2 / 0 / 0 / 0 / 2 | +0 |
| `test_memoryio` | 188 / 185 / 0 / 0 / 3 | 188 / 185 / 0 / 0 / 3 | +0 |
| `test_memoryview` | 171 / 151 / 0 / 0 / 20 | 171 / 151 / 0 / 0 / 20 | +0 |
| `test_metaclass` | 1 / 1 / 0 / 0 / 0 | 1 / 1 / 0 / 0 / 0 | +0 |
| `test_mimetypes` | 46 / 43 / 0 / 0 / 3 | 46 / 43 / 0 / 0 / 3 | +0 |
| `test_minidom` | 133 / 132 / 0 / 0 / 1 | 133 / 132 / 0 / 0 / 1 | +0 |
| `test_module` | 39 / 39 / 0 / 0 / 0 | 39 / 39 / 0 / 0 / 0 | +0 |
| `test_modulefinder` | 17 / 17 / 0 / 0 / 0 | 17 / 17 / 0 / 0 / 0 | +0 |
| `test_monitoring` | 89 / 50 / 36 / 0 / 3 | 89 / 50 / 36 / 0 / 3 | +0 |
| `test_msvcrt` | 整模块跳过（windows related tests） | 整模块跳过（windows related tests） | — |
| `test_multibytecodec` | 39 / 37 / 0 / 0 / 2 | 39 / 37 / 0 / 0 / 2 | +0 |
| `test_named_expressions` | 74 / 74 / 0 / 0 / 0 | 74 / 74 / 0 / 0 / 0 | +0 |
| `test_netrc` | 24 / 23 / 0 / 0 / 1 | 24 / 23 / 0 / 0 / 1 | +0 |
| `test_ntpath` | 108 / 82 / 0 / 0 / 26 | 108 / 82 / 0 / 0 / 26 | +0 |
| `test_nturl2path` | 6 / 6 / 0 / 0 / 0 | 6 / 6 / 0 / 0 / 0 | +0 |
| `test_numeric_tower` | 9 / 9 / 0 / 0 / 0 | 9 / 9 / 0 / 0 / 0 | +0 |
| `test_opcache` | 整模块跳过（No module named '_testinternalcapi'） | 整模块跳过（No module named '_testinternalcapi'） | — |
| `test_opcodes` | 8 / 8 / 0 / 0 / 0 | 8 / 8 / 0 / 0 / 0 | +0 |
| `test_openpty` | 1 / 1 / 0 / 0 / 0 | 1 / 1 / 0 / 0 / 0 | +0 |
| `test_operator` | 112 / 112 / 0 / 0 / 0 | 112 / 112 / 0 / 0 / 0 | +0 |
| `test_optimizer` | 整模块跳过（No module named '_testinternalcapi'） | 整模块跳过（No module named '_testinternalcapi'） | — |
| `test_optparse` | 154 / 153 / 0 / 0 / 1 | 154 / 153 / 0 / 0 / 1 | +0 |
| `test_ordered_dict` | 299 / 297 / 0 / 0 / 2 | 299 / 297 / 0 / 0 / 2 | +0 |
| `test_osx_env` | 1 / 0 / 0 / 0 / 1 | 1 / 0 / 0 / 0 / 1 | +0 |
| `test_patma` | 328 / 328 / 0 / 0 / 0 | 328 / 328 / 0 / 0 / 0 | +0 |
| `test_pdb` | 215 / 215 / 0 / 0 / 0 | 215 / 215 / 0 / 0 / 0 | +0 |
| `test_peepholer` | 142 / 51 / 0 / 0 / 91 | 142 / 51 / 0 / 0 / 91 | +0 |
| `test_peg_generator` | 整模块跳过（Use of the 'cpu' resource not enabled） | 整模块跳过（Use of the 'cpu' resource not enabled） | — |
| `test_pep646_syntax` | 1 / 1 / 0 / 0 / 0 | 1 / 1 / 0 / 0 / 0 | +0 |
| `test_perf_profiler` | 整模块跳过（perf trampoline profiling not supported） | 整模块跳过（perf trampoline profiling not supported） | — |
| `test_perfmaps` | 整模块跳过（requires _testinternalcapi） | 整模块跳过（requires _testinternalcapi） | — |
| `test_pickle` | 1014 / 978 / 2 / 0 / 35 | 1014 / 978 / 2 / 0 / 35 | +0 |
| `test_picklebuffer` | 9 / 6 / 0 / 0 / 3 | 9 / 6 / 0 / 0 / 3 | +0 |
| `test_pickletools` | 190 / 177 / 0 / 0 / 13 | 190 / 177 / 0 / 0 / 13 | +0 |
| `test_pkg` | 8 / 8 / 0 / 0 / 0 | 8 / 8 / 0 / 0 / 0 | +0 |
| `test_pkgutil` | 整模块跳过（No module named '_testmultiphase'） | 整模块跳过（No module named '_testmultiphase'） | — |
| `test_platform` | 39 / 34 / 1 / 0 / 4 | 39 / 34 / 1 / 0 / 4 | +0 |
| `test_plistlib` | 71 / 69 / 0 / 0 / 2 | 71 / 69 / 0 / 0 / 2 | +0 |
| `test_poll` | 7 / 5 / 0 / 0 / 2 | 7 / 5 / 0 / 0 / 2 | +0 |
| `test_popen` | 5 / 5 / 0 / 0 / 0 | 5 / 5 / 0 / 0 / 0 | +0 |
| `test_poplib` | 71 / 71 / 0 / 0 / 0 | 71 / 71 / 0 / 0 / 0 | +0 |
| `test_positional_only_arg` | 28 / 28 / 0 / 0 / 0 | 28 / 28 / 0 / 0 / 0 | +0 |
| `test_posixpath` | 94 / 90 / 0 / 0 / 4 | 94 / 90 / 0 / 0 / 4 | +0 |
| `test_pow` | 7 / 7 / 0 / 0 / 0 | 7 / 7 / 0 / 0 / 0 | +0 |
| `test_pprint` | 45 / 45 / 0 / 0 / 0 | 45 / 45 / 0 / 0 / 0 | +0 |
| `test_print` | 9 / 9 / 0 / 0 / 0 | 9 / 9 / 0 / 0 / 0 | +0 |
| `test_profile` | 7 / 7 / 0 / 0 / 0 | 7 / 7 / 0 / 0 / 0 | +0 |
| `test_property` | 31 / 29 / 0 / 0 / 2 | 31 / 29 / 0 / 0 / 2 | +0 |
| `test_pstats` | 13 / 13 / 0 / 0 / 0 | 13 / 13 / 0 / 0 / 0 | +0 |
| `test_pulldom` | 11 / 11 / 0 / 0 / 0 | 11 / 11 / 0 / 0 / 0 | +0 |
| `test_pwd` | 3 / 3 / 0 / 0 / 0 | 3 / 3 / 0 / 0 / 0 | +0 |
| `test_py_compile` | 34 / 32 / 0 / 0 / 2 | 34 / 32 / 0 / 0 / 2 | +0 |
| `test_pyclbr` | 整模块跳过（No module named '_testmultiphase'） | 整模块跳过（No module named '_testmultiphase'） | — |
| `test_pyexpat` | 86 / 83 / 0 / 0 / 3 | 86 / 83 / 0 / 0 / 3 | +0 |
| `test_pyrepl` | 256 / 213 / 0 / 0 / 43 | 256 / 213 / 0 / 0 / 43 | +0 |
| `test_queue` | 164 / 158 / 0 / 0 / 6 | 164 / 158 / 0 / 0 / 6 | +0 |
| `test_quopri` | 11 / 11 / 0 / 0 / 0 | 11 / 11 / 0 / 0 / 0 | +0 |
| `test_raise` | 37 / 37 / 0 / 0 / 0 | 37 / 37 / 0 / 0 / 0 | +0 |
| `test_random` | 116 / 114 / 0 / 0 / 2 | 116 / 114 / 0 / 0 / 2 | +0 |
| `test_range` | 29 / 29 / 0 / 0 / 0 | 29 / 29 / 0 / 0 / 0 | +0 |
| `test_re` | 166 / 162 / 0 / 0 / 4 | 166 / 162 / 0 / 0 / 4 | +0 |
| `test_readline` | 整模块跳过（No module named 'readline'） | 整模块跳过（No module named 'readline'） | — |
| `test_regrtest` | 122 / 114 / 0 / 0 / 8 | 122 / 114 / 0 / 0 / 8 | +0 |
| `test_remote_pdb` | 46 / 43 / 0 / 2 / 1 | 46 / 43 / 0 / 2 / 1 | +0 |
| `test_repl` | 18 / 17 / 0 / 0 / 1 | 18 / 17 / 0 / 0 / 1 | +0 |
| `test_reprlib` | 33 / 31 / 0 / 0 / 2 | 33 / 31 / 0 / 0 / 2 | +0 |
| `test_resource` | 13 / 13 / 0 / 0 / 0 | 13 / 13 / 0 / 0 / 0 | +0 |
| `test_richcmp` | 11 / 11 / 0 / 0 / 0 | 11 / 11 / 0 / 0 / 0 | +0 |
| `test_rlcompleter` | 11 / 11 / 0 / 0 / 0 | 11 / 11 / 0 / 0 / 0 | +0 |
| `test_robotparser` | 107 / 107 / 0 / 0 / 0 | 107 / 107 / 0 / 0 / 0 | +0 |
| `test_runpy` | 40 / 39 / 0 / 0 / 1 | 40 / 39 / 0 / 0 / 1 | +0 |
| `test_sax` | 191 / 191 / 0 / 0 / 0 | 191 / 191 / 0 / 0 / 0 | +0 |
| `test_sched` | 11 / 11 / 0 / 0 / 0 | 11 / 11 / 0 / 0 / 0 | +0 |
| `test_scope` | 41 / 41 / 0 / 0 / 0 | 41 / 41 / 0 / 0 / 0 | +0 |
| `test_script_helper` | 10 / 10 / 0 / 0 / 0 | 10 / 10 / 0 / 0 / 0 | +0 |
| `test_secrets` | 11 / 11 / 0 / 0 / 0 | 11 / 11 / 0 / 0 / 0 | +0 |
| `test_set` | 630 / 630 / 0 / 0 / 0 | 630 / 630 / 0 / 0 / 0 | +0 |
| `test_setcomps` | 2 / 2 / 0 / 0 / 0 | 2 / 2 / 0 / 0 / 0 | +0 |
| `test_shelve` | 266 / 266 / 0 / 0 / 0 | 266 / 266 / 0 / 0 / 0 | +0 |
| `test_shlex` | 45 / 45 / 0 / 0 / 0 | 45 / 45 / 0 / 0 / 0 | +0 |
| `test_site` | 43 / 37 / 0 / 0 / 6 | 43 / 37 / 0 / 0 / 6 | +0 |
| `test_slice` | 11 / 11 / 0 / 0 / 0 | 11 / 11 / 0 / 0 / 0 | +0 |
| `test_smtplib` | 85 / 85 / 0 / 0 / 0 | 85 / 85 / 0 / 0 / 0 | +0 |
| `test_smtpnet` | 整模块跳过（Use of the 'network' resource not enabled） | 整模块跳过（Use of the 'network' resource not enabled） | — |
| `test_sort` | 21 / 21 / 0 / 0 / 0 | 21 / 21 / 0 / 0 / 0 | +0 |
| `test_source_encoding` | 94 / 93 / 0 / 0 / 1 | 94 / 93 / 0 / 0 / 1 | +0 |
| `test_sqlite3` | 514 / 506 / 0 / 0 / 8 | 514 / 506 / 0 / 0 / 8 | +0 |
| `test_stable_abi_ctypes` | 整模块跳过（requires _testcapi） | 整模块跳过（requires _testcapi） | — |
| `test_startfile` | 整模块跳过（object <module 'os' (frozen)> has no attribute 'startfile'） | 整模块跳过（object <module 'os' (frozen)> has no attribute 'startfile'） | — |
| `test_statistics` | 400 / 395 / 0 / 0 / 5 | 400 / 395 / 0 / 0 / 5 | +0 |
| `test_str` | 139 / 134 / 0 / 0 / 5 | 139 / 134 / 0 / 0 / 5 | +0 |
| `test_strftime` | 4 / 4 / 0 / 0 / 0 | 4 / 4 / 0 / 0 / 0 | +0 |
| `test_string` | 55 / 55 / 0 / 0 / 0 | 55 / 55 / 0 / 0 / 0 | +0 |
| `test_string_literals` | 20 / 20 / 0 / 0 / 0 | 20 / 20 / 0 / 0 / 0 | +0 |
| `test_stringprep` | 1 / 1 / 0 / 0 / 0 | 1 / 1 / 0 / 0 / 0 | +0 |
| `test_strptime` | 57 / 53 / 0 / 0 / 4 | 57 / 53 / 0 / 0 / 4 | +0 |
| `test_strtod` | 9 / 8 / 0 / 0 / 1 | 9 / 8 / 0 / 0 / 1 | +0 |
| `test_struct` | 44 / 41 / 8 / 0 / 2 | 44 / 41 / 8 / 0 / 2 | +0 |
| `test_structseq` | 25 / 25 / 0 / 0 / 0 | 25 / 25 / 0 / 0 / 0 | +0 |
| `test_subclassinit` | 17 / 17 / 0 / 0 / 0 | 17 / 17 / 0 / 0 / 0 | +0 |
| `test_sundry` | 1 / 1 / 0 / 0 / 0 | 1 / 1 / 0 / 0 / 0 | +0 |
| `test_super` | 40 / 37 / 0 / 0 / 3 | 40 / 37 / 0 / 0 / 3 | +0 |
| `test_support` | 72 / 69 / 0 / 0 / 3 | 72 / 69 / 0 / 0 / 3 | +0 |
| `test_symtable` | 36 / 36 / 0 / 0 / 0 | 36 / 36 / 0 / 0 / 0 | +0 |
| `test_syntax` | 48 / 48 / 0 / 0 / 0 | 48 / 48 / 0 / 0 / 0 | +0 |
| `test_sys` | 103 / 69 / 3 / 8 / 23 | 103 / 69 / 3 / 8 / 23 | +0 |
| `test_sys_setprofile` | 29 / 29 / 0 / 0 / 0 | 29 / 29 / 0 / 0 / 0 | +0 |
| `test_sys_settrace` | 448 / 437 / 0 / 0 / 11 | 448 / 437 / 0 / 0 / 11 | +0 |
| `test_sysconfig` | 39 / 31 / 3 / 0 / 5 | 39 / 31 / 3 / 0 / 5 | +0 |
| `test_syslog` | 13 / 10 / 0 / 0 / 3 | 13 / 10 / 0 / 0 / 3 | +0 |
| `test_tabnanny` | 20 / 20 / 0 / 0 / 0 | 20 / 20 / 0 / 0 / 0 | +0 |
| `test_tarfile` | 768 / 764 / 0 / 0 / 4 | 768 / 764 / 0 / 0 / 4 | +0 |
| `test_tcl` | 整模块跳过（No module named '_tkinter'） | 整模块跳过（No module named '_tkinter'） | — |
| `test_termios` | 21 / 17 / 4 / 0 / 0 | 21 / 21 / 0 / 0 / 0 | +4 |
| `test_textwrap` | 68 / 68 / 0 / 0 / 0 | 68 / 68 / 0 / 0 / 0 | +0 |
| `test_thread` | 35 / 35 / 0 / 0 / 0 | 35 / 35 / 0 / 0 / 0 | +0 |
| `test_thread_local_bytecode` | 整模块跳过（No module named '_testinternalcapi'） | 整模块跳过（No module named '_testinternalcapi'） | — |
| `test_threadedtempfile` | 1 / 0 / 0 / 0 / 1 | 1 / 0 / 0 / 0 / 1 | +0 |
| `test_threading_local` | 22 / 20 / 0 / 0 / 2 | 22 / 20 / 0 / 0 / 2 | +0 |
| `test_threadsignals` | 6 / 4 / 0 / 0 / 2 | 6 / 4 / 0 / 0 / 2 | +0 |
| `test_time` | 64 / 48 / 0 / 1 / 15 | 64 / 49 / 0 / 0 / 15 | +1 |
| `test_timeit` | 41 / 41 / 0 / 0 / 0 | 41 / 41 / 0 / 0 / 0 | +0 |
| `test_timeout` | 0 / 0 / 0 / 0 / 0（全跳过或模块内跳过） | 0 / 0 / 0 / 0 / 0（全跳过或模块内跳过） | +0 |
| `test_tkinter` | 整模块跳过（No module named '_tkinter'） | 整模块跳过（No module named '_tkinter'） | — |
| `test_tokenize` | 132 / 132 / 0 / 0 / 0 | 132 / 132 / 0 / 0 / 0 | +0 |
| `test_tomllib` | 18 / 18 / 0 / 0 / 0 | 18 / 18 / 0 / 0 / 0 | +0 |
| `test_tools` | 0 / 0 / 0 / 0 / 0（全跳过或模块内跳过） | 0 / 0 / 0 / 0 / 0（全跳过或模块内跳过） | +0 |
| `test_trace` | 27 / 26 / 0 / 0 / 1 | 27 / 26 / 0 / 0 / 1 | +0 |
| `test_traceback` | 377 / 165 / 0 / 89 / 135 | 377 / 165 / 0 / 89 / 135 | +0 |
| `test_tracemalloc` | 51 / 41 / 0 / 0 / 10 | 51 / 41 / 0 / 0 / 10 | +0 |
| `test_tstring` | 17 / 16 / 0 / 0 / 1 | 17 / 16 / 0 / 0 / 1 | +0 |
| `test_ttk` | 整模块跳过（No module named '_tkinter'） | 整模块跳过（No module named '_tkinter'） | — |
| `test_ttk_textonly` | 整模块跳过（No module named '_tkinter'） | 整模块跳过（No module named '_tkinter'） | — |
| `test_tty` | 4 / 4 / 0 / 0 / 0 | 4 / 4 / 0 / 0 / 0 | +0 |
| `test_tuple` | 崩溃（SIGSEGV） | 崩溃（SIGSEGV） | — |
| `test_turtle` | 整模块跳过（No module named 'turtle'） | 整模块跳过（No module named 'turtle'） | — |
| `test_type_aliases` | 31 / 31 / 0 / 0 / 0 | 31 / 31 / 0 / 0 / 0 | +0 |
| `test_type_annotations` | 49 / 49 / 0 / 0 / 0 | 49 / 49 / 0 / 0 / 0 | +0 |
| `test_type_cache` | 整模块跳过（No module named '_testcapi'） | 整模块跳过（No module named '_testcapi'） | — |
| `test_type_comments` | 18 / 17 / 0 / 0 / 1 | 18 / 17 / 0 / 0 / 1 | +0 |
| `test_type_params` | 109 / 109 / 0 / 0 / 0 | 109 / 109 / 0 / 0 / 0 | +0 |
| `test_typechecks` | 6 / 6 / 0 / 0 / 0 | 6 / 6 / 0 / 0 / 0 | +0 |
| `test_types` | 129 / 128 / 0 / 0 / 1 | 129 / 128 / 0 / 0 / 1 | +0 |
| `test_typing` | 崩溃（SIGSEGV） | 崩溃（SIGSEGV） | — |
| `test_ucn` | 18 / 16 / 0 / 0 / 2 | 18 / 16 / 0 / 0 / 2 | +0 |
| `test_unary` | 6 / 6 / 0 / 0 / 0 | 6 / 6 / 0 / 0 / 0 | +0 |
| `test_unicode_file` | 2 / 2 / 0 / 0 / 0 | 2 / 2 / 0 / 0 / 0 | +0 |
| `test_unicode_file_functions` | 30 / 30 / 0 / 0 / 0 | 30 / 30 / 0 / 0 / 0 | +0 |
| `test_unicode_identifiers` | 3 / 3 / 0 / 0 / 0 | 3 / 3 / 0 / 0 / 0 | +0 |
| `test_unicodedata` | 61 / 56 / 0 / 0 / 5 | 61 / 56 / 0 / 0 / 5 | +0 |
| `test_unittest` | 952 / 948 / 0 / 0 / 4 | 952 / 948 / 0 / 0 / 4 | +0 |
| `test_univnewlines` | 34 / 34 / 0 / 0 / 0 | 34 / 34 / 0 / 0 / 0 | +0 |
| `test_unpack` | 2 / 2 / 0 / 0 / 0 | 2 / 2 / 0 / 0 / 0 | +0 |
| `test_unpack_ex` | 1 / 1 / 0 / 0 / 0 | 1 / 1 / 0 / 0 / 0 | +0 |
| `test_unparse` | 79 / 79 / 0 / 0 / 0 | 79 / 79 / 0 / 0 / 0 | +0 |
| `test_urllib` | 106 / 104 / 0 / 0 / 2 | 106 / 104 / 0 / 0 / 2 | +0 |
| `test_urllib2` | 84 / 81 / 0 / 0 / 3 | 84 / 81 / 0 / 0 / 3 | +0 |
| `test_urllib2net` | 整模块跳过（Use of the 'network' resource not enabled） | 整模块跳过（Use of the 'network' resource not enabled） | — |
| `test_urllib_response` | 4 / 4 / 0 / 0 / 0 | 4 / 4 / 0 / 0 / 0 | +0 |
| `test_urllibnet` | 整模块跳过（Use of the 'network' resource not enabled） | 整模块跳过（Use of the 'network' resource not enabled） | — |
| `test_urlparse` | 77 / 74 / 0 / 0 / 3 | 77 / 74 / 0 / 0 / 3 | +0 |
| `test_userdict` | 崩溃（SIGSEGV） | 崩溃（SIGSEGV） | — |
| `test_userlist` | 崩溃（SIGSEGV） | 崩溃（SIGSEGV） | — |
| `test_userstring` | 71 / 70 / 0 / 0 / 1 | 71 / 70 / 0 / 0 / 1 | +0 |
| `test_utf8_mode` | 12 / 11 / 0 / 0 / 1 | 12 / 11 / 0 / 0 / 1 | +0 |
| `test_utf8source` | 3 / 3 / 0 / 0 / 0 | 3 / 3 / 0 / 0 / 0 | +0 |
| `test_uuid` | 120 / 49 / 0 / 0 / 71 | 120 / 49 / 0 / 0 / 71 | +0 |
| `test_venv` | 42 / 33 / 0 / 0 / 9 | 42 / 33 / 0 / 0 / 9 | +0 |
| `test_wait3` | 3 / 3 / 0 / 0 / 0 | 3 / 3 / 0 / 0 / 0 | +0 |
| `test_wait4` | 2 / 2 / 0 / 0 / 0 | 2 / 2 / 0 / 0 / 0 | +0 |
| `test_warnings` | 201 / 195 / 0 / 0 / 6 | 201 / 195 / 0 / 0 / 6 | +0 |
| `test_wave` | 113 / 113 / 0 / 0 / 0 | 113 / 113 / 0 / 0 / 0 | +0 |
| `test_weakref` | 139 / 133 / 0 / 0 / 6 | 139 / 133 / 0 / 0 / 6 | +0 |
| `test_weakset` | 46 / 46 / 0 / 0 / 0 | 46 / 46 / 0 / 0 / 0 | +0 |
| `test_webbrowser` | 58 / 45 / 0 / 0 / 13 | 58 / 45 / 0 / 0 / 13 | +0 |
| `test_winapi` | 整模块跳过（No module named '_winapi'） | 整模块跳过（No module named '_winapi'） | — |
| `test_winconsoleio` | 整模块跳过（test only relevant on win32） | 整模块跳过（test only relevant on win32） | — |
| `test_winreg` | 整模块跳过（No module named 'winreg'） | 整模块跳过（No module named 'winreg'） | — |
| `test_winsound` | 整模块跳过（Use of the 'audio' resource not enabled） | 整模块跳过（Use of the 'audio' resource not enabled） | — |
| `test_with` | 54 / 54 / 0 / 0 / 0 | 54 / 54 / 0 / 0 / 0 | +0 |
| `test_wmi` | 整模块跳过（No module named '_wmi'） | 整模块跳过（No module named '_wmi'） | — |
| `test_wsgiref` | 45 / 45 / 0 / 0 / 0 | 45 / 45 / 0 / 0 / 0 | +0 |
| `test_xml_dom_minicompat` | 11 / 11 / 0 / 0 / 0 | 11 / 11 / 0 / 0 / 0 | +0 |
| `test_xml_dom_xmlbuilder` | 4 / 4 / 0 / 0 / 0 | 4 / 4 / 0 / 0 / 0 | +0 |
| `test_xml_etree` | 崩溃（SIGSEGV） | 崩溃（SIGSEGV） | — |
| `test_xml_etree_c` | 崩溃（SIGSEGV） | 崩溃（SIGSEGV） | — |
| `test_xmlrpc` | 94 / 85 / 0 / 0 / 9 | 94 / 85 / 0 / 0 / 9 | +0 |
| `test_xpickle` | 整模块跳过（Use of the 'xpickle' resource not enabled） | 整模块跳过（Use of the 'xpickle' resource not enabled） | — |
| `test_xxlimited` | 整模块跳过（No module named 'xxlimited'） | 整模块跳过（No module named 'xxlimited'） | — |
| `test_xxtestfuzz` | 整模块跳过（No module named '_xxtestfuzz'） | 整模块跳过（No module named '_xxtestfuzz'） | — |
| `test_yield_from` | 43 / 43 / 0 / 0 / 0 | 43 / 43 / 0 / 0 / 0 | +0 |
| `test_zipapp` | 36 / 36 / 0 / 0 / 0 | 36 / 36 / 0 / 0 / 0 | +0 |
| `test_zipfile64` | 整模块跳过（test requires loads of disk-space bytes and a long time to run） | 整模块跳过（test requires loads of disk-space bytes and a long time to run） | — |
| `test_zipimport` | 92 / 82 / 0 / 0 / 10 | 92 / 82 / 0 / 0 / 10 | +0 |
| `test_zipimport_support` | 4 / 4 / 0 / 0 / 0 | 4 / 4 / 0 / 0 / 0 | +0 |
| `test_zlib` | 79 / 73 / 0 / 0 / 6 | 79 / 73 / 0 / 0 / 6 | +0 |
| `test_zoneinfo` | 277 / 247 / 0 / 0 / 30 | 277 / 247 / 0 / 0 / 30 | +0 |
| `test_zstd` | 121 / 121 / 0 / 0 / 0 | 121 / 121 / 0 / 0 / 0 | +0 |
