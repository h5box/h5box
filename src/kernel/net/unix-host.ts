// A UNIX-domain socket of the host's, listening at a path in the box: a service of the embedder's (the display,
// docs/display.md) takes connections from processes there, and bytes and descriptors go both ways (scm.ts).
// NetStack.connectFromHost() is the other direction, the host connecting to a TCP port in the box.

import * as A from '../../shared/abi.ts';
import { E, KError } from '../../shared/errno.ts';
import type { File } from '../fs/file.ts';
import type { MemNode } from '../fs/memfs.ts';
import type { Kernel } from '../kernel.ts';
import { WaitQueue, sleepOn } from '../wait.ts';
import { Socket } from './socket.ts';

/** How many connections may wait to be accepted (SOMAXCONN). */
const BACKLOG = 4096;
const READ_SIZE = 64 << 10;
const NOTHING = { data: new Uint8Array(0), files: [] as File[] };

/** One connection a process made to the host's socket. */
export class HostUnixConnection {
  private readonly sock: Socket;
  private closed = false;
  /** Ends a receive() in progress: closing does not wake it. */
  private interrupt: (() => void) | null = null;

  constructor(sock: Socket) {
    this.sock = sock;
  }

  /** The process that connected, and its user when it connected. */
  get pid(): number {
    return this.sock.peerCred?.pid ?? 0;
  }

  get uid(): number | undefined {
    return this.sock.peerCred?.uid;
  }

  /** The bytes that came next and the files that came with them (references of the caller's); no bytes at the end. */
  receive(): Promise<{ data: Uint8Array; files: File[] }> {
    if (this.closed) return Promise.resolve(NOTHING);
    return new Promise((resolve) => {
      this.interrupt = () => resolve(NOTHING);
      this.sock.recv(null, READ_SIZE, 0).then(
        ({ data, anc }) => {
          const files = anc ? this.sock.net.scm.take(anc) : [];
          if (this.closed) for (const f of files) f.unref();
          resolve(this.closed ? NOTHING : { data, files });
        },
        // Reset by the process: the end.
        () => resolve(NOTHING),
      );
    });
  }

  /** Sends all of `data` with `files` (the process gets references of its own); waits while the process does not read. */
  async send(data: Uint8Array, files: File[]): Promise<void> {
    if (this.closed) throw new KError(E.PIPE);
    const anc = files.length > 0 ? this.sock.net.scm.attachFiles(files) : null;
    const sent = await this.sock.send(null, data, A.MSG_NOSIGNAL, null, anc);
    if (sent !== data.byteLength) throw new KError(E.PIPE);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.interrupt?.();
    this.sock.closeFromHost();
  }

  /**
   * Resolves once the process, having read all that was sent so far, looks for more (a read that finds nothing, or
   * waits; a poll without input), or `ms` after it read it all without looking (which counts as a look from then on);
   * or once it no longer reads (it closed, or the host did).
   */
  async idle(ms: number): Promise<void> {
    let readAt = 0;
    for (;;) {
      const peer = this.sock.peer;
      const rx = peer?.rx;
      if (this.closed || !peer || !rx || rx.readers === 0 || peer.lookedSinceSent) return;
      let left: number | undefined;
      if (rx.available === 0) {
        readAt ||= performance.now();
        left = readAt + ms - performance.now();
        // Taken as a look, so that asking again with nothing sent since does not wait again.
        if (left <= 0) return peer.lookedEmpty();
      }
      const look = (peer.lookWait ??= new WaitQueue());
      await sleepOn(null, [rx.writeWait, look], left);
    }
  }
}

/** The host listening at `path`, made with `mode`; missing directories are made, the last one private (0700). */
export class HostUnixListener {
  private readonly sock: Socket;

  constructor(k: Kernel, path: string, mode = 0o777) {
    const dir = path.slice(0, path.lastIndexOf('/'));
    if (dir) {
      const parent = dir.slice(0, dir.lastIndexOf('/'));
      if (parent) k.mkdirp(parent);
      k.mkdirp(dir, 0o700);
    }
    let node: MemNode;
    try {
      node = k.vfs.mknod(k.hostCtx, k.hostCred, k.vfs.root, path, A.S_IFSOCK | mode, 0, null) as MemNode;
    } catch (err) {
      throw err instanceof KError && err.errno === E.EXIST ? new KError(E.ADDRINUSE, `${path} exists`) : err;
    }
    const sock = new Socket(k.net, A.AF_UNIX, A.SOCK_STREAM, 0, 0).ref();
    node.bound = sock;
    sock.unixPath = path;
    sock.local = { family: A.AF_UNIX, path };
    sock.state = 'bound';
    sock.listen(BACKLOG);
    this.sock = sock;
  }

  /** The next connection. */
  async accept(): Promise<HostUnixConnection> {
    return new HostUnixConnection((await this.sock.accept(null)).ref());
  }
}
