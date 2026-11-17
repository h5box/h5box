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
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  if (x === '*' || y === '*' || x === y) return true;
  const [wx, wy] = [x.startsWith('*.'), y.startsWith('*.')];
  if (wx && wy) return x.endsWith(y.slice(1)) || y.endsWith(x.slice(1));
  return wx ? hostMatches(x, y) : wy && hostMatches(y, x);
}
