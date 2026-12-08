# Documentation

Most documents are written in Chinese. The project's own overview is the [README](../README.md)
([中文](../README.zh.md)); [AGENTS.md](../AGENTS.md) is the working guide for anyone changing the code.

## Start here

- [status.md](status.md): what works, regression results per browser, performance and download sizes,
  known limits, roadmap. Kept current.
- [architecture.md](architecture.md): how the kernel, processes, filesystem, images, Portal, networking and
  isolated origins fit together; browser differences and gaps.
- [embedding.md](embedding.md): putting a box in your page: requirements, files to deploy, caching, preloading.
- [testing.md](testing.md): the regression: commands, how tests are chosen, known flaky tests, gate results.

## Using the box

- [agent.md](agent.md): the box as an AI agent's sandbox: `box.exec`, shell sessions, file and desktop tools,
  adapters. [agent-remote.md](agent-remote.md): model loop on a server, box in the browser; MCP and protocol.
- [fetch-network.md](fetch-network.md): outbound HTTP(S) without a gateway: TLS in the box, key injection, allow lists.
- [limits.md](limits.md): resource limits and usage. [audit.md](audit.md): audit records.
- [snapshots.md](snapshots.md): checkpoints, rollback, clones. [volumes.md](volumes.md): persistent volumes.
- [local-dir.md](local-dir.md): mounting a directory of the user's computer. [host-commands.md](host-commands.md):
  commands the embedding page implements.
- [images.md](images.md): building root filesystem images. [lite.md](lite.md): the fallback shell without
  shared memory. [wasi.md](wasi.md): running WASI preview1 programs.
- [process-start.md](process-start.md): process start-up and worker reuse.
- [arm64-jit.md](arm64-jit.md): running AArch64 Linux binaries through the optional translator (`boot({ arm64 })`).

## Display, desktop and devices

- [display.md](display.md): graphical programs (a Wayland subset), windows, clipboard, input, keyboard.
- [desktop.md](desktop.md): the desktop shell: program registry, file explorer, task manager, notepad, file chooser.
- [browser.md](browser.md): the browser inside the box: page host, Playwright, pywebview, app windows.
- [webgpu.md](webgpu.md): `webgpu.h` onto the browser's WebGPU. [audio.md](audio.md): sound (playback).
  [serial.md](serial.md): Web Serial as `/dev/ttyUSB<n>`.

## Programs and toolchains

- [toolchain.md](toolchain.md): the C/C++ toolchain and how each program is built.
  [toolchain-rust.md](toolchain-rust.md): Rust, wgpu, eframe and the office programs.
- [userland.md](userland.md): GNU userland and on-demand programs. [dynamic-loading.md](dynamic-loading.md):
  `dlopen`, Python C extensions, C++ exceptions.
- [craft-onebin.md](craft-onebin.md): the office programs as one binary with a command-line control channel.
- [third-party-programs.md](third-party-programs.md): what the release's program bundle contains, licenses, builds.
- Node.js in the box: [node-addons.md](node-addons.md), [node-async-context.md](node-async-context.md),
  [node-sqlite.md](node-sqlite.md); the guide is [src/nodejs/AGENTS.md](../src/nodejs/AGENTS.md).

## Compatibility

- [compat.md](compat.md): common agent commands against real Linux, system call profiles.
- [compat/](compat/): results of the Node.js, npm and CPython test suites, lane by lane.

## Security reviews

[security/](security/): the gateway and relay, the boundary from pages in the box to the kernel, and the kernel
(with runnable reproductions in `kernel-repro/`). Each opens with its findings and their current state.

## Research and explorations

Records of investigations. Where a feature was built, the manuals above describe what exists now.

- Graphics: [gui.md](gui.md) (GUI and the two graphics bridges), [craft-gpu.md](craft-gpu.md) (GPU needs of
  three office programs), [llama.md](llama.md) (llama.cpp on CPU and WebGPU).
- Office programs: [gridcraft-explore.md](gridcraft-explore.md), [wordcraft-size.md](wordcraft-size.md),
  [craft-mcp-explore.md](craft-mcp-explore.md), [portal-chooser.md](portal-chooser.md) (session bus and file chooser).
- Runtime: [jspi-threads.md](jspi-threads.md) (threads on JSPI stacks), [go-wasm.md](go-wasm.md),
  [go-threads.md](go-threads.md), [inbox-cc.md](inbox-cc.md) (a C compiler in the box, not pursued),
  [rolldown-wasm-panic.md](rolldown-wasm-panic.md), [browser-capabilities.md](browser-capabilities.md).
- Prototypes from these live in [prototypes/](../prototypes/) and are not part of the build.

## Working on the project

- [AGENTS.md](../AGENTS.md) and the `AGENTS.md` of each sub-project (`gateway/`, `relay/`, `src/agent/`,
  `src/nodejs/`, `tools/toolchain/rust/`).
- [handover.md](handover.md): current work in progress, how merges, regressions, deployment and releases are done.
- [tasks/](tasks/README.md): task briefs handed to other workers and the conventions they share; a brief and its
  report are removed once merged and written into the manuals.
