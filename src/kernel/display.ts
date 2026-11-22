// The display (docs/display.md). Its module (src/display, dist/display.js) is loaded through the platform the first
// time the embedder enables it; until then the box has no socket and nothing of it runs. Here is what the module
// gets of the kernel (DisplayHost): a socket of the host's in the box (net/unix-host.ts), the bytes of files where
// the clients keep them (their shared mappings, mm.ts), and memfd files of its own (fs/memfd.ts).

import type { ClientConnection, Display, DisplayHost, FileHandle, ScreenInit, WindowInfo } from '../display/index.ts';
import * as A from '../shared/abi.ts';
import { E, KError } from '../shared/errno.ts';
import type { File } from './fs/file.ts';
import { addSeals, createMemfd } from './fs/memfd.ts';
import type { Kernel } from './kernel.ts';
import { Mm } from './mm.ts';
import { HostUnixListener } from './net/unix-host.ts';

class KernelDisplayHost implements DisplayHost {
  private readonly k: Kernel;
  private listener: HostUnixListener | null = null;
  private readonly files = new Map<FileHandle, File>();
  private next = 1;

  constructor(k: Kernel) {
    this.k = k;
  }

  private handle(file: File): FileHandle {
    const h = this.next++;
    this.files.set(h, file);
    return h;
  }

  private file(h: FileHandle): File {
    const f = this.files.get(h);
    if (!f) throw new KError(E.BADF, `no file ${h}`);
    return f;
  }

  listen(path: string): void {
    this.listener = new HostUnixListener(this.k, path);
  }

  async accept(): Promise<ClientConnection> {
    const conn = await this.listener!.accept();
    return {
      pid: conn.pid,
      receive: async () => {
        const { data, files } = await conn.receive();
        return { data, files: files.map((f) => this.handle(f)) };
      },
      send: (data, files) => conn.send(data, files.map((h) => this.file(h))),
      close: () => conn.close(),
    };
  }

  read(h: FileHandle, offset: number, length: number): Uint8Array | null {
    const found = this.find(h, offset, length);
    return found && found.bytes;
  }

  lend(h: FileHandle, offset: number, length: number): { bytes: Uint8Array; done(): void } | null {
    const found = this.find(h, offset, length);
    if (!found) return null;
    // A view of a file's contents may be of a larger buffer, which a message would copy whole.
    return found.mm ? { bytes: found.bytes, done: found.mm.hold() } : { bytes: found.bytes.slice(), done: () => {} };
  }

  /** The bytes as the client sees them: in the memory of a process that maps them writable and shared (`mm`), or the file's. */
  private find(h: FileHandle, offset: number, length: number): { bytes: Uint8Array; mm?: Mm } | null {
    const inode = this.file(h).inode;
    if (!inode || offset < 0 || length < 0) return null;
    for (const m of Mm.sharedOf(inode)) {
      if (m.writable && offset >= m.offset && offset + length <= m.offset + m.len) return { bytes: new Uint8Array(m.memory.buffer, m.addr + offset - m.offset, length), mm: m.mm };
    }
    if (offset + length > inode.size) return null;
    try {
      return { bytes: inode.read(offset, length) };
    } catch {
      // Contents not in memory (a file of an image not loaded yet): none to show.
      return null;
    }
  }

  createFile(data: Uint8Array): FileHandle {
    const f = createMemfd(this.k, 'display', A.MFD_ALLOW_SEALING, this.k.hostCred).ref();
    if (data.byteLength > 0) f.pwrite(data, 0);
    addSeals(f, A.F_SEAL_SHRINK | A.F_SEAL_GROW | A.F_SEAL_WRITE | A.F_SEAL_SEAL);
    return this.handle(f);
  }

  release(h: FileHandle): void {
    this.files.get(h)?.unref();
    this.files.delete(h);
  }
}

const displays = new WeakMap<Kernel, Promise<Display>>();

/** A failure of the display's (DisplayError, from its own bundle), with its errno, as the kernel's. */
function kernelError(err: unknown): unknown {
  const errno = (err as { errno?: unknown })?.errno;
  return typeof errno === 'number' && !(err instanceof KError) ? new KError(errno, (err as Error).message) : err;
}

/**
 * KernelService.display(): `op` is enable, windows, screenshot, input, close, update, watch, attach or detach
 * (H5Box.display); `tell` sends the windows while the embedder watches them.
 */
export async function displayCall(k: Kernel, op: string, args: unknown[], tell: (windows: WindowInfo[]) => void): Promise<unknown> {
  try {
    let display = displays.get(k);
    if (op === 'enable') {
      const options = args[0] ?? {};
      if (display) {
        const d = await display;
        if (!d.matches(options as object)) throw new KError(E.BUSY, 'the display is enabled already, with other options');
        return d.info();
      }
      const load = k.platform.loadDisplay;
      if (!load) throw new KError(E.OPNOTSUPP, 'this host has no display');
      display = load().then((m) => {
        const d = new m.Display(new KernelDisplayHost(k), options as object, (message) => k.platform.log('warn', message));
        d.start();
        return d;
      });
      displays.set(k, display);
      display.catch(() => displays.delete(k));
      return (await display).info();
    }
    if (!display) throw new KError(E.NODEV, 'the display is not enabled (box.display.enable())');
    const d = await display;
    switch (op) {
      case 'windows':
        return d.windowList();
      case 'screenshot':
        return await d.screenshot((args[0] ?? {}) as { window?: number });
      case 'input':
        d.input(args[0] as never);
        return undefined;
      case 'close':
        d.close(args[0] as number);
        return undefined;
      case 'update':
        d.update(args[0] as number, args[1] as never);
        return undefined;
      case 'watch':
        d.watch(args[0] ? tell : null);
        return d.windowList();
      case 'attach':
        return d.attach(args[0] as ScreenInit);
      case 'detach':
        d.detach();
        return d.info();
      default:
        throw new KError(E.INVAL, `no display call ${op}`);
    }
  } catch (err) {
    throw kernelError(err);
  }
}
