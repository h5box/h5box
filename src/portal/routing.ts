// Front-end routing in portal documents.
//
// A portal document's address is /__portal__/<box>/<port>/<path> (a package's:
// /__portal__/<box>/app/<id>/<path>, protocol.ts portalAt()), so a router
// in history mode (React Router, Vue Router) that matches location.pathname
// against "/" and "/about" matches nothing. In a frame (the preview), the
// document therefore drops the prefix from its address before the
// application runs: the application sees the path it would have at the root
// of its server, without a `base` or `basename`.
//
// The service worker cannot tell a navigation to such an address from one of
// the embedding site's own: Firefox and WebKit give it no client for a
// navigation, and Chromium gives the document being replaced, whoever started
// the navigation (tests/e2e/browser-quirks.mjs). So the document puts the
// prefix back wherever it hands a URL of its own server to the browser:
// - a navigation of its own frame (link, form, location.href, reload) is
//   cancelled and made again with the prefix;
// - links that open elsewhere (another window, a download), window.open()
//   and workers get the prefixed URL (a worker's own requests then name its
//   portal by their referrer; and WebKit shares a worker script between
//   documents by URL, two portals' "/worker.js" included);
// - its session history entry gets the prefix back when it goes away, so
//   back and forward return to the box (in beforeunload: WebKit ignores
//   replaceState in pagehide when the document is left by going back).
// A top-level document keeps its prefix: a reload from the browser's toolbar
// or the address bar does not involve the document, and nothing would tell
// the service worker that the address belongs to the box.
//
// Without the Navigation API (Chromium 153, Firefox 155 and WebKit 26.6 have
// it) the document is left as it was.

import { PORTAL_PREFIX } from './protocol.ts';

/** Keeps the routes of the document of portal `name` (protocol.ts portalName()) at the root, see above. */
export function installRouting(name: string): void {
  if (!('navigation' in window)) return;
  const prefix = PORTAL_PREFIX + name;
  /**
   * A URL on the document's own server that does not say so (no prefix). Not a blob: (or data:) URL, whose origin is
   * the document's too: Firefox's navigate event of a download link has no downloadRequest, and a blob download was
   * taken for a navigation of the frame and opened in it.
   */
  const own = (url: URL): boolean => url.protocol === location.protocol && url.origin === location.origin && !url.pathname.startsWith(PORTAL_PREFIX);
  const withPrefix = (href: string): string => {
    const url = new URL(href, location.href);
    if (own(url)) url.pathname = prefix + url.pathname;
    return url.href;
  };
  const setAddress = (href: string): void => {
    if (href !== location.href) history.replaceState(history.state, '', href);
  };
  const strip = (): void => {
    const path = location.pathname;
    if (window.parent === window || (path !== prefix && !path.startsWith(`${prefix}/`))) return;
    setAddress((path.slice(prefix.length) || '/') + location.search + location.hash);
  };

  strip();
  window.addEventListener('pageshow', (event) => event.persisted && strip());
  window.addEventListener('beforeunload', () => setAddress(withPrefix(location.href)));

  navigation.addEventListener('navigate', (event) => {
    const to = new URL(event.destination.url);
    // Traversals cannot be cancelled: their entries got the prefix when left.
    if (event.destination.sameDocument || event.downloadRequest !== null || !event.cancelable || !own(to)) return;
    // A link or form of the embedding page that targets this frame: the site's own address.
    if (event.sourceElement && event.sourceElement.ownerDocument !== document) return;
    event.preventDefault();
    const url = withPrefix(to.href);
    if (event.formData) resubmit(event, url);
    else if (event.navigationType === 'reload') {
      setAddress(withPrefix(location.href));
      location.reload();
    } else if (event.navigationType === 'replace') location.replace(url);
    else location.assign(url);
  });

  // Links whose navigation is not this frame's: the browser takes the URL from
  // the element, so it carries the prefix for the moment of the click.
  const click = (event: MouseEvent): void => {
    const link = event.composedPath().find((n): n is HTMLAnchorElement | HTMLAreaElement => n instanceof HTMLAnchorElement || n instanceof HTMLAreaElement);
    const href = link?.getAttribute('href');
    if (!link || href == null || !opensElsewhere(link, event)) return;
    let url: URL;
    try {
      url = new URL(link.href);
    } catch {
      return;
    }
    if (!own(url)) return;
    link.setAttribute('href', withPrefix(url.href));
    setTimeout(() => link.setAttribute('href', href));
  };
  window.addEventListener('click', click, true);
  window.addEventListener('auxclick', click, true);

  /** `url` with the prefix where it is one of the document's own server; anything else as it is. */
  const prefixed = (url: unknown): unknown => {
    try {
      return url === undefined || String(url) === '' ? url : withPrefix(String(url));
    } catch {
      return url; // not a URL: the API reports it
    }
  };
  const open = window.open;
  window.open = function (url?: string | URL, ...rest: [string?, string?]): WindowProxy | null {
    return open.call(this, prefixed(url) as string | undefined, ...rest);
  };
  for (const name of ['Worker', 'SharedWorker'] as const) {
    if (!window[name]) continue;
    const handler: ProxyHandler<typeof Worker | typeof SharedWorker> = {
      construct: (target, [url, ...rest], newTarget) => Reflect.construct(target, [prefixed(url), ...rest], newTarget),
    };
    Object.defineProperty(window, name, { value: new Proxy(window[name], handler), writable: true, configurable: true });
  }
}

/** Whether following `link` with this click leaves this frame (or downloads). */
function opensElsewhere(link: HTMLAnchorElement | HTMLAreaElement, event: MouseEvent): boolean {
  if (link.hasAttribute('download') || event.button === 1 || event.ctrlKey || event.metaKey || event.shiftKey) return true;
  const target = (link.target || document.querySelector('base[target]')?.getAttribute('target') || '').toLowerCase();
  return target !== '' && target !== '_self' && target !== window.name.toLowerCase();
}

/** Submits the entries of a cancelled POST form submission to `url` instead. */
function resubmit(event: NavigateEvent, url: string): void {
  const source = event.sourceElement as HTMLFormElement | HTMLButtonElement | HTMLInputElement | null;
  const form = source instanceof HTMLFormElement ? source : (source?.form ?? null);
  const copy = document.createElement('form');
  copy.method = 'post';
  copy.action = url;
  copy.target = '_self';
  copy.enctype = (source && !(source instanceof HTMLFormElement) && source.hasAttribute('formenctype') ? source.formEnctype : form?.enctype) || copy.enctype;
  if (form) copy.acceptCharset = form.acceptCharset;
  for (const [name, value] of event.formData as FormData) {
    const field = document.createElement(typeof value === 'string' ? 'textarea' : 'input');
    field.name = name;
    if (typeof value === 'string') field.value = value;
    else {
      const files = new DataTransfer();
      files.items.add(value);
      (field as HTMLInputElement).type = 'file';
      (field as HTMLInputElement).files = files.files;
    }
    copy.append(field);
  }
  copy.hidden = true;
  document.documentElement.append(copy);
  HTMLFormElement.prototype.submit.call(copy);
}
