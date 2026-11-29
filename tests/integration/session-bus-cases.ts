// What the session bus's tests in Node (session-bus.test.ts) and in the browser (89-display-portal.mjs) share.

/**
 * A D-Bus client in Python that speaks the protocol itself (struct, socket), at $DBUS_SESSION_BUS_ADDRESS:
 * `request [method=SaveFile] [multiple] [directory] [filters] [current=N] [name=X] [folder=X] [title=X] [label=X]
 * [close=MS | closeon=PATH]` asks the file chooser portal once (`rule=before|never|after:MS`: when it adds its match
 * rule for the Response) and prints "asked", how the Response came after the handle (whether in the same round of
 * reads: each round reads, as libdbus does, until a read would wait), then "response <code> <results as JSON> in <ms>
 * ms" (or "error <name> in <ms> ms (<ms> ms from connecting)"; with close=, or once PATH is there with closeon=,
 * "closed: ok" and whether a Response came); `malformed` sends what breaks the protocol on three connections and
 * prints what came back before each was closed, then whether another connection still works and its user;
 * `flood N PER SIZE` opens N connections that do not read, sends each PER calls (no reply asked) of SIZE bytes from
 * another, and prints "flooded" and then whether that one still gets the bus's answer (`flood N PER SIZE HOLD`: then holds
 * the connections open HOLD ms); `churn N K` asks N times in a row, over K connections in turn, each closed (Request.Close)
 * as soon as it has its handle, and prints "churned N in <ms> ms (<count> errors)".
 */
export const DBUS_CLIENT_PY = String.raw`
import json, os, select, socket, struct, sys, time
T0 = time.monotonic()
ms = lambda: int((time.monotonic() - T0) * 1000)
ALIGN = dict(y=1, b=4, n=2, q=2, i=4, u=4, x=8, t=8, d=8, h=4, s=4, o=4, g=1, v=1, a=4)
ALIGN['('] = ALIGN['{'] = 8
FMT = dict(y='B', b='I', n='h', q='H', i='i', u='I', x='q', t='Q', d='d', h='I')

def end(sig, i):
    c = sig[i]
    if c == 'a':
        if sig[i + 1] == '{':
            return end(sig, end(sig, i + 2)) + 1
        return end(sig, i + 1)
    if c == '(':
        j = i + 1
        while sig[j] != ')':
            j = end(sig, j)
        return j + 1
    return i + 1

def split(sig):
    out, i = [], 0
    while i < len(sig):
        j = end(sig, i)
        out.append(sig[i:j])
        i = j
    return out

class W:
    def __init__(s): s.b = bytearray()
    def pad(s, n): s.b += b'\0' * (-len(s.b) % n)
    def put(s, sig, v):
        c = sig[0]
        s.pad(ALIGN[c])
        if c in FMT: s.b += struct.pack('<' + FMT[c], v)
        elif c in 'so':
            e = v.encode()
            s.b += struct.pack('<I', len(e)) + e + b'\0'
        elif c == 'g':
            e = v.encode()
            s.b += bytes([len(e)]) + e + b'\0'
        elif c == 'v':
            s.put('g', v[0])
            s.put(v[0], v[1])
        elif c in '({':
            for t, x in zip(split(sig[1:-1]), v): s.put(t, x)
        else:
            s.b += b'\0\0\0\0'
            at, e = len(s.b), sig[1:]
            s.pad(ALIGN[e[0]])
            start = len(s.b)
            if e == 'y' and isinstance(v, bytes): s.b += v
            else:
                for x in (v.items() if e[0] == '{' else v): s.put(e, x)
            struct.pack_into('<I', s.b, at - 4, len(s.b) - start)

class R:
    def __init__(s, b, p, e): s.b, s.p, s.e = b, p, e
    def get(s, sig):
        c = sig[0]
        s.p += -s.p % ALIGN[c]
        if c in FMT:
            f = s.e + FMT[c]
            v = struct.unpack_from(f, s.b, s.p)[0]
            s.p += struct.calcsize(f)
            return bool(v) if c == 'b' else v
        if c in 'sog':
            if c == 'g':
                n = s.b[s.p]; s.p += 1
            else:
                n = struct.unpack_from(s.e + 'I', s.b, s.p)[0]; s.p += 4
            v = s.b[s.p:s.p + n].decode()
            s.p += n + 1
            return v
        if c == 'v':
            t = s.get('g')
            return [t, s.get(t)]
        if c in '({': return [s.get(t) for t in split(sig[1:-1])]
        n = struct.unpack_from(s.e + 'I', s.b, s.p)[0]
        s.p += 4
        e = sig[1:]
        s.p += -s.p % ALIGN[e[0]]
        stop, out = s.p + n, []
        while s.p < stop: out.append(s.get(e))
        return dict(out) if e[0] == '{' else out

class Conn:
    serial = 0
    def __init__(s, sasl=b'\0AUTH EXTERNAL 30\r\nNEGOTIATE_UNIX_FD\r\nBEGIN\r\n'):
        s.sock = socket.socket(socket.AF_UNIX)
        s.sock.connect(os.environ['DBUS_SESSION_BUS_ADDRESS'].split('path=', 1)[1])
        s.buf, s.queue, s.reads, s.seq = b'', [], 0, 0
        s.sock.sendall(sasl)
        while s.buf.count(b'\r\n') < 2: s.fill()
        s.lines = s.buf.split(b'\r\n')[:2]
        s.buf = s.buf.split(b'\r\n', 2)[2]
        assert s.lines[0].startswith(b'OK '), s.lines
        s.name = s.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'Hello')['body'][0]
    def fill(s):
        # One round, as libdbus reads: once the socket has input, all there is, until a read would wait.
        select.select([s.sock], [], [])
        got = 0
        while True:
            try: d = s.sock.recv(65536, socket.MSG_DONTWAIT)
            except BlockingIOError: break
            if not d:
                if got: break
                raise EOFError('the bus closed the connection')
            s.buf += d
            got += len(d)
        s.reads += 1
    def send(s, typ, fields, sig='', body=(), flags=0):
        Conn.serial += 1
        bw = W()
        for t, x in zip(split(sig), body): bw.put(t, x)
        hf = [(c, (t, v)) for c, t, v in fields if v is not None] + ([(8, ('g', sig))] if sig else [])
        w = W()
        w.b += b'l' + bytes([typ, flags, 1])
        w.put('u', len(bw.b)); w.put('u', Conn.serial); w.put('a(yv)', hf); w.pad(8)
        s.sock.sendall(bytes(w.b + bw.b))
        return Conn.serial
    def next(s):
        while len(s.buf) < 16: s.fill()
        e = '<' if s.buf[0:1] == b'l' else '>'
        blen, flen = struct.unpack_from(e + 'I', s.buf, 4)[0], struct.unpack_from(e + 'I', s.buf, 12)[0]
        total = 16 + flen + (-(16 + flen) % 8) + blen
        while len(s.buf) < total: s.fill()
        b, s.buf = s.buf[:total], s.buf[total:]
        r = R(b, 12, e)
        f = {c: v[1] for c, v in r.get('a(yv)')}
        r.p += -r.p % 8
        sig = f.get(8, '')
        s.seq += 1
        return dict(type=b[1], path=f.get(1), member=f.get(3), error=f.get(4), reply=f.get(5), sender=f.get(7), body=[r.get(t) for t in split(sig)], read=s.reads, seq=s.seq, at=ms())
    def wait(s, test):
        for m in s.queue:
            if test(m):
                s.queue.remove(m)
                return m
        while True:
            m = s.next()
            if test(m): return m
            s.queue.append(m)
    def call(s, dest, path, iface, member, sig='', body=()):
        n = s.send(1, [(1, 'o', path), (2, 's', iface), (3, 's', member), (6, 's', dest)], sig, body)
        return s.wait(lambda m: m['reply'] == n)

def request(args):
    t0 = ms()
    c = Conn()
    method, opts, close, rule, title, closeon = 'OpenFile', {}, None, 'before', 'Pick', None
    filters = [['Text', [[0, '*.txt'], [1, 'text/plain']]], ['All', [[0, '*']]]]
    token = 'py%d' % os.getpid()
    opts['handle_token'] = ('s', token)
    for a in args:
        k, _, v = a.partition('=')
        if k == 'method': method = v
        elif k == 'multiple': opts['multiple'] = ('b', True)
        elif k == 'directory': opts['directory'] = ('b', True)
        elif k == 'filters': opts['filters'] = ('a(sa(us))', filters)
        elif k == 'current': opts['current_filter'] = ('(sa(us))', filters[int(v)])
        elif k == 'name': opts['current_name'] = ('s', v)
        elif k == 'folder': opts['current_folder'] = ('ay', list(v.encode() + b'\0'))
        elif k == 'close': close = int(v)
        elif k == 'closeon': closeon = v
        elif k == 'title': title = v
        elif k == 'label': opts['accept_label'] = ('s', v)
        elif k == 'rule': rule = v
    path = '/org/freedesktop/portal/desktop/request/%s/%s' % (c.name[1:].replace('.', '_'), token)
    match = lambda: c.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'AddMatch', 's', ["type='signal',sender='org.freedesktop.portal.Desktop',interface='org.freedesktop.portal.Request',member='Response',path='%s'" % path])
    if rule == 'before': match()
    t = ms()
    r = c.call('org.freedesktop.portal.Desktop', '/org/freedesktop/portal/desktop', 'org.freedesktop.portal.FileChooser', method, 'ssa{sv}', ['', title, opts])
    if r['error']:
        print('error %s in %d ms (%d ms from connecting)' % (r['error'], ms() - t, ms() - t0), flush=True)
        return
    assert r['body'][0] == path, r
    print('asked', flush=True)
    if close is not None or closeon:
        if closeon:
            while not os.path.exists(closeon): time.sleep(0.02)
        else: time.sleep(close / 1000)
        print('closed: %s' % (c.call('org.freedesktop.portal.Desktop', path, 'org.freedesktop.portal.Request', 'Close')['error'] or 'ok'), flush=True)
        c.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'GetId')
        print('no Response: %s' % (not any(m['member'] == 'Response' for m in c.queue)), flush=True)
        return
    added = None
    if rule.startswith('after:'):
        time.sleep(int(rule[6:]) / 1000)
        added = match()
    m = c.wait(lambda m: m['member'] == 'Response' and m['path'] == path)
    if rule != 'before':
        print('rule %s: %d ms after the handle, after the rule: %s' % (rule, m['at'] - r['at'], added is None or m['seq'] > added['seq']), flush=True)
    else:
        print('%d ms after the handle, in its read: %s' % (m['at'] - r['at'], m['read'] == r['read']), flush=True)
    code, results = m['body']
    print('response %d %s in %d ms' % (code, json.dumps({k: v[1] for k, v in sorted(results.items())}), ms() - t), flush=True)

def malformed():
    good = Conn()
    for bad in [b'AUTH EXTERNAL 30\r\n', b'\0AUTH EXTERNAL 30\r\nBEGIN\r\nX' + b'\0' * 15, b'\0' + b'A' * 2000]:
        s = socket.socket(socket.AF_UNIX)
        s.connect(os.environ['DBUS_SESSION_BUS_ADDRESS'].split('path=', 1)[1])
        s.sendall(bad)
        got = b''
        while True:
            d = s.recv(4096)
            if not d: break
            got += d
        print('closed after %r' % got[:2], flush=True)
    print('the other: %s' % (good.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'GetId')['body'][0] != ''), flush=True)
    print('its user: %d' % good.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'GetConnectionUnixUser', 's', [good.name])['body'][0], flush=True)

def flood(n, per, size, hold=0):
    idle = [Conn() for _ in range(n)]
    w = Conn()
    for c in idle:
        for _ in range(per):
            w.send(1, [(1, 'o', '/a'), (3, 's', 'M'), (6, 's', c.name)], 'ay', [b'\1' * size], 1)
    print('flooded', flush=True)
    print('the writer: %s' % (w.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'GetId')['body'][0] != ''), flush=True)
    time.sleep(hold / 1000)

def churn(n, k):
    t, conns, errors = ms(), [Conn() for _ in range(k)], 0
    for c in conns: c.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'AddMatch', 's', ["type='signal',interface='org.freedesktop.portal.Request',member='Response'"])
    for i in range(n):
        c = conns[i % k]
        r = c.call('org.freedesktop.portal.Desktop', '/org/freedesktop/portal/desktop', 'org.freedesktop.portal.FileChooser', 'OpenFile', 'ssa{sv}', ['', 'churn', {'handle_token': ('s', 'c%d' % i)}])
        if r['error']: errors += 1
        else: c.call('org.freedesktop.portal.Desktop', r['body'][0], 'org.freedesktop.portal.Request', 'Close')
        c.queue.clear()
    print('churned %d in %d ms (%d errors)' % (n, ms() - t, errors), flush=True)

{'malformed': lambda: malformed(), 'flood': lambda: flood(*map(int, sys.argv[2:6])), 'churn': lambda: churn(int(sys.argv[2]), int(sys.argv[3]))}.get(sys.argv[1], lambda: request(sys.argv[2:]))()
`;
