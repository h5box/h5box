# 任务书：CPython 自带的测试集在盒里跑一遍，按模块分道归类、补内核缺口

> 2026-11-27 写；12-05 起余下的 proc、rest 两道交用户电脑上的 agent，一道一个任务，共用的规矩、环境与分支见
> [README.md](README.md)“兼容道”（大改不做，体积与性能优先）。做完主会话把各道结果并进
> [compat.md](../compat.md) 新的一章与 [status.md](../status.md) 的 Python 一行，删掉任务书与 `docs/compat/python-*.md`。

## 背景

- 项目所有者 11-27 定：先做兼容与稳定。接手的只改 TypeScript 一侧（主要是 `src/kernel`），不重编 C/Rust。
- 盒里是 CPython 3.14.10（`python3.wasm` 加 `python3-lib.tar.gz`，在程序包里）。跑过的只有零散的：`python.test.ts` 与
  `python-cases.ts`、扩展与 wheel 的测试、几个第三方包自带的测试；CPython 自己的测试集没跑过。
- 程序包不带 `test` 包（12-05 在 `apps-sc2b` 上核过）：`tools/toolchain/build-python.sh` 用了 `--disable-test-modules`（`_testcapi` 一类也没编）。
  构建时有意去掉的：ctypes、tkinter 与 IDLE、curses、readline、dbm.gnu/ndbm、uuid 的 C 部分（见该脚本的注释）。

## 先读

AGENTS.md、toolchain.md“Python”、`build-python.sh` 文件头、[limits.md](../limits.md)、[testing.md](../testing.md)“怎样加测试”。

## 环境

共用的几步（克隆、程序包、`npm run build`、盒里、回归）见 README“兼容道”。本道另要：

1. 盒里 `python3 -VV` 是 3.14.10。取同版本的源码包（python.org 的 `Python-3.14.10.tar.xz`，sha256 与 `build-python.sh` 里钉住的
   一致），解出 `Lib/test` 放盒外，启动时 `--copy <它>:/usr/lib/python3.14/test`；结果写到 `--mount <盒外目录>:/out`。
2. 跑：`python3 -m test --list-tests` 列全部；`python3 -m test -j2 --timeout 600 --junit-xml /out/<批>.xml --fromfile <清单>`，
   单个模块 `python3 -m test -v test_os`。`-j` 每个工作进程是一个盒里的 python 进程，先 2 路，按内存再调。
3. 集成单文件 `node --test --test-concurrency=1 tests/integration/python.test.ts`；`npm run typecheck`。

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
- 分支、交之前的 rebase 与回归、几道改同一处的规矩见 README“兼容道”。
- 结果只写 `docs/compat/python-<道>.md`：每个模块的通过/失败/跳过、归类计数、剩下的每条问题一行。
- 回归：盒里几行 Python 的放新的 `tests/integration/python-<道>.test.ts`（不改共用的 `python-cases.ts`）；要更贴近系统调用的
  写成 `tests/programs/` 的无 libc 测试程序，`npm run build:programs -- <名>` 只编这一个（要带 wasm32 的 clang 与 wasm-ld），
  产物一起提交（编不成就把程序源码与预期输出交主会话编）。

## 验收与交付

- 各模块前后的数与归类表；每个修复有回归测试、记了 dist 字节的增减（动到热路径的另记前后的中位数），回归全绿；
  交回主会话的 C 侧清单；要大改、没做的清单（现象、根因、要改哪里、估计多大）。
- **提交**：格式照 CLAUDE.md（中文 `type:简短说明`，下面每行 `- 描述`），结果与每类修复分开提交。**回报**：前后的通过数；
  修了什么、各救回几个测试、dist 各增减多少；C 侧清单与要大改的；不适用的类别与数目；慢的一类与倍数；没查清的与偶发的。

## 规矩

- 许可与隐私：CPython 的测试是 PSF 许可，不入库（先读许可原文）；不用 BrowserPod 的代码或资源；文档与提交里不写个人信息。
- 修 Bug 先复现、定位根因，带回归测试；不为过测试而改、跳过或删测试；偶发失败先查测试自己的竞争（AGENTS.md 踩坑）。
