// Host patterns, as the outbound allowlist names hosts: in the kernel (the
// fetch network, src/kernel/net/route.ts) and in the gateway (--allow-host).

/**
 * Whether `host` matches a pattern: a name ("registry.npmjs.org", matching
 * that name only), "*.example.com" (any name under example.com, not
 * example.com itself), an IPv4 address, or "*" (every host). Case does not
 * matter.
 */
export function hostMatches(pattern: string, host: string): boolean {
  const p = pattern.toLowerCase();
  const h = host.toLowerCase().replace(/\.$/, '');
  if (p === '*') return true;
  if (p.startsWith('*.')) return h.endsWith(p.slice(1)) && h.length > p.length - 1;
  return p === h;
}

export function anyHostMatches(patterns: readonly string[], host: string): boolean {
  return patterns.some((p) => hostMatches(p, host));
}
