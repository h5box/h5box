// SPDX-License-Identifier: Apache-2.0 OR MIT
/*
 * SQLite as h5box's programs build it (the Node.js runtime's native library,
 * Python, the sqlite3 program): compiled with -DSQLITE_EXTRA_INIT=sq_init,
 * which sqlite3_initialize() calls last, and linked with this file.
 *
 * Processes in a box share no memory (a MAP_SHARED mapping is each
 * process's own copy), so WAL's index in a -shm file cannot work between
 * processes. The default VFS, "unix-noshm", is SQLite's unix VFS with the
 * shared-memory methods taken out of its files: SQLite then keeps a
 * database's journal mode when asked for WAL (PRAGMA journal_mode=WAL
 * reports it), as on any VFS without shared memory, and uses WAL only under
 * locking_mode=EXCLUSIVE, with the index in the connection's own memory.
 * A database that is in WAL mode already (made elsewhere, or so) opens in
 * exclusive locking mode: the connection has the file to itself while it is
 * open, others get SQLITE_BUSY. Read-only, that cannot work (exclusive mode
 * takes a write lock), so such an open fails and says what to do.
 */

#include <stddef.h>

#include "sqlite3.h"

static sqlite3_vfs noshm;
static sqlite3_vfs *unix_vfs;
/* The unix VFS's method tables seen so far (posix, nolock, ...), each with its copy minus shared memory. */
static struct {
  const sqlite3_io_methods *from;
  sqlite3_io_methods to;
} methods[4];

static int noshm_open(sqlite3_vfs *vfs, sqlite3_filename name, sqlite3_file *file, int flags, int *out) {
  (void)vfs;
  int rc = unix_vfs->xOpen(unix_vfs, name, file, flags, out);
  if (!file->pMethods) return rc;
  /* sqlite3_mutex_* exist in a thread-safe SQLite only: build this file with SQLite's SQLITE_THREADSAFE. */
#if !defined(SQLITE_THREADSAFE) || SQLITE_THREADSAFE
  sqlite3_mutex *mutex = sqlite3_mutex_alloc(SQLITE_MUTEX_STATIC_APP1);
  sqlite3_mutex_enter(mutex);
#endif
  for (size_t i = 0; i < sizeof methods / sizeof methods[0]; i++) {
    if (!methods[i].from) {
      methods[i].to = *file->pMethods;
      methods[i].to.xShmMap = 0;
      methods[i].to.xShmLock = 0;
      methods[i].to.xShmBarrier = 0;
      methods[i].to.xShmUnmap = 0;
      methods[i].from = file->pMethods;
    }
    if (methods[i].from == file->pMethods) {
      file->pMethods = &methods[i].to;
      break;
    }
  }
#if !defined(SQLITE_THREADSAFE) || SQLITE_THREADSAFE
  sqlite3_mutex_leave(mutex);
#endif
  return rc;
}

/* Every new connection (an automatic extension): a main database in WAL mode opens in exclusive locking mode. */
static int wal_exclusive(sqlite3 *db, char **error, const void *api) {
  (void)api;
  sqlite3_file *f = 0;
  unsigned char h[2];
  /* The header's read and write versions (bytes 18 and 19) are 2 in WAL mode. */
  if (sqlite3_file_control(db, "main", SQLITE_FCNTL_FILE_POINTER, &f) != SQLITE_OK || !f || !f->pMethods ||
      f->pMethods->xRead(f, h, 2, 18) != SQLITE_OK || (h[0] != 2 && h[1] != 2))
    return SQLITE_OK;
  if (sqlite3_db_readonly(db, "main") == 1) {
    *error = sqlite3_mprintf(
        "unable to open a database in WAL mode read-only: processes in a box share no memory, so SQLite reads it "
        "only with an exclusive lock, which a read-only connection cannot take; open it read-write (it then has the "
        "file to itself while open), or convert it with PRAGMA journal_mode=DELETE");
    return SQLITE_CANTOPEN;
  }
  return sqlite3_exec(db, "PRAGMA main.locking_mode=EXCLUSIVE", 0, 0, error);
}

int sq_init(const char *unused) {
  (void)unused;
  if (!unix_vfs) {
    unix_vfs = sqlite3_vfs_find("unix");
    if (!unix_vfs) return SQLITE_ERROR;
    noshm = *unix_vfs;
    noshm.zName = "unix-noshm";
    noshm.xOpen = noshm_open;
    noshm.pNext = 0;
  }
  /* Every time: sqlite3_shutdown() (the sqlite3 program calls it) forgets automatic extensions, and the next
   * sqlite3_initialize() makes "unix" the default again. */
  int rc = sqlite3_vfs_register(&noshm, 1);
  return rc != SQLITE_OK ? rc : sqlite3_auto_extension((void (*)(void))wal_exclusive);
}
