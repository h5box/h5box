#!/usr/bin/env node
// Prototype of Plan A: a generic in-box MCP stdio server bridge.
// Spawns stdio MCP servers inside an H5Box (here: wordcraft-cli and gridcraft-cli),
// merges their discovered tools with a namespace prefix into h5box/agent's
// FunctionTool[] / ToolOutput shape (preserving readOnlyHint, image outputs,
// timeout/AbortSignal, and crash recovery).
//
// Usage:
//   node prototypes/craft-mcp/bridge-demo.mjs [--rootfs /path/to/craft.h5img]

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnBoxMcp } from './mcp-client.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { bootH5Box, mountImage } = await import(path.join(ROOT, 'src/node/index.ts'));
const { AgentToolkit, genericTools, toolDefinitions, toolImage } = await import(path.join(ROOT, 'src/agent/index.ts'));
const { buildRootfs } = await import(path.join(ROOT, 'tools/mkrootfs.mjs'));

/**
 * Minimal prototype of an in-box MCP bridge (Plan A).
 * Owns one stdio MCP server process inside `box`, caches its tool list with
 * `<name>__<tool>` prefixes, and converts MCP CallToolResult -> h5box ToolOutput.
 */
class InBoxMcpBridge {
  #box;
  #spec;
  #client = null;
  #tools = [];
  #deadReason = null;
  #tail = Promise.resolve();

  constructor(box, spec) {
    this.#box = box;
    this.#spec = { timeoutMs: 30_000, ...spec };
  }

  get name() {
    return this.#spec.name;
  }

  get tools() {
    return this.#tools;
  }

  async start() {
    const client = spawnBoxMcp(this.#box, this.#spec.command, this.#spec.args ?? [], {
      cwd: this.#spec.cwd,
      env: this.#spec.env,
    });
    this.#client = client;
    this.#deadReason = null;
    client.exited.then((st) => {
      if (this.#client === client) {
        this.#client = null;
        this.#deadReason = `MCP server "${this.name}" exited (code=${st.code}, signal=${st.signal})`;
      }
    });
    await client.initialize({ timeoutMs: this.#spec.timeoutMs });
    const { result } = await client.listTools({ timeoutMs: this.#spec.timeoutMs });
    const prefix = `${this.name}__`;
    const exclude = new Set(this.#spec.exclude ?? []);
    const overrides = this.#spec.readOnlyOverride ?? {};
    this.#tools = (result.tools ?? [])
      .filter((t) => !exclude.has(t.name))
      .map((t) => ({
        name: `${prefix}${t.name}`,
        originalName: t.name,
        description: `[${this.name}] ${t.description ?? ''}`,
        parameters: t.inputSchema ?? { type: 'object', properties: {} },
        readOnly: t.name in overrides ? overrides[t.name] : t.annotations?.readOnlyHint === true,
      }));
    return this.#tools;
  }

  async call(prefixedName, args = {}, opts = {}) {
    const run = () => this.#callSerial(prefixedName, args, opts);
    const next = this.#tail.then(run, run);
    this.#tail = next.then(() => {}, () => {});
    return next;
  }

  async #callSerial(prefixedName, args, { timeoutMs = this.#spec.timeoutMs, signal } = {}) {
    const tool = this.#tools.find((t) => t.name === prefixedName);
    if (!tool) return null;
    const client = this.#client;
    if (!client) {
      return {
        content: `Error: ${this.#deadReason ?? `MCP server "${this.name}" is not running`}. Restart or inspect state before retrying.`,
        isError: true,
      };
    }
    try {
      const { result } = await client.callTool(tool.originalName, args, { timeoutMs, signal });
      const texts = [];
      const images = [];
      for (const block of result.content ?? []) {
        if (block.type === 'text' && typeof block.text === 'string') {
          texts.push(block.text);
        } else if (block.type === 'image' && typeof block.data === 'string') {
          const bytes = new Uint8Array(Buffer.from(block.data, 'base64'));
          const img = await toolImage(bytes, { name: `${prefixedName} image` });
          images.push(img);
        }
      }
      return {
        content: texts.join('\n') || (images.length ? `Returned ${images.length} image(s).` : ''),
        isError: result.isError === true,
        ...(images.length ? { images } : {}),
      };
    } catch (err) {
      // craft-mcp-server is single-threaded and ignores notifications/cancelled;
      // kill the server on timeout/abort so late replies cannot desynchronize the pipe.
      if (err?.code === 'ETIMEDOUT' || err?.code === 'ABORT_ERR') {
        if (this.#client === client) {
          this.#client = null;
          this.#deadReason = `MCP server "${this.name}" terminated after ${err.code}`;
        }
        await client.kill();
      }
      // GridCraft reports bad args / unknown tools as JSON-RPC -32602 rather than isError tool results.
      return { content: `Error: ${err.message}`, isError: true };
    }
  }

  async close() {
    const c = this.#client;
    this.#client = null;
    if (c) await c.close();
  }
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

let tempImg = null;
let imagePath = arg('--rootfs') ? path.resolve(arg('--rootfs')) : null;
if (!imagePath) {
  tempImg = path.join(os.tmpdir(), `h5box-craft-bridge-${process.pid}.h5img`);
  await buildRootfs(tempImg, { appsDir: path.join(ROOT, 'demo/apps'), programs: ['busybox', 'wordcraft-cli', 'gridcraft-cli'] });
  imagePath = tempImg;
}

const { box, kernel } = bootH5Box();
try {
  await mountImage(kernel, new Uint8Array(fs.readFileSync(imagePath)));
  await box.createDirectory('/work', { recursive: true });
  const kit = new AgentToolkit(box, { cwd: '/work' });

  const wc = new InBoxMcpBridge(box, {
    name: 'wordcraft',
    command: '/usr/bin/wordcraft-cli',
    args: ['mcp', '--automation-read-root', '/work', '--automation-write-root', '/work'],
    // Headless mode cannot drive a UI window; filter app-only tools out of the model's tool list.
    exclude: ['screenshot', 'click', 'key', 'ui_inspect'],
  });
  const gc = new InBoxMcpBridge(box, {
    name: 'gridcraft',
    command: '/usr/bin/gridcraft-cli',
    args: ['mcp'],
    exclude: ['screenshot'],
  });

  await Promise.all([wc.start(), gc.start()]);

  const mergedTools = [...genericTools(kit), ...wc.tools, ...gc.tools];
  const anthropicDefs = toolDefinitions('anthropic', mergedTools);
  console.log(`Merged tool list: ${mergedTools.length} tools (generic=${genericTools(kit).length}, wordcraft=${wc.tools.length}, gridcraft=${gc.tools.length})`);
  console.log(`Anthropic tool definitions JSON size: ${JSON.stringify(anthropicDefs).length} chars`);
  console.log(`Read-only bridged tools: ${[...wc.tools, ...gc.tools].filter((t) => t.readOnly).map((t) => t.name).join(', ')}`);

  // Execute sample bridged calls
  const r1 = await wc.call('wordcraft__type_text', { text: 'Quarterly Report\nQ4 Revenue: 1650', paragraphs: true });
  const r2 = await wc.call('wordcraft__save_document', { path: '/work/report.docx' });
  const r3 = await wc.call('wordcraft__render_page', { page: 1, scale: 1 });
  const r4 = await gc.call('gridcraft__write_range', { range: 'A1', values: [['Metric', 'Value'], ['Q4', 1650]] });
  const r5 = await gc.call('gridcraft__save_workbook', { path: '/work/report.xlsx' });

  console.log('wordcraft__type_text:', { isError: r1.isError });
  console.log('wordcraft__save_document:', r2.content);
  console.log('wordcraft__render_page:', { isError: r3.isError, text: r3.content, images: r3.images?.map((i) => ({ mimeType: i.mimeType, width: i.width, height: i.height, bytes: i.data.byteLength })) });
  console.log('gridcraft__write_range:', r4.content);
  console.log('gridcraft__save_workbook:', r5.content);

  // Crash handling check: kill GridCraft MCP process and verify graceful tool error
  const procs = await box.processes();
  const gcProc = procs.find((p) => p.comm === 'gridcraft-cli');
  if (gcProc) {
    await box.kill(gcProc.pid, 9);
    await new Promise((r) => setTimeout(r, 100));
    const afterCrash = await gc.call('gridcraft__read_range', { range: 'A1:B2' });
    console.log('gridcraft after SIGKILL:', afterCrash);
  }

  // Timeout handling check: a call that cannot finish in 1 ms ends the server process (no late reply on the pipe)
  const wcPid = (await box.processes()).find((p) => p.comm === 'wordcraft-cli')?.pid;
  const timedOut = await wc.call('wordcraft__render_page', { page: 1, scale: 4 }, { timeoutMs: 1 });
  const stillThere = (await box.processes()).some((p) => p.pid === wcPid);
  console.log('wordcraft after a 1 ms timeout:', { ...timedOut, processStillThere: stillThere });
  console.log('wordcraft next call:', await wc.call('wordcraft__get_text', {}));

  await Promise.all([wc.close(), gc.close(), kit.close()]);
} finally {
  await box.shutdown();
  if (tempImg) fs.rmSync(tempImg, { force: true });
}
