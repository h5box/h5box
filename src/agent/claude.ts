// Claude's client tools, run in a box: the bash tool (a shell that lives
// across calls) and the text editor tool (view, create, str_replace, insert).
// Both are Anthropic-defined: the request names them by type, without a
// schema; Claude's tool_use blocks go to runClaudeTool(), whose tool_result
// blocks go back in the next user message.

import { CHECKPOINT_TOOLS, runCheckpointTool, toolDefinitions } from './generic.ts';
import { toBase64 } from './remote/protocol.ts';
import { guard, type Toolkit, type ToolOutput } from './toolkit.ts';
import { ToolError, numberLines } from './text.ts';

export const CLAUDE_BASH_TOOL = { type: 'bash_20250124', name: 'bash' } as const;

/** The text editor tool; `maxCharacters` cuts what `view` returns of a file. */
export function claudeTextEditorTool(options: { maxCharacters?: number } = {}) {
  return {
    type: 'text_editor_20250728',
    name: 'str_replace_based_edit_tool',
    ...(options.maxCharacters !== undefined ? { max_characters: options.maxCharacters } : {}),
  } as const;
}

/**
 * Both tools, for the `tools` of a Messages API request; with `checkpoints`,
 * the checkpoint tools as custom tools too: `true`, or the toolkit, which has
 * them if it offers them (Toolkit.offersCheckpoints: its options say so and
 * its box can take them, which a lite box cannot).
 */
export function claudeTools(options: { maxCharacters?: number; checkpoints?: boolean | Toolkit } = {}): Record<string, unknown>[] {
  const checkpoints = typeof options.checkpoints === 'object' ? options.checkpoints.offersCheckpoints : options.checkpoints;
  return [CLAUDE_BASH_TOOL, claudeTextEditorTool(options), ...(checkpoints ? toolDefinitions('anthropic', CHECKPOINT_TOOLS) : [])];
}

export interface ClaudeToolUse {
  type: 'tool_use';
  id: string;
  name: string;
  input: unknown;
}

/** A content block of a tool_result: text, or an image (base64). */
export type ClaudeResultBlock = { type: 'text'; text: string } | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } };

export interface ClaudeToolResult {
  type: 'tool_result';
  tool_use_id: string;
  /** The text; with images (an image file read), a text block and an image block for each. */
  content: string | ClaudeResultBlock[];
  is_error?: boolean;
}

function result(id: string, out: ToolOutput): ClaudeToolResult {
  const content: ClaudeToolResult['content'] = out.images?.length
    ? [{ type: 'text', text: out.content }, ...out.images.map((i) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: i.mimeType, data: toBase64(i.data) } }))]
    : out.content;
  return { type: 'tool_result', tool_use_id: id, content, ...(out.isError ? { is_error: true } : {}) };
}

type Input = Record<string, unknown>;

function str(input: Input, key: string, required = true): string {
  const v = input[key];
  if (typeof v === 'string') return v;
  if (v === undefined && !required) return '';
  throw new ToolError(`${key} must be a string`);
}

async function view(kit: Toolkit, input: Input, maxCharacters?: number): Promise<string | ToolOutput> {
  const path = await kit.files.resolve(str(input, 'path'));
  const info = await kit.files.info(path);
  if (info.type === 'directory') {
    if (input.view_range !== undefined) throw new ToolError('view_range applies to files, not directories');
    const listing = await kit.listDir(path, 2, false);
    if (listing.isError) throw new ToolError(listing.content.replace(/^Error: /, ''));
    return listing.content;
  }
  const r = await kit.readForModel(path);
  if ('given' in r) return kit.imageOutput(r, input.view_range !== undefined ? 'view_range does not apply to images and was ignored.' : '');
  const { lines } = r;
  let from = 1;
  let to = lines.length;
  if (input.view_range !== undefined) {
    const r = input.view_range;
    if (!Array.isArray(r) || r.length !== 2 || !r.every(Number.isInteger)) throw new ToolError('view_range must be [start, end] (1-based; end -1 reads to the end)');
    [from, to] = r as number[];
    if (to === -1) to = lines.length;
    if (from < 1 || from > Math.max(1, lines.length) || to < from || to > lines.length) {
      throw new ToolError(`view_range [${r.join(', ')}] is outside ${path}, which has ${lines.length} lines`);
    }
  }
  if (lines.length === 0) return `${path} is empty.`;
  let body = numberLines(lines.slice(from - 1, to), from);
  if (maxCharacters !== undefined && body.length > maxCharacters) {
    body = `${body.slice(0, maxCharacters)}\n[cut at ${maxCharacters} characters; view a line range for the rest]`;
  }
  return body;
}

/**
 * Runs one of Claude's tool calls (bash or str_replace_based_edit_tool) in the
 * box. Returns null for a tool that is not one of these (yours to run).
 */
export async function runClaudeTool(
  kit: Toolkit,
  block: ClaudeToolUse,
  options: { maxCharacters?: number; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<ClaudeToolResult | null> {
  const input = (block.input && typeof block.input === 'object' ? block.input : {}) as Input;
  if (block.name === CLAUDE_BASH_TOOL.name) {
    const run = () => kit.bash(input.command as string, { restart: input.restart === true, timeoutMs: options.timeoutMs, signal: options.signal });
    return result(block.id, await kit.recordCall(block.name, input, run));
  }
  if (kit.offersCheckpoints && CHECKPOINT_TOOLS.some((t) => t.name === block.name)) return result(block.id, await kit.recordCall(block.name, input, () => runCheckpointTool(kit, block.name, input)));
  if (block.name !== 'str_replace_based_edit_tool') return null;
  const out = await kit.recordCall(block.name, input, () => guard(async () => {
    switch (input.command) {
      case 'view':
        return view(kit, input, options.maxCharacters);
      case 'create': {
        const r = await kit.files.write(str(input, 'path'), str(input, 'file_text'));
        return `File ${r.created ? 'created' : 'overwritten'} successfully at: ${r.path}`;
      }
      case 'str_replace':
        return kit.editFile(str(input, 'path'), str(input, 'old_str'), str(input, 'new_str', false));
      case 'insert': {
        const line = input.insert_line;
        if (!Number.isInteger(line)) throw new ToolError('insert_line must be an integer (0 inserts at the start)');
        const text = typeof input.insert_text === 'string' ? input.insert_text : str(input, 'new_str');
        return kit.insertLines(str(input, 'path'), line as number, text);
      }
      case 'undo_edit':
        throw new ToolError('undo_edit is not available: make the reverse edit with str_replace');
      default:
        throw new ToolError(`unknown command ${JSON.stringify(input.command)}: use view, create, str_replace or insert`);
    }
  }));
  return result(block.id, out);
}

/**
 * Runs every tool_use block of a Claude response that is one of these tools,
 * in order. Returns the tool_result blocks (for the next user message, all in
 * one) and the blocks that were not ours.
 */
export async function runClaudeTools(
  kit: Toolkit,
  content: readonly { type: string }[],
  options: { maxCharacters?: number; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<{ results: ClaudeToolResult[]; unhandled: ClaudeToolUse[] }> {
  const results: ClaudeToolResult[] = [];
  const unhandled: ClaudeToolUse[] = [];
  for (const block of content) {
    if (block.type !== 'tool_use') continue;
    const r = await runClaudeTool(kit, block as ClaudeToolUse, options);
    if (r) results.push(r);
    else unhandled.push(block as ClaudeToolUse);
  }
  return { results, unhandled };
}
