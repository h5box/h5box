// OpenAI's client tools, run in a box: the shell tool (environment "local":
// the commands of a shell_call run here, in the shell session, one after
// another) and apply_patch (V4A diffs, one file per call), as the Responses
// API has them; and, for APIs without a built-in apply_patch (Chat
// Completions), a function tool that takes a whole patch.

import { CHECKPOINT_TOOLS, GENERIC_TOOLS, imageDataUrl, runTool } from './generic.ts';
import type { PatchOperation } from './patch.ts';
import { clip } from './text.ts';
import { cancelNote, connectionFailure, limitNote, type Toolkit, type ToolOutput } from './toolkit.ts';

export const OPENAI_SHELL_TOOL = { type: 'shell', environment: { type: 'local' } } as const;
export const OPENAI_APPLY_PATCH_TOOL = { type: 'apply_patch' } as const;

/** apply_patch as a function tool: the whole patch, "*** Begin Patch" to "*** End Patch", in `input`. */
export const OPENAI_APPLY_PATCH_FUNCTION = {
  name: 'apply_patch',
  description:
    'Edit files with a patch in the V4A format: "*** Begin Patch", then for each file "*** Add File: <path>" (every ' +
    'line starting with "+"), "*** Delete File: <path>", or "*** Update File: <path>" followed by sections of ' +
    'context lines (" "), removed lines ("-") and added lines ("+"), each section optionally after "@@ <a line ' +
    'near it>"; then "*** End Patch".',
  parameters: {
    type: 'object',
    properties: { input: { type: 'string', description: 'The whole patch.' } },
    required: ['input'],
    additionalProperties: false,
  },
} as const;

export interface ShellCall {
  type: 'shell_call';
  call_id: string;
  action: { commands: string[]; timeout_ms?: number | null; max_output_length?: number | null };
}

export interface ShellCallOutput {
  type: 'shell_call_output';
  call_id: string;
  output: { stdout: string; stderr: string; outcome: { type: 'exit'; exit_code: number | null } | { type: 'timeout' } }[];
  max_output_length?: number;
}

export interface ApplyPatchCall {
  type: 'apply_patch_call';
  call_id: string;
  operation: PatchOperation & { diff?: string };
}

export interface ApplyPatchCallOutput {
  type: 'apply_patch_call_output';
  call_id: string;
  status: 'completed' | 'failed';
  output?: string;
}

/**
 * A function_call_output: the text; with images (an image file read), an
 * input_text item and an input_image item (a data URL) for each.
 */
export function functionCallOutput(callId: string, out: ToolOutput): Record<string, unknown> {
  const output = out.images?.length ? [{ type: 'input_text', text: out.content }, ...out.images.map((i) => ({ type: 'input_image', image_url: imageDataUrl(i) }))] : out.content;
  return { type: 'function_call_output', call_id: callId, output };
}

/** Runs the commands of a shell_call in order; a command that times out ends the call. */
export function runShellCall(kit: Toolkit, call: ShellCall, options: { maxTimeoutMs?: number; signal?: AbortSignal } = {}): Promise<ShellCallOutput> {
  const cmds: number[] = [];
  return kit.recordCall('shell', call.action ?? {}, () => shellCall(kit, call, options, cmds), (out) => ({
    ok: out.output.every((o) => o.outcome.type === 'exit' && o.outcome.exit_code === 0),
    result: out.output.map((o) => o.stdout + o.stderr).join('\n'),
    cmds,
  }));
}

async function shellCall(kit: Toolkit, call: ShellCall, options: { maxTimeoutMs?: number; signal?: AbortSignal }, cmds: number[]): Promise<ShellCallOutput> {
  const { commands = [], timeout_ms, max_output_length } = call.action ?? {};
  const timeoutMs = Math.min(timeout_ms ?? kit.options.timeoutMs ?? 120000, options.maxTimeoutMs ?? Infinity);
  const max = max_output_length ?? undefined;
  const output: ShellCallOutput['output'] = [];
  let shell;
  try {
    shell = await kit.shell();
  } catch (err) {
    output.push({ stdout: '', stderr: `Error: ${(err as Error).message}`, outcome: { type: 'exit', exit_code: null } });
    return { type: 'shell_call_output', call_id: call.call_id, output };
  }
  for (const command of commands) {
    let r;
    try {
      r = await shell.run(command, { timeoutMs, signal: options.signal });
    } catch (err) {
      // A remote box's connection failed: say what is known, run nothing more.
      const failure = connectionFailure(err);
      if (!failure) throw err;
      output.push({ stdout: '', stderr: failure, outcome: { type: 'exit', exit_code: null } });
      break;
    }
    if (r.cmd !== undefined) cmds.push(r.cmd);
    const text = (s: string) => kit.modelText(s, max ?? kit.options.maxOutputChars ?? 30000);
    const notes = [
      r.aborted ? `[note: ${cancelNote(r)}]` : '',
      r.restarted ? `[note: ${r.restarted}]` : '',
      r.truncated ? '[note: the output was cut to its start and end; send it to a file and read that in parts to see all of it]' : '',
      ...(r.limitsHit ?? []).map((hit) => `[note: ${limitNote(hit)}]`),
    ];
    const stderr = [text(r.stderr), ...notes].filter(Boolean).join('\n');
    output.push({ stdout: text(r.stdout), stderr, outcome: r.timedOut ? { type: 'timeout' } : { type: 'exit', exit_code: r.exitCode } });
    if (r.timedOut || r.aborted) break;
  }
  return { type: 'shell_call_output', call_id: call.call_id, output, ...(max !== undefined ? { max_output_length: max } : {}) };
}

/** Applies the operation of an apply_patch_call. */
export async function runApplyPatchCall(kit: Toolkit, call: ApplyPatchCall): Promise<ApplyPatchCallOutput> {
  const [r] = await kit.recordCall('apply_patch', call.operation, () => kit.applyPatch([call.operation]), ([o]) => ({ ok: !o.isError, result: o.content }));
  return { type: 'apply_patch_call_output', call_id: call.call_id, status: r.isError ? 'failed' : 'completed', output: clip(r.content, 8000) };
}

/**
 * Runs the tool calls in a Responses API `output`: shell_call,
 * apply_patch_call, and function_call of the generic tools or of
 * OPENAI_APPLY_PATCH_FUNCTION. Returns the items for the next request's
 * `input` (one per call handled, in order) and the calls that were not ours.
 */
export async function runOpenAIToolCalls(
  kit: Toolkit,
  output: readonly { type: string }[],
  options: { maxTimeoutMs?: number; signal?: AbortSignal } = {},
): Promise<{ items: Record<string, unknown>[]; unhandled: { type: string }[] }> {
  const items: Record<string, unknown>[] = [];
  const unhandled: { type: string }[] = [];
  for (const item of output) {
    if (item.type === 'shell_call') items.push({ ...(await runShellCall(kit, item as ShellCall, options)) });
    else if (item.type === 'apply_patch_call') items.push({ ...(await runApplyPatchCall(kit, item as ApplyPatchCall)) });
    else if (item.type === 'function_call') {
      const call = item as unknown as { call_id: string; name: string; arguments: string };
      if (call.name === OPENAI_APPLY_PATCH_FUNCTION.name) {
        items.push(functionCallOutput(call.call_id, await applyPatchFunction(kit, call.arguments)));
      } else if ([...GENERIC_TOOLS, ...(kit.offersCheckpoints ? CHECKPOINT_TOOLS : [])].some((t) => t.name === call.name)) {
        items.push(functionCallOutput(call.call_id, await runTool(kit, call.name, call.arguments, options)));
      } else unhandled.push(item);
    } else if (item.type.endsWith('_call')) unhandled.push(item);
  }
  return { items, unhandled };
}

/** Runs OPENAI_APPLY_PATCH_FUNCTION with its arguments (an object or a JSON string). */
export function applyPatchFunction(kit: Toolkit, rawArgs: unknown): Promise<{ content: string; isError: boolean }> {
  return kit.recordCall(OPENAI_APPLY_PATCH_FUNCTION.name, rawArgs, () => applyPatchText(kit, rawArgs));
}

async function applyPatchText(kit: Toolkit, rawArgs: unknown): Promise<{ content: string; isError: boolean }> {
  let input: unknown = rawArgs;
  try {
    if (typeof input === 'string') input = JSON.parse(input);
  } catch {
    return { content: 'Error: the arguments are not valid JSON', isError: true };
  }
  const patch = (input as { input?: unknown } | null)?.input;
  if (typeof patch !== 'string') return { content: 'Error: input must be the patch text', isError: true };
  return kit.applyPatchText(patch);
}
