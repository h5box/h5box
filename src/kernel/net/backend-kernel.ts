// The kernel as a network backend sees it (backend.ts, BackendKernel).

import { HostConnection } from './http.ts';
import type { BackendKernel } from './backend.ts';
import type { Kernel } from '../kernel.ts';

export function backendKernel(k: Kernel): BackendKernel {
  const decoder = new TextDecoder();
  return {
    async spawnHelper(path, argv) {
      const name = argv[0] ?? path;
      const log = (data: Uint8Array): void => {
        for (const line of decoder.decode(data).split('\n')) if (line) k.platform.log('info', `${name}: ${line}`);
      };
      const proc = await k.spawn({ path, argv, env: {}, cwd: '/', stdout: log, stderr: log });
      return { exited: k.waitExit(proc).then(() => {}), kill: () => k.sendSignal(proc, 9) };
    },
    writeFile: (path, data, mode) => k.writeFile(path, data, mode),
    exists(path) {
      try {
        k.vfs.resolveInode(k.hostCtx, k.vfs.root, path, true, null);
        return true;
      } catch {
        return false;
      }
    },
    reservePort() {
      const net = k.net;
      const port = net.allocPort(net.tcp);
      let ready!: () => void;
      const listening = new Promise<void>((resolve) => (ready = resolve));
      net.internalPorts.set(port, ready);
      return { port, listening, release: () => net.internalPorts.delete(port) };
    },
    connectInside(port) {
      const sock = k.net.connectFromHost(port);
      return sock ? new HostConnection(sock) : null;
    },
    log: (level, message) => k.platform.log(level, message),
  };
}
