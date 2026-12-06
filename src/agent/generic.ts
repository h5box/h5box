// Vendor-neutral function tools: a JSON Schema per tool and one function that
// runs a call by name. toolDefinitions() puts them in the shape a provider's
// API wants (OpenAI Responses or Chat Completions functions, Claude's custom
// tools); runTool() takes the arguments as an object or as a JSON string.

import type { InputAction } from './desktop.ts';
import type { WaitUntil } from './display-ops.ts';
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

const num = (description: string) => ({ type: 'number', description });
const oneOf = (values: string[], description: string) => ({ type: 'string', enum: values, description });

/**
 * The desktop of the sandbox for the model (docs/agent.md 桌面工具): offered only when the toolkit has options.desktop
 * and a display (genericTools(), Toolkit.offersDesktop). desktop_look only looks (and waits), and lists the programs the
 * box has (docs/desktop.md); desktop_input is the pointer and keys; desktop_manage the windows, starting a program (one
 * of those by its id, or a command line) and the clipboard.
 */
export const DESKTOP_TOOLS: readonly FunctionTool[] = [
  {
    name: 'desktop_look',
    description:
      "Look at the sandbox's graphical desktop, where its programs' windows are: list the windows (cheap: titles, places, " +
      'which has the keyboard), take a screenshot of the screen or of one window (costly: list or wait instead when that ' +
      "tells you enough), wait for a window to appear, close or change, read the clipboard's text, or list the programs " +
      "there are to launch (apps). Positions are pixels of the screen's screenshot, the list's too; the windows' title " +
      'bars are not in screenshots. A web window, and a window of the desktop\'s built-in File Explorer or Task Manager or Notepad or file chooser (each so listed), is ' +
      'a blank block in screenshots, and desktop_input does not reach it: use the file tools for the sandbox\'s files.',
    parameters: obj(
      {
        action: oneOf(['windows', 'screenshot', 'wait', 'read_clipboard', 'apps'], 'What to do.'),
        window: int('screenshot: of this window alone (its pixels are then what desktop_input takes with window). wait: for this window.'),
        until: oneOf(['appears', 'closes', 'changes'], 'wait: until a window that matches appears (at once if there is one), until none is left, or until it (with nothing to match: any window) changes. Default appears.'),
        title: s('wait: a window whose title contains this (any case).'),
        app_id: s('wait: a window of this app id.'),
        timeout_ms: int('wait: how long at most (default 10000, at most 60000).'),
      },
      ['action'],
    ),
  },
  {
    name: 'desktop_input',
    description:
      'Use the mouse and keyboard on the desktop, as a person would: the actions run in order. x, y are pixels of your ' +
      'last screenshot of the screen (or of the windows list), or with window, of your last screenshot of that window. ' +
      'The result says what was done and how the windows changed; it has no screenshot unless you ask (screenshot: true). ' +
      'The user may use the desktop too: what they do comes first, and you are told when your input was not done.',
    parameters: obj(
      {
        actions: {
          type: 'array',
          description: 'The actions, in order.',
          items: obj(
            {
              type: oneOf(['move', 'click', 'double_click', 'triple_click', 'mouse_down', 'mouse_up', 'drag', 'scroll', 'key', 'type', 'wait'], 'What to do: mouse_down presses a button until a later mouse_up; drag presses at x, y, moves to to_x, to_y and releases.'),
              x: num('Where (the pointer moves there first); left out: where the pointer is.'),
              y: num('Where, as x.'),
              to_x: num('drag: where it ends.'),
              to_y: num('drag: where it ends.'),
              button: oneOf(['left', 'right', 'middle'], 'The mouse button (default left).'),
              keys: s('key: a key or keys pressed together, joined by +, such as "Return", "ctrl+s", "alt+Tab", "shift+F10"; click, drag, scroll: keys held meanwhile, such as "ctrl".'),
              repeat: int('key: how many times (default 1, at most 100).'),
              text: s('type: the text to type (any language goes in where the program takes an input method\'s text; else ASCII only).'),
              dx: int('scroll: steps of the wheel to the right (negative: left).'),
              dy: int('scroll: steps of the wheel down (negative: up).'),
              ms: int('wait: milliseconds to pause (default 500, at most 10000).'),
            },
            ['type'],
          ),
        },
        window: int("The window whose screenshot x, y are pixels of (default: the screen's)."),
        screenshot: bool('Add a screenshot after the actions (of the screen, or of window if given).'),
      },
      ['actions'],
    ),
  },
  {
    name: 'desktop_manage',
    description:
      'Manage the desktop: start a graphical program (launch one of the programs desktop_look lists by its id, or run a ' +
      'command line; either says which window opened; use them rather than bash, whose shell may not know the display), ' +
      'and act on a window as its title bar would: activate (raise it and give it the keyboard), close (its program may ' +
      'ask first, such as to save), maximize, tile_left or tile_right (the left or right half of the screen), minimize, ' +
      'restore, fullscreen, move, ' +
      "resize (positions and sizes in the screen's screenshot pixels); or put text on the clipboard.",
    parameters: obj(
      {
        action: oneOf(['launch', 'run', 'activate', 'close', 'maximize', 'tile_left', 'tile_right', 'minimize', 'restore', 'fullscreen', 'move', 'resize', 'write_clipboard'], 'What to do.'),
        window: int('The window (its number in the list).'),
        app: s('launch: the id of the program, as desktop_look (action apps) lists it, such as "foot.desktop".'),
        files: { type: 'array', items: { type: 'string' }, description: 'launch: files for it to open, absolute paths in the sandbox, such as ["/root/report.docx"].' },
        command: s('run: the command line of the program, such as "foot" or "python3 /root/app.py".'),
        x: int('move: where its top left goes.'),
        y: int('move: where its top left goes.'),
        width: int('resize: its new width.'),
        height: int('resize: its new height.'),
        text: s('write_clipboard: the text.'),
        timeout_ms: int('launch, run: how long to wait for its window (default 10000, at most 60000).'),
      },
      ['action'],
    ),
  },
];

/** The function tools `kit` offers: the generic ones, and the checkpoint and desktop tools if it offers them (Toolkit.offersCheckpoints, offersDesktop). */
export function genericTools(kit: Toolkit): FunctionTool[] {
  return [...GENERIC_TOOLS, ...(kit.offersCheckpoints ? CHECKPOINT_TOOLS : []), ...(kit.offersDesktop ? DESKTOP_TOOLS : [])];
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
  content: ({ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string; detail?: 'original' } })[];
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
        ...(output.images ?? []).map((i) => ({ type: 'image_url' as const, image_url: { url: imageDataUrl(i), ...(i.detail ? { detail: i.detail } : {}) } })),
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

/** Runs desktop_look, desktop_input or desktop_manage, whatever the toolkit's options (for an adapter that offered them). */
export function runDesktopTool(kit: Toolkit, name: string, rawArgs: unknown, options: { signal?: AbortSignal } = {}): Promise<ToolOutput> {
  return guard(async () => {
    const a = args(rawArgs);
    const d = await kit.desktop();
    const { signal } = options;
    if (name === 'desktop_input') {
      if (!Array.isArray(a.actions)) throw new ToolError('actions must be a list of actions, such as [{"type": "click", "x": 10, "y": 20}]');
      return d.input(a.actions as InputAction[], { window: opt<number>(a, 'window', 'number'), screenshot: opt<boolean>(a, 'screenshot', 'boolean'), signal });
    }
    const action = req<string>(a, 'action', 'string');
    if (name === 'desktop_look') {
      if (action === 'windows') return d.windows();
      if (action === 'screenshot') return d.screenshot(opt<number>(a, 'window', 'number'));
      if (action === 'read_clipboard') return d.readClipboard();
      if (action === 'apps') return d.apps();
      if (action !== 'wait') throw new ToolError('action must be windows, screenshot, wait, read_clipboard or apps');
      const until = opt<string>(a, 'until', 'string') ?? 'appears';
      if (!['appears', 'closes', 'changes'].includes(until)) throw new ToolError('until must be appears, closes or changes');
      const match = { id: opt<number>(a, 'window', 'number'), title: opt<string>(a, 'title', 'string'), appId: opt<string>(a, 'app_id', 'string') };
      if (until !== 'changes' && match.id === undefined && match.title === undefined && match.appId === undefined) throw new ToolError(`wait until ${until} needs window, title or app_id: which window`);
      return d.wait(until as WaitUntil, match, opt<number>(a, 'timeout_ms', 'number') ?? 10000, signal);
    }
    if (name !== 'desktop_manage') throw new ToolError(`unknown tool ${name}`);
    if (action === 'launch') return d.launch(req<string>(a, 'app', 'string'), opt<number>(a, 'timeout_ms', 'number'), signal, a.files === undefined || a.files === null ? undefined : (a.files as string[]));
    if (action === 'run') return d.run(req<string>(a, 'command', 'string'), opt<number>(a, 'timeout_ms', 'number'), signal);
    if (action === 'write_clipboard') return d.writeClipboard(req<string>(a, 'text', 'string'));
    return d.manage(action, req<number>(a, 'window', 'number'), { x: opt(a, 'x', 'number'), y: opt(a, 'y', 'number'), width: opt(a, 'width', 'number'), height: opt(a, 'height', 'number') }, signal);
  });
}

/** Runs a generic tool call (a checkpoint or desktop tool too, if the toolkit offers them); `rawArgs` is an object or a JSON string. */
export function runTool(kit: Toolkit, name: string, rawArgs: unknown, options: { signal?: AbortSignal } = {}): Promise<ToolOutput> {
  if (kit.offersDesktop && DESKTOP_TOOLS.some((t) => t.name === name)) return kit.recordCall(name, rawArgs, () => runDesktopTool(kit, name, rawArgs, options));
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
