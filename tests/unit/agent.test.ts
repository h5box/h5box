// Pure parts of the agent tools: output limits, the shell session's marks,
// exact replacement and insertion, V4A patches, text for models, tool shapes;
// the grace period before SIGKILL, against a stand-in box; a model's glob
// patterns, against a box in memory.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { OutputBuffer } from '../../src/api/output.ts';
import { endProcesses, processTree, terminateTree } from '../../src/api/exec.ts';
import type { H5Box } from '../../src/api/h5box.ts';
import { SIG } from '../../src/shared/abi.ts';
import { MarkerScanner, type Piece } from '../../src/agent/marker.ts';
import { applyUpdate, createFromDiff, parsePatch } from '../../src/agent/patch.ts';
import { ToolError, clip, insertAfterLine, looksBinary, numberLines, plainText, replaceExact, shq, splitLines } from '../../src/agent/text.ts';
import { Files, globShape, resolvePath } from '../../src/agent/files.ts';
import { ordered, walk } from '../../src/agent/walk.ts';
import { CHECKPOINT_TOOLS, GENERIC_TOOLS, genericTools, runTool, toolDefinitions } from '../../src/agent/generic.ts';
import { claudeTools, runClaudeTool } from '../../src/agent/claude.ts';
import { OPENAI_APPLY_PATCH_TOOL, OPENAI_SHELL_TOOL, runOpenAIToolCalls } from '../../src/agent/openai.ts';
import { AgentToolkit, Toolkit, type FileOps, type JobOps, type ToolkitOptions } from '../../src/agent/toolkit.ts';
import type { RestoreInfo, SnapshotInfo } from '../../src/kernel/snapshot.ts';

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

describe('OutputBuffer', () => {
  it('keeps everything under the limit', () => {
    const b = new OutputBuffer(100);
    b.push(enc('hello '));
    b.push(enc('world'));
    assert.equal(b.text(), 'hello world');
    assert.equal(b.truncated, false);
  });

  it('keeps the start and the end over the limit', () => {
    const b = new OutputBuffer(10);
    for (const c of 'abcdefghijklmnopqrstuvwxyz') b.push(enc(c));
    assert.equal(b.total, 26);
    assert.equal(b.omitted, 16);
    assert.equal(dec(b.bytes()), 'abcdevwxyz');
    assert.equal(b.text(), 'abcde\n[... 16 bytes omitted ...]\nvwxyz');
  });

  it('cuts text on character boundaries', () => {
    const b = new OutputBuffer(8);
    b.push(enc('ééééééééé')); // 18 bytes
    const text = b.text();
    assert.doesNotMatch(text, /\ufffd/);
    assert.match(text, /^éé\n\[\.\.\. 1[0-9] bytes omitted \.\.\.\]\néé$/);
  });

  it('handles chunks bigger than the limit', () => {
    const b = new OutputBuffer(6);
    b.push(enc('0123456789'));
    b.push(enc('ABCDEFGHIJ'));
    assert.equal(dec(b.bytes()), '012HIJ');
    assert.equal(b.omitted, 14);
  });
});

describe('MarkerScanner', () => {
  const prefix = '<<h5box:n0nce:';
  const run = (chunks: string[]) => {
    const s = new MarkerScanner(prefix);
    const out: (string | [number, number])[] = [];
    for (const c of chunks) {
      for (const p of s.feed(enc(c)) as Piece[]) {
        if ('data' in p) {
          if (typeof out[out.length - 1] === 'string') out[out.length - 1] += dec(p.data);
          else out.push(dec(p.data));
        } else out.push([p.id, p.rc]);
      }
    }
    return out;
  };

  it('cuts marks out of the stream', () => {
    assert.deepEqual(run([`out${prefix}3:0>>rest`]), ['out', [3, 0], 'rest']);
  });

  it('finds a mark split anywhere', () => {
    const whole = `ab${prefix}12:130>>cd`;
    for (let i = 1; i < whole.length; i++) {
      assert.deepEqual(run([whole.slice(0, i), whole.slice(i)]), ['ab', [12, 130], 'cd'], `split at ${i}`);
    }
    assert.deepEqual(run([...whole]), ['ab', [12, 130], 'cd']);
  });

  it('passes look-alikes through as data', () => {
    // The final "<<" may begin a mark: it is held back until more comes.
    assert.deepEqual(run([`<<h5box:other:1:0>> ${prefix}x:1>> <<`]), [`<<h5box:other:1:0>> ${prefix}x:1>> `]);
    const s = new MarkerScanner(prefix);
    s.feed(enc('tail <<h5'));
    assert.equal(dec(s.flush()), '<<h5');
  });

  it('reads two marks in a row', () => {
    assert.deepEqual(run([`${prefix}1:0>>${prefix}2:1>>`]), [[1, 0], [2, 1]]);
  });
});

describe('text helpers', () => {
  it('quotes for the shell', () => {
    assert.equal(shq("it's"), `'it'\\''s'`);
  });

  it('splits and numbers lines', () => {
    assert.deepEqual(splitLines('a\nb\n'), ['a', 'b']);
    assert.deepEqual(splitLines('a\nb'), ['a', 'b']);
    assert.deepEqual(splitLines(''), []);
    assert.equal(numberLines(['x', 'y'], 9), '     9\tx\n    10\ty');
  });

  it('replaces exactly once, or says why not', () => {
    assert.deepEqual(replaceExact('a b a', 'b', 'c'), { text: 'a c a', count: 1, line: 1 });
    assert.throws(() => replaceExact('x\ny\n', 'z', 'q', { path: '/f' }), (e: Error) => e instanceof ToolError && /No match.*\/f/.test(e.message));
    assert.throws(() => replaceExact('  x\n', 'x  ', 'q'), /different leading or trailing whitespace/);
    assert.throws(() => replaceExact('a\nb\na\n', 'a', 'c'), /Found 2 matches.*lines 1, 3/);
    assert.equal(replaceExact('a\nb\na\n', 'a', 'c', { replaceAll: true }).text, 'c\nb\nc\n');
  });

  it('inserts after a line', () => {
    assert.equal(insertAfterLine('a\nb\n', 0, 'x'), 'x\na\nb\n');
    assert.equal(insertAfterLine('a\nb\n', 2, 'x\ny\n'), 'a\nb\nx\ny\n');
    assert.equal(insertAfterLine('a\nb', 1, 'x'), 'a\nx\nb');
    assert.equal(insertAfterLine('', 0, 'x'), 'x\n');
    assert.throws(() => insertAfterLine('a\n', 3, 'x'), /out of range.*1 lines/);
  });

  it('makes output plain for a model', () => {
    assert.equal(plainText('\x1b[31mred\x1b[0m\r\n10%\r50%\r100%\ndone'), 'red\n100%\ndone');
    assert.equal(clip('0123456789', 4), '01\n[... 6 characters omitted ...]\n89');
    assert.equal(clip('0123456789', 4, 'read less'), '01\n[... 6 characters omitted; read less ...]\n89');
    assert.equal(looksBinary(enc('plain text\n')), false);
    assert.equal(looksBinary(new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0, 1])), true);
  });

  it('resolves paths against a directory', () => {
    assert.equal(resolvePath('/root/p', 'src/../a.ts'), '/root/p/a.ts');
    assert.equal(resolvePath('/root', '/etc/./x'), '/etc/x');
    assert.equal(resolvePath('/', '../..'), '/');
  });

  it('runs work several at a time and takes the results in order', async () => {
    let running = 0;
    let most = 0;
    const seen: number[] = [];
    const work = async (n: number) => {
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, (n * 7) % 5));
      running--;
      return n * 10;
    };
    await ordered([1, 2, 3, 4, 5, 6, 7, 8, 9], 3, work, (r) => {
      seen.push(r);
      return r < 70;
    });
    assert.deepEqual(seen, [10, 20, 30, 40, 50, 60, 70]);
    assert.equal(most, 3);
  });

  it('finds a process tree', () => {
    const ps = [
      { pid: 1, ppid: 0, pgid: 1 },
      { pid: 5, ppid: 1, pgid: 5 },
      { pid: 6, ppid: 5, pgid: 5 },
      { pid: 7, ppid: 6, pgid: 7 },
      { pid: 8, ppid: 1, pgid: 5 }, // reparented, still in the group
      { pid: 9, ppid: 1, pgid: 9 },
    ];
    assert.deepEqual(processTree(ps as never, 5).sort(), [5, 6, 7, 8]);
    assert.deepEqual(processTree(ps as never, 6).sort(), [6, 7]);
  });
});

describe('ending processes: the grace period', () => {
  /**
   * A box whose one process ignores SIGTERM and goes at SIGKILL. At the first look whether it is still
   * there, after the grace period's deadline was set, the wall clock jumps an hour ahead (a resumed machine).
   */
  function stubborn() {
    const t0 = performance.now();
    const sent: [number, number][] = [];
    let alive = true;
    const realNow = Date.now; // wall clock: the test moves it
    const look = (): boolean => {
      if (Date.now === realNow) Date.now = () => realNow() + 3_600_000;
      return alive;
    };
    const signal = (sig: number): void => {
      sent.push([sig, performance.now() - t0]);
      if (sig === SIG.KILL) alive = false;
    };
    const box = {
      signalTree: async (_pid: number, sig: number) => (sig === 0 ? Number(look()) : (signal(sig), Number(alive))),
      processes: async () => (look() ? [{ pid: 7, state: 'S' }] : []),
      kill: async (_pid: number, sig: number) => signal(sig),
    } as unknown as H5Box;
    return { box, killedAt: () => sent.find(([s]) => s === SIG.KILL)?.[1], restore: () => (Date.now = realNow) };
  }

  it('terminate() sends SIGKILL no sooner, though the wall clock jumps ahead meanwhile', async () => {
    const { box, killedAt, restore } = stubborn();
    try {
      await terminateTree(box, 7, 300);
    } finally {
      restore();
    }
    assert.ok(killedAt()! >= 250, `SIGKILL after ${killedAt()} ms`);
  });

  it('nor does a shell session ending its commands', async () => {
    const { box, killedAt, restore } = stubborn();
    try {
      await endProcesses(box, [7], 300);
    } finally {
      restore();
    }
    assert.ok(killedAt()! >= 250, `SIGKILL after ${killedAt()} ms`);
  });
});

describe('V4A patches', () => {
  const file = 'import os\n\ndef a():\n    return 1\n\ndef b():\n    x = 1\n    return x\n\ndef c():\n    pass\n';

  it('creates a file from + lines', () => {
    assert.equal(createFromDiff('+a\n+\n+b\n'), 'a\n\nb\n');
    assert.throws(() => createFromDiff('+a\nb\n'), /Invalid Add File line/);
  });

  it('changes lines found by context and anchors', () => {
    assert.equal(applyUpdate(file, '@@ def b():\n     x = 1\n-    return x\n+    return x + 1\n'), file.replace('return x\n', 'return x + 1\n'));
    assert.equal(applyUpdate(file, ' def a():\n-    return 1\n+    return 2\n'), file.replace('return 1', 'return 2'));
    const two = applyUpdate(file, '@@ def a():\n-    return 1\n+    return 10\n@@ def c():\n-    pass\n+    return 3\n');
    assert.equal(two, file.replace('return 1', 'return 10').replace('pass', 'return 3'));
    assert.equal(applyUpdate(file, '+import sys\n import os\n'), `import sys\n${file}`);
  });

  it('uses the innermost of nested anchors', () => {
    const src = 'class A:\n  def f():\n    pass\nclass B:\n  def f():\n    pass\n';
    assert.equal(applyUpdate(src, '@@ class B:\n@@   def f():\n-    pass\n+    return 1\n'), src.replace(/pass\n$/, 'return 1\n'));
  });

  it('matches context at the end of the file', () => {
    const src = 'x\ny\nx\ny\n';
    assert.equal(applyUpdate(src, ' x\n-y\n+Y\n*** End of File\n'), 'x\ny\nx\nY\n');
  });

  it('tolerates whitespace differences in context, keeps CRLF and a missing final newline', () => {
    assert.equal(applyUpdate('a  \nb\n', ' a\n-b\n+B\n'), 'a  \nB\n');
    assert.equal(applyUpdate('  a\nb\n', ' a\n-b\n+B\n'), '  a\nB\n');
    assert.equal(applyUpdate('one\r\ntwo\r\nthree\r\n', ' one\n-two\n+2\n three\n'), 'one\r\n2\r\nthree\r\n');
    assert.equal(applyUpdate('a\nb', ' a\n-b\n+c'), 'a\nc');
    assert.equal(applyUpdate('a\nb\nc\nd\n', ' a\n-b\n+B\n-c\n+C\n d\n'), 'a\nB\nC\nd\n');
    assert.equal(applyUpdate('x\n\ny\n', ' x\n\n-y\n+Y\n'), 'x\n\nY\n');
  });

  it('says where the context is missing', () => {
    assert.throws(() => applyUpdate(file, ' def zzz():\n-    pass\n+    return 1\n', '/p.py'), /Invalid Context in \/p\.py.*\ndef zzz/s);
    assert.throws(() => applyUpdate(file, 'oops\n'), /Invalid line/);
  });

  // Edge cases taken from the public implementations' tests, read (not run) and
  // restated here in short: Codex's apply_patch (github.com/openai/codex,
  // codex-rs/apply-patch: tests/fixtures/scenarios, src/file_update_tests.rs,
  // src/parser.rs; Apache-2.0) and the Agents SDK's applyDiff
  // (github.com/openai/openai-agents-js, packages/agents-core/test/utils/
  // applyDiff.test.ts; MIT). The number after each name is theirs.

  it('applies several sections, each found after the last (Codex 003, file_update 5)', () => {
    assert.equal(applyUpdate('line1\nline2\nline3\nline4\n', '@@\n-line2\n+changed2\n@@\n-line4\n+changed4\n'), 'line1\nchanged2\nline3\nchanged4\n');
    assert.equal(applyUpdate('a\nb\nc\nd\ne\nf\n', '@@\n a\n-b\n+B\n@@\n d\n-e\n+E\n@@\n f\n+g\n*** End of File\n'), 'a\nB\nc\nd\nE\nf\ng\n');
  });

  it('adds lines without context at the end of the file (Codex 016, file_update 4; SDK 1, 12, 14)', () => {
    assert.equal(applyUpdate('line1\nline2\n', '@@\n+added 1\n+added 2\n'), 'line1\nline2\nadded 1\nadded 2\n');
    assert.equal(applyUpdate('foo\nbar\n', '@@\n+quux\n*** End of File\n'), 'foo\nbar\nquux\n');
    assert.equal(applyUpdate('', '@@\n+hello\n+world\n'), 'hello\nworld\n');
    assert.equal(applyUpdate('a\nb', '@@\n+c\n*** End of File\n'), 'a\nb\nc');
    assert.equal(applyUpdate('a\n\n', '@@\n+b\n*** End of File\n'), 'a\n\nb\n');
    // After an anchor, they go right after it.
    assert.equal(applyUpdate('def f():\n    return 1\n', '@@ def f():\n+    """doc"""\n'), 'def f():\n    """doc"""\n    return 1\n');
  });

  it('finds context at the end of the file with the marker (Codex 022; SDK 13)', () => {
    assert.equal(applyUpdate('first\nsecond\n', '@@\n first\n-second\n+second updated\n*** End of File\n'), 'first\nsecond updated\n');
    // "foo" is there twice: the marker picks the last; the first section still finds "start".
    assert.equal(applyUpdate('start\nx\nfoo\ny\nfoo\n', '@@\n-start\n+updated\n@@\n foo\n+added\n*** End of File\n'), 'updated\nx\nfoo\ny\nfoo\nadded\n');
  });

  it('resolves repeated context with anchors (SDK 16, 17, 18)', () => {
    const src = 'class First:\n    def target():\n        pass\nclass Second:\n    def target():\n        pass\n';
    // Without an anchor, the first occurrence after the cursor.
    assert.equal(applyUpdate(src, ' def target():\n-        pass\n+        return 0\n'), src.replace('pass', 'return 0'));
    // Stacked anchors narrow it down to the second class.
    assert.equal(applyUpdate(src, '@@ class Second:\n@@     def target():\n-        pass\n+        return 1\n'), src.replace(/pass\n$/, 'return 1\n'));
    // An anchor already passed may be named again for the next section.
    const two = 'class T:\n    def first():\n        pass\n    def second():\n        pass\n';
    assert.equal(
      applyUpdate(two, '@@ class T:\n@@     def first():\n-        pass\n+        return 1\n@@ class T:\n@@     def second():\n-        pass\n+        return 2\n'),
      'class T:\n    def first():\n        return 1\n    def second():\n        return 2\n',
    );
  });

  it('passes over a lone anchor it cannot find, but not a stacked one (SDK 19, 21, 23)', () => {
    assert.equal(applyUpdate('one\ntwo\n', '@@ -1,2 +1,2 @@\n one\n-two\n+2\n'), 'one\n2\n');
    assert.throws(() => applyUpdate('a\nb\n', '@@ missing\n@@\n-b\n+B\n'), /Invalid Anchor.*"missing"/);
    assert.throws(() => applyUpdate('class Target:\n    def helper():\n', '@@ class Target:\n@@     def missing():\n-x\n+y\n'), /Invalid Anchor/);
  });

  it('keeps each line\'s ending and gives added lines the common one (Codex 023, 024; SDK 5-9)', () => {
    assert.equal(applyUpdate('one\r\ntwo\rthree\nfour\r\n', '@@\n one\n two\n-three\n+THREE\n four\n'), 'one\r\ntwo\rTHREE\r\nfour\r\n');
    assert.equal(applyUpdate('alpha\r\nbeta\r\n', '@@\n alpha\n+inserted\n beta\n'), 'alpha\r\ninserted\r\nbeta\r\n');
    assert.equal(applyUpdate('alpha\r\nbeta', ' alpha\n beta\n+inserted\n'), 'alpha\r\nbeta\r\ninserted');
    assert.equal(applyUpdate('alpha\r\nbeta', ' alpha\n-beta\n+gamma\n'), 'alpha\r\ngamma');
    assert.equal(applyUpdate('alpha\r\nbeta\ngamma', '@@\n alpha\r\n beta\n+inserted\n gamma\n'), 'alpha\r\nbeta\ninserted\ngamma');
  });

  it('matches context with Unicode punctuation as ASCII (Codex seek_sequence)', () => {
    assert.equal(applyUpdate('a \u2014 b\nsay \u201chi\u201d\n', ' a - b\n-say "hi"\n+say "bye"\n'), 'a \u2014 b\nsay "bye"\n');
  });

  it('parses leniently and rejects empty patches (Codex parser, 004, 005, 008, 017, 018)', () => {
    const wrapped = "<<'EOF'\n *** Begin Patch\n  *** Update File: old/name.txt\n*** Move to: renamed/dir/name.txt\n@@\n-old\n+new\n*** End Patch \nEOF\n";
    assert.deepEqual(parsePatch(wrapped), [{ type: 'update_file', path: 'old/name.txt', moveTo: 'renamed/dir/name.txt', diff: '@@\n-old\n+new' }]);
    assert.deepEqual(parsePatch('*** Begin Patch\n*** Environment ID: remote\n*** Add File: a.txt\n+a\n*** End Patch'), [{ type: 'create_file', path: 'a.txt', diff: '+a' }]);
    assert.throws(() => parsePatch('*** Begin Patch\n*** End Patch'), /no files/);
    assert.throws(() => parsePatch('*** Begin Patch\n*** Update File: test.py\n*** End Patch'), /Update File section for test\.py is empty/);
    assert.deepEqual(parsePatch('*** Begin Patch\n*** Update File: a\n*** Move to: b\n*** End Patch'), [{ type: 'update_file', path: 'a', moveTo: 'b', diff: '' }]);
    assert.throws(() => parsePatch('*** Begin Patch\n*** Frobnicate File: x\n*** End Patch'), /Invalid patch line/);
  });

  it('parses a whole patch', () => {
    const ops = parsePatch(
      '*** Begin Patch\n*** Add File: new.txt\n+hello\n*** Update File: a.py\n*** Move to: b.py\n@@ def a():\n-    return 1\n+    return 2\n*** Delete File: old.txt\n*** End Patch\n',
    );
    assert.deepEqual(ops, [
      { type: 'create_file', path: 'new.txt', diff: '+hello' },
      { type: 'update_file', path: 'a.py', moveTo: 'b.py', diff: '@@ def a():\n-    return 1\n+    return 2' },
      { type: 'delete_file', path: 'old.txt' },
    ]);
    assert.throws(() => parsePatch('*** Update File: x\n'), /Begin Patch/);
    assert.throws(() => parsePatch('*** Begin Patch\n*** Delete File: x\n'), /End Patch/);
  });
});

describe('tool definitions', () => {
  it('declares Claude\'s tools by type', () => {
    assert.deepEqual(claudeTools({ maxCharacters: 10000 }), [
      { type: 'bash_20250124', name: 'bash' },
      { type: 'text_editor_20250728', name: 'str_replace_based_edit_tool', max_characters: 10000 },
    ]);
  });

  it('declares OpenAI\'s tools', () => {
    assert.deepEqual(OPENAI_SHELL_TOOL, { type: 'shell', environment: { type: 'local' } });
    assert.deepEqual(OPENAI_APPLY_PATCH_TOOL, { type: 'apply_patch' });
  });

  it('puts the generic tools in each provider\'s shape', () => {
    const names = GENERIC_TOOLS.map((t) => t.name);
    assert.deepEqual(names, ['bash', 'read_file', 'write_file', 'edit_file', 'list_dir', 'glob', 'grep']);
    const [r] = toolDefinitions('openai-responses');
    assert.deepEqual(Object.keys(r), ['type', 'name', 'description', 'parameters']);
    const [c] = toolDefinitions('openai-chat') as { function: { name: string } }[];
    assert.equal(c.function.name, 'bash');
    const [a] = toolDefinitions('anthropic');
    assert.deepEqual(Object.keys(a), ['name', 'description', 'input_schema']);
    for (const t of GENERIC_TOOLS) {
      const p = t.parameters as { required: string[]; properties: Record<string, unknown> };
      for (const key of p.required) assert.ok(key in p.properties, `${t.name}.${key}`);
    }
  });

  it('offers the checkpoint tools only when the toolkit has options.checkpoints', async () => {
    const off = new Checkpoints();
    const on = new Checkpoints({ checkpoints: true });
    assert.deepEqual(genericTools(off), GENERIC_TOOLS);
    assert.deepEqual(genericTools(on).map((t) => t.name).slice(-2), ['checkpoint', 'restore_checkpoint']);
    assert.deepEqual(claudeTools({ checkpoints: true }).slice(2), toolDefinitions('anthropic', CHECKPOINT_TOOLS));
    // Off, a call by that name is the embedder's (Claude, OpenAI) or unknown (the generic tools).
    assert.equal(await runClaudeTool(off, { type: 'tool_use', id: 't1', name: 'checkpoint', input: {} }), null);
    const call = { type: 'function_call', call_id: 'c1', name: 'checkpoint', arguments: '{}' };
    assert.equal((await runOpenAIToolCalls(off, [call])).unhandled.length, 1);
    assert.deepEqual(await runTool(off, 'checkpoint', {}), { content: 'Error: unknown tool checkpoint', isError: true });
    assert.deepEqual(off.taken, []);
    assert.equal(((await runClaudeTool(on, { type: 'tool_use', id: 't2', name: 'checkpoint', input: {} }))?.content as string).split('\n')[0], 'Checkpoint 1 saved: the files of the sandbox as they are now (42 files and directories; /tmp, /run and mounted directories are not in it, nor running processes).');
    assert.equal((await runOpenAIToolCalls(on, [call])).items.length, 1);
  });

  it("keeps the model's checkpoints apart, at most `max`, and restores only those", async () => {
    const kit = new Checkpoints({ checkpoints: { max: 2 } });
    await kit.checkpoint(); // the embedder's own
    assert.match((await runTool(kit, 'checkpoint', { label: 'tests pass' })).content, /^Checkpoint 2 saved.*\n.*id 2 puts them back.*\nYour checkpoints: 2 \(tests pass\)\.$/);
    await runTool(kit, 'checkpoint', {});
    const third = await runTool(kit, 'checkpoint', { label: 'after the upgrade' });
    assert.match(third.content, /Your checkpoints: 3, 4 \(after the upgrade\)\.\nDropped, as at most 2 are kept: 2\.$/);
    assert.deepEqual(kit.dropped, [2]);
    for (const id of [1, 2]) {
      assert.deepEqual(await runTool(kit, 'restore_checkpoint', { id }), { content: `Error: there is no checkpoint ${id}; yours are: 3, 4 (after the upgrade)`, isError: true });
    }
    const r = await runTool(kit, 'restore_checkpoint', { id: 4 });
    assert.equal(r.isError, false);
    assert.equal(
      r.content,
      'The files of the sandbox are back as they were at checkpoint 4 (after the upgrade): 3 change(s) undone.\n' +
        'Every process in the sandbox was ended (2), servers and background jobs included: start again those you need. The shell starts again in its directory, with its exported variables.\n' +
        '/tmp, /run and mounted directories were not changed. Your checkpoints are kept: 3, 4 (after the upgrade).',
    );
    assert.deepEqual(kit.restored, [4]);
    assert.deepEqual(await runTool(kit, 'restore_checkpoint', { id: '4' }), { content: 'Error: id must be an integer', isError: true });
  });

  it('rejects bad arguments before touching the box', async () => {
    const kit = { recordCall: (_name: string, _args: unknown, run: () => unknown) => run() } as unknown as AgentToolkit;
    assert.deepEqual(await runTool(kit, 'read_file', '{}'), { content: 'Error: path is required', isError: true });
    assert.deepEqual(await runTool(kit, 'read_file', '{"path": 3}'), { content: 'Error: path must be a string', isError: true });
    assert.deepEqual(await runTool(kit, 'grep', 'not json'), { content: 'Error: the arguments are not valid JSON', isError: true });
    assert.deepEqual(await runTool(kit, 'nope', {}), { content: 'Error: unknown tool nope', isError: true });
  });
});

describe("a model's glob patterns", () => {
  const files = new Files(
    memoryBox({
      '/w/odd/+(a)': '', '/w/odd/a': '', '/w/odd/aa': '', '/w/odd/a+': '', '/w/odd/a|b': '',
      '/w/odd/@(a|b).ts': '', '/w/odd/a.ts': '', '/w/odd/Copy (1).ts': '', '/w/odd/Copy 1.ts': '', '/w/odd/"q".txt': '', '/w/odd/q.txt': '',
      '/w/b[1]/f.ts': '', '/w/b1/f.ts': '', '/w/p(1)/f.ts': '',
      '/w/proj/README.md': 'needle\n', '/w/proj/a.ts': 'needle\n', '/w/proj/b.ts': 'needle\n', '/w/proj/c.ts': 'needle\n',
      '/w/proj/src/main.py': 'needle\n', '/w/proj/src/util.py': 'needle\n', '/w/proj/src/lib/x.ts': 'needle\n', '/w/proj/src/lib/y.js': 'needle\n',
      [`/w/slow/${'a'.repeat(28)}c`]: 'needle\n', [`/w/slow/${'a'.repeat(20)}c`]: 'needle\n',
    }),
    { cwd: '/w/proj' },
  );
  const glob = async (pattern: string, path = '/w/proj') => (await files.glob(pattern, { path })).paths.map((p) => p.slice(path.length + 1));
  const grep = async (pattern: string, path = '/w/proj') => (await files.grep('needle', { path, glob: pattern })).files.map((p) => p.slice(path.length + 1));

  it('ends at once on patterns that backtrack in picomatch (GHSA-fc5q-39xc-vjpf and its kin)', async () => {
    // Each took 1-4 s on one of those names with picomatch's defaults; extglobs off alone left the other two.
    for (const pattern of ['+(a)'.repeat(16) + 'b', '(a+)+b', '{{a,aa}+,c}+b']) {
      for (const search of [() => glob(pattern, '/w/slow'), () => grep(pattern, '/w/slow')]) {
        const t0 = performance.now();
        assert.deepEqual(await search(), []);
        const ms = performance.now() - t0;
        assert.ok(ms < 500, `${pattern}: ${ms.toFixed(0)} ms`);
      }
    }
  });

  it('reads ( ) | + and quotes as plain characters, as ripgrep does', async () => {
    assert.deepEqual(await glob('+(a)', '/w/odd'), ['+(a)']);
    assert.deepEqual(await glob('@(a|b).ts', '/w/odd'), ['@(a|b).ts']);
    assert.deepEqual(await glob('*(1).ts', '/w/odd'), ['Copy (1).ts']);
    assert.deepEqual(await glob('{a,b}+', '/w/odd'), ['a+']);
    assert.deepEqual(await glob('[ab]+', '/w/odd'), ['a+']);
    assert.deepEqual(await glob('a|*', '/w/odd'), ['a|b']);
    assert.deepEqual(await glob('"q"*', '/w/odd'), ['"q".txt']);
    assert.deepEqual(await grep('@(main|util).py'), []);
    assert.deepEqual(await grep('!(main).py'), ['README.md', 'a.ts', 'b.ts', 'c.ts', 'src/main.py', 'src/util.py', 'src/lib/x.ts', 'src/lib/y.js']);
    // [!...] is a negated class, not one with "!" in it.
    assert.deepEqual(await glob('[!ab].ts'), ['c.ts']);
    // The directory searched from is a path, not a pattern.
    assert.deepEqual(await glob('*.ts', '/w/b[1]'), ['f.ts']);
    assert.deepEqual(await glob('*.ts', '/w/p(1)'), ['f.ts']);
  });

  it('keeps the usual patterns: **, {a,b}, [...], ?, ! and a basename for grep', async () => {
    assert.deepEqual(await glob('**/*.py'), ['src/main.py', 'src/util.py']);
    assert.deepEqual(await glob('src/**/*.{ts,js}'), ['src/lib/x.ts', 'src/lib/y.js']);
    assert.deepEqual(await glob('src/*'), ['src/lib', 'src/main.py', 'src/util.py']);
    assert.deepEqual(await glob('/w/proj/[ab].ts'), ['a.ts', 'b.ts']);
    assert.deepEqual(await glob('?.ts'), ['a.ts', 'b.ts', 'c.ts']);
    assert.deepEqual(await glob('\\*.ts', '/w/odd'), []);
    assert.deepEqual(await glob('a.ts', '/w/odd'), ['a.ts']);
    assert.deepEqual(await grep('*.py'), ['src/main.py', 'src/util.py']);
    assert.deepEqual(await grep('src/lib/*'), ['src/lib/x.ts', 'src/lib/y.js']);
    assert.deepEqual(await grep('*.{md,js}'), ['README.md', 'src/lib/y.js']);
    assert.deepEqual(await grep('!*.{py,ts,js}'), ['README.md']);
  });

  it('refuses a pattern longer than 1024 characters', async () => {
    const refused = (e: Error) => e instanceof ToolError && e.message === 'the glob pattern is too long: 1025 characters, at most 1024';
    await assert.rejects(files.glob('*'.repeat(1025)), refused);
    await assert.rejects(files.grep('needle', { glob: '?'.repeat(1025) }), refused);
    assert.deepEqual(await glob(`${'?'.repeat(1020)}*.ts`), []);
    assert.deepEqual(await grep(`${'?'.repeat(1019)}{a,b}`), []);
  });

  // Names of 255 characters and a path 300 levels deep, as a box's programs can make them.
  const hostile = new Files(
    memoryBox({
      ...Object.fromEntries(['', 'c', 'cc', 'cc'].map((s, i) => [`/s/${'a'.repeat(255 - s.length - i)}${s}${'d'.repeat(i)}`, 'needle\n'])),
      [`/s${'/a'.repeat(300)}/f`]: 'needle\n',
    }),
  );

  it('refuses a glob whose shape backtracks: more than 2 repeating wildcards, or overlapping braces before one', async () => {
    const refused = (re: RegExp) => (e: Error) => e instanceof ToolError && re.test(e.message);
    // Without the limits, each took 0.1-5 s on those names (picomatch's regular expression backtracking).
    for (const [pattern, re] of [
      ['*a*a*a*b', /^the glob pattern has 3 repeating wildcards, at most 2 are taken \(each \*\*, and each \* after the first in a path segment, counts one\): split it/],
      ['**/a/**/a/**/b', /^the glob pattern has 3 repeating wildcards/],
      ['*a*/**/*a*b', /^the glob pattern has 3 repeating wildcards/],
      ['{a,aa}*a*a*b', /^the glob pattern's braces can match the same text 2 ways before a wildcard .*, and with 2 repeating wildcard\(s\) at most 1 can: drop/],
    ] as const) {
      const t0 = performance.now();
      await assert.rejects(hostile.glob(pattern, { path: '/s' }), refused(re));
      await assert.rejects(hostile.grep('needle', { path: '/s', glob: pattern }), refused(re));
      assert.ok(performance.now() - t0 < 200, pattern);
    }
  });

  it('takes alternatives that the character after the braces tells apart ({test,tests}/), not those it does not', async () => {
    const v = new Files(
      memoryBox({
        '/v/test/a.ts': 'needle\n', '/v/tests/b.ts': 'needle\n', '/v/x/__tests__/c.ts': 'needle\n', '/v/x/tests/d.js': 'needle\n',
        '/v/testsuite/e.ts': 'needle\n', '/v/x/test.ts': 'needle\n',
      }),
      { cwd: '/v' },
    );
    const paths = async (p: string) => (await v.glob(p)).paths.map((x) => x.slice(3));
    assert.deepEqual(await paths('**/{test,tests}/**/*.ts'), ['test/a.ts', 'tests/b.ts']);
    assert.deepEqual(await paths('**/{test,tests,__tests__}/**'), [
      'test', 'test/a.ts', 'tests', 'tests/b.ts', 'x/__tests__', 'x/__tests__/c.ts', 'x/tests', 'x/tests/d.js',
    ]);
    assert.deepEqual((await v.grep('needle', { glob: '**/{test,tests}/**/*.ts' })).files, ['/v/test/a.ts', '/v/tests/b.ts']);
    assert.deepEqual(globShape('**/{test,tests}/**/*.ts'), { repeats: 2, ways: 1 });
    // The same text, followed alike: {a,a}, {a,a/b} before "/", {a,aa} before "*", braces after braces.
    for (const p of ['{a,a}/**/*a*b', '**/{a,a/b}/c*/**', '**/{a,aa}*/**', '**/{x,xy}{y,z}/**/*']) {
      await assert.rejects(v.glob(p), (e: Error) => e instanceof ToolError && /^the glob pattern's braces can match the same text 2 ways/.test(e.message), p);
    }
  });

  it('takes the usual patterns; those at the limits end quickly on the worst names', async () => {
    for (const p of [
      '**/*.ts', 'src/**/*.{ts,tsx}', '*.test.*', '**/node_modules/**', '**/*.{js,jsx,ts,tsx}', '**/*.test.{ts,js}',
      'src/**/__tests__/**/*.ts', '**/.github/**/*.y{a,}ml', '**/{src,lib}/**/*.{ts,tsx}', '**/*config*.{js,ts}', '**/*.{test,spec}.*',
      '{a,b}/{c,d}/*.md', '[!.]*.ts', '\\*\\*\\*/x*y*z',
    ]) {
      await files.glob(p);
      await files.grep('needle', { glob: p });
    }
    assert.deepEqual(globShape('**/*.ts'), { repeats: 1, ways: 1 });
    assert.deepEqual(globShape('*.test.*'), { repeats: 1, ways: 1 });
    assert.deepEqual(globShape('**/node_modules/**'), { repeats: 2, ways: 1 });
    assert.deepEqual(globShape('**/{src,lib}/**/*.{ts,tsx}'), { repeats: 2, ways: 1 });
    assert.deepEqual(globShape('{ts,tsx}*'), { repeats: 0, ways: 2 });
    assert.deepEqual(globShape('{*.ts,x*}/*'), { repeats: 1, ways: 2 });
    assert.deepEqual(globShape('a**b/[*]*/\\*?'), { repeats: 1, ways: 1 });
    for (const p of ['*a*a*b', '*?*?*b', '**/a/**/*b', '**/*/**/*b', '**/*a*b']) {
      const t0 = performance.now();
      await hostile.glob(p, { path: '/s' });
      assert.ok(performance.now() - t0 < 1000, p);
    }
  });

  it('stops at its time limit and gives what it found, saying so', async () => {
    // /t/sub is listed, and /u/b.txt read, only after 300 ms: past the limit of 100.
    const box = memoryBox({ '/t/a.txt': 'needle\n', '/t/b.txt': 'needle\n', '/t/sub/c.txt': 'needle\n', '/u/a.txt': 'needle\n', '/u/b.txt': 'needle\n', '/u/c.txt': 'needle\n' }, { '/t/sub': 300, '/u/b.txt': 300 });
    const kit = new AgentToolkit(box, { cwd: '/t', searchTimeMs: 100 });
    assert.deepEqual(await kit.files.glob('**/*.txt'), { paths: ['/t/a.txt', '/t/b.txt'], truncated: false, stoppedAfterMs: 100 });
    assert.equal((await kit.glob('**/*.txt')).content, '/t/a.txt\n/t/b.txt\n[stopped after 0.1 s, so the list is incomplete; narrow the pattern or the path]');
    const r = await kit.files.grep('needle', { path: '/u' });
    assert.deepEqual([r.files, r.filesSearched, r.stoppedAfterMs], [['/u/a.txt'], 1, 100]);
    assert.equal((await kit.grep('needle', { path: '/u' })).content, '/u/a.txt:1:needle\n[stopped after 0.1 s, so the results are incomplete; narrow the search (path, glob)]');
    const none = new AgentToolkit(box, { cwd: '/u', searchTimeMs: 0 });
    assert.equal((await none.glob('*.txt')).content, 'No files matched *.txt before the search stopped.\n[stopped after 0 s, so the list is incomplete; narrow the pattern or the path]');
    assert.equal((await none.grep('needle')).content, 'No matches in the 0 file(s) searched before the search stopped.\n[stopped after 0 s, so the results are incomplete; narrow the search (path, glob)]');
    // Within its time, nothing is said.
    assert.deepEqual(await new Files(box, { cwd: '/u' }).glob('*.txt'), { paths: ['/u/a.txt', '/u/b.txt', '/u/c.txt'], truncated: false });
  });

  it('lets the event loop run while it walks and matches for long', async () => {
    const box = memoryBox(Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`/y/f${i}`, ''])));
    const busy = () => {
      for (const end = performance.now() + 2; performance.now() < end; );
    };
    for (const search of [() => walk(box, '/y', {}, busy), () => ordered([...Array(200).keys()], 16, async () => null, busy)]) {
      let fired = -1;
      const t0 = performance.now();
      setTimeout(() => (fired = performance.now() - t0), 0);
      await search();
      const total = performance.now() - t0;
      assert.ok(fired >= 0 && fired < total / 2, `timer at ${fired.toFixed(0)} ms, search ${total.toFixed(0)} ms`);
    }
  });

  it('lets it run with a new task, not a timer (a hidden page runs timers once a second): setImmediate, else a channel', async () => {
    const box = memoryBox(Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`/y/f${i}`, ''])));
    const busy = () => {
      for (const end = performance.now() + 2; performance.now() < end; );
    };
    const g = globalThis as Record<string, unknown>;
    const saved = { setTimeout: g.setTimeout, setImmediate: g.setImmediate, MessageChannel: g.MessageChannel };
    const Channel = saved.MessageChannel as typeof MessageChannel;
    let timers = 0;
    let immediates = 0;
    let channels = 0;
    try {
      g.setTimeout = (...args: Parameters<typeof setTimeout>) => (timers++, (saved.setTimeout as typeof setTimeout)(...args));
      g.setImmediate = (cb: () => void) => (immediates++, (saved.setImmediate as typeof setImmediate)(cb));
      await walk(box, '/y', {}, busy);
      // As on a page: no setImmediate.
      g.setImmediate = undefined;
      g.MessageChannel = class extends Channel {
        constructor() {
          super();
          channels++;
        }
      };
      await ordered([...Array(100).keys()], 16, async () => null, busy);
    } finally {
      Object.assign(g, saved);
    }
    assert.deepEqual({ timers, sliced: immediates >= 2 && channels >= 2 }, { timers: 0, sliced: true }, `${immediates} immediates, ${channels} channels`);
  });
});

/** A box with files in memory, as much of one as Files and walk() read; `slow`: paths answered after so many ms. */
function memoryBox(files: Record<string, string>, slow: Record<string, number> = {}): H5Box {
  const nodes = new Map<string, string | null>([['/', null]]); // null: a directory
  for (const [path, text] of Object.entries(files)) {
    nodes.set(path, text);
    for (let d = path.slice(0, path.lastIndexOf('/')); d; d = d.slice(0, d.lastIndexOf('/'))) nodes.set(d, null);
  }
  const node = async (path: string) => {
    if (slow[path]) await new Promise((resolve) => setTimeout(resolve, slow[path]));
    const n = nodes.get(path);
    if (n === undefined) throw Object.assign(new Error(`${path}: no such file`), { name: 'H5BoxError', code: 'ENOENT' });
    return n;
  };
  const box = {
    exists: async (path: string) => nodes.has(path),
    stat: async (path: string) => {
      const n = nodes.get(path);
      if (n === undefined) throw Object.assign(new Error(`${path}: no such file`), { name: 'H5BoxError', code: 'ENOENT' });
      return { type: n === null ? 'directory' : 'file', size: n?.length ?? 0, mode: 0o644, mtimeMs: 0 };
    },
    readDirectory: async (dir: string) => {
      await node(dir);
      const prefix = dir === '/' ? '/' : `${dir}/`;
      return [...nodes]
        .filter(([p]) => p.startsWith(prefix) && p !== '/' && !p.slice(prefix.length).includes('/'))
        .map(([p, n]) => ({ name: p.slice(prefix.length), type: n === null ? 'directory' : 'file' }));
    },
    readFile: async (path: string, encoding?: string) => {
      const n = await node(path);
      if (n === null) throw Object.assign(new Error(`${path}: is a directory`), { name: 'H5BoxError', code: 'EISDIR' });
      return encoding ? n : enc(n);
    },
  };
  return box as unknown as H5Box;
}

/** A toolkit with checkpoints and nothing else. */
class Checkpoints extends Toolkit {
  readonly files = {} as FileOps;
  readonly jobs = {} as JobOps;
  readonly taken: number[] = [];
  readonly dropped: number[] = [];
  readonly restored: number[] = [];

  constructor(options: ToolkitOptions = {}) {
    super(options);
  }
  shell(): never {
    throw new Error('no shell here');
  }
  exec(): never {
    throw new Error('no exec here');
  }
  async close(): Promise<void> {}
  protected get audited(): boolean {
    return false;
  }
  async auditNote(): Promise<number> {
    return 0;
  }
  async checkpoint(): Promise<SnapshotInfo> {
    const id = this.taken.length + 1;
    this.taken.push(id);
    return { id, time: 0, inodes: 42, recorded: 42, bytes: 0, ms: 1 };
  }
  async rollback(id: number): Promise<RestoreInfo> {
    this.restored.push(id);
    return { changed: 3, killed: [5, 6], ms: 1 };
  }
  async dropCheckpoint(id: number): Promise<void> {
    this.dropped.push(id);
  }
  async checkpoints(): Promise<SnapshotInfo[]> {
    return [];
  }
}
