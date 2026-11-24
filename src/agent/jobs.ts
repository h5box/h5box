// Background processes an agent starts and comes back to: a server, a long
// build. Their output is kept (start and end of what has not been read yet)
// until it is read.

import type { CommandLimits, H5Box, Process } from '../api/h5box.ts';
import type { LiteBox } from '../lite/box.ts';
import type { LimitHit } from '../kernel/limits.ts';
import { H5BoxError } from '../api/link.ts';
import { OutputBuffer } from '../api/output.ts';
import { signalName } from '../shared/abi.ts';

export interface JobInfo {
  id: number;
  pid: number;
  command: string;
  running: boolean;
  exitCode: number | null;
  /** The signal that ended it ("SIGTERM"), or null. */
  signal: string | null;
  startedAt: number;
  /** Limits that took effect for it by the time it ended. */
  limitsHit: LimitHit[];
}

export interface JobOutput extends JobInfo {
  /** Output since the last read. */
  stdout: string;
  stderr: string;
  /** Bytes of it that were dropped (only its start and end are kept). */
  omitted: number;
}

export interface JobOptions {
  /** Shell for the commands. Default /bin/sh. */
  shell?: string;
  cwd?: string;
  env?: Record<string, string>;
  /** Bytes of unread output kept per job and stream. Default 256 KiB. */
  maxBufferBytes?: number;
  /** Limits for each job and what it starts. */
  limits?: CommandLimits;
}

interface Job {
  info: JobInfo;
  proc: Process;
  out: OutputBuffer;
  err: OutputBuffer;
}

export class Jobs {
  /** A lite box has no background processes: start() fails there (EOPNOTSUPP). */
  readonly box: H5Box | LiteBox;
  private readonly opts: JobOptions;
  private readonly jobs = new Map<number, Job>();
  private nextId = 1;

  constructor(box: H5Box | LiteBox, options: JobOptions = {}) {
    this.box = box;
    this.opts = options;
  }

  /**
   * Starts `command` in the background; stdin is empty. `source: 'agent'` (the desktop's run): the display is told its
   * windows are an agent's (box.display.started()) as soon as its process is there, before any window of it can be.
   */
  async start(command: string, options: { cwd?: string; env?: Record<string, string>; limits?: CommandLimits; source?: 'agent' } = {}): Promise<JobInfo> {
    const limit = this.opts.maxBufferBytes ?? 256 * 1024;
    const job: Job = { info: null as unknown as JobInfo, proc: null as unknown as Process, out: new OutputBuffer(limit), err: new OutputBuffer(limit) };
    job.proc = this.box.run(this.opts.shell ?? '/bin/sh', ['-c', command], {
      cwd: options.cwd ?? this.opts.cwd,
      env: { ...this.opts.env, ...options.env },
      onStdout: (d) => job.out.push(d),
      onStderr: (d) => job.err.push(d),
      limits: options.limits ?? this.opts.limits,
    });
    const pid = await job.proc.started;
    // Not told (no display, a lite box): its windows are as any (docs/display.md).
    if (options.source === 'agent') await this.box.display.started(pid, { source: 'agent' }).catch(() => {});
    job.info = { id: this.nextId++, pid, command, running: true, exitCode: null, signal: null, startedAt: Date.now(), limitsHit: [] }; // wall clock: when it started, for people to read
    void job.proc.exited.then((s) => {
      job.info.running = false;
      job.info.exitCode = s.code;
      job.info.signal = s.signal ? signalName(s.signal) : null;
      job.info.limitsHit = s.limitsHit ?? [];
    });
    this.jobs.set(job.info.id, job);
    return { ...job.info };
  }

  private job(id: number): Job {
    const job = this.jobs.get(id);
    if (!job) throw new H5BoxError(`no background job ${id}`);
    return job;
  }

  /** Output since the last read, and whether the job still runs. */
  read(id: number): JobOutput {
    const job = this.job(id);
    const limit = job.out.limit;
    const result: JobOutput = { ...job.info, stdout: job.out.text(), stderr: job.err.text(), omitted: job.out.omitted + job.err.omitted };
    job.out = new OutputBuffer(limit);
    job.err = new OutputBuffer(limit);
    return result;
  }

  /** Waits for the job to end, at most `timeoutMs`; then reads its output. */
  async wait(id: number, timeoutMs = 30000): Promise<JobOutput> {
    const job = this.job(id);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([job.proc.exited, new Promise((r) => (timer = setTimeout(r, timeoutMs)))]);
    clearTimeout(timer);
    await Promise.resolve(); // let the exit handler record the status
    return this.read(id);
  }

  /** Ends the job and everything it started; then reads its output. */
  async kill(id: number, graceMs = 2000): Promise<JobOutput> {
    const job = this.job(id);
    if (job.info.running) await this.box.terminate(job.info.pid, { graceMs });
    await job.proc.exited;
    await Promise.resolve();
    return this.read(id);
  }

  /** The jobs started here (ended ones too, until forget()). */
  list(): JobInfo[] {
    return [...this.jobs.values()].map((j) => ({ ...j.info }));
  }

  /** Drops an ended job (its unread output with it). */
  forget(id: number): void {
    if (this.job(id).info.running) throw new H5BoxError(`job ${id} is still running`);
    this.jobs.delete(id);
  }

  /** Ends every running job. */
  async killAll(graceMs = 2000): Promise<void> {
    await Promise.all([...this.jobs.values()].filter((j) => j.info.running).map((j) => this.kill(j.info.id, graceMs)));
  }
}
