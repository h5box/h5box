// A script next to portal.sw.js that the shim loads into a portal document when it is first needed (portal.capture.js,
// portal.app.js): as a script element of the document, whose policy decides, with the shim's nonce.

/** Loads `src`; what it leaves at Symbol.for(`global`), which must be of `version`. */
export function loadScript<T extends { version: number }>(src: string, nonce: string, global: string, version: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const element = document.createElement('script');
    let refused = '';
    // A policy that keeps it out says so before the load fails.
    const violation = (ev: SecurityPolicyViolationEvent): void => {
      if (ev.blockedURI && src.startsWith(ev.blockedURI)) refused = ev.originalPolicy ? `"${ev.effectiveDirective}" of the policy "${ev.originalPolicy}"` : `"${ev.effectiveDirective}"`;
    };
    const done = (): void => {
      removeEventListener('securitypolicyviolation', violation);
      element.remove();
    };
    addEventListener('securitypolicyviolation', violation);
    element.onload = () => {
      done();
      const loaded = (globalThis as Record<symbol, T | undefined>)[Symbol.for(global)];
      if (loaded?.version === version) resolve(loaded);
      else reject(new Error(`EOPNOTSUPP: ${src} is not of the version of portal.sw.js (${loaded?.version ?? 'none'}, not ${version})`));
    };
    element.onerror = () => {
      done();
      reject(
        new Error(
          refused
            ? `EACCES: the document's Content-Security-Policy keeps out ${src}: its ${refused} must allow it ('self')`
            : `EOPNOTSUPP: ${src} did not load: it belongs next to portal.sw.js, from the same version of h5box`,
        ),
      );
    };
    element.src = src;
    if (nonce) element.nonce = nonce;
    (document.head ?? document.documentElement).append(element);
  });
}
