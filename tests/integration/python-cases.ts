// Python scenarios as BusyBox shell scripts with the exact output each prints.
// The same cases run under Node (python.test.ts) and in Chromium
// (tests/e2e/steps/45-python.mjs), with CPython (tools/toolchain/build-python.sh)
// and BusyBox from demo/apps, in a box booted from the demo's root filesystem
// (the interpreter needs its library, /usr/lib/python3.x). Nothing here
// listens on a TCP port: the demo previews every listening port, so sockets
// are UNIX sockets, socket pairs and UDP; PY_HTTP_CASES use the HTTP servers
// of http-cases.ts.

import { NET_DIR } from './http-cases.ts';

export interface PyCase {
  name: string;
  script: string;
  expected: string;
  /** Why the browser runs this representative case (with docs/testing.md record where applicable). */
  browser?: string;
}

/** What every case script starts with: $T is the cases' scratch directory, and the current one. */
export const PY_VARS = 'set -e\nT=/tmp/py\nmkdir -p "$T"\ncd "$T"\n';

const lines = (...l: string[]): string => [...l, ''].join('\n');

/** Removes the indentation that all non-empty lines share (Python in here-documents starts at column 0). */
function dedent(c: PyCase): PyCase {
  const all = c.script.split('\n');
  const cut = Math.min(...all.filter((l) => l.trim() !== '').map((l) => /^ */.exec(l)![0].length));
  return { ...c, script: all.map((l) => l.slice(cut)).join('\n') };
}

/** The language and the standard library, files, processes, threads, asyncio, signals and sockets. */
export const PY_CASES: PyCase[] = [
  {
    name: 'the interpreter: -c, scripts, stdin, arguments, exit status, the layout',
    script: `
      python3 -c 'import sys; print(sys.version_info[0], sys.platform, sys.implementation.name, sys.maxsize)'
      printf 'import sys\\nprint("script", sys.argv[1:], __name__)\\n' > hello.py
      python3 hello.py a 'b c'
      echo 'print(sum(range(10)))' | python3 -
      python3 -c 'raise SystemExit(3)' || echo "status=$?"
      python3 -c 'import sys; sys.exit("bye")' 2>&1 || echo "status=$?"
      v=$(python3 -c 'import sys; print("%d.%d" % sys.version_info[:2])')
      test "$(readlink /usr/bin/python$v)" = python3 && test -x /usr/bin/pip$v && echo layout-ok
      test "$(readlink /usr/bin/pip)" = pip3 && pip --version | grep -q "^pip .* (python $v)$" && echo pip-ok
      python3 -c 'import sys, sysconfig; print(sys.prefix, sys.executable, sysconfig.get_paths()["purelib"] in sys.path)'
      echo '{ "a": [1, 2], "b": null }' | python3 -m json.tool --compact
    `,
    expected: lines(
      '3 linux cpython 2147483647',
      "script ['a', 'b c'] __main__",
      '45',
      'status=3',
      'bye',
      'status=1',
      'layout-ok',
      'pip-ok',
      '/usr /usr/bin/python3 True',
      '{"a":[1,2],"b":null}',
    ),
  },
  {
    name: 'the standard streams opened again by /dev/stdin, /dev/stdout, /dev/stderr (host, pipe, file)',
    script: `
      python3 -c "open('/dev/stdout', 'w').write('to stdout\\n')"
      echo piped | python3 -c "print(open('/dev/stdin').read().strip())"
      python3 -c "open('/dev/stdout', 'w').write('through a pipe\\n')" | cat
      python3 -c "open('/dev/stdout', 'w').write('to a file\\n')" > out.txt; cat out.txt
      python3 -c "open('/dev/stderr', 'w').write('to stderr\\n')" 2>&1
    `,
    expected: lines('to stdout', 'piped', 'through a pipe', 'to a file', 'to stderr'),
  },
  {
    name: 'the standard library: json, re, hashlib, zlib, struct, datetime, decimal, unicodedata, numbers',
    script: `
      python3 - <<'EOF'
      import base64, datetime, decimal, fractions, hashlib, hmac, json, math, re, statistics, struct, unicodedata, zlib
      print(json.dumps({"b": [1, 2.5, None, True], "a": "é"}, sort_keys=True), json.loads('{"x": [1, {"y": "z"}]}')["x"][1]["y"])
      print(re.sub(r"(\\w+)@(\\w+)\\.org", r"\\2 at \\1", "mail alice@example.org"), re.findall(r"\\d+", "a1b22c333"))
      for name in ("md5", "sha1", "sha256", "sha512", "sha3_256", "blake2b"):
          print(name, hashlib.new(name, b"h5box").hexdigest()[:16])
      print(hmac.new(b"key", b"msg", "sha256").hexdigest()[:16], hashlib.pbkdf2_hmac("sha256", b"pw", b"salt", 1000).hex()[:16])
      data = b"compress me " * 1000
      print(len(zlib.compress(data, 9)), zlib.crc32(data), zlib.decompress(zlib.compress(data)) == data)
      print(struct.pack("<hIqd?", -2, 7, 2**40, 0.5, True).hex(), struct.unpack(">I", b"\\x00\\x00\\x01\\x00"), struct.calcsize("P"))
      print(datetime.date(2024, 2, 28) + datetime.timedelta(days=2), datetime.datetime(2000, 1, 1, 12, tzinfo=datetime.timezone.utc).isoformat())
      print(datetime.datetime.fromtimestamp(86400 * 365, datetime.timezone.utc).strftime("%Y-%m-%d %A %j"))
      print(decimal.Decimal("1.1") + decimal.Decimal("2.2"), decimal.Decimal(1) / decimal.Decimal(7), fractions.Fraction(3, 4) + fractions.Fraction(1, 6))
      print(unicodedata.name("€"), unicodedata.normalize("NFD", "é").encode(), "straße".upper(), "ǅ".casefold())
      print(2**100, -7 // 2, 7 % -3, 10**30 // 7, int("f" * 40, 16) % 1000003, (12345678901234567890).bit_length())
      print(math.factorial(30), math.gcd(2**64, 6**20), pow(3, -1, 7), math.isqrt(10**40 + 1), len(str(7**5000)))
      print(0.1 + 0.2, 1 / 3, 2.5e-308 / 1e10, 1e308 * 10, float("nan") == float("nan"), round(2.675, 2), math.fsum([0.1] * 10))
      print(math.sin(1), math.exp(10), math.log(2), math.atan2(1, -1), 7.0 // 2, divmod(-7.5, 2), 1e16, 1e-5)
      print(float.hex(1.5), float.fromhex("0x1.8p1"), f"{1234567.891:,.2f}", f"{0.000123:e}", int(2.9e9), float(2**63))
      print(statistics.mean([1, 2, 3, 4]), statistics.median([3, 1, 2]), base64.b64encode(b"h5box").decode())
      EOF
    `,
    // As native CPython prints it, except calcsize("P"): pointers are 32-bit.
    expected: lines(
      '{"a": "\\u00e9", "b": [1, 2.5, null, true]} z',
      "mail example at alice ['1', '22', '333']",
      'md5 d756ddb8ba83c8ca',
      'sha1 f65cd569a09d5231',
      'sha256 5d4d4accb337a3f9',
      'sha512 a532133c9012aa2d',
      'sha3_256 75c298cfda57ad42',
      'blake2b e077d31da0266cf3',
      '2d93cbc1be167bcb 0a38253555ce37f5',
      '60 267864387 True',
      'feff070000000000000000010000000000000000e03f01 (256,) 4',
      '2024-03-01 2000-01-01T12:00:00+00:00',
      '1971-01-01 Friday 001',
      '3.3 0.1428571428571428571428571429 11/12',
      "EURO SIGN b'e\\xcc\\x81' STRASSE ǆ",
      '1267650600228229401496703205376 -4 -2 142857142857142857142857142857 48099 64',
      '265252859812191058636308480000000 1048576 5 100000000000000000000 4226',
      '0.30000000000000004 0.3333333333333333 2.5e-318 inf False 2.67 1.0',
      '0.8414709848078965 22026.465794806718 0.6931471805599453 2.356194490192345 3.0 (-4.0, 0.5) 1e+16 1e-05',
      '0x1.8000000000000p+0 3.0 1,234,567.89 1.230000e-04 2900000000 9.223372036854776e+18',
      '2.5 2 aDVib3g=',
    ),
  },
  {
    // C long is 64 bits and Py_ssize_t 32 on the WALI target (patches/python-sum-long-wider-than-ssize_t.patch).
    name: 'ints from 2**31 on where C long is wider than Py_ssize_t: sum(), math.prod(), math.dist()',
    script: `
      python3 -c 'import math; U = 2**32 - 1; print(sum([U] * 4), sum([2**31, 2**31]), sum([2**40]), sum([3, 2**33]), sum([-2**31, -1]), sum([], 2**40), sum([2**31 - 1, 1]))'
      python3 -c 'import math; print(math.prod([2**31, 2**31]), math.prod([3, 2**40]), math.dist([2**40], [0]), max([2**33, 1]) + 1)'
    `,
    expected: lines(
      '17179869180 4294967296 1099511627776 8589934595 -2147483649 1099511627776 2147483648',
      '4611686018427387904 3298534883328 1099511627776.0 8589934593',
    ),
  },
  {
    name: 'files: os, shutil, pathlib, tempfile, glob',
    script: `
      python3 - <<'EOF'
      import glob, os, pathlib, shutil, stat, tempfile
      d = pathlib.Path(tempfile.mkdtemp(prefix="files-", dir="/tmp/py"))
      print(d.parent, d.name.startswith("files-"), os.getcwd(), os.uname().sysname, os.getuid())
      (d / "a/b").mkdir(parents=True)
      (d / "a/b/f.txt").write_text("line1\\nline2\\n")
      with open(d / "a/data.bin", "wb") as f:
          f.write(bytes(range(256)) * 10)
      with open(d / "a/data.bin", "r+b") as f:
          f.seek(100)
          print(f.read(4).hex(), f.tell(), f.truncate(1000), os.fstat(f.fileno()).st_size)
      shutil.copytree(d / "a", d / "c")
      os.rename(d / "c/b/f.txt", d / "c/g.txt")
      os.symlink("g.txt", d / "c/link")
      os.chmod(d / "c/g.txt", 0o600)
      print(sorted(str(p.relative_to(d)) for p in d.rglob("*")))
      print(oct(stat.S_IMODE(os.stat(d / "c/g.txt").st_mode)), os.readlink(d / "c/link"), (d / "c/link").read_text().splitlines())
      print(sorted(os.path.relpath(p, d) for p in glob.glob(f"{d}/**/*.txt", recursive=True)), shutil.disk_usage("/tmp").total > 0)
      print([(os.path.relpath(r, d), sorted(ds), sorted(fs)) for r, ds, fs in sorted(os.walk(d))])
      with tempfile.NamedTemporaryFile("w+", dir=d) as f:
          f.write("temporary")
          f.seek(0)
          print(f.read(), os.path.exists(f.name))
      print(os.path.exists(f.name), os.path.basename(shutil.which("sh")), shutil.make_archive(f"{d}/arch", "gztar", d / "a").endswith(".tar.gz"))
      shutil.unpack_archive(f"{d}/arch.tar.gz", d / "x")
      print(sorted(os.listdir(d / "x")), (d / "x/b/f.txt").read_text().count("line"))
      shutil.rmtree(d)
      print(d.exists())
      EOF
    `,
    expected: lines(
      '/tmp/py True /tmp/py Linux 0',
      '64656667 104 1000 1000',
      "['a', 'a/b', 'a/b/f.txt', 'a/data.bin', 'c', 'c/b', 'c/data.bin', 'c/g.txt', 'c/link']",
      "0o600 g.txt ['line1', 'line2']",
      "['a/b/f.txt', 'c/g.txt'] True",
      "[('.', ['a', 'c'], []), ('a', ['b'], ['data.bin']), ('a/b', [], ['f.txt']), ('c', ['b'], ['data.bin', 'g.txt', 'link']), ('c/b', [], [])]",
      'temporary True',
      'False sh True',
      "['b', 'data.bin'] 2",
      'False',
    ),
  },
  {
    name: "bz2, lzma and compression.zstd: round trips, streams, tarfile, zipfile, shutil; with the box's xz, zstd and bzip2",
    script: `
      python3 - <<'EOF'
      import bz2, hashlib, io, lzma, os, shutil, tarfile, zipfile
      from compression import zstd
      data = b"".join(b"line %d of a file to compress\\n" % i for i in range(20000))
      for name, mod in (("bz2", bz2), ("lzma", lzma), ("zstd", zstd)):
          packed = mod.compress(data)
          print(name, mod.decompress(packed) == data, len(packed) < len(data) // 10, packed[:4].hex())
      with bz2.open("t.bz2", "wt") as f:
          f.write("bz2 text\\n" * 100)
      with lzma.open("t.xz", "wb", preset=9 | lzma.PRESET_EXTREME, check=lzma.CHECK_SHA256) as f:
          f.write(data)
      with zstd.open("t.zst", "wb", level=19) as f:
          f.write(data)
      print(bz2.open("t.bz2", "rt").read().count("bz2 text"), lzma.open("t.xz").read() == data, zstd.open("t.zst").read() == data)
      alone = lzma.compress(data, format=lzma.FORMAT_ALONE)
      raw = [{"id": lzma.FILTER_DELTA, "dist": 4}, {"id": lzma.FILTER_LZMA2, "preset": 1}]
      print(lzma.decompress(alone) == data, lzma.decompress(lzma.compress(data, format=lzma.FORMAT_RAW, filters=raw), format=lzma.FORMAT_RAW, filters=raw) == data)
      d = bz2.BZ2Decompressor()
      parts = [d.decompress(c) for c in (lambda p: [p[i:i + 1000] for i in range(0, len(p), 1000)])(bz2.compress(data))]
      print(b"".join(parts) == data, d.eof, lzma.is_check_supported(lzma.CHECK_SHA256))
      # Threads (libzstd built multithreaded), a trained dictionary, a frame's content size.
      threaded = zstd.compress(data, options={zstd.CompressionParameter.nb_workers: 2})
      samples = [b'{"id": %d, "name": "item %d", "tags": ["a", "b"]}' % (i, i) for i in range(2000)]
      zd = zstd.train_dict(samples, 4096)
      small = zstd.compress(samples[7], zstd_dict=zd)
      print(zstd.decompress(threaded) == data, zstd.decompress(small, zstd_dict=zd) == samples[7], len(small) < len(samples[7]), zstd.get_frame_size(threaded) == len(threaded))
      os.makedirs("tree/sub", exist_ok=True)
      for p, text in (("tree/a.txt", "alpha\\n"), ("tree/sub/b.txt", "beta\\n" * 1000)):
          with open(p, "w") as f:
              f.write(text)
      for mode in ("bz2", "xz", "zst"):
          with tarfile.open(f"t.tar.{mode}", f"w:{mode}") as t:
              t.add("tree")
          with tarfile.open(f"t.tar.{mode}") as t:
              print(mode, sorted(t.getnames()), t.extractfile("tree/sub/b.txt").read().count(b"beta"))
      for kind in (zipfile.ZIP_BZIP2, zipfile.ZIP_LZMA, zipfile.ZIP_ZSTANDARD):
          with zipfile.ZipFile("t.zip", "w", compression=kind) as z:
              z.write("tree/sub/b.txt")
              z.writestr("data.bin", data)
          with zipfile.ZipFile("t.zip") as z:
              print(kind, z.testzip(), [i.compress_type for i in z.infolist()], hashlib.sha256(z.read("data.bin")).hexdigest() == hashlib.sha256(data).hexdigest())
      for fmt in ("bztar", "xztar", "zstdtar"):
          shutil.unpack_archive(shutil.make_archive(f"arch-{fmt}", fmt, "tree"), f"out-{fmt}")
          print(fmt, sorted(os.listdir(f"out-{fmt}")), open(f"out-{fmt}/sub/b.txt").read().count("beta"))
      EOF
      xz -t t.xz && xz -dc t.xz | md5sum | cut -c1-8
      zstd -qt t.zst && zstd -qdc t.zst | md5sum | cut -c1-8
      bzcat t.bz2 | uniq -c | tr -s ' '
      echo "xz's" | xz | python3 -c 'import lzma, sys; print(lzma.decompress(sys.stdin.buffer.read()).decode().strip())'
      echo "zstd's" | zstd -q | python3 -c 'from compression import zstd; import sys; print(zstd.decompress(sys.stdin.buffer.read()).decode().strip())'
      echo "bzip2's" | bzip2 | python3 -c 'import bz2, sys; print(bz2.decompress(sys.stdin.buffer.read()).decode().strip())'
    `,
    // The magic numbers of the three formats; zipfile's method numbers (12 bzip2, 14 LZMA, 93 Zstandard); the data's
    // MD5 as native Python gives it.
    expected: lines(
      'bz2 True True 425a6839',
      'lzma True True fd377a58',
      'zstd True True 28b52ffd',
      '100 True True',
      'True True',
      'True True True',
      'True True True True',
      "bz2 ['tree', 'tree/a.txt', 'tree/sub', 'tree/sub/b.txt'] 1000",
      "xz ['tree', 'tree/a.txt', 'tree/sub', 'tree/sub/b.txt'] 1000",
      "zst ['tree', 'tree/a.txt', 'tree/sub', 'tree/sub/b.txt'] 1000",
      '12 None [12, 12] True',
      '14 None [14, 14] True',
      '93 None [93, 93] True',
      "bztar ['a.txt', 'sub'] 1000",
      "xztar ['a.txt', 'sub'] 1000",
      "zstdtar ['a.txt', 'sub'] 1000",
      '741e4a4f',
      '741e4a4f',
      ' 100 bz2 text',
      "xz's",
      "zstd's",
      "bzip2's",
    ),
  },
  {
    name: 'sqlite3 and dbm',
    script: `
      rm -f t.db kv.db
      python3 - <<'EOF'
      import dbm, sqlite3
      db = sqlite3.connect("t.db")
      db.execute("create table kv(k text primary key, v integer)")
      with db:
          db.executemany("insert into kv values (?, ?)", [(f"k{i:04}", i * i) for i in range(1000)])
      print(db.execute("select count(*), sum(v), max(k) from kv").fetchone())
      try:
          with db:
              db.execute("insert into kv values ('new', 1)")
              db.execute("insert into kv values ('k0001', 1)")
      except sqlite3.IntegrityError as e:
          print("rolled back:", e)
      print(db.execute("select count(*) from kv where k = 'new'").fetchone()[0])
      db.close()
      db = sqlite3.connect("t.db")
      db.row_factory = sqlite3.Row
      row = db.execute("select k, v from kv order by v desc limit 1").fetchone()
      print(row["k"], row["v"], db.execute("select json_object('a', 1, 'b', json_array(2, 3))").fetchone()[0])
      db.execute("create virtual table docs using fts5(body)")
      db.executemany("insert into docs values (?)", [("the quick brown fox",), ("a lazy dog",), ("quick thinking",)])
      print(db.execute("select count(*) from docs where docs match 'quick'").fetchone()[0], sqlite3.sqlite_version_info >= (3, 15))
      with dbm.open("kv.db", "c") as d:
          d["key"] = "value"
      with dbm.open("kv.db") as d:
          print(dbm.whichdb("kv.db"), d["key"])
      EOF
    `,
    expected: lines(
      "(1000, 332833500, 'k0999')",
      'rolled back: UNIQUE constraint failed: kv.k',
      '0',
      'k0999 998001 {"a":1,"b":[2,3]}',
      '2 True',
      "dbm.sqlite3 b'value'",
    ),
  },
  {
    name: 'exceptions and tracebacks',
    script: `
      cat > tb.py <<'EOF'
      import json, traceback
      def inner():
          return 1 / 0
      def outer():
          inner()
      try:
          outer()
      except ZeroDivisionError as e:
          print([f.name for f in traceback.extract_tb(e.__traceback__)])
      class Wrapped(Exception):
          pass
      try:
          try:
              raise ValueError("v")
          except ValueError as e:
              raise Wrapped("w") from e
      except Wrapped as e:
          print(repr(e), repr(e.__cause__))
      try:
          raise ExceptionGroup("g", [KeyError(1), TypeError("t")])
      except* KeyError as eg:
          print("keys", eg.exceptions)
      except* TypeError as eg:
          print("types", eg.exceptions)
      json.loads("{")
      EOF
      python3 tb.py 2>&1 | sed 's/line [0-9]*/line N/; s/python3\\.[0-9]*/python3.X/' || true
      python3 tb.py >/dev/null 2>&1 || echo "status=$?"
    `,
    // The traceback quotes the standard library's sources: they are there, next to the pycs.
    expected: lines(
      "['<module>', 'outer', 'inner']",
      "Wrapped('w') ValueError('v')",
      'keys (KeyError(1),)',
      "types (TypeError('t'),)",
      'Traceback (most recent call last):',
      '  File "/tmp/py/tb.py", line N, in <module>',
      '    json.loads("{")',
      '    ~~~~~~~~~~^^^^^',
      '  File "/usr/lib/python3.X/json/__init__.py", line N, in loads',
      '    return _default_decoder.decode(s)',
      '           ~~~~~~~~~~~~~~~~~~~~~~~^^^',
      '  File "/usr/lib/python3.X/json/decoder.py", line N, in decode',
      '    obj, end = self.raw_decode(s, idx=_w(s, 0).end())',
      '               ~~~~~~~~~~~~~~~^^^^^^^^^^^^^^^^^^^^^^^',
      '  File "/usr/lib/python3.X/json/decoder.py", line N, in raw_decode',
      '    obj, end = self.scan_once(s, idx)',
      '               ~~~~~~~~~~~~~~^^^^^^^^',
      'json.decoder.JSONDecodeError: Expecting property name enclosed in double quotes: line N column 2 (char 1)',
      'status=1',
    ),
  },
  {
    name: 'subprocess: BusyBox programs, pipes, exit status, timeouts, fork',
    script: `
      python3 - <<'EOF'
      import os, subprocess, sys
      print(subprocess.run(["echo", "hi"], capture_output=True, text=True).stdout.strip())
      print(subprocess.check_output("printf '3\\n1\\n2\\n' | sort -n | tail -1", shell=True, text=True).strip())
      p1 = subprocess.Popen(["printf", "b\\\\na\\\\nc\\\\n"], stdout=subprocess.PIPE)
      p2 = subprocess.Popen(["sort", "-r"], stdin=p1.stdout, stdout=subprocess.PIPE, text=True)
      p1.stdout.close()
      print(p2.communicate()[0].split(), p1.wait(), p2.returncode)
      r = subprocess.run(["sh", "-c", "echo out; echo err >&2; exit 7"], capture_output=True, text=True)
      print(r.returncode, r.stdout.strip(), r.stderr.strip())
      try:
          subprocess.run(["false"], check=True)
      except subprocess.CalledProcessError as e:
          print("check", e.returncode)
      try:
          subprocess.run(["sleep", "10"], timeout=0.5)
      except subprocess.TimeoutExpired as e:
          print("timeout", e.timeout)
      try:
          subprocess.run(["no-such-program"])
      except FileNotFoundError as e:
          print("missing", e.errno)
      print(subprocess.run(["cat"], input="through stdin", capture_output=True, text=True).stdout)
      print(subprocess.run(["sh", "-c", "echo $FOO; pwd"], env={"FOO": "bar"}, cwd="/tmp", capture_output=True, text=True).stdout.split())
      print(os.system("exit 3") >> 8, os.popen("echo popen").read().strip())
      p = subprocess.Popen(["sleep", "10"])
      p.terminate()
      print("terminated", p.wait())
      print(subprocess.run([sys.executable, "-c", "import os; print(os.getppid() > 1)"], capture_output=True, text=True).stdout.strip())
      pid = os.fork()
      if pid == 0:
          os._exit(5)
      print("forked child", os.waitpid(pid, 0)[1] >> 8)
      r, w = os.pipe()
      if os.fork() == 0:
          os.close(r)
          os.write(w, b"from the child")
          os._exit(0)
      os.close(w)
      print(os.read(r, 100).decode(), os.wait()[1])
      EOF
    `,
    expected: lines(
      'hi',
      '3',
      "['c', 'b', 'a'] 0 0",
      '7 out err',
      'check 1',
      'timeout 0.5',
      'missing 2',
      'through stdin',
      "['bar', '/tmp']",
      '3 popen',
      'terminated -15',
      'True',
      'forked child 5',
      'from the child 0',
    ),
  },
  {
    name: 'os.waitid: exits, kills, stops and continues, WNOWAIT, WNOHANG',
    script: `
      python3 - <<'EOF'
      import os, signal, subprocess
      def child(code):
          pid = os.fork()
          if pid == 0:
              os._exit(code)
          return pid
      pid = child(9)
      r = os.waitid(os.P_PID, pid, os.WEXITED | os.WNOWAIT)
      print(r.si_pid == pid, r.si_signo == signal.SIGCHLD, r.si_code == os.CLD_EXITED, r.si_status, r.si_uid == os.getuid())
      print("still waitable", os.waitpid(pid, 0)[1] >> 8)
      p = subprocess.Popen(["sh", "-c", "kill -STOP $$; exit 4"])
      r = os.waitid(os.P_PID, p.pid, os.WSTOPPED)
      print("stopped", r.si_code == os.CLD_STOPPED, r.si_status == signal.SIGSTOP)
      os.kill(p.pid, signal.SIGCONT)
      r = os.waitid(os.P_PID, p.pid, os.WCONTINUED)
      print("continued", r.si_code == os.CLD_CONTINUED)
      r = os.waitid(os.P_PGID, 0, os.WEXITED)
      print("exited", r.si_pid == p.pid, r.si_status)
      p = subprocess.Popen(["sleep", "10"])
      print("nothing yet", os.waitid(os.P_ALL, 0, os.WEXITED | os.WNOHANG))
      p.kill()
      r = os.waitid(os.P_ALL, 0, os.WEXITED)
      print("killed", r.si_code == os.CLD_KILLED, r.si_status == signal.SIGKILL)
      try:
          os.waitid(os.P_ALL, 0, os.WEXITED)
      except ChildProcessError:
          print("no children")
      EOF
    `,
    expected: lines(
      'True True True 9 True',
      'still waitable 9',
      'stopped True True',
      'continued True',
      'exited True 4',
      'nothing yet None',
      'killed True True',
      'no children',
    ),
  },
  {
    name: 'threads: threading, queue, ThreadPoolExecutor',
    browser: 'CPython threads in browser Web Workers (docs/testing.md: WebKit 45-python threads)',
    script: `
      python3 - <<'EOF'
      import queue, threading, time
      from concurrent.futures import ThreadPoolExecutor
      counter = 0
      lock = threading.Lock()
      def work(n):
          global counter
          for _ in range(n):
              with lock:
                  counter += 1
      threads = [threading.Thread(target=work, args=(2000,)) for _ in range(4)]
      for t in threads:
          t.start()
      for t in threads:
          t.join()
      print(counter)
      with ThreadPoolExecutor(max_workers=4) as ex:
          print(list(ex.map(lambda x: x * x, range(10))))
          t0 = time.monotonic()
          for f in [ex.submit(time.sleep, 0.5) for _ in range(4)]:
              f.result()
          print("parallel", time.monotonic() - t0 < 1.5)
      q = queue.Queue()
      def producer():
          for i in range(5):
              q.put(i)
          q.put(None)
      threading.Thread(target=producer).start()
      items = []
      while (item := q.get()) is not None:
          items.append(item)
      print(items)
      done = threading.Event()
      threading.Timer(0.1, done.set).start()
      print(done.wait(10), threading.current_thread().name)
      barrier = threading.Barrier(3)
      local = threading.local()
      results = []
      def meet(i):
          local.value = i
          barrier.wait()
          results.append(local.value)
      ts = [threading.Thread(target=meet, args=(i,)) for i in range(3)]
      [t.start() for t in ts]
      [t.join() for t in ts]
      print(sorted(results), threading.active_count())
      EOF
    `,
    expected: lines('8000', '[0, 1, 4, 9, 16, 25, 36, 49, 64, 81]', 'parallel True', '[0, 1, 2, 3, 4]', 'True MainThread', '[0, 1, 2] 1'),
  },
  {
    name: 'asyncio: sleep, subprocesses, streams over sockets, signals',
    script: `
      rm -f as.sock
      python3 - <<'EOF'
      import asyncio, os, signal, time
      async def main():
          t0 = time.monotonic()
          print(await asyncio.gather(*(asyncio.sleep(0.3, result=i) for i in range(5))), time.monotonic() - t0 < 1)
          proc = await asyncio.create_subprocess_exec(
              "sh", "-c", "read x; echo got $x; exit 4", stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE)
          out, _ = await proc.communicate(b"line\\n")
          print(out.decode().strip(), proc.returncode)
          shell = await asyncio.create_subprocess_shell("echo shell | tr a-z A-Z", stdout=asyncio.subprocess.PIPE)
          print((await shell.stdout.read()).decode().strip(), await shell.wait())
          async def handle(reader, writer):
              while line := await reader.readline():
                  writer.write(line.upper())
                  await writer.drain()
              writer.close()
          server = await asyncio.start_unix_server(handle, "as.sock")
          async def client(i):
              reader, writer = await asyncio.open_unix_connection("as.sock")
              writer.write(f"hello {i}\\nbye {i}\\n".encode())
              await writer.drain()
              lines = [(await reader.readline()).decode().strip() for _ in range(2)]
              writer.close()
              await writer.wait_closed()
              return lines
          async with server:
              print(await asyncio.gather(*(client(i) for i in range(3))))
          try:
              await asyncio.wait_for(asyncio.sleep(10), 0.2)
          except TimeoutError:
              print("wait_for timed out")
          print(await asyncio.get_running_loop().run_in_executor(None, sum, range(100)))
          got = asyncio.Event()
          asyncio.get_running_loop().add_signal_handler(signal.SIGUSR1, got.set)
          os.kill(os.getpid(), signal.SIGUSR1)
          await asyncio.wait_for(got.wait(), 5)
          print("signal handled in the loop")
      asyncio.run(main())
      EOF
    `,
    expected: lines(
      '[0, 1, 2, 3, 4] True',
      'got line 4',
      'SHELL 0',
      "[['HELLO 0', 'BYE 0'], ['HELLO 1', 'BYE 1'], ['HELLO 2', 'BYE 2']]",
      'wait_for timed out',
      '4950',
      'signal handled in the loop',
    ),
  },
  {
    name: 'signals: alarm, handlers, timers, KeyboardInterrupt in sleep and input()',
    browser: 'Signal delivery and Asyncify poll in browser Web Workers',
    script: `
      python3 - <<'EOF'
      import os, signal, time
      got = []
      signal.signal(signal.SIGALRM, lambda signum, frame: got.append(signal.Signals(signum).name))
      signal.alarm(1)
      signal.pause()
      signal.setitimer(signal.ITIMER_REAL, 0.2)
      signal.pause()
      signal.signal(signal.SIGUSR1, lambda signum, frame: got.append("usr1"))
      os.kill(os.getpid(), signal.SIGUSR1)
      print(got, signal.getsignal(signal.SIGINT) is signal.default_int_handler)
      class Alarm(Exception):
          pass
      def alarm(signum, frame):
          raise Alarm()
      signal.signal(signal.SIGALRM, alarm)
      signal.alarm(1)
      t0 = time.monotonic()
      try:
          time.sleep(10)
      except Alarm:
          print("sleep interrupted after", round(time.monotonic() - t0))
      try:
          os.kill(os.getpid(), signal.SIGINT)
          time.sleep(10)
      except KeyboardInterrupt:
          print("KeyboardInterrupt")
      EOF
      # A non-interactive shell starts background commands with SIGINT ignored,
      # and Python then leaves it ignored: these put its handler back. The file
      # is there a moment before Python is asleep or reading: the signal waits.
      cat > ready.py <<'EOF'
      import signal
      signal.signal(signal.SIGINT, signal.default_int_handler)
      open("ready", "w").close()
      EOF
      rm -f ready
      python3 -c 'import time, ready
      try:
          time.sleep(10)
      except KeyboardInterrupt:
          print("interrupted sleep")' &
      until [ -e ready ]; do sleep 0.1; done; sleep 0.2
      kill -INT $!
      wait $!
      rm -f ready fifo
      mkfifo fifo
      python3 -c 'import ready
      try:
          input()
      except KeyboardInterrupt:
          print("interrupted input")' < fifo &
      exec 3> fifo
      until [ -e ready ]; do sleep 0.1; done; sleep 0.2
      kill -INT $!
      wait $!
      exec 3>&-
      rm -f ready
      python3 -c 'import time, ready; time.sleep(10)' 2>err.txt &
      until [ -e ready ]; do sleep 0.1; done; sleep 0.2
      kill -INT $!
      wait $! || echo "status=$?"
      tail -1 err.txt
    `,
    // Python ends with an uncaught KeyboardInterrupt by killing itself with SIGINT: status 130.
    expected: lines(
      "['SIGALRM', 'SIGALRM', 'usr1'] True",
      'sleep interrupted after 1',
      'KeyboardInterrupt',
      'interrupted sleep',
      'interrupted input',
      'status=130',
      'KeyboardInterrupt',
    ),
  },
  {
    name: 'sockets: socket pairs, UNIX sockets, UDP, select, poll, epoll, names',
    script: `
      rm -f un.sock
      python3 - <<'EOF'
      import os, select, socket, threading
      a, b = socket.socketpair()
      a.sendall(b"ping")
      print(b.recv(10), select.select([a, b], [], [], 0)[0] == [], a.family.name, a.type.name)
      server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
      server.bind("un.sock")
      server.listen()
      def serve():
          conn, _ = server.accept()
          with conn:
              while data := conn.recv(1024):
                  conn.sendall(data[::-1])
      t = threading.Thread(target=serve)
      t.start()
      c = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
      c.connect("un.sock")
      c.sendall(b"stressed")
      print(c.recv(1024))
      c.close()
      t.join()
      server.close()
      u1 = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
      u1.bind(("127.0.0.1", 0))
      u2 = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
      u2.sendto(b"datagram", u1.getsockname())
      data, addr = u1.recvfrom(100)
      print(data, addr[0])
      p = select.poll()
      p.register(b, select.POLLIN)
      a.sendall(b"x")
      print(p.poll(1000) == [(b.fileno(), select.POLLIN)])
      ep = select.epoll()
      ep.register(b.fileno(), select.EPOLLIN)
      print(ep.poll(1) == [(b.fileno(), select.EPOLLIN)], b.recv(10))
      print(ep.poll(0.1))
      print(socket.getaddrinfo("localhost", 80, socket.AF_INET, socket.SOCK_STREAM)[0][4], socket.gethostname() != "")
      print(socket.inet_pton(socket.AF_INET6, "::1").hex(), socket.htons(1), socket.has_ipv6)
      EOF
    `,
    expected: lines(
      "b'ping' True AF_UNIX SOCK_STREAM",
      "b'desserts'",
      "b'datagram' 127.0.0.1",
      'True',
      "True b'x'",
      '[]',
      "('127.0.0.1', 80) True",
      '00000000000000000000000000000001 256 True',
    ),
  },
  {
    name: 'venv',
    script: `
      rm -rf venv
      python3 -m venv --without-pip venv
      venv/bin/python -c 'import sys; print(sys.prefix != sys.base_prefix, sys.prefix, sys.base_prefix)'
      grep -c '^home = /usr/bin$' venv/pyvenv.cfg
    `,
    expected: lines('True /tmp/py/venv /usr', '1'),
  },
].map(dedent);

// --- kernel gaps (begin) ---
/**
 * The import that a python3.wasm built with the patched libc has: its
 * named semaphores are the kernel's (tools/toolchain/patches/
 * wali-musl-process-shared.patch). Older builds fail PY_MP_CASE.
 */
export const KERNEL_SEMAPHORES_IMPORT = 'SYS_h5box_sem_wait';

/**
 * multiprocessing: Pool with fork and with forkserver (the default), Queue
 * and Lock (named semaphores, which the kernel keeps), Process with a pipe,
 * Event and Semaphore, descriptor passing (SCM_RIGHTS). What needs memory
 * shared between processes fails at once: Value and Array need ctypes too,
 * shared_memory gets ENOSYS from shm_open().
 */
export const PY_MP_CASE: PyCase = dedent({
  name: 'multiprocessing: Pool (fork, forkserver), Queue, Lock, Event, Process with pipes, passing descriptors',
  script: `
    cat > mp.py <<'EOF'
    import multiprocessing as mp, os, socket

    def square(x):
        return x * x

    def put(q, lock, n):
        with lock:
            q.put(n * 10)

    def echo(conn):
        conn.send(sum(conn.recv()))

    def notify(event, sem):
        sem.release()
        event.set()

    if __name__ == '__main__':
        print(mp.get_start_method())
        for method in ('fork', 'forkserver'):
            with mp.get_context(method).Pool(2) as pool:
                print(method, pool.map(square, range(6)))
        q, lock = mp.Queue(), mp.Lock()
        ps = [mp.Process(target=put, args=(q, lock, n)) for n in range(3)]
        for p in ps:
            p.start()
        print('queue', sorted(q.get(timeout=60) for _ in ps), q.qsize())
        for p in ps:
            p.join()
        fork = mp.get_context('fork')
        a, b = fork.Pipe()
        p = fork.Process(target=echo, args=(b,))
        p.start()
        a.send([1, 2, 3])
        print('pipe', a.recv())
        p.join()
        event, sem = mp.Event(), mp.Semaphore(0)
        p = mp.Process(target=notify, args=(event, sem))
        p.start()
        print('event', event.wait(60), sem.acquire(timeout=60), p.join(), p.exitcode)
        s1, s2 = socket.socketpair()
        r, w = os.pipe()
        socket.send_fds(s1, [b'fd'], [w])
        os.close(w)
        msg, fds, _, _ = socket.recv_fds(s2, 16, 1)
        os.write(fds[0], b'written through a passed descriptor')
        os.close(fds[0])
        print(msg, os.read(r, 64))
        try:
            mp.Value('i', 1)
        except ImportError as err:
            print('Value', err)
        from multiprocessing import shared_memory
        try:
            shared_memory.SharedMemory(create=True, size=8)
        except OSError as err:
            print('shared_memory', err.strerror)
    EOF
    python3 mp.py
  `,
  expected: lines(
    'forkserver',
    'fork [0, 1, 4, 9, 16, 25]',
    'forkserver [0, 1, 4, 9, 16, 25]',
    'queue [0, 10, 20] 0',
    'pipe 6',
    'event True True None 0',
    "b'fd' b'written through a passed descriptor'",
    "Value No module named '_ctypes'",
    'shared_memory Function not implemented',
  ),
});
// --- kernel gaps (end) ---

/**
 * urllib, http.client, ssl and asyncio against the HTTP servers of
 * http-cases.ts: run after netSetup(), with netVars() exported (HTTP, HTTPS,
 * WRONG_NAME, CA, OTHER_CA), against the servers in the box or outside it.
 */
export const PY_HTTP_CASES: PyCase[] = [
  {
    name: 'urllib, http.client and asyncio over HTTP',
    script: `
      python3 - <<'EOF'
      import asyncio, hashlib, http.client, os, urllib.error, urllib.parse, urllib.request
      H = os.environ["HTTP"]
      print(urllib.request.urlopen(f"{H}/hello.txt").read().decode().strip())
      with urllib.request.urlopen(f"{H}/cgi-bin/echo?a=1", data=b"x=1&y=two") as r:
          print(r.status, r.headers["X-Box"], [l for l in r.read().decode().splitlines() if l.startswith(("method", "query", "body"))])
      try:
          urllib.request.urlopen(f"{H}/missing.txt")
      except urllib.error.HTTPError as e:
          print("HTTPError", e.code)
      print(urllib.request.urlopen(f"{H}/cgi-bin/redirect?/hello.txt").geturl().replace(H, "HTTP"))
      u = urllib.parse.urlsplit(H)
      c = http.client.HTTPConnection(u.hostname, u.port, timeout=60)
      c.request("HEAD", "/hello.txt")
      r = c.getresponse()
      r.read()
      print(r.status, r.getheader("Content-Length"))
      c = http.client.HTTPConnection(u.hostname, u.port, timeout=60)
      c.request("POST", "/cgi-bin/sum", body=b"h5box" * 20000)
      print(c.getresponse().read().decode().split()[0])
      big = urllib.request.urlopen(f"{H}/big.bin").read()
      print(len(big), hashlib.sha256(big).hexdigest() == urllib.request.urlopen(f"{H}/big.bin.sha256").read().decode().strip())
      async def get():
          reader, writer = await asyncio.open_connection(u.hostname, u.port)
          writer.write(b"GET /hello.txt HTTP/1.0\\r\\nHost: box\\r\\n\\r\\n")
          status = (await reader.readline()).split()[1].decode()
          body = (await reader.read()).split(b"\\r\\n\\r\\n", 1)[1]
          writer.close()
          return status, body.decode().strip()
      print(asyncio.run(get()))
      EOF
    `,
    expected: lines(
      'hello from the box',
      "200 cgi ['method=POST', 'query=a=1', 'body=x=1&y=two']",
      'HTTPError 404',
      'HTTP/hello.txt',
      '200 19',
      '100000',
      '16777216 True',
      "('200', 'hello from the box')",
    ),
  },
  {
    name: 'HTTPS with certificate verification: ssl, urllib, http.client, the system CA bundle',
    script: `
      python3 - <<'EOF'
      import http.client, os, socket, ssl, subprocess, sys, urllib.error, urllib.parse, urllib.request
      S, W, CA, OTHER = (os.environ[k] for k in ("HTTPS", "WRONG_NAME", "CA", "OTHER_CA"))
      ctx = ssl.create_default_context(cafile=CA)
      print(urllib.request.urlopen(f"{S}/hello.txt", context=ctx).read().decode().strip())
      u = urllib.parse.urlsplit(S)
      for version in (ssl.TLSVersion.TLSv1_2, ssl.TLSVersion.TLSv1_3):
          c = ssl.create_default_context(cafile=CA)
          c.maximum_version = version
          with socket.create_connection((u.hostname, u.port)) as raw, c.wrap_socket(raw, server_hostname=u.hostname) as s:
              print(s.version(), s.getpeercert()["subject"] != ())
      c = http.client.HTTPSConnection(u.hostname, u.port, context=ctx, timeout=60)
      c.request("POST", "/cgi-bin/echo", body="over=tls", headers={"X-Test": "secret"})
      print([l for l in c.getresponse().read().decode().splitlines() if l.startswith(("method", "x-test", "body"))])
      big = urllib.request.urlopen(f"{S}/big.bin", context=ctx).read()
      print(len(big), __import__("hashlib").sha256(big).hexdigest() == urllib.request.urlopen(f"{S}/big.bin.sha256", context=ctx).read().decode().strip())
      for what, url, cafile in (("wrong CA", S, OTHER), ("wrong name", W, CA)):
          try:
              urllib.request.urlopen(f"{url}/hello.txt", context=ssl.create_default_context(cafile=cafile))
          except urllib.error.URLError as e:
              # A name or an address that the certificate does not have: "Hostname mismatch" or "IP address mismatch".
              print(what, type(e.reason).__name__, e.reason.verify_message.split(",")[0].replace("IP address", "Hostname"))
      # The default context trusts OpenSSL's default CA file: the system bundle, without the test CA ...
      # ... (not .cafile: with the fetch network SSL_CERT_FILE names the bundle that has this boot's CA)
      paths = ssl.get_default_verify_paths()
      print(paths.openssl_cafile, os.path.exists(paths.openssl_cafile))
      try:
          urllib.request.urlopen(f"{S}/hello.txt")
      except urllib.error.URLError as e:
          print("system bundle", e.reason.verify_message)
      # ... and SSL_CERT_FILE names another file.
      with open("bundle.crt", "w") as f:
          f.write(open("/etc/ssl/certs/ca-certificates.crt").read() + open(CA).read())
      code = f"import urllib.request; print(urllib.request.urlopen('{S}/hello.txt').read().decode().strip())"
      print(subprocess.run([sys.executable, "-c", code], env=dict(os.environ, SSL_CERT_FILE="bundle.crt"), capture_output=True, text=True).stdout.strip())
      EOF
    `,
    expected: lines(
      'hello from the box',
      'TLSv1.2 True',
      'TLSv1.3 True',
      "['method=POST', 'x-test=secret', 'body=over=tls']",
      '16777216 True',
      'wrong CA SSLCertVerificationError unable to get local issuer certificate',
      'wrong name SSLCertVerificationError Hostname mismatch',
      '/etc/ssl/cert.pem True',
      'system bundle unable to get local issuer certificate',
      'hello from the box',
    ),
  },
].map(dedent);

/**
 * pip against a package index that the in-box HTTPS server serves (run after
 * netSetup() for the in-box servers, with netVars() exported): a wheel built
 * here, installed, imported, shown and uninstalled.
 */
export const PY_PIP_CASE: PyCase = dedent({
  name: 'pip: install a wheel from an index over HTTPS, import it, uninstall it',
  script: `
    WWW=${NET_DIR}/www python3 - <<'EOF'
    import base64, hashlib, os, zipfile
    name, version = "h5box_hello", "1.0"
    files = {
        f"{name}/__init__.py": 'def greet(who):\\n    return f"hello {who}, from a wheel"\\n',
        f"{name}-{version}.dist-info/METADATA": f"Metadata-Version: 2.1\\nName: h5box-hello\\nVersion: {version}\\n",
        f"{name}-{version}.dist-info/WHEEL": "Wheel-Version: 1.0\\nGenerator: h5box\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n",
    }
    digest = lambda data: base64.urlsafe_b64encode(hashlib.sha256(data.encode()).digest()).rstrip(b"=").decode()
    record = [f"{path},sha256={digest(data)},{len(data.encode())}" for path, data in files.items()]
    files[f"{name}-{version}.dist-info/RECORD"] = "\\n".join(record + [f"{name}-{version}.dist-info/RECORD,,"]) + "\\n"
    index = f"{os.environ['WWW']}/simple"
    wheel = f"{name}-{version}-py3-none-any.whl"
    os.makedirs(f"{index}/h5box-hello", exist_ok=True)
    with zipfile.ZipFile(f"{index}/h5box-hello/{wheel}", "w", zipfile.ZIP_DEFLATED) as z:
        for path, data in files.items():
            z.writestr(path, data)
    with open(f"{index}/h5box-hello/index.html", "w") as f:
        f.write(f'<!doctype html><a href="{wheel}">{wheel}</a>\\n')
    EOF
    pip3 install -q --disable-pip-version-check --no-cache-dir --index-url "$HTTPS/simple/" --cert "$CA" h5box-hello
    python3 -c 'import h5box_hello; print(h5box_hello.greet("box"))'
    pip3 show h5box-hello 2>/dev/null | grep -E '^(Name|Version):'
    pip3 uninstall -q -y h5box-hello
    python3 -c 'import h5box_hello' 2>&1 | tail -1
  `,
  expected: lines(
    'hello box, from a wheel',
    'Name: h5box-hello',
    'Version: 1.0',
    "ModuleNotFoundError: No module named 'h5box_hello'",
  ),
});

/** A key to press at the REPL, or text to type, then what the terminal shows next. */
export interface ReplStep {
  type?: string;
  key?: 'Enter' | 'ArrowUp' | 'ArrowLeft' | 'Control+C' | 'Control+D';
  expect?: RegExp;
}

/**
 * What a key sends to the REPL: arrows as in application cursor mode, which
 * the REPL turns on (xterm.js sends the same).
 */
export const REPL_KEYS: Record<NonNullable<ReplStep['key']>, string> = {
  Enter: '\r',
  ArrowUp: '\x1bOA',
  ArrowLeft: '\x1bOD',
  'Control+C': '\x03',
  'Control+D': '\x04',
};

/**
 * The interactive REPL on a terminal: prompt, multi-line input, history, line
 * editing, ^C at the prompt, during time.sleep() and input(), ^D. What it
 * expects never appears in what is typed (the REPL echoes and colours it).
 */
export const PY_REPL_STEPS: ReplStep[] = [
  { expect: />>> / },
  { type: 'print(6 * 7)', key: 'Enter', expect: /42/ },
  { expect: />>> / },
  { key: 'ArrowUp' },
  { key: 'Enter', expect: /42/ },
  { expect: />>> / },
  { type: 'for i in range(3):', key: 'Enter', expect: /\.\.\. / },
  { type: 'print("n" + str(i * 11))', key: 'Enter' },
  { key: 'Enter', expect: /n22/ },
  { expect: />>> / },
  { type: 'print(2 ** 1)', key: 'ArrowLeft' },
  { type: '0', key: 'Enter', expect: /1024/ },
  { expect: />>> / },
  { type: 'x = 1', key: 'Control+C', expect: /KeyboardInterrupt/ },
  { expect: />>> / },
  { type: 'import time; time.sleep(30)', key: 'Enter' },
  { key: 'Control+C', expect: /KeyboardInterrupt/ },
  { expect: />>> / },
  { type: 'input("na" + "me? ")', key: 'Enter', expect: /name\? / },
  { key: 'Control+C', expect: /KeyboardInterrupt/ },
  { expect: />>> / },
  { key: 'Control+D' },
];

/**
 * ^C in a loop that makes no system calls: the signal reaches the thread
 * through the loop-header checks that tools/prepare-wasm.mjs adds.
 */
export const PY_REPL_BUSY_LOOP: ReplStep[] = [
  { expect: />>> / },
  { type: 'while True: pass', key: 'Enter' },
  { key: 'Enter' },
  { key: 'Control+C', expect: /KeyboardInterrupt/ },
  { expect: />>> / },
  { key: 'Control+D' },
];
