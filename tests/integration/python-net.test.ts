// Regression tests for kernel and WALI gaps found while running CPython's
// networking test modules (test_socket, test_ssl, test_asyncio,
// test_socketserver, test_httpservers, test_urllib2_localnet, test_select,
// test_selectors).

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { run } from '../../src/node/index.ts';
import { Mem } from '../../src/runtime/mem.ts';
import { createWaliSyscalls, type WaliHost } from '../../src/runtime/wali/syscalls.ts';
import * as A from '../../src/shared/abi.ts';
import { E } from '../../src/shared/errno.ts';
import { APPS_DIR, bootRootfs, hasApp, type TestKernel } from './helpers.ts';

const ENV = { HOME: '/root', PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', TERM: 'xterm-256color' };
const ready = hasApp('python3') && hasApp('busybox') && existsSync(join(APPS_DIR, 'python3-lib.tar.gz'));

/** Runs a Python snippet in the box; fails on non-zero exit or stderr. */
async function py(t: TestKernel, code: string, timeoutMs = 60000): Promise<string> {
  const r = await run(t.kernel, { path: '/usr/bin/python3', argv: ['python3', '-c', code], env: ENV, cwd: '/tmp', timeoutMs });
  assert.equal(r.code, 0, `exit ${r.code}, signal ${r.signal}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`);
  assert.equal(r.stderr, '', `unexpected stderr\n--- stdout\n${r.stdout}`);
  return r.stdout;
}

const problems = (t: TestKernel): string[] => t.logs.filter((l) => /fatal:|unimplemented import /.test(l));

describe('python net compatibility', { skip: !ready }, () => {
  let t: TestKernel;
  before(async () => {
    t = await bootRootfs();
  });
  after(() => t?.stop());

  it('zero-length read, pread and pwrite validate descriptors and access modes', async () => {
    const out = await py(
      t,
      `
import errno, os, socket, tempfile

def expect(fn, want):
    try:
        fn()
    except OSError as e:
        assert e.errno == want, f"got {e.errno}, want {want}"
    else:
        raise AssertionError(f"expected errno {want}")

# Closed socket fd -> EBADF; open socket (even unconnected / UDP) -> b""
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
fd = s.fileno()
assert os.read(fd, 0) == b""
s.close()
expect(lambda: os.read(fd, 0), errno.EBADF)

u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
try:
    assert os.read(u.fileno(), 0) == b""
finally:
    u.close()

# Pipe ends: read(0) on empty read end does not block; write end -> EBADF
r, w = os.pipe()
try:
    assert os.read(r, 0) == b""
    expect(lambda: os.read(w, 0), errno.EBADF)
finally:
    os.close(r)
    os.close(w)

# Directory -> EISDIR; wrong access mode / negative offset on pread/pwrite
d = os.open("/tmp", os.O_RDONLY)
try:
    expect(lambda: os.read(d, 0), errno.EISDIR)
    expect(lambda: os.pread(d, 0, 0), errno.EISDIR)
finally:
    os.close(d)

with tempfile.NamedTemporaryFile() as f:
    ro = os.open(f.name, os.O_RDONLY)
    wo = os.open(f.name, os.O_WRONLY)
    try:
        assert os.pread(ro, 0, 0) == b""
        assert os.pwrite(wo, b"", 0) == 0
        expect(lambda: os.pread(wo, 0, 0), errno.EBADF)
        expect(lambda: os.pwrite(ro, b"", 0), errno.EBADF)
        expect(lambda: os.pread(ro, 0, -1), errno.EINVAL)
        expect(lambda: os.pwrite(wo, b"", -1), errno.EINVAL)
    finally:
        os.close(ro)
        os.close(wo)
print("ok")
`,
    );
    assert.equal(out, 'ok\n');
  });

  it('TCP peer RST makes getpeername fail with ENOTCONN while buffered data stays readable', async () => {
    const out = await py(
      t,
      `
import errno, socket, ssl, struct

srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
srv.bind(("127.0.0.1", 0))
srv.listen(2)
try:
    # Graceful FIN keeps getpeername() valid.
    c1 = socket.socket()
    c1.connect(srv.getsockname())
    a1, _ = srv.accept()
    c1.sendall(b"fin")
    c1.close()
    assert a1.getpeername()[0] == "127.0.0.1"
    assert a1.recv(16) == b"fin"
    assert a1.recv(16) == b""
    a1.close()

    # RST (SO_LINGER 1,0): getpeername() -> ENOTCONN, buffered data readable, then ECONNRESET once, then EOF.
    c2 = socket.socket()
    c2.connect(srv.getsockname())
    a2, _ = srv.accept()
    c2.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
    c2.sendall(b"HTTP/1.0 307\\r\\n\\r\\n")
    c2.close()
    try:
        a2.getpeername()
    except OSError as e:
        assert e.errno == errno.ENOTCONN, e
    else:
        raise AssertionError("expected ENOTCONN after peer RST")
    assert a2.recv(4) == b"HTTP"
    assert a2.recv(32) == b"/1.0 307\\r\\n\\r\\n"
    try:
        a2.recv(16)
    except ConnectionResetError:
        pass
    else:
        raise AssertionError("expected ConnectionResetError after draining RST buffer")
    assert a2.recv(16) == b""
    a2.close()

    # ssl.wrap_socket on a peer-reset socket with preauth data raises SSLError("...before TLS handshake with data...").
    c3 = socket.socket()
    c3.connect(srv.getsockname())
    a3, _ = srv.accept()
    c3.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
    c3.sendall(b"DELETE / HTTP/1.0\\r\\n\\r\\n")
    c3.close()
    ctx = ssl.create_default_context()
    try:
        ctx.wrap_socket(a3, server_hostname="localhost")
    except ssl.SSLError as e:
        assert "before TLS handshake with data" in e.reason, e
    else:
        raise AssertionError("expected SSLError for preauth data before RST")
    a3.close()
finally:
    srv.close()
print("ok")
`,
    );
    assert.equal(out, 'ok\n');
  });

  it('/etc/services resolves standard service names and ports', async () => {
    const out = await py(
      t,
      `
import socket

assert socket.getservbyname("http", "tcp") == 80
assert socket.getservbyname("http") == 80
assert socket.getservbyport(80, "tcp") == "http"
assert socket.getservbyname("daytime", "tcp") == 13
assert socket.getservbyname("daytime", "udp") == 13
assert socket.getservbyport(13) == "daytime"
assert socket.getservbyname("domain", "udp") == 53
infos = socket.getaddrinfo("127.0.0.1", "http", socket.AF_INET, socket.SOCK_STREAM)
assert infos[0][4] == ("127.0.0.1", 80), infos
try:
    socket.getaddrinfo("127.0.0.1", "no-such-service-xyz")
except socket.gaierror:
    pass
else:
    raise AssertionError("expected gaierror for unknown service")
print("ok")
`,
    );
    assert.equal(out, 'ok\n');
  });

  it('AF_UNIX bind("") autobinds a unique abstract address that peers can connect to', async () => {
    const out = await py(
      t,
      `
import re, socket

with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s1, socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s2:
    s1.bind("")
    s2.bind(b"")
    n1, n2 = s1.getsockname(), s2.getsockname()
    assert isinstance(n1, bytes) and re.fullmatch(rb"\\x00[0-9a-f]{5}", n1), n1
    assert isinstance(n2, bytes) and re.fullmatch(rb"\\x00[0-9a-f]{5}", n2), n2
    assert n1 != n2
    s1.listen(1)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as c:
        c.connect(n1)
        conn, _ = s1.accept()
        with conn:
            c.sendall(b"auto")
            assert conn.recv(8) == b"auto"
print("ok")
`,
    );
    assert.equal(out, 'ok\n');
  });

  it('separates IPv4 and IPv6 sockets on the same port and honours IPV6_V6ONLY', async () => {
    const out = await py(
      t,
      `
import asyncio, errno, socket

# 1. Default IPV6_V6ONLY is 0; setting after bind fails with EINVAL; on AF_INET fails with ENOPROTOOPT.
s4 = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
try:
    try:
        s4.getsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY)
    except OSError as e:
        assert e.errno == errno.ENOPROTOOPT, e
    else:
        raise AssertionError("expected ENOPROTOOPT")
finally:
    s4.close()

s6 = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
try:
    assert s6.getsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY) == 0
    s6.bind(("::1", 0))
    try:
        s6.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
    except OSError as e:
        assert e.errno == errno.EINVAL, e
    else:
        raise AssertionError("expected EINVAL")
finally:
    s6.close()

# 2. 127.0.0.1 and ::1 coexist on the same port; connecting ::1 to an IPv4-only listener fails with ECONNREFUSED.
l4 = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
l4.bind(("127.0.0.1", 0))
port = l4.getsockname()[1]
l4.listen(2)
try:
    with socket.socket(socket.AF_INET6, socket.SOCK_STREAM) as c6:
        try:
            c6.connect(("::1", port))
        except ConnectionRefusedError:
            pass
        else:
            raise AssertionError("expected ECONNREFUSED connecting ::1 to 127.0.0.1 listener")
    # create_connection('localhost', port) falls back from ::1 to 127.0.0.1 (AF_INET).
    with socket.create_connection(("localhost", port)) as cli:
        assert cli.family == socket.AF_INET
        a, _ = l4.accept()
        a.close()
    # ::1 listener coexists on the same port.
    l6 = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
    try:
        l6.bind(("::1", port))
        l6.listen(2)
        with socket.socket(socket.AF_INET6, socket.SOCK_STREAM) as c6:
            c6.connect(("::1", port))
            a, _ = l6.accept()
            a.close()
    finally:
        l6.close()
finally:
    l4.close()

# 3. 0.0.0.0 and :: with IPV6_V6ONLY=1 coexist, while :: with IPV6_V6ONLY=0 conflicts with 0.0.0.0 and accepts both v4 & v6.
w4 = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
w4.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
w4.bind(("0.0.0.0", 0))
wport = w4.getsockname()[1]
w4.listen(2)
try:
    with socket.socket(socket.AF_INET6, socket.SOCK_STREAM) as conflict:
        conflict.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            conflict.bind(("::", wport))
        except OSError as e:
            assert e.errno == errno.EADDRINUSE, e
        else:
            raise AssertionError("expected EADDRINUSE for dual-stack :: against 0.0.0.0")
    with socket.socket(socket.AF_INET6, socket.SOCK_STREAM) as w6:
        w6.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        w6.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
        w6.bind(("::", wport))
        w6.listen(2)
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as c4:
            c4.connect(("127.0.0.1", wport))
            a, _ = w4.accept()
            a.close()
        with socket.socket(socket.AF_INET6, socket.SOCK_STREAM) as c6:
            c6.connect(("::1", wport))
            a, _ = w6.accept()
            a.close()
finally:
    w4.close()

# 4. asyncio.start_server on 'localhost' binds both 127.0.0.1 and ::1 on the same port without EADDRINUSE.
async def check_asyncio():
    async def echo(r, w):
        w.write(await r.read(16))
        await w.drain()
        w.close()
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.bind(("127.0.0.1", 0))
        p = probe.getsockname()[1]
    srv = await asyncio.start_server(echo, "localhost", p)
    try:
        ports = {s.getsockname()[1] for s in srv.sockets}
        assert ports == {p} and len(srv.sockets) == 2, (ports, srv.sockets)
        for host in ("127.0.0.1", "::1"):
            rd, wr = await asyncio.open_connection(host, p)
            wr.write(b"hi")
            wr.write_eof()
            assert await rd.read(16) == b"hi"
            wr.close()
            await wr.wait_closed()
    finally:
        srv.close()
        await srv.wait_closed()

asyncio.run(check_asyncio())
print("ok")
`,
    );
    assert.equal(out, 'ok\n');
  });

  it('validates socket/socketpair protocols and reports SO_PROTOCOL', async () => {
    const out = await py(
      t,
      `
import errno, socket

for fam, typ, proto, want in (
    (socket.AF_INET, socket.SOCK_STREAM, 0, socket.IPPROTO_TCP),
    (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, socket.IPPROTO_TCP),
    (socket.AF_INET6, socket.SOCK_DGRAM, 0, socket.IPPROTO_UDP),
    (socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP, socket.IPPROTO_UDP),
    (socket.AF_UNIX, socket.SOCK_STREAM, 0, 0),
    (socket.AF_UNIX, socket.SOCK_STREAM, 1, 0),
    (socket.AF_UNIX, socket.SOCK_DGRAM, 1, 0),
):
    with socket.socket(fam, typ, proto) as s:
        assert s.getsockopt(socket.SOL_SOCKET, socket.SO_PROTOCOL) == want

for typ in (socket.SOCK_STREAM, socket.SOCK_DGRAM):
    a, b = socket.socketpair(socket.AF_UNIX, typ, 1)
    try:
        assert a.getsockopt(socket.SOL_SOCKET, socket.SO_PROTOCOL) == 0
        assert b.getsockopt(socket.SOL_SOCKET, socket.SO_PROTOCOL) == 0
    finally:
        a.close(); b.close()

for args, want in (
    ((socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_UDP), errno.EPROTONOSUPPORT),
    ((socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_SCTP), errno.EPROTONOSUPPORT),
    ((socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_TCP), errno.EPROTONOSUPPORT),
    ((socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDPLITE), errno.EPROTONOSUPPORT),
    ((socket.AF_INET6, socket.SOCK_DGRAM, socket.IPPROTO_UDPLITE), errno.EPROTONOSUPPORT),
    ((socket.AF_UNIX, socket.SOCK_STREAM, 2), errno.EPROTONOSUPPORT),
    ((socket.AF_UNIX, socket.SOCK_STREAM, socket.IPPROTO_TCP), errno.EPROTONOSUPPORT),
    ((socket.AF_INET, socket.SOCK_SEQPACKET, 0), errno.ESOCKTNOSUPPORT),
):
    try:
        socket.socket(*args).close()
    except OSError as e:
        assert e.errno == want, (args, e.errno, want)
    else:
        raise AssertionError(f"expected errno {want} for {args}")

try:
    a, b = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM, socket.IPPROTO_TCP)
    a.close(); b.close()
except OSError as e:
    assert e.errno == errno.EPROTONOSUPPORT, e
else:
    raise AssertionError("expected EPROTONOSUPPORT on socketpair")
print("ok")
`,
    );
    assert.equal(out, 'ok\n');
  });

  it('carries RFC 3542 IPV6_HOPLIMIT and IPV6_TCLASS ancillary data and reports MSG_CTRUNC', async () => {
    const out = await py(
      t,
      `
import array, errno, socket

srv = socket.socket(socket.AF_INET6, socket.SOCK_DGRAM)
cli = socket.socket(socket.AF_INET6, socket.SOCK_DGRAM)
try:
    srv.bind(("::1", 0))
    port = srv.getsockname()[1]
    srv.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_RECVHOPLIMIT, 1)
    srv.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_RECVTCLASS, 1)

    # Default hop limit and traffic class
    cli.sendto(b"def", ("::1", port))
    data, anc, flags, _ = srv.recvmsg(16, 1024)
    assert data == b"def" and flags == 0
    got = {(l, t): array.array("i", d)[0] for l, t, d in anc}
    assert got == {(socket.IPPROTO_IPV6, socket.IPV6_HOPLIMIT): 64, (socket.IPPROTO_IPV6, socket.IPV6_TCLASS): 0}, got

    # Explicit per-packet hop limit and traffic class via sendmsg()
    cli.sendmsg(
        [b"set"],
        [
            (socket.IPPROTO_IPV6, socket.IPV6_HOPLIMIT, array.array("i", [7])),
            (socket.IPPROTO_IPV6, socket.IPV6_TCLASS, array.array("i", [0x28])),
        ],
        0,
        ("::1", port),
    )
    data, anc, flags, _ = srv.recvmsg(16, socket.CMSG_SPACE(4) * 2)
    assert data == b"set" and flags == 0
    got = {(l, t): array.array("i", d)[0] for l, t, d in anc}
    assert got == {(socket.IPPROTO_IPV6, socket.IPV6_HOPLIMIT): 7, (socket.IPPROTO_IPV6, socket.IPV6_TCLASS): 0x28}, got

    # Truncation: space for one cmsg drops the second and sets MSG_CTRUNC
    cli.sendto(b"tr", ("::1", port))
    data, anc, flags, _ = srv.recvmsg(16, socket.CMSG_SPACE(4))
    assert data == b"tr" and len(anc) == 1 and (flags & socket.MSG_CTRUNC)

    # Malformed cmsg payload size (5 bytes instead of 4) fails with EINVAL on AF_INET6
    try:
        cli.sendmsg([b"bad"], [(socket.IPPROTO_IPV6, socket.IPV6_TCLASS, b"\\x00" * 5)], 0, ("::1", port))
    except OSError as e:
        assert e.errno == errno.EINVAL, e
    else:
        raise AssertionError("expected EINVAL on odd cmsg size")

    # Foreign IPPROTO_IPV6 cmsgs on AF_INET are skipped (Linux ip_cmsg_send), even with odd length
    s4 = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    c4 = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s4.bind(("127.0.0.1", 0))
        c4.sendmsg([b"v4a"], [(socket.IPPROTO_IPV6, socket.IPV6_HOPLIMIT, array.array("i", [10]))], 0, s4.getsockname())
        assert s4.recv(16) == b"v4a"
        c4.sendmsg([b"v4b"], [(socket.IPPROTO_IPV6, socket.IPV6_TCLASS, b"\\x00" * 5)], 0, s4.getsockname())
        assert s4.recv(16) == b"v4b"
    finally:
        c4.close()
        s4.close()
finally:
    cli.close()
    srv.close()
print("ok")
`,
    );
    assert.equal(out, 'ok\n');
  });

  it('enumerates interfaces via AF_NETLINK and resolves SIOCGIFINDEX/SIOCGIFNAME and IPv6 scope IDs', async () => {
    const out = await py(
      t,
      `
import errno, socket

ifaces = socket.if_nameindex()
assert len(ifaces) >= 1 and (1, "lo") in ifaces, ifaces
for idx, name in ifaces:
    assert idx > 0
    assert socket.if_nametoindex(name) == idx
    assert socket.if_indextoname(idx) == name

for bad_idx in (0, 9999, 2**32 - 1):
    try:
        socket.if_indextoname(bad_idx)
    except OSError as e:
        assert e.errno in (errno.ENXIO, errno.ENODEV), (bad_idx, e)
    else:
        raise AssertionError(f"expected OSError for index {bad_idx}")

try:
    socket.if_nametoindex("_NO_SUCH_IFACE")
except OSError as e:
    assert e.errno == errno.ENODEV, e
else:
    raise AssertionError("expected ENODEV for unknown interface name")

idx, name = ifaces[0]
((*_, sa),) = socket.getaddrinfo(f"ff02::1de:c0:face:8D%{name}", 1234, socket.AF_INET6, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
assert sa == ("ff02::1de:c0:face:8d", 1234, 0, idx), sa
ni = socket.getnameinfo(("ff02::1de:c0:face:8D", 1234, 0, idx), socket.NI_NUMERICHOST | socket.NI_NUMERICSERV)
assert ni == (f"ff02::1de:c0:face:8d%{name}", "1234"), ni
print("ok")
`,
    );
    assert.equal(out, 'ok\n');
  });

  it('caps AF_NETLINK reply queue and reports ENOBUFS once on overflow', async () => {
    const out = await py(
      t,
      `
import errno, socket, struct

nl = socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, socket.NETLINK_ROUTE)
try:
    nl.bind((0, 0))
    nl.setblocking(False)
    # RTM_GETLINK (18), NLM_F_REQUEST | NLM_F_DUMP (0x301), 16-byte nlmsghdr + 16-byte ifinfomsg
    req = struct.pack("=IHHII", 32, 18, 0x301, 1, 0) + b"\\x00" * 16
    for _ in range(500):
        nl.sendto(req, (0, 0))
    got_enobufs = 0
    got_msgs = 0
    got_bytes = 0
    while True:
        try:
            pkt = nl.recv(65536)
            got_msgs += 1
            got_bytes += len(pkt)
        except OSError as e:
            if e.errno == errno.ENOBUFS:
                got_enobufs += 1
            elif e.errno == errno.EAGAIN:
                break
            else:
                raise
    assert got_enobufs == 1, f"expected 1 ENOBUFS, got {got_enobufs}"
    assert 0 < got_msgs <= 256, f"queued messages exceeded cap: {got_msgs}"
    assert got_bytes <= 256 * 1024, f"queued bytes exceeded cap: {got_bytes}"

    # Single 1 MiB send containing 65,000 RTM_GETLINK requests must stop once the queue fills (not spin >1s).
    import time
    burst = struct.pack("=IHHII", 16, 18, 0x301, 1, 0) * 65000
    t0 = time.perf_counter()
    nl.sendto(burst, (0, 0))
    ms1 = (time.perf_counter() - t0) * 1000
    assert ms1 < 500, f"65k netlink burst blocked kernel for {ms1:.1f} ms"
    # Consume ENOBUFS and 1 message, then send the 65k burst again (only 1 slot free).
    try:
        nl.recv(65536)
    except OSError as e:
        assert e.errno == errno.ENOBUFS, e
    else:
        raise AssertionError("expected ENOBUFS after 65k burst")
    _ = nl.recv(65536)
    t1 = time.perf_counter()
    nl.sendto(burst, (0, 0))
    ms2 = (time.perf_counter() - t1) * 1000
    assert ms2 < 500, f"second 65k netlink burst blocked kernel for {ms2:.1f} ms"
    got_enobufs2 = 0
    got_msgs2 = 0
    while True:
        try:
            nl.recv(65536)
            got_msgs2 += 1
        except OSError as e:
            if e.errno == errno.ENOBUFS:
                got_enobufs2 += 1
            elif e.errno == errno.EAGAIN:
                break
            else:
                raise
    assert got_enobufs2 == 1 and 0 < got_msgs2 <= 256, (got_enobufs2, got_msgs2)
finally:
    nl.close()
print("ok")
`,
    );
    assert.equal(out, 'ok\n');
  });

  it('enforces AF_NETLINK nlmsg_len, multi-message, NLM_F_DUMP, unique nl_pid and kernel-only replies', async () => {
    const out = await py(
      t,
      `
import errno, socket, struct

s1 = socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, socket.NETLINK_ROUTE)
s2 = socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, socket.NETLINK_ROUTE)
s3 = socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, socket.NETLINK_ROUTE)
try:
    # 1. Two autobind sockets in the same process get distinct nl_pids; explicit collision -> EADDRINUSE.
    s1.bind((0, 0))
    s2.bind((0, 0))
    p1 = s1.getsockname()[0]
    p2 = s2.getsockname()[0]
    assert p1 != 0 and p2 != 0 and p1 != p2, (p1, p2)
    try:
        s3.bind((p1, 0))
    except OSError as e:
        assert e.errno == errno.EADDRINUSE, e
    else:
        raise AssertionError("expected EADDRINUSE on duplicate nl_pid")

    # Closing s1 frees its nl_pid for re-binding.
    s1.close()
    s3.bind((p1, 0))
    assert s3.getsockname()[0] == p1

    s3.setblocking(False)
    # 2. Invalid nlmsg_len (0xffffffff or < 16) stops processing without replying.
    for bad_len in (0xffffffff, 8, 100):
        bad = struct.pack("=IHHII", bad_len, 18, 0x301, 7, 0) + b"\\x00" * 16
        s3.sendto(bad, (0, 0))
        try:
            pkt = s3.recv(65536)
        except OSError as e:
            assert e.errno == errno.EAGAIN, e
        else:
            raise AssertionError(f"unexpected reply for bad nlmsg_len={bad_len}: {len(pkt)} bytes")

    # 3. RTM_GETLINK without NLM_F_DUMP returns only the requested interface (no NLMSG_DONE), or NLMSG_ERROR(-ENODEV).
    req_lo = struct.pack("=IHHII", 32, 18, 0x0001, 42, 0) + struct.pack("=BBHiII", 0, 0, 0, 1, 0, 0)
    s3.sendto(req_lo, (0, 0))
    rep = s3.recv(65536)
    mlen, mtype, mflags, mseq, mpid = struct.unpack_from("=IHHII", rep, 0)
    assert mtype == 16 and mflags == 0 and mseq == 42 and mpid == p1 and mlen == len(rep), (mlen, mtype, mflags, mseq, mpid, len(rep))
    ifi_index = struct.unpack_from("=i", rep, 20)[0]
    assert ifi_index == 1, ifi_index
    try:
        extra = s3.recv(65536)
    except OSError as e:
        assert e.errno == errno.EAGAIN, e
    else:
        raise AssertionError(f"unexpected second packet for single RTM_GETLINK: {len(extra)}")

    req_bad = struct.pack("=IHHII", 32, 18, 0x0001, 43, 0) + struct.pack("=BBHiII", 0, 0, 0, 999, 0, 0)
    s3.sendto(req_bad, (0, 0))
    rep = s3.recv(65536)
    mlen, mtype, mflags, mseq, mpid = struct.unpack_from("=IHHII", rep, 0)
    err = struct.unpack_from("=i", rep, 16)[0]
    assert mtype == 2 and mseq == 43 and err == -errno.ENODEV, (mtype, mseq, err)

    # 3b. Either NLM_F_ROOT (0x100) or NLM_F_MATCH (0x200) alone triggers a full dump (Linux rtnetlink checks flags & NLM_F_DUMP).
    for req_type, expect_type in ((18, 16), (22, 20)):
        for dump_flag in (0x0101, 0x0201):
            req_dump = struct.pack("=IHHII", 20, req_type, dump_flag, 44, 0) + b"\\x00" * 4
            s3.sendto(req_dump, (0, 0))
            rep = s3.recv(65536)
            _, rtype, rflags, rseq, _ = struct.unpack_from("=IHHII", rep, 0)
            assert rtype == expect_type and (rflags & 0x2) and rseq == 44, (req_type, hex(dump_flag), rtype, hex(rflags), rseq)
            done = s3.recv(65536)
            assert struct.unpack_from("=HHI", done, 4) == (3, 0x2, 44)

    # 4. Multiple messages in a single buffer are processed sequentially.
    m1 = struct.pack("=IHHII", 32, 18, 0x0001, 101, 0) + struct.pack("=BBHiII", 0, 0, 0, 1, 0, 0)
    m2 = struct.pack("=IHHII", 32, 18, 0x0001, 102, 0) + struct.pack("=BBHiII", 0, 0, 0, 2, 0, 0)
    s3.sendto(m1 + m2, (0, 0))
    r1 = s3.recv(65536)
    r2 = s3.recv(65536)
    assert struct.unpack_from("=HHI", r1, 4) == (16, 0, 101) and struct.unpack_from("=i", r1, 20)[0] == 1
    assert struct.unpack_from("=HHI", r2, 4) == (16, 0, 102) and struct.unpack_from("=i", r2, 20)[0] == 2

    # 5. sendto() with non-zero destination pid does not trigger a kernel reply.
    try:
        s3.sendto(req_lo, (999999, 0))
    except OSError as e:
        assert e.errno in (errno.ECONNREFUSED, errno.EPERM), e
    else:
        try:
            pkt = s3.recv(65536)
        except OSError as e:
            assert e.errno == errno.EAGAIN, e
        else:
            raise AssertionError(f"kernel replied to non-zero nl_pid: {len(pkt)}")
finally:
    s1.close(); s2.close(); s3.close()
print("ok")
`,
    );
    assert.equal(out, 'ok\n');
  });

  it('exposes consistent interfaces across netlink (IFLA_ADDRESS, IFLA_MTU, IFLA_TXQLEN, RTM_GETADDR), /proc/net/dev and ip', async () => {
    const out = await py(
      t,
      `
import errno, socket, struct

# 1. /proc/net/dev lists the exact same interfaces as if_nameindex().
with open("/proc/net/dev") as f:
    dev_names = [line.split(":", 1)[0].strip() for line in f.read().splitlines()[2:] if ":" in line]
ifaces = socket.if_nameindex()
assert dev_names == [name for _, name in ifaces], (dev_names, ifaces)
assert dev_names == ["lo", "eth0"], dev_names

# 2. RTM_NEWLINK includes IFLA_IFNAME, IFLA_ADDRESS (6-byte MAC), IFLA_MTU, and IFLA_TXQLEN.
nl = socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, socket.NETLINK_ROUTE)
try:
    nl.bind((0, 0))
    got = {}
    for idx in (1, 2):
        req = struct.pack("=IHHII", 32, 18, 0x0001, idx, 0) + struct.pack("=BBHiII", 0, 0, 0, idx, 0, 0)
        nl.sendto(req, (0, 0))
        rep = nl.recv(65536)
        attrs = {}
        off = 32
        while off + 4 <= len(rep):
            rlen, rtype = struct.unpack_from("=HH", rep, off)
            if rlen < 4:
                break
            attrs[rtype] = rep[off + 4 : off + rlen]
            off += (rlen + 3) & ~3
        name = attrs[3].rstrip(b"\\x00").decode()
        mac = ":".join(f"{b:02x}" for b in attrs[1])
        mtu = struct.unpack("=I", attrs[4])[0]
        txqlen = struct.unpack("=I", attrs[13])[0]
        got[name] = (mac, mtu, txqlen)
    assert got == {
        "lo": ("00:00:00:00:00:00", 65536, 1000),
        "eth0": ("52:54:00:12:34:56", 1500, 1000),
    }, got
finally:
    nl.close()

# 3. IPv6 multicast membership validates interface index against the same table.
u6 = socket.socket(socket.AF_INET6, socket.SOCK_DGRAM)
try:
    mreq_ok = socket.inet_pton(socket.AF_INET6, "ff02::1") + struct.pack("=I", 2)
    u6.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_JOIN_GROUP, mreq_ok)
    mreq_bad = socket.inet_pton(socket.AF_INET6, "ff02::1") + struct.pack("=I", 3)
    try:
        u6.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_JOIN_GROUP, mreq_bad)
    except OSError as e:
        assert e.errno == errno.ENODEV, e
    else:
        raise AssertionError("expected ENODEV for invalid interface index 3")
finally:
    u6.close()
print("ok")
`,
    );
    assert.equal(out, 'ok\n');

    // 4. BusyBox ip link / ip addr consume IFLA_TXQLEN directly without falling back to SIOCGIFTXQLEN.
    const link = await run(t.kernel, { path: '/sbin/ip', argv: ['ip', 'link'], env: ENV });
    assert.equal(link.code, 0, link.stderr);
    assert.equal(link.stderr, '', `unexpected stderr from ip link: ${link.stderr}`);
    assert.match(link.stdout, /lo:.*mtu 65536.*qlen 1000/);
    assert.match(link.stdout, /eth0:.*mtu 1500.*qlen 1000/);

    const addr = await run(t.kernel, { path: '/sbin/ip', argv: ['ip', 'addr'], env: ENV });
    assert.equal(addr.code, 0, addr.stderr);
    assert.equal(addr.stderr, '', `unexpected stderr from ip addr: ${addr.stderr}`);
    assert.match(addr.stdout, /127\.0\.0\.1\/8/);
    assert.match(addr.stdout, /::1\/128/);
    assert.match(addr.stdout, /10\.0\.2\.15\/24/);
  });

  it('handles zero-length read on /proc/kmsg without blocking and checks SIGTTIN on tty', async () => {
    const out = await py(
      t,
      `
import errno, fcntl, os, pty, signal, termios

# 1. /proc/kmsg: drain unread records (O_NONBLOCK), switch back to blocking, and verify read(0) returns b"" immediately.
kfd = os.open("/proc/kmsg", os.O_RDONLY | os.O_NONBLOCK)
try:
    while True:
        try:
            if not os.read(kfd, 4096):
                break
        except BlockingIOError:
            break
    os.set_blocking(kfd, True)
    def on_alarm(signum, frame):
        raise TimeoutError("/proc/kmsg read(0) blocked")
    old = signal.signal(signal.SIGALRM, on_alarm)
    signal.alarm(2)
    try:
        assert os.read(kfd, 0) == b""
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, old)
finally:
    os.close(kfd)

# 2. tty: a background process group reading 0 bytes with SIGTTIN ignored gets EIO (job control runs before len==0).
pid = os.fork()
if pid == 0:
    try:
        os.setsid()
        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
        # Put a different pgid in the foreground so this process is in the background.
        os.tcsetpgrp(slave, os.getpgrp() + 1000)
        signal.signal(signal.SIGTTIN, signal.SIG_IGN)
        try:
            os.read(slave, 0)
        except OSError as e:
            os._exit(0 if e.errno == errno.EIO else 10 + (e.errno or 0))
        os._exit(2)
    except BaseException:
        os._exit(3)
_, status = os.waitpid(pid, 0)
assert os.WIFEXITED(status) and os.WEXITSTATUS(status) == 0, f"child status={status}"
print("ok")
`,
    );
    assert.equal(out, 'ok\n');
  });

  it('returns EFAULT when SIOCGIFINDEX or SIOCGIFNAME argp is out of bounds', () => {
    const mem = new Mem(new WebAssembly.Memory({ initial: 1, maximum: 1 }));
    let calls = 0;
    const host = {
      mem,
      sys: {
        call: () => {
          calls++;
          return 1;
        },
        realtime: { now: () => 0 },
        signalPending: () => false,
        sleep: () => {},
        enterWait: () => {},
        leaveWait: () => {},
      },
      pid: 1,
      tid: 1,
      argv: [],
      envFile: '',
      bootTime: 0,
      cpuCount: 1,
      exit: () => {
        throw new Error('exit');
      },
      exitThread: () => {
        throw new Error('exitThread');
      },
      execUnwind: () => {
        throw new Error('execUnwind');
      },
      fork: () => -1,
      setjmp: () => 0,
      longjmp: () => {
        throw new Error('longjmp');
      },
      log: () => {},
      hasFunction: () => false,
    } as unknown as WaliHost;
    const wali = createWaliSyscalls(host);
    const size = mem.u8.byteLength;
    for (const req of [A.SIOCGIFINDEX, A.SIOCGIFNAME, A.SIOCGIFTXQLEN]) {
      for (const bad of [0, size - 19, size - 4, size, 0xffffffff]) {
        assert.equal(wali.SYS_ioctl(3, req, bad), -E.FAULT, `req=0x${req.toString(16)} argp=${bad}`);
      }
    }
    assert.equal(calls, 0);
  });

  it('picks mapped BOX_ADDRESS as ephemeral UDP source for external IPv4-mapped IPv6 targets', async () => {
    const out = await py(
      t,
      `
import socket

with socket.socket(socket.AF_INET6, socket.SOCK_DGRAM) as s_loc:
    s_loc.connect(("::ffff:127.0.0.1", 5353))
    assert s_loc.getsockname()[0] == "::ffff:127.0.0.1", s_loc.getsockname()

with socket.socket(socket.AF_INET6, socket.SOCK_DGRAM) as s_ext:
    s_ext.connect(("::ffff:8.8.8.8", 53))
    assert s_ext.getsockname()[0] == "::ffff:10.0.2.15", s_ext.getsockname()
print("ok")
`,
    );
    assert.equal(out, 'ok\n');
  });

  it('does not mark a peer-closed TCP socket broken on zero-length send', async () => {
    const out = await py(
      t,
      `
import socket

srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
srv.bind(("127.0.0.1", 0))
srv.listen(1)
try:
    c = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    c.connect(srv.getsockname())
    a, _ = srv.accept()
    a.close()
    # Zero-length sends emit no TCP segment, so none of them trigger RST/EPIPE.
    for _ in range(5):
        assert c.send(b"") == 0
    # First non-empty write triggers the peer's RST; subsequent sends (even 0-byte) raise EPIPE.
    assert c.send(b"x") == 1
    try:
        c.send(b"")
    except BrokenPipeError:
        pass
    else:
        raise AssertionError("expected BrokenPipeError after non-empty write to closed peer")
    c.close()
finally:
    srv.close()
print("ok")
`,
    );
    assert.equal(out, 'ok\n');
  });

  it('no process faulted or called an unimplemented system call', () => {
    assert.deepEqual(problems(t), []);
  });
});
