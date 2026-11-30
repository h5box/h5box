# CPython 3.14.10 测试集兼容报告：net 道

> 对应任务书：[docs/tasks/compat-python-tests.md](../tasks/compat-python-tests.md)（`net` 道）。
> 测试环境：Node.js v22.23.5、2 vCPU / 7.8 GiB RAM、`h5box-apps-0.6.0.tar.gz`（CPython 3.14.10，`[Clang 23.1.4]`，`wasm32-linux-muslwali`，OpenSSL 3.5.9）。

## 一、范围与运行方式

### 1. 模块清单（共 41 项）

以盒内 `python3 -m test --list-tests`（全集 538 项）为准，`net` 道展开为 41 个模块，与 `fs`、`proc`、`rest` 互不相交：

- `test_socket`、`test_ssl`、`test_socketserver`、`test_httpservers`、`test_urllib2_localnet`
- `test_select`、`test_selectors`（对应任务书 `test_select*`；`test_poll`、`test_epoll`、`test_httplib` 等留给 `rest` 道）
- `test_asyncio` 展开后的全部 34 个子模块（`test.test_asyncio.test_base_events` 至 `test.test_asyncio.test_windows_utils`）

### 2. `Lib/test` 挂载与 `regrtest --fromfile` 踩坑提示（供后续各道复用）

沿用 [python-fs.md](python-fs.md) 第一节做法：从 python.org 下载 `Python-3.14.10.tar.xz` 并核对官方 SHA-256（`de414a57119abef52784d8993e341d53aed635fc2b05c2607d9f98a2c5b72032`），确认 `LICENSE` 为 **PSF License Version 2**，仅解出 `LICENSE` 与 `Lib/test` 到盒外目录（`/tmp/h5box-py/`），绝不入库；启动时以 `--copy` 挂到 `/usr/lib/python3.14/test`，以 `--mount` 把结果目录挂到 `/out`。

**供 `proc` / `rest` 道的注意事项**：`Lib/test/libregrtest/main.py` 解析 `--fromfile` 时使用正则 `\btest_[a-zA-Z0-9_]+\b` 提取模块名且跳过 `split_test_packages`，会把清单里每一行 `test.test_asyncio.test_*` 截断为顶层 `test_asyncio`（导致整包重复跑 34 遍并超时）。含拆分子模块的包（如 `test_asyncio`、`test_concurrent_futures`、`test_multiprocessing_*`）应直接将顶层包名写在命令行上，由 `regrtest` 自动展开。

本次基线与修复后使用完全一致的命令：

```sh
node bin/h5box.mjs --rootfs demo/rootfs.h5img \
  --copy /tmp/h5box-py/Python-3.14.10/Lib/test:/usr/lib/python3.14/test \
  --mount /tmp/h5box-py/out:/out \
  sh -c 'python3 -m test -j2 --timeout 300 --junit-xml /out/net-after.xml \
    test_socket test_ssl test_asyncio test_socketserver test_httpservers \
    test_urllib2_localnet test_select test_selectors'
```

- **`test_socketserver` 说明**：该模块入口调用 `test.support.requires('network')`，默认运行中整模块记为 `resource_denied`。实际测试全部走本机回环（IPv4/UNIX），无出站网络；在无出网盒里单跑 `python3 -m test -v -u network test_socketserver`，**27/27 全部通过**（2.6 s）。
- **JUnit XML 与终端跳过数差 1 的说明**：`test_selectors.SelectSelectorTestCase.test_modify_unregister` 调用 `self.skipTest("")`（空原因串），`libregrtest/testresult.py` 生成 XML 时对空值不写 `<skipped>` 标签，因此终端汇总显示跳过 `231 → 386`，而 JUnit XML 统计为 `230 → 385`（多出的 1 条在 XML 中落入 `test_selectors` 通过数）。下表与归类表均以 JUnit XML 为统一口径（与 `python-fs.md` 一致）。

---

## 二、net 道前后对照

41 个模块在基线（3m45s）与修复后（3m38s）均完整跑完，无超时、无崩溃、无整盒卡住。

| 模块 | 基线（运行 / 通过 / 失败 / 错误 / 跳过） | 修复后（运行 / 通过 / 失败 / 错误 / 跳过） | 通过变化 | 备注 |
| --- | --- | --- | ---: | --- |
| `test_asyncio.test_base_events` | 115 / 114 / 0 / 1 / 0 | **115 / 115 / 0 / 0 / 0** | **+1** | 全过（补 `/etc/services`） |
| `test_asyncio.test_buffered_proto` | 2 / 1 / 0 / 0 / 1 | 2 / 1 / 0 / 0 / 1 | +0 | 全过（1 条 Windows） |
| `test_asyncio.test_context` | 1 / 1 / 0 / 0 / 0 | 1 / 1 / 0 / 0 / 0 | +0 | 全过 |
| `test_asyncio.test_eager_task_factory` | 48 / 48 / 0 / 0 / 0 | 48 / 48 / 0 / 0 / 0 | +0 | 全过 |
| `test_asyncio.test_events` | 309 / 306 / 3 / 0 / 0 | **309 / 309 / 0 / 0 / 0** | **+3** | 全过（修双栈端口表与 `IPV6_V6ONLY`） |
| `test_asyncio.test_free_threading` | 24 / 24 / 0 / 0 / 0 | 24 / 24 / 0 / 0 / 0 | +0 | 全过 |
| `test_asyncio.test_futures` | 186 / 186 / 0 / 0 / 0 | 186 / 186 / 0 / 0 / 0 | +0 | 全过 |
| `test_asyncio.test_futures2` | 7 / 7 / 0 / 0 / 0 | 7 / 7 / 0 / 0 / 0 | +0 | 全过 |
| `test_asyncio.test_graph` | 28 / 28 / 0 / 0 / 0 | 28 / 28 / 0 / 0 / 0 | +0 | 全过 |
| `test_asyncio.test_locks` | 75 / 75 / 0 / 0 / 0 | 75 / 75 / 0 / 0 / 0 | +0 | 全过 |
| `test_asyncio.test_pep492` | 11 / 11 / 0 / 0 / 0 | 11 / 11 / 0 / 0 / 0 | +0 | 全过 |
| `test_asyncio.test_proactor_events` | 82 / 78 / 0 / 0 / 4 | 82 / 78 / 0 / 0 / 4 | +0 | 全过（4 条 Windows Proactor） |
| `test_asyncio.test_protocols` | 5 / 5 / 0 / 0 / 0 | 5 / 5 / 0 / 0 / 0 | +0 | 全过 |
| `test_asyncio.test_queues` | 59 / 59 / 0 / 0 / 0 | 59 / 59 / 0 / 0 / 0 | +0 | 全过 |
| `test_asyncio.test_runners` | 30 / 30 / 0 / 0 / 0 | 30 / 30 / 0 / 0 / 0 | +0 | 全过 |
| `test_asyncio.test_selector_events` | 131 / 131 / 0 / 0 / 0 | 131 / 131 / 0 / 0 / 0 | +0 | 全过 |
| `test_asyncio.test_sendfile` | 66 / 66 / 0 / 0 / 0 | 66 / 66 / 0 / 0 / 0 | +0 | 全过 |
| `test_asyncio.test_server` | 13 / 12 / 0 / 0 / 1 | 13 / 12 / 0 / 0 / 1 | +0 | 全过（1 条 Windows） |
| `test_asyncio.test_sock_lowlevel` | 45 / 45 / 0 / 0 / 0 | 45 / 45 / 0 / 0 / 0 | +0 | 全过 |
| `test_asyncio.test_ssl` | 24 / 22 / 0 / 0 / 2 | 24 / 22 / 0 / 0 / 2 | +0 | 全过（2 条 2.2 GiB bigmem） |
| `test_asyncio.test_sslproto` | 40 / 27 / 0 / 0 / 13 | 40 / 27 / 0 / 0 / 13 | +0 | 全过（13 条 Windows） |
| `test_asyncio.test_staggered` | 7 / 7 / 0 / 0 / 0 | 7 / 7 / 0 / 0 / 0 | +0 | 全过 |
| `test_asyncio.test_streams` | 76 / 73 / 0 / 3 / 0 | **76 / 76 / 0 / 0 / 0** | **+3** | 全过（修 `127.0.0.1` 与 `::1` 同端口共存） |
| `test_asyncio.test_subprocess` | 86 / 45 / 0 / 0 / 41 | 86 / 45 / 0 / 0 / 41 | +0 | 全过（41 条缺 `pidfd_open`；11-30 工具链补了 `pidfd_open`，这 41 条现在跑到并通过，[python-fs.md](python-fs.md)第九节） |
| `test_asyncio.test_taskgroups` | 96 / 96 / 0 / 0 / 0 | 96 / 96 / 0 / 0 / 0 | +0 | 全过 |
| `test_asyncio.test_tasks` | 1110 / 1109 / 0 / 0 / 1 | 1110 / 1109 / 0 / 0 / 1 | +0 | 全过（1 条需 pydebug） |
| `test_asyncio.test_threads` | 6 / 6 / 0 / 0 / 0 | 6 / 6 / 0 / 0 / 0 | +0 | 全过 |
| `test_asyncio.test_timeouts` | 34 / 34 / 0 / 0 / 0 | 34 / 34 / 0 / 0 / 0 | +0 | 全过 |
| `test_asyncio.test_tools` | 22 / 22 / 0 / 0 / 0 | 22 / 22 / 0 / 0 / 0 | +0 | 全过 |
| `test_asyncio.test_transports` | 7 / 7 / 0 / 0 / 0 | 7 / 7 / 0 / 0 / 0 | +0 | 全过 |
| `test_asyncio.test_unix_events` | 90 / 89 / 0 / 0 / 1 | 90 / 89 / 0 / 0 / 1 | +0 | 全过（1 条缺 `pidfd_open`） |
| `test_asyncio.test_waitfor` | 19 / 19 / 0 / 0 / 0 | 19 / 19 / 0 / 0 / 0 | +0 | 全过 |
| `test_asyncio.test_windows_events` | 整模块跳过（Windows） | 整模块跳过（Windows） | — | Windows 专属 |
| `test_asyncio.test_windows_utils` | 整模块跳过（Windows） | 整模块跳过（Windows） | — | Windows 专属 |
| `test_httpservers` | 93 / 77 / 0 / 0 / 16 | 93 / 77 / 0 / 0 / 16 | +0 | 全过（16 条 CGI 禁 root） |
| `test_select` | 6 / 6 / 0 / 0 / 0 | 6 / 6 / 0 / 0 / 0 | +0 | 全过 |
| `test_selectors` | 121 / 77 / 0 / 0 / 44 | 121 / 77 / 0 / 0 / 44 | +0 | 全过（含 1 条空原因跳过，实际 76P/45S） |
| `test_socket` | 749 / 567 / 86 / 7 / 89 | **749 / 505 / 0 / 0 / 244** | **+40 / -102 假过** | **全过**：40 条真实救回（+32 RFC3542、+4 接口/scopeid、+2 `/etc/services`、+1 autobind、+1 `testFamily`）；53 条 SCTP/UDPLITE 假跑失败与 102 条假过改为正确返回 `EPROTONOSUPPORT` 跳过 |
| `test_socketserver` | 整模块跳过（`network` 未开） | 整模块跳过（`network` 未开） | — | 单跑 `-u network`（纯回环）：**27 / 27 / 0 / 0 / 0**（全过） |
| `test_ssl` | 206 / 186 / 3 / 0 / 17 | **206 / 189 / 0 / 0 / 17** | **+3** | 全过（修零长 `read` +1、TCP RST `getpeername` +2） |
| `test_urllib2_localnet` | 21 / 21 / 0 / 0 / 0 | 21 / 21 / 0 / 0 / 0 | +0 | 全过 |
| **合计（默认 `-j2`，XML 38 模块）** | **4050 / 3717 / 92 / 11 / 230**（33/41 全过，5 失败，3m45s） | **4050 / 3665 / 0 / 0 / 385**（**38/41 全过，0 失败 0 错误**，3m38s） | **+50 救回 / -102 假过** | **全部 103 条基线失败/错误清零**（50 条转通过 + 53 条不支持协议转跳过） |
| **含 `test_socketserver -u network`（39 模块）** | 4077 / 3744 / 92 / 11 / 230 | **4077 / 3692 / 0 / 0 / 385**（**39/39 可跑模块全过**） | — | 无出站网络下的完整回环结果 |

---

## 三、本次修复清单（TypeScript 内核与 WALI 层）

每类修复单独提交，均附带回归测试（[tests/integration/python-net.test.ts](../../tests/integration/python-net.test.ts)），且核心行为已与原生 Linux 核对一致：

| 序号 | 提交说明 | 涉及文件 | 救回 / 修正测试 |
| ---: | --- | --- | --- |
| 1 | `fix:长度为 0 的 read/pread/pwrite 也进内核校验描述符与打开方式` | `src/runtime/wali/syscalls.ts`、`src/kernel/sys/fs.ts`、`src/kernel/fs/file.ts`、`src/kernel/net/socket.ts` | **1**（`test_ssl.SimpleBackgroundTests.test_makefile_close`） |
| 2 | `fix:TCP 对端 RST 后 getpeername 返回 ENOTCONN，未读缓冲仍可读` | `src/kernel/net/socket.ts` | **2**（`test_ssl.TestPreHandshakeClose.{test_preauth_data_to_tls_client,test_preauth_data_to_tls_server}`，`test_ssl` 全过） |
| 3 | `feat:基础系统写入常见 IANA 端口的 /etc/services` | `src/kernel/kernel.ts` | **3**（`test_asyncio.test_base_events.test_create_connection_service_name`、`test_socket.{testGetServBy,testGetaddrinfo}`） |
| 4 | `feat:AF_UNIX 空地址 bind 自动分配抽象命名空间地址` | `src/kernel/net/socket.ts` | **1**（`test_socket.TestLinuxAbstractNamespace.testAutobind`） |
| 5 | `feat:端口表区分 IPv4/IPv6 地址与 IPV6_V6ONLY，按目标地址匹配监听与数据报` | `src/shared/abi.ts`、`src/kernel/net/{addr,ports,socket}.ts` | **7**（`test_asyncio.test_events` 3 条 `test_create_server_dual_stack`、`test_asyncio.test_streams` 3 条 `test_unhandled_*`、`test_socket.NetworkConnectionAttributesTest.testFamily`；全部 34 个 `test_asyncio` 子模块全过） |
| 6 | `fix:socket/socketpair 按协议族校验 protocol，并实现 SO_PROTOCOL` | `src/shared/abi.ts`、`src/kernel/sys/net.ts`、`src/kernel/net/socket.ts` | **消除 53 条误报失败 + 102 条假过**（原内核忽略 `protocol` 把 SCTP 当 TCP、UDPLITE 当 UDP 创建；现按 Linux 返回 `EPROTONOSUPPORT` 并跳过） |
| 7 | `feat:支持 RFC 3542 的 IPV6_HOPLIMIT 与 IPV6_TCLASS 辅助数据` | `src/shared/abi.ts`、`src/kernel/net/{udp,socket}.ts`、`src/kernel/sys/net.ts`、`src/runtime/wali/sockets.ts` | **32**（`test_socket` 的 `RecvmsgRFC3542AncillaryUDP6Test` 16 条 + `RecvmsgIntoRFC3542AncillaryUDP6Test` 16 条） |
| 8 | `feat:支持网络接口查询 ioctl 与最小 AF_NETLINK NETLINK_ROUTE` | `src/shared/abi.ts`、`src/kernel/net/{netlink,socket}.ts`、`src/kernel/sys/net.ts`、`src/runtime/wali/{structs,syscalls}.ts` | **4**（`test_socket` 的 `testInterfaceNameIndex`、`testInvalidInterfaceIndexToName`、`test_getaddrinfo_ipv6_scopeid_symbolic`、`test_getnameinfo_ipv6_scopeid_symbolic`；`test_socket` 全过） |

> **共享内核文件变动提示**：本次未新增任何 `kcalls.ts` 系统调用编号。涉及的跨道共享入口文件为：`src/shared/abi.ts`（新增 `IPV6_V6ONLY`、`IPV6_RECVHOPLIMIT`/`IPV6_HOPLIMIT`/`IPV6_RECVTCLASS`/`IPV6_TCLASS`、`SOCK_RAW`/`SOCK_RDM`/`SOCK_SEQPACKET`、`SO_PROTOCOL`、`SIOCGIFNAME`/`SIOCGIFINDEX`、`NETLINK_ROUTE`）、`src/runtime/wali/{syscalls,structs,sockets}.ts`、`src/kernel/kernel.ts`（`populateBaseSystem` 写入 `/etc/services`）、`src/kernel/sys/{fs,net}.ts`、`src/kernel/fs/file.ts`，以及网络子系统 `src/kernel/net/{addr,ports,socket,udp,netlink}.ts`。

---

## 四、剩余失败/错误与全部跳过归类计数（修复后 `-j2`）

### 1. 剩余失败与错误（0 失败 + 0 错误 = 0 条）

全部 38 个默认可运行模块（以及 `-u network` 下的 `test_socketserver`）均 **0 失败、0 错误**。

### 2. 全部跳过归类（JUnit XML 合计 385 条；另含 3 个整模块跳过与 1 条空原因跳过）

| 大类 | 细分类 | 数目 | 涉及模块与说明 |
| --- | --- | ---: | --- |
| **不适用**（175） | 硬件与专用内核协议族 | 70 | `test_socket`：Bluetooth(15)、SocketCAN（CAN 12 + ISOTP 5 + J1939 3 = 20）、RDS(8)、Hyper-V(7)、AF_ALG(7)、QIPCRTR(6)、VSOCK(5)、TIPC(2) |
| | macOS / BSD / Solaris 专属 | 44 | `test_selectors`：`KqueueSelector`(22)、`DevpollSelector`(20)；`test_socket`：macOS 专属(2) |
| | Windows 专属 | 30 | `test_asyncio.test_sslproto`(13)、`test_asyncio.test_proactor_events`(4)、`test_asyncio.test_buffered_proto`(1)、`test_asyncio.test_server`(1)、`test_socket`(8)、`test_ssl`(3)；**另有 2 个整模块跳过**：`test_asyncio.test_windows_events`、`test_asyncio.test_windows_utils` |
| | 盒内默认 root（无非 root 用户） | 16 | `test_httpservers`：`CGIHTTPServerTestCase` 全部 16 条（`This test can't be run reliably as root (issue #13308)`） |
| | 测试资源未开与默认容器环境 | 8 | `network` 未开：`test_ssl`(2)、`test_socket.test_idna`(1)（**另有整模块 `test_socketserver`**，单跑 `-u network` 27/27 通过）；`cpu` 未开：`test_selectors` `test_above_fd_setsize`(2)；`walltime` 未开：`test_ssl.test_echo`(1)；UTC 时区与 C locale：`test_ssl`(2) |
| | 其他平台 / 32 位 wasm32 / 构建模式回退 | 7 | `test_socket`(3：仅 Windows 的数字 scopeid 2 + 非 Linux 回退 1)、`test_asyncio.test_ssl`(2：需 2.2 GiB 内存 bigmem)、`test_asyncio.test_tasks`(1：需 pydebug `sys.gettotalrefcount`)、`test_ssl`(1：需 free-threading 无 GIL)；*另有 1 条空原因跳过 `test_selectors.SelectSelectorTestCase.test_modify_unregister`* |
| **内核未实现**（155） | `IPPROTO_UDPLITE`（UDP-Lite） | 113 | `test_socket`：盒内虚拟网络与浏览器出网后端仅支持 TCP/UDP，`socket(..., IPPROTO_UDPLITE)` 返回 `EPROTONOSUPPORT` |
| | `IPPROTO_SCTP`（SCTP） | 42 | `test_socket`：同上，`socket(..., IPPROTO_SCTP)` 返回 `EPROTONOSUPPORT` |
| **libc / 工具链 / OpenSSL**（50） | `wali-musl` 缺 `pidfd_open`（`ENOSYS`） | 42 | `test_asyncio.test_subprocess`(41：`SubprocessPidfdWatcherTests`)、`test_asyncio.test_unix_events`(1：`PidfdChildWatcherTests.test_pidfd_closed_when_waitpid_raises`) |
| | OpenSSL 3.5.9 默认安全策略 | 8 | `test_ssl`：无 SSLv3(2)、`SECLEVEL=2` 下禁用 TLSv1(3) / TLSv1.1(2) 及默认无 DHE(1) |
| **缺 `_testcapi`**（5） | `--disable-test-modules` | 5 | `test_socket` 5 条整数溢出测试 |
| **合计（XML）** | | **385** | 另含 3 个整模块跳过 + 1 条空原因跳过 |

---

## 五、剩下的每条问题（非“不适用”项清单）

### 剩余失败 / 错误（0 条）

无。

### 内核未实现导致跳过（155 条）

- **`IPPROTO_UDPLITE`（113 条，均在 `test_socket`）**：`BasicUDPLITETest`(3)、`UDPLITETimeoutTest`(2)、`SendmsgUDPLITETest`(11)、`SendmsgUDPLITE6Test`(11)、`RecvmsgUDPLITETest`(11)、`RecvmsgUDPLITE6Test`(11)、`RecvmsgIntoUDPLITETest`(14)、`RecvmsgIntoUDPLITE6Test`(14)、`RecvmsgRFC3542AncillaryUDPLITE6Test`(18)、`RecvmsgIntoRFC3542AncillaryUDPLITE6Test`(18)。盒内虚拟网络不实现 UDP-Lite 传输协议，`socket()` 返回 `EPROTONOSUPPORT`。
- **`IPPROTO_SCTP`（42 条，均在 `test_socket`）**：`SendmsgSCTPStreamTest`(13)、`RecvmsgSCTPStreamTest`(13)、`RecvmsgIntoSCTPStreamTest`(16)。不实现 SCTP 传输协议，`socket()` 返回 `EPROTONOSUPPORT`（主流 Linux 容器未加载 `sctp` 内核模块时亦同）。

### libc / 工具链 / OpenSSL 构建导致跳过（50 条）

- **`pidfd_open` 返回 `ENOSYS`（42 条）**：`test_asyncio.test_subprocess.SubprocessPidfdWatcherTests`（全部 41 条）、`test_asyncio.test_unix_events.PidfdChildWatcherTests.test_pidfd_closed_when_waitpid_raises`（1 条）。
- **OpenSSL 3.5.9 默认禁旧协议与临时 DH（8 条，均在 `test_ssl.ThreadedTests`）**：`test_protocol_sslv3`、`test_min_max_version_sslv3`、`test_protocol_tlsv1`、`test_min_max_version_mismatch`、`test_min_max_version_tlsv1_2`、`test_protocol_tlsv1_1`、`test_min_max_version_tlsv1_1`、`test_dh_params`。

### 缺 `_testcapi` 导致跳过（5 条）

- `test_socket.BasicTCPTest.testShutdown_overflow`
- `test_socket.BasicTCPTest2.testShutdown_overflow`
- `test_socket.GeneralModuleTests.test_getaddrinfo_int_port_overflow`
- `test_socket.GeneralModuleTests.test_listen_backlog_overflow`
- `test_socket.NonBlockingTCPTests.testSetBlocking_overflow`

---

## 六、交回主会话的 C / libc / 工具链清单

### 1. `wali-musl` 缺少 `pidfd_open`（影响 42 条跳过）

- **现象**：与 [python-fs.md](python-fs.md) 第六节第 3 项为同一工具链缺口。`os.pidfd_open` 存在，但 `python3.wasm` 未导入 `SYS_pidfd_open`，调用直接返回 `ENOSYS`，导致 `asyncio` 全部 `PidfdChildWatcher` 测试跳过（`test_asyncio.test_subprocess` 41 条 + `test_asyncio.test_unix_events` 1 条）。
- **最小复现**：
  ```sh
  node bin/h5box.mjs --rootfs demo/rootfs.h5img python3 -c 'import os; os.pidfd_open(os.getpid())'
  # OSError: [Errno 38] Function not implemented
  ```
- **定位与判断**：需工具链侧（`wali-musl` 与 WALI ABI）补充 `SYS_pidfd_open` 导出，随后内核侧新增 pidfd 对象（接入 `poll`/`epoll` 与 `pidfd_send_signal`）。当前 `asyncio` 自动回退到 `ThreadedChildWatcher`/`SafeChildWatcher`，功能不受影响，优先级中低。

### 2. `--disable-test-modules` 缺少 `_testcapi`（影响 5 条跳过）

- **现象**：与 [python-fs.md](python-fs.md) 第六节第 4 项相同。`tools/toolchain/build-python.sh` 启用 `--disable-test-modules`，未构建 `_testcapi`，`test_socket` 中 5 条 `INT_MAX` 溢出边界用例跳过（均有守卫，不报错）。
- **最小复现**：
  ```sh
  node bin/h5box.mjs --rootfs demo/rootfs.h5img python3 -c 'import _testcapi'
  # ModuleNotFoundError: No module named '\''_testcapi'\''
  ```
- **定位与判断**：与 `fs` 道建议一致——若需完整覆盖 CPython 测试集，可将测试扩展打包为独立可选层；默认程序包保持不带以控制体积。

### 3. OpenSSL 3.5.9 默认禁用 SSLv3 / TLS 1.0 / TLS 1.1 与默认 DHE（影响 8 条跳过）

- **现象**：`tools/toolchain/build-python.sh` 按上游默认参数编译 OpenSSL 3.5.9（`HAS_SSLv3=False`，默认 `SECLEVEL=2` 禁用 TLS 1.0/1.1 握手，默认密码套件表不启用临时 DH），导致 `test_ssl` 中 8 条旧协议/DH 用例跳过。
- **最小复现**：
  ```sh
  node bin/h5box.mjs --rootfs demo/rootfs.h5img python3 -c '
  import ssl
  print(ssl.OPENSSL_VERSION, "HAS_SSLv3:", ssl.HAS_SSLv3)
  '
  # OpenSSL 3.5.9 29 Sep 2026 HAS_SSLv3: False
  ```
- **定位与判断**：属现代 OpenSSL 3.5 上游默认安全策略（与主流 Linux 发行版行为一致），**建议维持现状**，不放宽安全级别或重新打开已废弃协议。

---

## 七、偶发与稳定性说明

- 基线全量（3m45s）与修复后全量（3m38s）在 2 核容器下 `-j2` 跑完全部 41 个模块，均 **0 超时、0 崩溃、0 卡死**。
- 评审修正后复测 `net` 道时暴露一处 `test_ssl.test_bio_handshake` 的竞态 `BrokenPipeError`（约 1/3 概率）：对端优雅 FIN 关闭后，`ssl_io_loop` 连续调用空缓冲 `sock.sendall(b"")`，原 `Socket.sendData` 在 `total === 0` 时也置了 `pipeBroken=true`；按 Linux 改为仅 `total > 0` 置 `pipeBroken` 后，`test_bio_handshake` 连跑 10/10 全过，整道 41 模块复测 0 失败 0 错误。
- `tests/integration/python-net.test.ts` 覆盖全部修复与评审修正，并校验运行期间无任何进程 `fatal:` 或 `unimplemented import` 日志。

---

## 八、评审后的修正、基准与已知差异

### 1. 合并主干 `58dc7ca` 与评审修正

- **与只读文件租约合并**（`714bd3c`）：`src/runtime/wali/syscalls.ts` 的 `read` / `pread` 保持 `leases !== null` 在前、`count === 0` 进内核在后。实测 `os.read(fd, 0)`（20,000 次 × 5 轮中位数，充分预热，对比 `58dc7ca` 与 `714bd3c`）：
  - 带租约的只读 memfs 普通文件：`1.17 µs → 1.06 µs`（仍走线程本地租约，0 次内核调用）
  - 无租约 `O_RDWR` 普通文件：`1.03 µs → 2.67 µs`（+1.64 µs，一次 SAB 系统调用往返）
  - 管道读端：`1.07 µs → 3.49 µs`（+2.42 µs）
  - 套接字：`1.12 µs → 3.09 µs`（+1.97 µs）
- **产物体积对比（`58dc7ca` → 本轮修正后）**：`dist/kernel.worker.js` `498,546 B → 507,977 B`（+9.2 KB），`dist/process.worker.js` `99,383 B → 100,524 B`（+1.1 KB），`dist/h5box.js` / `dist/agent.js` / `dist/lite.worker.js` 不变。
- **按评审清单逐条修正**（均先红后绿、独立提交）：
  1. `4171e26`：`AF_NETLINK` 应答队列按 `DGRAM_QUEUE`（256）与 `RX_CAPACITY`（256 KiB）设上限，满时丢弃并置 `ENOBUFS`，下一次 `recv` 优先报一次 `ENOBUFS`。
  2. `5e4d9bc`：`AF_UNIX` 的 `socket`/`socketpair` 接受 `PF_UNIX`（`protocol=1`），`SO_PROTOCOL` 仍报告 `0`。
  3. `418931f`：`AF_NETLINK` 按 `netlink_rcv_skb` 校验 `nlmsg_len` 并逐条处理多消息缓冲；`RTM_GETLINK` 区分 `NLM_F_DUMP` 与按 `ifi_index`/`IFLA_IFNAME` 单查（不存在回 `NLMSG_ERROR -ENODEV`）；`bind` 检查 `nl_pid` 冲突报 `EADDRINUSE`、同进程多次自动绑定分配唯一 `nl_pid`；目标 `pid !== 0` 时不由内核应答。
  4. `5aad264`：新增 `src/shared/netif.ts` 作为唯一接口与地址表，`netlink.ts`（`RTM_NEWLINK` 补 `IFLA_ADDRESS` 与 `IFLA_MTU`、`RTM_GETADDR`）、`udp.ts`（`ownIndex`）、`procnet.ts`（`/proc/net/dev` 含 `lo` 与 `eth0`）与 `nodejs/bindings/core.ts`（`os.networkInterfaces()` 补 `lo` 的 `::1`）四处统一派生。
  5. `9732653`：非 `AF_INET6` 套接字的 `sendmsg` 跳过 `IPPROTO_IPV6` 层辅助数据（对齐 Linux `ip_cmsg_send`）。
  6. `62bf64a`：长度为 0 的 `read` 在 tty 上先检查后台进程组（`SIGTTIN`），在 `/proc/kmsg`（`KernelLog.read`）上立即返回空不阻塞。
  7. `2a41ea5`：`SIOCGIFINDEX`/`SIOCGIFNAME` 的 `argp` 越界（`argp === 0 || argp + 20 > mem.u8.byteLength`）返回 `-EFAULT`。
  8. `80bba80`：`bindEphemeralUdp` 对非本地 IPv4 映射 IPv6 目标选用映射后的 `BOX_ADDRESS`（`::ffff:10.0.2.15`）作源地址。
  9. `9ac051d`：对端正常关闭后的 TCP 零长度 `send` 不置 `pipeBroken`。
- **复核后的三处小修**（均先红后绿、独立提交）：
  1. `4dd1942`：`netlinkReply` 改为按 `emit` 回调逐条发出应答，队列满即停止解析同次 `send` 中剩余消息（1 MiB / 65,000 条 `RTM_GETLINK` 单次 `send` 耗时从 `1348.2 ms` 降至 `5.54 ms`，仅余 1 槽位重发 `1.16 ms`）。
  2. `f95f654`：`AF_NETLINK` 的 `NLM_F_DUMP` 判定放宽为 `(flags & NLM_F_DUMP) !== 0`，仅置 `NLM_F_ROOT`（`0x100`）或 `NLM_F_MATCH`（`0x200`）任一位即按 Linux 返回整表。
  3. `06dcc3d`：`src/shared/netif.ts` 补 `txqlen=1000`，`RTM_NEWLINK` 携带 `IFLA_TXQLEN`（13），并支持 `SIOCGIFTXQLEN`（BusyBox 1.36.1 的 `ipaddress.c` 不读 `IFLA_TXQLEN` 而固定调该 ioctl）；BusyBox `ip link` / `ip addr` 现退出 0、stderr 为空且输出 `qlen 1000`。

### 2. 已知差异与行为变化

- **没有 `/sys/class/net`**：盒内未挂载 sysfs，网络接口信息统一通过 `AF_NETLINK`（`NETLINK_ROUTE`）、`SIOCGIFINDEX`/`SIOCGIFNAME`/`SIOCGIFTXQLEN`、`/proc/net/dev` 与 Node `os.networkInterfaces()` 暴露（全部派生自 `src/shared/netif.ts`）。
- **UDP 零长度 `recv(2)` 不消费数据报**：原有行为，盒内 `Socket.recv` 对 `len === 0` 在流式与数据报上均不移除队首数据报（Linux 的 `recv(fd, buf, 0, 0)` 会消费一个 UDP 数据报；CPython 的 `sock.recv(0)` 自身会短路返回 `b""`）。
- **可以以后对齐的细节差异**：
  - `AF_NETLINK` 未置 `NLM_F_REQUEST` 的消息目前仍会应答（Linux 不应答）。
  - `RTM_GETLINK` 既未指定 `ifi_index` 也未提供 `IFLA_IFNAME` 时返回 `-ENODEV`（Linux 返回 `-EINVAL`）。
  - `AF_NETLINK` 发往 `groups !== 0` 的消息目前被静默丢弃。
  - `AF_NETLINK` 的 `sendto` 目标地址 `family` 不为 `AF_NETLINK` 时返回 `EAFNOSUPPORT`（Linux 返回 `EINVAL`）。
  - `AF_INET` 套接字附带 `SCM_RIGHTS` 时返回 `EINVAL`（Linux 忽略）。
  - `readv` 总长度为 0（经 `F_GETFL` 校验描述符权限）与 `read(0)`（走 `K.read`）目前走的是两条路径。
- **两处与 Linux 对齐的行为变化**（亦记入 [architecture.md](../architecture.md)）：
  - `0.0.0.0` 上的监听不再接受发往 `::1` 的连接（反过来 `::` 在 `IPV6_V6ONLY=1` 时也不再接受 IPv4；默认 `IPV6_V6ONLY=0` 的 `::` 照旧双栈接受）。
  - ICMP 数据报套接字（`socket(AF_INET, SOCK_DGRAM, IPPROTO_ICMP)`，ping 用）现返回 `EPROTONOSUPPORT`（原实现忽略 `protocol` 会按 UDP 建出）。
- **`/etc/services` 覆盖顺序**：`Kernel` 构造时先执行 `populateBaseSystem()` 写入默认 `/etc/services`，随后 `mountImage()` 挂载镜像并替换同名文件、合并目录；镜像自带 `/etc/services` 时以镜像里的为准（当前 `demo/rootfs.h5img` 不带该文件）。
- **盒内程序实测**：BusyBox `ip link` / `ip addr` / `ip link show lo|eth0|bad0` 均正常列出接口、MTU、qlen 1000、MAC 与 IPv4/IPv6 地址且 stderr 为空；`curl 8.23.0` 可同时经 `127.0.0.1` 与 `[::1]` 访问同端口服务；`git 2.56.1` 与 `OpenSSH 10.6p2`（`ssh` 连接 IPv4/IPv6）工作正常。

