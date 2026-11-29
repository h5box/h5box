// Host patterns, as the outbound allowlist names hosts: in the kernel (the
// fetch network, src/kernel/net/route.ts) and in the gateway (--allow-host).

/** A label of a host name: letters, digits, "-" and "_" (as resolvers take them), 1 to 63 of them. */
const LABEL = /^[a-z0-9_-]{1,63}$/;
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/**
 * `host` as a URL names it (lower case, no dot at the end), or null where it is not a host: a name of labels
 * (LABEL; punycode, "xn--", is one, other non-ASCII is not), at most 253 long, whose last label is not a
 * number (WHATWG URL's "ends in a number"), an IPv4 address in dotted decimal, or an IPv6
 * address ("::1" or "[::1]", given back as the URL's hostname has it, "[::1]"). A port, a path, "@",
 * a backslash and the like make it none.
 */
export function canonicalHost(host: string): string | null {
  if (host.includes(':')) {
    const bare = /^\[.*\]$/.test(host) ? host.slice(1, -1) : host;
    if (!/^[0-9a-fA-F:.]+$/.test(bare)) return null;
    try {
      return new URL(`http://[${bare}]/`).hostname;
    } catch {
      return null;
    }
  }
  const h = host.toLowerCase().replace(/\.$/, '');
  if (IPV4.test(h)) return h;
  const labels = h.split('.');
  if (h.length === 0 || h.length > 253 || !labels.every((l) => LABEL.test(l))) return null;
  // A URL takes a name whose last label is a number ("0x7f.1", "2130706433") for an IPv4 address: none but IPV4's is one here.
  if (/^(\d+|0x[0-9a-f]*)$/.test(labels[labels.length - 1])) return null;
  return h;
}

/** A pattern in lower case, without a dot at the end: "*.Example.com." is "*.example.com". */
function normal(pattern: string): string {
  return pattern.toLowerCase().replace(/\.$/, '');
}

/**
 * Whether `host` matches a pattern: a name ("registry.npmjs.org", matching
 * that name only), "*.example.com" (any name under example.com, by whole
 * labels, not example.com itself), an IP address, or "*" (every host). Case
 * and a dot at the end do not matter; what is not a host (canonicalHost())
 * matches nothing, not even "*".
 */
export function hostMatches(pattern: string, host: string): boolean {
  const h = canonicalHost(host);
  if (h === null) return false;
  const p = normal(pattern);
  if (p === '*') return true;
  if (p.startsWith('*.')) return h.endsWith(p.slice(1)) && h.length > p.length - 1;
  return p === h || canonicalHost(p) === h;
}

export function anyHostMatches(patterns: readonly string[], host: string): boolean {
  return patterns.some((p) => hostMatches(p, host));
}

/** The pattern that names `host` most closely: the name itself, else the longest "*.domain", else "*". */
export function closestPattern(patterns: readonly string[], host: string): string | undefined {
  let best: string | undefined;
  let rank = -1;
  for (const p of patterns) {
    if (!hostMatches(p, host)) continue;
    const r = p === '*' ? 0 : p.startsWith('*.') ? p.length : Infinity;
    if (r > rank) [best, rank] = [p, r];
  }
  return best;
}

/** Whether some host matches both patterns. */
export function patternsOverlap(a: string, b: string): boolean {
  const [x, y] = [normal(a), normal(b)];
  if (x === '*' || y === '*' || x === y) return true;
  const [wx, wy] = [x.startsWith('*.'), y.startsWith('*.')];
  if (wx && wy) return x.endsWith(y.slice(1)) || y.endsWith(x.slice(1));
  return wx ? hostMatches(x, y) : wy && hostMatches(y, x);
}
