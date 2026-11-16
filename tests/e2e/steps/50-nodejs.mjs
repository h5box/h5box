// The experimental Node.js runtime in the browser: node started from the
// API and from the terminal, CommonJS modules, child processes, and an HTTP
// server that the page reaches through its portal (stopped at the end, after
// which its portal is gone). Skipped without /usr/bin/node in the demo's
// image (demo/apps/node.jsexe, built by tools/nodejs/build.mjs).
export default async function ({ page, step, assert, has, capture, type, expectOutput }) {
  if (!(await has('/usr/bin/node'))) return;
  const write = (file, text) => page.evaluate(([f, t]) => window.h5box.writeFile(f, t), [file, text]);

  await step('Node.js: scripts, modules and child processes (box.run)', async () => {
    await write('/tmp/njs/lib.js', "module.exports = (n) => n * 2;\n");
    await write('/tmp/njs/node_modules/dep/package.json', '{"name":"dep","main":"main.js"}');
    await write('/tmp/njs/node_modules/dep/main.js', "exports.name = 'dep';\n");
    await write(
      '/tmp/njs/main.js',
      "const cp = require('child_process');\n" +
        "const out = cp.execFileSync('/bin/echo', ['child']).toString().trim();\n" +
        "setTimeout(() => console.log(require('./lib')(21), require('dep').name, out, process.argv[2]), 1);\n",
    );
    const t0 = Date.now();
    const r = await capture('/usr/bin/node', ['/tmp/njs/main.js', 'arg']);
    assert.deepEqual(r, { code: 0, out: '42 dep child arg\n' });
    console.log(`  node script with a child process: ${Date.now() - t0} ms`);
  });

  await step('Node.js: node -p in the terminal', async () => {
    await type('node -p "[1, 2, 3].map((x) => x * 7).join()"\n');
    await expectOutput(/7,14,21/);
  });

  await step('Node.js: an http.createServer in the box, reached through its portal', async () => {
    const port = 18100;
    await write(
      '/tmp/njs/server.js',
      `require('http').createServer((req, res) => res.end('node says ' + req.url)).listen(${port}, () => console.log('listening'));\n`,
    );
    const body = await page.evaluate(async (port) => {
      let out = '';
      const proc = window.h5box.run('/usr/bin/node', ['/tmp/njs/server.js'], { onStdout: (d) => (out += new TextDecoder().decode(d)) });
      for (let i = 0; i < 400 && !out.includes('listening'); i++) await new Promise((r) => setTimeout(r, 25));
      try {
        const res = await fetch(window.h5box.portalUrl(port) + 'hello');
        return await res.text();
      } finally {
        await proc.kill();
        await proc.exited;
      }
    }, port);
    assert.equal(body, 'node says /hello');
    await page.waitForSelector(`#portals a[data-port="${port}"]`, { state: 'detached', timeout: 10000 });
  });
}
