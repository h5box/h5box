// The parts of @mercuryworkshop/wisp-js/server that server.ts uses (the
// package ships JavaScript without type declarations).

declare module '@mercuryworkshop/wisp-js/server' {
  import type { IncomingMessage } from 'node:http';
  import type { Duplex } from 'node:stream';

  /** A destination socket as the library drives it (its own NodeTCPSocket has this shape). */
  export interface WispSocket {
    readonly hostname: string;
    readonly port: number;
    connect(ip: string): Promise<void>;
    /** The next chunk, or null once the connection has ended. */
    recv(): Promise<Uint8Array | null>;
    send(data: Uint8Array): Promise<void>;
    close(): Promise<void>;
    pause(): void;
    resume(): void;
  }
  export type WispSocketClass = new (hostname: string, port: number) => WispSocket;

  export namespace server {
    /** Process-wide settings. */
    const options: {
      hostname_blacklist: RegExp[] | null;
      hostname_whitelist: RegExp[] | null;
      port_blacklist: (number | [number, number])[] | null;
      port_whitelist: (number | [number, number])[] | null;
      allow_direct_ip: boolean;
      allow_private_ips: boolean;
      allow_loopback_ips: boolean;
      stream_limit_per_host: number;
      stream_limit_total: number;
      allow_udp_streams: boolean;
      allow_tcp_streams: boolean;
      dns_ttl: number;
      dns_method: 'lookup' | 'resolve' | ((hostname: string) => Promise<string>);
      dns_result_order: 'verbatim' | 'ipv4first' | 'ipv6first';
      parse_real_ip: boolean;
      send_buffer_size: number;
      wisp_version: number;
      wisp_motd: string | null;
    };
    function routeRequest(
      request: IncomingMessage,
      socket: Duplex,
      head: Buffer,
      connOptions?: { TCPSocket?: WispSocketClass; UDPSocket?: WispSocketClass; ping_interval?: number },
    ): void;
  }

  export namespace logging {
    const DEBUG: number;
    const INFO: number;
    const WARN: number;
    const ERROR: number;
    const NONE: number;
    function set_level(level: number): void;
  }
}
