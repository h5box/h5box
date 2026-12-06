# WASI 程序直接运行：第三段的提问

第三段（复审修正）做完后拿不准的，一问一条，每条带我倾向的选项（标“倾向”）。报告见 [wasi-exec.report.md](wasi-exec.report.md) 第九节。

8 条都已答复（主会话，12-06），答复写在各条末尾；照答复做的见报告第九节第 6 小节。没有待答的。

## 1. 零长度 `fd_read` 在空管道上阻塞（复审小事 6）：没复现，复审看到的是哪种情形？

- 量的：程序在 `fd_read` 前后读时钟，空管道、写端还开着时读 0 字节，1 ms 内返回 0。`sleep 2 | r0.wasm` 整条约 2 秒，是 shell 在等 `sleep`；
  这台机器的 Linux 6.18 上，同样的 C 程序 `sh -c 'sleep 2 | ./r0'` 也是 2.005 s。内核的管道、FIFO、套接字的 `read`、pty、终端读 0 字节本来就立即返回。
- Rust 的 `io::stdin().read(&mut [])` 不会发出零长度的读：它经 `BufReader` 先读 8 KiB，在 Linux 上也等。
- 选项：A（倾向）代码不改，留着钉住现状的测试（`7cf3482`），请给出复现用的程序或命令再看；B. 另有要改的情形，请指明。
- **答：A**。不改，留着钉住现状的测试。

## 2. `chdir` 到绝对路径后，写文件得 `ENOENT`（必改 1 的副作用）

- 改动类调用不再回落到根之后，程序 `chdir("/work")` 时 wasi-libc 交来的是从根算的 `work/x`，在当前目录 `/work` 下找 `work/x`，找不到就是 `ENOENT`；
  读照样能回落到根找到。`chdir` 到相对路径不受影响。这条界限已写进 docs/wasi.md。
- 选项：A（倾向）接受，保持文档里的说明；B. 改动类调用回落到根后，落点在当前目录之内的放行（`/work/x` 在 `/work` 下），
  当前目录以外照旧 `ENOENT`。代价是解析时多比一次路径前缀，规则也多一条。
- **答：B**。落点在当前目录之内放行、以外照旧 `ENOENT`；正常路径不多调用，`..` 不能靠字符串前缀放行。已做（`dc0652e`）：按所在目录
  的真实路径判（`/proc/self/fd` 读出的），只在 `ENOENT` 之后多 3 次调用；docs/wasi.md 的规则、表格与界限跟上。

## 3. 内存封顶按 exec 那一刻剩下的额度算，事后不收紧

- 几个 WASI 程序趁额度还空着先后起来、再一起长，box 或组的总用量会超出上限（docs/limits.md 写了）。
- 选项：A（倾向）接受，现状写在文档里；B. exec 时把封顶的那份额度预留给这个程序，别人不能再用。不会再超出，但程序没长到的也占着额度，box 里能起的程序会变少。
- **答：A**。接受，文档写清：docs/limits.md 写了这是定下的取舍及原因（`633c5ee`）。

## 4. WebKit 上 WASI 程序起线程不再给预留，要在 WebKit 上验一下

- `5011999` 让 WASI 程序起第一个线程时不再给 `WEBKIT_THREAD_RESERVE_BYTES`（256 MiB）的预留：线程从内存末尾自己 `memory.grow`，用不上预留，白占额度。
  预留原本是因为 WebKit 上内核替起了线程的进程长内存时页面会卡死或崩掉；WASI 程序在 WebKit 上自己长共享内存会不会一样，我这里没有 WebKit，验不了。
- 选项：A（倾向）先这样，请工作站在 WebKit 上跑一个起了线程、再长内存的 WASI 程序（`wasi-exec.test.ts` 里 `counts the memory its threads share once`
  那个程序，或 `wasi-bench.mjs` 的线程项）；要是卡死或崩掉，WASI 程序也给预留。B. 不验，现在就恢复预留。
- **答：A**。先这样；WebKit 上起线程再长内存的验证由主会话排到工作站，卡死或崩就恢复预留。

## 5. 不封顶的 WASI 程序可能拿到池子里更大的内存，用量偏高

- 不受限（或剩下的额度够用）时，WASI 程序的内存照旧从池子里取，可能拿到前一个进程长大的那块；用量按实际大小计，就比程序声明的大。不会越过上限：
  池子只给最大值与这次要的相同的内存，有上限时这个最大值不超过剩下的额度。
- 选项：A（倾向）接受，复用比新建快；B. WASI 程序只取大小正好的内存（池子按初始大小挑，没有就新建），用量与声明一致，起停可能慢一点。
- **答：A**。接受；docs/limits.md 顺带写了这种情形（`633c5ee`）。

## 6. WALI 程序的 `read` 也有“读满一块再读一次”的问题（复审 9 修的是 WASI 的）

- 运行时 WALI 的 `read`（`src/runtime/wali/syscalls.ts`）按 `MAX_IO_BYTES` 分块读，用的是同一种循环：管道里正好有一整块（`F_SETPIPE_SZ`
  调到 1 MiB、一次写满）而写端还开着时，第二次读会一直等。WALI 的 `readv` 只读一次，没有这个问题。复审只提了 WASI 的，我没动 WALI 的。
- 选项：A（倾向）照 WASI 的改法另起一个提交改掉，补同样的测试，量 WALI 读写的中位数；B. 不动。
- **答：A**。已做（`6fbf0b8`），只动 `read` 那段；串口那件的 `ioctl` 分支合入主干时由主会话重放。

## 7. 内核的流式套接字 `recv(len 0)` 立即返回，Linux 的 Unix 流套接字会等

- 查第 6 条时量到的：Linux 6.18 上 `recv`、`recvmsg` 读 0 字节，流式的也等数据；内核里流式的立即返回 0（数据报的照复审说的没动）。
- 选项：A（倾向）不动，记在兼容性文档里（靠零长度 `recv` 来等数据的程序少见）；B. 照 Linux 改。
- **答：A**。不动，记进 docs/compat.md 的内核缺口（`9d4b4d2`；盒内 Unix 与 TCP 流式套接字都立即返回，本机 Linux 6.18 都等）。

## 8. 复审说的“只有 uvwasi 用的路径沙箱”指哪段代码？

- `9b308ed` 用构建期常量（`H5BOX_UVWASI`）从 `process.worker.js` 剔掉了 `src/shared/wasi.ts` 里只有 node:wasi 走的分支（`createWasi()`
  里的 `uv`），`tests/unit/wasi-bundle.test.ts` 守着。其中算得上路径沙箱的只有一处：`path_symlink` 查目标路径会不会出预打开目录
  （`fds.target`）；`fd_readdir` 重开目录（`fds.dir`）也剔掉了，但它不是沙箱。node:wasi 自己在 `src/nodejs/bindings/wasi.ts` 里做的
  路径规整，从来没打进 `process.worker.js`（metafile 里查过）。
- 选项：A（倾向）指的就是 `fds.target` 这处，已随那些分支一起剔掉；B. 指的是别的代码，请给出位置。
- **答：A**。
