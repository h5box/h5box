# 任务书：盒内 C 编译器的探索（`@yowasp/clang` 在盒里的 Node 上）

> 2026-11-27 写，交给接手的人独立完成（不连工作站）。这一件是探索：结论是“能不能、差什么、值不值”和一条最小演示的路线，
> 不进程序包。做完把结论写进 [toolchain.md](../toolchain.md) 新的一节（或新文档，从那里链过去）与 [status.md](../status.md)
> “盒内不做 C、Rust 编译器”那条，删掉这份任务书。

## 背景

- 项目所有者 11-27 定：先做兼容与稳定；盒内 C 编译器可以考虑，先探索。status.md 原来的判断：clang 加 wasm-ld 编成 Wasm
  估计 30–60 MB，是单独的项目，所以程序都在盒外编（工具链只在工作站：LLVM 23.1.4、wali-musl、wasi-sdk 34 的 compiler-rt）。
- 候选：npm 上的 `@yowasp/clang`（clang 与 lld 编成的 WebAssembly，默认目标 wasm32-wasip1）。11-27 查到的版本是
  `22.0.0-git20695-13`，解开约 104 MB，包的 license 字段写 ISC——以包里的许可文件原文为准。
- 盒子拒绝直接装载 WASI 程序（`src/kernel/loader.ts`：`ENOEXEC`），但盒里的 Node 有 WebAssembly 和 `node:wasi`
  （architecture.md“WASI 与 napi-rs 的 Wasm 绑定”），所以路子是在盒里的 node 下跑它。

## 先读

AGENTS.md、`src/nodejs/AGENTS.md`、toolchain.md 的“组成”“编译”“预处理与运行”“共享库”、`tools/toolchain/wali-cc`（目标、
sysroot 布局与链接参数）、`tools/build-programs.mjs`（无 libc 测试程序的编法）、`tools/prepare-wasm.mjs` 的文件头。

## 环境（全新云端容器）

1. `npm install`；v0.5.0 release 的程序包放仓库根目录，照 README 解开：
   `tar -xzf h5box-apps-0.5.0.tar.gz -C demo --strip-components=1 h5box-apps-0.5.0/apps`。
2. `npm run build:node`（按本树编 `node.jsexe`）；`npm run build`；盒里：
   `node bin/h5box.mjs --rootfs demo/rootfs.h5img --js-executables --net direct sh`（盒外装好的目录可 `--copy` 进去）。
3. 对照：宿主 `npm run build:programs -- <名>` 用宿主的 clang 编 `tests/programs/` 的一个程序，`node tools/prepare-wasm.mjs`
   预处理，`node bin/h5box.mjs --add <它>.wasm <名>` 运行（toolchain.md“预处理与运行”）；改动的产物只作对照，不提交。

## 要回答的

1. **跑得起来吗**：先在宿主原生 Node 上、再在盒里的 node 上编 hello world（wasip1 目标）。它怎么实例化（自带的 JS 运行时还是
   `node:wasi`）；下载与解开的体积、峰值内存、冷热两次的时间，与宿主原生对比。盒里失败的，分运行时缺口、内核缺口、上限。
2. **能产出盒子能跑的程序吗**：
   - 这个 clang 认不认 `wasm32-unknown-linux-muslwali`（`-print-targets`、`-###` 看驱动的默认值，对照 wali-cc 依赖的那些）；
     它是 LLVM 22 的开发快照，工作站是 23.1.4：两边的目标文件、`-pthread`、TLS、异常的编码能不能混用。
   - 不要 sysroot 的一路：照 build-programs.mjs 的参数（`wasm32-unknown-unknown`、无 libc）在盒里编一个 `tests/programs/` 的程序，
     prepare-wasm 在盒里跑（Binaryen 的 npm 包、它导入的 `.ts`），装进 `/usr/bin` 运行；与宿主编出的逐项比。
   - 要 libc 的一路缺什么：wali-musl 的头文件与 `libc.a`、crt 文件、compiler-rt builtins 与 `wali_rt.o`、Linux UAPI 头文件，
     C++ 再加 libc++；fork、setjmp 的程序要 prepare-wasm 的 Asyncify，量它在盒里的时间与内存。
3. **工作站要导出什么**：sysroot 包的清单（目录、文件、大约体积、各自的许可），交主会话在工作站上准备；拿到之前不猜内容。
4. **值不值**：体积与首次下载、编一个小程序的时间、能编到多大（BusyBox 级别？pip 装 sdist 里的 C 扩展？），对照用例
   （agent 在盒里写小 C 程序、教学）。

## 不做与并行的规矩

- 与兼容那几件同时进行：只动自己的文件（结论文档、`prototypes/inbox-cc/`）；改了产品代码才跑 `npm run regress`（affected）。
- 不进程序包、不接进 `npm run build` 与镜像；不重编 C 程序；不改 `wali-cc` 与工具链镜像。挡路的运行时缺口：小的修了单独提交
  并带回归测试，大的记下来交主会话。

## 交付

- 从最新 main 开分支；结论文档（中文，按上面四问作答，附量到的数和失败的原文）；最小演示的脚本放 `prototypes/inbox-cc/`
  （不接进构建，附 README）；最小演示的路线：哪几步今天就能做、哪几步要等 sysroot 包、各自谁做。
- **提交**：格式照 CLAUDE.md（中文 `type:简短说明`，下面每行 `- 描述`）。**回报**：能不能、差什么、值不值；sysroot 清单；
  要项目所有者拍板的（比如 LLVM 版本与工作站不一致怎么办、体积能不能接受）。

## 规矩

- 许可与隐私：先读 `@yowasp/clang` 与 LLVM 的许可原文再用，第三方的产物不入库；不用 BrowserPod 的代码或资源；文档与提交里
  不写个人信息。说“能”要有盒里跑出来的证据，说“不能”要有报错原文。
