// The url binding (node_url.cc over ada), over the host's WHATWG URL parser:
// a parsed URL is its href plus the offsets of its parts (ada's
// url_aggregator layout), which lib/internal/url.js slices.

import type { Binding, Runtime } from '../runtime.ts';

const OMITTED = 0xffffffff;
const SCHEME_TYPES: Record<string, number> = { 'http:': 0, 'https:': 2, 'ws:': 3, 'ftp:': 4, 'wss:': 5, 'file:': 6 };
const ACTIONS = ['protocol', 'host', 'hostname', 'port', 'username', 'password', 'pathname', 'search', 'hash', 'href'] as const;

export function createUrlBinding(rt: Runtime): Binding {
  const HostURL = rt.host.URL;
  const urlComponents = new Uint32Array(9);

  /** Fills urlComponents for `u` and returns its href. */
  const describe = (u: URL): string => {
    const href = u.href;
    const protocolEnd = u.protocol.length;
    let usernameEnd = protocolEnd;
    let hostStart = protocolEnd;
    let hostEnd = protocolEnd;
    if (href.startsWith('//', protocolEnd)) {
      const authStart = protocolEnd + 2;
      usernameEnd = authStart + u.username.length;
      hostStart = usernameEnd;
      if (u.password) hostStart += 1 + u.password.length;
      const credentials = u.username !== '' || u.password !== '';
      hostEnd = hostStart + (credentials ? 1 : 0) + u.hostname.length;
    }
    const pathnameStart = hostEnd + (u.port ? 1 + u.port.length : 0);
    const afterPath = pathnameStart + u.pathname.length;
    const searchStart = href[afterPath] === '?' ? afterPath : OMITTED;
    const hashAt = href.indexOf('#', searchStart === OMITTED ? afterPath : searchStart);
    urlComponents[0] = protocolEnd;
    urlComponents[1] = usernameEnd;
    urlComponents[2] = hostStart;
    urlComponents[3] = hostEnd;
    urlComponents[4] = u.port ? Number(u.port) : OMITTED;
    urlComponents[5] = pathnameStart;
    urlComponents[6] = searchStart;
    urlComponents[7] = hashAt < 0 ? OMITTED : hashAt;
    urlComponents[8] = SCHEME_TYPES[u.protocol] ?? 1;
    return href;
  };

  const tryParse = (input: string, base?: string): URL | null => {
    try {
      return base === undefined ? new HostURL(input) : new HostURL(input, base);
    } catch {
      return null;
    }
  };

  const invalid = (input: string, base?: string): Error => {
    const { ERR_INVALID_URL } = rt.require('internal/errors').codes;
    const err = new ERR_INVALID_URL(input);
    if (base !== undefined) err.base = base;
    return err;
  };

  return {
    urlComponents,
    parse(input: string, base: string | undefined, raiseException: boolean): string | undefined {
      const u = tryParse(input, base);
      if (u) return describe(u);
      if (raiseException) throw invalid(input, base);
      return undefined;
    },
    canParse: (input: string, base?: string) => tryParse(input, base) !== null,
    update(href: string, action: number, value: string): string | false {
      const name = ACTIONS[action];
      if (name === 'href') {
        const u = tryParse(value);
        return u ? describe(u) : false;
      }
      // A setter ignores a value it refuses, which leaves the URL as it was: as ada's false does.
      const u = new HostURL(href);
      (u as unknown as Record<string, string>)[name] = value;
      return describe(u);
    },
    format(href: string, hash: boolean, _unicode: boolean, search: boolean, auth: boolean): string {
      const u = new HostURL(href);
      if (!hash) u.hash = '';
      if (!search) u.search = '';
      if (!auth) {
        u.username = '';
        u.password = '';
      }
      return u.href;
    },
    domainToASCII(domain: string): string {
      return tryParse(`ws://${domain}`)?.hostname ?? '';
    },
    domainToUnicode(domain: string): string {
      const ascii = tryParse(`ws://${domain}`)?.hostname;
      if (ascii === undefined) return '';
      return rt.require('punycode').toUnicode(ascii);
    },
    pathToFileURL(path: string, _windows: boolean, hostname?: string): string {
      const u = new HostURL('file://');
      if (hostname) u.hostname = hostname;
      u.pathname = path.replace(/%/g, '%25').replace(/\\/g, '%5C').replace(/\n/g, '%0A').replace(/\r/g, '%0D').replace(/\t/g, '%09');
      return describe(u);
    },
    getOrigin: (href: string) => new HostURL(href).origin,
  };
}
