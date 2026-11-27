// node:sqlite cases that run under Node (nodejs-sqlite.test.ts) and in Chromium
// (tests/e2e/steps/61-node-sqlite.mjs): scripts with the exact output they
// print (a database file; threads of one process locking each other out; WAL
// as a box has it, no memory shared between processes), and node:sqlite,
// Python's sqlite3 and the sqlite3 program writing one database. The interop
// script ran first on Linux (native Node, python3 and sqlite3) and printed
// the same.

export interface NodeCase {
  name: string;
  /** A CommonJS script for `node`, run in /tmp/sq. */
  script: string;
  expected: string;
  /** Why the browser runs this representative case (with docs/testing.md record where applicable). */
  browser?: string;
}

const lines = (...l: string[]): string => [...l, ''].join('\n');

export const NODE_CASES: NodeCase[] = [
  {
    name: 'a database file: types, parameters, statements, transactions, functions, aggregates, errors',
    script: String.raw`
const { DatabaseSync, constants } = require('node:sqlite');
const fs = require('fs');
fs.rmSync('/tmp/sq/a.db', { force: true });
const db = new DatabaseSync('/tmp/sq/a.db');
db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, txt TEXT, r REAL, b BLOB, big INTEGER)');
const ins = db.prepare('INSERT INTO t (txt, r, b, big) VALUES (:txt, $r, @b, ?)');
console.log(JSON.stringify(ins.run({ txt: 'héllo', r: 1.5, b: new Uint8Array([1, 2, 3]) }, 2n ** 62n)));
db.exec('BEGIN');
for (let i = 0; i < 3; i++) ins.run({ txt: 'row' + i, r: i / 2, b: null }, i);
console.log(db.isTransaction);
db.exec('COMMIT');
const all = db.prepare('SELECT id, txt, r, b, big FROM t ORDER BY id');
all.setReadBigInts(true);
const rows = all.all();
console.log(rows.length, rows[0].txt, rows[0].b, rows[0].big, typeof rows[1].big, Object.getPrototypeOf(rows[0]));
console.log([...db.prepare('SELECT txt FROM t WHERE id > ?').iterate(2)].map((r) => r.txt).join());
const arrays = db.prepare('SELECT id, txt FROM t WHERE id = 1', { returnArrays: true });
console.log(JSON.stringify(arrays.get()), JSON.stringify(arrays.columns().map((c) => [c.name, c.table, c.type])));
db.function('twice', (x) => x * 2);
db.aggregate('total', { start: 0, step: (acc, v) => acc + v, inverse: (acc, v) => acc - v });
console.log(db.prepare('SELECT twice(r) AS t FROM t WHERE id = 1').get().t,
  db.prepare('SELECT total(r) AS s FROM t').get().s,
  db.prepare('SELECT group_concat(w) AS w FROM (SELECT total(id) OVER (ORDER BY id ROWS 1 PRECEDING) AS w FROM t)').get().w);
try { db.prepare('INSERT INTO t (id) VALUES (1)').run(); } catch (e) { console.log(e.code, e.errcode, e.errstr, e.message); }
try { db.prepare('SELECT nope FROM t'); } catch (e) { console.log(e.code, e.message); }
try { db.prepare('SELECT big FROM t WHERE id = 1').get(); } catch (e) { console.log(e.code); }
db.setAuthorizer((action) => (action === constants.SQLITE_DELETE ? constants.SQLITE_DENY : constants.SQLITE_OK));
try { db.exec('DELETE FROM t'); } catch (e) { console.log(e.message); }
db.setAuthorizer(null);
const session = db.createSession();
db.prepare('UPDATE t SET txt = ? WHERE id = 2').run('changed');
const changes = session.changeset();
const copy = new DatabaseSync(':memory:');
copy.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, txt TEXT, r REAL, b BLOB, big INTEGER); INSERT INTO t (id, txt) VALUES (2, \'row0\')');
console.log(copy.applyChangeset(changes), copy.prepare('SELECT txt FROM t').get().txt);
const sql = db.createTagStore();
console.log(sql.get` + "`SELECT count(*) AS n FROM t WHERE id > ${1}`" + String.raw`.n, sql.size);
db.createModule('series', { columns: [{ name: 'n', type: 'INTEGER' }, { name: 'upto', type: 'INTEGER', hidden: true }],
  *rows(upto) { for (let i = 1; i <= upto; i++) yield [i]; } });
console.log(db.prepare('SELECT group_concat(n) AS s FROM series(4)').get().s);
db.limits.variableNumber = 2;
try { db.prepare('SELECT ?, ?, ?'); } catch (e) { console.log(e.message); }
console.log(db.location() === '/tmp/sq/a.db', db.serialize().length > 0, process.versions.sqlite);
const mem = new DatabaseSync(':memory:');
mem.deserialize(db.serialize());
console.log(mem.prepare('SELECT count(*) AS n FROM t').get().n);
require('node:sqlite').backup(db, '/tmp/sq/copy.db').then((pages) => {
  db.close();
  const back = new DatabaseSync('/tmp/sq/copy.db', { readOnly: true });
  console.log('backup', pages > 0, back.prepare('SELECT count(*) AS n FROM t').get().n);
});
`,
    expected: lines(
      '{"changes":1,"lastInsertRowid":1}',
      'true',
      '4 héllo Uint8Array(3) [ 1, 2, 3 ] 4611686018427387904n bigint null',
      'row1,row2',
      '[1,"héllo"] [["id","t","INTEGER"],["txt","t","TEXT"]]',
      '3 3 1.0,3.0,5.0,7.0',
      'ERR_SQLITE_ERROR 1555 constraint failed UNIQUE constraint failed: t.id',
      'ERR_SQLITE_ERROR no such column: nope',
      'ERR_OUT_OF_RANGE',
      'not authorized',
      'true changed',
      '3 1',
      '1.0,2.0,3.0,4.0',
      'too many SQL variables',
      'true true 3.54.1',
      '4',
      'backup true 4',
    ),
  },
  {
    name: 'worker threads of one process lock each other out, as threads of native Node do',
    browser: 'Node worker_threads SQLite locking across browser Web Workers (docs/testing.md: Firefox 55-node-workers Atomics/worker contention)',
    script: String.raw`
const { Worker, isMainThread, parentPort } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const file = '/tmp/sq/w.db';
if (isMainThread) {
  require('fs').rmSync(file, { force: true });
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE t(who TEXT); BEGIN IMMEDIATE');
  db.prepare('INSERT INTO t VALUES (?)').run('main');
  const w = new Worker(__filename);
  w.on('message', (m) => {
    console.log('worker:', m);
    if (m === 'busy') {
      db.exec('COMMIT');
      w.postMessage('go');
    } else {
      console.log(db.prepare('SELECT group_concat(who) AS w FROM t').get().w);
      w.terminate();
    }
  });
} else {
  const db = new DatabaseSync(file, { timeout: 100 });
  try {
    db.prepare('INSERT INTO t VALUES (?)').run('worker');
    parentPort.postMessage('not locked out');
  } catch (e) {
    parentPort.postMessage(e.errstr === 'database is locked' ? 'busy' : e.message);
  }
  parentPort.once('message', () => {
    db.prepare('INSERT INTO t VALUES (?)').run('worker');
    parentPort.postMessage('inserted');
  });
}
`,
    expected: lines('worker: busy', 'worker: inserted', 'main,worker'),
  },
  {
    name: 'WAL: the pragma keeps the journal mode; a database already in WAL mode opens with an exclusive lock',
    script: String.raw`
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
for (const f of ['/tmp/sq/r.db', '/tmp/sq/wal.db']) fs.rmSync(f, { force: true });
const db = new DatabaseSync('/tmp/sq/r.db');
console.log(db.prepare('PRAGMA journal_mode = WAL').get().journal_mode);
// WAL without shared memory: in exclusive locking mode, as SQLite allows.
const w = new DatabaseSync('/tmp/sq/wal.db');
w.exec("PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL; CREATE TABLE t(x); INSERT INTO t VALUES ('kept')");
console.log(w.prepare('PRAGMA journal_mode').get().journal_mode);
w.close();
const again = new DatabaseSync('/tmp/sq/wal.db', { timeout: 50 });
console.log(again.prepare('SELECT x FROM t').get().x, again.prepare('PRAGMA main.locking_mode').get().locking_mode);
const other = new DatabaseSync('/tmp/sq/wal.db', { timeout: 50 });
try { other.prepare('SELECT x FROM t').get(); } catch (e) { console.log(e.errstr); }
again.close();
console.log(other.prepare('SELECT x FROM t').get().x);
other.close();
try { new DatabaseSync('/tmp/sq/wal.db', { readOnly: true }); } catch (e) { console.log(e.errcode, e.errstr, /WAL mode read-only: processes in a box share no memory/.test(e.message)); }
`,
    expected: lines(
      'delete',
      'wal',
      'kept exclusive',
      'database is locked',
      'kept',
      '14 unable to open database file true',
    ),
  },
];

/**
 * Node's node:sqlite, Python's sqlite3 and the sqlite3 program on one database
 * file (a POSIX shell script; NODE, PY and SQLITE3 name them, DIR where it
 * works): the three write at once, each insert its own transaction with a busy
 * timeout; then a writer killed in the middle of a transaction leaves a hot
 * journal, which another of them rolls back on its first read.
 */
export const INTEROP_SCRIPT = String.raw`set -e
NODE=${'$'}{NODE:-node}
PY=${'$'}{PY:-python3}
SQLITE3=${'$'}{SQLITE3:-sqlite3}
DIR=${'$'}{DIR:-/tmp/interop}
rm -rf "$DIR"
mkdir -p "$DIR"
cd "$DIR"
cat > node-writer.js <<'EOF'
const { DatabaseSync } = require('node:sqlite');
const [, , file, n] = process.argv;
const db = new DatabaseSync(file, { timeout: 20000 });
const ins = db.prepare("INSERT INTO t(who, i) VALUES ('node', ?)");
for (let i = 0; i < Number(n); i++) {
  db.exec('BEGIN IMMEDIATE');
  ins.run(i);
  db.exec('COMMIT');
}
EOF
cat > py-writer.py <<'EOF'
import sqlite3, sys
db = sqlite3.connect(sys.argv[1], timeout=20, isolation_level=None)
for i in range(int(sys.argv[2])):
    db.execute('BEGIN IMMEDIATE')
    db.execute("INSERT INTO t(who, i) VALUES ('python', ?)", (i,))
    db.execute('COMMIT')
EOF
cat > node-crash.js <<'EOF'
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[2], { timeout: 20000 });
db.exec("PRAGMA cache_size = 2; BEGIN IMMEDIATE; UPDATE t SET who = 'uncommitted', pad = randomblob(200)");
require('fs').writeFileSync(process.argv[3], 'ready');
for (;;);
EOF
cat > py-crash.py <<'EOF'
import sqlite3, sys, time
db = sqlite3.connect(sys.argv[1], timeout=20, isolation_level=None)
db.execute('PRAGMA cache_size = 2')
db.execute('BEGIN IMMEDIATE')
db.execute("UPDATE t SET who = 'uncommitted', pad = randomblob(200)")
open(sys.argv[2], 'w').write('ready')
while True: time.sleep(1)
EOF
CHECK="SELECT count(*), sum(who = 'uncommitted'), (SELECT integrity_check FROM pragma_integrity_check) FROM t"
cat > node-check.js <<EOF
const { DatabaseSync } = require('node:sqlite');
const row = new DatabaseSync(process.argv[2], { timeout: 20000 }).prepare("$CHECK").get();
console.log('node reads ' + Object.values(row).join('|'));
EOF
cat > py-check.py <<EOF
import sqlite3, sys
print('python reads ' + '|'.join(map(str, sqlite3.connect(sys.argv[1], timeout=20).execute("$CHECK").fetchone())))
EOF
seed() {
  rm -f "$1" "$1-journal"
  $SQLITE3 "$1" "CREATE TABLE t(id INTEGER PRIMARY KEY, who TEXT, i INT, pad BLOB);
    WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < $2)
    INSERT INTO t(who, i, pad) SELECT 'seed', i, zeroblob(200) FROM n WHERE $2 > 0"
}
seed c.db 0
i=0
echo '.timeout 20000' > cli.sql
while [ $i -lt 150 ]; do
  echo "BEGIN IMMEDIATE; INSERT INTO t(who, i) VALUES ('sqlite3', $i); COMMIT;" >> cli.sql
  i=$((i + 1))
done
$NODE node-writer.js c.db 150 &
n=$!
$PY py-writer.py c.db 150 &
p=$!
$SQLITE3 c.db < cli.sql &
s=$!
wait $n
wait $p
wait $s
echo "concurrent: $($SQLITE3 c.db "SELECT group_concat(who || ' ' || n, ', ') FROM (SELECT who, count(*) n FROM t GROUP BY who ORDER BY who)"), $($SQLITE3 c.db 'PRAGMA integrity_check')"
for pair in "python node" "node python" "node sqlite3"; do
  set -- $pair
  seed h.db 300
  rm -f ready
  if [ "$1" = python ]; then $PY py-crash.py h.db ready & else $NODE node-crash.js h.db ready & fi
  w=$!
  while [ ! -f ready ]; do sleep 0.1; done
  kill -9 $w
  wait $w 2>/dev/null || true
  test -s h.db-journal && echo "$1 killed: hot journal left"
  case $2 in
    node) $NODE node-check.js h.db ;;
    python) $PY py-check.py h.db ;;
    *) echo "sqlite3 reads $($SQLITE3 -cmd '.timeout 20000' h.db "$CHECK")" ;;
  esac
  test -e h.db-journal || echo "journal rolled back and removed"
done
`;

export const INTEROP_EXPECTED = lines(
  'concurrent: node 150, python 150, sqlite3 150, ok',
  'python killed: hot journal left',
  'node reads 300|0|ok',
  'journal rolled back and removed',
  'node killed: hot journal left',
  'python reads 300|0|ok',
  'journal rolled back and removed',
  'node killed: hot journal left',
  'sqlite3 reads 300|0|ok',
  'journal rolled back and removed',
);

/**
 * WAL across processes. Python's sqlite3, the sqlite3 program and node:sqlite
 * use the same default VFS without shared memory (tools/toolchain/
 * sqlite-noshm.c): asked for WAL, each keeps the rollback journal, so they
 * write at once and nothing is lost; WAL under exclusive locking gives one
 * of them the file at a time (the others: database is locked; read-only: an
 * error that says why); asked for the unix VFS with shared memory by name, a
 * second process is told the database is locked. Python's mmap module, and
 * the kernel's rule behind it (src/kernel/mm.ts): read-write in one process,
 * read-only in several; a writable mapping next to another process's is
 * refused (ENODEV) instead of silently being a copy.
 */
export const SHARING_SCRIPT = String.raw`set -e
NODE=${'$'}{NODE:-node}
PY=${'$'}{PY:-python3}
SQLITE3=${'$'}{SQLITE3:-sqlite3}
DIR=${'$'}{DIR:-/tmp/sharing}
rm -rf "$DIR"
mkdir -p "$DIR"
cd "$DIR"
cat > hold.py <<'EOF'
import sqlite3, subprocess, sys
run = lambda *a: subprocess.run(a, capture_output=True, text=True)
db = sqlite3.connect('w.db', isolation_level=None)
print('python asks for WAL:', db.execute('PRAGMA journal_mode=WAL').fetchone()[0])
db.execute('CREATE TABLE t(x)')
db.execute("INSERT INTO t VALUES ('python 1')")
r = run(sys.argv[1], 'w.db', "PRAGMA journal_mode=WAL; INSERT INTO t VALUES ('sqlite3 2')")
print('sqlite3 meanwhile asks for WAL:', r.stdout.strip(), r.stderr.strip() or 'and inserts')
r = run(sys.argv[2], '-e', "const db = new (require('node:sqlite').DatabaseSync)('w.db'); console.log(db.prepare('PRAGMA journal_mode=WAL').get().journal_mode); db.exec(\"INSERT INTO t VALUES ('node 3')\")")
print('node meanwhile asks for WAL:', r.stdout.strip(), r.stderr.strip() or 'and inserts')
db.execute("INSERT INTO t VALUES ('python 4')")
print('python sees:', db.execute("SELECT group_concat(x, ', ') FROM t").fetchone()[0])
db.close()
EOF
$PY hold.py "$(command -v $SQLITE3)" "$(command -v $NODE)"
echo "no -wal or -shm: $(ls w.db-wal w.db-shm 2>/dev/null | wc -l)"
echo "sqlite3 in exclusive locking:" $($SQLITE3 w.db "PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=WAL; INSERT INTO t VALUES ('sqlite3 wal')")
cat > wal.py <<'EOF'
import sqlite3, subprocess, sys
run = lambda *a: subprocess.run(a, capture_output=True, text=True)
locked = lambda r: 'database is locked' if 'database is locked' in r.stderr else r.stderr
db = sqlite3.connect('w.db', isolation_level=None)
print('python opens it:', db.execute('PRAGMA journal_mode').fetchone()[0], db.execute('PRAGMA main.locking_mode').fetchone()[0], db.execute('SELECT count(*) FROM t').fetchone()[0])
print('sqlite3 meanwhile:', locked(run(sys.argv[1], 'w.db', 'SELECT count(*) FROM t')))
print('node meanwhile:', run(sys.argv[2], '-e', "try { new (require('node:sqlite').DatabaseSync)('w.db').prepare('SELECT 1').get() } catch (e) { console.log(e.errstr) }").stdout.strip())
db.execute("INSERT INTO t VALUES ('python wal')")
db.close()
try:
    sqlite3.connect('file:w.db?mode=ro', uri=True).execute('SELECT 1')
except sqlite3.OperationalError as e:
    print('python read-only:', str(e)[-45:])
EOF
$PY wal.py "$(command -v $SQLITE3)" "$(command -v $NODE)"
echo "afterwards:" $($SQLITE3 w.db "INSERT INTO t VALUES ('sqlite3 after'); SELECT count(*) FROM t; PRAGMA integrity_check")
cat > shm.py <<'EOF'
import sqlite3, subprocess, sys
db = sqlite3.connect('file:v.db?vfs=unix', uri=True, isolation_level=None)
print('python with the unix VFS by name:', db.execute('PRAGMA journal_mode=WAL').fetchone()[0])
db.execute('CREATE TABLE t(x)')
db.execute("INSERT INTO t VALUES ('python 1')")
r = subprocess.run([sys.argv[1], 'file:v.db?vfs=unix', "INSERT INTO t VALUES ('sqlite3 2')"], capture_output=True, text=True)
print('sqlite3 with it meanwhile:', 'database is locked' if 'database is locked' in r.stderr else r.stderr)
db.execute("INSERT INTO t VALUES ('python 3')")
db.close()
EOF
$PY shm.py "$(command -v $SQLITE3)"
echo "afterwards:" $($SQLITE3 v.db "SELECT group_concat(x, ', ') FROM t; PRAGMA integrity_check")
cat > maps.py <<'EOF'
import mmap, subprocess, sys
run = lambda code: subprocess.run([sys.executable, '-c', code], capture_output=True, text=True).stdout.strip()
writer = 'import mmap\nf = open("data.bin", "r+b")\ntry:\n    print(mmap.mmap(f.fileno(), 0)[:5])\nexcept OSError as e:\n    print(e.errno, e.strerror)'
reader = 'import mmap; f = open("data.bin", "rb"); print(mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ)[:5])'
with open('data.bin', 'wb') as f:
    f.write(b'.' * 8192)
with open('data.bin', 'r+b') as f:
    m = mmap.mmap(f.fileno(), 0)
    m[0:5] = b'hello'
    m.flush()
    print('mmap: writable here, writable elsewhere:', run(writer))
    m.close()
print('mmap: read-write in one process:', open('data.bin', 'rb').read(5))
with open('data.bin', 'rb') as f:
    m = mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ)
    print('mmap: read-only in three processes:', m[:5], run(reader), run(reader))
    m.close()
print('mmap: writable elsewhere once unmapped:', run(writer))
EOF
$PY maps.py
`;

export const SHARING_EXPECTED = lines(
  'python asks for WAL: delete',
  'sqlite3 meanwhile asks for WAL: delete and inserts',
  'node meanwhile asks for WAL: delete and inserts',
  'python sees: python 1, sqlite3 2, node 3, python 4',
  'no -wal or -shm: 0',
  'sqlite3 in exclusive locking: exclusive wal',
  'python opens it: wal exclusive 5',
  'sqlite3 meanwhile: database is locked',
  'node meanwhile: database is locked',
  'python read-only: or convert it with PRAGMA journal_mode=DELETE',
  'afterwards: 7 ok',
  'python with the unix VFS by name: wal',
  'sqlite3 with it meanwhile: database is locked',
  'afterwards: python 1, python 3 ok',
  'mmap: writable here, writable elsewhere: 19 No such device',
  "mmap: read-write in one process: b'hello'",
  "mmap: read-only in three processes: b'hello' b'hello' b'hello'",
  "mmap: writable elsewhere once unmapped: b'hello'",
);

/**
 * Programs that use better-sqlite3 (in a box, its stand-in over node:sqlite),
 * run in a project with the sqlite fixture's packages; each writes in ./data.
 * The expected output is native better-sqlite3's (13.2.0, its linux-x64
 * prebuild): nodejs-sqlite.test.ts checks that too where it can.
 */
export const BETTER_SQLITE3_CASES: NodeCase[] = [
  {
    name: 'better-sqlite3: open options, statements, parameters, transactions, functions, aggregates, virtual tables, errors, serialize, backup',
    script: String.raw`
const Database = require('better-sqlite3');
const fs = require('fs');
fs.rmSync('data', { recursive: true, force: true });
fs.mkdirSync('data');
const log = [];
const db = new Database('data/cats.db', { verbose: (sql) => log.push(sql) });
console.log(db.pragma('journal_mode', { simple: true }), db.pragma('cache_size', { simple: true }), db.pragma('foreign_keys', { simple: true }), db.name, db.open, db.readonly, db.memory);
db.exec('CREATE TABLE cats (id INTEGER PRIMARY KEY, name TEXT NOT NULL, age INT, data BLOB); CREATE TABLE toys (cat INT REFERENCES cats(id), toy TEXT)');
const ins = db.prepare('INSERT INTO cats (name, age, data) VALUES (@name, @age, ?)');
console.log(ins.reader, ins.readonly, ins.source);
const many = db.transaction((cats) => {
  for (const c of cats) ins.run(c, Buffer.from(c.name));
  return db.inTransaction;
});
console.log(many([{ name: 'Joey', age: 2 }, { name: 'Sally', age: 4 }, { name: 'Junior', age: 1 }]), db.inTransaction);
console.log(ins.run({ name: 'Tom', age: 9 }, null));
console.log(db.prepare('SELECT * FROM cats WHERE age > ? ORDER BY id').all(1));
console.log(db.prepare('SELECT name FROM cats ORDER BY id').pluck().all());
console.log(db.prepare('SELECT id, name FROM cats ORDER BY id').raw().get());
console.log(db.prepare('SELECT c.name, t.toy FROM cats c LEFT JOIN toys t ON t.cat = c.id WHERE c.id = 1').expand().get());
console.log(db.prepare('SELECT name FROM cats WHERE id = $id').get({ id: 2 }), db.prepare('SELECT ? + ? AS s').get(1, 2));
for (const row of db.prepare('SELECT id, name FROM cats WHERE id < 3 ORDER BY id').iterate()) console.log('iterate', row);
console.log(db.prepare('SELECT id, name AS n FROM cats').columns().map((c) => [c.name, c.column, c.table, c.type]));
const big = db.prepare('SELECT 9007199254740993 AS big, 1.5 AS f');
console.log(big.safeIntegers().get(), big.safeIntegers(false).get().big);
db.defaultSafeIntegers(true);
console.log(typeof db.prepare('SELECT 1 AS one').get().one, db.prepare('SELECT ? AS b').get(2n ** 63n - 1n));
db.defaultSafeIntegers(false);
db.function('add2', { deterministic: true }, (a, b) => a + b);
db.function('count_args', { varargs: true }, (...args) => args.length);
db.aggregate('addAll', { start: 0, step: (t, v) => t + v });
db.aggregate('win', { start: () => [], step: (a, v) => { a.push(v); }, inverse: (a) => { a.shift(); }, result: (a) => a.join('+') });
console.log(db.prepare('SELECT add2(1, 2) AS r, count_args(1, 2, 3) AS n, (SELECT addAll(age) FROM cats) AS t').get());
console.log(db.prepare('SELECT win(id) OVER (ORDER BY id ROWS 1 PRECEDING) AS w FROM cats').pluck().all());
db.table('numbers', { columns: ['n'], *rows() { for (let n = 1; n <= 3; n++) yield { n }; } });
console.log(db.prepare('SELECT sum(n) FROM numbers').pluck().get());
const nested = db.transaction(() => {
  ins.run({ name: 'Outer', age: 1 }, null);
  try {
    db.transaction(() => {
      ins.run({ name: 'Inner', age: 1 }, null);
      throw new Error('rollback inner');
    })();
  } catch (e) {
    console.log('caught', e.message);
  }
});
nested.immediate();
console.log(db.prepare("SELECT group_concat(name) FROM cats WHERE name IN ('Outer', 'Inner')").pluck().get());
for (const [sql, args] of [['INSERT INTO cats (id, name) VALUES (1, ?)', ['x']], ['INSERT INTO toys VALUES (99, ?)', ['ball']], ['SELECT nope FROM cats', []], ['SELECT 1; SELECT 2', []], ['SELECT ?', [{}]], ['SELECT ?', []], ['SELECT ?1 + ?2', [1, 2]]]) {
  try {
    db.prepare(sql).run(...args);
  } catch (e) {
    console.log(e instanceof Database.SqliteError, e.name, e.code, e.message);
  }
}
try { for (const _ of db.prepare('SELECT id FROM cats').iterate()) db.prepare('UPDATE cats SET age = 0').run(); } catch (e) { console.log(e.name, e.message); }
console.log(log.slice(0, 3), log.length > 10);
const copy = new Database(db.serialize());
console.log(copy.prepare('SELECT count(*) FROM cats').pluck().get(), copy.memory);
db.backup('data/backup.db').then(({ totalPages, remainingPages }) => {
  console.log('backup', totalPages > 0, remainingPages);
  db.close();
  const ro = new Database('data/backup.db', { readonly: true, fileMustExist: true });
  console.log(ro.prepare('SELECT count(*) FROM cats').pluck().get(), ro.readonly);
  try { ro.exec('DELETE FROM cats'); } catch (e) { console.log(e.code); }
  try { new Database('data/none.db', { fileMustExist: true }); } catch (e) { console.log(e.code); }
  try { db.prepare('SELECT 1'); } catch (e) { console.log(e.name, e.message); }
});
`,
    expected: String.raw`delete -16000 1 data/cats.db true false false
false false INSERT INTO cats (name, age, data) VALUES (@name, @age, ?)
true false
{ changes: 1, lastInsertRowid: 4 }
[
  { id: 1, name: 'Joey', age: 2, data: <Buffer 4a 6f 65 79> },
  { id: 2, name: 'Sally', age: 4, data: <Buffer 53 61 6c 6c 79> },
  { id: 4, name: 'Tom', age: 9, data: null }
]
[ 'Joey', 'Sally', 'Junior', 'Tom' ]
[ 1, 'Joey' ]
{ cats: { name: 'Joey' }, toys: { toy: null } }
{ name: 'Sally' } { s: 3 }
iterate { id: 1, name: 'Joey' }
iterate { id: 2, name: 'Sally' }
[ [ 'id', 'id', 'cats', 'INTEGER' ], [ 'n', 'name', 'cats', 'TEXT' ] ]
{ big: 9007199254740993n, f: 1.5 } 9007199254740992
bigint { b: 9223372036854775807n }
{ r: 3, n: 3, t: 16 }
[ '1', '1+2', '2+3', '3+4' ]
6
caught rollback inner
Outer
true SqliteError SQLITE_CONSTRAINT_PRIMARYKEY UNIQUE constraint failed: cats.id
true SqliteError SQLITE_CONSTRAINT_FOREIGNKEY FOREIGN KEY constraint failed
true SqliteError SQLITE_ERROR no such column: nope
false RangeError undefined The supplied SQL string contains more than one statement
false RangeError undefined Too few parameter values were provided
false RangeError undefined Too few parameter values were provided
false RangeError undefined Too many parameter values were provided
TypeError This database connection is busy executing a query
[ 'PRAGMA journal_mode', 'PRAGMA cache_size', 'PRAGMA foreign_keys' ] true
5 true
backup true 0
5 true
SQLITE_READONLY
SQLITE_CANTOPEN
TypeError The database connection is not open
`,
  },
  {
    name: 'Drizzle ORM and Kysely on better-sqlite3: schema, inserts, returning, updates, transactions, queries',
    script: String.raw`
const Database = require('better-sqlite3');
const { drizzle } = require('drizzle-orm/better-sqlite3');
const { sqliteTable, text, integer } = require('drizzle-orm/sqlite-core');
const { eq, count } = require('drizzle-orm');
const { Kysely, SqliteDialect } = require('kysely');
const fs = require('fs');
fs.rmSync('data', { recursive: true, force: true });
fs.mkdirSync('data');
const users = sqliteTable('users', { id: integer('id').primaryKey({ autoIncrement: true }), name: text('name').notNull(), age: integer('age') });
(async () => {
  const sqlite = new Database('data/orm.db');
  sqlite.exec('CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, age INTEGER)');
  const db = drizzle(sqlite);
  db.insert(users).values([{ name: 'Ada', age: 36 }, { name: 'Linus', age: 54 }]).run();
  const inserted = db.insert(users).values({ name: 'Grace', age: 85 }).returning().get();
  db.update(users).set({ age: 37 }).where(eq(users.name, 'Ada')).run();
  console.log('drizzle', JSON.stringify(db.select().from(users).all()), JSON.stringify(inserted));
  db.transaction((tx) => tx.delete(users).where(eq(users.name, 'Linus')).run());
  console.log('drizzle count', db.select({ n: count() }).from(users).get().n);
  const k = new Kysely({ dialect: new SqliteDialect({ database: new Database(':memory:') }) });
  await k.schema.createTable('pets').addColumn('id', 'integer', (c) => c.primaryKey().autoIncrement()).addColumn('name', 'text').addColumn('owner', 'text').execute();
  await k.insertInto('pets').values([{ name: 'Rex', owner: 'Ada' }, { name: 'Tom', owner: 'Grace' }]).execute();
  const rows = await k.selectFrom('pets').select(['id', 'name']).where('owner', '=', 'Grace').execute();
  await k.transaction().execute(async (trx) => trx.updateTable('pets').set({ name: 'Rexy' }).where('name', '=', 'Rex').execute());
  console.log('kysely', JSON.stringify(rows), JSON.stringify(await k.selectFrom('pets').selectAll().orderBy('id').execute()));
  await k.destroy();
})();
`,
    expected: lines(
      'drizzle [{"id":1,"name":"Ada","age":37},{"id":2,"name":"Linus","age":54},{"id":3,"name":"Grace","age":85}] {"id":3,"name":"Grace","age":85}',
      'drizzle count 2',
      'kysely [{"id":2,"name":"Tom"}] [{"id":1,"name":"Rexy","owner":"Ada"},{"id":2,"name":"Tom","owner":"Grace"}]',
    ),
  },
];

/**
 * The files of better-sqlite3's own test suite (its repository's test/, tag
 * v13.2.0) whose every test passes in a box; the others are in
 * docs/node-sqlite.md, with why.
 */
export const BETTER_SQLITE3_SUITE = [
  '00.setup.js', '01.sqlite-error.js', '13.database.prepare.js', '14.database.exec.js', '15.database.explain.js',
  '20.statement.run.js', '21.statement.get.js', '22.statement.all.js', '23.statement.iterate.js', '25.statement.columns.js',
  '26.statement.to-string.js', '30.database.transaction.js', '32.database.function.js', '33.database.aggregate.js',
  '36.database.backup.js', '37.database.serialize.js', '40.bigints.js', '44.worker-threads.js', '45.unsafe-mode.js',
];
