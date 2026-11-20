// Vendor-neutral function tools: a JSON Schema per tool and one function that
// runs a call by name. toolDefinitions() puts them in the shape a provider's
// API wants (OpenAI Responses or Chat Completions functions, Claude's custom
// tools); runTool() takes the arguments as an object or as a JSON string.

import type { ToolImage } from './image.ts';
import { toBase64 } from './remote/protocol.ts';
import { guard, type Toolkit, type ToolOutput } from './toolkit.ts';
import { ToolError } from './text.ts';

export interface FunctionTool {
  name: string;
  description: string;
  /** JSON Schema of the arguments. */
  parameters: Record<string, unknown>;
}

const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: 'object', properties, required, additionalProperties: false });
const s = (description: string) => ({ type: 'string', description });
const int = (description: string) => ({ type: 'integer', description });
const bool = (description: string) => ({ type: 'boolean', description });

export const GENERIC_TOOLS: readonly FunctionTool[] = [
  {
    name: 'bash',
    description:
      'Run a command in a persistent bash shell in the Linux sandbox. The working directory, variables, functions and ' +
      'background jobs stay from one call to the next. Commands get no input on stdin. Returns stdout and stderr as they ' +
      'came, then the exit code if it is not 0. A command that runs past the timeout is interrupted (as with Ctrl-C) and ' +
      'the background jobs it started keep running; one the user cancels is ended with everything it started. Run ' +
      'long-lived programs such as servers in the background with & and their output redirected to a file.',
    parameters: obj(
      {
        command: s('The command line to run.'),
        timeout_ms: int('Milliseconds the command may run (default 120000).'),
        restart: bool('Start a fresh shell instead of running a command.'),
      },
      [],
    ),
  },
  {
    name: 'read_file',
    description:
      'Read a text file, with line numbers. Reads up to 2000 lines unless a limit is given; use offset to read on.' +
      ' A PNG, JPEG, WebP or GIF image is given to you as an image, where the sandbox can (scaled down if it is large).',
    parameters: obj({ path: s('Absolute path, or relative to the shell\'s current directory.'), offset: int('First line to read (1-based).'), limit: int('Number of lines to read.') }, ['path']),
  },
  {
    name: 'write_file',
    description: 'Write a file whole, replacing it if it exists; missing directories are created.',
    parameters: obj({ path: s('Absolute path, or relative to the shell\'s current directory.'), content: s('The full new contents.') }, ['path', 'content']),
  },
  {
    name: 'edit_file',
    description:
      'Replace an exact string in a file. old_string must match the file exactly (whitespace included) and occur ' +
      'once, unless replace_all is set; otherwise the call fails and says why. Read the file first.',
    parameters: obj(
      {
        path: s('Absolute path, or relative to the shell\'s current directory.'),
        old_string: s('The exact text to replace.'),
        new_string: s('The text to put in its place.'),
        replace_all: bool('Replace every occurrence.'),
      },
      ['path', 'old_string', 'new_string'],
    ),
  },
  {
    name: 'list_dir',
    description: 'List a directory: subdirectories end with "/", files show their size.',
    parameters: obj({ path: s('Directory (default: the current one).'), depth: int('Levels to list (default 1).') }, []),
  },
  {
    name: 'glob',
    description:
      'Find files by glob pattern (such as "src/**/*.ts"). Leaves out hidden files, .git, node_modules and what ' +
      '.gitignore files ignore, unless the pattern names them or hidden / no_ignore is set. A search that runs out of ' +
      'time stops and lists what it found, saying so.',
    parameters: obj(
      {
        pattern: s(
          'Glob pattern, relative to path: ripgrep\'s syntax (*, **, ?, [...], {a,b}), no extglobs such as +(...); ' +
            'at most 2 repeating wildcards (each **, and each * after the first in a path segment).',
        ),
        path: s('Directory to search from (default: the current one).'),
        hidden: bool('Include hidden files and directories.'),
        no_ignore: bool('Include what .gitignore ignores, and node_modules.'),
      },
      ['pattern'],
    ),
  },
  {
    name: 'grep',
    description:
      'Search file contents with a regular expression (JavaScript syntax). Prints path:line:text for each matching line. ' +
      'Leaves out binary files, hidden files, .git, node_modules and what .gitignore files ignore (unless path is inside ' +
      'them, or hidden / no_ignore is set). A search that runs out of time stops and gives what it found, saying so.',
    parameters: obj(
      {
        pattern: s('Regular expression.'),
        path: s('File or directory to search (default: the current directory).'),
        glob: s('Only files matching this glob (ripgrep\'s syntax, limits as for the glob tool), such as "*.py".'),
        ignore_case: bool('Match case-insensitively.'),
        context: int('Lines to show around each match.'),
        files_only: bool('List only the files that match.'),
        hidden: bool('Include hidden files and directories.'),
        no_ignore: bool('Include what .gitignore ignores, and node_modules.'),
      },
      ['pattern'],
    ),
  },
];

/**
 * Checkpoints of the sandbox's files for the model (docs/snapshots.md):
 * offered only when the toolkit has options.checkpoints (genericTools()),
 * and added to the others for Claude (claudeTools) and OpenAI the same way.
 */
export const CHECKPOINT_TOOLS: readonly FunctionTool[] = [
  {
    name: 'checkpoint',
    description:
      "Save a checkpoint of the sandbox's files (all of them but /tmp, /run and mounted directories) to go back to with " +
      'restore_checkpoint: before a risky step, such as a large refactor, an upgrade or a migration, or once a state ' +
      'works. It is quick, and only what changes afterwards takes room. Running processes are not saved.',
    parameters: obj({ label: s('A few words on the state saved, such as "tests pass, before upgrading React".') }, []),
  },
  {
    name: 'restore_checkpoint',
    description:
      "Put the sandbox's files back as they were at one of your checkpoints, undoing every change made since (git " +
      'repositories included). It ends every process in the sandbox first, servers and background jobs too: start ' +
      'again those you need. The shell starts again in its directory with its exported variables. The checkpoint is ' +
      'kept: you can go back to it again.',
    parameters: obj({ id: int('The number checkpoint gave.') }, ['id']),
  },
];

/** The function tools `kit` offers: the generic ones, and the checkpoint tools if it offers them (Toolkit.offersCheckpoints). */
export function genericTools(kit: Toolkit): FunctionTool[] {
  return [...GENERIC_TOOLS, ...(kit.offersCheckpoints ? CHECKPOINT_TOOLS : [])];
}

export type ToolFormat = 'openai-responses' | 'openai-chat' | 'anthropic';

/** The generic tools in the shape `format` wants in a request's `tools`. */
export function toolDefinitions(format: ToolFormat, tools: readonly FunctionTool[] = GENERIC_TOOLS): Record<string, unknown>[] {
  return tools.map((t) => {
    if (format === 'openai-chat') return { type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } };
    if (format === 'anthropic') return { name: t.name, description: t.description, input_schema: t.parameters };
    return { type: 'function', name: t.name, description: t.description, parameters: t.parameters };
  });
}

type Args = Record<string, unknown>;

function args(raw: unknown): Args {
  if (typeof raw === 'string') {
    try {
      raw = raw.trim() === '' ? {} : JSON.parse(raw);
    } catch {
      throw new ToolError('the arguments are not valid JSON');
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ToolError('the arguments must be an object');
  return raw as Args;
}

function opt<T>(a: Args, key: string, type: 'string' | 'number' | 'boolean'): T | undefined {
  const v = a[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== type || (type === 'number' && !Number.isInteger(v))) throw new ToolError(`${key} must be ${type === 'number' ? 'an integer' : `a ${type}`}`);
  return v as T;
}

function req<T>(a: Args, key: string, type: 'string' | 'number'): T {
  const v = opt<T>(a, key, type);
  if (v === undefined) throw new ToolError(`${key} is required`);
  return v;
}

/** An image as a data URL (OpenAI's image_url). */
export function imageDataUrl(image: ToolImage): string {
  return `data:${image.mimeType};base64,${toBase64(image.data)}`;
}

/** A Chat Completions user message of text and images (image_url, data URLs). */
export interface ImagesMessage {
  role: 'user';
  content: ({ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } })[];
}

/**
 * The images a turn's tool results gave (runTool's `images`), as one user
 * message to put right after their tool messages, for APIs whose tool
 * messages hold text only (Chat Completions and those like it); each
 * result's images follow its call's id and its text, which names the file.
 * Null if none gave any.
 */
export function toolImagesMessage(results: readonly { id: string; output: ToolOutput }[]): ImagesMessage | null {
  const withImages = results.filter((r) => r.output.images?.length);
  if (withImages.length === 0) return null;
  return {
    role: 'user',
    content: [
      { type: 'text', text: 'The images the tool calls above returned (a tool message cannot hold them):' },
      ...withImages.flatMap(({ id, output }) => [
        { type: 'text' as const, text: `${id}: ${output.content}` },
        ...(output.images ?? []).map((i) => ({ type: 'image_url' as const, image_url: { url: imageDataUrl(i) } })),
      ]),
    ],
  };
}

/** Runs checkpoint or restore_checkpoint, whatever the toolkit's options (for an adapter that offered them). */
export function runCheckpointTool(kit: Toolkit, name: string, rawArgs: unknown): Promise<ToolOutput> {
  return guard(async () => {
    const a = args(rawArgs);
    if (name === 'checkpoint') return kit.checkpointTool(opt<string>(a, 'label', 'string'));
    if (name === 'restore_checkpoint') return kit.restoreCheckpointTool(req<number>(a, 'id', 'number'));
    throw new ToolError(`unknown tool ${name}`);
  });
}

/** Runs a generic tool call (a checkpoint tool too, if the toolkit offers them); `rawArgs` is an object or a JSON string. */
export function runTool(kit: Toolkit, name: string, rawArgs: unknown, options: { signal?: AbortSignal } = {}): Promise<ToolOutput> {
  return kit.recordCall(name, rawArgs, () => kit.offersCheckpoints && CHECKPOINT_TOOLS.some((t) => t.name === name) ? runCheckpointTool(kit, name, rawArgs) : guard(async () => {
    const a = args(rawArgs);
    switch (name) {
      case 'bash':
        return kit.bash(opt<string>(a, 'command', 'string') ?? '', {
          timeoutMs: opt<number>(a, 'timeout_ms', 'number'),
          restart: opt<boolean>(a, 'restart', 'boolean'),
          signal: options.signal,
        });
      case 'read_file':
        return kit.readFile(req(a, 'path', 'string'), opt(a, 'offset', 'number'), opt(a, 'limit', 'number'));
      case 'write_file':
        return kit.writeFile(req(a, 'path', 'string'), req(a, 'content', 'string'));
      case 'edit_file':
        return kit.editFile(req(a, 'path', 'string'), req(a, 'old_string', 'string'), req(a, 'new_string', 'string'), opt(a, 'replace_all', 'boolean'));
      case 'list_dir':
        return kit.listDir(opt(a, 'path', 'string'), opt(a, 'depth', 'number'));
      case 'glob':
        return kit.glob(req(a, 'pattern', 'string'), opt(a, 'path', 'string'), { hidden: opt(a, 'hidden', 'boolean'), noIgnore: opt(a, 'no_ignore', 'boolean') });
      case 'grep':
        return kit.grep(req(a, 'pattern', 'string'), {
          path: opt(a, 'path', 'string'),
          glob: opt(a, 'glob', 'string'),
          ignoreCase: opt(a, 'ignore_case', 'boolean'),
          context: opt(a, 'context', 'number'),
          filesOnly: opt(a, 'files_only', 'boolean'),
          hidden: opt(a, 'hidden', 'boolean'),
          noIgnore: opt(a, 'no_ignore', 'boolean'),
        });
      default:
        throw new ToolError(`unknown tool ${name}`);
    }
  }));
}
