// Boxes for the HTTP cases of http-cases.ts. httpBox() sets one up: BusyBox
// as the system shell, the CA bundle where libcurl looks for it, git's layout
// if the cases use git, and whatever netSetup() adds for the target (the
// in-box servers, or only the CAs for servers outside the box).
// outsideServers() runs the servers in a box of their own and publishes
// their ports on this machine's loopback, for boxes that reach them through
// their outbound network.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { HostConnection } from '../../src/kernel/net/http.ts';
import { installFile, run, type Kernel, type NodeKernelOptions } from '../../src/node/index.ts';
import { GIT_LAYOUT } from './git-cases.ts';
import { GIT_HTTP_LAYOUT, NET_DIR, NET_TEARDOWN, netSetup, netTarget, netVars, type NetTarget } from './http-cases.ts';
import { APPS_DIR, boot, hasApp, type TestKernel } from './helpers.ts';

const ENV = { HOME: '/root', PATH: '/usr/local/bin:/usr/bin:/bin', TERM: 'xterm-256color' };
const CA_BUNDLE = join(APPS_DIR, 'ca-certificates.crt');

/** Kernel options for a box whose cases use servers named by H5BOX_NET_*: this machine's network, any address. */
export const OUTSIDE: Partial<NodeKernelOptions> = { network: { direct: true, allowPrivate: true } };

/** Whether demo/apps has the optional third-party files the HTTP cases need (with `git`: git's too). */
export function httpAppsReady(git: boolean): boolean {
  const apps = ['curl', 'tlsproxy', 'busybox', ...(git ? ['git', 'git-remote-http'] : [])];
  return apps.every(hasApp) && existsSync(CA_BUNDLE);
}

export interface HttpBox {
  t: TestKernel;
  /** Runs a BusyBox shell script (set -e, after netVars) and returns its output; fails on a non-zero exit or any stderr. */
  sh(script: string, timeoutMs?: number): Promise<string>;
  /** Kernel log lines that say a process faulted or called a system call the kernel does not have. */
  problems(): string[];
  /** Stops the in-box servers, then the box. */
  stop(): Promise<void>;
}

export async function httpBox(
  target: NetTarget,
  opts: { git: boolean; kernel?: Partial<NodeKernelOptions> },
): Promise<HttpBox> {
  const t = boot({ kernel: opts.kernel });
  const sh = async (script: string, timeoutMs = 180000): Promise<string> => {
    const r = await run(t.kernel, {
      path: '/usr/bin/busybox',
      argv: ['sh', '-c', `set -e\n${netVars(target)}${script}`],
      env: ENV,
      cwd: '/root',
      timeoutMs,
    });
    assert.equal(r.code, 0, `exit ${r.code}, signal ${r.signal}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`);
    assert.equal(r.stderr, '', `unexpected output on stderr\n--- stdout\n${r.stdout}`);
    return r.stdout;
  };
  try {
    // The CA bundle where libcurl looks for it, as a distribution installs it.
    installFile(t.kernel, CA_BUNDLE, '/etc/ssl/certs/ca-certificates.crt', 0o644);
    installFile(t.kernel, new URL('./http-fixture.sh', import.meta.url).pathname, `${NET_DIR}/http-fixture.sh`, 0o644);
    if (target.ca !== null) t.kernel.writeFile(`${NET_DIR}/ca.crt`, target.ca);
    // BusyBox is the system shell (git and httpd run scripts with /bin/sh).
    await sh(`mkdir -p /usr/local/bin && busybox --install -s /usr/local/bin
      ln -sf /usr/bin/busybox /bin/sh
      ${opts.git ? GIT_LAYOUT + GIT_HTTP_LAYOUT : ''}
      ${netSetup(target, { git: opts.git })}`);
  } catch (err) {
    t.stop();
    throw err;
  }
  return {
    t,
    sh,
    problems: () => t.logs.filter((l) => /fatal:|unimplemented import/.test(l)),
    stop: async () => {
      await sh(NET_TEARDOWN).catch(() => {});
      t.stop();
    },
  };
}

/** Publishes a TCP port of a box on this machine's loopback: every connection is relayed into the box. */
export async function publish(kernel: Kernel, boxPort: number, sockets: Set<Socket>): Promise<Server> {
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    const sock = kernel.net.connectFromHost(boxPort);
    if (!sock) return void socket.destroy();
    const conn = new HostConnection(sock);
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => {
      sockets.delete(socket);
      conn.close();
    });
    // This machine to the box ...
    (async () => {
      for await (const chunk of socket) await conn.write(chunk as Uint8Array);
      conn.shutdown();
    })().catch(() => conn.close());
    // ... and the box to this machine, no faster than the socket takes it.
    (async () => {
      for (let data = await conn.read(); data.byteLength > 0; data = await conn.read()) {
        if (!socket.write(Buffer.from(data))) {
          await new Promise((resolve) => socket.once('drain', resolve).once('close', resolve));
        }
      }
      socket.end();
    })().catch(() => socket.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

export interface OutsideServers {
  /** The servers as a box with outbound networking sees them (10.0.2.2 is this machine's loopback there). */
  target: NetTarget;
  /** Resolves the names in the target's URLs, for the box's network backend or gateway. */
  resolve(name: string): Promise<string>;
  stop(): Promise<void>;
}

/**
 * The servers of the HTTP cases, outside the boxes that use them: BusyBox
 * httpd, tlsproxy and (with `git`) the repository run in a box of their own,
 * and their two ports are published on this machine's loopback.
 */
export async function outsideServers(opts: { git: boolean }): Promise<OutsideServers> {
  const inside = netTarget({}, () => '');
  const box = await httpBox(inside, opts);
  const sockets = new Set<Socket>();
  const servers: Server[] = [];
  try {
    for (const url of [inside.http, inside.https]) servers.push(await publish(box.t.kernel, Number(new URL(url).port), sockets));
    const [http, https] = servers.map((s) => (s.address() as AddressInfo).port);
    return {
      target: {
        http: `http://10.0.2.2:${http}`,
        https: `https://box.test:${https}`,
        wrongName: `https://wrong.test:${https}`,
        ca: await box.sh(`cat ${NET_DIR}/ca.crt`),
        local: false,
      },
      resolve: async (name) => {
        if (name === 'box.test' || name === 'wrong.test') return '127.0.0.1';
        throw Object.assign(new Error(`${name}: not found`), { code: 'ENOTFOUND' });
      },
      stop,
    };
  } catch (err) {
    await stop();
    throw err;
  }

  async function stop(): Promise<void> {
    for (const s of sockets) s.destroy();
    await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
    await box.stop();
  }
}
