// Protocol between the Page Host (src/browser/host.ts) and the Page Agent
// injected into browser/automation tab documents (src/browser/agent.ts).

import type { AppDragRegion } from '../shared/browser.ts';

export const AGENT_HELLO = 'h5box-browser-agent-hello';
export const AGENT_ATTACH = 'h5box-browser-agent-attach';
export const AGENT_GLOBAL = 'h5box-browser-agent';

export interface AgentScriptMeta {
  tabId: string;
  auto: boolean;
  port: number;
  local: 'blank' | 'blocked' | null;
  captureSrc: string;
}

export interface AgentHelloMessage {
  type: typeof AGENT_HELLO;
  tabId: string;
  url: string;
  title: string;
  loaderId: string;
}

export interface InitScriptSpec {
  id: string;
  source: string;
  worldName?: string;
}

export interface AgentAttachMessage {
  type: typeof AGENT_ATTACH;
  tabId: string;
  frameId: string;
  loaderId?: string;
  baseContextId: number;
  initScripts: InitScriptSpec[];
  bindings: { name: string; executionContextName?: string }[];
  dragRegion?: AppDragRegion | null;
}

/** Page Host -> Page Agent messages on the per-document MessagePort. */
export type HostToAgent =
  | { type: 'cdp'; id: number; frameId: string; method: string; params: Record<string, unknown> }
  | { type: 'ping'; seq: number }
  | { type: 'history'; delta: number }
  | { type: 'navigate'; url: string }
  | { type: 'reload' }
  | { type: 'setInitScripts'; initScripts: InitScriptSpec[] }
  | { type: 'setDragRegion'; config: AppDragRegion | null }
  | { type: 'syntheticDrop'; names: { name: string; type: string; size: number }[]; x: number; y: number }
  | { type: 'captureRgba'; id: number; width: number; height: number }
  | { type: 'captureRgba-cancel'; id: number };

/** Page Agent -> Page Host messages on the per-document MessagePort. */
export type AgentToHost =
  | { type: 'cdp-res'; id: number; result?: unknown; error?: { code: number; message: string } }
  | { type: 'cdp-evt'; method: string; params: Record<string, unknown> }
  | { type: 'pong'; seq: number }
  | { type: 'meta'; frameId: string; url: string; title: string; sameDoc?: boolean }
  | { type: 'child-attached'; frameId: string; parentFrameId: string; url: string; name: string; loaderId: string }
  | { type: 'child-detached'; frameId: string }
  | { type: 'unloading'; frameId: string }
  | { type: 'open-url'; frameId: string; url: string }
  | { type: 'appDragStart'; screenX: number; screenY: number }
  | { type: 'appDragMove'; dx: number; dy: number }
  | { type: 'appDragEnd' }
  | { type: 'appDrop'; files: { path: string; blob: Blob | null }[]; x: number; y: number }
  | { type: 'captureRgba-res'; id: number; rgba?: Uint8Array; width?: number; height?: number; error?: string };

export interface DroppedEntry {
  path: string;
  blob: Blob | null;
}

const DROP_MAX_ITEMS = 256;

interface FsEntry {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly name: string;
  file?(ok: (f: File) => void, err?: (e: unknown) => void): void;
  createReader?(): { readEntries(ok: (list: FsEntry[]) => void, err?: (e: unknown) => void): void };
}

async function walkFsEntry(entry: FsEntry, prefix: string, out: DroppedEntry[]): Promise<void> {
  if (out.length >= DROP_MAX_ITEMS) return;
  const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
  if (!entry.name || entry.name === '.' || entry.name === '..' || entry.name.includes('/') || entry.name.includes('\0')) return;
  if (entry.isFile && typeof entry.file === 'function') {
    const f = await new Promise<File | null>((resolve) => {
      try {
        entry.file!((file) => resolve(file), () => resolve(null));
      } catch {
        resolve(null);
      }
    });
    if (f && out.length < DROP_MAX_ITEMS) out.push({ path: rel, blob: f });
    return;
  }
  if (entry.isDirectory && typeof entry.createReader === 'function') {
    out.push({ path: rel, blob: null });
    const reader = entry.createReader();
    while (out.length < DROP_MAX_ITEMS) {
      const batch = await new Promise<FsEntry[]>((resolve) => {
        try {
          reader.readEntries((list) => resolve(list), () => resolve([]));
        } catch {
          resolve([]);
        }
      });
      if (!batch.length) break;
      for (const child of batch) {
        if (out.length >= DROP_MAX_ITEMS) break;
        await walkFsEntry(child, rel, out);
      }
    }
  }
}

/**
 * Extracts dropped files synchronously when there are no directories (so capture-phase drop
 * listeners can message the host ahead of page bubble listeners without racing), or returns a
 * Promise when recursive directory traversal via webkitGetAsEntry is needed.
 */
export function collectDroppedFiles(dt: DataTransfer | null): DroppedEntry[] | Promise<DroppedEntry[]> | null {
  if (!dt) return null;
  const rawFiles = Array.from(dt.files ?? []);
  const entries: FsEntry[] = [];
  let hasDir = false;
  if (dt.items) {
    for (let i = 0; i < dt.items.length; i++) {
      const it = dt.items[i] as DataTransferItem & { webkitGetAsEntry?: () => FsEntry | null };
      if (it.kind !== 'file') continue;
      try {
        const entry = typeof it.webkitGetAsEntry === 'function' ? it.webkitGetAsEntry() : null;
        if (entry) {
          entries.push(entry);
          if (entry.isDirectory) hasDir = true;
        }
      } catch {
        // Ignore unavailable entry APIs.
      }
    }
  }
  if (!hasDir) {
    if (!rawFiles.length) return null;
    const out: DroppedEntry[] = [];
    const used = new Set<string>();
    for (const f of rawFiles) {
      if (out.length >= DROP_MAX_ITEMS) break;
      const rawName = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
      if (!rawName || rawName === '.' || rawName === '..') continue;
      let rel = rawName.replace(/^\/+/, '');
      if (!rel || used.has(rel)) {
        let n = 1;
        while (used.has(`${n}-${rel || 'file'}`)) n++;
        rel = `${n}-${rel || 'file'}`;
      }
      used.add(rel);
      out.push({ path: rel, blob: f });
    }
    return out.length ? out : null;
  }
  return (async () => {
    const out: DroppedEntry[] = [];
    for (const e of entries) {
      if (out.length >= DROP_MAX_ITEMS) break;
      await walkFsEntry(e, '', out);
    }
    return out;
  })();
}
