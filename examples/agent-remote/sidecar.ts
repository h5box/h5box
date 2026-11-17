// An agent server that a backend in any language uses through MCP: the
// pages of many users connect to it and serve their boxes (serveToolkit),
// and each MCP request names the box it is for in its path,
// /mcp/<identity>/<box>: the identity a page's credential authenticated as
// (the backend's own id for an agent run, or a user) and the box's name on
// that page. server.ts runs it; tests/integration/agent-remote.test.ts too.
//
// Pages connect to "/" with a WebSocket (admitted by src/node/guard.ts: the
// browser origins allowed, connection limits) and show a credential in
// hello: by default an HS256 JWT the backend signs (jwtCredentials). MCP
// requests carry the key the backend was given (Authorization: Bearer), or,
// without one, must come from this machine.

import { timingSafeEqual, createHash } from 'node:crypto';
import http from 'node:http';
import type { Duplex } from 'node:stream';
import { jwtVerify } from 'jose';
import { localhostHostValidation, localhostOriginValidation, toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { WebSocketServer } from 'ws';
import { Guard } from '../../src/node/guard.ts';
import { ToolkitHub, webSocketTransport, type HubOptions, type WebSocketLike } from '../../src/agent/index.ts';
import { createMcpServer } from '../../src/agent/mcp.ts';

export interface SidecarOptions {
  /** Checks a page's credential; the identity its boxes belong to, or false. */
  authenticate: HubOptions['authenticate'];
  /** Browser origins pages may connect from ("*": any); clients that send no Origin need only the credential. */
  origins: string[];
  /** The key MCP requests must carry (Authorization: Bearer). Without one, only requests from this machine (Host and Origin checked). */
  mcpKey?: string;
  /** The box that requests to /mcp itself are for (a single page's, as in the demo). */
  defaultBox?: { identity: string; name: string };
  /** Milliseconds an MCP call waits for its box's page to connect. Default 30000. */
  waitMs?: number;
  /** Other HTTP requests (the demo's page and files): true if answered. */
  routes?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean;
  log?: (line: string) => void;
}

export interface Sidecar {
  server: http.Server;
  hub: ToolkitHub;
  close(): Promise<void>;
}

/**
 * Credentials that are HS256 JWTs signed with `secret`, each used once: `sub`
 * is the identity, `exp` (at most `maxAgeS` ahead) and `jti` are required.
 */
export function jwtCredentials(secret: string, { maxAgeS = 600 } = {}): HubOptions['authenticate'] {
  const key = new TextEncoder().encode(secret);
  /** jti of tokens used, until they expire. */
  const used = new Map<string, number>();
  return async (credential) => {
    if (!credential) return false;
    const { payload } = await jwtVerify(credential, key, { algorithms: ['HS256'], requiredClaims: ['sub', 'exp', 'jti'] });
    const now = Date.now() / 1000;
    for (const [jti, exp] of used) if (exp < now) used.delete(jti);
    if (payload.exp! - now > maxAgeS || used.has(payload.jti!)) return false;
    used.set(payload.jti!, payload.exp!);
    return payload.sub!;
  };
}

const digest = (s: string) => createHash('sha256').update(s).digest();

/** The box an MCP request is for: /mcp/<identity>/<box> (box "box" if left out), or /mcp for the default one. */
export function mcpTarget(pathname: string, fallback?: { identity: string; name: string }): { identity: string; name: string } | null {
  const parts = pathname.split('/').filter(Boolean);
  if (parts[0] !== 'mcp' || parts.length > 3) return null;
  if (parts.length === 1) return fallback ?? null;
  try {
    return { identity: decodeURIComponent(parts[1]), name: parts[2] ? decodeURIComponent(parts[2]) : 'box' };
  } catch {
    return null;
  }
}

export function createSidecar(options: SidecarOptions): Sidecar {
  const log = options.log ?? (() => {});
  const hub = new ToolkitHub({ authenticate: options.authenticate, log });
  const waitMs = options.waitMs ?? 30000;
  // One MCP server per request (stateless), for the box its path names; tools
  // the page does not allow are left out once the box is there.
  const mcp = toNodeHandler(
    createMcpHandler((ctx) => {
      const where = mcpTarget(new URL(ctx.requestInfo!.url).pathname, options.defaultBox)!;
      const now = hub.toolkits(where.identity).find((k) => k.name === where.name);
      return createMcpServer(now ?? (() => hub.toolkit(where.identity, where.name, { timeoutMs: waitMs })));
    }),
  );
  const checkHost = localhostHostValidation();
  const checkOrigin = localhostOriginValidation();
  const authorized = (req: http.IncomingMessage, res: http.ServerResponse): boolean => {
    if (!options.mcpKey) return checkHost(req, res) && checkOrigin(req, res);
    if (timingSafeEqual(digest(req.headers.authorization ?? ''), digest(`Bearer ${options.mcpKey}`))) return checkOrigin(req, res);
    res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end('unauthorized');
    return false;
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/mcp' || url.pathname.startsWith('/mcp/')) {
      if (!authorized(req, res)) return;
      if (!mcpTarget(url.pathname, options.defaultBox)) return void res.writeHead(404).end('use /mcp/<identity>/<box>');
      return void mcp(req, res);
    }
    if (!options.routes?.(req, res)) res.writeHead(404).end('not found');
  });

  // Pages: WebSockets to "/", admitted by the guard the gateway and the relay use.
  const guard = new Guard({ token: null, origins: options.origins, maxConnections: 1000, maxPerClient: 20, log });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
  server.on('upgrade', (req, socket: Duplex, head) => {
    if (!guard.admit(req, socket)) return;
    wss.handleUpgrade(req, socket, head, async (ws) => {
      hub.accept(await webSocketTransport(ws as unknown as WebSocketLike)).catch((err) => log(`a page's connection ended before its handshake: ${err.message}`));
    });
  });

  return {
    server,
    hub,
    async close() {
      hub.close();
      guard.destroyAll();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
