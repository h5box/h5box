// The tools for AI agents (src/agent, dist/agent.js) in the page: tool calls
// as Claude and OpenAI's Responses API send them, written out here (nothing
// calls a model), run in the demo's box through the adapters, and the
// results they give back. Needs BusyBox (the shell session needs bash or ash).
export default async function ({ page, step, assert, has }) {
  if (!(await has('/bin/busybox'))) return;

  await step('agent tools: Claude and OpenAI tool calls run in the box and give results back', async () => {
    const r = await page.evaluate(async () => {
      const agent = await import(new URL('dist/agent.js', location.href).href);
      const box = window.h5box;
      const before = (await box.processes()).map((p) => p.pid);
      const kit = new agent.AgentToolkit(box, { cwd: '/tmp', timeoutMs: 30000, killGraceMs: 500 });
      const use = (id, name, input) => ({ type: 'tool_use', id, name, input });
      try {
        const claude = await agent.runClaudeTools(kit, [
          { type: 'text', text: 'Let me set up the project.' },
          use('c1', 'bash', { command: 'mkdir -p /tmp/agent-e2e && cd /tmp/agent-e2e && export STAGE=one && echo ready' }),
          use('c2', 'str_replace_based_edit_tool', { command: 'create', path: 'app.py', file_text: 'def greet():\n    return "hi"\n' }),
          use('c3', 'str_replace_based_edit_tool', { command: 'str_replace', path: 'app.py', old_str: '"hi"', new_str: '"hello"' }),
          use('c4', 'str_replace_based_edit_tool', { command: 'view', path: 'app.py' }),
          use('c5', 'bash', { command: 'pwd; echo $STAGE; grep -c hello app.py; cat < /dev/null; ls missing' }),
          use('c6', 'str_replace_based_edit_tool', { command: 'str_replace', path: 'app.py', old_str: 'nowhere', new_str: 'x' }),
          use('c7', 'my_tool', {}),
        ]);
        const slow = await agent.runClaudeTool(kit, use('c8', 'bash', { command: 'sleep 30' }), { timeoutMs: 300 });
        const after = await agent.runClaudeTool(kit, use('c9', 'bash', { command: 'echo $STAGE' }));
        const openai = await agent.runOpenAIToolCalls(kit, [
          { type: 'shell_call', call_id: 'o1', action: { commands: ['cd /tmp/agent-e2e', 'ls; echo warn >&2'], timeout_ms: 10000 } },
          { type: 'apply_patch_call', call_id: 'o2', operation: { type: 'update_file', path: 'app.py', diff: '@@ def greet():\n-    return "hello"\n+    return "hello, world"\n' } },
          { type: 'apply_patch_call', call_id: 'o3', operation: { type: 'create_file', path: 'notes.md', diff: '+# Notes\n' } },
          { type: 'function_call', call_id: 'o4', name: 'grep', arguments: JSON.stringify({ pattern: 'world', path: '/tmp/agent-e2e' }) },
        ]);
        return {
          claude: claude.results,
          unhandled: claude.unhandled.map((u) => u.id),
          slow,
          after,
          openai: openai.items,
          file: await box.readFile('/tmp/agent-e2e/app.py', 'utf-8'),
          prompt: await agent.withAgentNotes(box, 'You are a careful engineer.'),
          before,
        };
      } finally {
        await kit.close();
        await box.remove('/tmp/agent-e2e', { recursive: true }).catch(() => {});
      }
    });
    const [c1, c2, c3, c4, c5, c6] = r.claude;
    assert.deepEqual(c1, { type: 'tool_result', tool_use_id: 'c1', content: 'ready' });
    assert.deepEqual(c2, { type: 'tool_result', tool_use_id: 'c2', content: 'File created successfully at: /tmp/agent-e2e/app.py' });
    assert.match(c3.content, /^Replaced 1 occurrence in \/tmp\/agent-e2e\/app\.py/);
    assert.equal(c4.content, '     1\tdef greet():\n     2\t    return "hello"');
    // GNU ls when the image has coreutils (tools/userland.mjs), BusyBox's otherwise.
    const missing = (await has('/usr/bin/coreutils'))
      ? "ls: cannot access 'missing': No such file or directory\nExit code 2."
      : 'ls: missing: No such file or directory\nExit code 1.';
    assert.equal(c5.content, `/tmp/agent-e2e\none\n1\n${missing}`);
    assert.equal(c6.is_error, true);
    assert.match(c6.content, /^Error: No match/);
    assert.deepEqual(r.unhandled, ['c7']);
    assert.equal(r.slow.is_error, true);
    assert.match(r.slow.content, /interrupted\.\nExit code 130\.$/);
    assert.equal(r.after.content, 'one', 'the session outlives a timeout');
    assert.deepEqual(r.openai[0], {
      type: 'shell_call_output',
      call_id: 'o1',
      output: [
        { stdout: '', stderr: '', outcome: { type: 'exit', exit_code: 0 } },
        { stdout: 'app.py\n', stderr: 'warn\n', outcome: { type: 'exit', exit_code: 0 } },
      ],
    });
    assert.deepEqual(r.openai[1], { type: 'apply_patch_call_output', call_id: 'o2', status: 'completed', output: 'Updated /tmp/agent-e2e/app.py' });
    assert.equal(r.openai[2].status, 'completed');
    assert.deepEqual(r.openai[3], { type: 'function_call_output', call_id: 'o4', output: '/tmp/agent-e2e/app.py:2:    return "hello, world"' });
    assert.equal(r.file, 'def greet():\n    return "hello, world"\n');
    assert.ok(r.prompt.startsWith('You are a careful engineer.'));
    // The session and everything it started are gone again.
    const left = await page.evaluate(async (before) => (await window.h5box.processes()).filter((p) => !before.includes(p.pid) && p.state !== 'zombie').map((p) => p.argv.join(' ')), r.before);
    assert.deepEqual(left, []);
  });
}
