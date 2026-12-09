// Demo: an interactive shell in a box, on an xterm.js terminal.

import { FitAddon } from '@xterm/addon-fit';
import { Terminal as Xterm } from '@xterm/xterm';
import { boot, indexedDbVolumeStore, type BootOptions, type H5Box, type HostCommands, type PortalShare, type Terminal } from '../src/index.ts';
import { setupActivity } from './activity.ts';
import { setupFiles } from './files.ts';
import { allowRelayHosts, demoNetwork } from './network.ts';

const statusEl = document.getElementById('status') as HTMLElement;
// The desktop (the site's front page), with this page's parameters (the network ones are the same).
(document.getElementById('desktop-link') as HTMLAnchorElement).search = location.search;
const processesEl = document.getElementById('processes') as HTMLElement;
const snippetsEl = document.getElementById('snippets') as HTMLElement;

function setStatus(text: string, state: 'booting' | 'ready' | 'error'): void {
  statusEl.textContent = text;
  statusEl.dataset.state = state;
}

const xterm = new Xterm({
  fontFamily: "ui-monospace, 'SF Mono', 'Cascadia Code', Menlo, Consolas, 'Liberation Mono', monospace",
  fontSize: 14,
  cursorBlink: true,
  scrollback: 5000,
  // The page's own colours (dev.html), and a palette that goes with them instead of xterm.js's default.
  theme: {
    background: '#0d1117',
    foreground: '#e6edf3',
    cursor: '#e6edf3',
    selectionBackground: '#264f78',
    black: '#484f58',
    red: '#ff7b72',
    green: '#3fb950',
    yellow: '#d29922',
    blue: '#58a6ff',
    magenta: '#bc8cff',
    cyan: '#39c5cf',
    white: '#b1bac4',
    brightBlack: '#6e7681',
    brightRed: '#ffa198',
    brightGreen: '#56d364',
    brightYellow: '#e3b341',
    brightBlue: '#79c0ff',
    brightMagenta: '#d2a8ff',
    brightCyan: '#56d4dd',
    brightWhite: '#f0f6fc',
  },
});
const fit = new FitAddon();
xterm.loadAddon(fit);
xterm.open(document.getElementById('terminal') as HTMLElement);
fit.fit();
// A soft keyboard's line break or deletion with no key of its own (an input method's edit; xterm.js takes keys, keyCode
// 229 included, and text): Enter and Backspace, as its keys would be. Not when the browser would put it in anyway.
xterm.textarea?.addEventListener('beforeinput', (ev) => {
  const t = ev.inputType;
  const data = t === 'insertLineBreak' || t === 'insertParagraph' || (t === 'insertText' && ev.data === '\n') ? '\r' : t === 'deleteContentBackward' ? '\x7f' : null;
  if (data === null || ev.isComposing || !ev.cancelable) return;
  ev.preventDefault();
  xterm.input(data);
});
new ResizeObserver(() => fit.fit()).observe(document.getElementById('terminal') as HTMLElement);

const portalsEl = document.getElementById('portals') as HTMLElement;
const portalsEmptyEl = document.getElementById('portals-empty') as HTMLElement;
const previewEl = document.getElementById('preview') as HTMLIFrameElement;

/** Commands to try; with BusyBox, its web server and client stand in for the toolbox's. */
function snippets(busybox: boolean, arm64: boolean): string[] {
  return [
    'help',
    'ls -l /bin',
    'ps',
    'sh demo.sh',
    busybox ? 'httpd -fvv -p 8080 -h /srv/www &' : 'httpd /srv/www &',
    busybox ? 'wget -qO- localhost:8080' : 'curl http://localhost:8080/',
    '/opt/tests/procs',
    '/opt/tests/threads',
    ...(arm64 ? ['/opt/arm64/hello'] : []),
  ];
}

/**
 * The terminal's shell: a login shell, which reads /etc/profile. That is
 * BusyBox's ash, or bash with ?shell=bash; without BusyBox, the bundled
 * toolbox shell (which takes no options).
 */
async function loginShell(box: H5Box, busybox: boolean): Promise<[string, string[]]> {
  if (new URLSearchParams(location.search).get('shell') === 'bash' && (await box.exists('/bin/bash'))) {
    return ['/bin/bash', ['-l']];
  }
  return busybox ? ['/bin/sh', ['-l']] : ['/bin/sh', []];
}

/** How long after the previewed server stopped the preview shows another one. */
const PREVIEW_MOVES_MS = 300;

/**
 * Shows the servers that are reachable through portals. With a relay
 * (?relay=<its URL, token included>, see relay/), each gets a button that
 * shares it at a public URL. A box in a frame serves its portals on the
 * frame's origin, which browsers that partition storage serve in this page's
 * frames only: its links open in the preview.
 */
function setupPortals(box: H5Box, relay: string | null, framed: boolean): void {
  const rows = new Map<number, HTMLElement>();
  const shares = new Map<number, PortalShare>();
  /** The port the preview shows. */
  let shown = -1;
  /** Set while the preview waits to move to another portal. */
  let moving: ReturnType<typeof setTimeout> | null = null;
  const update = (): void => {
    portalsEmptyEl.hidden = rows.size > 0;
    previewEl.hidden = rows.size === 0;
  };
  box.onPortal(({ port, url }) => {
    const row = document.createElement('div');
    const a = document.createElement('a');
    a.href = url;
    a.target = framed ? previewEl.name : '_blank';
    a.rel = 'noopener';
    a.textContent = `port ${port} → ${new URL(url).pathname}`;
    a.dataset.port = String(port);
    row.append(a);
    if (relay) row.append(...shareControls(box, port, relay, shares));
    rows.get(port)?.remove();
    rows.set(port, row);
    portalsEl.append(row);
    if (moving !== null) clearTimeout(moving);
    moving = null;
    previewEl.src = url;
    shown = port;
    update();
  });
  box.onPortalClosed((port) => {
    rows.get(port)?.remove();
    rows.delete(port);
    shares.get(port)?.close();
    if (port === shown) {
      // Not the page of a server that stopped (a dev server's client would keep asking it): the newest
      // one left, a moment later. Servers stopped together close one after the other, and the preview
      // must not ask one that is about to go (a 502).
      shown = -1;
      previewEl.src = 'about:blank';
      if (moving !== null) clearTimeout(moving);
      moving = setTimeout(() => {
        moving = null;
        const next = [...rows.values()].at(-1)?.querySelector('a');
        if (next) previewEl.src = next.href;
        else previewEl.removeAttribute('src');
        shown = next ? Number(next.dataset.port) : -1;
      }, PREVIEW_MOVES_MS);
    }
    update();
  });
}

/** A button that shares `port` through the relay, and the public URL while it is shared. */
function shareControls(box: H5Box, port: number, relay: string, shares: Map<number, PortalShare>): HTMLElement[] {
  const button = document.createElement('button');
  button.textContent = 'share';
  button.dataset.share = String(port);
  const link = document.createElement('a');
  link.className = 'public';
  link.target = '_blank';
  link.rel = 'noopener';
  link.dataset.public = String(port);
  link.hidden = true;
  button.addEventListener('click', async () => {
    const open = shares.get(port);
    if (open) return open.close();
    button.disabled = true;
    try {
      const share = await box.share(port, { relay });
      shares.set(port, share);
      link.href = link.textContent = share.url;
      link.hidden = false;
      button.textContent = 'stop sharing';
      share.onStatus((state, reason) => {
        link.classList.toggle('offline', state === 'offline');
        link.title = state === 'online' ? '' : reason;
        if (state !== 'closed') return;
        shares.delete(port);
        link.hidden = true;
        button.textContent = 'share';
      });
    } catch (err) {
      console.warn(`cannot share port ${port}:`, err);
      button.title = String((err as Error)?.message ?? err);
    } finally {
      button.disabled = false;
    }
  });
  return [button, link];
}

function renderProcesses(list: { pid: number; argv: string[]; state: string }[]): void {
  processesEl.replaceChildren(
    ...list.map((p) => {
      const row = document.createElement('tr');
      const pid = document.createElement('td');
      pid.className = 'pid';
      pid.textContent = String(p.pid);
      const cmd = document.createElement('td');
      cmd.textContent = p.argv.join(' ') + (p.state === 'running' ? '' : ` (${p.state})`);
      row.append(pid, cmd);
      return row;
    }),
  );
}

async function shellLoop(box: H5Box, term: Terminal, [shell, args]: [string, string[]]): Promise<void> {
  for (;;) {
    const code = await box.run(shell, args, { terminal: term, cwd: '/root' });
    xterm.write(`\r\n\x1b[2m[shell exited with status ${code}; starting a new one]\x1b[0m\r\n`);
  }
}

async function main(): Promise<void> {
  const started = performance.now();
  const params = new URLSearchParams(location.search);
  // ?frame=<URL of dist/frame.html on another origin> runs the box in a frame there: its
  // programs, storage and portals belong to that origin, and its network is confined.
  const frameParam = params.get('frame');
  const frame = frameParam ? new URL(frameParam, location.href) : undefined;
  // ?net=, ?relay=, ?fetch=, &proxy=, &dns= (network.ts).
  const { net, relay, fetch: fetchOn, proxy, network } = demoNetwork(params, !!frame);
  // ?node=1 lets JavaScript executables run: the experimental Node.js runtime (npm run build:node).
  // They are not sandboxed: what runs in the box can then act as the origin it runs on,
  // this page's unless the box is in a frame.
  const jsExecutables = params.get('node') === '1';
  // ?arm64=1 lets AArch64 Linux executables run, translated to WebAssembly (docs/arm64-jit.md);
  // ?arm64=interp interprets every instruction. Off by default; boxes booted from the console use the same setting.
  const arm64Param = params.get('arm64');
  const arm64: BootOptions['arm64'] = arm64Param === '1' ? true : arm64Param === 'interp' ? { jit: false } : undefined;
  // ?rootfs=<path> boots another image of this site (or of the frame's) instead, relative to the page (or frame).
  const site = frame ?? new URL(location.href);
  const param = params.get('rootfs');
  const other = param ? new URL(param, site) : null;
  const rootfs = other?.origin === site.origin ? other : new URL('../rootfs.h5img', frame ?? import.meta.url);
  // ?reuse=<JSON> boots this box, and those booted from the console, with that BootOptions.workerReuse:
  // false, or e.g. {"shareHeld":false,"pinned":2} (docs/process-start.md).
  const reuse = params.get('reuse');
  const workerReuse = reuse ? (JSON.parse(reuse) as BootOptions['workerReuse']) : undefined;
  const bootWith = (o: BootOptions = {}): Promise<H5Box> =>
    boot({ ...o, fallback: undefined, workerReuse: o.workerReuse ?? workerReuse, arm64: o.arm64 ?? arm64 });
  // A command of the box that this page carries out (docs/host-commands.md): `notify hello` shows "hello" here.
  const commands: HostCommands = {
    notify: { description: "Shows its arguments in the status bar of the demo page.", run: (ctx) => setStatus(ctx.argv.slice(1).join(' '), 'ready') },
  };
  const box = await bootWith({ rootfs, network, jsExecutables, frame, audit: true, commands });
  // /root is a volume in this page's IndexedDB, one for each image: what is written there survives reloads, the
  // rest of the system starts afresh (docs/volumes.md). Another tab that has it: this one keeps /root in memory.
  const home = rootfs === other ? `h5box-demo-root:${other.pathname}` : 'h5box-demo-root';
  let kept = '';
  try {
    await box.mount('/root', { type: 'volume', store: indexedDbVolumeStore(home), key: home });
  } catch (err) {
    const code = (err as { code?: string }).code;
    kept = code === 'EBUSY' ? 'not persistent (open in another tab)' : `/root not persistent (${code ?? String(err)})`;
    if (code !== 'EBUSY') console.warn('/root is not kept:', err);
  }
  allowRelayHosts(box, relay);
  box.onLog((level, message) => {
    if (level === 'warn' || level === 'error') console.warn(`[kernel] ${message}`);
  });
  setupPortals(box, relay, !!frame);
  // What the box does (docs/audit.md): kept in this tab only, the newest events shown.
  setupActivity(box);
  try {
    await box.enablePortals({ serviceWorkerUrl: new URL('../portal.sw.js', import.meta.url) });
  } catch (err) {
    console.warn('portals are unavailable:', err);
  }
  const term = await box.createTerminal(xterm);
  // The welcome text; where it would wrap (a phone), its heading only: wrapped columns read worse than none.
  // Its Languages row names node where the image has the runtime, which this page runs only with ?node=1;
  // its ARM64 row names /opt/arm64/hello, which runs only with ?arm64=1 (or ?arm64=interp).
  const plain = (line: string): string => line.replace(/\x1b\[[\d;]*m/g, '');
  const motd = (await box.readFile('/etc/motd', 'utf-8').catch(() => ''))
    .split('\n')
    .map((line) => {
      if (!jsExecutables && /^\s*Languages\s/.test(plain(line))) {
        return line.replace(/(\s|\x1b\[[\d;]*m)node(?=\s|\x1b|$)/, '$1node (?node=1)');
      }
      if (!arm64 && /^\s*ARM64\s/.test(plain(line))) {
        return line.replace(/(\/opt\/arm64\/hello)(?=\s|\x1b|$)/, '$1 (?arm64=1)');
      }
      return line;
    });
  const fits = motd.every((line) => plain(line).length <= xterm.cols);
  xterm.write((fits ? motd : [...motd.slice(0, 2), '', '']).join('\r\n'));
  const busybox = await box.exists('/bin/busybox');
  const notes = [
    frame ? `isolated on ${frame.origin}` : '',
    net ? 'network through a gateway' : '',
    fetchOn ? `HTTP(S) through fetch()${net ? ' for listed hosts' : ''}${proxy ? ' or the CORS proxy' : ''}` : '',
    jsExecutables ? `Node.js (experimental${frame ? '' : ', not sandboxed'})` : '',
    arm64 ? (arm64 === true ? 'ARM64' : 'ARM64 (interpreter)') : '',
    kept,
  ];
  setStatus([`ready · booted in ${Math.round(performance.now() - started)} ms`, ...notes.filter(Boolean)].join(' · '), 'ready');
  // What the fetch network reaches with no server deployed (docs/fetch-network.md).
  if (fetchOn && !proxy) {
    statusEl.title =
      'Through fetch() the box reaches sites that allow cross-origin requests: package registries (npm, PyPI, Go), ' +
      'CDNs (jsDelivr, unpkg, raw.githubusercontent.com), Hugging Face, the REST APIs of GitHub, GitLab, Gitee and Bitbucket, ' +
      'most AI APIs. Not git clone or push, GitHub release assets and archives, or sites without CORS: they answer 403 ' +
      'with the reason. Add &proxy=<a CORS proxy> or use ?net=<a gateway> for those.';
  }

  for (const text of snippets(busybox, !!arm64)) {
    const b = document.createElement('button');
    b.textContent = text;
    b.addEventListener('click', () => {
      term.input(text + '\r');
      xterm.focus();
    });
    snippetsEl.append(b);
  }

  const refresh = async (): Promise<void> => {
    try {
      renderProcesses(await box.processes());
    } catch {
      /* the box is shutting down */
    }
  };
  setInterval(refresh, 1000);
  void refresh();

  // Handy for poking at the box from the browser console (and for tests).
  Object.assign(window, { h5box: box, boot: bootWith, xterm, terminal: term });
  void setupFiles(box);
  xterm.focus();
  await shellLoop(box, term, await loginShell(box, busybox));
}

main().catch((err) => {
  console.error(err);
  setStatus('failed to boot', 'error');
  xterm.write(`\r\n\x1b[31m${String(err?.message ?? err)}\x1b[0m\r\n`);
  if (!crossOriginIsolated && window.top !== window) {
    // Browsers do not grant cross-origin isolation to a page embedded in a
    // frame of a page that is not itself isolated: offer a way out.
    xterm.write('\r\nThis page is embedded in another page. Open it in its own tab to run the demo.\r\n');
    const link = document.createElement('a');
    link.href = location.href;
    link.target = '_blank';
    link.rel = 'noopener';
    link.textContent = 'Open in a new tab';
    link.style.cssText = 'color:#58a6ff;font:13px ui-monospace,monospace;margin-left:12px';
    statusEl.after(link);
  }
});
