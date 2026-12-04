"""pywebview platform backend for h5box (docs/browser.md).

Implements the standard pywebview guilib interface (matching gtk/cocoa/winforms)
over the h5box kernel Unix socket (/run/h5box/browser, mode: 'app') and the
Page Host (browser.host.js). Windows are rendered as chromeless desktop windows
through the Portal without address bar or tabs; create_file_dialog delegates to
the desktop's modal file chooser (box.display.pick).
"""

from __future__ import annotations

import http.server
import json
import logging
import mimetypes
import os
import select
import socket
import socketserver
import sys
import threading
import time
import urllib.parse
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from webview.window import FixPoint, Window
    from webview.screen import Screen

logger = logging.getLogger('pywebview')

renderer = 'h5box'
BROWSER_SOCKET = os.environ.get('H5BOX_BROWSER_SOCKET', '/run/h5box/browser')

_webview_bound = False
FileDialog: Any = None
WebViewException: Any = RuntimeError
_state: dict[str, Any] = {}
_settings: dict[str, Any] = {}
_dnd_state: dict[str, Any] | None = None
windows: list[Any] = []
Screen: Any = None
Menu: Any = None
MenuAction: Any = None
MenuSeparator: Any = None
DEFAULT_HTML: str = ''
base_uri: Any = None
create_cookie: Any = None
inject_pywebview: Any = None
js_bridge_call: Any = None
parse_file_type: Any = None
FixPoint: Any = None
Window: Any = None


def _bind_webview() -> None:
    global _webview_bound, FileDialog, WebViewException, _state, _settings, _dnd_state, windows, Screen
    global Menu, MenuAction, MenuSeparator
    global DEFAULT_HTML, base_uri, create_cookie, inject_pywebview, js_bridge_call, parse_file_type
    global FixPoint, Window
    if _webview_bound:
        return
    from webview import FileDialog as _FD, WebViewException as _WVE, _state as _st, settings as _cfg, windows as _ws
    from webview.dom import _dnd_state as _dnd
    from webview.menu import Menu as _Menu, MenuAction as _MenuAction, MenuSeparator as _MenuSeparator
    from webview.screen import Screen as _Scr
    from webview.util import (
        DEFAULT_HTML as _DH,
        base_uri as _bu,
        create_cookie as _cc,
        inject_pywebview as _ip,
        js_bridge_call as _jbc,
        parse_file_type as _pft,
    )
    from webview.window import FixPoint as _FP, Window as _Win

    FileDialog, WebViewException, _state, _settings, _dnd_state, windows = _FD, _WVE, _st, _cfg, _dnd, _ws
    Screen = _Scr
    Menu, MenuAction, MenuSeparator = _Menu, _MenuAction, _MenuSeparator
    DEFAULT_HTML, base_uri, create_cookie, inject_pywebview, js_bridge_call, parse_file_type = (
        _DH,
        _bu,
        _cc,
        _ip,
        _jbc,
        _pft,
    )
    FixPoint, Window = _FP, _Win
    _webview_bound = True


_hook_active = False


def _patch_guilib(gl: Any) -> None:
    if getattr(gl, '_h5box_patched', False):
        return
    gl._h5box_patched = True
    if hasattr(gl, 'GUI_TYPES') and 'h5box' not in gl.GUI_TYPES:
        gl.GUI_TYPES.append('h5box')
    orig_initialize = gl.initialize

    def initialize(forced_gui: str | None = None) -> Any:
        want = (forced_gui or os.environ.get('PYWEBVIEW_GUI', '') or '').strip().lower()
        if want in ('', 'h5box'):
            gl.forced_gui_ = 'h5box'
            gl.guilib = sys.modules[__name__]
            setup_app()
            return gl.guilib
        return orig_initialize(forced_gui)

    gl.initialize = initialize


def _find_spec(fullname: str, path: Any, target: Any = None) -> Any:
    global _hook_active
    if fullname != 'webview.guilib' or _hook_active:
        return None
    _hook_active = True
    try:
        for finder in list(sys.meta_path):
            if getattr(finder, 'find_spec', None) is finder or not hasattr(finder, 'find_spec'):
                continue
            spec = finder.find_spec(fullname, path, target)
            if spec and spec.loader:
                loader = spec.loader

                class _Loader:
                    def create_module(self, s: Any) -> Any:
                        fn = getattr(loader, 'create_module', None)
                        return fn(s) if fn else None

                    def exec_module(self, mod: Any) -> None:
                        loader.exec_module(mod)
                        _patch_guilib(mod)

                    def __getattr__(self, key: str) -> Any:
                        return getattr(loader, key)

                spec.loader = _Loader()
                return spec
    finally:
        _hook_active = False
    return None

_BRIDGE_INIT_JS = (
    '(function(){'
    'if(!window.webkit)window.webkit={};'
    'if(!window.webkit.messageHandlers)window.webkit.messageHandlers={};'
    'window.webkit.messageHandlers.jsBridge={'
    'postMessage:function(msg){'
    'if(typeof window.__h5boxPywebviewBridge==="function"){'
    'window.__h5boxPywebviewBridge(typeof msg==="string"?msg:JSON.stringify(msg));'
    '}}};})();'
)


class _HtmlStoreServer:
    """Per-process loopback HTTP server for pywebview html= / load_html()."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._pages: dict[str, tuple[int, bytes, str | None]] = {}
        self._seq = 0
        self._port = 0
        self._server: _ThreadedHttpServer | None = None
        self._thread: threading.Thread | None = None

    def _ensure_started(self) -> int:
        with self._lock:
            if self._server is not None:
                return self._port
            store = self

            class Handler(http.server.BaseHTTPRequestHandler):
                def log_message(self, format: str, *args: Any) -> None:
                    if _state.get('debug'):
                        logger.debug('h5box html server: ' + format, *args)

                def do_GET(self) -> None:
                    parsed = urllib.parse.urlsplit(self.path)
                    parts = parsed.path.lstrip('/').split('/', 3)
                    # /__h5box_html__/<uid>/<seq>/<optional-relpath>
                    if len(parts) < 3 or parts[0] != '__h5box_html__':
                        self.send_error(404)
                        return
                    uid = urllib.parse.unquote(parts[1])
                    rel = urllib.parse.unquote(parts[3]) if len(parts) > 3 else ''
                    with store._lock:
                        entry = store._pages.get(uid)
                    if entry is None:
                        self.send_error(404)
                        return
                    _, html_bytes, base_dir = entry
                    if not rel or rel == 'index.html':
                        self.send_response(200)
                        self.send_header('Content-Type', 'text/html; charset=utf-8')
                        self.send_header('Content-Length', str(len(html_bytes)))
                        self.send_header('Cache-Control', 'no-store')
                        self.end_headers()
                        self.wfile.write(html_bytes)
                        return
                    if not base_dir:
                        self.send_error(404)
                        return
                    base_real = os.path.realpath(base_dir)
                    target = os.path.realpath(os.path.join(base_real, rel.lstrip('/')))
                    if target != base_real and not target.startswith(base_real + os.sep):
                        self.send_error(403)
                        return
                    if not os.path.isfile(target):
                        self.send_error(404)
                        return
                    with open(target, 'rb') as f:
                        data = f.read()
                    ctype, _ = mimetypes.guess_type(target)
                    self.send_response(200)
                    self.send_header('Content-Type', ctype or 'application/octet-stream')
                    self.send_header('Content-Length', str(len(data)))
                    self.send_header('Cache-Control', 'no-store')
                    self.end_headers()
                    self.wfile.write(data)

            self._server = _ThreadedHttpServer(('127.0.0.1', 0), Handler)
            self._port = int(self._server.server_address[1])
            self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
            self._thread.start()
            return self._port

    def register(self, uid: str, html: str, base_uri: str | None = None) -> str:
        port = self._ensure_started()
        base_dir: str | None = None
        if base_uri and base_uri.startswith('file://'):
            p = urllib.parse.unquote(urllib.parse.urlsplit(base_uri).path)
            if os.path.isfile(p):
                base_dir = os.path.dirname(p)
            elif os.path.isdir(p):
                base_dir = p
        with self._lock:
            self._seq += 1
            seq = self._seq
            self._pages[uid] = (seq, html.encode('utf-8'), base_dir)
        return f'http://127.0.0.1:{port}/__h5box_html__/{urllib.parse.quote(uid, safe="")}/{seq}/'

    def remove(self, uid: str) -> None:
        with self._lock:
            self._pages.pop(uid, None)


class _ThreadedHttpServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def _wait_local_http_ready(url: str, timeout: float = 10.0) -> None:
    """Wait until a local loopback HTTP server (e.g. BottleServer) is accepting connections."""
    try:
        u = urllib.parse.urlsplit(url)
    except Exception:
        return
    if u.scheme != 'http':
        return
    host = (u.hostname or '').lower()
    if host not in ('localhost', '127.0.0.1', '::1'):
        return
    port = u.port or 80
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            with socket.create_connection(('127.0.0.1', port), timeout=0.25):
                return
        except OSError:
            time.sleep(0.025)


class _Bridge:
    """Thread-safe JSON-RPC + event client over /run/h5box/browser (mode: 'app')."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._write_lock = threading.Lock()
        self._sock: socket.socket | None = None
        self._reader: threading.Thread | None = None
        self._next_id = 0
        self._pending: dict[int, tuple[threading.Event, dict[str, Any]]] = {}
        self._closed = False
        self._done = threading.Event()
        self.views: dict[str, _AppView] = {}
        self.active_uid: str | None = None
        self.html_server = _HtmlStoreServer()

    def connect(self) -> None:
        with self._lock:
            if self._sock is not None and not self._closed:
                return
            sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                sock.connect(BROWSER_SOCKET)
            except OSError as exc:
                sock.close()
                raise WebViewException(
                    f'h5box pywebview: cannot connect to {BROWSER_SOCKET}: {exc}'
                ) from exc

            hello: dict[str, Any] = {
                'type': 'hello',
                'mode': 'app',
                'protocolVersion': 1,
                'pid': os.getpid(),
            }
            app_id = os.environ.get('H5BOX_APP_ID')
            if app_id:
                hello['appId'] = app_id
            sock.sendall(json.dumps(hello).encode('utf-8') + b'\0')

            # Read handshake reply frame ({type:'ready', protocolVersion:1, ...} or {type:'error', code, message}).
            buf = b''
            while b'\0' not in buf:
                chunk = sock.recv(65536)
                if not chunk:
                    sock.close()
                    raise WebViewException('h5box pywebview: host closed connection during handshake')
                buf += chunk
            first, rest = buf.split(b'\0', 1)
            reply = json.loads(first.decode('utf-8'))
            if reply.get('type') == 'error':
                sock.close()
                code = reply.get('code')
                msg = str(reply.get('message') or 'h5box browser host error')
                raise WebViewException(f'{code}: {msg}' if code else msg)
            if reply.get('type') != 'ready':
                sock.close()
                raise WebViewException(f'h5box pywebview: unexpected handshake reply: {reply}')

            self._sock = sock
            self._closed = False
            self._done.clear()
            self._reader = threading.Thread(target=self._read_loop, args=(sock, rest), daemon=True)
            self._reader.start()

    def _send_raw(self, payload: dict[str, Any]) -> None:
        sock = self._sock
        if sock is None or self._closed:
            raise WebViewException('h5box pywebview: connection is closed')
        frame = json.dumps(payload).encode('utf-8') + b'\0'
        with self._write_lock:
            sock.sendall(frame)

    def rpc(self, method: str, params: dict[str, Any] | None = None, timeout: float | None = 30.0) -> dict[str, Any]:
        self.connect()
        with self._lock:
            self._next_id += 1
            rid = self._next_id
            ev = threading.Event()
            box: dict[str, Any] = {}
            self._pending[rid] = (ev, box)
        try:
            self._send_raw({'id': rid, 'method': method, 'params': params or {}})
        except Exception:
            with self._lock:
                self._pending.pop(rid, None)
            raise
        if not ev.wait(timeout):
            with self._lock:
                self._pending.pop(rid, None)
            raise WebViewException(f'h5box pywebview: {method} timed out')
        if 'error' in box:
            raise WebViewException(str(box['error']))
        return box.get('result', {})

    def notify(self, method: str, params: dict[str, Any] | None = None) -> None:
        if self._sock is None or self._closed:
            return
        try:
            self._send_raw({'method': method, 'params': params or {}})
        except Exception:
            pass

    def _read_loop(self, sock: socket.socket, initial: bytes) -> None:
        buf = initial
        try:
            while True:
                while b'\0' in buf:
                    raw, buf = buf.split(b'\0', 1)
                    if not raw:
                        continue
                    try:
                        msg = json.loads(raw.decode('utf-8'))
                    except Exception:
                        continue
                    self._handle_message(msg)
                r, _, _ = select.select([sock], [], [], 0.25)
                if not r:
                    if self._closed:
                        break
                    continue
                chunk = sock.recv(65536)
                if not chunk:
                    break
                buf += chunk
        except OSError:
            pass
        finally:
            self._closed = True
            with self._lock:
                for _, (ev, box) in list(self._pending.items()):
                    box['error'] = 'h5box browser host disconnected'
                    ev.set()
                self._pending.clear()
                leftover = list(self.views.values())
                self.views.clear()
            for v in leftover:
                v._mark_closed()
            self._done.set()

    def _handle_message(self, msg: dict[str, Any]) -> None:
        if 'id' in msg and isinstance(msg['id'], int):
            with self._lock:
                entry = self._pending.pop(msg['id'], None)
            if entry:
                ev, box = entry
                if 'error' in msg:
                    err = msg['error']
                    if isinstance(err, dict):
                        code = err.get('code')
                        text = err.get('message', str(err))
                        box['error'] = f'{code}: {text}' if code and not str(text).startswith(f'{code}:') else str(text)
                    else:
                        box['error'] = str(err)
                else:
                    box['result'] = msg.get('result', {})
                ev.set()
            return

        event = msg.get('event')
        params = msg.get('params') or {}
        if not isinstance(event, str):
            return
        uid = params.get('uid')
        with self._lock:
            view = self.views.get(uid) if isinstance(uid, str) else None
        if view is None:
            return

        if event == 'app.loaded':
            url = params.get('url')
            if isinstance(url, str):
                view.current_url = url
            # Inject upstream window.pywebview + API stubs off the reader thread so
            # synchronous before_load handlers can safely call window RPCs.
            threading.Thread(target=inject_pywebview, args=('gtkwebkit2', view.window), daemon=True).start()

        elif event == 'app.filesDropped':
            raw_paths = params.get('paths')
            if isinstance(raw_paths, list) and _dnd_state is not None and _dnd_state.get('num_listeners', 0) > 0:
                pairs = [(os.path.basename(p), str(p)) for p in raw_paths if isinstance(p, str) and p]
                if pairs:
                    _dnd_state['paths'] += pairs
                    if len(_dnd_state['paths']) > 256:
                        del _dnd_state['paths'][:-256]

        elif event == 'app.menuClicked':
            mid = params.get('id')
            fn = view.menu_actions.get(mid) if isinstance(mid, str) else None
            if callable(fn):
                def _run_menu(action: Any = fn) -> None:
                    try:
                        action()
                    except Exception:
                        logger.exception('Exception in pywebview menu handler')

                threading.Thread(target=_run_menu, daemon=True).start()

        elif event == 'app.bindingCalled':
            if params.get('name') == '__h5boxPywebviewBridge':
                try:
                    body = json.loads(str(params.get('payload') or '{}'))
                except Exception:
                    return
                if not isinstance(body, dict):
                    return
                func_name = body.get('funcName')
                if func_name == 'pywebviewMoveWindow':
                    # Frameless / easy_drag window dragging is handled directly by Page Agent + Page Host
                    # in desktop coordinates; ignore customize.js's OS-screen-coordinate move requests.
                    return
                if func_name == '_pywebviewAlert':
                    threading.Thread(
                        target=self.rpc,
                        args=('app.messageDialog', {'uid': view.uid, 'title': view.title, 'message': str(body.get('params', '')), 'kind': 'info'}, None),
                        daemon=True,
                    ).start()
                elif isinstance(func_name, str):
                    js_bridge_call(view.window, func_name, body.get('params'), body.get('id', ''))

        elif event == 'app.resized':
            w = int(params.get('width', view.width))
            h = int(params.get('height', view.height))
            if w != view.width or h != view.height:
                view.width = w
                view.height = h
                view.window.events.resized.set(w, h)

        elif event == 'app.moved':
            x = int(params.get('x', view.x))
            y = int(params.get('y', view.y))
            if x != view.x or y != view.y:
                view.x = x
                view.y = y
                view.window.events.moved.set(x, y)

        elif event == 'app.stateChanged':
            st = str(params.get('state', 'normal'))
            prev = view.state
            view.state = st
            view.is_fullscreen = st == 'fullscreen'
            if st == 'minimized':
                view.window.events.minimized.set()
            elif st == 'maximized':
                view.window.events.maximized.set()
            elif st == 'normal' and prev in ('minimized', 'maximized', 'fullscreen'):
                view.window.events.restored.set()

        elif event == 'app.focused':
            self.active_uid = view.uid

        elif event == 'app.blurred':
            if self.active_uid == view.uid:
                self.active_uid = None

        elif event == 'app.closing':
            # Run closing handlers & optional confirmation on a worker thread so evaluate_js/dialogs never deadlock.
            threading.Thread(target=view._handle_closing_request, daemon=True).start()

        elif event == 'app.closed' or event == 'app.crashed':
            with self._lock:
                self.views.pop(view.uid, None)
                if self.active_uid == view.uid:
                    self.active_uid = None
                empty = len(self.views) == 0
            self.html_server.remove(view.uid)
            view._mark_closed()
            if empty:
                self._done.set()

    def close(self) -> None:
        self._closed = True
        sock = self._sock
        self._sock = None
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass
        self._done.set()


def _serialize_menu(items: list[Any], actions: dict[str, Any]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for item in items:
        if MenuSeparator is not None and isinstance(item, MenuSeparator):
            out.append({'type': 'separator'})
        elif MenuAction is not None and isinstance(item, MenuAction):
            mid = f'm{len(actions) + 1}'
            actions[mid] = item.function
            out.append({'type': 'action', 'id': mid, 'title': str(item.title)})
        elif Menu is not None and isinstance(item, Menu):
            out.append({'type': 'submenu', 'title': str(item.title), 'items': _serialize_menu(list(item.items), actions)})
    return out


class _AppView:
    def __init__(self, bridge: _Bridge, window: Window) -> None:
        self.bridge = bridge
        self.window = window
        self.uid = window.uid
        self.title = window.title
        self.width = int(window.initial_width)
        self.height = int(window.initial_height)
        self.x = int(window.initial_x) if window.initial_x is not None else 0
        self.y = int(window.initial_y) if window.initial_y is not None else 0
        self.state = 'fullscreen' if window.fullscreen else 'maximized' if window.maximized else 'minimized' if window.minimized else 'normal'
        self.is_fullscreen = bool(window.fullscreen)
        self.current_url: str | None = None
        self.menu_actions: dict[str, Any] = {}
        self.closed = False

    def open(self) -> None:
        url = self.window.real_url
        if not url:
            html = self.window.html if self.window.html is not None else DEFAULT_HTML
            url = self.bridge.html_server.register(self.uid, html, base_uri())
        else:
            _wait_local_http_ready(url)

        self.current_url = url
        with self.bridge._lock:
            self.bridge.views[self.uid] = self

        raw_menu = list(getattr(self.window, 'menu', None) or _state.get('menu') or [])
        self.menu_actions.clear()
        serialized_menu = _serialize_menu(raw_menu, self.menu_actions) if raw_menu else []

        drag_selector = str(_settings.get('DRAG_REGION_SELECTOR', '.pywebview-drag-region') or '')
        drag_direct_only = bool(_settings.get('DRAG_REGION_DIRECT_TARGET_ONLY', False))

        params: dict[str, Any] = {
            'uid': self.uid,
            'title': self.window.title,
            'url': url,
            'width': self.width,
            'height': self.height,
            'resizable': bool(self.window.resizable),
            'frameless': bool(self.window.frameless),
            'easyDrag': bool(self.window.easy_drag),
            'dragSelector': drag_selector,
            'dragDirectOnly': drag_direct_only,
            'hidden': bool(self.window.hidden),
            'minimized': bool(self.window.minimized),
            'maximized': bool(self.window.maximized),
            'fullscreen': bool(self.window.fullscreen),
            'focus': bool(self.window.focus),
            'askClose': True,
            'backgroundColor': self.window.background_color,
            'bindings': ['__h5boxPywebviewBridge'],
            'initScripts': [_BRIDGE_INIT_JS],
        }
        if serialized_menu:
            params['menu'] = serialized_menu
        if self.window.initial_x is not None:
            params['x'] = int(self.window.initial_x)
        if self.window.initial_y is not None:
            params['y'] = int(self.window.initial_y)

        try:
            res = self.bridge.rpc('app.createWindow', params)
        except Exception:
            with self.bridge._lock:
                self.bridge.views.pop(self.uid, None)
            self.bridge.html_server.remove(self.uid)
            raise

        self.x = int(res.get('x', self.x))
        self.y = int(res.get('y', self.y))
        self.width = int(res.get('width', self.width))
        self.height = int(res.get('height', self.height))
        if not self.window.hidden and not self.window.minimized and self.window.focus:
            self.bridge.active_uid = self.uid
        self.window.events.shown.set()

    def _handle_closing_request(self) -> None:
        should_cancel = self.window.events.closing.set()
        if should_cancel:
            self.bridge.notify('app.allowClose', {'uid': self.uid, 'allow': False})
            return
        if self.window.confirm_close:
            msg = self.window.localization.get('global.quitConfirmation', 'Do you really want to quit?')
            ok = create_confirmation_dialog(self.title, msg, self.uid)
            if not ok:
                self.bridge.notify('app.allowClose', {'uid': self.uid, 'allow': False})
                return
        self.bridge.notify('app.allowClose', {'uid': self.uid, 'allow': True})

    def _mark_closed(self) -> None:
        if self.closed:
            return
        self.closed = True
        if self.window in windows:
            try:
                windows.remove(self.window)
            except ValueError:
                pass
        self.window.events.closed.set()


_bridge = _Bridge()


def setup_app() -> None:
    _bind_webview()
    _bridge.connect()


def create_window(window: Window) -> None:
    _bind_webview()
    view = _AppView(_bridge, window)
    view.open()
    if window.uid == 'master':
        try:
            while not _bridge._done.is_set():
                _bridge._done.wait(0.1)
        except KeyboardInterrupt:
            pass
        finally:
            _bridge.close()


def set_title(title: str, uid: str) -> None:
    view = _bridge.views.get(uid)
    if not view:
        return
    view.title = title
    _bridge.rpc('app.setTitle', {'uid': uid, 'title': title})


def destroy_window(uid: str) -> None:
    view = _bridge.views.get(uid)
    if not view:
        return
    try:
        _bridge.rpc('app.closeWindow', {'uid': uid, 'force': True})
    except Exception:
        pass
    with _bridge._lock:
        _bridge.views.pop(uid, None)
        empty = len(_bridge.views) == 0
    _bridge.html_server.remove(uid)
    view._mark_closed()
    if empty:
        _bridge._done.set()


def toggle_fullscreen(uid: str) -> None:
    view = _bridge.views.get(uid)
    if not view:
        return
    target = 'normal' if view.is_fullscreen else 'fullscreen'
    view.is_fullscreen = target == 'fullscreen'
    _bridge.rpc('app.setState', {'uid': uid, 'state': target})


def add_tls_cert(certfile: str) -> None:
    pass


def set_on_top(uid: str, top: bool) -> None:
    if top and uid in _bridge.views:
        _bridge.rpc('app.focus', {'uid': uid})


def resize(width: int, height: int, uid: str, fix_point: FixPoint | None = None) -> None:
    _bind_webview()
    view = _bridge.views.get(uid)
    if not view:
        return
    if fix_point is None:
        fix_point = FixPoint.NORTH | FixPoint.WEST
    w, h = int(width), int(height)
    nx, ny = view.x, view.y
    if fix_point & FixPoint.EAST:
        nx += view.width - w
    if fix_point & FixPoint.SOUTH:
        ny += view.height - h
    if nx != view.x or ny != view.y:
        _bridge.rpc('app.move', {'uid': uid, 'x': nx, 'y': ny})
    _bridge.rpc('app.resize', {'uid': uid, 'width': w, 'height': h})


def move(x: int, y: int, uid: str) -> None:
    view = _bridge.views.get(uid)
    if not view:
        return
    _bridge.rpc('app.move', {'uid': uid, 'x': int(x), 'y': int(y)})


def hide(uid: str) -> None:
    if uid in _bridge.views:
        _bridge.rpc('app.hide', {'uid': uid})


def show(uid: str) -> None:
    if uid in _bridge.views:
        _bridge.rpc('app.show', {'uid': uid})


def maximize(uid: str) -> None:
    if uid in _bridge.views:
        _bridge.rpc('app.setState', {'uid': uid, 'state': 'maximized'})


def minimize(uid: str) -> None:
    if uid in _bridge.views:
        _bridge.rpc('app.setState', {'uid': uid, 'state': 'minimized'})


def restore(uid: str) -> None:
    if uid in _bridge.views:
        _bridge.rpc('app.setState', {'uid': uid, 'state': 'normal'})


def clear_cookies(uid: str) -> None:
    if uid not in _bridge.views:
        return
    script = (
        'document.cookie.split(";").forEach(function(c){'
        'var k=c.split("=")[0].trim();'
        'if(k)document.cookie=k+"=;expires=Thu, 01 Jan 1970 00:00:00 GMT;path=/";'
        '});'
    )
    evaluate_js(script, uid, False)


def get_cookies(uid: str) -> list[Any]:
    if uid not in _bridge.views:
        return []
    raw = evaluate_js('document.cookie', uid, False)
    if not raw or not isinstance(raw, str):
        return []
    out = []
    for part in raw.split(';'):
        part = part.strip()
        if '=' in part:
            out.append(create_cookie(part))
    return out


def get_current_url(uid: str) -> str | None:
    view = _bridge.views.get(uid)
    if not view:
        return None
    try:
        res = _bridge.rpc('app.getBounds', {'uid': uid})
        url = res.get('url')
        if isinstance(url, str):
            view.current_url = url
    except Exception:
        pass
    return None if not view.current_url or view.current_url == 'about:blank' else view.current_url


def load_url(url: str, uid: str) -> None:
    view = _bridge.views.get(uid)
    if not view:
        return
    _wait_local_http_ready(url)
    view.current_url = url
    _bridge.rpc('app.loadUrl', {'uid': uid, 'url': url})


def load_html(content: str, base_uri: str, uid: str) -> None:
    view = _bridge.views.get(uid)
    if not view:
        return
    url = _bridge.html_server.register(uid, content, base_uri)
    view.current_url = url
    _bridge.rpc('app.loadUrl', {'uid': uid, 'url': url})


def evaluate_js(script: str, uid: str, parse_json: bool = True) -> Any:
    if uid not in _bridge.views:
        return None
    res = _bridge.rpc('app.evaluateJs', {'uid': uid, 'script': script})
    if 'exception' in res:
        logger.error('JavaScript evaluation error: %s', res['exception'])
        return None
    val = res.get('value')
    if parse_json and isinstance(val, str) and val != '':
        try:
            return json.loads(val)
        except Exception:
            return val
    return val


def create_confirmation_dialog(title: str, message: str, uid: str) -> bool:
    if uid not in _bridge.views:
        return False
    res = _bridge.rpc('app.confirmDialog', {'uid': uid, 'title': title, 'message': message}, timeout=None)
    return bool(res.get('ok'))


def create_file_dialog(
    dialog_type: int,
    directory: str,
    allow_multiple: bool,
    save_filename: str,
    file_types: Any,
    uid: str,
) -> tuple[str, ...] | None:
    if uid not in _bridge.views:
        return None
    if dialog_type == FileDialog.FOLDER:
        kind = 'folder'
    elif dialog_type == FileDialog.SAVE:
        kind = 'save'
    else:
        kind = 'open'

    filters = []
    for ft in file_types or ():
        desc, exts = parse_file_type(ft)
        patterns = [e.strip() for e in exts.split(';') if e.strip()]
        filters.append({'name': desc, 'patterns': patterns, 'mimes': []})

    params: dict[str, Any] = {
        'uid': uid,
        'kind': kind,
        'multiple': bool(allow_multiple) if kind != 'save' else False,
    }
    if directory:
        params['currentFolder'] = directory
    if save_filename and kind == 'save':
        params['currentName'] = save_filename
    if filters:
        params['filters'] = filters

    try:
        res = _bridge.rpc('app.pickFile', params, timeout=None)
    except WebViewException as exc:
        logger.warning('create_file_dialog failed: %s', exc)
        return None
    if res.get('cancel') or not res.get('paths'):
        return None
    paths = [str(p) for p in res['paths']]
    return tuple(paths) if paths else None


def get_position(uid: str) -> tuple[int, int] | None:
    view = _bridge.views.get(uid)
    if not view:
        return None
    try:
        res = _bridge.rpc('app.getBounds', {'uid': uid})
        view.x = int(res.get('x', view.x))
        view.y = int(res.get('y', view.y))
    except Exception:
        pass
    return (view.x, view.y)


def get_size(uid: str) -> tuple[int, int] | None:
    view = _bridge.views.get(uid)
    if not view:
        return None
    try:
        res = _bridge.rpc('app.getBounds', {'uid': uid})
        view.width = int(res.get('width', view.width))
        view.height = int(res.get('height', view.height))
    except Exception:
        pass
    return (view.width, view.height)


def get_active_window() -> Window | None:
    uid = _bridge.active_uid
    if uid is None:
        try:
            res = _bridge.rpc('app.getActiveWindow', {})
            uid = res.get('uid')
        except Exception:
            uid = None
    view = _bridge.views.get(uid) if isinstance(uid, str) else None
    return view.window if view else None


def get_screens() -> list[Screen]:
    _bind_webview()
    try:
        res = _bridge.rpc('app.getScreens', {})
        raw = res.get('screens') or []
        if raw:
            return [
                Screen(
                    s.get('x', 0),
                    s.get('y', 0),
                    s.get('width', 1280),
                    s.get('height', 800),
                    scale=s.get('scale', 1.0),
                )
                for s in raw
            ]
    except Exception:
        pass
    return [Screen(0, 0, 1280, 800, scale=1.0)]
