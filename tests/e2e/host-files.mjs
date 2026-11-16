// Host files for the page under test: a step that puts a project into a box
// has the page fetch its files from here. A server of its own and not
// page.route(): in WebKit, Playwright's routes never see the requests of a page
// that a service worker controls (the portal's), and the page would get the
// test server's 404 instead (measured: Chromium and Firefox route them).
import fs from 'node:fs';
import http from 'node:http';

/**
 * Serves, for each request path, the host file `resolve(path)` names (null:
 * 404). Returns the server's origin and a function that closes it.
 */
export async function serveHostFiles(resolve) {
  const server = http.createServer((req, res) => {
    const file = resolve(decodeURIComponent(new URL(req.url, 'http://localhost').pathname));
    if (!file || !fs.existsSync(file)) {
      res.writeHead(404).end();
      return;
    }
    // The page is cross-origin isolated and on another port: the response says both may have it.
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'access-control-allow-origin': '*', 'cross-origin-resource-policy': 'cross-origin' });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((done) => server.close(done)),
  };
}

/** A path as a URL path: each component escaped (file names of npm packages have @ and, rarely, more). */
export const urlPath = (p) => p.split('/').map(encodeURIComponent).join('/');

/**
 * For page.evaluate(): writes `files` ({ path, url, mode }: an absolute path in
 * the box, its URL path on `origin`) into the box window[box], then makes
 * `links` ({ path, target }). A few requests at a time: a project has thousands
 * of files, and Chromium fails requests once that many are pending
 * (ERR_INSUFFICIENT_RESOURCES).
 */
export async function fillBox({ box, origin, files, links }) {
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const f = files[next++];
      const res = await fetch(origin + f.url);
      if (!res.ok) throw new Error(f.path + ': ' + res.status);
      await window[box].writeFile(f.path, new Uint8Array(await res.arrayBuffer()), { mode: f.mode });
    }
  };
  await Promise.all(Array.from({ length: 16 }, worker));
  for (const l of links) await window[box].symlink(l.target, l.path);
}
