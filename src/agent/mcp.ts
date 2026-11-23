// The agent tools as an MCP server (the official SDK, v2): the seven generic
// tools (bash, read_file, write_file, edit_file, list_dir, glob, grep), and
// checkpoint and restore_checkpoint if enabled, run on a Toolkit (a box here, or one in a page across a connection), and the
// box's notes for a model (/etc/h5box/agent.md) as a resource and a prompt.
// Any MCP transport serves it: stdio, Streamable HTTP (createMcpHandler),
// in memory. For servers only: not part of the browser bundle (h5box/agent).
// docs/agent-remote.md has the setup; examples/agent-remote runs one.

import { McpServer, fromJsonSchema, type JsonSchemaType } from '@modelcontextprotocol/server';
import { CHECKPOINT_TOOLS, DESKTOP_TOOLS, GENERIC_TOOLS, runCheckpointTool, runDesktopTool, runTool } from './generic.ts';
import { toBase64, type ToolGroup } from './remote/protocol.ts';
import { withAgentNotes, type Toolkit } from './toolkit.ts';

export interface McpOptions {
  /** The server's name and version as MCP clients see them. Default "h5box", "1". */
  name?: string;
  version?: string;
  /** Which of the generic tools to offer. Default: those the box allows (all of them for a local toolkit). */
  tools?: string[];
  /**
   * Offer checkpoint and restore_checkpoint too (docs/snapshots.md). Default:
   * whether the toolkit offers them (Toolkit.offersCheckpoints: not in a lite
   * box; false for a function).
   */
  checkpoints?: boolean;
  /**
   * Offer the desktop tools too (desktop_look, desktop_input, desktop_manage; docs/agent.md 桌面工具). Default: whether
   * the toolkit offers them (Toolkit.offersDesktop: its options.desktop, and a display it may use; false for a function).
   */
  desktop?: boolean;
}

/** Where the box's notes for a model are, as a resource. */
export const NOTES_URI = 'h5box://environment/agent.md';

/** What each generic tool needs the page to allow (RemoteToolkit.tools). */
const NEEDS: Record<string, ToolGroup[]> = {
  bash: ['shell'],
  read_file: ['read'],
  write_file: ['write'],
  edit_file: ['read', 'write'],
  list_dir: ['read'],
  glob: ['search'],
  grep: ['search'],
  checkpoint: ['snapshot'],
  restore_checkpoint: ['snapshot'],
  desktop_look: ['display'],
  desktop_input: ['display'],
  desktop_manage: ['display'],
};

const READ_ONLY = new Set(['read_file', 'list_dir', 'glob', 'grep', 'checkpoint', 'desktop_look']);

const INSTRUCTIONS =
  'These tools run in a Linux sandbox (an h5box box: WebAssembly programs in a browser tab). ' +
  `The resource ${NOTES_URI} describes it: the commands it has, its network, its limits.`;

/**
 * An MCP server for a toolkit; `toolkit` may be a function giving the one to
 * use for each call (the box a page serves now, after a reload too).
 */
export function createMcpServer(toolkit: Toolkit | (() => Toolkit | Promise<Toolkit>), options: McpOptions = {}): McpServer {
  const kit = typeof toolkit === 'function' ? toolkit : () => toolkit;
  const allowed = typeof toolkit === 'function' ? null : (toolkit as { tools?: readonly ToolGroup[] }).tools;
  const server = new McpServer({ name: options.name ?? 'h5box', version: options.version ?? '1' }, { instructions: INSTRUCTIONS });
  const checkpoints = options.checkpoints ?? (typeof toolkit !== 'function' && toolkit.offersCheckpoints);
  const desktop = options.desktop ?? (typeof toolkit !== 'function' && toolkit.offersDesktop);
  for (const tool of [...GENERIC_TOOLS, ...(checkpoints ? CHECKPOINT_TOOLS : []), ...(desktop ? DESKTOP_TOOLS : [])]) {
    if (options.tools ? !options.tools.includes(tool.name) : allowed && !NEEDS[tool.name].every((g) => allowed.includes(g))) continue;
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: fromJsonSchema(tool.parameters as JsonSchemaType),
        annotations: READ_ONLY.has(tool.name) ? { readOnlyHint: true } : { destructiveHint: tool.name !== 'write_file', openWorldHint: tool.name === 'bash' || tool.name === 'desktop_manage' },
      },
      async (args, ctx) => {
        try {
          const k = await kit();
          const out = NEEDS[tool.name].includes('snapshot')
            ? await runCheckpointTool(k, tool.name, args)
            : NEEDS[tool.name].includes('display')
              ? await k.recordCall(tool.name, args, () => runDesktopTool(k, tool.name, args, { signal: ctx.mcpReq.signal }))
              : await runTool(k, tool.name, args, { signal: ctx.mcpReq.signal });
          const images = (out.images ?? []).map((i) => ({ type: 'image' as const, data: toBase64(i.data), mimeType: i.mimeType }));
          return { content: [{ type: 'text' as const, text: out.content }, ...images], ...(out.isError ? { isError: true } : {}) };
        } catch (err) {
          // The box is not there (a dropped connection, a page reloaded): the model is told so.
          return { content: [{ type: 'text' as const, text: `Error: the sandbox is not available: ${(err as Error)?.message ?? err}` }], isError: true };
        }
      },
    );
  }
  server.registerResource(
    'environment',
    NOTES_URI,
    { title: 'The sandbox', description: 'Notes for a model on the Linux sandbox: its commands, network and limits.', mimeType: 'text/markdown' },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text: (await (await kit()).notes()) || 'The sandbox has no notes.' }] }),
  );
  server.registerPrompt('sandbox', { title: 'Work in the sandbox', description: 'Instructions for working in the Linux sandbox, with its notes.' }, async () => ({
    messages: [{ role: 'user' as const, content: { type: 'text' as const, text: await withAgentNotes(await kit(), `${INSTRUCTIONS} Use the tools to do the task in it.`) } }],
  }));
  return server;
}
