// Embedding pages for browser steps that need pages of their own: a server of
// the repository (scripts/serve.mjs: h5box at /dist/, frame.html with its
// headers) whose /embedder is an empty isolated page (COOP and COEP, as the
// demo's) that takes its policy headers from its query: ?csp= becomes its
// Content-Security-Policy, ?report-only= its Content-Security-Policy-Report-Only.
// On 127.0.0.1; http://localhost:<port> is another origin of the same server.
// `requested` is the URL of every request it got.
import http from 'node:http';
import { createServer } from '../../scripts/serve.mjs';

export async function serveEmbedders(root) {
  const files = createServer(root);
  const requested = [];
  const server = http.createServer((req, res) => {
    requested.push(req.url);
    const u = new URL(req.url, 'http://x');
    if (u.pathname !== '/embedder') return files.emit('request', req, res);
    const headers = { 'Content-Type': 'text/html', 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' };
    if (u.searchParams.has('csp')) headers['Content-Security-Policy'] = u.searchParams.get('csp');
    if (u.searchParams.has('report-only')) headers['Content-Security-Policy-Report-Only'] = u.searchParams.get('report-only');
    res.writeHead(200, headers).end('<!doctype html><title>embedder</title>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    port,
    requested,
    /** The page, with `query` ({ csp, 'report-only' }). */
    pageAt: (query = {}) => `http://127.0.0.1:${port}/embedder?${new URLSearchParams(query)}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
