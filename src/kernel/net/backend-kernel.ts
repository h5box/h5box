// The kernel as a network backend sees it (backend.ts, BackendKernel).

import * as A from '../../shared/abi.ts';
import { MemFile } from '../fs/memfs.ts';
import type { Inode } from '../fs/inode.ts';
import { HostConnection } from './http.ts';
import type { BackendKernel } from './backend.ts';
import type { Kernel } from '../kernel.ts';

/**
 * The linear memory a helper may grow to. tlsproxy uses about 3 MiB and
 * declares 2 GiB; WebKit counts each shared memory's declared maximum against
 * the page's budget (about 23 at 2 GiB), and a helper forks once per connection.
 */
export const HELPER_MEMORY = 32 * 1024 * 1024;

export function backendKernel(k: Kernel): BackendKernel {
  const decoder = new TextDecoder();
  return {
    watchHelper: (path) => k.watchHelper(path),
    hasHelper: (path) => k.hasHelper(path),
    async spawnHelper(path, argv) {
      const name = argv[0] ?? path;
      const log = (data: Uint8Array): void => {
        for (const line of decoder.decode(data).split('\n')) if (line) k.platform.log('info', `${name}: ${line}`);
      };
      // Named in brackets, as Linux shows its kernel threads: `ps` tells them from the box's own programs.
      // The hard RLIMIT_AS is also the most its memory is made with (kernel.ts, capPages).
      const as = { cur: BigInt(HELPER_MEMORY), max: BigInt(HELPER_MEMORY) };
      const argv0 = `[${name}]`;
      const proc = await k.spawn({ path, argv: [argv0, ...argv.slice(1)], env: {}, cwd: '/', stdout: log, stderr: log, rlimits: { [A.RLIMIT_AS]: as }, helper: true });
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
    extendFile(path, suffix) {
      let original: Inode;
      try {
        original = k.vfs.resolveInode(k.hostCtx, k.vfs.root, path, false, null);
      } catch {
        return false;
      }
      if (!(original instanceof MemFile)) return false;
      const extra = new TextEncoder().encode(suffix);
      // The directory looks untouched afterwards: nothing there for a snapshot to export.
      const dir = k.vfs.resolveInode(k.hostCtx, k.vfs.root, path.slice(0, path.lastIndexOf('/')) || '/', true, null);
      const { mtime, ctime } = dir;
      // The original lives on, detached, as the source of the new file's first part.
      k.vfs.unlink(k.hostCtx, k.hostCred, k.vfs.root, path, null);
      k.writeLazyFile(
        path,
        original.size + extra.byteLength,
        async () => {
          const head = await original.readAsync(0, original.size);
          const all = new Uint8Array(head.byteLength + extra.byteLength);
          all.set(head);
          all.set(extra, head.byteLength);
          return all;
        },
        original.mode & 0o7777,
      );
      (k.vfs.resolveInode(k.hostCtx, k.vfs.root, path, false, null) as MemFile).volatile = true;
      dir.mtime = mtime;
      dir.ctime = ctime;
      return true;
    },
    async readFiles(dir, ext) {
      let names: string[];
      try {
        const inode = k.vfs.resolveInode(k.hostCtx, k.vfs.root, dir, true, null);
        names = inode.readdir(null).map((e) => e.name).filter((n) => n.endsWith(ext)).sort();
      } catch {
        return [];
      }
      const texts: string[] = [];
      for (const name of names) {
        try {
          texts.push(decoder.decode(await k.readFile(`${dir}/${name}`)));
        } catch {
          // A directory, a dangling link: not a file to read.
        }
      }
      return texts;
    },
    reservePort() {
      const net = k.net;
      const port = net.allocPort(net.tcp);
      let ready!: () => void;
      const listening = new Promise<void>((resolve) => (ready = resolve));
      net.internalPorts.set(port, ready);
      return { port, listening, release: () => net.internalPorts.delete(port) };
    },
    connectInside(port, sink) {
      const sock = k.net.connectFromHost(port);
      if (!sock) return null;
      if (sink) k.audit?.onBehalf(sock, sink);
      return new HostConnection(sock);
    },
    log: (level, message) => k.platform.log(level, message),
    record: (record, sink) => k.net.record(record, sink),
    chargeMemory: (delta) => k.limits.tryCharge(delta),
  };
}
