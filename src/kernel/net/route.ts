// Two ways out of the box at once: the fetch network (fetch.ts) and a
// gateway (wisp.ts). With a gateway, only the hosts named for fetch (`hosts`,
// and those whose requests get headers added) go through fetch(); every
// other connection, and UDP, goes through the gateway as before. The fetch
// network's own endpoints (FETCH_ADDRESS) are always its.

import { FETCH_ADDRESS } from './addr.ts';
import type { BackendKernel, DatagramEndpoint, DatagramSink, NetBackend, NetConnection, NetSink } from './backend.ts';
import { FetchBackend, type FetchNetOptions } from './fetch.ts';
import { anyHostMatches } from './fetch-rules.ts';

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

/** The fetch network's settings, with the hosts it takes over from a gateway (RouteBackend). */
export interface FetchConfig extends FetchNetOptions {
  hosts?: string[];
}

/** The way out of the box: a gateway, the fetch network, or both; undefined: none. */
export function outboundBackend(gateway: NetBackend | null, fetch: FetchConfig | null): NetBackend | undefined {
  if (!fetch) return gateway ?? undefined;
  const net = new FetchBackend(fetch);
  return gateway ? new RouteBackend(net, gateway, [...(fetch.hosts ?? []), ...(fetch.injected ?? [])]) : net;
}
