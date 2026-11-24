// A classic script of the package's: it ran, a Worker of its own (relative URL), a fetch of its own (relative URL).
const pkg = (window.__pkg ??= {});
pkg.app = true;
try {
  const w = new Worker('worker.js');
  w.onmessage = (e) => (pkg.worker = e.data);
  w.onerror = () => (pkg.worker = 'error');
} catch (e) {
  pkg.worker = `err:${e.name}`;
}
fetch('data.json').then((r) => r.json()).then((j) => (pkg.fetch = j.ok), (e) => (pkg.fetch = `err:${e.name}`));
setTimeout(() => (document.title = 'Package: renamed'), 50);
