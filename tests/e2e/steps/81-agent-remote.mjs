// The agent tools across a connection, with the box in the page: the page
// (dist/agent.js) serves the demo's box over a WebSocket it opens to a
// server started here (a ToolkitHub, as an agent's backend would run one);
// the server runs commands in the box, writes and reads files back, and
// cancels a command; then the page stops serving and the server is told the
// box is gone. Needs BusyBox (the shell session needs bash or ash).

import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export default async function ({ page, step, assert, root, has }) {
  if (!(await has('/bin/busybox'))) return;
  const src = (p) => import(pathToFileURL(path.join(root, p)).href);
  const { ToolkitHub, webSocketTransport, runTool } = await src('src/agent/index.ts');
  const { WebSocketServer } = await import('ws');

  const token = randomBytes(16).toString('hex');
  const hub = new ToolkitHub({ authenticate: (c) => (c === token ? 'e2e' : false) });
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: 1 << 20 });
  await new Promise((resolve) => wss.once('listening', resolve));
  const origins = [];
  wss.on('connection', async (ws, req) => {
    origins.push(req.headers.origin);
    hub.accept(await webSocketTransport(ws)).catch(() => {});
  });
  const socketUrl = `ws://127.0.0.1:${wss.address().port}/`;

  try {
    await step('agent remote: the page serves its box to a server over a WebSocket; the server runs commands and reads files back', async () => {
      const state = await page.evaluate(
        async ({ socketUrl, token }) => {
          const agent = await import(new URL('dist/agent.js', location.href).href);
          const kit = new agent.AgentToolkit(window.h5box, { cwd: '/tmp', timeoutMs: 30000, killGraceMs: 500 });
          window.agentRemote = { kit, server: agent.serveToolkit(kit, () => agent.webSocketTransport(socketUrl), { credential: token, name: 'page' }) };
          await window.agentRemote.server.ready;
          return window.agentRemote.server.state;
        },
        { socketUrl, token },
      );
      assert.equal(state, 'online');
      assert.equal(origins[0], new URL(page.url()).origin, 'the browser said where the connection came from');
      const kit = await hub.toolkit('e2e', 'page');
      const uname = await kit.exec('uname -sm');
      assert.equal(uname.stdout, 'Linux wasm32\n');
      assert.deepEqual(await runTool(kit, 'bash', { command: 'mkdir -p /tmp/agent-remote && cd /tmp/agent-remote && printf "a\\nb\\n" > made.txt && wc -l < made.txt' }), { content: '2', isError: false });
      assert.equal((await kit.files.readText('made.txt')).text, 'a\nb\n');
      const data = randomBytes(3 << 20);
      await kit.upload('/tmp/agent-remote/data.bin', data);
      assert.equal((await kit.exec('wc -c < /tmp/agent-remote/data.bin')).stdout.trim(), String(data.byteLength));
      assert.ok(Buffer.from(await kit.readBytes('/tmp/agent-remote/data.bin')).equals(data), 'the file came back byte for byte');
      assert.equal((await runTool(kit, 'grep', { pattern: '^b$', glob: '*.txt' })).content, '/tmp/agent-remote/made.txt:2:b');
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 300);
      const cancelled = await kit.bash('sleep 30', { signal: ac.signal });
      assert.equal(cancelled.isError, true);
      assert.match(cancelled.content, /cancelled/);
      assert.equal((await kit.bash('pwd')).content, '/tmp/agent-remote', 'the session outlived the cancel');
    });

    await step('agent remote: when the page stops serving, the server is told the box is gone', async () => {
      const kit = await hub.toolkit('e2e', 'page');
      await page.evaluate(async () => {
        await window.agentRemote.kit.close();
        await window.agentRemote.server.close('the test is over');
        await window.h5box.remove('/tmp/agent-remote', { recursive: true });
      });
      for (let i = 0; i < 100 && kit.state !== 'lost'; i++) await new Promise((r) => setTimeout(r, 20));
      assert.equal(kit.state, 'lost');
      assert.match(kit.lostReason, /the test is over/);
      await assert.rejects(kit.exec('true'), { code: 'box_lost' });
    });
  } finally {
    await page.evaluate(() => window.agentRemote?.server.close()).catch(() => {});
    hub.close();
    await new Promise((resolve) => wss.close(resolve));
  }
}
