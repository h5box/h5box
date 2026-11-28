#!/usr/bin/env node
// Runs the h5box relay (server.ts) from the command line.
//
//   node relay/main.ts --public-url https://relay.example --origin https://app.example
//
// Needs Node 22.18+ (it runs TypeScript directly) and `npm install`.

import { parseArgs } from 'node:util';
import { chooseToken, listenAddress, positive, tlsFiles, usageError } from '../src/node/guard.ts';
import { startRelay } from './server.ts';

const USAGE = `usage: node relay/main.ts [options]

  --listen HOST:PORT     address to listen on (default 127.0.0.1:8091)
  --public-url URL       where shares are published: https://<id>.<host of URL>/
                         (default http://localhost:PORT, https: with --tls-cert)
  --token TOKEN          the URL path prefix pages must use ([A-Za-z0-9._~-]; default:
                         $H5BOX_RELAY_TOKEN, else a random one; the URL is printed at start)
  --no-token             serve on "/" (only behind an authenticating proxy)
  --origin ORIGIN        a browser origin allowed to share; repeat it, or "*" for any
  --max-clients N        pages connected at once (default 256)
  --max-per-client N     pages connected at once per client address (default 16)
  --max-shares N         shares per page connection (default 8)
  --max-connections N    public connections to shares at once (default 512)
  --max-pending N        connections still sending their first request (anyone's), at once (default 128)
  --max-pending-per-client N   the same per client address, an IPv6 /64 (default 32). Behind a
                         reverse proxy all clients have its address: raise this and --max-per-client
  --max-per-share N      public connections at once per share (default 64)
  --max-header-bytes N   largest head of a first request (default 16384)
  --head-timeout SEC     time to send the head of the first request (default 10)
  --idle-timeout SEC     close public connections idle this long (default 600)
  --tls-cert FILE --tls-key FILE   serve https: and wss: directly (a certificate for
                         the domain and *.domain)
  --quiet                do not log shares and refusals`;

let args: ReturnType<typeof parse>;
function parse() {
  return parseArgs({
    options: {
      listen: { type: 'string', default: '127.0.0.1:8091' },
      'public-url': { type: 'string' },
      token: { type: 'string' },
      'no-token': { type: 'boolean', default: false },
      origin: { type: 'string', multiple: true, default: [] },
      'max-clients': { type: 'string', default: '256' },
      'max-per-client': { type: 'string', default: '16' },
      'max-shares': { type: 'string', default: '8' },
      'max-connections': { type: 'string', default: '512' },
      'max-per-share': { type: 'string', default: '64' },
      'max-pending': { type: 'string', default: '128' },
      'max-pending-per-client': { type: 'string', default: '32' },
      'max-header-bytes': { type: 'string', default: '16384' },
      'head-timeout': { type: 'string', default: '10' },
      'idle-timeout': { type: 'string', default: '600' },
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
  usageError((err as Error).message, USAGE);
}
if (args.help) {
  console.log(USAGE);
  process.exit(0);
}

const { host, port } = listenAddress(args.listen);
const { token, generated } = chooseToken(args.token ?? process.env.H5BOX_RELAY_TOKEN, args['no-token']);
const publicUrl = args['public-url'];
if (publicUrl !== undefined && !/^https?:\/\/[^/]+\/?$/.test(publicUrl)) usageError(`--public-url: expected http(s)://HOST[:PORT], got ${publicUrl}`);

const relay = await startRelay({
  host,
  port,
  publicUrl,
  token,
  origins: args.origin,
  maxClients: positive('max-clients', args['max-clients']),
  maxPerClient: positive('max-per-client', args['max-per-client']),
  maxShares: positive('max-shares', args['max-shares']),
  maxConnections: positive('max-connections', args['max-connections']),
  maxPerShare: positive('max-per-share', args['max-per-share']),
  maxPending: positive('max-pending', args['max-pending']),
  maxPendingPerClient: positive('max-pending-per-client', args['max-pending-per-client']),
  maxHeaderBytes: positive('max-header-bytes', args['max-header-bytes']),
  headTimeoutMs: positive('head-timeout', args['head-timeout']) * 1000,
  idleTimeoutMs: positive('idle-timeout', args['idle-timeout']) * 1000,
  tls: tlsFiles(args['tls-cert'], args['tls-key']),
  log: args.quiet ? undefined : (line) => console.error(`${new Date().toISOString()} ${line}`),
});
// The URL holds the token: it is printed for the operator, never logged per connection.
console.error(`h5box relay listening on ${host.includes(':') ? `[${host}]` : host}:${relay.port}; pages share through ${relay.url}${generated ? ' (random token)' : ''}`);
console.error(`shares are published as ${new URL(relay.publicUrl).protocol}//<id>.${new URL(relay.publicUrl).host}/`);
if (token === null) console.error('warning: no token: anyone who can reach this port can publish through it');
if (args.origin.length === 0) console.error('note: no --origin given: browsers are refused');
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => void relay.close().then(() => process.exit(0)));
}
