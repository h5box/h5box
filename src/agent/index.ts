// h5box/agent: a box as the execution sandbox of an AI agent whose model loop
// runs elsewhere. The box side of the tools (a persistent shell, background
// jobs, file operations) and adapters to the tool calls of Claude, OpenAI, and
// a vendor-neutral set of function tools. Nothing here calls a model API.
// docs/agent.md has the guide.

export { ShellSession, type EndedProcess, type ShellOptions, type ShellResult, type ShellRunOptions } from './shell.ts';
export { Jobs, type JobInfo, type JobOptions, type JobOutput } from './jobs.ts';
export { Files, resolvePath, type Entry, type FilesOptions, type GlobResult, type GrepMatch, type GrepOptions, type GrepResult, type ImageRead, type ReadResult, type SearchOptions } from './files.ts';
export { DEFAULT_MAX_BYTES, DEFAULT_MAX_SIDE, MAX_PIXELS, imageInfo, toolImage, type ImageInfo, type ImageLimits, type ImageType, type Resizer, type ToolImage, type ToolImageOptions } from './image.ts';
export { walk, type WalkOptions } from './walk.ts';
export { applyUpdate, createFromDiff, parsePatch, type PatchOperation } from './patch.ts';
export { ToolError, isToolError, replaceExact, insertAfterLine } from './text.ts';
export { AgentToolkit, AGENT_NOTES, Toolkit, limitNote, readAgentNotes, withAgentNotes, type FileOps, type ImageOptions, type JobOps, type ShellOps, type ToolOutput, type ToolkitOptions } from './toolkit.ts';
export { CHECKPOINT_TOOLS, DESKTOP_TOOLS, GENERIC_TOOLS, genericTools, runCheckpointTool, runDesktopTool, runTool, toolDefinitions, toolImagesMessage, type FunctionTool, type ImagesMessage, type ToolFormat } from './generic.ts';
export { DESKTOP_MAX_PIXELS, DESKTOP_MAX_SIDE, boxDisplay, waitWindows, type DesktopCapture, type DisplayOps, type WaitUntil, type WindowMatch } from './display-ops.ts';
// The tools' code is loaded when they are first used (Toolkit.desktop(), dist/agent.desktop.js): here, its types.
export type { Desktop, DesktopOptions, InputAction } from './desktop.ts';
export type { RestoreInfo, RestoreOptions, SnapshotInfo } from '../kernel/snapshot.ts';
export {
  CLAUDE_BASH_TOOL,
  CLAUDE_COMPUTER_HALT,
  CLAUDE_COMPUTER_TOOLSET,
  claudeTextEditorTool,
  claudeTools,
  runClaudeTool,
  runClaudeTools,
  type ClaudeResultBlock,
  type ClaudeToolResult,
  type ClaudeToolUse,
} from './claude.ts';
export {
  OPENAI_APPLY_PATCH_FUNCTION,
  OPENAI_APPLY_PATCH_TOOL,
  OPENAI_COMPUTER_TOOL,
  OPENAI_SHELL_TOOL,
  applyPatchFunction,
  functionCallOutput,
  runApplyPatchCall,
  runComputerCall,
  runOpenAIToolCalls,
  runShellCall,
  type ApplyPatchCall,
  type ApplyPatchCallOutput,
  type ComputerAction,
  type ComputerCall,
  type ComputerCallOutput,
  type SafetyCheck,
  type ShellCall,
  type ShellCallOutput,
} from './openai.ts';
// The tools across a connection: a page serves its box (serveToolkit), the agent's server uses it (ToolkitHub, RemoteToolkit).
export { serveToolkit, ToolkitServer, type AllowOptions, type ServeOptions, type ServeState } from './remote/serve.ts';
export { RemoteDisplay, RemoteFiles, RemoteJobs, RemoteShell, RemoteToolkit, ToolkitHub, type HubOptions, type RemoteState } from './remote/client.ts';
export { memoryTransports, webSocketTransport, type Transport, type TransportHandlers, type WebSocketLike } from './remote/transport.ts';
export { AUDIT_WAIT_MAX_MS, CLOSE, DEFAULT_LIMITS, DEFAULT_TOOL_GROUPS, PROTOCOL, RemoteError, TOOL_GROUPS, VERSIONS, isRemoteError, type BoxInfo, type Limits, type ToolGroup } from './remote/protocol.ts';
