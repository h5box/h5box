// Two ways out of the box at once: the fetch network (fetch.ts) and a
// gateway (wisp.ts). With a gateway, only the hosts named for fetch (`hosts`,
// and those whose requests get headers added) go through fetch(); every
// other connection, and UDP, goes through the gateway as before. The fetch
// network's own endpoints (FETCH_ADDRESS) are always its.
//
// The outbound allowlist (`allow`) holds on both ways: the fetch network
// checks the host of each connection and where redirects end (fetch.ts),
// AllowedBackend checks every connection and datagram the gateway would
// carry, by the name the program asked for (a stand-in address's name; an
// address literal only if listed). The gateway checks again with
// --allow-host, where the box cannot reach.

import { FETCH_ADDRESS } from './addr.ts';
import type { BackendKernel, DatagramEndpoint, DatagramSink, NetBackend, NetConnection, NetSink } from './backend.ts';
import { FetchBackend, type FetchNetOptions } from './fetch.ts';
import { anyHostMatches } from './fetch-rules.ts';
import { NetError } from './backend.ts';
import { parseUpstream } from './dns.ts';

export class RouteBackend implements NetBackend {
  private readonly fetch: FetchBackend;
  private readonly gateway: NetBackend;
  private readonly hosts: string[];
  readonly datagram?: (sink: DatagramSink) => DatagramEndpoint;

  constructor(fetch: FetchBackend, gateway: NetBackend, hosts: string[]) {
    this.fetch = fetch;
    this.gateway = gateway;
    this.hosts = hosts;
    if (gateway.datagram) this.datagram = (sink) => (gateway.datagram as NonNullable<NetBackend['datagram']>)(sink);
  }

  /** Whether connections to `host` go through fetch(). */
  viaFetch(host: string): boolean {
    return host === FETCH_ADDRESS || anyHostMatches(this.hosts, host);
  }

  connect(host: string, port: number, sink: NetSink, window: number): Promise<NetConnection> {
    return (this.viaFetch(host) ? this.fetch : this.gateway).connect(host, port, sink, window);
  }

  attach(kernel: BackendKernel): void {
    this.fetch.attach(kernel);
    this.gateway.attach?.(kernel);
  }

  environment(): Promise<Record<string, string>> {
    return this.fetch.environment();
  }

  close(): void {
    this.fetch.close();
    this.gateway.close?.();
  }
}

/**
 * A gateway's connections and datagrams, only to the hosts of an allowlist
 * (null: any), each connection on the kernel's record (NetRecord).
 */
export class AllowedBackend implements NetBackend {
  private readonly inner: NetBackend;
  private readonly allow: readonly string[] | null;
  private kernel: BackendKernel | null = null;
  readonly datagram?: (sink: DatagramSink) => DatagramEndpoint;

  constructor(inner: NetBackend, allow: readonly string[] | null) {
    this.inner = inner;
    this.allow = allow;
    const datagram = inner.datagram?.bind(inner);
    if (datagram && allow) {
      this.datagram = (sink) => {
        const endpoint = datagram(sink);
        return {
          send: (host, port, data) => {
            if (anyHostMatches(allow, host)) return endpoint.send(host, port, data);
            queueMicrotask(() => sink.onError(host, port, 'EPERM'));
            return true;
          },
          close: () => endpoint.close(),
        };
      };
    } else if (datagram) {
      this.datagram = datagram;
    }
  }

  connect(host: string, port: number, sink: NetSink, window: number): Promise<NetConnection> {
    const allowed = !this.allow || anyHostMatches(this.allow, host);
    this.kernel?.record({ kind: 'connect', time: Date.now(), host, port, route: allowed ? 'gateway' : 'refused' }, sink); // wall clock: a record's time
    if (!allowed) return Promise.reject(new NetError('EPERM', `${host} is not in the allowlist`));
    return this.inner.connect(host, port, sink, window);
  }

  attach(kernel: BackendKernel): void {
    this.kernel = kernel;
    this.inner.attach?.(kernel);
  }

  environment(): Promise<Record<string, string>> {
    return this.inner.environment?.() ?? Promise.resolve({});
  }

  close(): void {
    this.inner.close?.();
  }
}

/** The fetch network's settings, with the hosts it takes over from a gateway (RouteBackend). */
export interface FetchConfig extends Omit<FetchNetOptions, 'allow'> {
  hosts?: string[];
}

/**
 * The way out of the box: a gateway, the fetch network, or both; undefined:
 * none. `allow`: the only hosts reachable either way (the upstream resolver,
 * `dns`, is allowed with them). Either way records what became of each
 * request or connection (NetStack.onRecord).
 */
export function outboundBackend(gateway: NetBackend | null, fetch: FetchConfig | null, opts: { allow?: string[]; dns?: string } = {}): NetBackend | undefined {
  const upstream = opts.dns ? parseUpstream(opts.dns)?.host : undefined;
  const allow = opts.allow && [...opts.allow, ...(upstream ? [upstream] : [])];
  const way = gateway && new AllowedBackend(gateway, allow ?? null);
  if (!fetch) return way ?? undefined;
  const net = new FetchBackend({ ...fetch, allow });
  return way ? new RouteBackend(net, way, [...(fetch.hosts ?? []), ...(fetch.injected ?? []), ...(fetch.handled ?? [])]) : net;
}
