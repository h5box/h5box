<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/logo/h5box-wordmark-dark.svg">
  <img src="docs/logo/h5box-wordmark-light.svg" alt="h5box" width="280">
</picture>

[![Live demo: h5box.dev](https://img.shields.io/badge/live%20demo-h5box.dev-ff6a00)](https://h5box.dev/)
[![Release](https://img.shields.io/github/v/release/h5box/h5box?label=release)](https://github.com/h5box/h5box/releases/latest)
[![Benchmarks](https://img.shields.io/endpoint?url=https%3A%2F%2Fh5box.github.io%2Fh5box%2Fbadges%2Fsummary.json)](https://h5box.github.io/h5box/)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)
[![Browsers: Chromium · Firefox](https://img.shields.io/badge/browsers-Chromium%20%7C%20Firefox-brightgreen)](#browsers-and-limits)
[![Node.js ≥ 22.18](https://img.shields.io/badge/node-%E2%89%A522.18-339933)](package.json)
[![ABI: WALI · WASI · ARM64](https://img.shields.io/badge/ABI-WALI%20%7C%20WASI%20%7C%20ARM64-informational)](#capabilities)

[中文说明](README.zh.md) · [Quick start](#quick-start) · [Gallery](#gallery) · [Capabilities](#capabilities) · [Architecture](#architecture) · [Performance](#performance) · [Docs](docs/README.md)

**h5box is a Linux-compatible kernel and a desktop shared by people and AI, running in a browser tab.**<br>
No server required — open a web page and you have a computer where AI and people work side by side.<br>
**[▶ Try it live](https://h5box.dev/)**: the browser desktop, plus a [developer view](https://h5box.dev/dev.html).<br>
<sub>Open source since December 10, 2026 (Apache-2.0)</sub>

<img src="docs/deckcraft-box-desktop-zh.png" alt="h5box browser desktop with icons, taskbar, and Presentations running in a tab (shown in Chinese UI; supports ?lang=en)" width="780">

*Browser desktop (`/`) running Presentations on top of the built-in Wayland compositor (shown in Chinese UI; supports `?lang=en`).*

</div>

Real Linux userland programs — shell, Python, Node, git, a desktop, and office and creative apps — run directly in the browser with no server. Both AI agents and people can see and operate the same computer (user input always takes priority). The sandbox boundary sits cleanly between inside and outside the box, with a focus on small size and fast execution. The author already uses h5box in several production projects.

## What it can do

- **Execution sandbox for AI agents.** Keep the model loop in your page or backend while delegating shell commands, file edits, Python/Node scripts, desktop apps, and `ctl` automation to a box in the user's browser — with resource limits, audit logs, checkpoint rollback, and host commands, without hosting per-user cloud containers.
- **Human-and-AI computer inside product pages.** Embed a terminal, file window, or full desktop straight into a web app so people can watch what an agent is doing, drop in local files, and take over the mouse and keyboard at any time (user input always wins), with `boot({ frame })` isolating the box on its own origin when needed.
- **Linux CLI, Python, and Node toolchains in a tab.** Run BusyBox, GNU tools, git, sqlite3, FFmpeg, ripgrep, fd, and Python 3.14 (with 23 prebuilt packages including numpy, pandas, and matplotlib), plus an optional experimental Node.js runtime for Vite or Next.js projects; large programs download on first use and are cached locally.
- **Desktop office, CAD, 3D modeling, and image editing.** Run 7 unified desktop+CLI apps — Documents, Spreadsheets, Presentations, PDF, 3D Modeling, CAD, and Image Editor — via the built-in Wayland compositor and WebGL 2 / WebGPU bridge, while keeping matching CLI and per-process `ctl` automation interfaces.
- **Zero-server classrooms, interactive docs, and offline demos.** Host as plain static files so learners or readers can open a page and immediately run Linux commands, Python analysis, local web servers (previewed via Portal), or Web Serial boards, keeping files in browser storage or user-granted local directories.

## Gallery

Alongside the browser desktop (running Presentations above) and developer view, here are more real programs running inside h5box (desktop app screenshots show Chinese UI):

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/cadcraft-model.png" alt="CADCraft editing an apartment floor plan DXF inside h5box" width="420"><br>
      <strong>CAD (<code>CADCraft</code>)</strong> — DXF/DWG editing, viewport clipping, CLI &amp; <code>ctl</code>
    </td>
    <td width="50%" align="center">
      <img src="docs/photocraft-workspace.png" alt="PhotoCraft editing an image with layers and color panels inside h5box" width="420"><br>
      <strong>Image Editor (<code>PhotoCraft</code>)</strong> — layers, 27 formats incl. RAW, GPU Camera Raw
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/gridcraft-box-desktop-zh.png" alt="GridCraft spreadsheet running inside h5box desktop" width="420"><br>
      <strong>Spreadsheets (<code>GridCraft</code>)</strong> — formulas, embedded cell images, CLI &amp; <code>ctl</code>
    </td>
    <td width="50%" align="center">
      <img src="docs/readme-pdfcraft-16x10.png" alt="PdfCraft viewing and annotating a Chinese PDF inside h5box" width="420"><br>
      <strong>PDF (<code>PdfCraft</code>)</strong> — CJK without embedded fonts, annotations, forms, signing
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/modeling-part-zh.png" alt="SolidCraft parametric 3D modeling viewport inside h5box" width="420"><br>
      <strong>3D Modeling (<code>SolidCraft</code>)</strong> — parametric 3D, STEP/IGES/STL/glTF, WebGPU / WebGL 2
    </td>
    <td width="50%" align="center">
      <img src="docs/llama-api-desktop.png" alt="Built-in browser chatting with local llama-server alongside foot terminal" width="420"><br>
      <strong>Built-in browser, <code>foot</code> &amp; <code>llama.cpp</code> (prototype)</strong> — local <code>/v1</code> API &amp; chat (<a href="docs/llama.md">docs/llama.md</a>, v0.11)
    </td>
  </tr>
</table>

## Capabilities

| Area | Highlights | Docs |
| --- | --- | --- |
| **Kernel & processes** | TypeScript kernel in a Worker: `fork`/`execve`/`posix_spawn`, `pthread` + futex, signals (including in compute loops), pipes, PTYs, TCP/UNIX sockets, `epoll`, `inotify`, resource limits (default 96 procs / 256 tasks), audit logs | [architecture.md](docs/architecture.md) · [process-start.md](docs/process-start.md) · [limits.md](docs/limits.md) · [audit.md](docs/audit.md) |
| **Programs & runtimes** | WALI C/C++/Rust userland (BusyBox, bash, GNU coreutils/grep/sed/awk/make, git, curl, sqlite3, FFmpeg, rg, fd, jq, vim, lua, ssh), Python 3.14 (`dlopen` + 23 prebuilt wheels), direct WASI preview1 & `wasi-threads`, experimental Node.js (off by default) | [userland.md](docs/userland.md) · [dynamic-loading.md](docs/dynamic-loading.md) · [wasi.md](docs/wasi.md) · [third-party-programs.md](docs/third-party-programs.md) |
| **Desktop & apps** | Wayland-subset compositor, desktop shell (file explorer, task manager, notepad, built-in browser with Playwright/`pywebview` support), `foot` terminal, 7 unified desktop+CLI apps with per-process `ctl` | [display.md](docs/display.md) · [desktop.md](docs/desktop.md) · [browser.md](docs/browser.md) · [craft-onebin.md](docs/craft-onebin.md) |
| **AI agent sandbox** | Model loop stays outside; `box.exec` (timeout, `AbortSignal`, process-tree kill), stateful shell, file & V4A patch tools, desktop look/input/manage (user input always takes priority), Claude / OpenAI / generic adapters, remote WebSocket & MCP server, host commands | [agent.md](docs/agent.md) · [agent-remote.md](docs/agent-remote.md) · [host-commands.md](docs/host-commands.md) |
| **Embedding & isolation** | Prebuilt Apache-2.0 browser ESM (`h5box-dist`) and Node host (`bin/h5box.mjs`); `boot({ frame })` isolates kernel, storage, and Portals on a dedicated origin (with DIP on Chromium 137+); `boot({ fallback: 'lite' })` when shared memory is unavailable | [embedding.md](docs/embedding.md) · [architecture.md](docs/architecture.md) · [lite.md](docs/lite.md) |
| **Storage & snapshots** | Block-compressed `.h5img` rootfs (v3 per-block SHA-256, Range on-demand fetch + Cache API), persistent volumes (e.g. IndexedDB), OPFS, read-only local files, read-write local project directories (Chromium), in-memory checkpoints, rollback & clone | [images.md](docs/images.md) · [volumes.md](docs/volumes.md) · [local-dir.md](docs/local-dir.md) · [snapshots.md](docs/snapshots.md) |
| **Networking & Portal** | No outbound network by default; gateway-free `fetch()` HTTP(S)/WebSocket (TLS ends inside the box; page-injected keys never enter it), optional self-hosted Wisp gateway (other TCP & allowlisted UDP), Service Worker Portals & optional public relay | [fetch-network.md](docs/fetch-network.md) · [architecture.md](docs/architecture.md) |
| **GPU, media & devices** | OpenGL ES 2/3 → WebGL 2 and `webgpu.h` → WebGPU command-ring GPU Worker; `/dev/webcodecs` hardware codecs for FFmpeg; `/dev/dsp` audio playback; Web Serial → `/dev/ttyUSB<n>` | [gui.md](docs/gui.md) · [webgpu.md](docs/webgpu.md) · [audio.md](docs/audio.md) · [serial.md](docs/serial.md) |
| **ARM64 (experimental)** | Optional user-mode AArch64 → Wasm JIT and interpreter (`boot({ arm64: true })`, off by default, zero download when off) for static, PIE, and dynamic (musl / glibc) AArch64 Linux ELF binaries (slower than WebAssembly) | [arm64-jit.md](docs/arm64-jit.md) |

## Architecture

```mermaid
flowchart TB
  agent["External AI Agent / MCP"]
  portal["Portal Service Worker"]
  page["Embedding Page · H5Box API (optional iframe)"]
  kernel["Kernel Worker · VFS · Net · Limits"]
  proc["Process Workers ×N · WALI / WASI / ARM64"]
  store[("Rootfs .h5img · Volumes · OPFS · Local Dir")]
  disp["Display / Desktop & GPU Worker (Wayland · GL / WebGPU)"]

  agent -- "AgentToolkit / WebSocket / MCP" --> page
  portal -- "Port requests" --> page
  page -- "postMessage / MessagePort" --> kernel
  kernel <-- "Worker pool & SharedArrayBuffer syscalls" --> proc
  kernel --> store
  proc -- "Wayland & /dev/gpu" --> disp
  disp -- "Frames & input" --> page
```

- **Real Linux processes on WebAssembly JIT.** C, C++, and Rust programs compile with upstream LLVM and Rust for the open [WALI](https://github.com/arjunr2/WALI) ABI ([WASI preview1](docs/wasi.md) runs directly too) — no CPU emulation for WebAssembly, so compute runs at WebAssembly JIT speed. Prebuilt x86 binaries do not run; AArch64 Linux binaries can run through an optional translator (`boot({ arm64: true })`, off by default; slower than WebAssembly — see [docs/arm64-jit.md](docs/arm64-jit.md)).
- **Small, pooled, and lazy-loaded.** Cleanly exited process Workers return to a reuse pool (`workerReuse`). Core runtime scripts are about 830 KB (about 245 KB brotli); the default BusyBox system boots by fetching about 1 MB of its image, and large programs download on first use and are cached in the browser ([docs/images.md](docs/images.md)).
- **No server required.** The kernel, filesystem, processes, and Portal previews live in the tab. `boot()` has no outbound network by default; enable `network: { fetch: true }` for gateway-free HTTP(S) and WebSocket via the browser's `fetch()` (TLS ends inside the box; API keys injected by the page never enter it, [docs/fetch-network.md](docs/fetch-network.md)), or point to an optional self-hosted Wisp gateway for other TCP and allowlisted UDP traffic.
- **Clear sandbox boundary.** WebAssembly confines box programs to kernel imports, and `boot({ frame })` isolates the box and its Portal pages on a dedicated origin. Core source and browser bundles are Apache-2.0 with permissive dependencies only; third-party programs stay separate in rootfs images ([NOTICE](NOTICE)).

## Performance

**Footprint and browser startup** (Chromium 153, local loopback; see [docs/releases/v0.10.0.md](docs/releases/v0.10.0.md) and [docs/status.md](docs/status.md#性能与已知限制)):

- **Runtime size**: 3 core scripts ~**830 KB** (~**245 KB** brotli); full `h5box-dist` archive (with on-demand display, desktop, agent, lite, frame, and ARM64 modules) ~**2.32 MB**; BusyBox initial image fetch ~**1 MB**.
- **Startup (median of 10 runs)**: minimal `boot()` ready in **74 ms** cold / **72 ms** warm (**129 / 115 ms** to shell prompt); full browser desktop ready in **151 / 113 ms** (overlay cleared in **318 / 292 ms**, with **1** Range fetch cold and **0** `.h5img` requests warm via pinned `rootfsSha256`).
- **Syscall channel**: about **3 µs** per round trip across the Worker channel.

**Throughput and process overhead** — the same script, h5box under Node 22 vs native Linux on the same machine (4-core Xeon, 2026-12-08; GNU tools in both, gawk in the box and mawk natively; milliseconds, median of 3 native and 3 box runs):

| Command | Native | h5box |
| --- | ---: | ---: |
| `seq 1000000 \| gzip \| gunzip \| md5sum` | 256 | 857 |
| `dd if=/dev/zero bs=1M count=200 \| sha256sum` | 259 | 1,771 |
| `awk` loop, 3 million iterations | 85 | 672 |
| `seq 300000 \| sort -r \| md5sum` | 47 | 205 |
| 500 × `/bin/true` (fork, exec, wait) | 589 | 2,577 |
| `dd` 200 MiB to `/tmp` | 93 | 983 |
| `dd` 500 MiB through a pipe | 423 | 3,071 |

Compute pays the WebAssembly cost; process creation, pipes, and small I/O cross the kernel's worker channel and are the slower part. Reproducible benchmark suite: [bench/README.md](bench/README.md); live CI dashboard (Chromium vs native Linux, Sigstore-attested): [h5box.github.io/h5box](https://h5box.github.io/h5box/) ([docs/bench-ci.md](docs/bench-ci.md)).

<details>
<summary>More verified benchmarks (Wasm vs ARM64 JIT suite &amp; desktop app startup)</summary>

**Cross-runtime benchmark suite** ([bench/results/20261208-2301.md](bench/results/20261208-2301.md); 4-core Xeon 2.10 GHz, Linux 6.18, Node v22.23.5, median of 3 runs, ms):

| Workload | Native Linux | h5box (Wasm) | h5box (ARM64 JIT) |
| --- | ---: | ---: | ---: |
| `kernels` — 8 C compute kernels (wall) | 2,122 | 3,413 (1.6×; 0.5–1.8× per kernel) | 7,013 (3.3×; 1.6–5.4× per kernel) |
| `tools` — gzip/xz/sort/awk/sed/grep on 15 MB (wall) | 2,318 | 10,529 (4.5×) | 16,477 (7.1×) |
| `python` — CPython 3.14 startup + 7 workloads (wall) | 1,957 | 9,292 (4.7×) | 21,662 (11.1×) |
| `spawn-300` — spawn 300 processes | 407 | 2,083 (5.1×) | 2,445 (6.0×) |
| `files-2000` — create 2,000 files | 116 | 238 (2.1×) | 910 (7.9×) |
| `pipe-256m` — 256 MiB through a pipe | 162 | 1,552 (9.6×) | 2,091 (12.9×) |

**Desktop app launch** (Chromium 153, 1280×800, local loopback, median of 5 runs; [docs/releases/v0.10.0.md](docs/releases/v0.10.0.md)):

- **Spreadsheets (`GridCraft`)**: window **428.5 ms** cold (first painted frame **515.9 ms**, 6 `.h5img` Range requests) / **352.4 ms** warm.
- **Documents (`WordCraft`)**: window **751.0 ms** cold (first painted frame **831.2 ms**, 8 `.h5img` Range requests) / **406.8 ms** warm (after desktop preload).
- **Presentations (`DeckCraft`)**: 20-slide `.pptx` CLI render in **31 ms** (Chromium) / **32 ms** (Firefox).

</details>

## Browsers and limits

- **Browser support**: Chromium and Firefox pass the whole test suite; WebKit (Playwright's Linux build) is recorded only. Real Safari and mobile browsers are not tested. Wasm SIMD128 features (optional ARM64 translator, FFmpeg, and several office and creative apps) require Chrome 91 / Firefox 89 / Safari 16.4+.
- **Sandbox boundary**: WebAssembly confines box programs to kernel imports; use `boot({ frame })` to separate the box and its Portal pages from your host page. Experimental Node.js (`jsExecutables`) runs in the browser's JavaScript engine outside WebAssembly and is off by default.
- **Processes and memory**: About 120 concurrent processes in Chromium (defaults to 96 processes / 256 tasks per box); processes do not share memory (`MAP_SHARED` is a private copy).
- **Command compatibility**: 435 of the 477 commands an agent uses most produce the same output as on Ubuntu (91%, [docs/compat.md](docs/compat.md)).

Full list of known limits and roadmap: [docs/status.md](docs/status.md).

## Getting started

### Quick start

Needs Node.js ≥ 22.18.

```bash
npm install
npm run build
npm run serve
```

- <http://localhost:8080/> — browser desktop (file explorer, task manager, notepad, built-in browser; with the program bundle also a terminal and 7 office and creative apps). The home folder persists in browser storage (`#reset` clears it; `?lang=en` / `?lang=zh` switches language; [docs/desktop.md](docs/desktop.md)).
- <http://localhost:8080/dev.html> — developer view: terminal with process, file, Portal, and activity panels.

Or enter a box straight from your own terminal, without a browser (requires `npm install` first):

```bash
node bin/h5box.mjs                               # built-in toolbox shell (after npm install; no build needed)
node bin/h5box.mjs --rootfs demo/rootfs.h5img    # CLI image built by npm run build (includes bundled CLI tools once unpacked)
```

### Embed in a page

Get `dist/` from `npm run build` or `h5box-dist-0.10.0.tar.gz` on GitHub Releases (not published to npm):

```ts
import { boot } from './dist/h5box.js';

const box = await boot({ rootfs: '/rootfs.h5img' });
const r = await box.exec('ls /usr/bin | wc -l');             // { stdout, stderr, exitCode, ... }

// Attach a terminal (xterm.js)
const term = await box.createTerminal(xterm);
await box.run('/bin/sh', [], { terminal: term, cwd: '/root' });

// Or mount the shared desktop into a container element (use desktop.h5img for bundled apps)
await box.display.enable();
await box.display.attach(el, { desktop: true });
```

The page must be cross-origin isolated (`Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`) and a secure context (`https` or `localhost`). Where it cannot be, `boot({ frame })` hosts the box in an iframe on its own origin (on Chromium 137+, DIP lets the embedding page stay non-isolated), and `boot({ fallback: 'lite' })` provides a limited JavaScript shell. Files to deploy, caching, CSP, and preloading: [docs/embedding.md](docs/embedding.md) (desktop API: [docs/display.md](docs/display.md), [docs/desktop.md](docs/desktop.md)).

### Use as an AI agent sandbox

The model loop stays outside the box (in your page or on your backend); the box executes commands, edits files, and operates desktop apps with resource limits, audit logs, checkpoints and rollback, and host commands.

```ts
// With a bundler in a repo checkout, or an import map, you can also import 'h5box' and 'h5box/agent'.
import { boot } from './dist/h5box.js';
import { AgentToolkit, serveToolkit, webSocketTransport } from './dist/agent.js';

const box = await boot({ rootfs: '/rootfs.h5img', limits: { memoryBytes: 1 << 30 } });
const kit = new AgentToolkit(box, { cwd: '/root' });
serveToolkit(kit, () => webSocketTransport('wss://backend.example/agent'), {
  credential: () => fetch('/agent-token').then((r) => r.text()),
  allow: { tools: ['shell', 'read', 'write', 'search'], read: ['/root', '/tmp'], write: ['/root'] },
});
```

In-page model loop, adapters for Claude, OpenAI, and generic function tools, and desktop tools: [docs/agent.md](docs/agent.md). Backend hub, MCP server, multi-user sidecar, and protocol: [docs/agent-remote.md](docs/agent-remote.md). Office and creative app `ctl`: [docs/craft-onebin.md](docs/craft-onebin.md).

## Program bundle and release assets

Without the bundle, the box has a built-in toolbox (a shell and 36 commands; type `help`). Download `h5box-apps-0.10.0.tar.gz` from the [v0.10.0 release](https://github.com/h5box/h5box/releases/tag/v0.10.0), unpack it into `demo/apps`, and rebuild `demo/rootfs.h5img` (CLI/developer view image with core tools plus numpy and pandas) and `demo/desktop.h5img` (desktop image with all bundled apps, fonts, and all 23 Python packages):

```bash
tar -xzf h5box-apps-0.10.0.tar.gz -C demo --strip-components=1 h5box-apps-0.10.0/apps
npm run build
```

What the bundle adds:

- **CLI and runtimes**: BusyBox, bash, GNU coreutils/grep/sed/awk/make, git, curl, sqlite3, FFmpeg, ripgrep, fd, jq, vim, lua, OpenSSH client, Python 3.14 (`pip` + 23 prebuilt packages such as numpy, pandas, matplotlib, Pillow, lxml, pydantic), and an experimental Node.js runtime (`node`, `npm`, off by default — append `?node=1` to the demo URL or pass `--js-executables` to the CLI; see [Browsers and limits](#browsers-and-limits)).
- **Desktop, office and creative apps**: `foot` terminal, 7 unified desktop+CLI apps with per-process Unix-socket `ctl` automation (Documents, Spreadsheets, Presentations, PDF, 3D Modeling, CAD, Image Editor), graphical examples (SDL, raylib, Dear ImGui, OpenGL ES, WebGPU), and CJK/office fonts.

Also attached to the [v0.10.0 release](https://github.com/h5box/h5box/releases/tag/v0.10.0): `h5box-dist-0.10.0.tar.gz` (prebuilt Apache-2.0 browser runtime, ~2.32 MB — ready to host without building from source), `h5box-apps-0.10.0-source.tar` (corresponding source for copyleft programs and components linked alongside them), and `SHA256SUMS`. Full manifest and licenses: `THIRD-PARTY.md` in the bundle, [docs/third-party-programs.md](docs/third-party-programs.md), and [docs/releases/v0.10.0.md](docs/releases/v0.10.0.md).

## Documentation

[docs/README.md](docs/README.md) maps all manuals (most are written in Chinese). Start with [docs/releases/v0.10.0.md](docs/releases/v0.10.0.md) (release notes), [docs/status.md](docs/status.md) (what works, limits, numbers), [docs/architecture.md](docs/architecture.md), [docs/embedding.md](docs/embedding.md), and [AGENTS.md](AGENTS.md) (working on the repository).

## License

[Apache-2.0](LICENSE) for this repository and browser runtime (`h5box-dist`). Third-party material in the repository: [NOTICE](NOTICE). Prebuilt programs in `h5box-apps` keep their own licenses ([docs/third-party-programs.md](docs/third-party-programs.md)).
