# 在真实 Linux 上跑测试程序

`wali.h` 是 `userland/include/wali.h` 在 Linux 上的同名替身：每个 `sys_*` 是原始系统调用，失败时返回 `-errno`（与 box 里相同），`print`、`CHECK`、`set_handler`、线程入口照旧。只包含用到它的程序需要的部分。

用法（期望来自 Linux 的测试程序，目前是 `limits.c`、`lease.c`）：

```sh
cc -O1 -I tests/programs/native -o /tmp/limits tests/programs/limits.c -lpthread
/tmp/limits | cat        # 输出经管道：RLIMIT_FSIZE 那段不会截断写到文件的 stdout
```

```sh
cc -O1 -I tests/programs/native -o /tmp/lease tests/programs/lease.c -lpthread
rm -rf /tmp/lease-test && /tmp/lease            # 打印 lease: ok
```

`limits` 要求以 root 运行（`nproc` 一段切换到 uid 4242 测非特权用户）。程序在 Linux 和 box 里都应退出 0；两边有意不同的地方在源码里用 `BOX_OR_LINUX(box 的期望, Linux 的期望)` 写明（docs/limits.md）。
