#!/usr/bin/env node
// Runs the h5box gateway (server.ts), a Wisp server, from the command line.
//
//   node gateway/main.ts --origin https://app.example.com
//
// Needs Node 22.18+ (it runs TypeScript directly) and `npm install`.

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { PortSet } from '../src/node/netpolicy.ts';
import { startGateway } from './server.ts';

const USAGE = `usage: node gateway/main.ts [options]

  --listen HOST:PORT     address to listen on (default 127.0.0.1:8090)
  --token TOKEN          the URL path prefix clients must use ([A-Za-z0-9._~-]; default:
                         $H5BOX_GATEWAY_TOKEN, else a random one; the URL is printed at start)
  --no-token             serve on "/" (only behind an authenticating proxy)
  --origin ORIGIN        a browser origin allowed to connect; repeat it, or "*" for any
  --allow-private        also reach loopback, private and link-local addresses
  --ports LIST           only these destination ports, e.g. 80,443,8000-8999
  --max-connections N    WebSockets open at once (default 256)
  --max-per-client N     WebSockets open at once per client address (default 16)
  --max-streams N        connections open at once per WebSocket (default 64)
  --idle-timeout SEC     close WebSockets and connections idle this long (default 600)
  --connect-timeout SEC  give up connecting after this long (default 30)
  --tls-cert FILE --tls-key FILE   serve wss: directly
  --quiet                do not log connections`;

let args: ReturnType<typeof parse>;
function parse() {
  return parseArgs({
    options: {
      listen: { type: 'string', default: '127.0.0.1:8090' },
      token: { type: 'string' },
      'no-token': { type: 'boolean', default: false },
      origin: { type: 'string', multiple: true, default: [] },
      'allow-private': { type: 'boolean', default: false },
      ports: { type: 'string' },
      'max-connections': { type: 'string', default: '256' },
      'max-per-client': { type: 'string', default: '16' },
      'max-streams': { type: 'string', default: '64' },
      'idle-timeout': { type: 'string', default: '600' },
      'connect-timeout': { type: 'string', default: '30' },
      'tls-cert': { type: 'string' },
      'tls-key': { type: 'string' },
      quiet: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  }).values;
}
try {
  args = parse();
} catch (err) {
  console.error(`${(err as Error).message}\n\n${USAGE}`);
  process.exit(2);
}
if (args.help) {
  console.log(USAGE);
  process.exit(0);
}

const number = (name: string, value: string): number => {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    console.error(`--${name}: not a positive number: ${value}`);
    process.exit(2);
  }
  return n;
};
const listen = /^(.*):(\d+)$/.exec(args.listen);
if (!listen) {
  console.error(`--listen: expected HOST:PORT, got ${args.listen}`);
  process.exit(2);
}
let token: string | null = args.token ?? process.env.H5BOX_GATEWAY_TOKEN ?? null;
let generated = false;
if (args['no-token']) token = null;
else if (!token) {
  token = randomBytes(24).toString('base64url');
  generated = true;
}
if ((args['tls-cert'] === undefined) !== (args['tls-key'] === undefined)) {
  console.error('--tls-cert and --tls-key go together');
  process.exit(2);
}

const gateway = await startGateway({
  host: listen[1].replace(/^\[(.*)\]$/, '$1'),
  port: Number(listen[2]),
  token,
  origins: args.origin,
  allowPrivate: args['allow-private'],
  ports: args.ports ? new PortSet(args.ports) : null,
  maxConnections: number('max-connections', args['max-connections']),
  maxPerClient: number('max-per-client', args['max-per-client']),
  maxStreams: number('max-streams', args['max-streams']),
  idleTimeoutMs: number('idle-timeout', args['idle-timeout']) * 1000,
  connectTimeoutMs: number('connect-timeout', args['connect-timeout']) * 1000,
  tls: args['tls-cert'] ? { cert: readFileSync(args['tls-cert']), key: readFileSync(args['tls-key'] as string) } : undefined,
  log: args.quiet ? undefined : (line) => console.error(`${new Date().toISOString()} ${line}`),
  wispLogLevel: args.quiet ? 'warn' : 'info',
});
// The URL holds the token: it is printed for the operator, never logged per connection.
console.error(`h5box gateway (Wisp) listening; clients connect to ${gateway.url}${generated ? ' (random token)' : ''}`);
if (token === null) console.error('warning: no token: anyone who can reach this port can use it');
if (args.origin.length === 0) console.error('note: no --origin given: browsers are refused');
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => void gateway.close().then(() => process.exit(0)));
}
