// Stack traces of the Node.js runtime in each browser's engine: Node's lib/
// and npm's dependencies expect V8's (src/nodejs/stack.ts makes them so in
// SpiderMonkey and JavaScriptCore). The cases (tests/integration/stack-cases.ts,
// which the Node.js host runs too): uncaught errors and console.log print as
// Node does; Error.captureStackTrace, prepareStackTrace's CallSites and
// stackTraceLimit behave as in V8; code that finds its caller by the stack
// does (agent-base, the WASI warning, import() in a Function,
// util.getCallSites), as far as the engine's frames name files. The page
// boots a box of its own with jsExecutables. Skipped without /usr/bin/node.

import { FILES_CASE, STACK_CASES, STACK_FILES } from '../../integration/stack-cases.ts';

export default async function ({ page, step, assert, has, requested }) {
  if (!(await has('/usr/bin/node'))) return;
  const seen = requested.length;
  const run = (args) =>
    page.evaluate(async (args) => {
      let out = '';
      const code = await window.stackbox.run('/usr/bin/node', args, {
        cwd: '/root',
        onStdout: (d) => (out += new TextDecoder().decode(d)),
        onStderr: (d) => (out += new TextDecoder().decode(d)),
      });
      return { code, out };
    }, args);

  try {
    await step("Node.js stacks: errors print as in Node, V8's stack trace API, callers found by the stack", async () => {
      await page.evaluate(async (files) => {
        window.stackbox = await window.boot({ rootfs: new URL('rootfs.h5img', location.href).href, jsExecutables: true });
        for (const [file, text] of Object.entries(files)) await window.stackbox.writeFile(file, text);
      }, STACK_FILES);
      const probe = await run(FILES_CASE);
      assert.match(probe.out, /^(true|false)\n$/, probe.out);
      const files = probe.out === 'true\n';
      for (const c of STACK_CASES) {
        const r = await run(c.args);
        const out = c.out(files);
        assert.equal(r.code, c.code, `${c.name}: ${r.out}`);
        if (typeof out === 'string') assert.equal(r.out, out, c.name);
        else for (const pattern of out) assert.match(r.out, pattern, `${c.name}: ${r.out}`);
      }
      console.log(`  frames of programs ${files ? 'name their files' : 'have no files (JavaScriptCore)'}`);
    });
  } finally {
    await page.evaluate(async () => {
      await window.stackbox?.shutdown();
      delete window.stackbox;
    });
    // The runner checks one worker-script download per page load: the second box's is not one of those.
    for (let i = requested.length - 1; i >= seen; i--) {
      if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
    }
  }
}
