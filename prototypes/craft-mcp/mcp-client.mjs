// Minimal newline-delimited JSON-RPC 2.0 MCP client over stdio pipes.
// Works identically over an h5box Process (box.run(..., { openStdin: true }))
// and a native child_process.ChildProcess for side-by-side comparison.
//
// Usage:
//   import { McpStdioClient, spawnBoxMcp, spawnNativeMcp } from './mcp-client.mjs';

import { spawn as spawnNative } from 'node:child_process';
import { performance } from 'node:perf_hooks';

const decoder = new TextDecoder();

/**
 * Transport-agnostic JSON-RPC 2.0 line client for MCP over stdio.
 *
 * `io` must provide:
 *   write(text: string): Promise<void> | void
 *   closeStdin(): Promise<void> | void
 *   kill(): Promise<void> | void
 *   exited: Promise<{ code: number | null; signal: number | string | null }>
 *   onStdout(fn: (chunk: Uint8Array) => void): void
 *   onStderr(fn: (chunk: Uint8Array) => void): void
 *   pid(): Promise<number | undefined> | number | undefined
 */
export class McpStdioClient {
  #io;
  #nextId = 1;
  #pending = new Map();
  #buf = '';
  #stderrChunks = [];
  #closed = false;
  #exitStatus = null;

  constructor(io) {
    this.#io = io;
    io.onStdout((chunk) => this.#onData(chunk));
    io.onStderr((chunk) => {
      this.#stderrChunks.push(decoder.decode(chunk, { stream: true }));
    });
    io.exited.then((status) => {
      this.#exitStatus = status;
      this.#closed = true;
      const err = new Error(
        `MCP process exited unexpectedly (code=${status.code}, signal=${status.signal}); stderr:\n${this.stderr}`,
      );
      for (const [, p] of this.#pending) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.#pending.clear();
    });
  }

  get stderr() {
    return this.#stderrChunks.join('');
  }

  get exited() {
    return this.#io.exited;
  }

  async pid() {
    return await this.#io.pid();
  }

  #onData(chunk) {
    this.#buf += decoder.decode(chunk, { stream: true });
    for (;;) {
      const nl = this.#buf.indexOf('\n');
      if (nl < 0) break;
      const raw = this.#buf.slice(0, nl).replace(/\r$/, '');
      this.#buf = this.#buf.slice(nl + 1);
      if (!raw.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch (err) {
        // Ignore malformed non-JSON lines if any, or surface via pending error.
        this.#stderrChunks.push(`[mcp-client: non-JSON stdout line: ${raw.slice(0, 200)}]\n`);
        continue;
      }
      if (msg && typeof msg === 'object' && 'id' in msg && msg.id !== null) {
        const entry = this.#pending.get(msg.id);
        if (entry) {
          this.#pending.delete(msg.id);
          clearTimeout(entry.timer);
          const elapsedMs = performance.now() - entry.t0;
          if ('error' in msg) {
            const e = new Error(`JSON-RPC error ${msg.error?.code}: ${msg.error?.message}`);
            e.rpcError = msg.error;
            e.elapsedMs = elapsedMs;
            entry.reject(e);
          } else {
            entry.resolve({ result: msg.result, elapsedMs });
          }
        }
      }
    }
  }

  /** Send a JSON-RPC request and await its matching response. */
  async request(method, params, { timeoutMs = 30_000, signal } = {}) {
    if (this.#closed) {
      throw new Error(`MCP process already exited (${JSON.stringify(this.#exitStatus)})`);
    }
    signal?.throwIfAborted();
    const id = this.#nextId++;
    const line = JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) }) + '\n';
    const t0 = performance.now();
    const reply = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        const e = new Error(`MCP request ${method} (id=${id}) timed out after ${timeoutMs} ms`);
        e.code = 'ETIMEDOUT';
        reject(e);
      }, timeoutMs);
      const onAbort = () => {
        clearTimeout(timer);
        this.#pending.delete(id);
        const e = signal.reason instanceof Error ? signal.reason : new Error(`MCP request ${method} aborted`);
        e.code ??= 'ABORT_ERR';
        reject(e);
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      this.#pending.set(id, {
        t0,
        timer,
        resolve: (v) => {
          if (signal) signal.removeEventListener('abort', onAbort);
          resolve(v);
        },
        reject: (e) => {
          if (signal) signal.removeEventListener('abort', onAbort);
          reject(e);
        },
      });
    });
    await this.#io.write(line);
    return reply;
  }

  /** Send a JSON-RPC notification (no id, no reply). */
  async notify(method, params) {
    if (this.#closed) return;
    const line = JSON.stringify({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }) + '\n';
    await this.#io.write(line);
  }

  /** Run the MCP handshake (`initialize` + `notifications/initialized`). */
  async initialize({ protocolVersion = '2025-06-18', clientInfo = { name: 'h5box-probe', version: '0.1.0' }, timeoutMs = 30_000 } = {}) {
    const r = await this.request('initialize', { protocolVersion, capabilities: {}, clientInfo }, { timeoutMs });
    await this.notify('notifications/initialized');
    return r;
  }

  async listTools(opts) {
    return this.request('tools/list', {}, opts);
  }

  async callTool(name, args = {}, opts) {
    return this.request('tools/call', { name, arguments: args }, opts);
  }

  async listResources(opts) {
    return this.request('resources/list', {}, opts);
  }

  async readResource(uri, opts) {
    return this.request('resources/read', { uri }, opts);
  }

  /** Close stdin and wait for clean exit (falling back to kill after graceMs). */
  async close({ graceMs = 2000 } = {}) {
    if (this.#closed) return this.#exitStatus;
    try {
      await this.#io.closeStdin();
    } catch {
      // Process may already be exiting.
    }
    let timer;
    const done = await Promise.race([
      this.#io.exited,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve('timeout'), graceMs);
      }),
    ]);
    clearTimeout(timer);
    if (done === 'timeout') {
      await this.#io.kill();
      return await this.#io.exited;
    }
    return done;
  }

  /** Forcefully terminate the MCP process (needed when a sync server times out or is aborted). */
  async kill() {
    if (this.#closed) return this.#exitStatus;
    try {
      await this.#io.kill();
    } catch {
      // ignore
    }
    return await this.#io.exited;
  }
}

/** Start an MCP server inside an h5box `H5Box` instance. */
export function spawnBoxMcp(box, path, args = [], options = {}) {
  const stdoutListeners = [];
  const stderrListeners = [];
  const proc = box.run(path, args, {
    cwd: options.cwd,
    env: options.env,
    openStdin: true,
    onStdout: (chunk) => {
      for (const fn of stdoutListeners) fn(chunk);
    },
    onStderr: (chunk) => {
      for (const fn of stderrListeners) fn(chunk);
    },
  });
  const io = {
    write: (text) => proc.writeStdin(text),
    closeStdin: () => proc.closeStdin(),
    kill: () => proc.kill(),
    exited: proc.exited,
    onStdout: (fn) => stdoutListeners.push(fn),
    onStderr: (fn) => stderrListeners.push(fn),
    pid: () => proc.started,
  };
  return new McpStdioClient(io);
}

/** Start a native MCP server via Node child_process.spawn. */
export function spawnNativeMcp(binPath, args = [], options = {}) {
  const child = spawnNative(binPath, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
    child.once('error', () => resolve({ code: -1, signal: null }));
  });
  const io = {
    write: (text) =>
      new Promise((resolve, reject) => {
        child.stdin.write(text, (err) => (err ? reject(err) : resolve()));
      }),
    closeStdin: () => {
      child.stdin.end();
    },
    kill: () => {
      child.kill('SIGTERM');
    },
    exited,
    onStdout: (fn) => child.stdout.on('data', (buf) => fn(new Uint8Array(buf))),
    onStderr: (fn) => child.stderr.on('data', (buf) => fn(new Uint8Array(buf))),
    pid: () => child.pid,
  };
  return new McpStdioClient(io);
}
