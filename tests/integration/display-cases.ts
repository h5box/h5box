// What the display's tests share between Node (display.test.ts) and the browser (tests/e2e/steps/89-display.mjs):
// a Wayland client written in plain Python (no libwayland), which speaks the wire protocol itself, and a reader of
// the PNGs the display writes.

import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { keyFor } from '../../src/display/keys.ts';

/**
 * python3 /tmp/wl.py TITLE APP_ID WIDTH HEIGHT RRGGBB [--frames N [--redraw]] [--bad] [--scale N] [--resize]
 *                    [--copy TEXT|--copy-bytes N|--copy-key TEXT] [--paste] [--cursor] [--lock] [--fullscreen]
 *
 * Connects to $XDG_RUNTIME_DIR/$WAYLAND_DISPLAY, binds the globals, makes a toplevel window whose wl_shm buffer
 * (a memfd it maps) holds four quadrants: red, green, blue and RRGGBB; answers configures, and prints what it is
 * sent, a line each ("mapped", "configure W H STATES" with the states joined by commas or "-", "pointer enter X Y",
 * "button B S", "key K S", "close", ...) until the window is closed. --frames N: then asks for N frame callbacks
 * one after another and prints how long they took; with --redraw, each commit attaches the buffer again with all
 * of it damaged, as a program that draws every frame does. --bad: once mapped, sends a request to an object it
 * does not have. --scale N: a buffer N times the size, with wl_surface.set_buffer_scale(N). --resize: draws the
 * quadrants again at the size a configure asks for (not 0), and prints "drawn W H". --copy TEXT: once it has the
 * keyboard, sets the selection (wl_data_device) to a source of text/plain;charset=utf-8 that writes TEXT when asked
 * ("sent TYPE"; "cancelled" when another selection replaces it); --copy-bytes N: N bytes of "x" instead; --copy-key
 * TEXT: so at each key it is sent pressed, as a program does on Ctrl+C ("copy" each time). --paste:
 * reads each selection it is offered with that type and prints "paste TEXT" (the first 40 characters and the length
 * past them), or "selection none". --cursor: at each pointer enter, sets a cursor of its own (wl_pointer.set_cursor):
 * a surface with a 4 × 4 magenta buffer, its hotspot at (1, 1) ("cursor set"). --popup: at each press of a button, a
 * popup (xdg_popup, 40 × 30, yellow, the next magenta, ...) that grabs with the press's serial, its top left where the
 * pointer is, sliding and flipping to stay on the output: on the window, the popups open are closed first ("popup
 * closed N", topmost first); on a popup, those above it are, and the new one opens on it. "popup N X Y W H" for its
 * configure (relative to its parent), "popup_done N" when the display dismisses it (the client destroys it then).
 * --lock: once mapped, asks for a persistent pointer lock on its surface (zwp_pointer_constraints_v1) and hears relative
 * motion (zwp_relative_pointer_v1): "locked", "unlocked", "relative DX DY". --fullscreen: each press of F asks for
 * fullscreen, or out of it where the last configure had it ("ask fullscreen", "ask normal"). --text-input: a text
 * input (zwp_text_input_v3), enabled at each enter with the content type terminal and a cursor rectangle of 2 × 18 at
 * (X, 20), X 10 at first and 10 more for each character committed (sent again after the done that answers its
 * commit, as the protocol asks): "ti enter", "ti leave", "preedit JSON BEGIN END", "commit JSON", "done SERIAL".
 * --drop: takes what is dragged onto it (wl_data_device's drag and drop): text/uri-list, else the UTF-8 text type, and
 * the copy; "drag enter X Y TYPES" (comma-separated), "drag motion X Y", "drag leave", "action N"; at the drop, "drop",
 * then for each URI "dropped PATH SIZE SHA256" (the file read through) or "dropped PATH dir N" (N files in it, all
 * levels), or "dropped text JSON"; then finish. --drop-refuse: takes nothing (no type, no action). --paste-type MIME:
 * reads each selection it is offered with MIME as that ("paste-data MIME SIZE SHA256"; the bytes in /tmp/paste-data). --copy-file MIME PATH: once it
 * has the keyboard, sets the selection to a source of MIME alone that writes the file's bytes ("sent MIME"). --inhibit:
 * once mapped, an idle inhibitor on its surface (zwp_idle_inhibit_manager_v1: "inhibit on"); each press of I destroys
 * it or makes a new one ("inhibit off", "inhibit on"). --order (with --text-input): a text field holding "old.xlsx" that, as
 * craft-libs does, takes each read's input as one frame and out of order: the input method's commits, then Ctrl+A
 * (select all), then typed keys (lower-case letters, digits, . / - and space), then Return ("submit=TEXT"), which it
 * drops in the frame after a commit (the key that confirmed it); after a commit it draws once more at the next frame
 * callback. After a frame that changed it, "buf=TEXT"; a commit of the surface after each frame that did anything.
 */
export const WAYLAND_CLIENT_PY = String.raw`
import json, mmap, os, select, socket, struct, sys, time
import hashlib, urllib.parse

title, app_id, W, H, rgb = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4]), sys.argv[5]
opts = sys.argv[6:]
frames = int(opts[opts.index('--frames') + 1]) if '--frames' in opts else 0
scale = int(opts[opts.index('--scale') + 1]) if '--scale' in opts else 1
sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
sock.connect(os.path.join(os.environ['XDG_RUNTIME_DIR'], os.environ['WAYLAND_DISPLAY']))

def out(*words):
    print(*words, flush=True)

ids = [1]
def new():
    ids[0] += 1
    return ids[0]
def u(v): return struct.pack('<I', v)
def i(v): return struct.pack('<i', v)
def s(text):
    b = text.encode() + b'\0'
    return u(len(b)) + b + b'\0' * (-len(b) % 4)
def send(obj, op, payload=b'', fds=()):
    msg = struct.pack('<II', obj, ((8 + len(payload)) << 16) | op) + payload
    if fds:
        socket.send_fds(sock, [msg], list(fds))
    else:
        sock.sendall(msg)

buf = b''
fds = []
def next_event():
    global buf
    while True:
        if len(buf) >= 8:
            obj, word = struct.unpack_from('<II', buf)
            size = word >> 16
            if len(buf) >= size:
                payload, buf = buf[8:size], buf[size:]
                return obj, word & 0xffff, payload
        data, got, _, _ = socket.recv_fds(sock, 65536, 16)
        if not data:
            out('eof')
            sys.exit(2)
        buf += data
        fds.extend(got)

kind = {1: 'display'}
order = '--order' in opts
field = {'text': 'old.xlsx', 'sel': (8, 8), 'ctrl': False, 'typed': None, 'commits': [], 'all': False, 'keys': '',
         'enter': False, 'guard': 0, 'redraw': False}
CHARS = dict(zip(range(16, 26), 'qwertyuiop')) | dict(zip(range(30, 39), 'asdfghjkl')) | dict(zip(range(44, 51), 'zxcvbnm'))
CHARS |= dict(zip(range(2, 12), '1234567890')) | {12: '-', 52: '.', 53: '/', 57: ' '}
def field_put(text):
    lo, hi = min(field['sel']), max(field['sel'])
    field['text'] = field['text'][:lo] + text + field['text'][hi:]
    field['sel'] = (lo + len(text), lo + len(text))
def field_frame():
    guarded, field['guard'] = field['guard'] > 0, max(0, field['guard'] - 1)
    for text in field['commits']:
        field_put(text)
        field['guard'] = 1
    if field['all']:
        field['sel'] = (0, len(field['text']))
    if field['keys']:
        field_put(field['keys'])
    if field['enter'] and not guarded:
        out('submit=' + field['text'])
    if field['commits'] or field['all'] or field['keys']:
        out('buf=' + field['text'])
    if field['commits']:
        cb = new()
        kind[cb] = 'redraw'
        send(surface, 3, u(cb))
    if field['commits'] or field['all'] or field['keys'] or field['enter'] or field['redraw']:
        send(surface, 6)
    field.update(commits=[], all=False, keys='', enter=False, redraw=False)
STATES = {1: 'maximized', 2: 'fullscreen', 3: 'resizing', 4: 'activated'}
asked = [None]
win = {'mapped': False, 'size': None, 'buffer': None, 'bw': 0, 'bh': 0}
TEXT = 'text/plain;charset=utf-8'
copy = opts[opts.index('--copy') + 1].encode() if '--copy' in opts else b'x' * int(opts[opts.index('--copy-bytes') + 1]) if '--copy-bytes' in opts else None
copy_key = opts[opts.index('--copy-key') + 1].encode() if '--copy-key' in opts else None
selected = [None]
def set_selection(serial, text):
    selected[0] = text
    source = new()
    kind[source] = 'source'
    send(manager, 0, u(source))
    send(source, 0, s(TEXT))
    send(device, 1, u(source) + u(serial))
offers = {}
copied = [False]
cursor_surface = [None]
def set_cursor(serial):
    if cursor_surface[0] is None:
        cs = new()
        kind[cs] = 'cursor'
        send(compositor, 0, u(cs))
        fd = os.memfd_create('wl-cursor', os.MFD_CLOEXEC)
        os.ftruncate(fd, 64)
        mmap.mmap(fd, 64)[:] = bgra('ff00ff') * 16
        pool, b = new(), new()
        kind[pool], kind[b] = 'pool', 'cursor buffer'
        send(shm, 0, u(pool) + i(64), [fd])
        os.close(fd)
        send(pool, 0, u(b) + i(0) + i(4) + i(4) + i(16) + u(0))
        send(pool, 1)
        send(cs, 1, u(b) + i(0) + i(0))
        send(cs, 6)
        cursor_surface[0] = cs
    send(pointer, 0, u(serial) + u(cursor_surface[0]) + i(1) + i(1))
    out('cursor set')
popups = []
popup_count = [0]
on = [None, 0.0, 0.0]
def solid(w, h, hexrgb):
    fd = os.memfd_create('wl-solid', os.MFD_CLOEXEC)
    os.ftruncate(fd, w * h * 4)
    mmap.mmap(fd, w * h * 4)[:] = bgra(hexrgb) * (w * h)
    pool, b = new(), new()
    kind[pool], kind[b] = 'pool', 'solid buffer'
    send(shm, 0, u(pool) + i(w * h * 4), [fd])
    os.close(fd)
    send(pool, 0, u(b) + i(0) + i(w) + i(h) + i(w * 4) + u(0))
    send(pool, 1)
    return b
def popup_close(q):
    send(q['popup'], 0)
    send(q['xdg'], 0)
    send(q['surface'], 0)
    popups.remove(q)
def popup_open(serial):
    under = [q for q in popups if q['surface'] == on[0]]
    while popups and (not under or popups[-1] is not under[0]):
        out('popup closed', popups[-1]['n'])
        popup_close(popups[-1])
    parent = under[0]['xdg'] if under else xdg_surface
    popup_count[0] += 1
    pos, s, x, p = new(), new(), new(), new()
    kind[pos], kind[s], kind[x], kind[p] = 'positioner', 'popup surface', 'popup xdg', 'popup'
    send(wm_base, 1, u(pos))
    send(pos, 1, i(40) + i(30))
    send(pos, 2, i(int(on[1])) + i(int(on[2])) + i(1) + i(1))
    send(pos, 3, u(5))
    send(pos, 4, u(8))
    send(pos, 5, u(1 | 2 | 4 | 8))
    send(compositor, 0, u(s))
    send(wm_base, 2, u(x) + u(s))
    send(x, 2, u(p) + u(parent) + u(pos))
    send(pos, 0)
    send(p, 1, u(seat) + u(serial))
    send(s, 6)
    popups.append({'surface': s, 'xdg': x, 'popup': p, 'n': popup_count[0]})
def popup_of(obj, field):
    return next((q for q in popups if q[field] == obj), None)
def string_at(p, at):
    n = struct.unpack_from('<I', p, at)[0]
    return p[at + 4:at + 4 + n - 1].decode()
def paste(offer):
    r, w = os.pipe()
    send(offer, 1, s(TEXT), [w])
    os.close(w)
    data = b''
    while True:
        b = os.read(r, 65536)
        if not b:
            break
        data += b
    os.close(r)
    text = data.decode()
    out('paste', text[:40] + (' +%d' % (len(text) - 40) if len(text) > 40 else ''))
paste_type = opts[opts.index('--paste-type') + 1] if '--paste-type' in opts else None
copy_file = opts[opts.index('--copy-file') + 1:opts.index('--copy-file') + 3] if '--copy-file' in opts else None
def receive_all(offer, mime, chunk):
    # What the offer gives as mime, a piece at a time to chunk(); its size.
    r, w = os.pipe()
    send(offer, 1, s(mime), [w])
    os.close(w)
    n = 0
    while True:
        b = os.read(r, 1 << 16)
        if not b:
            break
        chunk(b)
        n += len(b)
    os.close(r)
    return n
def paste_data(offer):
    h = hashlib.sha256()
    with open('/tmp/paste-data', 'wb') as f:
        n = receive_all(offer, paste_type, lambda b: (h.update(b), f.write(b)))
    out('paste-data', paste_type, n, h.hexdigest())
def set_selection_as(serial, mime, data):
    selected[0] = data
    source = new()
    kind[source] = 'source'
    send(manager, 0, u(source))
    send(source, 0, s(mime))
    send(device, 1, u(source) + u(serial))
def file_sha(path):
    h = hashlib.sha256()
    n = 0
    with open(path, 'rb') as f:
        while True:
            b = f.read(1 << 20)
            if not b:
                break
            h.update(b)
            n += len(b)
    return n, h.hexdigest()
dragged = {'offer': None, 'type': None}
def drag_event(op, p):
    if op == 1:
        serial, _surface, x, y, offer = struct.unpack_from('<IIiiI', p)
        types = offers.get(offer, [])
        out('drag enter', x / 256, y / 256, ','.join(types))
        want = None if '--drop-refuse' in opts else 'text/uri-list' if 'text/uri-list' in types else TEXT if TEXT in types else None
        dragged.update(offer=offer, type=want)
        send(offer, 0, u(serial) + (s(want) if want else u(0)))
        send(offer, 4, u(1 if want else 0) + u(1 if want else 0))
    elif op == 2:
        out('drag leave')
        if dragged['offer']:
            send(dragged['offer'], 2)
        dragged['offer'] = None
    elif op == 3:
        out('drag motion', *[v / 256 for v in struct.unpack_from('<ii', p, 4)])
    elif op == 4:
        out('drop')
        offer, want = dragged['offer'], dragged['type']
        data = []
        receive_all(offer, want, data.append)
        data = b''.join(data).decode()
        if want == 'text/uri-list':
            for line in data.split('\r\n'):
                if not line:
                    continue
                path = urllib.parse.unquote(line[len('file://'):])
                if os.path.isdir(path):
                    out('dropped', path, 'dir', sum(len(f) for _, _, f in os.walk(path)))
                else:
                    out('dropped', path, *file_sha(path))
        else:
            out('dropped text', json.dumps(data, ensure_ascii=False))
        send(offer, 3)
        send(offer, 2)
        dragged['offer'] = None
inhibitor = [None]
def inhibit():
    if inhibitor[0]:
        send(inhibitor[0], 0)
        inhibitor[0] = None
        out('inhibit off')
    else:
        inhibitor[0] = new()
        kind[inhibitor[0]] = 'inhibitor'
        send(idle_manager, 1, u(inhibitor[0]) + u(surface))
        out('inhibit on')
def handle(obj, op, p):
    k = kind.get(obj)
    if k == 'display' and op == 0:
        oid, code = struct.unpack_from('<II', p)
        n = struct.unpack_from('<I', p, 8)[0]
        out('error', oid, code, p[12:12 + n - 1].decode())
        sys.exit(1)
    if k == 'registry' and op == 0:
        name, n = struct.unpack_from('<II', p)
        iface = p[8:8 + n - 1].decode()
        globals_[iface] = (name, struct.unpack_from('<I', p, 8 + ((n + 3) & ~3))[0])
    elif k == 'callback':
        done.add(obj)
    elif k == 'redraw':
        field['redraw'] = True
    elif k == 'wm_base' and op == 0:
        send(obj, 3, p[:4])
    elif k == 'xdg_surface' and op == 0:
        serial = struct.unpack_from('<I', p)[0]
        if win['mapped']:
            # Ack and redraw inside handle() once mapped so configures arriving during the post-map
            # roundtrip() or --frames loop are not left unhandled when control enters the main loop.
            send(xdg_surface, 4, u(serial))
            if '--resize' in opts and asked[0] and asked[0] != win['size']:
                win['size'] = asked[0]
                win['buffer'], win['bw'], win['bh'] = quadrants(*win['size'])
                send(surface, 6)
                out('drawn', *win['size'])
            else:
                send(surface, 6)
        else:
            configures.append(serial)
    elif k == 'toplevel' and op == 0:
        w, h, n = struct.unpack_from('<iiI', p)
        states = struct.unpack_from('<%dI' % (n // 4), p, 12)
        out('configure', w, h, ','.join(STATES.get(x, str(x)) for x in states) or '-')
        full[0] = 2 in states
        if w > 0 and h > 0:
            asked[0] = (w, h)
    elif k == 'toplevel' and op == 1:
        out('close')
        sys.exit(0)
    elif k == 'buffer' and op == 0:
        out('release')
    elif k == 'surface' and op == 0:
        out('surface enter')
    elif k == 'popup xdg' and op == 0:
        q = popup_of(obj, 'xdg')
        if q:
            send(obj, 4, p[:4])
            send(q['surface'], 1, u(solid(40, 30, 'ffff00' if q['n'] % 2 else 'ff00ff')) + i(0) + i(0))
            send(q['surface'], 6)
    elif k == 'popup':
        q = popup_of(obj, 'popup')
        if op == 0 and q:
            out('popup', q['n'], *struct.unpack_from('<iiii', p))
        elif op == 1 and q:
            out('popup_done', q['n'])
            popup_close(q)
    elif k == 'pointer':
        if op == 0:
            on[:] = [struct.unpack_from('<I', p, 4)[0], struct.unpack_from('<i', p, 8)[0] / 256, struct.unpack_from('<i', p, 12)[0] / 256]
            out('pointer enter', on[1], on[2])
            if '--cursor' in opts:
                set_cursor(struct.unpack_from('<I', p)[0])
        elif op == 1:
            on[0] = None
            out('pointer leave')
        elif op == 2:
            on[1:] = [struct.unpack_from('<i', p, 4)[0] / 256, struct.unpack_from('<i', p, 8)[0] / 256]
            out('pointer motion', on[1], on[2])
        elif op == 3:
            out('button', *struct.unpack_from('<II', p, 8))
            if '--popup' in opts and struct.unpack_from('<I', p, 12)[0] == 1:
                popup_open(struct.unpack_from('<I', p)[0])
        elif op == 4:
            out('axis', struct.unpack_from('<I', p, 4)[0], struct.unpack_from('<i', p, 8)[0] / 256)
        elif op == 8:
            out('discrete', *struct.unpack_from('<Ii', p))
    elif k == 'keyboard':
        if op == 0:
            fmt, size = struct.unpack_from('<II', p)
            os.close(fds.pop(0))
            out('keymap', fmt, size)
        elif op == 1:
            out('keyboard enter')
            if copy is not None and not copied[0]:
                copied[0] = True
                set_selection(struct.unpack_from('<I', p)[0], copy)
            if copy_file and not copied[0]:
                copied[0] = True
                with open(copy_file[1], 'rb') as f:
                    set_selection_as(struct.unpack_from('<I', p)[0], copy_file[0], f.read())
        elif op == 2:
            out('keyboard leave')
        elif op == 3:
            out('key', *struct.unpack_from('<II', p, 8))
            code, state = struct.unpack_from('<II', p, 8)
            if order and code in (29, 97):
                field['ctrl'] = state == 1
            elif order and state == 1 and field['ctrl'] and code == 30:
                field['all'] = True
            elif order and state == 1 and code == 28:
                field['enter'] = True
            elif order and state == 1 and code in CHARS:
                field['keys'] += CHARS[code]
            if copy_key and struct.unpack_from('<I', p, 12)[0] == 1:
                set_selection(struct.unpack_from('<I', p)[0], copy_key)
                out('copy')
            if '--fullscreen' in opts and struct.unpack_from('<II', p, 8) == (33, 1):
                send(toplevel, 12) if full[0] else send(toplevel, 11, u(0))
                out('ask', 'normal' if full[0] else 'fullscreen')
            if '--inhibit' in opts and struct.unpack_from('<II', p, 8) == (23, 1):
                inhibit()
    elif k == 'relative':
        out('relative', *[v / 256 for v in struct.unpack_from('<ii', p, 8)])
    elif k == 'locked':
        out('locked' if op == 0 else 'unlocked')
    elif k == 'text_input':
        if op == 0:
            out('ti enter')
            send(ti, 1)
            send(ti, 5, u(0) + u(13))
            ti_commit()
        elif op == 1:
            out('ti leave')
        elif op == 2:
            n = struct.unpack_from('<I', p)[0]
            out('preedit', json.dumps(string_at(p, 0), ensure_ascii=False), *struct.unpack_from('<ii', p, 4 + ((n + 3) & ~3)))
        elif op == 3:
            text = string_at(p, 0)
            out('commit', json.dumps(text, ensure_ascii=False))
            ti_at[1] += 10 * len(text)
            field['typed'] = text
        elif op == 5:
            serial = struct.unpack_from('<I', p)[0]
            out('done', serial)
            if field['typed'] is not None:
                field['commits'].append(field['typed'])
                field['typed'] = None
            if serial == ti_at[2] and ti_at[1] != ti_at[0]:
                ti_commit()

    elif k == 'device' and op == 0:
        offer = struct.unpack_from('<I', p)[0]
        kind[offer] = 'offer'
        offers[offer] = []
    elif k == 'offer' and op == 0:
        offers[obj].append(string_at(p, 0))
    elif k == 'offer' and op == 2:
        out('action', struct.unpack_from('<I', p)[0])
    elif k == 'device' and op in (1, 2, 3, 4):
        drag_event(op, p)
    elif k == 'device' and op == 5 and paste_type and paste_type in offers.get(struct.unpack_from('<I', p)[0], []):
        paste_data(struct.unpack_from('<I', p)[0])
    elif k == 'device' and op == 5:
        offer = struct.unpack_from('<I', p)[0]
        if not offer:
            out('selection none')
        elif '--paste' in opts and TEXT in offers.get(offer, []):
            paste(offer)
    elif k == 'source' and op == 1:
        fd = fds.pop(0)
        view = memoryview(selected[0])
        while view:
            view = view[os.write(fd, view[:65536]):]
        os.close(fd)
        out('sent', string_at(p, 0))
    elif k == 'source' and op == 2:
        out('cancelled')

def roundtrip():
    cb = new()
    kind[cb] = 'callback'
    send(1, 0, u(cb))
    while cb not in done:
        handle(*next_event())

globals_ = {}
done = set()
configures = []
registry = new()
kind[registry] = 'registry'
send(1, 1, u(registry))
roundtrip()
def bind(iface, version, k):
    obj = new()
    kind[obj] = k
    send(registry, 0, u(globals_[iface][0]) + s(iface) + u(version) + u(obj))
    return obj
compositor = bind('wl_compositor', 4, 'compositor')
shm = bind('wl_shm', 1, 'shm')
wm_base = bind('xdg_wm_base', 1, 'wm_base')
seat = bind('wl_seat', 5, 'seat')
output = bind('wl_output', 3, 'output')
pointer, keyboard = new(), new()
kind[pointer], kind[keyboard] = 'pointer', 'keyboard'
send(seat, 0, u(pointer))
send(seat, 1, u(keyboard))
if copy is not None or copy_key or '--paste' in opts or '--drop' in opts or '--drop-refuse' in opts or paste_type or copy_file:
    manager = bind('wl_data_device_manager', 3, 'manager')
    device = new()
    kind[device] = 'device'
    send(manager, 1, u(device) + u(seat))
full = [False]
if '--lock' in opts:
    constraints = bind('zwp_pointer_constraints_v1', 1, 'constraints')
    relative = new()
    kind[relative] = 'relative'
    send(bind('zwp_relative_pointer_manager_v1', 1, 'relative manager'), 1, u(relative) + u(pointer))
# The text input's cursor x as last sent, as it is now, and its commits.
ti_at = [None, 10, 0]
def ti_commit():
    send(ti, 6, i(ti_at[1]) + i(20) + i(2) + i(18))
    send(ti, 7)
    ti_at[0] = ti_at[1]
    ti_at[2] += 1
if '--text-input' in opts:
    ti = new()
    kind[ti] = 'text_input'
    send(bind('zwp_text_input_manager_v3', 1, 'text input manager'), 1, u(ti) + u(seat))

surface, xdg_surface, toplevel = new(), new(), new()
kind[surface], kind[xdg_surface], kind[toplevel] = 'surface', 'xdg_surface', 'toplevel'
send(compositor, 0, u(surface))
send(wm_base, 2, u(xdg_surface) + u(surface))
send(xdg_surface, 1, u(toplevel))
send(toplevel, 2, s(title))
send(toplevel, 3, s(app_id))
send(surface, 6)
while not configures:
    handle(*next_event())
send(xdg_surface, 4, u(configures.pop()))

def bgra(hexrgb):
    return bytes([int(hexrgb[4:6], 16), int(hexrgb[2:4], 16), int(hexrgb[0:2], 16), 255])
def quadrants(w, h):
    # A buffer of the four quadrants for a window of w x h units, attached and damaged (not committed).
    bw, bh = w * scale, h * scale
    stride = bw * 4
    size = stride * bh
    fd = os.memfd_create('wl-buffer', os.MFD_CLOEXEC | os.MFD_ALLOW_SEALING)
    os.ftruncate(fd, size)
    data = mmap.mmap(fd, size)
    top = bgra('ff0000') * (bw // 2) + bgra('00ff00') * (bw - bw // 2)
    bottom = bgra('0000ff') * (bw // 2) + bgra(rgb) * (bw - bw // 2)
    for y in range(bh):
        data[y * stride:(y + 1) * stride] = top if y < bh // 2 else bottom
    pool, buffer = new(), new()
    kind[pool], kind[buffer] = 'pool', 'buffer'
    send(shm, 0, u(pool) + i(size), [fd])
    os.close(fd)
    send(pool, 0, u(buffer) + i(0) + i(bw) + i(bh) + i(stride) + u(0))
    send(pool, 1)
    send(surface, 1, u(buffer) + i(0) + i(0))
    send(surface, 9, i(0) + i(0) + i(bw) + i(bh))
    return buffer, bw, bh
if scale != 1:
    send(surface, 8, i(scale))
win['buffer'], win['bw'], win['bh'] = quadrants(W, H)
win['size'] = (W, H)
win['mapped'] = True
send(surface, 6)
roundtrip()
out('mapped')

if '--bad' in opts:
    send(9999, 0)
if '--inhibit' in opts:
    idle_manager = bind('zwp_idle_inhibit_manager_v1', 1, 'idle manager')
    inhibit()
if '--lock' in opts:
    lock = new()
    kind[lock] = 'locked'
    send(constraints, 1, u(lock) + u(surface) + u(pointer) + u(0) + u(2))
if frames:
    t0 = time.monotonic()
    for n in range(frames):
        cb = new()
        kind[cb] = 'callback'
        send(surface, 3, u(cb))
        if '--redraw' in opts:
            send(surface, 1, u(win['buffer']) + i(0) + i(0))
            send(surface, 9, i(0) + i(0) + i(win['bw']) + i(win['bh']))
        send(surface, 6)
        while cb not in done:
            handle(*next_event())
    out('frames', frames, round((time.monotonic() - t0) * 1000))
while True:
    obj, op, p = next_event()
    handle(obj, op, p)
    # A frame ends where the input read so far does: no whole message left, nothing more within 5 ms.
    if order and (len(buf) < 8 or len(buf) < struct.unpack_from('<I', buf, 4)[0] >> 16) and not select.select([sock], [], [], 0.005)[0]:
        field_frame()
`;

/** Key presses and releases (input()'s) that type `text` on the display's US keymap: Shift for capitals and shifted symbols; "\n" is Enter. */
export function keysFor(text: string): { type: 'key'; key: string; pressed: boolean }[] {
  const out: { type: 'key'; key: string; pressed: boolean }[] = [];
  for (const ch of text) {
    const k = keyFor(ch);
    if (!k) throw new Error(`keysFor: no key types ${JSON.stringify(ch)}`);
    if (k.shift) out.push({ type: 'key', key: 'ShiftLeft', pressed: true });
    out.push({ type: 'key', key: k.code, pressed: true }, { type: 'key', key: k.code, pressed: false });
    if (k.shift) out.push({ type: 'key', key: 'ShiftLeft', pressed: false });
  }
  return out;
}

/** The colour of the window's pixel at (x, y) of `width` × `height`, as RGB: the four quadrants. */
export function quadrant(x: number, y: number, width: number, height: number, rgb: string): [number, number, number] {
  const hex = x < Math.floor(width / 2) ? (y < Math.floor(height / 2) ? 'ff0000' : '0000ff') : y < Math.floor(height / 2) ? '00ff00' : rgb;
  return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
}

/** Error emitted by libEGL when a browser worker has no WebGL 2 context (headless Node / WebKit). */
export const NO_EGL_GPU = /libEGL: no GPU here.*OpenGL ES needs a browser page with WebGL 2 in workers/i;

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Pixels of an 8-bit non-interlaced RGB or RGBA PNG (filters 0–4): width, height and RGBA bytes. */
export function decodePng(png: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  assert.ok(png.byteLength >= 33 && png[0] === 0x89 && png[1] === 0x50 && png[2] === 0x4e && png[3] === 0x47, 'not a PNG');
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let p = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idat: Uint8Array[] = [];
  while (p + 12 <= png.byteLength) {
    const len = view.getUint32(p);
    const type = String.fromCharCode(...png.subarray(p + 4, p + 8));
    if (type === 'IHDR') {
      width = view.getUint32(p + 8);
      height = view.getUint32(p + 12);
      colorType = png[p + 17];
      assert.equal(png[p + 16], 8, `unsupported PNG bit depth ${png[p + 16]}`);
      assert.ok(colorType === 2 || colorType === 6, `unsupported PNG colorType ${colorType}`);
      assert.deepEqual([...png.subarray(p + 18, p + 21)], [0, 0, 0]);
    }
    if (type === 'IDAT') idat.push(png.subarray(p + 8, p + 8 + len));
    p += 12 + len;
    if (type === 'IEND') break;
  }
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idat));
  const recon = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const srcOff = y * (stride + 1) + 1;
    const dstOff = y * stride;
    if (filter === 0) {
      recon.set(raw.subarray(srcOff, srcOff + stride), dstOff);
    } else {
      for (let x = 0; x < stride; x++) {
        const a = x >= bpp ? recon[dstOff + x - bpp] : 0;
        const b = y > 0 ? recon[dstOff - stride + x] : 0;
        const c = x >= bpp && y > 0 ? recon[dstOff - stride + x - bpp] : 0;
        const v = raw[srcOff + x];
        if (filter === 1) recon[dstOff + x] = (v + a) & 255;
        else if (filter === 2) recon[dstOff + x] = (v + b) & 255;
        else if (filter === 3) recon[dstOff + x] = (v + ((a + b) >> 1)) & 255;
        else if (filter === 4) recon[dstOff + x] = (v + paeth(a, b, c)) & 255;
        else assert.fail(`unknown PNG filter ${filter}`);
      }
    }
  }
  if (bpp === 4) return { width, height, rgba: recon };
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < recon.length; i += 3, j += 4) {
    rgba[j] = recon[i];
    rgba[j + 1] = recon[i + 1];
    rgba[j + 2] = recon[i + 2];
    rgba[j + 3] = 255;
  }
  return { width, height, rgba };
}
