// The network the demo's pages give their box, from the page's address (demo/main.ts, demo/desktop.ts).

import type { BootOptions, H5Box } from '../src/index.ts';

export interface DemoNetwork {
  /** ?net=<URL of a Wisp gateway, token included>: the box's network goes through it (see gateway/). */
  net: string | null;
  /** ?relay=<URL of a relay, token included>: portals can be shared publicly (see relay/). */
  relay: string | null;
  /** HTTP(S) through the browser's fetch(), as far as CORS allows (docs/fetch-network.md). */
  fetch: boolean;
  /** &proxy=<a CORS proxy> for the fetch network. */
  proxy: string | undefined;
  network: BootOptions['network'];
}

/**
 * ?fetch=1|0 turns the fetch network on or off: on by default without a gateway and a frame (a frame's network stays
 * confined unless asked). &dns=<host[:port]> gives the box's DNS server a resolver for MX, TXT, SRV and other records.
 */
export function demoNetwork(params: URLSearchParams, framed: boolean): DemoNetwork {
  const net = params.get('net');
  const relay = params.get('relay');
  const fetch = params.get('fetch') === '1' || (params.get('fetch') !== '0' && !net && !framed);
  const proxy = params.get('proxy') ?? undefined;
  const network = net || fetch ? { wisp: net ?? undefined, dns: params.get('dns') ?? undefined, fetch: fetch && { proxy } } : undefined;
  return { net, relay, fetch, proxy, network };
}

/**
 * Visitors of a portal shared through the relay ask for <id>.<the relay's domain>: dev servers that check the Host
 * header against a list (Vite's server.allowedHosts) are told to accept it, as they accept localhost.
 */
export function allowRelayHosts(box: H5Box, relay: string | null): void {
  const domain = relay ? new URL(relay, location.href).hostname : '';
  if (/[a-z]/i.test(domain) && !domain.includes(':')) box.env.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS = `.${domain}`;
}
