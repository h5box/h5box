// V8's code of the Node.js runtime's own scripts (its program, Node's builtins: what ScriptContext.compile is given,
// never a box program's code) for the process workers of the Node host (docs/process-start.md). A worker whose
// runtime compiled some without it offers their code once the runtime has started; the host process keeps what it
// is offered in one growable SharedArrayBuffer, up to CODE_CACHE_MAX_BYTES, and hands it to a worker before the
// first JavaScript executable runs there, which reads it in place. The browser's workers keep no code
// (worker.web.ts): Chromium caches no worker script's code.

// Bound here, not looked up as globals: the runtime removes the host's globals as it starts (src/nodejs/host.ts).
import { Buffer } from 'node:buffer';
import { hash } from 'node:crypto';
import vm from 'node:vm';
import type { ScriptCompiler } from './script.ts';

/**
 * The most a host process keeps, for all the runtime builds it runs: one build keeps at most an entry for its
 * program and each of its builtins, about 2.7 MB with every builtin loaded (1.4 MB for `node -e 0`).
 */
export const CODE_CACHE_MAX_BYTES = 16 << 20;

const TYPE = 'h5box:code-cache';

/** Host → worker, before its first JavaScript executable: the code kept so far, and what is added later. */
export interface CodeCacheStore {
  type: typeof TYPE;
  store: SharedArrayBuffer;
}

/** Worker → host, once the runtime has started: the code of what it compiled without, by key. */
export interface CodeCacheOffer {
  type: typeof TYPE;
  entries: [key: string, code: Uint8Array][];
}

// The store: the bytes in use (an Int32, header included), then entries of a key (the source's SHA-1, 40 hex
// digits), the code's length (u32) and the code, each padded to 4 bytes. Only the host writes, at the end, and
// publishes the new length last.
const HEADER = 8;
const KEY = 40;
const entrySize = (bytes: number): number => KEY + 4 + ((bytes + 3) & ~3);

export function isCodeCacheOffer(message: unknown): message is CodeCacheOffer {
  return (message as CodeCacheOffer | null)?.type === TYPE && Array.isArray((message as CodeCacheOffer).entries);
}

/** The host process's side: the store, and taking what workers offer. */
export function codeCacheHost(maxBytes = CODE_CACHE_MAX_BYTES) {
  let store: SharedArrayBuffer | null = null;
  const keys = new Set<string>();
  const used = (): number => (store ? Atomics.load(new Int32Array(store, 0, 1), 0) : 0);
  return {
    store(): CodeCacheStore {
      if (!store) {
        store = new SharedArrayBuffer(HEADER, { maxByteLength: maxBytes });
        Atomics.store(new Int32Array(store, 0, 1), 0, HEADER);
      }
      return { type: TYPE, store };
    },
    /** Keeps the entries it has no code for yet, while they fit. */
    offer(entries: CodeCacheOffer['entries']): void {
      if (!store) return;
      for (const entry of entries) {
        const [key, code] = Array.isArray(entry) ? entry : [];
        if (typeof key !== 'string' || !/^[0-9a-f]{40}$/.test(key) || !(code instanceof Uint8Array) || keys.has(key)) continue;
        const at = used();
        const end = at + entrySize(code.byteLength);
        if (end > store.maxByteLength) continue;
        store.grow(end);
        new Uint8Array(store, at, KEY).set(Buffer.from(key, 'latin1'));
        new DataView(store).setUint32(at + KEY, code.byteLength, true);
        new Uint8Array(store, at + KEY + 4, code.byteLength).set(code);
        keys.add(key);
        Atomics.store(new Int32Array(store, 0, 1), 0, end);
      }
    },
    /** The bytes the store takes. */
    bytes: used,
  };
}

/**
 * A process worker's compiler: V8's code from the store when it has the source's, else compiled afresh, as
 * `new Function` compiles (the same text: the same toString(), lines, columns and stack lines; frames are not eval
 * frames, and their file name is '' rather than undefined). `offer` takes the code of what was compiled afresh,
 * once, when the runtime says it has started.
 */
export function nodeCompiler(offer: (message: CodeCacheOffer) => void) {
  let store: SharedArrayBuffer | null = null;
  const index = new Map<string, [at: number, bytes: number]>();
  let scanned = HEADER;
  let afresh: [string, vm.Script][] | null = [];
  const cached = (key: string): Uint8Array | undefined => {
    if (!store) return undefined;
    const used = Atomics.load(new Int32Array(store, 0, 1), 0);
    const view = new DataView(store);
    for (; scanned < used; scanned += entrySize(view.getUint32(scanned + KEY, true))) {
      index.set(Buffer.from(store, scanned, KEY).toString('latin1'), [scanned + KEY + 4, view.getUint32(scanned + KEY, true)]);
    }
    const at = index.get(key);
    return at && new Uint8Array(store, at[0], at[1]);
  };
  const compiler: ScriptCompiler = {
    compile(params, body) {
      const source = `(function anonymous(${params}\n) {\n${body}\n})`;
      const key = hash('sha1', source);
      const cachedData = cached(key);
      const script = new vm.Script(source, { filename: '', cachedData });
      if (afresh && (!cachedData || script.cachedDataRejected)) afresh.push([key, script]);
      return script.runInThisContext();
    },
    started() {
      if (!afresh) return;
      const entries = afresh.map(([key, script]): [string, Uint8Array] => [key, new Uint8Array(script.createCachedData())]);
      afresh = null;
      if (entries.length) offer({ type: TYPE, entries });
    },
  };
  return {
    compiler,
    /** Takes the host's store message; false for any other. */
    take(message: unknown): boolean {
      if ((message as CodeCacheStore | null)?.type !== TYPE || !((message as CodeCacheStore).store instanceof SharedArrayBuffer)) return false;
      store = (message as CodeCacheStore).store;
      return true;
    },
  };
}
