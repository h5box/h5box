# h5box

[中文说明](README.zh.md) · [v0.10.0 Release](https://github.com/h5box/h5box/releases/tag/v0.10.0) · [Docs](docs/README.md)

**h5box is a Linux-compatible kernel and a desktop shared by people and AI, running in a browser tab.**<br>
Give AI a real computer to work on — one people can watch and take over at any time.

Real Linux userland programs — shell, Python, Node, git, a desktop, and office and creative apps — run directly in the browser with no server. Both AI agents and people can see and operate the same computer (user input always takes priority), with the boundary cleanly between inside and outside the box, designed for small size and fast execution.

| Developer view (`/dev.html`) | Browser desktop (`/`) |
| :---: | :---: |
| ![Developer view: shell, pipeline, HTTP server inside the box and its Portal preview](docs/demo.png) | ![Browser desktop with icons, taskbar, and an office presentation app in a tab (shown in Chinese UI; supports ?lang=en)](docs/deckcraft-box-desktop-zh.png) |

## Quick start

Needs Node.js ≥ 22.18.

```bash
npm install
npm run build
npm run serve
```

- <http://localhost:8080/> — browser desktop (file explorer, task manager, notepad; with the program bundle also a terminal, built-in browser, and 7 office and creative apps). The home folder persists in browser storage (`#reset` clears it; `?lang=en` / `?lang=zh` switches language; [docs/desktop.md](docs/desktop.md)).
- <http://localhost:8080/dev.html> — developer view: terminal with process, file, Portal, and activity panels.

Or enter a box straight from your own terminal, without a browser:

```bash
node bin/h5box.mjs                               # built-in toolbox shell (no build needed)
node bin/h5box.mjs --rootfs demo/rootfs.h5img    # full image built by `npm run build`
```

### Program bundle and release assets

Without the bundle, the box has a built-in toolbox (a shell and 36 commands; type `help`). Download `h5box-apps-0.10.0.tar.gz` from the [v0.10.0 release](https://github.com/h5box/h5box/releases/tag/v0.10.0), unpack it into `demo/apps`, and rebuild `demo/rootfs.h5img` and `demo/desktop.h5img`:

```bash
tar -xzf h5box-apps-0.10.0.tar.gz -C demo --strip-components=1 h5box-apps-0.10.0/apps
npm run build
```

What the bundle adds:

- **CLI and runtimes**: BusyBox, bash, GNU coreutils/grep/sed/awk/make, git, curl, sqlite3, FFmpeg, ripgrep, fd, jq, vim, lua, OpenSSH client, Python 3.14 (`pip` + 23 prebuilt packages such as numpy, pandas, matplotlib, Pillow, lxml, pydantic), and an experimental Node.js runtime (`node`, `npm`, off by default — append `?node=1` to the demo URL or pass `--js-executables` to the CLI; see [Browsers and limits](#browsers-and-limits)).
- **Desktop, office and creative apps**: `foot` terminal, 7 unified desktop+CLI apps with per-process `ctl` automation (Documents, Spreadsheets, Presentations, PDF, 3D Modeling, CAD, Image Editor), graphical examples (SDL, raylib, Dear ImGui, OpenGL ES, WebGPU), and CJK/office fonts.

Also attached to the [v0.10.0 release](https://github.com/h5box/h5box/releases/tag/v0.10.0): `h5box-dist-0.10.0.tar.gz` (prebuilt Apache-2.0 browser runtime, ~2.32 MB — ready to host without building from source), `h5box-apps-0.10.0-source.tar` (corresponding source for copyleft and co-linked components), and `SHA256SUMS`. Full manifest and licenses: `THIRD-PARTY.md` in the bundle, [docs/third-party-programs.md](docs/third-party-programs.md), and [docs/releases/v0.10.0.md](docs/releases/v0.10.0.md).

## Why h5box

- **Real Linux processes on WebAssembly JIT.** A **box** is one TypeScript kernel instance in a Worker with `fork`/`execve`, pipes, signals, threads, a POSIX filesystem, terminals, and sockets. C, C++, and Rust programs compile with upstream LLVM and Rust for the open [WALI](https://github.com/arjunr2/WALI) ABI ([WASI preview1](docs/wasi.md) programs run directly too) — no CPU emulation for WebAssembly, so compute runs at JIT speed. Prebuilt x86 binaries do not run; AArch64 Linux binaries can run through an optional translator (`boot({ arm64: true })`, off by default; [docs/arm64-jit.md](docs/arm64-jit.md)).
- **A desktop shared by people and AI.** Built-in Wayland-subset compositor, desktop shell, in-box browser (with Playwright and `pywebview` support, [docs/browser.md](docs/browser.md)), Web Serial (`/dev/ttyUSB*`, [docs/serial.md](docs/serial.md)), and unified desktop+CLI apps. External AI agents keep the model loop outside the box and act through shell, file, and desktop tools, MCP, or `ctl` — with user input always taking priority ([docs/agent.md](docs/agent.md), [docs/craft-onebin.md](docs/craft-onebin.md)).
- **Small and lazy-loaded.** The core runtime is three scripts of about 830 KB (about 245 KB with brotli); the default BusyBox system boots by fetching about 1 MB of its image. Large programs (Python, FFmpeg, office apps) download on first use and cache in the browser ([docs/images.md](docs/images.md)).
- **No server required.** The kernel, filesystem, processes, and Portal previews live in the tab. `boot()` has no outbound network by default; enable `network: { fetch: true }` for gateway-free HTTP(S)/WebSocket (TLS ends inside the box; API keys injected by the page never enter it, [docs/fetch-network.md](docs/fetch-network.md)), or point to an optional self-hosted Wisp gateway for arbitrary TCP and UDP.
- **Clear boundary, Apache-2.0.** The sandbox boundary sits between inside and outside the box: WebAssembly programs only call kernel imports, and `boot({ frame })` isolates the box on its own origin. Core source and browser bundles are Apache-2.0 with permissive dependencies only; third-party programs stay separate in rootfs images ([NOTICE](NOTICE)).

## Embed in a page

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

The page must be cross-origin isolated (`Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`) and a secure context (`https` or `localhost`). Where it cannot be, `boot({ frame })` hosts the box in an iframe on its own origin, and `boot({ fallback: 'lite' })` provides a limited JavaScript shell. Files to deploy, caching, CSP, and preloading: [docs/embedding.md](docs/embedding.md) (desktop API: [docs/display.md](docs/display.md), [docs/desktop.md](docs/desktop.md)).

## Use as an agent sandbox

The model loop stays outside the box (in your page or on your backend); the box executes commands, edits files, and operates desktop apps with resource limits, audit logs, checkpoints and rollback, and host commands.

```ts
// From a repo checkout or import map you can also import 'h5box' and 'h5box/agent'.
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

## Performance

The same script, the box under Node 22 against native Linux on the same machine (4-core Xeon, 2026-12-08; GNU tools in both, gawk in the box and mawk natively; milliseconds, median of 3 native and 3 box runs):

| Command | Native | h5box |
| --- | ---: | ---: |
| `seq 1000000 \| gzip \| gunzip \| md5sum` | 256 | 857 |
| `dd if=/dev/zero bs=1M count=200 \| sha256sum` | 259 | 1,771 |
| `awk` loop, 3 million iterations | 85 | 672 |
| `seq 300000 \| sort -r \| md5sum` | 47 | 205 |
| 500 × `/bin/true` (fork, exec, wait) | 589 | 2,577 |
| `dd` 200 MiB to `/tmp` | 93 | 983 |
| `dd` 500 MiB through a pipe | 423 | 3,071 |

Compute pays the WebAssembly cost; starting processes, pipes, and small I/O cross the kernel's worker channel (about 3 µs per syscall round trip) and are the slower part. Reproducible benchmark suite: [bench/README.md](bench/README.md). Startup timings and download sizes: [docs/status.md](docs/status.md#性能与已知限制).

## Browsers and limits

- **Browser support**: Chromium and Firefox pass the whole test suite; WebKit (Playwright's Linux build) is recorded only. Real Safari and mobile browsers are not tested. Wasm SIMD128 features (optional ARM64 translator, FFmpeg, and several creative apps) require Chrome 91 / Firefox 89 / Safari 16.4+.
- **Sandbox boundary**: WebAssembly confines box programs to kernel imports; use `boot({ frame })` to separate the box and its Portal pages from your host page. Experimental Node.js (`jsExecutables`) runs in the browser's JavaScript engine outside WebAssembly and is off by default.
- **Processes and memory**: About 120 concurrent processes in Chromium (defaults to 96 processes / 256 tasks per box); processes do not share memory (`MAP_SHARED` is a private copy).
- **Command compatibility**: 435 of the 477 commands an agent uses most produce the same output as on Ubuntu (91%, [docs/compat.md](docs/compat.md)).

Full list of known limits and roadmap: [docs/status.md](docs/status.md).

## Documentation

[docs/README.md](docs/README.md) maps all manuals (most are written in Chinese). Start with [docs/releases/v0.10.0.md](docs/releases/v0.10.0.md) (release notes), [docs/status.md](docs/status.md) (what works, limits, numbers), [docs/architecture.md](docs/architecture.md), and [AGENTS.md](AGENTS.md) (working on the repository).

## License

[Apache-2.0](LICENSE) for this repository and browser runtime (`h5box-dist`). Third-party material in the repository: [NOTICE](NOTICE). Prebuilt programs in `h5box-apps` keep their own licenses ([docs/third-party-programs.md](docs/third-party-programs.md)).
