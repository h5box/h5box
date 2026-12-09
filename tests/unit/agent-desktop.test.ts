// The desktop tools (src/agent/desktop.ts, docs/agent.md 桌面工具) on a display of the test's own: the tools'
// definitions and arguments, positions from a scaled picture back to the output, the output bound to them (ESTALE),
// what the model is told when the user comes first, keys by name, and Claude's and OpenAI's computer tools mapped
// onto them.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { claudeTools, runClaudeTools, CLAUDE_COMPUTER_HALT, CLAUDE_COMPUTER_TOOLSET } from '../../src/agent/claude.ts';
import { keyCodes } from '../../src/agent/desktop.ts';
import { DESKTOP_MAX_PIXELS, DESKTOP_MAX_SIDE, type DisplayOps } from '../../src/agent/display-ops.ts';
import { DESKTOP_TOOLS, genericTools, runTool, toolDefinitions } from '../../src/agent/generic.ts';
import { functionCallOutput, runComputerCall, runOpenAIToolCalls } from '../../src/agent/openai.ts';
import { Toolkit, type ToolkitOptions } from '../../src/agent/toolkit.ts';
import { H5BoxError } from '../../src/api/link.ts';
import type { AppInfo } from '../../src/display/apps.ts';
import type { InputEvent, InputOptions, WindowInfo } from '../../src/display/index.ts';
import { fitWithin } from '../../src/display/pixels.ts';
import { encodePng } from '../../src/display/png.ts';

const win = (id: number, over: Partial<WindowInfo> = {}): WindowInfo => ({ id, title: `w${id}`, appId: 'org.t', x: 100, y: 200, width: 400, height: 300, focused: false, pid: 9, state: 'normal', decorated: true, resizable: true, ...over });

/** A display of the test's: an output, windows, and what it was sent; `refuse` makes the next input fail so. */
function fakeDisplay(output = { width: 3136, height: 1600, scale: 2 }) {
  const sent: { events: InputEvent[]; options: InputOptions }[] = [];
  const app = (id: string, over: Partial<AppInfo> = {}): AppInfo => ({ id, type: 'Application', name: id.replace('.desktop', ''), exec: id, categories: [], mimeTypes: [], file: `/usr/share/applications/${id}`, ...over });
  const apps = [app('foot.desktop', { name: 'Foot', genericName: 'Terminal', comment: 'A "fast" terminal' }), app('top.desktop', { terminal: true }), app('helper.desktop', { noDisplay: true }), app('site.desktop', { type: 'Link' }), app('/root/Desktop/foot.desktop', { desktop: true })];
  const state = { output, windows: [win(1, { focused: true })], refuse: null as Error | null, clipboard: null as string | null, apps, launched: [] as string[], who: null as 'user' | 'agent' | null };
  const ops: DisplayOps = {
    info: async () => ({ ...state.output, frameRate: 60, socket: '/run/user/0/wayland-0', env: { XDG_RUNTIME_DIR: '/run/user/0', WAYLAND_DISPLAY: 'wayland-0' } }),
    windows: async () => state.windows.map((w) => ({ ...w })),
    async capture(o) {
      if (o.window !== undefined && state.windows.some((w) => w.id === o.window && 'kind' in w)) throw new H5BoxError(`EOPNOTSUPP: window ${o.window} is a web window: its content is not in pictures`, 95);
      const area = o.window !== undefined ? { ...state.windows.find((w) => w.id === o.window)! } : o.region ?? { x: 0, y: 0, width: state.output.width, height: state.output.height };
      const [w, h] = fitWithin(area.width, area.height, o.maxSide, o.maxPixels);
      const data = await encodePng(w, h, new Uint8Array(w * h * 4));
      return { image: { mimeType: 'image/png', data, width: w, height: h }, area: { x: area.x, y: area.y, width: area.width, height: area.height }, output: { ...state.output }, windows: state.windows.map((x) => ({ ...x })) };
    },
    async input(events, options) {
      if (state.refuse) {
        const err = state.refuse;
        state.refuse = null;
        throw err;
      }
      if (options.output && (options.output.width !== state.output.width || options.output.scale !== state.output.scale)) throw new H5BoxError('the output is another', 116);
      sent.push({ events, options });
    },
    update: async () => {},
    close: async () => {},
    operator: async () => ({ who: state.who, pointer: null, holding: false, wait: 0 }),
    readClipboard: async () => state.clipboard,
    writeClipboard: async (t) => void (state.clipboard = t),
    apps: async () => state.apps,
    async launch(id, options) {
      if (!state.apps.some((a) => a.id === id)) throw new H5BoxError(`ENOENT: no application ${id}`, 2);
      state.launched.push(`${id} ${options.source}${options.files ? ` ${JSON.stringify(options.files)}` : ''}`);
      if (id === 'foot.desktop') state.windows.push(win(7, { title: 'foot', appId: 'foot', pid: 42, app: id }));
      return 42;
    },
    wait: async (until, m, ms) => {
      const met = until === 'appears' && state.windows.some((w) => !m.except?.includes(w.id));
      return { met, windows: state.windows.map((w) => ({ ...w })), ms: met ? 0 : ms };
    },
  };
  return { ops, sent, state };
}

class FakeKit extends Toolkit {
  readonly files = null as never;
  readonly jobs = { list: async () => [] } as never;
  override readonly display: DisplayOps;
  constructor(display: DisplayOps, options: ToolkitOptions = { desktop: true }) {
    super(options);
    this.display = display;
  }
  protected get audited() {
    return false;
  }
  auditNote = async () => 0;
  shell = async () => null as never;
  exec = async () => null as never;
  close = async () => {};
  checkpoint = async () => null as never;
  rollback = async () => null as never;
  dropCheckpoint = async () => {};
  checkpoints = async () => [];
}

describe('agent: the desktop tools', () => {
  it('are offered only with options.desktop and a display; their schemas are strict objects', () => {
    const { ops } = fakeDisplay();
    assert.equal(new FakeKit(ops, {}).offersDesktop, false);
    const kit = new FakeKit(ops);
    assert.deepEqual(genericTools(kit).slice(-3).map((t) => t.name), ['desktop_look', 'desktop_input', 'desktop_manage']);
    for (const t of DESKTOP_TOOLS) assert.equal((t.parameters as { additionalProperties: boolean }).additionalProperties, false);
    const [look] = toolDefinitions('openai-responses', DESKTOP_TOOLS) as { parameters: { properties: { action: { enum: string[] } } } }[];
    assert.deepEqual(look.parameters.properties.action.enum, ['windows', 'screenshot', 'wait', 'read_clipboard', 'apps']);
    const manage = DESKTOP_TOOLS[2].parameters as { properties: { action: { enum: string[] } } };
    assert.equal(manage.properties.action.enum[0], 'launch');
    assert.deepEqual([DESKTOP_MAX_SIDE, DESKTOP_MAX_PIXELS], [1568, 1_150_000]);
  });

  it('lists the windows in the pixels of the scaled screen, and turns the model\'s positions back into output pixels', async () => {
    const { ops, sent } = fakeDisplay();
    const kit = new FakeKit(ops);
    const list = await runTool(kit, 'desktop_look', { action: 'windows' });
    const [vw, vh] = fitWithin(3136, 1600, DESKTOP_MAX_SIDE, DESKTOP_MAX_PIXELS);
    assert.deepEqual([vw, vh], [1501, 765]);
    const k = vw / 3136;
    const ky = vh / 1600;
    assert.equal(list.content, `The screen, as you see it in screenshots: ${vw}x${vh} pixels; positions are in these pixels.\nWindows, bottom to top:\n- window 1 "w1" (org.t): at ${Math.round(100 * k)}, ${Math.round(200 * ky)}, ${Math.round(400 * k)}x${Math.round(300 * ky)}, has the keyboard`);
    await runTool(kit, 'desktop_input', { actions: [{ type: 'click', x: 100, y: 50 }] });
    const ev = sent[0].events[0] as { x: number; y: number };
    // The middle of the picture's pixel (100, 50), in output pixels.
    assert.ok(Math.abs(ev.x - 100.5 / k) < 0.01 && Math.abs(ev.y - (50.5 * 1600) / vh) < 0.01, JSON.stringify(ev));
    assert.deepEqual(sent[0].options, { source: 'agent', output: { width: 3136, height: 1600, scale: 2 } });
    const shot = await runTool(kit, 'desktop_look', { action: 'screenshot' });
    assert.deepEqual([shot.images![0].width, shot.images![0].height, shot.images![0].detail], [vw, vh, 'original']);
    // A window's own picture: its pixels, from its corner wherever it is now.
    await runTool(kit, 'desktop_look', { action: 'screenshot', window: 1 });
    await runTool(kit, 'desktop_input', { window: 1, actions: [{ type: 'click', x: 0, y: 0 }] });
    assert.deepEqual(sent[1].events[0], { type: 'pointer', x: 100.5, y: 200.5 });
    assert.deepEqual(sent[1].options, { source: 'agent' });
  });

  it('asks the model to look first, and to look again once the output changed (ESTALE): nothing is done', async () => {
    const { ops, sent, state } = fakeDisplay({ width: 1280, height: 800, scale: 1 });
    const kit = new FakeKit(ops);
    assert.match((await runTool(kit, 'desktop_input', { actions: [{ type: 'click', x: 1, y: 1 }] })).content, /^Error: look first/);
    // Keys need no place.
    assert.equal((await runTool(kit, 'desktop_input', { actions: [{ type: 'key', keys: 'Return' }] })).isError, false);
    await runTool(kit, 'desktop_look', { action: 'screenshot' });
    state.output = { width: 1600, height: 900, scale: 1.25 };
    const r = await runTool(kit, 'desktop_input', { actions: [{ type: 'click', x: 10, y: 10 }, { type: 'type', text: 'x' }] });
    assert.equal(r.isError, true);
    assert.match(r.content, /^The screen changed since you last looked \(its size or scale\): your positions no longer fit it\. Actions 1 to 2 were not done\. Take a new screenshot/);
    assert.equal(sent.length, 1, 'only the Return');
    assert.match((await runTool(kit, 'desktop_input', { actions: [{ type: 'click', x: 1, y: 1 }] })).content, /^Error: look first/, 'the old picture is forgotten');
  });

  it('tells the model why its input was not done when the user comes first, and what to do', async () => {
    const { ops, state, sent } = fakeDisplay({ width: 1280, height: 800, scale: 1 });
    const kit = new FakeKit(ops);
    await runTool(kit, 'desktop_look', { action: 'windows' });
    state.refuse = new H5BoxError('the user holds a key or button on the screen', 16);
    const held = await runTool(kit, 'desktop_input', { actions: [{ type: 'move', x: 1, y: 1 }] });
    assert.deepEqual(held, { content: 'The user is using the desktop (they are holding a key or button): what they do comes first. Action 1 was not done. Wait, then take a screenshot (things may have changed) before you try again; if they keep using it, ask them.', isError: true });
    state.refuse = new H5BoxError('the user is using the screen: an agent\'s input waits until 2000 ms after their last (1234 ms more)', 16);
    assert.match((await runTool(kit, 'desktop_input', { actions: [{ type: 'key', keys: 'a' }, { type: 'key', keys: 'b' }] })).content, /they used it just now; wait at least 1\.3 s\): what they do comes first\. Actions 1 to 2 were not done\./);
    // A drag: pressed, then the user takes over.
    let n = 0;
    const input = ops.input;
    ops.input = async (events, options) => {
      if (++n === 3) throw new H5BoxError('released', 125);
      return input(events, options);
    };
    const drag = await runTool(kit, 'desktop_input', { actions: [{ type: 'click', x: 5, y: 5 }, { type: 'drag', x: 10, y: 10, to_x: 50, to_y: 50 }] });
    assert.match(drag.content, /^Done: clicked at 5, 5\.\nThe user took over the desktop while you held keys or buttons down \(during drag\): they were released for you\. Action 2 was not done\./);
    assert.equal(sent.length, 2, "the click and the drag's press");
  });

  it('lists the programs the launcher would, and launches one by its id: the window it opened, or why not', async () => {
    const { ops, state } = fakeDisplay();
    const kit = new FakeKit(ops);
    const list = await runTool(kit, 'desktop_look', { action: 'apps' });
    assert.deepEqual(list.content.split('\n'), [
      'Programs (2), by id: start one with desktop_manage, action launch.',
      '- "foot.desktop": "Foot" ("Terminal"), "A \\"fast\\" terminal"',
      '- "top.desktop": "top", runs in a terminal',
    ]);
    const r = await runTool(kit, 'desktop_manage', { action: 'launch', app: 'foot.desktop' });
    assert.equal(r.isError, false, r.content);
    assert.match(r.content, /^Launched "foot\.desktop"\.\nNew: window 7 "foot" \(foot\): /);
    assert.deepEqual(state.launched, ['foot.desktop agent'], "the agent's launch");
    // No window in time: said, not an error (it may come later).
    const late = await runTool(kit, 'desktop_manage', { action: 'launch', app: 'top.desktop', timeout_ms: 0 });
    assert.deepEqual([late.isError, late.content], [false, 'Launched "top.desktop": no window appeared within 0 s (it may still be starting, or it quit). Wait for one (desktop_look, action wait) or list the windows.']);
    const none = await runTool(kit, 'desktop_manage', { action: 'launch', app: 'nothing.desktop' });
    assert.deepEqual([none.isError, none.content], [true, 'Error: launch "nothing.desktop": no application nothing.desktop (list the programs: desktop_look, action apps)']);
    assert.match((await runTool(kit, 'desktop_manage', { action: 'launch' })).content, /app/);
    // Files for its %f or %F: absolute paths, handed on as they are; else nothing is started.
    assert.equal((await runTool(kit, 'desktop_manage', { action: 'launch', app: 'top.desktop', files: ['/root/a b.txt'], timeout_ms: 0 })).isError, false);
    assert.equal(state.launched.at(-1), 'top.desktop agent ["/root/a b.txt"]');
    for (const files of ['/root/a.txt', ['a.txt'], [1]]) {
      const bad = await runTool(kit, 'desktop_manage', { action: 'launch', app: 'top.desktop', files });
      assert.deepEqual([bad.isError, bad.content], [true, 'Error: files must be a list of absolute paths in the sandbox, such as ["/root/report.docx"]'], JSON.stringify(files));
    }
    assert.equal(state.launched.length, 3);
    state.apps = [];
    assert.match((await runTool(kit, 'desktop_look', { action: 'apps' })).content, /^The sandbox lists no programs: start one with desktop_manage, action run/);
  });

  it("runs a command line with the display's variables and the desktop's LANG where it has one, as launch gives programs (docs/desktop.md 环境)", async () => {
    const { ops } = fakeDisplay();
    for (const lang of [undefined, 'zh_CN.UTF-8']) {
      const kit = new FakeKit({ ...ops, info: async () => ({ ...(await ops.info()), ...(lang && { lang }) }) });
      const env: Record<string, string>[] = [];
      Object.assign(kit.jobs as object, {
        start: async (_: string, o: { env: Record<string, string> }) => (env.push(o.env), { id: 1 }),
        read: async () => ({ running: false, exitCode: 0, signal: null, stdout: '', stderr: '' }),
      });
      assert.equal((await runTool(kit, 'desktop_manage', { action: 'run', command: 'true' })).content, '"true" ended (exit code 0) without showing a window.');
      assert.deepEqual(env, [{ XDG_RUNTIME_DIR: '/run/user/0', WAYLAND_DISPLAY: 'wayland-0', ...(lang && { LANG: lang }) }], String(lang));
    }
  });

  it("says when the program it started opened without the keyboard, and why: the user is using the desktop (docs/display.md)", async () => {
    const { ops, state } = fakeDisplay();
    const kit = new FakeKit(ops);
    state.who = 'user';
    const r = await runTool(kit, 'desktop_manage', { action: 'launch', app: 'foot.desktop' });
    assert.deepEqual(r.content.split('\n').slice(2), [
      'It does not have the keyboard: the user is using the desktop, so it opened under the window they are in, which keeps the keyboard (what they type stays theirs). Before you type into it, activate it (desktop_manage, action activate, window 7): while they keep using the desktop that is refused and says how long to wait; if they go on, ask them.',
    ]);
    // Not the user's doing (they are not there): only that it has not.
    state.who = null;
    state.windows.pop();
    assert.equal((await runTool(kit, 'desktop_manage', { action: 'launch', app: 'foot.desktop' })).content.split('\n')[2], 'It does not have the keyboard: activate it (desktop_manage, action activate, window 7) before you type into it.');
    // With it: nothing more said.
    state.windows.pop();
    const launch = ops.launch;
    ops.launch = async (id, options) => {
      const pid = await launch(id, options);
      state.windows.at(-1)!.focused = true;
      return pid;
    };
    assert.equal((await runTool(kit, 'desktop_manage', { action: 'launch', app: 'foot.desktop' })).content.split('\n').length, 2);
  });

  it('tiles a window to the left or right half of the screen (tile_left, tile_right: its state tiled-left, tiled-right), as the agent', async () => {
    const { ops } = fakeDisplay();
    const asked: unknown[] = [];
    const kit = new FakeKit({ ...ops, update: async (id, change, options) => void asked.push([id, change, options.source]) });
    for (const action of ['tile_left', 'tile_right']) assert.equal((await runTool(kit, 'desktop_manage', { action, window: 1 })).content.split('\n')[0], `Window 1: ${action}.`);
    assert.deepEqual(asked, [[1, { state: 'tiled-left' }, 'agent'], [1, { state: 'tiled-right' }, 'agent']]);
  });

  it('says so when a window cannot be tiled (a fixed size, too wide or narrow for a half, a file chooser): the display refuses it', async () => {
    const { ops } = fakeDisplay();
    const kit = new FakeKit({ ...ops, update: async () => { throw new H5BoxError('EOPNOTSUPP: window 1 cannot be tiled', 95); } });
    const out = await runTool(kit, 'desktop_manage', { action: 'tile_left', window: 1 });
    assert.deepEqual([out.isError, out.content], [true, 'Window 1 cannot be tiled to a half (its size is fixed or does not fit half the screen, or it is a file chooser). The window was not changed (tile_left).']);
  });

  it('quotes an app id that is not a plain name, as it quotes titles: neither can pass for a line of the list', async () => {
    const { ops, state } = fakeDisplay();
    state.windows.push(win(9, { title: 'a"\n- window 1', appId: 'x)\n- window 2 "ok" (y' }));
    const list = await runTool(new FakeKit(ops), 'desktop_look', { action: 'windows' });
    assert.match(list.content, /\n- window 9 "a\\"\\n- window 1" \("x\)\\n- window 2 \\"ok\\" \(y"\): at /);
    assert.equal(list.content.split('\n').filter((l) => l.startsWith('- ')).length, state.windows.length);
  });

  it('copes with a web window (docs/desktop.md): no process, no app id; listed as such, its picture not to be had', async () => {
    const { ops, state } = fakeDisplay();
    state.windows.push(Object.assign(win(8, { title: 'Docs', appId: '', pid: 0, app: 'docs' }), { kind: 'web' as const }));
    const kit = new FakeKit(ops);
    const list = await runTool(kit, 'desktop_look', { action: 'windows' });
    assert.match(list.content, /\n- web window 8 "Docs": at \d+, \d+, \d+x\d+$/);
    const shot = await runTool(kit, 'desktop_look', { action: 'screenshot', window: 8 });
    assert.deepEqual([shot.isError, shot.content], [true, 'Error: the screenshot of window 8: window 8 is a web window: its content is not in pictures']);
  });

  it("lists a file window of the desktop's own as the built-in File Explorer, with the directory it shows (its picture is a blank block); the tools' description says so", async () => {
    const { ops, state } = fakeDisplay();
    state.windows.push(Object.assign(win(8, { title: 'Desktop', appId: '', pid: 0, focused: true }), { kind: 'files' as const, path: '/root/Desk"top' }));
    const list = await runTool(new FakeKit(ops), 'desktop_look', { action: 'windows' });
    assert.match(list.content, /\n- File Explorer window 8 "Desktop" \(the desktop's built-in File Explorer, showing "\/root\/Desk\\"top"; a blank block in screenshots\): at \d+, \d+, \d+x\d+, has the keyboard$/);
    assert.equal(list.content.split('\n').filter((l) => l.startsWith('- ')).length, state.windows.length);
    // On This PC (path ''): said so, not an empty path.
    state.windows.push(Object.assign(win(9, { title: 'This PC', appId: '', pid: 0, focused: false }), { kind: 'files' as const, path: '' }));
    const pc = await runTool(new FakeKit(ops), 'desktop_look', { action: 'windows' });
    assert.match(pc.content, /\n- File Explorer window 9 "This PC" \(the desktop's built-in File Explorer, showing This PC, an overview of the box's storage; a blank block in screenshots\)/);
    assert.match(DESKTOP_TOOLS.find((t) => t.name === 'desktop_look')!.description, /built-in File Explorer .*blank block in screenshots.*use the file tools/);
  });

  it("lists the desktop's task manager as the built-in Task Manager, which is the user's (its picture is a blank block)", async () => {
    const { ops, state } = fakeDisplay();
    state.windows.push(Object.assign(win(9, { title: 'Task Manager', appId: '', pid: 0, focused: false }), { kind: 'tasks' as const }));
    const list = await runTool(new FakeKit(ops), 'desktop_look', { action: 'windows' });
    assert.match(list.content, /\n- Task Manager window 9 "Task Manager" \(the desktop's built-in Task Manager, for the user: it lists the box's processes; a blank block in screenshots\): at \d+, \d+, \d+x\d+$/);
  });

  it("lists the desktop's notepad as the built-in Notepad, the user's, with its file (its picture is a blank block)", async () => {
    const { ops, state } = fakeDisplay();
    state.windows.push(Object.assign(win(9, { title: '● a.txt - Notepad', appId: '', pid: 0, focused: false }), { kind: 'notepad' as const, path: '/root/a.txt' }));
    const list = await runTool(new FakeKit(ops), 'desktop_look', { action: 'windows' });
    assert.match(list.content, /\n- Notepad window 9 "● a.txt - Notepad" \(the desktop's built-in Notepad, for the user, editing "\/root\/a.txt"; what it shows may not be saved yet; a blank block in screenshots\): at \d+, \d+, \d+x\d+$/);
    assert.match(DESKTOP_TOOLS.find((t) => t.name === 'desktop_look')!.description, /File Explorer or Task Manager or Notepad/);
  });

  it("lists the desktop's file chooser as the built-in one, the user's (its picture is a blank block)", async () => {
    const { ops, state } = fakeDisplay();
    state.windows.push(Object.assign(win(9, { title: 'Open', appId: '', pid: 0, focused: true }), { kind: 'picker' as const }));
    const list = await runTool(new FakeKit(ops), 'desktop_look', { action: 'windows' });
    assert.match(list.content, /\n- File chooser window 9 "Open" \(the desktop's built-in file chooser, for the user: it asks which files to open or where to save; a blank block in screenshots\): at \d+, \d+, \d+x\d+, has the keyboard$/);
  });

  it('knows keys by the names models write them', () => {
    assert.deepEqual(keyCodes('ctrl+shift+t'), ['ControlLeft', 'ShiftLeft', 'KeyT']);
    assert.deepEqual(keyCodes('Return'), ['Enter']);
    assert.deepEqual(keyCodes('alt+Tab'), ['AltLeft', 'Tab']);
    assert.deepEqual(keyCodes(['CTRL', 'A']), ['ControlLeft', 'KeyA']);
    assert.deepEqual(keyCodes('super'), ['MetaLeft']);
    assert.deepEqual(keyCodes('Page_Down'), ['PageDown']);
    assert.deepEqual(keyCodes('ctrl++'), ['ControlLeft', 'ShiftLeft', 'Equal']);
    assert.deepEqual(keyCodes('ctrl+plus'), ['ControlLeft', 'ShiftLeft', 'Equal']);
    assert.deepEqual(keyCodes('F11'), ['F11']);
    assert.deepEqual(keyCodes('KeyQ'), ['KeyQ']);
    assert.throws(() => keyCodes('ctrl+'), /no keys/);
    assert.throws(() => keyCodes('hyper'), /no key "hyper"/);
  });

  it('runs Claude\'s computer use toolset: members on the desktop, the toolset echoed, a batch halted at the first failure', async () => {
    const { ops, sent, state } = fakeDisplay({ width: 1280, height: 800, scale: 1 });
    const kit = new FakeKit(ops);
    const tools = claudeTools({ desktop: kit, computer: true });
    assert.deepEqual(tools.at(-1), CLAUDE_COMPUTER_TOOLSET);
    assert.deepEqual(tools.filter((t) => typeof t.name === 'string' && t.name.startsWith('desktop_')).map((t) => t.name), ['desktop_look', 'desktop_manage']);
    const use = (id: string, name: string, input: object) => ({ type: 'tool_use', id, name, input, toolset_name: 'computer' });
    const turn = await runClaudeTools(kit, [
      use('a', 'screenshot', {}),
      use('b', 'left_click', { coordinate: [640, 60], text: 'shift' }),
      use('c', 'key', { text: 'ctrl+s', repeat: 2 }),
      use('d', 'scroll', { coordinate: [10, 10], scroll_direction: 'up', scroll_amount: 3 }),
      use('e', 'cursor_position', {}),
      { type: 'tool_use', id: 'f', name: 'bash', input: { command: 'ls' }, toolset_name: 'browser' },
    ]);
    assert.deepEqual(turn.results.map((r) => [r.tool_use_id, r.toolset_name, r.is_error ?? false]), [['a', 'computer', false], ['b', 'computer', false], ['c', 'computer', false], ['d', 'computer', false], ['e', 'computer', false]]);
    assert.deepEqual(turn.unhandled.map((u) => u.id), ['f'], 'another toolset is not ours, whatever its name');
    assert.equal((turn.results[0].content as { type: string }[])[1].type, 'image');
    assert.equal(turn.results[4].content, 'X=10, Y=10');
    assert.deepEqual(sent[0].events, [{ type: 'pointer', x: 640.5, y: 60.5 }, { type: 'key', key: 'ShiftLeft', pressed: true }, { type: 'button', button: 'left', pressed: true }, { type: 'button', button: 'left', pressed: false }, { type: 'key', key: 'ShiftLeft', pressed: false }]);
    assert.equal(sent[1].events.length, 8, 'ctrl+s twice');
    assert.deepEqual(sent[2].events.at(-1), { type: 'scroll', dx: 0, dy: -3 });
    state.refuse = new H5BoxError('the user holds a key or button on the screen', 16);
    const halted = await runClaudeTools(kit, [use('g', 'type', { text: 'a' }), use('h', 'key', { text: 'Return' }), use('i', 'screenshot', {})]);
    assert.deepEqual(halted.results.map((r) => [r.is_error ?? false, typeof r.content === 'string' ? r.content.slice(0, 20) : 'image']), [[true, 'The user is using th'], [true, CLAUDE_COMPUTER_HALT.slice(0, 20)], [true, CLAUDE_COMPUTER_HALT.slice(0, 20)]]);
    assert.equal(halted.results[1].content, CLAUDE_COMPUTER_HALT);
  });

  it('runs OpenAI\'s computer_call: its actions in order, the screenshot after them as the output; leaves one with safety checks', async () => {
    const { ops, sent } = fakeDisplay({ width: 1280, height: 800, scale: 1 });
    const kit = new FakeKit(ops);
    const first = await runOpenAIToolCalls(kit, [{ type: 'computer_call', call_id: 'c1', actions: [{ type: 'screenshot' }] }] as never);
    const out = first.items[0] as { type: string; call_id: string; output: { type: string; image_url: string; detail: string } };
    assert.deepEqual([out.type, out.call_id, out.output.type, out.output.detail, out.output.image_url.slice(0, 22)], ['computer_call_output', 'c1', 'computer_screenshot', 'original', 'data:image/png;base64,']);
    assert.equal(first.notes, undefined);
    const second = await runOpenAIToolCalls(kit, [
      {
        type: 'computer_call',
        call_id: 'c2',
        actions: [
          { type: 'click', button: 'wheel', x: 405, y: 157 },
          { type: 'type', text: 'penguin' },
          { type: 'keypress', keys: ['CTRL', 'A'] },
          { type: 'scroll', x: 1, y: 1, scroll_x: 0, scroll_y: 250 },
          { type: 'drag', path: [{ x: 1, y: 1 }, { x: 5, y: 5 }, { x: 9, y: 9 }] },
        ],
      },
      { type: 'computer_call', call_id: 'c3', actions: [{ type: 'click', x: 1, y: 1 }], pending_safety_checks: [{ id: 's1', code: 'malicious_instructions' }] },
    ] as never);
    assert.deepEqual(second.items.map((i) => (i as { call_id: string }).call_id), ['c2']);
    assert.deepEqual(second.unhandled.map((i) => (i as unknown as { call_id: string }).call_id), ['c3']);
    assert.match(second.notes![0].text, /^Done: clicked middle at 405, 157; typed 7 character\(s\); pressed CTRL\+A; scrolled 3 down at 1, 1; dragged from 1, 1 to 9, 9\./);
    assert.deepEqual(sent[0].events.slice(1), [{ type: 'button', button: 'middle', pressed: true }, { type: 'button', button: 'middle', pressed: false }]);
    // The desktop tools as functions get their pictures with detail "original".
    const f = functionCallOutput('x', await runTool(kit, 'desktop_look', { action: 'screenshot' })) as { output: { type: string; detail?: string }[] };
    assert.equal(f.output[1].detail, 'original');
    // An older call's single action; checks the user confirmed, echoed.
    const older = await runComputerCall(kit, { type: 'computer_call', call_id: 'c4', action: { type: 'move', x: 7, y: 8 } }, { acknowledged: [{ id: 's1', code: 'malicious_instructions' }] });
    assert.deepEqual(sent.at(-1)!.events, [{ type: 'pointer', x: 7.5, y: 8.5 }]);
    assert.deepEqual(older.output.acknowledged_safety_checks, [{ id: 's1', code: 'malicious_instructions' }]);
    assert.match(older.note, /^Done: moved the pointer at 7, 8\./);
  });

  it('runs the toolset\'s zoom, hold_key and wait: a closer look in the screen\'s positions, keys held and let go, a pause', async () => {
    const { ops, sent } = fakeDisplay({ width: 3136, height: 1600, scale: 2 });
    const captured: unknown[] = [];
    const capture = ops.capture;
    ops.capture = (o) => (captured.push(o.region), capture(o));
    const kit = new FakeKit(ops);
    const use = (id: string, name: string, input: object) => ({ type: 'tool_use', id, name, input, toolset_name: 'computer' });
    const [vw, vh] = fitWithin(3136, 1600, DESKTOP_MAX_SIDE, DESKTOP_MAX_PIXELS);
    const r = await runClaudeTools(kit, [use('a', 'screenshot', {}), use('b', 'zoom', { region: [100, 50, 400, 200] }), use('c', 'hold_key', { text: 'shift', duration: 0.02 }), use('d', 'wait', { duration: 0.01 })]);
    // The region in output pixels: the picture's pixels over its scale.
    assert.deepEqual(captured, [undefined, { x: Math.floor((100 * 3136) / vw), y: Math.floor((50 * 1600) / vh), width: Math.ceil((300 * 3136) / vw), height: Math.ceil((150 * 1600) / vh) }]);
    const zoom = r.results[1].content as { type: string; text?: string }[];
    assert.deepEqual([zoom[0].text?.startsWith(`A closer look at the region 100, 50, 400, 200 of the screen`), zoom[1].type], [true, 'image']);
    assert.match(zoom[0].text!, new RegExp(`Positions stay those of the screen's screenshot \\(${vw}x${vh}\\)`));
    assert.deepEqual([r.results[2].content, r.results[3].content], ['Held shift for 0.02 s.', 'Waited 0.01 s.']);
    assert.deepEqual(sent.map((s) => s.events), [[{ type: 'key', key: 'ShiftLeft', pressed: true }], [{ type: 'key', key: 'ShiftLeft', pressed: false }]]);
    // The user takes over while the key is held: released for the agent, said so.
    let n = 0;
    const input = ops.input;
    ops.input = async (events, options) => {
      if (++n === 2) throw new H5BoxError('released', 125);
      return input(events, options);
    };
    const taken = await runClaudeTools(kit, [use('e', 'hold_key', { text: 'ctrl+a', duration: 0.01 }), use('f', 'key', { text: 'b' })]);
    assert.deepEqual(taken.results.map((x) => [x.is_error, typeof x.content === 'string' ? x.content : '']), [
      [true, 'The user took over the desktop while you held ctrl+a: it was released for you before the 0.01 s were up. Take a screenshot before you go on.'],
      [true, CLAUDE_COMPUTER_HALT],
    ]);
  });

  it('syncs each action but the last with the next one in one desktop_input call', async () => {
    const { ops, sent } = fakeDisplay({ width: 1280, height: 800, scale: 1 });
    const kit = new FakeKit(ops);
    await runTool(kit, 'desktop_look', { action: 'windows' });

    const r1 = await runTool(kit, 'desktop_input', { actions: [{ type: 'key', keys: 'ctrl+a' }, { type: 'type', text: '报表.xlsx' }] });
    assert.equal(r1.isError, false, r1.content);
    assert.deepEqual(sent.map((s) => s.options.sync ?? false), [true, false]);
    assert.deepEqual(sent[1].events, [{ type: 'text', text: '报表.xlsx' }]);

    // No sync on move, before explicit wait, or on a single/last action.
    sent.length = 0;
    const r3 = await runTool(kit, 'desktop_input', {
      actions: [{ type: 'move', x: 10, y: 10 }, { type: 'key', keys: 'a' }, { type: 'wait', ms: 0 }, { type: 'key', keys: 'b' }],
    });
    assert.equal(r3.isError, false, r3.content);
    assert.deepEqual(sent.map((s) => s.options.sync ?? false), [false, false, false]);
  });

  it('splits multi-character printable ASCII type into a synced first character followed by the rest', async () => {
    const { ops, sent } = fakeDisplay({ width: 1280, height: 800, scale: 1 });
    const kit = new FakeKit(ops);
    await runTool(kit, 'desktop_look', { action: 'windows' });

    // Standalone multi-char ASCII type: first char synced, rest unsynced.
    const r1 = await runTool(kit, 'desktop_input', { actions: [{ type: 'type', x: 10, y: 20, text: 'Total' }] });
    assert.equal(r1.isError, false, r1.content);
    assert.match(r1.content, /^Done: typed 5 character\(s\)\./);
    assert.deepEqual(sent.map((s) => [s.events, s.options.sync ?? false]), [
      [[{ type: 'pointer', x: 10.5, y: 20.5 }, { type: 'text', text: 'T' }], true],
      [[{ type: 'text', text: 'otal' }], false],
    ]);

    // Multi-char ASCII type followed by Return: both halves synced, Return unsynced.
    sent.length = 0;
    const r2 = await runTool(kit, 'desktop_input', { actions: [{ type: 'type', text: '=B2*C2' }, { type: 'key', keys: 'Return' }] });
    assert.equal(r2.isError, false, r2.content);
    assert.deepEqual(sent.map((s) => [s.events, s.options.sync ?? false]), [
      [[{ type: 'text', text: '=' }], true],
      [[{ type: 'text', text: 'B2*C2' }], true],
      [[{ type: 'key', key: 'Enter', pressed: true }, { type: 'key', key: 'Enter', pressed: false }], false],
    ]);

    // Single-char ASCII and non-ASCII stay in one batch.
    sent.length = 0;
    await runTool(kit, 'desktop_input', { actions: [{ type: 'type', text: 'x' }] });
    await runTool(kit, 'desktop_input', { actions: [{ type: 'type', text: '合计' }] });
    assert.deepEqual(sent.map((s) => [s.events, s.options.sync ?? false]), [
      [[{ type: 'text', text: 'x' }], false],
      [[{ type: 'text', text: '合计' }], false],
    ]);
  });

  it('does not wait SETTLE_MS when refused by arbiter or no input is sent, caps non-screen-changing actions, and keeps normal settle wait', async () => {
    const { ops, state } = fakeDisplay({ width: 1280, height: 800, scale: 1 });
    const waits: number[] = [];
    ops.wait = async (until, m, ms) => {
      waits.push(ms);
      if (ms > 0) await new Promise((r) => setTimeout(r, ms));
      const met = until === 'appears' && state.windows.some((w) => !m.except?.includes(w.id));
      return { met, windows: state.windows.map((w) => ({ ...w })), ms };
    };
    const kit = new FakeKit(ops);
    await runTool(kit, 'desktop_look', { action: 'windows' });

    // Refused with EBUSY (holding): skips SETTLE_MS wait completely.
    waits.length = 0;
    state.refuse = new H5BoxError('the user holds a key or button on the screen', 16);
    const t0 = performance.now();
    const ebusy = await runTool(kit, 'desktop_input', { actions: [{ type: 'key', keys: 'a' }] });
    assert.equal(ebusy.isError, true);
    assert.deepEqual(waits, [], 'EBUSY must not call display.wait');
    assert.ok(performance.now() - t0 < 100, `EBUSY took too long: ${performance.now() - t0}ms`);

    // Refused with ECANCELED on first action: skips SETTLE_MS wait completely.
    waits.length = 0;
    state.refuse = new H5BoxError('released', 125);
    const t1 = performance.now();
    const ecanceled = await runTool(kit, 'desktop_input', { actions: [{ type: 'mouse_up' }] });
    assert.equal(ecanceled.isError, true);
    assert.doesNotMatch(ecanceled.content, /\[PAUSED_BY_USER\]/);
    assert.match(ecanceled.content, /The user took over the desktop while you held keys or buttons down/);
    assert.deepEqual(waits, [], 'ECANCELED must not call display.wait');
    assert.ok(performance.now() - t1 < 100, `ECANCELED took too long: ${performance.now() - t1}ms`);

    // Refused with sticky-pause ECANCELED: translates to [PAUSED_BY_USER] in < 20 ms without waiting SETTLE_MS.
    waits.length = 0;
    state.refuse = new H5BoxError('agent control is paused by the user: wait until resumed', 125);
    const tPause = performance.now();
    const paused = await runTool(kit, 'desktop_input', { actions: [{ type: 'key', keys: 'a' }] });
    const pauseMs = performance.now() - tPause;
    assert.equal(paused.isError, true);
    assert.match(paused.content, /^\[PAUSED_BY_USER\] The user paused agent control: wait until resumed before taking further desktop actions\./);
    assert.deepEqual(waits, [], 'paused ECANCELED must not call display.wait');
    assert.ok(pauseMs < 20, `paused ECANCELED took too long: ${pauseMs.toFixed(1)}ms`);

    // Refused with ECANCELED mid-batch after an earlier action succeeded: skips SETTLE_MS wait too.
    waits.length = 0;
    const origInput = ops.input;
    let calls = 0;
    ops.input = async (events, options) => {
      if (++calls === 2) throw new H5BoxError('released', 125);
      return origInput(events, options);
    };
    const t2 = performance.now();
    const mid = await runTool(kit, 'desktop_input', { actions: [{ type: 'key', keys: 'a' }, { type: 'key', keys: 'b' }] });
    ops.input = origInput;
    assert.equal(mid.isError, true);
    assert.deepEqual(waits, [], 'mid-batch ECANCELED must not call display.wait');
    assert.ok(performance.now() - t2 < 100, `mid-batch ECANCELED took too long: ${performance.now() - t2}ms`);

    // No-input actions (move without coords, wait): skip SETTLE_MS wait completely.
    waits.length = 0;
    const t3 = performance.now();
    const noopMove = await runTool(kit, 'desktop_input', { actions: [{ type: 'move' }] });
    const waitZero = await runTool(kit, 'desktop_input', { actions: [{ type: 'wait', ms: 0 }] });
    assert.equal(noopMove.isError, false);
    assert.equal(waitZero.isError, false);
    assert.deepEqual(waits, [], 'no-input actions must not call display.wait');
    assert.ok(performance.now() - t3 < 100, `no-input actions took too long: ${performance.now() - t3}ms`);

    // Pointer-only move uses a short settle cap (< 300 ms).
    waits.length = 0;
    const moved = await runTool(kit, 'desktop_input', { actions: [{ type: 'move', x: 10, y: 10 }] });
    assert.equal(moved.isError, false);
    assert.equal(waits.length, 1);
    assert.ok(waits[0] > 0 && waits[0] < 300, `pointer move settle cap should be short, got ${waits[0]}`);

    // desktop_manage activate on an already-focused topmost window does not wait SETTLE_MS.
    waits.length = 0;
    const t4 = performance.now();
    const actFocused = await runTool(kit, 'desktop_manage', { action: 'activate', window: 1 });
    assert.equal(actFocused.isError, false);
    assert.deepEqual(waits, [], 'activate on already-focused topmost window must not wait');
    assert.ok(performance.now() - t4 < 100);

    // desktop_manage activate on an unfocused window uses at most a short cap (< 300 ms).
    state.windows.push(win(2, { focused: false }));
    waits.length = 0;
    const actUnfocused = await runTool(kit, 'desktop_manage', { action: 'activate', window: 2 });
    assert.equal(actUnfocused.isError, false);
    assert.equal(waits.length, 1);
    assert.ok(waits[0] > 0 && waits[0] < 300, `activate settle cap should be short, got ${waits[0]}`);

    // Normal input retains the 300 ms settle wait semantics.
    waits.length = 0;
    const normal = await runTool(kit, 'desktop_input', { actions: [{ type: 'key', keys: 'a' }] });
    assert.equal(normal.isError, false);
    assert.deepEqual(waits, [300], 'normal input retains SETTLE_MS wait');
  });
});
