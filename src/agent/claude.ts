// Claude's client tools, run in a box: the bash tool (a shell that lives
// across calls) and the text editor tool (view, create, str_replace, insert).
// Both are Anthropic-defined: the request names them by type, without a
// schema; Claude's tool_use blocks go to runClaudeTool(), whose tool_result
// blocks go back in the next user message.

import type { InputAction } from './desktop.ts';
import { CHECKPOINT_TOOLS, DESKTOP_TOOLS, runCheckpointTool, runDesktopTool, toolDefinitions } from './generic.ts';
import { toBase64 } from './remote/protocol.ts';
import { guard, type Toolkit, type ToolOutput } from './toolkit.ts';
import { ToolError, numberLines } from './text.ts';

export const CLAUDE_BASH_TOOL = { type: 'bash_20250124', name: 'bash' } as const;

/**
 * Claude's computer use toolset (docs/agent.md 桌面工具; platform.claude.com, computer-use-tool, read 2026-11-24, UTC+8): its
 * member calls (`toolset_name: 'computer'`) run on the desktop tools, whose screenshots are within the limits it takes
 * as they are. All 17 members are implemented, zoom too.
 */
export const CLAUDE_COMPUTER_TOOLSET = { type: 'computer_toolset_20260801' } as const;
/** What the toolset's members after a failed one in the same turn are answered (the toolset's documented halt text). */
export const CLAUDE_COMPUTER_HALT = 'Not executed: an earlier computer action in this turn failed.';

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
 * its box can take them, which a lite box cannot). With `desktop`, the desktop tools as custom tools the same way
 * (Toolkit.offersDesktop); with `computer` too, Claude's computer use toolset instead of desktop_input (the others
 * stay: the list of windows, waiting, window operations, programs and the clipboard are not in the toolset).
 */
export function claudeTools(options: { maxCharacters?: number; checkpoints?: boolean | Toolkit; desktop?: boolean | Toolkit; computer?: boolean } = {}): Record<string, unknown>[] {
  const checkpoints = typeof options.checkpoints === 'object' ? options.checkpoints.offersCheckpoints : options.checkpoints;
  const desktop = typeof options.desktop === 'object' ? options.desktop.offersDesktop : options.desktop;
  const custom = [...(checkpoints ? CHECKPOINT_TOOLS : []), ...(desktop ? DESKTOP_TOOLS.filter((t) => !(options.computer && t.name === 'desktop_input')) : [])];
  return [CLAUDE_BASH_TOOL, claudeTextEditorTool(options), ...toolDefinitions('anthropic', custom), ...(desktop && options.computer ? [CLAUDE_COMPUTER_TOOLSET] : [])];
}

export interface ClaudeToolUse {
  type: 'tool_use';
  id: string;
  name: string;
  input: unknown;
  /** 'computer': a member of Claude's computer use toolset (CLAUDE_COMPUTER_TOOLSET). */
  toolset_name?: string;
}

/** A content block of a tool_result: text, or an image (base64). */
export type ClaudeResultBlock = { type: 'text'; text: string } | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } };

export interface ClaudeToolResult {
  type: 'tool_result';
  tool_use_id: string;
  /** The text; with images (an image file read), a text block and an image block for each. */
  content: string | ClaudeResultBlock[];
  is_error?: boolean;
  /** The toolset of the call it answers, echoed ('computer'). */
  toolset_name?: string;
}

function result(id: string, out: ToolOutput, toolset?: string): ClaudeToolResult {
  const content: ClaudeToolResult['content'] = out.images?.length
    ? [{ type: 'text', text: out.content }, ...out.images.map((i) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: i.mimeType, data: toBase64(i.data) } }))]
    : out.content;
  return { type: 'tool_result', tool_use_id: id, ...(toolset ? { toolset_name: toolset } : {}), content, ...(out.isError ? { is_error: true } : {}) };
}

type Pair = [number, number];

/** A member's [x, y], checked. */
function pair(v: unknown, name: string): Pair {
  if (!Array.isArray(v) || v.length !== 2 || !v.every((n) => typeof n === 'number' && Number.isFinite(n))) throw new ToolError(`${name} must be [x, y]`);
  return v as Pair;
}

/** Claude's modifier names in `text` ("shift", "ctrl+shift") as desktop_input's keys. */
const modifiers = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);

/** Runs one member of Claude's computer use toolset on the desktop tools. */
function computerMember(kit: Toolkit, name: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<ToolOutput> {
  return guard(async () => {
    const d = await kit.desktop();
    const at = (key = 'coordinate'): Partial<InputAction> => (input[key] === undefined ? {} : { x: pair(input[key], key)[0], y: pair(input[key], key)[1] });
    const run = (a: InputAction) => d.input([a], { signal });
    switch (name) {
      case 'screenshot':
        return d.screenshot();
      case 'zoom': {
        const r = input.region;
        if (!Array.isArray(r) || r.length !== 4 || !r.every((n) => typeof n === 'number')) throw new ToolError('region must be [x0, y0, x1, y1]');
        return d.screenshot(undefined, r as [number, number, number, number]);
      }
      case 'left_click':
      case 'right_click':
      case 'middle_click':
        return run({ type: 'click', button: name.split('_')[0] as 'left', ...at(), keys: modifiers(input.text) });
      case 'double_click':
      case 'triple_click':
        return run({ type: name, ...at(), keys: modifiers(input.text) });
      case 'left_click_drag': {
        const [x, y] = pair(input.start_coordinate, 'start_coordinate');
        const [tx, ty] = pair(input.coordinate, 'coordinate');
        return run({ type: 'drag', x, y, to_x: tx, to_y: ty, keys: modifiers(input.text) });
      }
      case 'mouse_move':
        return run({ type: 'move', ...at() });
      case 'left_mouse_down':
      case 'left_mouse_up':
        return run({ type: name === 'left_mouse_down' ? 'mouse_down' : 'mouse_up' });
      case 'cursor_position': {
        const p = d.pointerSeen();
        return p ? `X=${p.x}, Y=${p.y}` : "The pointer's position is not known: no action of yours has moved it yet.";
      }
      case 'scroll': {
        const n = input.scroll_amount ?? 1;
        if (!Number.isInteger(n) || (n as number) < 0) throw new ToolError('scroll_amount must be a whole number of wheel clicks');
        const way = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] }[input.scroll_direction as string];
        if (!way) throw new ToolError('scroll_direction must be up, down, left or right');
        return run({ type: 'scroll', ...at(), dx: way[0] * (n as number), dy: way[1] * (n as number), keys: modifiers(input.text) });
      }
      case 'type':
        return run({ type: 'type', text: input.text as string });
      case 'key':
        return run({ type: 'key', keys: input.text as string, repeat: input.repeat as number | undefined });
      case 'hold_key':
        if (typeof input.text !== 'string') throw new ToolError('text must be the key or keys to hold');
        return d.hold(input.text, Number(input.duration) * 1000, signal);
      case 'wait':
        return d.pause(Number(input.duration) * 1000, signal);
      default:
        throw new ToolError(`the computer use tool has no ${JSON.stringify(name)} here`);
    }
  });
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
 * Runs one of Claude's tool calls (bash or str_replace_based_edit_tool; the
 * checkpoint and desktop tools, and the computer use toolset's members, if the
 * toolkit offers them) in the box. Returns null for a tool that is not one of
 * these (yours to run).
 */
export async function runClaudeTool(
  kit: Toolkit,
  block: ClaudeToolUse,
  options: { maxCharacters?: number; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<ClaudeToolResult | null> {
  const input = (block.input && typeof block.input === 'object' ? block.input : {}) as Input;
  if (block.toolset_name !== undefined) {
    if (block.toolset_name !== 'computer' || !kit.offersDesktop) return null;
    return result(block.id, await kit.recordCall(`computer.${block.name}`, input, () => computerMember(kit, block.name, input, options.signal)), 'computer');
  }
  if (kit.offersDesktop && DESKTOP_TOOLS.some((t) => t.name === block.name)) return result(block.id, await kit.recordCall(block.name, input, () => runDesktopTool(kit, block.name, input, { signal: options.signal })));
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
 * one) and the blocks that were not ours. The computer use toolset's members
 * after one that failed are not run: they are answered CLAUDE_COMPUTER_HALT.
 */
export async function runClaudeTools(
  kit: Toolkit,
  content: readonly { type: string }[],
  options: { maxCharacters?: number; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<{ results: ClaudeToolResult[]; unhandled: ClaudeToolUse[] }> {
  const results: ClaudeToolResult[] = [];
  const unhandled: ClaudeToolUse[] = [];
  let halted = false;
  for (const block of content) {
    if (block.type !== 'tool_use') continue;
    const use = block as ClaudeToolUse;
    if (halted && use.toolset_name === 'computer' && kit.offersDesktop) {
      results.push(result(use.id, { content: CLAUDE_COMPUTER_HALT, isError: true }, 'computer'));
      continue;
    }
    const r = await runClaudeTool(kit, use, options);
    if (r?.is_error && use.toolset_name === 'computer') halted = true;
    if (r) results.push(r);
    else unhandled.push(block as ClaudeToolUse);
  }
  return { results, unhandled };
}
