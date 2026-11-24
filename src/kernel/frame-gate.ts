// What the kernel worker serves the page that started it when the embedder has a port of its own (BootMessage.port):
// that page is the frame's (src/frame), and the box's pages share its origin and, in Firefox and WebKit, its document.
// It is served the calls the frame's side makes itself (FRAME_CALLS, the display's FRAME_DISPLAY_OPS), files opened
// for reading only, and only the streams and files it opened: no more than a program in the box can do. What the
// embedder alone calls is refused as a lack of permission is (EACCES).

import { FRAME_CALLS, FRAME_DISPLAY_OPS, type FrameCall } from '../api/link.ts';
import { O_RDONLY } from '../shared/abi.ts';
import { E, KError } from '../shared/errno.ts';

const CALLS: ReadonlySet<string> = new Set(FRAME_CALLS);
const DISPLAY_OPS: ReadonlySet<unknown> = new Set(FRAME_DISPLAY_OPS);
/** Calls on a stream or a file by its id, the first argument. */
const ON_STREAM: ReadonlySet<string> = new Set(['httpHead', 'streamRead', 'streamWrite', 'streamShutdown', 'streamClose'] satisfies FrameCall[]);
const ON_FILE: ReadonlySet<string> = new Set(['read', 'close'] satisfies FrameCall[]);

export class FrameGate {
  private readonly streams = new Set<number>();
  private readonly files = new Set<number>();

  /** Throws what refuses the call, before it is made. */
  check(method: string, args: readonly unknown[]): void {
    const first = args[0];
    if (!CALLS.has(method)) throw refused(method);
    if (method === 'display' && !DISPLAY_OPS.has(first)) throw refused(`display ${String(first)}`);
    if (method === 'open' && args[1] !== O_RDONLY) throw new KError(E.ACCES, "the frame's page opens files for reading only");
    if (ON_STREAM.has(method) && !this.streams.has(first as number)) throw new KError(E.BADF, `stream ${String(first)} is not the frame's`);
    if (ON_FILE.has(method) && !this.files.has(first as number)) throw new KError(E.BADF, `file ${String(first)} is not the frame's`);
  }

  /** What a call that went through opened, or closed. */
  done(method: string, args: readonly unknown[], result: unknown): void {
    if (method === 'httpOpen' || method === 'connectPort') this.streams.add(result as number);
    else if (method === 'open') this.files.add(result as number);
    else if (method === 'streamClose') this.streams.delete(args[0] as number);
    else if (method === 'close') this.files.delete(args[0] as number);
  }
}

function refused(what: string): KError {
  return new KError(E.ACCES, `${what} is the embedder's: the frame's page does not call it`);
}
