// A directory handle of the embedder's own (DirHandleLike, src/shared/dir-access.ts) over a tree in memory, for
// the browser steps that mount one: 56-lite-mount (a lite box) and 76-localdir (a full box, with a frame and
// without). Installed in a page (page.addInitScript(installMemoryDir), or page.evaluate), it defines
// window.memoryDir(files, options) → { handle, calls, dump, put }: the handle; the calls it took, counted by
// name; the tree as { path: text } (directories end in "/"); and put(path, text), the page writing. getFile()
// stands for a download, getMetadata() tells a size without one. Options: `refuse(at)` makes a change below a
// path fail with NoModificationAllowedError (a read-only subtree: EROFS in the box); `confirmMs` makes the first
// write wait (the user confirming it); `delay` slows every call; `name` the directory's name.

/** In the page: defines window.memoryDir (see above). */
export function installMemoryDir() {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const dom = (name, message = name) => new DOMException(message, name);
  window.memoryDir = (files, opts = {}) => {
    const calls = {};
    const count = (name) => (calls[name] = (calls[name] ?? 0) + 1);
    const root = { dir: new Map() };
    let confirmed = !opts.confirmMs;
    const put = (p, data) => {
      const names = p.split('/');
      let d = root;
      for (const n of names.slice(0, -1)) {
        if (!d.dir.has(n)) d.dir.set(n, { dir: new Map() });
        d = d.dir.get(n);
      }
      if (p.endsWith('/')) return;
      d.dir.set(names[names.length - 1], { data: new TextEncoder().encode(data), mtime: Date.now() }); // wall clock: a file's time
    };
    for (const [p, data] of Object.entries(files)) put(p, data);
    const check = (name) => {
      if (name === '' || name === '.' || name === '..' || /[/\\]/.test(name)) throw new TypeError(`Name is not allowed: ${name}`);
    };
    /** A change at `at` (its path from the top): what this storage says first. */
    const changing = async (at) => {
      await sleep(opts.delay ?? 0);
      if (opts.refuse?.(at)) throw dom('NoModificationAllowedError', `${at} is read-only (test)`);
      // The page asks the user before the first write: that may take a while.
      if (!confirmed) {
        await sleep(opts.confirmMs);
        confirmed = true;
      }
    };
    class FileHandle {
      kind = 'file';
      constructor(parent, name, at) {
        this.parent = parent;
        this.name = name;
        this.at = at;
      }
      node() {
        const n = this.parent.dir.get(this.name);
        if (!n || n.dir) throw dom('NotFoundError');
        return n;
      }
      async getFile() {
        count('getFile');
        await sleep(opts.delay ?? 0);
        const n = this.node();
        return new File([n.data], this.name, { lastModified: n.mtime });
      }
      async getMetadata() {
        count('getMetadata');
        const n = this.node();
        return { size: n.data.byteLength, lastModified: n.mtime };
      }
      async createWritable({ keepExistingData = false } = {}) {
        count(keepExistingData ? 'createWritable(keep)' : 'createWritable');
        await changing(this.at);
        let buf = keepExistingData ? this.node().data.slice() : new Uint8Array(0);
        this.node();
        return {
          write: async ({ position, data }) => {
            const bytes = data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
            const end = position + bytes.byteLength;
            if (end > buf.byteLength) {
              const grown = new Uint8Array(end);
              grown.set(buf);
              buf = grown;
            }
            buf.set(bytes, position);
          },
          truncate: async (size) => {
            const cut = new Uint8Array(size);
            cut.set(buf.subarray(0, size));
            buf = cut;
          },
          close: async () => {
            const n = this.node();
            n.data = buf;
            n.mtime = Date.now(); // wall clock: a file's time
          },
          abort: async () => {},
        };
      }
      async move(dir, name) {
        count('move');
        await changing(this.at);
        check(name);
        const n = this.node();
        this.parent.dir.delete(this.name);
        dir.node.dir.set(name, n);
      }
    }
    class DirHandle {
      kind = 'directory';
      constructor(node, name, at) {
        this.node = node;
        this.name = name;
        this.at = at;
      }
      async getDirectoryHandle(name, { create = false } = {}) {
        check(name);
        await sleep(opts.delay ?? 0);
        const at = this.at ? `${this.at}/${name}` : name;
        let n = this.node.dir.get(name);
        if (n && !n.dir) throw dom('TypeMismatchError');
        if (!n) {
          if (!create) throw dom('NotFoundError');
          await changing(at);
          this.node.dir.set(name, (n = { dir: new Map() }));
        }
        return new DirHandle(n, name, at);
      }
      async getFileHandle(name, { create = false } = {}) {
        check(name);
        await sleep(opts.delay ?? 0);
        const at = this.at ? `${this.at}/${name}` : name;
        const n = this.node.dir.get(name);
        if (n?.dir) throw dom('TypeMismatchError');
        if (!n) {
          if (!create) throw dom('NotFoundError');
          await changing(at);
          this.node.dir.set(name, { data: new Uint8Array(0), mtime: Date.now() }); // wall clock: a file's time
        }
        return new FileHandle(this.node, name, at);
      }
      async removeEntry(name, { recursive = false } = {}) {
        count('removeEntry');
        await changing(this.at ? `${this.at}/${name}` : name);
        const n = this.node.dir.get(name);
        if (!n) throw dom('NotFoundError');
        if (n.dir && n.dir.size > 0 && !recursive) throw dom('InvalidModificationError');
        this.node.dir.delete(name);
      }
      async *entries() {
        count('entries');
        await sleep(opts.delay ?? 0);
        for (const [name, n] of [...this.node.dir]) {
          const at = this.at ? `${this.at}/${name}` : name;
          yield [name, n.dir ? new DirHandle(n, name, at) : new FileHandle(this.node, name, at)];
        }
      }
    }
    const handle = new DirHandle(root, opts.name ?? 'memory', '');
    /** What the tree holds: "path" → its text (directories end in "/"). */
    const dump = () => {
      const out = {};
      const walk = (d, at) => {
        for (const [name, n] of [...d.dir].sort(([a], [b]) => (a < b ? -1 : 1))) {
          if (n.dir) {
            out[`${at}${name}/`] = '';
            walk(n, `${at}${name}/`);
          } else out[`${at}${name}`] = new TextDecoder().decode(n.data);
        }
      };
      walk(root, '');
      return out;
    };
    return { handle, calls, dump, put };
  };
}
