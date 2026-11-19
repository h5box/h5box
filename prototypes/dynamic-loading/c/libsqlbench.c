// A side module of some weight for measuring what Asyncify costs a library:
// SQLite (the amalgamation, compiled into the module) running an in-memory
// workload. build.sh links the same code three ways: into the main program
// (the static baseline), as a side module through Asyncify, and as a side
// module without it.

#include <stdio.h>
#include <string.h>
#include "sqlite3.h"

static int check(int rc, sqlite3 *db, const char *what) {
  if (rc != SQLITE_OK && rc != SQLITE_DONE && rc != SQLITE_ROW) {
    fprintf(stderr, "sqlbench: %s: %s\n", what, sqlite3_errmsg(db));
    return 1;
  }
  return 0;
}

// Inserts n rows, indexes them, runs a few grouping and sorting queries.
// Returns a checksum of the results (the same whatever the build).
long long sqlbench(int n) {
  sqlite3 *db;
  if (sqlite3_open(":memory:", &db) != SQLITE_OK) return -1;
  sqlite3_exec(db, "PRAGMA journal_mode=OFF; CREATE TABLE t(a INTEGER, b TEXT, c REAL);", 0, 0, 0);
  sqlite3_stmt *ins;
  if (check(sqlite3_prepare_v2(db, "INSERT INTO t VALUES(?,?,?)", -1, &ins, 0), db, "prepare")) return -1;
  sqlite3_exec(db, "BEGIN", 0, 0, 0);
  unsigned x = 12345;
  char buf[32];
  for (int i = 0; i < n; i++) {
    x = x * 1103515245u + 12345u;
    snprintf(buf, sizeof buf, "k%08x", x);
    sqlite3_bind_int(ins, 1, (int)(x % 1000));
    sqlite3_bind_text(ins, 2, buf, -1, SQLITE_TRANSIENT);
    sqlite3_bind_double(ins, 3, (x % 10007) / 7.0);
    if (check(sqlite3_step(ins), db, "insert")) return -1;
    sqlite3_reset(ins);
  }
  sqlite3_finalize(ins);
  sqlite3_exec(db, "COMMIT; CREATE INDEX tb ON t(b);", 0, 0, 0);
  const char *queries[] = {
    "SELECT sum(a), count(*), sum(c) FROM t",
    "SELECT a, count(*), avg(c) FROM t GROUP BY a ORDER BY 2 DESC, 1 LIMIT 20",
    "SELECT b FROM t ORDER BY b LIMIT 50 OFFSET 1000",
    "SELECT count(*) FROM t WHERE b LIKE 'k1%' AND a > 500",
    "SELECT substr(b, 2, 3) AS p, max(c) FROM t GROUP BY p ORDER BY p",
  };
  long long sum = 0;
  for (unsigned q = 0; q < sizeof queries / sizeof *queries; q++) {
    sqlite3_stmt *st;
    if (check(sqlite3_prepare_v2(db, queries[q], -1, &st, 0), db, "query")) return -1;
    while (sqlite3_step(st) == SQLITE_ROW) {
      for (int k = 0; k < sqlite3_column_count(st); k++) {
        const unsigned char *t = sqlite3_column_text(st, k);
        for (; t && *t; t++) sum = sum * 31 + *t;
        sum %= 1000000007;
      }
    }
    sqlite3_finalize(st);
  }
  sqlite3_close(db);
  return sum;
}
