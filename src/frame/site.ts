// Whether the frame page is same-site with the embedder's page: then the
// portals' documents get a Document-Isolation-Policy (client.ts servePortals),
// and the frame says once that a frame of another site is the deployment to
// use (docs/browser.md, 第 0 段审过后定的).
//
// Sites are scheme and registrable domain (the port does not count). Most
// pairs of addresses tell by their names; two hosts that end alike (a.x.y and
// b.x.y) are one site or not as the Public Suffix List says, which this does
// not carry: the browser is asked instead, with a cookie that a document may
// set only where it is same-site with the top-level page (SameSite=Strict).

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * Whether the origins `a` and `b` are one site, by their names alone: true, false, or null where only the Public
 * Suffix List can tell (hosts that differ and share their last two labels or more).
 */
export function sameSiteByName(a: string, b: string): boolean | null {
  let x: URL, y: URL;
  try {
    x = new URL(a);
    y = new URL(b);
  } catch {
    return false;
  }
  if (x.protocol !== y.protocol) return false;
  const [h, k] = [x.hostname.toLowerCase().replace(/\.$/, ''), y.hostname.toLowerCase().replace(/\.$/, '')];
  if (h === k) return true;
  // An address, or a name of one label (localhost), is a site of its own.
  const own = (host: string): boolean => host.startsWith('[') || IPV4.test(host) || !host.includes('.');
  if (own(h) || own(k)) return false;
  // A registrable domain has two labels at least: hosts that differ in their last two are of two sites.
  const tail = (host: string): string => host.split('.').slice(-2).join('.');
  return tail(h) === tail(k) ? null : false;
}

/**
 * Whether this document, a frame, is same-site with the top-level page, as the browser says: a SameSite=Strict
 * cookie set here sticks only then (or never, where cookies are off: taken as another site). It is gone at once.
 */
export function sameSiteByCookie(doc: Document = document): boolean {
  const name = `__h5box_site_${Math.random().toString(36).slice(2)}`;
  const secure = doc.location?.protocol === 'https:' ? '; Secure' : '';
  try {
    doc.cookie = `${name}=1; Path=/; Max-Age=60; SameSite=Strict${secure}`;
    const stuck = doc.cookie.split(/;\s*/).includes(`${name}=1`);
    doc.cookie = `${name}=; Path=/; Max-Age=0; SameSite=Strict${secure}`;
    return stuck;
  } catch {
    // No cookies here (an opaque origin).
    return false;
  }
}

/** Whether this frame, at `own`, is same-site with the embedder's page at `embedder` (its origin). */
export function frameSameSite(own: string, embedder: string, cookie: () => boolean = sameSiteByCookie): boolean {
  return sameSiteByName(own, embedder) ?? cookie();
}
