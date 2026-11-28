#!/usr/bin/env node
// Runs the h5box gateway (server.ts), a Wisp server, from the command line.
//
//   node gateway/main.ts --origin https://app.example.com
//
// Needs Node 22.18+ (it runs TypeScript directly) and `npm install`.

import { parseArgs } from 'node:util';
import { chooseToken, listenAddress, positive, tlsFiles, usageError } from '../src/node/guard.ts';
import { NetSet, PortSet } from '../src/node/netpolicy.ts';
import { startGateway } from './server.ts';

const USAGE = `usage: node gateway/main.ts [options]

  --listen HOST:PORT     address to listen on (default 127.0.0.1:8090)
  --token TOKEN          the URL path prefix clients must use ([A-Za-z0-9._~-]; default:
                         $H5BOX_GATEWAY_TOKEN, else a random one; the URL is printed at start)
  --no-token             serve on "/" (only behind an authenticating proxy)
  --origin ORIGIN        a browser origin allowed to connect; repeat it, or "*" for any
  --allow-private        also reach loopback, private and link-local addresses
  --allow-net CIDR       also reach this one network of the private kind; repeat it. For a host
                         whose resolver answers with stand-in addresses of a local proxy
                         ("fake-IP" proxies): --allow-net 198.18.0.0/15
  --ports LIST           only these destination ports, e.g. 80,443,8000-8999
  --allow-host PATTERN   only these destinations as the client names them (TCP and UDP), checked
                         before resolving: a name, *.example.com, an address; repeat it
  --allow-udp LIST       let UDP datagrams go to these destination ports, e.g. 53,123 (UDP is off
                         without it). The destination policy applies as to TCP. List 443 only
                         to allow QUIC (HTTP/3); 53 lets boxes ask any DNS server directly
  --udp-pps N            UDP datagrams per second per WebSocket, each way; more are dropped (default 50)
  --udp-bytes N          UDP bytes per second per WebSocket, each way (default 32768)
  --max-connections N    WebSockets open at once (default 256)
  --max-per-client N     WebSockets open at once per client address (default 16)
  --max-streams N        connections and UDP streams open at once per WebSocket (default 64)
  --max-pending N        connections not yet past their request for a WebSocket (anyone's), at once
                         (default 64)
  --max-pending-per-client N   the same per client address, an IPv6 /64 (default 16). Behind a
                         reverse proxy all clients have its address: raise this and --max-per-client
  --head-timeout SEC     time a connection has to ask for a WebSocket (default 10)
  --idle-timeout SEC     close WebSockets and connections idle this long (default 600;
                         UDP streams at most 120)
  --connect-timeout SEC  give up connecting after this long (default 30)
  --tls-cert FILE --tls-key FILE   serve wss: directly
  --quiet                log only the start and fatal errors (no refusals, no limits reached)
  --verbose              also log the destination of each stream (host, port, address): what
                         clients visit. Without it no destination is logged`;

let args: ReturnType<typeof parse>;
function parse() {
  return parseArgs({
    options: {
      listen: { type: 'string', default: '127.0.0.1:8090' },
      token: { type: 'string' },
      'no-token': { type: 'boolean', default: false },
      origin: { type: 'string', multiple: true, default: [] },
      'allow-private': { type: 'boolean', default: false },
      'allow-net': { type: 'string', multiple: true, default: [] },
      'allow-host': { type: 'string', multiple: true, default: [] },
      ports: { type: 'string' },
      'allow-udp': { type: 'string' },
      'udp-pps': { type: 'string', default: '50' },
      'udp-bytes': { type: 'string', default: '32768' },
      'max-connections': { type: 'string', default: '256' },
      'max-per-client': { type: 'string', default: '16' },
      'max-streams': { type: 'string', default: '64' },
      'max-pending': { type: 'string', default: '64' },
      'max-pending-per-client': { type: 'string', default: '16' },
      'head-timeout': { type: 'string', default: '10' },
      'idle-timeout': { type: 'string', default: '600' },
      'connect-timeout': { type: 'string', default: '30' },
      'tls-cert': { type: 'string' },
      'tls-key': { type: 'string' },
      quiet: { type: 'boolean', default: false },
      verbose: { type: 'boolean', default: false },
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
if (args.quiet && args.verbose) usageError('--quiet and --verbose: give one', USAGE);

const { host, port } = listenAddress(args.listen);
const { token, generated } = chooseToken(args.token ?? process.env.H5BOX_GATEWAY_TOKEN, args['no-token']);

const gateway = await startGateway({
  host,
  port,
  token,
  origins: args.origin,
  allowPrivate: args['allow-private'],
  allowNets: args['allow-net'].length > 0 ? new NetSet(args['allow-net'].join(',')) : null,
  ports: args.ports ? new PortSet(args.ports) : null,
  allowHosts: args['allow-host'].length > 0 ? args['allow-host'] : null,
  udpPorts: args['allow-udp'] ? new PortSet(args['allow-udp']) : null,
  udpPacketsPerSec: positive('udp-pps', args['udp-pps']),
  udpBytesPerSec: positive('udp-bytes', args['udp-bytes']),
  maxConnections: positive('max-connections', args['max-connections']),
  maxPerClient: positive('max-per-client', args['max-per-client']),
  maxStreams: positive('max-streams', args['max-streams']),
  maxPending: positive('max-pending', args['max-pending']),
  maxPendingPerClient: positive('max-pending-per-client', args['max-pending-per-client']),
  headTimeoutMs: positive('head-timeout', args['head-timeout']) * 1000,
  idleTimeoutMs: positive('idle-timeout', args['idle-timeout']) * 1000,
  connectTimeoutMs: positive('connect-timeout', args['connect-timeout']) * 1000,
  tls: tlsFiles(args['tls-cert'], args['tls-key']),
  log: args.quiet ? undefined : (line) => console.error(`${new Date().toISOString()} ${line}`),
  verbose: args.verbose,
});
// The URL holds the token: it is printed for the operator, never logged per connection.
console.error(`h5box gateway (Wisp) listening; clients connect to ${gateway.url}${generated ? ' (random token)' : ''}`);
if (token === null) console.error('warning: no token: anyone who can reach this port can use it');
if (args.origin.length === 0) console.error('note: no --origin given: browsers are refused');
if (args['allow-udp']) {
  console.error(`UDP to ports ${args['allow-udp']}, at most ${args['udp-pps']} datagrams and ${args['udp-bytes']} bytes per second per WebSocket each way`);
}
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => void gateway.close().then(() => process.exit(0)));
}
