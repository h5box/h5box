// The parts of @mercuryworkshop/wisp-js/server that server.ts uses (the
// package ships JavaScript without type declarations).

declare module '@mercuryworkshop/wisp-js/server' {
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
    interface ConnectionOptions {
      TCPSocket?: WispSocketClass;
      UDPSocket?: WispSocketClass;
      /** Seconds between WebSocket pings. */
      ping_interval?: number;
      wisp_version?: number;
    }

    /** One client's WebSocket (`ws` is a WebSocket of the ws package, open). */
    class ServerConnection {
      constructor(ws: unknown, path: string, options?: ConnectionOptions);
      /** The library's wrapper of the WebSocket: send() takes a serialized packet. */
      /** send() waits while more than send_buffer_size bytes wait to go out (websocket.mjs AsyncWebSocket, 32 MiB). */
      readonly ws: { send(packet: Uint8Array): Promise<void>; send_buffer_size: number };
      /** The open streams by id, those still connecting included. */
      readonly streams: Record<number, ServerStream>;
      /** Sends the first CONTINUE (after the v2 handshake). */
      setup(): Promise<void>;
      /** Routes packets until the WebSocket closes, then closes every stream. */
      run(): Promise<void>;
      /** Opens a stream for a CONNECT: resolves, checks (the options), then connects in the background. */
      create_stream(stream_id: number, type: number, hostname: string, port: number): void;
      /** Forgets a stream, closes its socket, and sends CLOSE with `reason` (none without one). */
      close_stream(stream_id: number, reason?: number | null, send_packet?: boolean): Promise<void>;
      send_close_packet(stream_id: number, reason: number): Promise<void>;
    }

    /** A stream: moves DATA between the WebSocket and its socket once setup() connected the socket. */
    class ServerStream {
      constructor(conn: ServerConnection, stream_id: number, stream_type: number, socket: WispSocket);
      readonly conn: ServerConnection;
      readonly stream_id: number;
      readonly stream_type: number;
      readonly socket: WispSocket;
      /** The DATA waiting for the socket, send_buffer_size of them (an AsyncQueue: get() is undefined once closed). */
      readonly send_buffer: { readonly size: number; get(): Promise<Uint8Array | undefined> };
      /** Connects the socket, then runs tcp_to_ws() and ws_to_tcp() in the background. */
      setup(ip: string): Promise<void>;
      /** Writes the DATA of send_buffer to the socket (and sends the CONTINUEs), then closes the stream. */
      ws_to_tcp(): Promise<void>;
      /** Queues the payload of a DATA (the connection calls it for each); closes the stream as throttled past a second buffer. */
      put_data(data: Uint8Array): Promise<void>;
      close(reason?: number): Promise<void>;
    }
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
