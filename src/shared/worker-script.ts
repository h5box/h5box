// Starting browser workers from a copy of their script.

/**
 * A blob: URL of a worker script's text, downloaded from `url`: a worker
 * started from it never goes back to the network, whatever the server's
 * caching headers say, and inherits the Content-Security-Policy of the
 * context that made the URL. The copy keeps the script's real name and an
 * absolute source map reference, so that debugging works as it does for the
 * original. Falls back to `url` itself without the text.
 */
export function workerScriptUrl(url: string, source: string | undefined): string {
  if (source === undefined) return url;
  try {
    const text =
      source.replace(
        /^\/\/# sourceMappingURL=(?!data:)(\S+)[ \t]*$/m,
        (_line, ref: string) => `//# sourceMappingURL=${new URL(ref, url).href}`,
      ) + `\n//# sourceURL=${url}\n`;
    return URL.createObjectURL(new Blob([text], { type: 'text/javascript' }));
  } catch {
    return url;
  }
}
