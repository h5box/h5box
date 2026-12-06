// The desktop tools (src/agent/desktop.ts, docs/agent.md 桌面工具) in a box under Node, on the Python client of the
// display's tests (display-cases.ts): offered only when asked for; a shell that came before the display, and a
// program started with run that still finds it; the list, a screenshot and the input it sees; waits; window
// operations; the clipboard; positions that no longer fit; the programs the box has, one launched by its id; the audit
// record; and the same, word for word, across a connection, where the page must allow the desktop.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { runClaudeTools } from '../../src/agent/claude.ts';
import { createMcpServer } from '../../src/agent/mcp.ts';
import { runOpenAIToolCalls } from '../../src/agent/openai.ts';
import { bootH5Box, mountImage, type DisplayOperator, type H5Box } from '../../src/node/index.ts';
import { DESKTOP_TOOLS, genericTools, runTool } from '../../src/agent/generic.ts';
import { AgentToolkit, type Toolkit, type ToolOutput } from '../../src/agent/toolkit.ts';
import { ToolkitHub } from '../../src/agent/remote/client.ts';
import { serveToolkit } from '../../src/agent/remote/serve.ts';
import { memoryTransports } from '../../src/agent/remote/transport.ts';
import { imageInfo } from '../../src/agent/image.ts';
import { decodePng, WAYLAND_CLIENT_PY } from './display-cases.ts';
import { APPS_DIR, hasApp, rootfsImage } from './helpers.ts';

const ready = hasApp('python3') && existsSync(join(APPS_DIR, 'python3-lib.tar.gz'));

async function bootBox(): Promise<H5Box> {
  const { box, kernel } = bootH5Box({ audit: true });
  await mountImage(kernel, await rootfsImage());
  await box.writeFile('/tmp/wl.py', WAYLAND_CLIENT_PY);
  return box;
}

/** What a job printed so far, waited for until it matches. */
async function printed(kit: Toolkit, job: number, pattern: RegExp, seen: { text: string }, ms = 20000): Promise<string> {
  const end = performance.now() + ms;
  for (;;) {
    const r = await kit.jobs.read(job);
    seen.text += r.stdout + r.stderr;
    if (pattern.test(seen.text)) return seen.text;
    if (performance.now() > end) throw new Error(`timed out waiting for ${pattern}; the program printed:\n${seen.text}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const look = (kit: Toolkit, args: object) => runTool(kit, 'desktop_look', args);
const input = (kit: Toolkit, args: object) => runTool(kit, 'desktop_input', args);
const manage = (kit: Toolkit, args: object) => runTool(kit, 'desktop_manage', args);

describe('agent: the desktop tools', { skip: !ready && 'needs python3 and python3-lib.tar.gz in demo/apps' }, () => {
  let box: H5Box;
  let kit: AgentToolkit;
  before(async () => {
    box = await bootBox();
    kit = new AgentToolkit(box, { desktop: true, cwd: '/root' });
  });
  after(async () => {
    await kit?.close();
    await box?.shutdown();
  });

  it('is offered only when asked for; before the display is on, says so', async () => {
    const plain = new AgentToolkit(box);
    assert.equal(plain.offersDesktop, false);
    assert.ok(!genericTools(plain).some((t) => t.name.startsWith('desktop_')));
    assert.deepEqual((await runTool(plain, 'desktop_look', { action: 'windows' })).content, 'Error: unknown tool desktop_look');
    assert.deepEqual(genericTools(kit).slice(-3).map((t) => t.name), DESKTOP_TOOLS.map((t) => t.name));
    // The shell starts before the display: it has none of its variables.
    assert.equal((await kit.bash('echo "[$WAYLAND_DISPLAY]"')).content, '[]');
    const off = await look(kit, { action: 'windows' });
    assert.deepEqual(off, { content: 'Error: the sandbox has no desktop on: the application around it has not turned its display on', isError: true });
    await box.display.enable();
  });

  let job = 0;
  const out = { text: '' };
  it('starts a program with run (with the display\'s variables, which the older shell lacks), and lists its window', async () => {
    const r = await manage(kit, { action: 'run', command: 'python3 /tmp/wl.py one org.test.one 200 100 ff00ff' });
    assert.equal(r.isError, false, r.content);
    assert.match(r.content, /^Started "python3 \/tmp\/wl.py one org.test.one 200 100 ff00ff" in the background \(job (\d+)\)\.\nNew: window 1 "one" \(org\.test\.one\): at 0, 0, 200x100, has the keyboard\.$/);
    job = Number(/job (\d+)/.exec(r.content)![1]);
    const list = await look(kit, { action: 'windows' });
    assert.equal(list.content, 'The screen, as you see it in screenshots: 1280x800 pixels; positions are in these pixels.\nWindows, bottom to top:\n- window 1 "one" (org.test.one): at 0, 0, 200x100, has the keyboard');
    const ended = await manage(kit, { action: 'run', command: 'exit 3' });
    assert.match(ended.content, /^"exit 3" ended \(exit code 3\) without showing a window\.$/);
    assert.equal(ended.isError, true);
  });

  it('gives a screenshot that fits the limits, with the windows; clicks and types where the model says', async () => {
    const shot = await look(kit, { action: 'screenshot' });
    assert.equal(shot.images?.length, 1);
    const info = imageInfo(shot.images![0].data)!;
    assert.deepEqual([info.mimeType, info.width, info.height], ['image/png', 1280, 800]);
    const img = decodePng(shot.images![0].data);
    assert.deepEqual([...img.rgba.subarray(0, 3)], [255, 0, 0], 'the window\'s red quadrant at the top left');
    assert.match(shot.content, /^A screenshot of the screen, 1280x800 pixels: x, y for desktop_input are pixels of it\. The windows' title bars are not in it\.\nWindows, bottom to top:\n- window 1 "one"/);
    // Who operates, as the embedder hears of it: the state when the first subscribes, then the agent and its pointer.
    const operators: DisplayOperator[] = [];
    const off = box.display.onOperator((o) => operators.push(o));
    const heard = async (what: string, ok: () => boolean) => {
      for (const end = performance.now() + 10000; !ok(); await new Promise((r) => setTimeout(r, 10))) if (performance.now() > end) throw new Error(`onOperator: ${what}: ${JSON.stringify(operators)}`);
    };
    await heard('the state at first', () => operators.length > 0);
    assert.deepEqual(operators[0], { who: null, pointer: null, holding: false, wait: 0 });
    const click = await input(kit, { actions: [{ type: 'click', x: 150, y: 75 }, { type: 'type', text: 'hi' }, { type: 'key', keys: 'ctrl+a' }] });
    assert.equal(click.content, 'Done: clicked at 150, 75; typed 2 character(s); pressed ctrl+a.\nNo window changed.');
    await heard('the agent', () => operators.some((o) => o.who === 'agent'));
    assert.deepEqual(operators.slice(1), [{ who: 'agent', pointer: { x: 150.5, y: 75.5 }, holding: false, wait: 0 }], 'once: the keys after the click change none of it');
    assert.deepEqual(await box.display.operator(), operators[1]);
    off();
    await printed(kit, job, /button 272 1\nbutton 272 0[\s\S]*key 35 1\nkey 35 0\nkey 23 1\nkey 23 0\nkey 29 1\nkey 30 1\nkey 30 0\nkey 29 0/, out);
    assert.match(out.text, /pointer motion 150\.5 75\.5/, 'the middle of the pixel');
    const scrolled = await input(kit, { actions: [{ type: 'scroll', x: 10, y: 10, dy: 2 }, { type: 'wait', ms: 10 }, { type: 'drag', x: 20, y: 20, to_x: 60, to_y: 40 }] });
    assert.equal(scrolled.content, 'Done: scrolled 2 down at 10, 10; waited 0.01 s; dragged from 20, 20 to 60, 40.\nNo window changed.');
    await printed(kit, job, /discrete 0 2[\s\S]*button 272 1\n(pointer motion [\d.]+ [\d.]+\n){5}button 272 0/, out);
  });

  it('refuses what does not fit: off the screen, a window\'s picture out of date, a key it does not know; nothing is done', async () => {
    assert.deepEqual(await input(kit, { actions: [{ type: 'click', x: 1280, y: 10 }] }), { content: 'Error: 1280, 10 is off the screen, which is 1280x800 pixels as you see it', isError: true });
    assert.deepEqual(await input(kit, { actions: [{ type: 'key', keys: 'ctrl+nope' }] }), { content: 'Error: no key "nope": use names such as Return, Tab, Escape, BackSpace, Delete, Up, F5, ctrl, shift, alt, super, or a letter, digit or sign', isError: true });
    assert.match((await input(kit, { window: 1, actions: [{ type: 'click', x: 1, y: 1 }] })).content, /^Error: take a screenshot of window 1 first/);
    const one = await look(kit, { action: 'screenshot', window: 1 });
    assert.equal(one.content, 'A screenshot of window 1 "one" alone, 200x100 pixels: give desktop_input window: 1, and x, y are pixels of this image.');
    const moved = await manage(kit, { action: 'move', window: 1, x: 300, y: 200 });
    assert.equal(moved.content, 'Window 1: move.\nChanged: window 1 "one" (org.test.one): at 300, 200, 200x100, has the keyboard.');
    // Moved, its picture still fits: the click goes where the window is now.
    const inside = await input(kit, { window: 1, actions: [{ type: 'click', x: 10, y: 10 }] });
    assert.equal(inside.content, 'Done: clicked at 10, 10.\nNo window changed.');
    await printed(kit, job, /pointer enter 10\.5 10\.5|pointer motion 10\.5 10\.5/, out);
    // Resized since its picture (a client that draws at the size asked of it): its positions may have moved, so no.
    const grown = await manage(kit, { action: 'run', command: 'python3 /tmp/wl.py three org.test.three 100 80 0000ff --resize' });
    const three = Number(/New: window (\d+) "three"/.exec(grown.content)?.[1]);
    assert.ok(three, grown.content);
    await look(kit, { action: 'screenshot', window: three });
    const resized = await manage(kit, { action: 'resize', window: three, width: 150, height: 120 });
    // Said if the client drew at the new size within the 0.3 s the result watches; under load it may draw later.
    assert.match(resized.content, new RegExp(`^Window ${three}: resize\\.\\n(Changed: window ${three} "three" \\(org\\.test\\.three\\): at \\d+, \\d+, 150x120|No window changed yet)`), resized.content);
    for (const end = performance.now() + 20000; !(await box.display.windows()).some((x) => x.id === three && x.width === 150 && x.height === 120); await new Promise((r) => setTimeout(r, 25))) {
      if (performance.now() > end) throw new Error(`window ${three} was not drawn at 150x120`);
    }
    const stale = await input(kit, { window: three, actions: [{ type: 'click', x: 5, y: 5 }] });
    assert.deepEqual(stale, { content: `window ${three} changed size since your screenshot of it: take a new one.`, isError: true });
    await manage(kit, { action: 'close', window: three });
    await look(kit, { action: 'wait', until: 'closes', window: three, timeout_ms: 20000 });
    const typed = await input(kit, { actions: [{ type: 'type', text: '中' }] });
    assert.equal(typed.content, 'The program with the keyboard takes no text from an input method, and the keyboard cannot type "中": only ASCII can be typed into it. Action 1 was not done.');
    assert.equal(typed.isError, true);
  });

  it('waits for a window to appear and to close, and closes one; the clipboard both ways', async () => {
    const started = manage(kit, { action: 'run', command: 'sleep 0.3; python3 /tmp/wl.py two org.test.two 64 64 00ff00' });
    const seen = await look(kit, { action: 'wait', until: 'appears', title: 'TWO', timeout_ms: 20000 });
    assert.match(seen.content, /^A window with "TWO" in its title appeared \(after [\d.]+ s\)\.\nWindows, bottom to top:\n- window 1 "one" .*\n(- .*\n)*- window (\d+) "two" \(org\.test\.two\): at \d+, \d+, 64x64, has the keyboard$/);
    const two = Number(/window (\d+) "two"/.exec(seen.content)![1]);
    assert.match((await started).content, new RegExp(`New: window ${two} "two"`));
    const none = await look(kit, { action: 'wait', until: 'appears', app_id: 'org.none', timeout_ms: 100 });
    assert.match(none.content, /^A window of org\.none did not appear within 0\.1 s\./);
    const closing = look(kit, { action: 'wait', until: 'closes', window: two, timeout_ms: 20000 });
    const closed = await manage(kit, { action: 'close', window: two });
    assert.match(closed.content, new RegExp(`^Asked window ${two} to close \\(its program may ask first, such as to save\\)\\.\\n(Closed: window ${two} "two"\\.|No window changed yet)`));
    assert.match((await closing).content, new RegExp(`^Window ${two} closed \\(after [\\d.]+ s\\)\\.`));
    assert.equal((await manage(kit, { action: 'write_clipboard', text: 'copied' })).content, 'The clipboard holds that text now (6 characters): paste it with ctrl+v (in a terminal such as foot, ctrl+shift+v).');
    assert.equal((await look(kit, { action: 'read_clipboard' })).content, "The clipboard's text (6 characters):\ncopied");
  });

  it('types Chinese where the program takes an input method\'s text; Claude\'s and OpenAI\'s computer tools reach a real client', async () => {
    const r = await manage(kit, { action: 'run', command: 'python3 /tmp/wl.py ime org.test.ime 120 80 00ffff --text-input' });
    const id = Number(/New: window (\d+) "ime"/.exec(r.content)?.[1]);
    assert.ok(id, r.content);
    const job = Number(/job (\d+)/.exec(r.content)![1]);
    const seen = { text: '' };
    await printed(kit, job, /ti enter/, seen);
    // The client enables its text input after it hears of the keyboard: until that reaches the display, the text is
    // refused whole (nothing typed), and the model is told why; it tries again, as a model would.
    let typed = await input(kit, { actions: [{ type: 'type', text: '中文' }] });
    for (const end = performance.now() + 20000; /takes no text from an input method/.test(typed.content) && performance.now() < end; ) {
      await new Promise((r) => setTimeout(r, 50));
      typed = await input(kit, { actions: [{ type: 'type', text: '中文' }] });
    }
    assert.equal(typed.content, 'Done: typed 2 character(s).\nNo window changed.');
    await printed(kit, job, /commit "中文"/, seen);
    // Claude's toolset: a screenshot and a click in one turn, at the window's corner.
    const w = (await box.display.windows()).find((x) => x.id === id)!;
    const claude = await runClaudeTools(kit, [
      { type: 'tool_use', id: 'c1', name: 'screenshot', input: {}, toolset_name: 'computer' },
      { type: 'tool_use', id: 'c2', name: 'left_click', input: { coordinate: [w.x + 10, w.y + 10] }, toolset_name: 'computer' },
    ] as never);
    assert.deepEqual(claude.results.map((x) => [x.toolset_name, x.is_error ?? false]), [['computer', false], ['computer', false]]);
    await printed(kit, job, /pointer (motion|enter) 10\.5 10\.5\nbutton 272 1\nbutton 272 0/, seen);
    // OpenAI's computer tool: a keypress, answered with a screenshot.
    const openai = await runOpenAIToolCalls(kit, [{ type: 'computer_call', call_id: 'o1', actions: [{ type: 'keypress', keys: ['B'] }] }] as never);
    const out = openai.items[0] as { type: string; output: { type: string } };
    assert.deepEqual([out.type, out.output.type], ['computer_call_output', 'computer_screenshot']);
    assert.match(openai.notes![0].text, /^Done: pressed B\./);
    await printed(kit, job, /key 48 1\nkey 48 0/, seen);
    await manage(kit, { action: 'close', window: id });
    await look(kit, { action: 'wait', until: 'closes', window: id, timeout_ms: 20000 });
  });

  it('lists the programs the box has and launches one by its id: its window, which the display knows as that program\'s', async () => {
    await box.writeFile('/usr/share/applications/org.test.Launched.desktop', '[Desktop Entry]\nType=Application\nName=Launched client\nComment=A window of the tests\nExec=python3 /tmp/wl.py launched org.test.launched 90 60 0000ff\n');
    const list = await look(kit, { action: 'apps' });
    assert.match(list.content, /^Programs \(\d+\), by id: start one with desktop_manage, action launch\.\n/);
    assert.match(list.content, /^- "org\.test\.Launched\.desktop": "Launched client", "A window of the tests"$/m);
    const r = await manage(kit, { action: 'launch', app: 'org.test.Launched.desktop', timeout_ms: 20000 });
    const id = Number(/^Launched "org\.test\.Launched\.desktop"\.\nNew: window (\d+) "launched" \(org\.test\.launched\): at \d+, \d+, 90x60/.exec(r.content)?.[1]);
    assert.ok(id && !r.isError, r.content);
    assert.equal((await box.display.windows()).find((w) => w.id === id)?.app, 'org.test.Launched.desktop');
    const none = await manage(kit, { action: 'launch', app: 'org.test.None.desktop' });
    assert.deepEqual([none.isError, none.content], [true, 'Error: launch "org.test.None.desktop": no application org.test.None.desktop (list the programs: desktop_look, action apps)']);
    const closing = look(kit, { action: 'wait', until: 'closes', window: id, timeout_ms: 20000 });
    await manage(kit, { action: 'close', window: id });
    assert.match((await closing).content, /closed/);
  });

  it('records each call in the audit record, as the other tools', async () => {
    const events = (await box.audit.read({ limit: 100000 })).events as { type: string; name?: string; args?: string }[];
    const calls = events.filter((e) => e.type === 'tool' && e.name?.startsWith('desktop_'));
    assert.ok(calls.length >= 10, `${calls.length}`);
    assert.ok(calls.some((e) => e.name === 'desktop_input' && /"type":"click"/.test(e.args ?? '')));
    assert.equal(events.filter((e) => e.type === 'tool-end').length >= calls.length, true);
  });

  /** The toolkit served to a remote one over a connection in memory; `tools`: the groups the page allows (the defaults if none). */
  const serveWith = async (tools?: string[]) => {
    const hub = new ToolkitHub({ authenticate: () => 'run', toolkit: { desktop: true } });
    const page = serveToolkit(kit, () => {
      const [a, b] = memoryTransports();
      void hub.accept(b).catch(() => {});
      return a;
    }, tools ? { allow: { tools: tools as never } } : {});
    await page.ready;
    return { hub, page, remote: await hub.toolkit('run') };
  };

  it('gives the same across a connection, once the page allows the desktop', async () => {
    const plain = await serveWith();
    assert.equal(plain.remote.offersDesktop, false, 'not allowed by default');
    assert.ok(!plain.remote.tools.includes('display'));
    await plain.page.close();
    plain.hub.close();
    const { hub, page, remote } = await serveWith(['shell', 'jobs', 'read', 'display']);
    try {
      assert.equal(remote.offersDesktop, true);
      const same = async (tool: string, args: object): Promise<ToolOutput> => {
        const here = await runTool(kit, tool, args);
        const there = await runTool(remote, tool, args);
        assert.deepEqual({ ...there, images: there.images?.map((i) => [i.mimeType, i.width, i.height]) }, { ...here, images: here.images?.map((i) => [i.mimeType, i.width, i.height]) }, tool);
        return there;
      };
      await same('desktop_look', { action: 'windows' });
      await same('desktop_look', { action: 'screenshot' });
      await same('desktop_look', { action: 'read_clipboard' });
      await same('desktop_look', { action: 'apps' });
      await same('desktop_input', { actions: [{ type: 'move', x: 5, y: 5 }] });
      await same('desktop_look', { action: 'wait', until: 'appears', window: 1, timeout_ms: 1000 });
      await same('desktop_input', { actions: [{ type: 'click', x: 9999, y: 1 }] });
      // Files for an entry's %F, handed on here and across the connection alike.
      await box.writeFile('/tmp/args.sh', '#!/bin/sh\necho "$@" >> /tmp/args\n');
      assert.equal((await box.exec('chmod 755 /tmp/args.sh')).exitCode, 0);
      await box.writeFile('/usr/share/applications/org.test.Args.desktop', '[Desktop Entry]\nType=Application\nName=Args\nExec=/tmp/args.sh %F\n');
      await same('desktop_manage', { action: 'launch', app: 'org.test.Args.desktop', files: ['/root/a b.txt', '/root/c'], timeout_ms: 0 });
      for (const end = performance.now() + 20000; (await box.exec('cat /tmp/args')).stdout.split('\n').length < 3 && performance.now() < end; ) await new Promise((r) => setTimeout(r, 50));
      assert.equal((await box.exec('cat /tmp/args')).stdout, '/root/a b.txt /root/c\n/root/a b.txt /root/c\n');
      // MCP: the desktop tools listed for a toolkit that offers them (the remote one: the page allows them), the screenshot as an image.
      const [a, b] = InMemoryTransport.createLinkedPair();
      await createMcpServer(remote).connect(a);
      const client = new Client({ name: 'test', version: '1' });
      await client.connect(b);
      const listed = (await client.listTools()).tools.filter((t) => t.name.startsWith('desktop_'));
      assert.deepEqual(listed.map((t) => [t.name, t.annotations?.readOnlyHint ?? false]), [['desktop_look', true], ['desktop_input', false], ['desktop_manage', false]]);
      const shot = (await client.callTool({ name: 'desktop_look', arguments: { action: 'screenshot' } })).content as { type: string }[];
      assert.deepEqual(shot.map((c) => c.type), ['text', 'image']);
      await client.close();
    } finally {
      await page.close();
      hub.close();
    }
  });

  it("a remote job with source 'agent' is told to the display on the page's side, only where the page allows the desktop", async () => {
    const told: [number, unknown][] = [];
    const started = box.display.started.bind(box.display);
    box.display.started = (pid, options) => {
      told.push([pid, options]);
      return started(pid, options);
    };
    const allowed = await serveWith(['shell', 'jobs', 'read', 'display']);
    const plain = await serveWith();
    try {
      const job = await allowed.remote.jobs.start('true', { source: 'agent' });
      assert.deepEqual(told, [[job.pid, { source: 'agent' }]], 'allowed: told as its process starts');
      await allowed.remote.jobs.start('true');
      assert.equal(told.length, 1, 'no source: not told');
      await plain.remote.jobs.start('true', { source: 'agent' });
      assert.equal(told.length, 1, 'the desktop not allowed: not told');
      await assert.rejects(allowed.remote.jobs.start('true', { source: 'robot' as never }), /source must be 'agent'/);
      await assert.rejects(plain.remote.jobs.start('true', { source: 'robot' as never }), /source must be 'agent'/);
      assert.equal(told.length, 1);
    } finally {
      box.display.started = started;
      for (const s of [allowed, plain]) {
        await s.page.close();
        s.hub.close();
      }
    }
  });

  it('gives each action of one desktop_input call a frame of its own (two after an input method\'s text): a shortcut then text, a click then Chinese, Return after text, here and across a connection', async () => {
    // The client's --order field takes a frame's input out of order, as craft-libs' text_adapter.rs does (the input
    // method's commits before edit shortcuts): Ctrl+A and text in one frame append the text instead of replacing it.
    const started = await manage(kit, { action: 'run', command: 'python3 /tmp/wl.py order-editor org.test.order 40 30 ffffff --text-input --order' });
    const winId = Number(/New: window (\d+) "order-editor"/.exec(started.content)?.[1]);
    assert.ok(winId, started.content);
    const orderJob = Number(/job (\d+)/.exec(started.content)![1]);
    const seen = { text: '' };
    await printed(kit, orderJob, /^ti enter$/m, seen);
    const { hub, page, remote } = await serveWith(['shell', 'jobs', 'read', 'display']);
    let otherId = 0;
    try {
      // Local: Ctrl+A followed immediately by non-ASCII (IME) type replaces old.xlsx (not old.xlsx报表.xlsx).
      const r2 = await input(kit, { actions: [{ type: 'key', keys: 'ctrl+a' }, { type: 'type', text: '报表.xlsx' }] });
      assert.equal(r2.isError, false, r2.content);
      await printed(kit, orderJob, /^buf=报表\.xlsx$/m, seen);

      // Remote: Ctrl+A, type, Ctrl+A, type in a single call ends with beta alone (not alphabeta).
      const r3 = await input(remote, {
        actions: [{ type: 'key', keys: 'ctrl+a' }, { type: 'type', text: 'alpha' }, { type: 'key', keys: 'ctrl+a' }, { type: 'type', text: 'beta' }],
      });
      assert.equal(r3.isError, false, r3.content);
      await printed(kit, orderJob, /^buf=beta$/m, seen);

      // A click that gives it the keyboard, then Chinese: it enables its input method only once it has had that frame.
      assert.equal((await manage(kit, { action: 'move', window: winId, x: 600, y: 400 })).isError, false);
      const other = await manage(kit, { action: 'run', command: 'python3 /tmp/wl.py other org.test.other 40 30 ffffff' });
      otherId = Number(/New: window (\d+) "other"/.exec(other.content)?.[1]);
      assert.ok(otherId, other.content);
      await look(kit, { action: 'screenshot' });
      const r4 = await input(kit, { actions: [{ type: 'click', x: 610, y: 410 }, { type: 'type', text: '中文' }] });
      assert.equal(r4.isError, false, r4.content);
      await printed(kit, orderJob, /^buf=beta中文$/m, seen);

      // Return after the input method's text: it waits a frame more, past the one where the field drops Return.
      const r5 = await input(kit, { actions: [{ type: 'key', keys: 'ctrl+a' }, { type: 'type', text: '报表.xlsx' }, { type: 'key', keys: 'Return' }] });
      assert.equal(r5.isError, false, r5.content);
      await printed(kit, orderJob, /^submit=报表\.xlsx$/m, seen);
      // Return after visible ASCII: typed as keys, there is no commit for it to be taken as confirming.
      const r6 = await input(kit, { actions: [{ type: 'key', keys: 'ctrl+a' }, { type: 'type', text: 'plain.txt' }, { type: 'key', keys: 'Return' }] });
      assert.equal(r6.isError, false, r6.content);
      assert.doesNotMatch(await printed(kit, orderJob, /^submit=plain\.txt$/m, seen), /^commit "plain\.txt"$/m);
    } finally {
      await page.close();
      hub.close();
      if (otherId) await manage(kit, { action: 'close', window: otherId });
      await manage(kit, { action: 'close', window: winId });
      await look(kit, { action: 'wait', until: 'closes', window: winId, timeout_ms: 20000 });
    }
  });
});
