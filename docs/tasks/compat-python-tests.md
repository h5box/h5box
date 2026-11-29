# 任务书：CPython 自带的测试集在盒里跑一遍，按模块分道归类、补内核缺口

> 2026-11-27 写，交给接手的人独立完成（不连工作站），可几个人各领一条道同时做。做完主会话把各道结果并进
> [compat.md](../compat.md) 新的一章与 [status.md](../status.md) 的 Python 一行，删掉任务书与 `docs/compat/python-*.md`。

## 背景

- 项目所有者 11-27 定：先做兼容与稳定。接手的会话没有 C/Rust 工具链，只改 TypeScript 一侧（主要是 `src/kernel`）。
- 盒里是 CPython 3.14.10（`python3.wasm` 加 `python3-lib.tar.gz`，在程序包里）。跑过的只有零散的：`python.test.ts` 与
  `python-cases.ts`、扩展与 wheel 的测试、几个第三方包自带的测试；CPython 自己的测试集没跑过。
- 程序包预计不带 `test` 包：`tools/toolchain/build-python.sh` 用了 `--disable-test-modules`（`_testcapi` 一类也没编），先核实。
  构建时有意去掉的：ctypes、tkinter 与 IDLE、curses、readline、dbm.gnu/ndbm、uuid 的 C 部分（见该脚本的注释）。

## 先读

AGENTS.md、toolchain.md“Python”、`build-python.sh` 文件头、[limits.md](../limits.md)、[testing.md](../testing.md)“怎样加测试”。

## 环境（全新云端容器）

1. `npm install`；v0.6.0 release 的程序包放仓库根目录，照 README 解开：
   `tar -xzf h5box-apps-0.6.0.tar.gz -C demo --strip-components=1 h5box-apps-0.6.0/apps`；`npm run build`。
2. 盒里：`node bin/h5box.mjs --rootfs demo/rootfs.h5img sh`，先 `python3 -VV`、`python3 -c 'import test.support'`。
3. 不带时取同版本的源码包（python.org 的 `Python-3.14.10.tar.xz`，核对官方给的校验和），解出 `Lib/test` 放盒外，
   启动时 `--copy <它>:/usr/lib/python3.14/test`；结果写到 `--mount <盒外目录>:/out`。
4. 跑：`python3 -m test --list-tests` 列全部；`python3 -m test -j2 --timeout 600 --junit-xml /out/<批>.xml --fromfile <清单>`，
   单个模块 `python3 -m test -v test_os`。`-j` 每个工作进程是一个盒里的 python 进程，先 2 路，按内存再调。
5. 集成单文件 `node --test --test-concurrency=1 tests/integration/python.test.ts`；`npm run typecheck`；合入前
   `npm run regress -- --plan`、`npm run regress`（affected），不跑 `full`。有无头 Chromium 时浏览器一道随之跑；Firefox 由主会话跑。

## 道（互不相交，一人一道；各道清单以 `--list-tests` 为准，同类的归同一道）

| 道 | 测试模块 |
| --- | --- |
| fs（做完，11-27，[compat/python-fs.md](../compat/python-fs.md)） | test_os、test_posix、test_shutil、test_pathlib、test_tempfile、test_glob、test_stat、test_mmap、test_fcntl、test_zipfile |
| proc | test_subprocess、test_signal、test_threading、test_multiprocessing_*、test_concurrent_futures、test_pty |
| net（做完，随 v0.7.0：[compat/python-net.md](../compat/python-net.md)） | test_socket、test_ssl、test_asyncio、test_socketserver、test_httpservers、test_urllib2_localnet、test_select* |
| rest | 其余全部（`--list-tests` 减去上面三道），多为纯计算，主要找 libc 与解释器构建的问题 |

## 要做的（每道）

1. **基线**：跑本道全部模块，junit 结果放盒外，不入库；超时、崩溃、整盒卡住的模块单独记下。
2. **归类**每个失败与跳过：内核系统调用的缺口（TypeScript 能修）；libc 或 C 扩展、解释器构建（只记录）；盒里本来没有的
   （ctypes、tkinter、curses、子进程数与内存上限、非 root 用户、真实网络资源）标为不适用；缺 `_testcapi` 一类而跳过的单列。
   只记录的写清现象、最小复现（盒里的命令或几行 Python）与判断（哪个库、大概要改什么），交主会话。
3. **修**内核缺口，一处救回多个测试的先做；先复现，带回归测试；修完复测本道，前后对照。

## 不做与并行的规矩

- 不做：不重编 python3、musl、程序包；不改 CPython 的测试；不碰别的道的模块。
- 每道一个从最新 main 开的分支（如 `compat/python-<道>`），合入前 rebase 到最新 main 再跑 `npm run regress`。
- 结果只写 `docs/compat/python-<道>.md`：每个模块的通过/失败/跳过、归类计数、剩下的每条问题一行。
- 回归：盒里几行 Python 的放新的 `tests/integration/python-<道>.test.ts`（不改共用的 `python-cases.ts`）；要更贴近系统调用的
  写成 `tests/programs/` 的无 libc 测试程序，`npm run build:programs -- <名>` 只编这一个（要带 wasm32 的 clang 与 wasm-ld），
  产物一起提交（容器里没有这样的 clang 时，把程序源码与预期输出交主会话编）。两道要改同一个内核文件时，那处改动单独一个
  提交并在回报里写明。

## 验收与交付

- 各模块前后的数与归类表；每个修复有回归测试，`npm run regress` 全绿；交回主会话的 C 侧清单。
- **提交**：格式照 CLAUDE.md（中文 `type:简短说明`，下面每行 `- 描述`），结果与每类修复分开提交。**回报**：前后的通过数；
  修了什么、各救回几个测试；C 侧清单；不适用的类别与数目；没查清的与偶发的。

## 规矩

- 许可与隐私：CPython 的测试是 PSF 许可，不入库（先读许可原文）；不用 BrowserPod 的代码或资源；文档与提交里不写个人信息。
- 修 Bug 先复现、定位根因，带回归测试；不为过测试而改、跳过或删测试；偶发失败先查测试自己的竞争（AGENTS.md 踩坑）。
