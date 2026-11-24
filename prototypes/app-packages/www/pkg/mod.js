// An ES module of the package's, and a dynamic import from it (relative URL).
const pkg = (window.__pkg ??= {});
pkg.mod = true;
import('./dyn.js').then((m) => (pkg.dyn = m.ok), (e) => (pkg.dyn = `err:${e.name}`));
