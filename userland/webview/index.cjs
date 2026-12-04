'use strict';

// Pure-JS app-window webview library for h5box over /run/h5box/browser (App Protocol v1).
// API-compatible with Winterreisender/webview-nodejs plus h5box Stage 3 window capabilities
// (multi-window, frameless + drag regions, menu bar, file drop, modal/file dialogs, clipboard).

const { EventEmitter } = require('node:events');
const http = require('node:http');
const net = require('node:net');

const PROTOCOL_VERSION = 1;
const DEFAULT_SOCKET = process.env.H5BOX_BROWSER_SOCKET || '/run/h5box/browser';

const SizeHint = Object.freeze({
  None: 0,
  Min: 1,
  Max: 2,
  Fixed: 3,
});

class AppError extends Error {
  constructor(code, message, supportedVersions) {
    super(message || code);
    this.name = 'AppError';
    this.code = code || 'INTERNAL';
    if (Array.isArray(supportedVersions)) this.supportedVersions = supportedVersions;
  }
}

function escapeJsString(str) {
  return JSON.stringify(String(str))
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function decodeDataHtml(url) {
  const m = /^data:text\/html([^,]*),(.*)$/is.exec(url);
  if (!m) return null;
  const meta = m[1] || '';
  const body = m[2] || '';
  if (/;base64\b/i.test(meta)) {
    return Buffer.from(body, 'base64').toString('utf8');
  }
  try {
    return decodeURIComponent(body);
  } catch {
    return body;
  }
}

const BIND_RUNTIME_JS =
  '(function(){' +
  'if(window.__h5boxWebviewInvoke)return;' +
  'var seq=0,pending=Object.create(null);' +
  'window.__h5boxWebviewResolve=function(id,isErr,raw){' +
  'var p=pending[id];if(!p)return;delete pending[id];' +
  'var val=undefined;try{val=JSON.parse(raw);}catch(e){val=raw;}' +
  'if(isErr)p.reject(val instanceof Error?val:new Error(typeof val==="string"?val:JSON.stringify(val)));' +
  'else p.resolve(val);' +
  '};' +
  'window.__h5boxWebviewInvoke=function(name,args){' +
  'return new Promise(function(resolve,reject){' +
  'var id=++seq;pending[id]={resolve:resolve,reject:reject};' +
  'if(typeof window.__h5boxNodeWebview!=="function"){' +
  'delete pending[id];reject(new Error("h5box webview bridge not available"));return;}' +
  'try{window.__h5boxNodeWebview(JSON.stringify({seq:id,name:name,args:args}));}' +
  'catch(e){delete pending[id];reject(e);}' +
  '});};' +
  'window.__h5boxWebviewInstall=function(name){' +
  'window[name]=function(){return window.__h5boxWebviewInvoke(name,Array.prototype.slice.call(arguments));};' +
  '};' +
  'window.__h5boxWebviewUninstall=function(name){try{delete window[name];}catch(e){window[name]=undefined;}};' +
  '})();';

class HtmlStoreServer {
  constructor() {
    this._server = null;
    this._port = 0;
    this._starting = null;
    this._seq = 0;
    this._pages = new Map();
  }

  async ensureStarted() {
    if (this._port > 0 && this._server) return this._port;
    if (this._starting) return this._starting;
    this._starting = new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        const urlPath = String(req.url || '/').split('?')[0];
        const parts = urlPath.replace(/^\/+/, '').split('/');
        // /__h5box_node_html__/<uid>/<seq>/
        if (parts.length < 3 || parts[0] !== '__h5box_node_html__') {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        const uid = decodeURIComponent(parts[1]);
        const entry = this._pages.get(uid);
        if (!entry) {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': entry.buf.byteLength,
          'Cache-Control': 'no-store',
        });
        res.end(entry.buf);
      });
      server.on('error', (err) => {
        this._starting = null;
        reject(err);
      });
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        this._server = server;
        this._port = typeof addr === 'object' && addr ? addr.port : 0;
        server.unref();
        this._starting = null;
        resolve(this._port);
      });
    });
    return this._starting;
  }

  async register(uid, html) {
    const port = await this.ensureStarted();
    const seq = ++this._seq;
    this._pages.set(uid, { seq, buf: Buffer.from(String(html), 'utf8') });
    return `http://127.0.0.1:${port}/__h5box_node_html__/${encodeURIComponent(uid)}/${seq}/`;
  }

  remove(uid) {
    this._pages.delete(uid);
    if (this._pages.size === 0) this.close();
  }

  close() {
    this._pages.clear();
    if (this._server) {
      const srv = this._server;
      this._server = null;
      this._port = 0;
      try {
        srv.close();
      } catch {
        // ignore
      }
    }
  }
}

class AppClient extends EventEmitter {
  constructor(options = {}) {
    super();
    this.socketPath = options.socketPath || DEFAULT_SOCKET;
    this.appId = options.appId || process.env.H5BOX_APP_ID || '';
    this.requestedVersion = options.protocolVersion === undefined ? PROTOCOL_VERSION : options.protocolVersion;
    this.protocolVersion = null;
    this.capabilities = [];
    this._socket = null;
    this._connecting = null;
    this._connected = false;
    this._closed = false;
    this._buf = Buffer.alloc(0);
    this._nextId = 1;
    this._pending = new Map();
    this._activeWindows = new Set();
    this._shared = Boolean(options._shared);
  }

  connect() {
    if (this._connected && this._socket && !this._closed) {
      return Promise.resolve({
        protocolVersion: this.protocolVersion,
        capabilities: this.capabilities.slice(),
      });
    }
    if (this._connecting) return this._connecting;

    this._closed = false;
    this._connecting = new Promise((resolve, reject) => {
      const sock = net.createConnection(this.socketPath);
      this._socket = sock;
      this._buf = Buffer.alloc(0);
      let handshaken = false;

      const failConnect = (err) => {
        if (handshaken) return;
        handshaken = true;
        this._connecting = null;
        this._connected = false;
        this._socket = null;
        try {
          sock.destroy();
        } catch {
          // ignore
        }
        reject(err);
      };

      sock.on('error', (err) => {
        if (!handshaken) {
          failConnect(new AppError('ECLOSED', `Cannot connect to ${this.socketPath}: ${err.message}`));
        } else {
          this._handleDisconnect(new AppError('ECLOSED', err.message));
        }
      });

      sock.on('close', () => {
        if (!handshaken) {
          failConnect(new AppError('ECLOSED', 'h5box browser host closed connection during handshake'));
        } else {
          this._handleDisconnect(new AppError('ECLOSED', 'h5box browser host disconnected'));
        }
      });

      sock.on('data', (chunk) => {
        this._buf = this._buf.length ? Buffer.concat([this._buf, chunk]) : chunk;
        let idx;
        while ((idx = this._buf.indexOf(0)) !== -1) {
          const raw = this._buf.subarray(0, idx).toString('utf8');
          this._buf = this._buf.subarray(idx + 1);
          if (!raw) continue;
          let msg;
          try {
            msg = JSON.parse(raw);
          } catch {
            continue;
          }
          if (!handshaken) {
            handshaken = true;
            this._connecting = null;
            if (msg.type === 'error') {
              try {
                sock.destroy();
              } catch {
                // ignore
              }
              this._socket = null;
              reject(new AppError(msg.code || 'INTERNAL', msg.message || 'handshake error', msg.supportedVersions));
              return;
            }
            if (msg.type !== 'ready') {
              try {
                sock.destroy();
              } catch {
                // ignore
              }
              this._socket = null;
              reject(new AppError('INTERNAL', `Unexpected handshake reply: ${raw}`));
              return;
            }
            this._connected = true;
            this.protocolVersion = typeof msg.protocolVersion === 'number' ? msg.protocolVersion : PROTOCOL_VERSION;
            this.capabilities = Array.isArray(msg.capabilities) ? msg.capabilities.slice() : [];
            resolve({
              protocolVersion: this.protocolVersion,
              capabilities: this.capabilities.slice(),
            });
            continue;
          }
          this._dispatchMessage(msg);
        }
      });

      sock.on('connect', () => {
        const hello = {
          type: 'hello',
          mode: 'app',
          protocolVersion: this.requestedVersion,
          pid: process.pid,
        };
        if (this.appId) hello.appId = this.appId;
        sock.write(Buffer.from(JSON.stringify(hello) + '\0', 'utf8'));
      });
    });

    return this._connecting;
  }

  _dispatchMessage(msg) {
    if (typeof msg.id === 'number') {
      const p = this._pending.get(msg.id);
      if (!p) return;
      this._pending.delete(msg.id);
      if (p.timer) clearTimeout(p.timer);
      if (msg.error) {
        const e = msg.error;
        const code = typeof e === 'object' && e && typeof e.code === 'string' ? e.code : 'INTERNAL';
        const text = typeof e === 'object' && e && typeof e.message === 'string' ? e.message : String(e);
        p.reject(new AppError(code, text));
      } else {
        p.resolve(msg.result || {});
      }
      return;
    }
    if (typeof msg.event === 'string') {
      const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
      this.emit(msg.event, params);
      this.emit('event', msg.event, params);
    }
  }

  _handleDisconnect(err) {
    if (this._closed && !this._connected) return;
    this._connected = false;
    this._closed = true;
    this._socket = null;
    for (const [, p] of this._pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(err);
    }
    this._pending.clear();
    this._activeWindows.clear();
    this.emit('close');
  }

  async rpc(method, params = {}, timeoutMs = 30_000) {
    await this.connect();
    if (!this._socket || this._closed) {
      throw new AppError('ECLOSED', 'AppClient connection is closed');
    }
    const id = this._nextId++;
    return await new Promise((resolve, reject) => {
      let timer = null;
      if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          if (this._pending.delete(id)) {
            reject(new AppError('INTERNAL', `${method} timed out after ${timeoutMs}ms`));
          }
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      }
      this._pending.set(id, { resolve, reject, timer });
      try {
        this._socket.write(Buffer.from(JSON.stringify({ id, method, params }) + '\0', 'utf8'));
      } catch (err) {
        this._pending.delete(id);
        if (timer) clearTimeout(timer);
        reject(new AppError('ECLOSED', err.message));
      }
    });
  }

  notify(method, params = {}) {
    if (!this._socket || this._closed) return;
    try {
      this._socket.write(Buffer.from(JSON.stringify({ method, params }) + '\0', 'utf8'));
    } catch {
      // ignore
    }
  }

  _trackWindow(uid) {
    this._activeWindows.add(uid);
    if (this._socket && typeof this._socket.ref === 'function') this._socket.ref();
  }

  _untrackWindow(uid) {
    this._activeWindows.delete(uid);
    if (this._shared && this._activeWindows.size === 0) {
      this.close();
    }
  }

  async listWindows() {
    const res = await this.rpc('app.listWindows', {});
    return Array.isArray(res.windows) ? res.windows : [];
  }

  async readClipboard() {
    const res = await this.rpc('app.readClipboard', {});
    return typeof res.text === 'string' ? res.text : null;
  }

  async writeClipboard(text) {
    await this.rpc('app.writeClipboard', { text: String(text) });
  }

  close() {
    this._closed = true;
    this._connected = false;
    const sock = this._socket;
    this._socket = null;
    if (sock) {
      try {
        sock.end();
        sock.destroy();
      } catch {
        // ignore
      }
    }
    for (const [, p] of this._pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new AppError('ECLOSED', 'AppClient closed'));
    }
    this._pending.clear();
  }
}

const sharedHtmlServer = new HtmlStoreServer();
let sharedClient = null;
let nextUidSeq = 1;

function getSharedClient(socketPath, appId) {
  if (sharedClient && !sharedClient._closed && sharedClient.socketPath === (socketPath || DEFAULT_SOCKET)) {
    return sharedClient;
  }
  sharedClient = new AppClient({ socketPath, appId, _shared: true });
  return sharedClient;
}

class Webview extends EventEmitter {
  constructor(debugOrOptions = false, _target = null) {
    super();
    const opts = debugOrOptions && typeof debugOrOptions === 'object' ? debugOrOptions : { debug: Boolean(debugOrOptions) };
    this.isDebug = Boolean(opts.debug);
    this.uid = typeof opts.uid === 'string' && opts.uid ? opts.uid : `node-w${nextUidSeq++}`;
    this._client = opts.client || getSharedClient(opts.socketPath, opts.appId);
    this._title = typeof opts.title === 'string' ? opts.title : '';
    this._width = typeof opts.width === 'number' && opts.width > 0 ? Math.round(opts.width) : 800;
    this._height = typeof opts.height === 'number' && opts.height > 0 ? Math.round(opts.height) : 600;
    this._x = typeof opts.x === 'number' && Number.isFinite(opts.x) ? Math.round(opts.x) : undefined;
    this._y = typeof opts.y === 'number' && Number.isFinite(opts.y) ? Math.round(opts.y) : undefined;
    this._resizable = opts.resizable !== false;
    this._frameless = Boolean(opts.frameless);
    this._dragRegion =
      opts.dragRegion !== undefined
        ? opts.dragRegion
        : opts.easyDrag || opts.dragSelector !== undefined || opts.dragDirectOnly !== undefined
          ? {
              easyDrag: Boolean(opts.easyDrag),
              ...(typeof opts.dragSelector === 'string' ? { selector: opts.dragSelector } : {}),
              ...(opts.dragDirectOnly ? { directOnly: true } : {}),
            }
          : undefined;
    this._menu = Array.isArray(opts.menu) ? opts.menu : [];
    this._hidden = Boolean(opts.hidden);
    this._minimized = Boolean(opts.minimized);
    this._maximized = Boolean(opts.maximized);
    this._fullscreen = Boolean(opts.fullscreen);
    this._focus = opts.focus !== false;
    this._askClose = Boolean(opts.askClose);
    this._backgroundColor = typeof opts.backgroundColor === 'string' ? opts.backgroundColor : undefined;
    this._appId = typeof opts.appId === 'string' ? opts.appId : undefined;
    this._url = typeof opts.url === 'string' ? opts.url : '';
    this._pendingHtml = typeof opts.html === 'string' ? opts.html : null;
    this._initScripts = [];
    this._bindings = new Map(); // name -> { raw: boolean, fn }

    this._opened = false;
    this._opening = null;
    this._closed = false;
    this._winId = null;
    this._displayId = null;
    this._closedPromise = new Promise((resolve) => {
      this._resolveClosed = resolve;
    });

    this._onClientEvent = (event, params) => this._handleEvent(event, params);
    this._onClientClose = () => this._markClosed();
  }

  get unsafeHandle() {
    return this._winId;
  }

  get unsafeWindowHandle() {
    return this._displayId;
  }

  frameless(on = true) {
    this._frameless = Boolean(on);
    return this;
  }

  async title(v) {
    this._title = String(v ?? '');
    if (this._opening) await this._opening;
    if (this._opened && !this._closed) {
      await this._client.rpc('app.setTitle', { uid: this.uid, title: this._title });
    }
  }

  setTitle(v) {
    return this.title(v);
  }

  async size(width, height, hints = SizeHint.None) {
    if (hints === SizeHint.Fixed) this._resizable = false;
    this._width = Math.round(Number(width));
    this._height = Math.round(Number(height));
    if (this._opening) await this._opening;
    if (this._opened && !this._closed) {
      await this._client.rpc('app.resize', { uid: this.uid, width: this._width, height: this._height });
    }
  }

  setSize(width, height, hints = SizeHint.None) {
    return this.size(width, height, hints);
  }

  async navigate(url) {
    const raw = String(url ?? 'about:blank');
    const htmlFromData = decodeDataHtml(raw);
    if (htmlFromData !== null) {
      return await this.html(htmlFromData);
    }
    this._pendingHtml = null;
    this._url = raw;
    if (this._opening) await this._opening;
    if (this._opened && !this._closed) {
      await this._client.rpc('app.loadUrl', { uid: this.uid, url: raw });
    }
  }

  async html(v) {
    const content = String(v ?? '');
    if (!this._opened && !this._opening) {
      this._pendingHtml = content;
      return;
    }
    if (this._opening) await this._opening;
    if (this._closed) return;
    const url = await sharedHtmlServer.register(this.uid, content);
    this._url = url;
    await this._client.rpc('app.loadUrl', { uid: this.uid, url });
  }

  setHtml(v) {
    return this.html(v);
  }

  async init(js) {
    const source = String(js ?? '');
    if (!this._opened && !this._opening) {
      this._initScripts.push(source);
      return;
    }
    if (this._opening) await this._opening;
    if (this._opened && !this._closed) {
      await this._client.rpc('app.addInitScript', { uid: this.uid, source });
    }
  }

  async eval(js) {
    if (this._opening) await this._opening;
    if (!this._opened || this._closed) throw new AppError('ECLOSED', 'Webview window is not open');
    const res = await this._client.rpc('app.evaluateJs', { uid: this.uid, script: String(js ?? ''), awaitPromise: false });
    if (res && typeof res.exception === 'string') {
      throw new Error(res.exception);
    }
    return res ? res.value : null;
  }

  async evalAsync(js) {
    if (this._opening) await this._opening;
    if (!this._opened || this._closed) throw new AppError('ECLOSED', 'Webview window is not open');
    const res = await this._client.rpc('app.evaluateJs', { uid: this.uid, script: String(js ?? ''), awaitPromise: true });
    if (res && typeof res.exception === 'string') {
      throw new Error(res.exception);
    }
    return res ? res.value : null;
  }

  async bindRaw(name, fn) {
    const key = String(name ?? '');
    if (!key) throw new AppError('EINVAL', 'binding name must be non-empty');
    if (typeof fn !== 'function') throw new AppError('EINVAL', 'binding handler must be a function');
    this._bindings.set(key, { raw: true, fn });
    if (this._opening) await this._opening;
    if (this._opened && !this._closed) {
      const install = `window.__h5boxWebviewInstall(${escapeJsString(key)});`;
      await this._client.rpc('app.addInitScript', { uid: this.uid, source: install });
      await this._client.rpc('app.evaluateJs', { uid: this.uid, script: install });
    }
  }

  bind(name, fn) {
    const key = String(name ?? '');
    if (!key) return Promise.reject(new AppError('EINVAL', 'binding name must be non-empty'));
    if (typeof fn !== 'function') return Promise.reject(new AppError('EINVAL', 'binding handler must be a function'));
    return this.bindRaw(key, async (w, reqJson) => {
      let args;
      try {
        args = JSON.parse(reqJson);
        if (!Array.isArray(args)) args = [args];
      } catch (err) {
        return [1, JSON.stringify(String(err))];
      }
      try {
        const val = await fn(w, ...args);
        const normalized = val === undefined ? null : val;
        const encoded = JSON.stringify(normalized);
        if (encoded === undefined) {
          return [1, JSON.stringify(`JSON.stringify failed for return value ${String(normalized)}`)];
        }
        return [0, encoded];
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return [1, JSON.stringify(msg)];
      }
    });
  }

  async unbind(name) {
    const key = String(name ?? '');
    this._bindings.delete(key);
    if (this._opening) await this._opening;
    if (this._opened && !this._closed) {
      await this._client.rpc('app.evaluateJs', {
        uid: this.uid,
        script: `window.__h5boxWebviewUninstall&&window.__h5boxWebviewUninstall(${escapeJsString(key)});`,
      });
    }
  }

  dispatch(fn) {
    if (typeof fn === 'function') queueMicrotask(() => fn(this));
  }

  async setMenu(items) {
    this._menu = Array.isArray(items) ? items : [];
    if (this._opening) await this._opening;
    if (this._opened && !this._closed) {
      await this._client.rpc('app.setMenu', { uid: this.uid, items: this._menu });
    }
  }

  async setDragRegion(region) {
    this._dragRegion = region;
    if (this._opening) await this._opening;
    if (this._opened && !this._closed) {
      await this._client.rpc('app.setDragRegion', { uid: this.uid, dragRegion: region });
    }
  }

  async move(x, y) {
    this._x = Math.round(Number(x));
    this._y = Math.round(Number(y));
    if (this._opening) await this._opening;
    if (this._opened && !this._closed) {
      await this._client.rpc('app.move', { uid: this.uid, x: this._x, y: this._y });
    }
  }

  async minimize() {
    if (this._opening) await this._opening;
    if (this._opened && !this._closed) await this._client.rpc('app.setState', { uid: this.uid, state: 'minimized' });
  }

  async maximize() {
    if (this._opening) await this._opening;
    if (this._opened && !this._closed) await this._client.rpc('app.setState', { uid: this.uid, state: 'maximized' });
  }

  async restore() {
    if (this._opening) await this._opening;
    if (this._opened && !this._closed) await this._client.rpc('app.setState', { uid: this.uid, state: 'normal' });
  }

  async fullscreen(on = true) {
    if (this._opening) await this._opening;
    if (this._opened && !this._closed) {
      await this._client.rpc('app.setState', { uid: this.uid, state: on ? 'fullscreen' : 'normal' });
    }
  }

  async focus() {
    if (this._opening) await this._opening;
    if (this._opened && !this._closed) await this._client.rpc('app.focus', { uid: this.uid });
  }

  async hide() {
    if (this._opening) await this._opening;
    if (this._opened && !this._closed) await this._client.rpc('app.hide', { uid: this.uid });
  }

  async getBounds() {
    if (this._opening) await this._opening;
    if (!this._opened || this._closed) throw new AppError('ECLOSED', 'Webview window is not open');
    return await this._client.rpc('app.getBounds', { uid: this.uid });
  }

  async capturePage() {
    if (this._opening) await this._opening;
    if (!this._opened || this._closed) throw new AppError('ECLOSED', 'Webview window is not open');
    const res = await this._client.rpc('app.capturePage', { uid: this.uid });
    return Buffer.from(String(res?.data || ''), 'base64');
  }

  async pickFile(options = {}) {
    if (this._opening) await this._opening;
    if (!this._opened || this._closed) throw new AppError('ECLOSED', 'Webview window is not open');
    return await this._client.rpc('app.pickFile', { uid: this.uid, ...options }, 0);
  }

  async openFileDialog(options = {}) {
    const ans = await this.pickFile({ ...options, kind: 'open' });
    return ans && !ans.cancel && Array.isArray(ans.paths) ? ans.paths : null;
  }

  async saveFileDialog(options = {}) {
    const ans = await this.pickFile({ ...options, kind: 'save', multiple: false });
    return ans && !ans.cancel && Array.isArray(ans.paths) && ans.paths[0] ? ans.paths[0] : null;
  }

  async selectFolderDialog(options = {}) {
    const ans = await this.pickFile({ ...options, kind: 'folder', multiple: false });
    return ans && !ans.cancel && Array.isArray(ans.paths) && ans.paths[0] ? ans.paths[0] : null;
  }

  async confirmDialog(title, message, options = {}) {
    if (this._opening) await this._opening;
    if (!this._opened || this._closed) throw new AppError('ECLOSED', 'Webview window is not open');
    const res = await this._client.rpc(
      'app.confirmDialog',
      { uid: this.uid, title: String(title ?? ''), message: String(message ?? ''), ...options },
      0,
    );
    return Boolean(res && res.ok);
  }

  async messageDialog(title, message, options = {}) {
    if (this._opening) await this._opening;
    if (!this._opened || this._closed) throw new AppError('ECLOSED', 'Webview window is not open');
    await this._client.rpc(
      'app.messageDialog',
      { uid: this.uid, title: String(title ?? ''), message: String(message ?? ''), ...options },
      0,
    );
  }

  readClipboard() {
    return this._client.readClipboard();
  }

  writeClipboard(text) {
    return this._client.writeClipboard(text);
  }

  listWindows() {
    return this._client.listWindows();
  }

  open() {
    if (this._opened) {
      return Promise.resolve({
        uid: this.uid,
        displayId: this._displayId,
        title: this._title,
        url: this._url,
        x: this._x || 0,
        y: this._y || 0,
        width: this._width,
        height: this._height,
        state: 'normal',
        hidden: this._hidden,
        focused: this._focus,
      });
    }
    if (this._opening) return this._opening;

    this._opening = (async () => {
      await this._client.connect();
      this._client.on('event', this._onClientEvent);
      this._client.on('close', this._onClientClose);
      this._client._trackWindow(this.uid);

      let url = this._url || 'about:blank';
      if (this._pendingHtml !== null) {
        url = await sharedHtmlServer.register(this.uid, this._pendingHtml);
        this._pendingHtml = null;
        this._url = url;
      } else {
        const htmlFromData = decodeDataHtml(url);
        if (htmlFromData !== null) {
          url = await sharedHtmlServer.register(this.uid, htmlFromData);
          this._url = url;
        }
      }

      const initScripts = [BIND_RUNTIME_JS];
      for (const name of this._bindings.keys()) {
        initScripts.push(`window.__h5boxWebviewInstall(${escapeJsString(name)});`);
      }
      for (const src of this._initScripts) initScripts.push(src);

      const askClose = this._askClose || this.listenerCount('closing') > 0;
      const params = {
        uid: this.uid,
        title: this._title,
        url,
        width: this._width,
        height: this._height,
        resizable: this._resizable,
        frameless: this._frameless,
        hidden: this._hidden,
        minimized: this._minimized,
        maximized: this._maximized,
        fullscreen: this._fullscreen,
        focus: this._focus,
        askClose,
        bindings: ['__h5boxNodeWebview'],
        initScripts,
      };
      if (this._x !== undefined) params.x = this._x;
      if (this._y !== undefined) params.y = this._y;
      if (this._dragRegion !== undefined) params.dragRegion = this._dragRegion;
      if (this._menu.length > 0) params.menu = this._menu;
      if (this._backgroundColor) params.backgroundColor = this._backgroundColor;
      if (this._appId) params.appId = this._appId;

      try {
        const res = await this._client.rpc('app.createWindow', params);
        this._opened = true;
        this._winId = res.winId || null;
        this._displayId = typeof res.displayId === 'number' ? res.displayId : null;
        this._x = typeof res.x === 'number' ? res.x : this._x;
        this._y = typeof res.y === 'number' ? res.y : this._y;
        this._width = typeof res.width === 'number' ? res.width : this._width;
        this._height = typeof res.height === 'number' ? res.height : this._height;
        return {
          uid: this.uid,
          displayId: this._displayId,
          title: this._title,
          url,
          x: this._x || 0,
          y: this._y || 0,
          width: this._width,
          height: this._height,
          state: this._minimized ? 'minimized' : this._fullscreen ? 'fullscreen' : this._maximized ? 'maximized' : 'normal',
          hidden: this._hidden,
          focused: this._focus,
        };
      } catch (err) {
        this._client.off('event', this._onClientEvent);
        this._client.off('close', this._onClientClose);
        this._client._untrackWindow(this.uid);
        sharedHtmlServer.remove(this.uid);
        throw err;
      } finally {
        this._opening = null;
      }
    })();

    return this._opening;
  }

  async start() {
    await this.open();
    await this._closedPromise;
  }

  run() {
    return this.start();
  }

  async show() {
    if (this._opened && !this._closed) {
      await this._client.rpc('app.show', { uid: this.uid });
      return;
    }
    await this.start();
  }

  async terminate() {
    if (this._closed) return;
    if (this._opening) {
      try {
        await this._opening;
      } catch {
        return;
      }
    }
    if (this._opened && !this._closed) {
      try {
        await this._client.rpc('app.closeWindow', { uid: this.uid, force: true });
      } catch {
        // ignore if already closing
      }
    }
    this._markClosed();
  }

  destroy() {
    return this.terminate();
  }

  close() {
    return this.terminate();
  }

  _handleEvent(event, params) {
    if (!params || params.uid !== this.uid) return;
    if (event === 'app.shown') {
      this.emit('shown', params);
    } else if (event === 'app.loaded') {
      if (typeof params.url === 'string') this._url = params.url;
      this.emit('loaded', params);
    } else if (event === 'app.bindingCalled') {
      if (params.name === '__h5boxNodeWebview') {
        void this._invokeBinding(String(params.payload || ''));
      }
    } else if (event === 'app.resized') {
      this._width = params.width;
      this._height = params.height;
      this.emit('resize', { width: params.width, height: params.height });
    } else if (event === 'app.moved') {
      this._x = params.x;
      this._y = params.y;
      this.emit('move', { x: params.x, y: params.y });
    } else if (event === 'app.stateChanged') {
      this.emit('state', params.state);
    } else if (event === 'app.focused') {
      this.emit('focus');
    } else if (event === 'app.blurred') {
      this.emit('blur');
    } else if (event === 'app.menuClicked') {
      this.emit('menu', params.id);
    } else if (event === 'app.filesDropped') {
      this.emit('drop', { paths: params.paths || [], x: params.x || 0, y: params.y || 0 });
    } else if (event === 'app.closing') {
      const ev = { cancel: false };
      this.emit('closing', ev);
      this._client.notify('app.allowClose', { uid: this.uid, allow: !ev.cancel });
    } else if (event === 'app.crashed') {
      this.emit('crash', params);
      this._markClosed();
    } else if (event === 'app.closed') {
      this._markClosed();
    }
  }

  async _invokeBinding(rawPayload) {
    let req;
    try {
      req = JSON.parse(rawPayload);
    } catch {
      return;
    }
    if (!req || typeof req.seq !== 'number' || typeof req.name !== 'string') return;
    const entry = this._bindings.get(req.name);
    let isErr = 0;
    let resultJson = 'null';
    if (!entry) {
      isErr = 1;
      resultJson = JSON.stringify(`No binding registered for "${req.name}"`);
    } else {
      try {
        const res = await entry.fn(this, JSON.stringify(Array.isArray(req.args) ? req.args : []));
        isErr = res && res[0] ? 1 : 0;
        resultJson = res && typeof res[1] === 'string' ? res[1] : 'null';
      } catch (err) {
        isErr = 1;
        resultJson = JSON.stringify(err instanceof Error ? err.message : String(err));
      }
    }
    if (this._closed || !this._opened) return;
    const script = `window.__h5boxWebviewResolve&&window.__h5boxWebviewResolve(${req.seq},${isErr},${escapeJsString(resultJson)});`;
    try {
      await this._client.rpc('app.evaluateJs', { uid: this.uid, script });
    } catch {
      // Window may have navigated or closed while binding ran.
    }
  }

  _markClosed() {
    if (this._closed) return;
    this._closed = true;
    this._opened = false;
    this._client.off('event', this._onClientEvent);
    this._client.off('close', this._onClientClose);
    this._client._untrackWindow(this.uid);
    sharedHtmlServer.remove(this.uid);
    this._resolveClosed();
    this.emit('closed');
  }
}

module.exports = {
  Webview,
  SizeHint,
  AppClient,
  AppError,
  PROTOCOL_VERSION,
  default: Webview,
};
