// Demo: an interactive shell in a box, on an xterm.js terminal.

import { FitAddon } from '@xterm/addon-fit';
import { Terminal as Xterm } from '@xterm/xterm';
import { boot, type H5Box, type Terminal } from '../src/index.ts';

const statusEl = document.getElementById('status') as HTMLElement;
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
  theme: { background: '#0d1117', foreground: '#e6edf3', cursor: '#e6edf3', selectionBackground: '#264f78' },
});
const fit = new FitAddon();
xterm.loadAddon(fit);
xterm.open(document.getElementById('terminal') as HTMLElement);
fit.fit();
new ResizeObserver(() => fit.fit()).observe(document.getElementById('terminal') as HTMLElement);

const portalsEl = document.getElementById('portals') as HTMLElement;
const portalsEmptyEl = document.getElementById('portals-empty') as HTMLElement;
const previewEl = document.getElementById('preview') as HTMLIFrameElement;

const SNIPPETS = [
  'help',
  'ls -l /bin',
  'ps',
  'sh demo.sh',
  'httpd /srv/www &',
  'curl http://localhost:8080/',
  '/opt/tests/procs',
  '/opt/tests/threads',
];

/** Shows the servers that are reachable through portals. */
function setupPortals(box: H5Box): void {
  const links = new Map<number, HTMLAnchorElement>();
  const update = (): void => {
    portalsEmptyEl.hidden = links.size > 0;
    previewEl.hidden = links.size === 0;
  };
  box.onPortal(({ port, url }) => {
    const a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = `port ${port} → ${new URL(url).pathname}`;
    a.dataset.port = String(port);
    links.get(port)?.remove();
    links.set(port, a);
    portalsEl.append(a);
    previewEl.src = url;
    update();
  });
  box.onPortalClosed((port) => {
    links.get(port)?.remove();
    links.delete(port);
    if (links.size === 0) previewEl.removeAttribute('src');
    update();
  });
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

async function shellLoop(box: H5Box, term: Terminal): Promise<void> {
  for (;;) {
    const code = await box.run('/bin/sh', [], { terminal: term, cwd: '/root' });
    xterm.write(`\r\n\x1b[2m[shell exited with status ${code}; starting a new one]\x1b[0m\r\n`);
  }
}

async function main(): Promise<void> {
  const started = performance.now();
  // ?rootfs=<path> boots another image of this site instead (relative to the page).
  const param = new URLSearchParams(location.search).get('rootfs');
  const other = param ? new URL(param, location.href) : null;
  const rootfs = other?.origin === location.origin ? other : new URL('../rootfs.h5img', import.meta.url);
  let box: H5Box;
  let persistent = true;
  try {
    // Files under /root and /home survive reloads.
    box = await boot({ rootfs, storageKey: 'h5box-demo' });
  } catch (err) {
    // Another tab holds the storage key: run this one without persistence.
    if ((err as { code?: string }).code !== 'EBUSY') throw err;
    persistent = false;
    box = await boot({ rootfs });
  }
  window.addEventListener('pagehide', () => void box.sync());
  box.onLog((level, message) => {
    if (level === 'warn' || level === 'error') console.warn(`[kernel] ${message}`);
  });
  setupPortals(box);
  try {
    await box.enablePortals({ serviceWorkerUrl: new URL('../portal.sw.js', import.meta.url) });
  } catch (err) {
    console.warn('portals are unavailable:', err);
  }
  const term = await box.createTerminal(xterm);
  const motd = await box.readFile('/etc/motd', 'utf-8');
  xterm.write(motd.replace(/\n/g, '\r\n'));
  setStatus(
    `ready · booted in ${Math.round(performance.now() - started)} ms${persistent ? '' : ' · not persistent (open in another tab)'}`,
    'ready',
  );

  for (const text of SNIPPETS) {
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
  Object.assign(window, { h5box: box, boot, xterm, terminal: term });
  xterm.focus();
  await shellLoop(box, term);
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
