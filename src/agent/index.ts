// h5box/agent: a box as the execution sandbox of an AI agent whose model loop
// runs elsewhere. The box side of the tools (a persistent shell, background
// jobs, file operations) and adapters to the tool calls of Claude, OpenAI, and
// a vendor-neutral set of function tools. Nothing here calls a model API.
// docs/agent.md has the guide.

export { ShellSession, type ShellOptions, type ShellResult, type ShellRunOptions } from './shell.ts';
export { Jobs, type JobInfo, type JobOptions, type JobOutput } from './jobs.ts';
export { Files, resolvePath, type Entry, type FilesOptions, type GrepMatch, type GrepOptions, type GrepResult, type ReadResult, type SearchOptions } from './files.ts';
export { walk, type WalkOptions } from './walk.ts';
export { applyUpdate, createFromDiff, parsePatch, type PatchOperation } from './patch.ts';
export { ToolError, replaceExact, insertAfterLine } from './text.ts';
export { AgentToolkit, AGENT_NOTES, readAgentNotes, withAgentNotes, type ToolOutput, type ToolkitOptions } from './toolkit.ts';
export { GENERIC_TOOLS, runTool, toolDefinitions, type FunctionTool, type ToolFormat } from './generic.ts';
export {
  CLAUDE_BASH_TOOL,
  claudeTextEditorTool,
  claudeTools,
  runClaudeTool,
  runClaudeTools,
  type ClaudeToolResult,
  type ClaudeToolUse,
} from './claude.ts';
export {
  OPENAI_APPLY_PATCH_FUNCTION,
  OPENAI_APPLY_PATCH_TOOL,
  OPENAI_SHELL_TOOL,
  applyPatchFunction,
  runApplyPatchCall,
  runOpenAIToolCalls,
  runShellCall,
  type ApplyPatchCall,
  type ApplyPatchCallOutput,
  type ShellCall,
  type ShellCallOutput,
} from './openai.ts';
