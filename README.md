# h5box

**The browser-native sandbox for AI agents — a computer shared by humans and AI that embeds into product pages.**
With a Linux-compatible kernel running directly in a browser tab and no server, it runs real Linux programs compiled
to WebAssembly (and optionally AArch64 Linux binaries, off by default), an embedded desktop, and office apps for
documents, spreadsheets, presentations and PDFs. External AI agents can run commands, read and edit files, and drive
desktop apps through shell, file and desktop tools, MCP, or the office apps' command-line control, sharing the
desktop with the user (user input takes priority).

[中文说明](README.zh.md)

Linux programs compiled to WebAssembly run as real processes in the page: `fork`/`execve`, pipes, signals,
threads, a POSIX filesystem, terminals and sockets, all in the user's browser. A **box** is one kernel instance
with its filesystem, processes and terminals.

![The developer view: a shell, a pipeline, an HTTP server in the box and its Portal preview](docs/demo.png)

- **Programs run as WebAssembly on the browser's JIT.** Nothing is interpreted instruction by instruction:
  C, C++ and Rust programs are built with upstream LLVM and Rust for the open [WALI](https://github.com/arjunr2/WALI)
  ABI (WASI preview1 programs run too), so compute-bound work runs at the speed of WebAssembly.
- **Small.** The runtime is three scripts of about 770 KB (about 230 KB with brotli); the default BusyBox system
  boots by reading about 1 MB of its image. Big programs (Python, FFmpeg) download the first time they run.
- **No server.** The kernel, the filesystem and the processes live in the page. HTTPS goes out through the
  browser's `fetch()` with TLS ended inside the box; keys the page injects never enter it. A WebSocket gateway is
  optional, for other TCP and UDP traffic.
- **A sandbox for AI agents.** The model loop runs outside the box (your page or your backend); the box runs the
  commands and edits the files: stateful shell sessions, file tools, MCP, resource limits, audit logs,
  checkpoints and rollback, host commands.
- **Apache-2.0**, and the browser build only uses permissively licensed code.

It is its own kernel, written in TypeScript, not Linux itself: prebuilt x86 binaries do not run. Programs are
rebuilt for WebAssembly, and the release ships a bundle of them (below). AArch64 Linux binaries can run through an
optional translator (`boot({ arm64: true })`, off by default; [docs/arm64-jit.md](docs/arm64-jit.md)), more slowly.

## Quick start

Needs Node.js ≥ 22.18.

```bash
npm install
npm run build
npm run serve
```

<http://localhost:8080/> is a desktop in the browser (file explorer, task manager, notepad; with the program
bundle also a terminal, a word processor and a spreadsheet). The home folder is kept in the browser across reloads.
<http://localhost:8080/dev.html> is the developer view: a terminal with process, file, Portal and activity panels.

Or enter a box from your own terminal, without a browser:

```bash
node bin/h5box.mjs
```

### The program bundle

Without it the box has a small built-in toolbox (a shell and over 30 commands; type `help`). The bundle
`h5box-apps-0.9.0.tar.gz` from the [v0.9.0 release](https://github.com/h5box/h5box/releases/tag/v0.9.0) adds
BusyBox, bash, GNU coreutils, grep, sed, awk, make, git, curl, Python 3.14 with pip and 23 prebuilt packages
(numpy, pandas, matplotlib, Pillow, lxml, …), sqlite3, FFmpeg, ripgrep, fd, jq, vim, lua, an OpenSSH client,
graphical programs (a terminal, office programs, SDL, raylib, Dear ImGui, OpenGL ES and WebGPU examples) and
CJK fonts. Licenses: `THIRD-PARTY.md` in the bundle and [docs/third-party-programs.md](docs/third-party-programs.md).

```bash
tar -xzf h5box-apps-0.9.0.tar.gz -C demo --strip-components=1 h5box-apps-0.9.0/apps
npm run build
```

The bundle's Node.js runtime (`node`, `npm`) is experimental and off by default: add `?node=1` to the developer
view's address to run it (why: see the sandbox boundary below).

## Embed it in a page

```ts
import { boot } from './dist/h5box.js';

const box = await boot({ rootfs: '/rootfs.h5img' });
const term = await box.createTerminal(xterm);            // an xterm.js instance
await box.run('/bin/sh', [], { terminal: term, cwd: '/root' });
const r = await box.exec('ls /usr/bin | wc -l');          // { stdout, stderr, exitCode, ... }
```

The page must be cross-origin isolated (`Cross-Origin-Opener-Policy: same-origin`,
`Cross-Origin-Embedder-Policy: require-corp`) and a secure context (https or localhost). Where it cannot be,
`boot({ frame })` hosts the box in an iframe of its own origin, and `boot({ fallback: 'lite' })` gives a limited
JavaScript shell. Files to deploy, caching, CSP and preloading: [docs/embedding.md](docs/embedding.md).

## Use it as an agent sandbox

The page offers the box's tools over a connection it opens to your backend; the model loop calls them there,
directly or through MCP.

```ts
import { boot } from 'h5box';
import { AgentToolkit, serveToolkit, webSocketTransport } from 'h5box/agent';

const box = await boot({ rootfs: '/rootfs.h5img', limits: { memoryBytes: 1 << 30 } });
const kit = new AgentToolkit(box, { cwd: '/root' });
serveToolkit(kit, () => webSocketTransport('wss://backend.example/agent'), {
  credential: () => fetch('/agent-token').then((r) => r.text()),
  allow: { tools: ['shell', 'read', 'write', 'search'], read: ['/root', '/tmp'], write: ['/root'] },
});
```

Model loop and box in the same page, adapters for Claude, OpenAI and generic function tools, desktop tools:
[docs/agent.md](docs/agent.md). Backend, MCP server and protocol: [docs/agent-remote.md](docs/agent-remote.md).

## Performance

The same script, the box under Node 22 against native Linux on the same machine (4-core Xeon, 2026-12-08;
GNU tools in both, gawk in the box and mawk natively; milliseconds, median of 3 native and 3 box runs):

| Command | Native | h5box |
| --- | ---: | ---: |
| `seq 1000000 \| gzip \| gunzip \| md5sum` | 256 | 857 |
| `dd if=/dev/zero bs=1M count=200 \| sha256sum` | 259 | 1,771 |
| `awk` loop, 3 million iterations | 85 | 672 |
| `seq 300000 \| sort -r \| md5sum` | 47 | 205 |
| 500 × `/bin/true` (fork, exec, wait) | 589 | 2,577 |
| `dd` 200 MiB to `/tmp` | 93 | 983 |
| `dd` 500 MiB through a pipe | 423 | 3,071 |

Computation pays the WebAssembly cost; starting processes, pipes and small I/O go through the kernel's
cross-worker channel (a system call round trip is about 3 µs) and are the slower part. Startup and download
sizes: [docs/status.md](docs/status.md#性能与已知限制).

## Browsers and limits

- Chromium and Firefox pass the whole test suite; WebKit (Playwright's Linux build) is recorded only. Real
  Safari and mobile browsers are not tested.
- The sandbox boundary is WebAssembly: programs only reach what the kernel imports to them. JavaScript
  executables (the experimental Node.js runtime) are outside it and off by default.
- About 120 processes at once in Chromium; processes do not share memory (`MAP_SHARED` is a private copy).
- 435 of the 477 commands an agent uses most give the same output as on Ubuntu (91%, [docs/compat.md](docs/compat.md)).

The full list of known limits and the roadmap: [docs/status.md](docs/status.md).

## Documentation

[docs/README.md](docs/README.md) maps all documents. Most are written in Chinese. Start with
[docs/status.md](docs/status.md) (what works, limits, numbers) and [docs/architecture.md](docs/architecture.md).

## License

[Apache-2.0](LICENSE). Third-party material in the repository: [NOTICE](NOTICE).
