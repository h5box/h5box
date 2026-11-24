// A lite box (docs/lite.md): what its page side (box.ts) and its worker
// (service.ts, worker.web.ts) say to each other. The transport is the kernel
// worker's (api/link.ts: WorkerLink, `call` → `result`, `event`), so the host
// commands of a lite box are served by the same code as a full box's
// (api/hostcmd.ts): the worker answers the same service calls.

import type { FileEntry, FileStat, MountInfo } from '../api/h5box.ts';

/** Starts a lite box's worker: from the page (boot()) or, for a box in a frame, from the frame (src/frame/frame.ts). */
export interface LiteBootMessage {
  type: 'lite-boot';
  /** Why the box is a lite one: the message of the error boot() would have rejected with. */
  reason: string;
  hostname?: string;
  /** Bytes of files the box may keep (BootOptions.limits.fsBytes). */
  fsBytes?: number;
  /** In a frame: the embedding page's end, which calls come on and events and results go to. */
  port?: MessagePort;
}

/** What a lite box's worker says when it is ready (FromKernelWorker 'ready'). */
export interface LiteInfo {
  reason: string;
  /** The commands of its shell, sorted (builtins of the shell aside). */
  commands: string[];
}

/** A command line to run (service method `exec`). */
export interface LiteExecRequest {
  /** Chosen by the page, to abort it by (service method `abort`); also its pid in results and host command calls. */
  id: number;
  command: string;
  /** Arguments of the first command, not parsed by the shell (an argv command). */
  args?: string[];
  cwd: string;
  /** The whole environment: the shell's variables at the start. */
  env: Record<string, string>;
  stdin?: string | Uint8Array;
  /**
   * When it must have ended (Date.now() time, the page's and the worker's alike): counted from when the page
   * sent it, so that a command line that waited behind another gets no more time than it was given. Not the host
   * clock (performance.timeOrigin + now()): in Chromium a worker's may be a step of the wall clock off its page's
   * (docs/testing.md, 宿主时钟被拨), and that for the box's life; the wall clock's steps cost only a command line
   * that waits while one comes.
   */
  deadline: number;
  /** Milliseconds it was given: it never runs longer, even when the wall clock is set back while it waits. */
  timeoutMs: number;
  /** Bytes of stdout and of stderr kept, each (start and end). */
  maxOutputBytes: number;
  /** Output as bytes rather than text. */
  binary?: boolean;
  /** Give back the working directory and variables at the end (a shell session's next command starts from them). */
  state?: boolean;
  /** Mount points of mounts whose changes need a grant that this command line gets (ExecOptions.writable). */
  writable?: string[];
}

export interface LiteExecReply {
  stdout: string | Uint8Array;
  stderr: string | Uint8Array;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  truncated: boolean;
  durationMs: number;
  /** With `state`: where it ended and its variables (those of the shell's own aside). */
  cwd?: string;
  vars?: Record<string, string>;
}

export type { FileEntry, FileStat, MountInfo };
