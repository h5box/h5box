// The kernel in a dedicated worker of a page, for the browser runs of
// bench.mjs: with process workers as the product has them ('workers'), or with
// every process in this worker (uni.mjs, 'uni'). Bundled by bench.mjs.
//
// A page that is not cross-origin isolated has no SharedArrayBuffer global, but
// can still make a shared WebAssembly.Memory, and with it the constructor: the
// kernel's channels and doorbell are then made of that. They never leave this
// worker in 'uni' mode, which is all such a page allows.

if (typeof SharedArrayBuffer === 'undefined') {
  self.SharedArrayBuffer = new WebAssembly.Memory({ initial: 0, maximum: 0, shared: true }).buffer.constructor;
  self.__sabFromWasm = true;
}

const { Kernel } = await import('../../../src/kernel/kernel.ts');
const { attachUni } = await import('./uni.mjs');

let kernel = null;
const logs = [];

function platform(mode, processWorkerUrl) {
  const channel = new MessageChannel();
  const waiting = [];
  channel.port1.onmessage = () => waiting.shift()?.();
  return {
    createProcessWorker: () => {
      const worker = new Worker(processWorkerUrl, { name: 'h5box-process' });
      const like = {
        onmessage: null,
        onerror: null,
        postMessage: (message, transfer = []) => worker.postMessage(message, transfer),
        terminate: () => setTimeout(() => worker.terminate(), 100),
      };
      worker.onmessage = (ev) => like.onmessage?.(ev.data);
      worker.onerror = (ev) => {
        ev.preventDefault?.();
        like.onerror?.(new Error(ev.message || 'process worker failed to start'));
      };
      return like;
    },
    yieldMacrotask: () =>
      new Promise((resolve) => {
        waiting.push(resolve);
        channel.port2.postMessage(0);
      }),
    log: (level, message) => {
      if (level !== 'debug') logs.push(`[${level}] ${message}`);
    },
    cpuCount: self.navigator?.hardwareConcurrency || 1,
    // As the product's kernel worker has it (src/kernel/worker.web.ts); with every process here nobody rings.
    idleSpinMs: mode === 'workers' ? 0.5 : 0,
  };
}

async function exec(opts) {
  const out = [];
  const err = [];
  const decoder = (chunks) => {
    let n = 0;
    for (const c of chunks) n += c.byteLength;
    const all = new Uint8Array(n);
    let at = 0;
    for (const c of chunks) (all.set(c, at), (at += c.byteLength));
    return new TextDecoder().decode(all);
  };
  const t = performance.now();
  const proc = await kernel.spawn({
    path: opts.argv[0].includes('/') ? opts.argv[0] : `/bin/${opts.argv[0]}`,
    argv: opts.argv,
    env: { HOME: '/root', PATH: '/bin:/usr/bin', TERM: 'xterm-256color', ...(opts.env ?? {}) },
    stdin: opts.stdin === undefined ? undefined : new TextEncoder().encode(opts.stdin),
    stdout: (d) => out.push(d.slice()),
    stderr: (d) => err.push(d.slice()),
  });
  const timer = setTimeout(() => kernel.sendSignal(proc, 9), opts.timeoutMs ?? 30000);
  const status = await kernel.waitExit(proc);
  clearTimeout(timer);
  return { status, ms: performance.now() - t, stdout: decoder(out), stderr: decoder(err) };
}

const calls = {
  async boot({ mode, processWorkerUrl, files, links }) {
    kernel = new Kernel({ platform: platform(mode, processWorkerUrl) });
    if (mode === 'uni') attachUni(kernel);
    for (const [path, url] of files) {
      const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
      kernel.writeFile(path, bytes, 0o755);
    }
    for (const [target, path] of links) kernel.symlink(target, path);
    kernel.start();
    return { isolated: self.crossOriginIsolated, sabFromWasm: !!self.__sabFromWasm };
  },
  exec,
  /** Starts `count` processes of `argv` and leaves them running: their pids. */
  async hold({ argv, count }) {
    const pids = [];
    for (let i = 0; i < count; i++) {
      const proc = await kernel.spawn({ path: `/bin/${argv[0]}`, argv, env: { PATH: '/bin' } });
      pids.push(proc.pid);
    }
    return pids;
  },
  async release({ pids }) {
    const waits = [];
    for (const pid of pids) {
      const proc = kernel.procs.get(pid);
      if (!proc) continue;
      waits.push(kernel.waitExit(proc));
      kernel.sendSignal(proc, 9);
    }
    await Promise.all(waits);
    return waits.length;
  },
  async stats() {
    return { uni: kernel.uni?.stats ?? null, pool: kernel.workers.stats(), logs: logs.splice(0) };
  },
  async stop() {
    kernel.stop();
    kernel.uni?.detach();
    kernel = null;
    return true;
  },
};

self.onmessage = async (ev) => {
  const { id, name, args } = ev.data;
  try {
    self.postMessage({ id, ok: await calls[name](args ?? {}) });
  } catch (err) {
    self.postMessage({ id, error: String(err?.stack ?? err) });
  }
};
self.postMessage({ ready: true });
