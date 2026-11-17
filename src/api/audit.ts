// The box's audit record as the embedder reads it (docs/audit.md): box.audit.

import type { AuditBatch, AuditEvent, NoteSource } from '../kernel/audit.ts';
import { H5BoxError, type KernelLink } from './link.ts';

const EINVAL = 22;

export class BoxAudit {
  /** Whether the box keeps an audit record (booted with `audit`). */
  readonly enabled: boolean;
  private readonly link: KernelLink;
  private listeners: ((events: AuditEvent[]) => void)[] = [];

  constructor(link: KernelLink, enabled: boolean) {
    this.link = link;
    this.enabled = enabled;
  }

  /**
   * Events after seq `since` (default 0: from the oldest held), at most
   * `limit` (default 1000); `last` is the seq to pass next time, `dropped`
   * how many after `since` the buffer no longer holds. Fails if the box
   * was booted without `audit`.
   */
  read(options: { since?: number; limit?: number } = {}): Promise<AuditBatch> {
    return this.link.call<AuditBatch>('auditRead', options.since ?? 0, options.limit ?? 1000);
  }

  /** Every event held, as JSON Lines (one event a line). */
  async export(): Promise<string> {
    let out = '';
    for (let since = 0; ; ) {
      const b = await this.read({ since, limit: 5000 });
      for (const e of b.events) out += JSON.stringify(e) + '\n';
      if (b.events.length === 0) return out;
      since = b.events[b.events.length - 1].seq;
    }
  }

  /**
   * Called with the events recorded from now on, in batches (about every 100
   * ms). Returns the way to stop. Throws (EINVAL) if the box keeps no audit record.
   */
  subscribe(listener: (events: AuditEvent[]) => void): () => void {
    if (!this.enabled) throw new H5BoxError('the box keeps no audit record: boot it with { audit: true }', EINVAL);
    if (this.listeners.length === 0) this.link.call('auditWatch', true).catch(() => {});
    this.listeners.push(listener);
    return () => {
      const before = this.listeners.length;
      this.listeners = this.listeners.filter((l) => l !== listener);
      if (before > 0 && this.listeners.length === 0) this.link.call('auditWatch', false).catch(() => {});
    };
  }

  /**
   * Adds an event of the page's own to the record (an agent's tool call,
   * say): `type` and fields of its choosing, at most 8 KiB as JSON, recorded
   * with `source: 'page'`. The kernel's own types (exec, file, net, ...) are
   * refused. Resolves with its seq; with 0 and nothing recorded if the box
   * keeps no audit record.
   */
  note(event: { type: string; [field: string]: unknown }): Promise<number> {
    return this.noteFrom(event, { source: 'page' });
  }

  /** @internal An event that came from elsewhere: the far end of the agent channel (agent/remote). */
  noteFrom(event: { type: string; [field: string]: unknown }, from: NoteSource): Promise<number> {
    if (!this.enabled) return Promise.resolve(0);
    return this.link.call<number>('auditNote', event, from);
  }

  /** @internal Events from the kernel (ServiceEvent 'audit'). */
  deliver(events: AuditEvent[]): void {
    for (const l of this.listeners) l(events);
  }
}
