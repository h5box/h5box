// The box's activity, as its audit record has it (docs/audit.md): the newest
// events, colored by type, and every event held, downloaded as JSON Lines.

import type { AuditEvent, H5Box } from '../src/index.ts';

/** Lines shown; the record itself holds far more (box.audit.export()). */
const SHOWN = 200;

type Fields = Record<string, unknown> & { record?: Record<string, unknown> };

/** One line of an event, after its time and process. */
function describe(e: AuditEvent): string {
  const f = e as unknown as Fields;
  const r = f.record ?? {};
  switch (e.type) {
    case 'exec':
      return (f.argv as string[]).join(' ');
    case 'exit':
      return `${f.signal ? `signal ${f.signal}` : `code ${f.code}`} · ${f.ms} ms`;
    case 'command':
      return `${f.kind} started`;
    case 'command-end':
      return `ended · ${f.ms} ms${(f.limits as unknown[] | undefined)?.length ? ' · hit a limit' : ''}`;
    case 'file':
      return `${f.op} ${f.path}${f.to ? ` → ${f.to}` : ''}`;
    case 'files':
      return `${Object.entries(f.ops as object).map(([op, n]) => `${op}×${n}`).join(' ')} in ${f.path}`;
    case 'net':
      return `${r.method ?? r.kind} ${r.url ?? `${r.host}:${r.port}`} ${r.status ?? ''} (${r.route})`;
    case 'listen':
      return `listening on port ${f.port}`;
    case 'limit':
      return `${f.kind} ${f.count}/${f.limit} (${f.scope})`;
    default: {
      const { seq, time, pid, cmd, type, ...rest } = f;
      return JSON.stringify(rest);
    }
  }
}

export function setupActivity(box: H5Box): void {
  const section = document.getElementById('activity-section') as HTMLElement;
  const list = document.getElementById('activity') as HTMLOListElement;
  const toggle = document.getElementById('activity-toggle') as HTMLButtonElement;
  if (!box.audit.enabled) return;
  toggle.hidden = false;
  toggle.addEventListener('click', () => {
    section.hidden = !section.hidden;
    toggle.setAttribute('aria-pressed', String(!section.hidden));
    if (!section.hidden) list.scrollTop = list.scrollHeight;
  });
  box.audit.subscribe((events) => {
    const end = list.scrollTop + list.clientHeight >= list.scrollHeight - 4;
    for (const e of events) {
      const li = document.createElement('li');
      li.dataset.type = e.type;
      const time = new Date(e.time).toTimeString().slice(0, 8);
      li.textContent = `${time} ${e.pid || '·'} ${e.type} ${describe(e)}`;
      list.append(li);
    }
    while (list.childElementCount > SHOWN) list.firstElementChild?.remove();
    if (end) list.scrollTop = list.scrollHeight;
  });
  document.getElementById('activity-export')?.addEventListener('click', async () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([await box.audit.export()], { type: 'application/x-ndjson' }));
    a.download = `h5box-audit-${Date.now()}.jsonl`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
}
