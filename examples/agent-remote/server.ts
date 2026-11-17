// The smallest agent server for boxes in browser tabs, with their tools as
// an MCP server (sidecar.ts). Two ways to run it:
//
// Demo, one user, everything on this machine (npm run build first):
//   node examples/agent-remote/server.ts [--listen 127.0.0.1:8095] [--stdio]
//   GET /               a page that boots a box (the demo's image) and serves it here;
//                       each load of it gets a token of its own
//   GET /dist/..., /rootfs.h5img   h5box's scripts and the image
//   POST /mcp           MCP (Streamable HTTP) for that page's box; --stdio: on stdin/stdout instead
//
// Sidecar for a backend in any language, many users:
//   H5BOX_TOKEN_SECRET=... H5BOX_MCP_KEY=... node examples/agent-remote/server.ts \
//     --listen 0.0.0.0:8095 --origin https://app.example
//   pages connect to ws(s)://<host>/ with a token the backend signs (HS256 JWT:
//   sub = the identity, such as an agent run's id; exp; jti), one per connection;
//   the backend's MCP client uses http://<host>/mcp/<identity>/<box> with
//   "Authorization: Bearer $H5BOX_MCP_KEY" (without a key: from this machine only).
//   --stdio --identity <id> [--box <name>] serves one box's tools on stdin/stdout.
//
// docs/agent-remote.md explains it all.

import { randomBytes } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { createServer as staticServer } from '../../scripts/serve.mjs';
import { listenAddress } from '../../src/node/guard.ts';
import { createMcpServer } from '../../src/agent/mcp.ts';
import { createSidecar, jwtCredentials } from './sidecar.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const opt = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const all = (name: string) => args.flatMap((a, i) => (a === name ? [args[i + 1]] : []));
const { host, port } = listenAddress(opt('--listen') ?? '127.0.0.1:8095');
const stdio = args.includes('--stdio');
const secret = process.env.H5BOX_TOKEN_SECRET;
// With --stdio, stdout belongs to MCP.
const log = (line: string) => console.error(`[agent-remote] ${line}`);

/** Demo: tokens handed out with the page, each authenticating as "local". */
const tokens = new Set<string>();
const demo = { identity: 'local', name: 'box' };
const box = secret ? { identity: opt('--identity') ?? '', name: opt('--box') ?? 'box' } : demo;
if (secret && stdio && !box.identity) {
  console.error('--stdio with H5BOX_TOKEN_SECRET needs --identity <id> (and --box <name>, default box)');
  process.exit(2);
}

const page = (token: string) => `<!doctype html>
<meta charset="utf-8"><title>h5box agent sandbox</title>
<style>body{font:15px system-ui;margin:2em}</style>
<h1>Agent sandbox</h1><p id="status">booting the box...</p>
<script type="module">
import { boot } from '/dist/h5box.js';
import { AgentToolkit, serveToolkit, webSocketTransport } from '/dist/agent.js';
const status = document.getElementById('status');
const box = await boot({ rootfs: '/rootfs.h5img' });
const kit = new AgentToolkit(box, { cwd: '/root' });
const server = serveToolkit(kit, () => webSocketTransport('ws://' + location.host + '/'), { credential: ${JSON.stringify(token)} });
server.onStatus((state, why) => (status.textContent = state + ': ' + why));
window.h5box = box;
</script>`;

const serveDist = staticServer(path.join(root, 'dist')).listeners('request')[0] as http.RequestListener;
const serveDemo = staticServer(path.join(root, 'demo')).listeners('request')[0] as http.RequestListener;
/** The demo's page and files. */
function demoRoutes(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (url.pathname === '/') {
    const token = randomBytes(24).toString('base64url');
    tokens.add(token);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cache-Control': 'no-store',
    });
    res.end(page(token));
  } else if (url.pathname.startsWith('/dist/')) {
    req.url = url.pathname.slice('/dist'.length);
    serveDist(req, res);
  } else if (url.pathname === '/rootfs.h5img') serveDemo(req, res);
  else return false;
  return true;
}

const sidecar = createSidecar(
  secret
    ? { authenticate: jwtCredentials(secret), origins: all('--origin'), mcpKey: process.env.H5BOX_MCP_KEY, log }
    : {
        authenticate: (credential) => (credential !== undefined && tokens.has(credential) ? demo.identity : false),
        origins: [`http://127.0.0.1:${port}`, `http://localhost:${port}`],
        defaultBox: demo,
        routes: demoRoutes,
        log,
      },
);
sidecar.hub.onToolkit((kit) => {
  log(`${kit.identity}/${kit.name} connected (instance ${kit.instance.slice(0, 6)}, allows ${kit.tools.join(', ')})`);
  kit.onStatus((state, why) => log(`${kit.identity}/${kit.name}: ${state} (${why})`));
});

sidecar.server.listen(port, host, async () => {
  if (!secret) log(`open http://127.0.0.1:${port}/ in a browser to start a box`);
  else log(`pages: ws://${host}:${port}/ (origins ${all('--origin').join(', ') || 'none'}); MCP: http://${host}:${port}/mcp/<identity>/<box>`);
  if (stdio) {
    await createMcpServer(() => sidecar.hub.toolkit(box.identity, box.name, { timeoutMs: 30000 })).connect(new StdioServerTransport());
    log(`MCP on stdin/stdout, for ${box.identity}/${box.name}`);
  } else if (!secret) log(`MCP (Streamable HTTP): http://127.0.0.1:${port}/mcp`);
});
