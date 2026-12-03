"""h5box Python startup hook: registers the 'h5box' pywebview backend on demand.

Installed into /usr/lib/python3.x/sitecustomize.py so unmodified `pip install
pywebview` automatically discovers and uses h5box_pywebview when running inside
h5box (via PYWEBVIEW_GUI=h5box, webview.start(gui='h5box'), or by default when
no other GUI is requested). Zero import-time cost for scripts that do not import
webview.
"""

import os
import sys


def _patch_guilib(gl):
    if getattr(gl, '_h5box_patched', False):
        return
    gl._h5box_patched = True

    if hasattr(gl, 'GUI_TYPES') and 'h5box' not in gl.GUI_TYPES:
        gl.GUI_TYPES.append('h5box')

    orig_init = gl.initialize

    def initialize(forced_gui=None):
        env_gui = os.environ.get('PYWEBVIEW_GUI', '').strip().lower()
        want = (forced_gui or env_gui or '').strip().lower()
        if want in ('', 'h5box'):
            import h5box_pywebview as backend

            gl.forced_gui_ = 'h5box'
            gl.guilib = backend
            backend.setup_app()
            return backend
        return orig_init(forced_gui)

    gl.initialize = initialize


class _H5BoxPywebviewLoader:
    def __init__(self, inner):
        self._inner = inner

    def create_module(self, spec):
        fn = getattr(self._inner, 'create_module', None)
        return fn(spec) if fn is not None else None

    def exec_module(self, module):
        self._inner.exec_module(module)
        _patch_guilib(module)

    def __getattr__(self, name):
        return getattr(self._inner, name)


class _H5BoxPywebviewFinder:
    def __init__(self):
        self._active = False

    def find_spec(self, fullname, path, target=None):
        if fullname != 'webview.guilib' or self._active:
            return None
        self._active = True
        try:
            for finder in sys.meta_path:
                if finder is self or not hasattr(finder, 'find_spec'):
                    continue
                spec = finder.find_spec(fullname, path, target)
                if spec is not None and spec.loader is not None:
                    spec.loader = _H5BoxPywebviewLoader(spec.loader)
                    return spec
            return None
        finally:
            self._active = False


if not any(type(f).__name__ == '_H5BoxPywebviewFinder' for f in sys.meta_path):
    sys.meta_path.insert(0, _H5BoxPywebviewFinder())
