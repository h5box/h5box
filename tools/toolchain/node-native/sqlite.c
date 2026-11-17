/*
 * SQLite under the sqlite binding of h5box's Node.js runtime (node:sqlite), a
 * part of the runtime's native library (native.c; used by
 * src/nodejs/bindings/sqlite.ts). The binding is a port of Node's
 * node_sqlite.cc and calls most of SQLite's API directly (the exports the
 * build script lists); this file holds what plain numbers cannot express:
 * the callbacks SQLite makes (user functions, aggregates and window
 * functions, the authorizer, tracing, changeset filters and conflicts,
 * virtual tables), which go to the runtime's imports (sqcb_*) with the id
 * the runtime gave the registration, and the variadic sqlite3_db_config.
 *
 * Files are SQLite's own unix VFS (os_unix.c): its system calls reach the
 * box's kernel through the runtime (bindings/native.ts), so a database is
 * locked with the same fcntl byte-range locks as the box's other SQLite
 * users (Python's sqlite3, the sqlite3 program). Shared memory between
 * processes does not exist in the box, so the default VFS, "unix-noshm",
 * is the unix VFS with the shared-memory methods taken out of its files:
 * SQLite then uses WAL only under locking_mode=EXCLUSIVE and otherwise
 * reports the journal mode it keeps using, as on any VFS without shared
 * memory (SQLITE_EXTRA_INIT registers it).
 */

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

/* As the library is built (build-node-native.sh): the session extension's declarations. */
#define SQLITE_ENABLE_SESSION
#define SQLITE_ENABLE_PREUPDATE_HOOK
#include "sqlite3.h"

#include "native.h"

/* A function of the runtime that SQLite's callbacks call (module "env"). */
#define IMPORT(name) __attribute__((import_module("env"), import_name(#name)))

#define ID(p) ((int32_t)(intptr_t)(p))
#define PTR(id) ((void *)(intptr_t)(id))

IMPORT(sqcb_func) void cb_func(int32_t id, sqlite3_context *ctx, int argc, sqlite3_value **argv);
IMPORT(sqcb_step) void cb_step(int32_t id, sqlite3_context *ctx, int argc, sqlite3_value **argv, int inverse);
IMPORT(sqcb_final) void cb_final(int32_t id, sqlite3_context *ctx, int final);
IMPORT(sqcb_destroy) void cb_destroy(int32_t id);
IMPORT(sqcb_authorize)
int cb_authorize(int32_t id, int action, const char *p1, const char *p2, const char *p3, const char *p4);
IMPORT(sqcb_trace) void cb_trace(int32_t id, sqlite3_stmt *stmt, double ns);
IMPORT(sqcb_filter) int cb_filter(int32_t id, const char *table);
IMPORT(sqcb_conflict) int cb_conflict(int32_t id, int type);
/* Virtual tables: the cursor is the runtime's key for its iterator. */
IMPORT(sqcb_vt_filter)
int cb_vt_filter(int32_t id, void *cursor, int argc, sqlite3_value **argv, const int *params);
IMPORT(sqcb_vt_next) int cb_vt_next(int32_t id, void *cursor);
IMPORT(sqcb_vt_column) int cb_vt_column(int32_t id, void *cursor, sqlite3_context *ctx, int index);
IMPORT(sqcb_vt_close) void cb_vt_close(int32_t id, void *cursor);

/* --- the default VFS: unix without shared memory ----------------------------------------- */

static sqlite3_vfs noshm;
static sqlite3_vfs *unix_vfs;
/* The unix VFS's method tables seen so far (posix, nolock), each with its copy minus shared memory. */
static struct {
  const sqlite3_io_methods *from;
  sqlite3_io_methods to;
} methods[4];

static int noshm_open(sqlite3_vfs *vfs, sqlite3_filename name, sqlite3_file *file, int flags, int *out) {
  (void)vfs;
  int rc = unix_vfs->xOpen(unix_vfs, name, file, flags, out);
  if (!file->pMethods) return rc;
  for (size_t i = 0; i < sizeof methods / sizeof methods[0]; i++) {
    if (!methods[i].from) {
      methods[i].from = file->pMethods;
      methods[i].to = *file->pMethods;
      methods[i].to.xShmMap = 0;
      methods[i].to.xShmLock = 0;
      methods[i].to.xShmBarrier = 0;
      methods[i].to.xShmUnmap = 0;
    }
    if (methods[i].from == file->pMethods) {
      file->pMethods = &methods[i].to;
      return rc;
    }
  }
  return rc;
}

/* SQLITE_EXTRA_INIT: the end of sqlite3_initialize(). */
int sq_init(const char *unused) {
  (void)unused;
  if (unix_vfs) return SQLITE_OK;
  unix_vfs = sqlite3_vfs_find("unix");
  if (!unix_vfs) return SQLITE_ERROR;
  noshm = *unix_vfs;
  noshm.zName = "unix-noshm";
  noshm.xOpen = noshm_open;
  noshm.pNext = 0;
  return sqlite3_vfs_register(&noshm, 1);
}

/* --- connections -------------------------------------------------------------------------- */

/*
 * Whether the main database file says it is in WAL mode (header bytes 18 and
 * 19 are 2). Without shared memory SQLite opens such a database only in
 * exclusive locking mode, which the binding then sets before first access.
 */
EXPORT(sq_wal_file) int sq_wal_file(sqlite3 *db) {
  sqlite3_file *f = 0;
  unsigned char h[2];
  if (sqlite3_file_control(db, "main", SQLITE_FCNTL_FILE_POINTER, &f) != SQLITE_OK || !f || !f->pMethods) return 0;
  if (f->pMethods->xRead(f, h, 2, 18) != SQLITE_OK) return 0;
  return h[0] == 2 || h[1] == 2;
}

/* sqlite3_db_config for the options that take an int and report the setting (out may be 0). */
EXPORT(sq_db_config) int sq_db_config(sqlite3 *db, int op, int value, int *out) {
  return sqlite3_db_config(db, op, value, out);
}

static int authorize(void *id, int action, const char *p1, const char *p2, const char *p3, const char *p4) {
  return cb_authorize(ID(id), action, p1, p2, p3, p4);
}

/* Installs the authorizer with the runtime's id, or removes it (id 0). */
EXPORT(sq_set_authorizer) int sq_set_authorizer(sqlite3 *db, int32_t id) {
  return id ? sqlite3_set_authorizer(db, authorize, PTR(id)) : sqlite3_set_authorizer(db, 0, 0);
}

static int trace(unsigned type, void *id, void *p, void *x) {
  if (type == SQLITE_TRACE_PROFILE) cb_trace(ID(id), p, (double)*(sqlite3_int64 *)x);
  return 0;
}

/* Profiles statements for the runtime's id (the sqlite.db.query channel), or stops (id 0). */
EXPORT(sq_trace) int sq_trace(sqlite3 *db, int32_t id) {
  return id ? sqlite3_trace_v2(db, SQLITE_TRACE_PROFILE, trace, PTR(id)) : sqlite3_trace_v2(db, 0, 0, 0);
}

/* --- statements ---------------------------------------------------------------------------- */

/* Binds text or a blob in the library's memory (native_alloc), which SQLite then owns and frees. */
EXPORT(sq_bind_text) int sq_bind_text(sqlite3_stmt *stmt, int i, char *p, int n) {
  return sqlite3_bind_text64(stmt, i, p, (sqlite3_uint64)n, free, SQLITE_UTF8);
}
EXPORT(sq_bind_blob) int sq_bind_blob(sqlite3_stmt *stmt, int i, void *p, int n) {
  return sqlite3_bind_blob64(stmt, i, p, (sqlite3_uint64)n, free);
}

/* The result of a function as text or a blob that SQLite copies. */
EXPORT(sq_result_text) void sq_result_text(sqlite3_context *ctx, const char *p, int n) {
  sqlite3_result_text(ctx, p, n, SQLITE_TRANSIENT);
}
EXPORT(sq_result_blob) void sq_result_blob(sqlite3_context *ctx, const void *p, int n) {
  sqlite3_result_blob(ctx, p, n, SQLITE_TRANSIENT);
}

/* --- functions, aggregates and window functions --------------------------------------------- */

static void func(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
  cb_func(ID(sqlite3_user_data(ctx)), ctx, argc, argv);
}
static void step(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
  cb_step(ID(sqlite3_user_data(ctx)), ctx, argc, argv, 0);
}
static void inverse(sqlite3_context *ctx, int argc, sqlite3_value **argv) {
  cb_step(ID(sqlite3_user_data(ctx)), ctx, argc, argv, 1);
}
static void final(sqlite3_context *ctx) { cb_final(ID(sqlite3_user_data(ctx)), ctx, 1); }
static void value(sqlite3_context *ctx) { cb_final(ID(sqlite3_user_data(ctx)), ctx, 0); }
static void destroy(void *id) { cb_destroy(ID(id)); }

EXPORT(sq_create_function)
int sq_create_function(sqlite3 *db, const char *name, int argc, int flags, int32_t id) {
  return sqlite3_create_function_v2(db, name, argc, flags, PTR(id), func, 0, 0, destroy);
}

/* An aggregate; with `window`, also the window function's xValue and xInverse. */
EXPORT(sq_create_aggregate)
int sq_create_aggregate(sqlite3 *db, const char *name, int argc, int flags, int32_t id, int window) {
  return sqlite3_create_window_function(db, name, argc, flags, PTR(id), step, final, window ? value : 0,
                                        window ? inverse : 0, destroy);
}

/* --- changesets ---------------------------------------------------------------------------- */

static int filter(void *id, const char *table) { return cb_filter(ID(id), table); }
static int conflict(void *id, int type, sqlite3_changeset_iter *iter) {
  (void)iter;
  return cb_conflict(ID(id), type);
}

EXPORT(sq_changeset_apply) int sq_changeset_apply(sqlite3 *db, int n, void *changeset, int32_t id, int filtered) {
  return sqlite3changeset_apply(db, n, changeset, filtered ? filter : 0, conflict, PTR(id));
}

/* --- virtual tables (node_sqlite.cc's VirtualTableModule) ---------------------------------- */

typedef struct {
  sqlite3_module def;
  int32_t id;
  char *schema;
  int columns;
  int nhidden;
  int *hidden;    /* the hidden columns (rows()'s parameters), in order */
  int *visible;   /* each column's index in a row array; -1 for hidden ones */
  int direct_only;
} vt_module;

typedef struct {
  sqlite3_vtab base;
  vt_module *module;
} vt_table;

typedef struct {
  sqlite3_vtab_cursor base;
  vt_module *module;
  sqlite3_value **hidden; /* by column: what each hidden column was constrained to */
  sqlite3_int64 rowid;
  int done;
} vt_cursor;

static int vt_create(sqlite3 *db, void *aux, int argc, const char *const *argv, sqlite3_vtab **out, char **err) {
  (void)argc;
  (void)argv;
  vt_module *m = aux;
  int rc = sqlite3_declare_vtab(db, m->schema);
  if (rc != SQLITE_OK) {
    *err = sqlite3_mprintf("%s", sqlite3_errmsg(db));
    return rc;
  }
  if (m->direct_only) sqlite3_vtab_config(db, SQLITE_VTAB_DIRECTONLY);
  vt_table *t = calloc(1, sizeof *t);
  if (!t) return SQLITE_NOMEM;
  t->module = m;
  *out = &t->base;
  return SQLITE_OK;
}

/* Each hidden column takes a usable equality constraint as rows()'s argument; idxStr lists which, in argv order. */
static int vt_best_index(sqlite3_vtab *vtab, sqlite3_index_info *info) {
  vt_module *m = ((vt_table *)vtab)->module;
  int args = 0;
  sqlite3_str *list = sqlite3_str_new(0);
  for (int h = 0; h < m->nhidden; h++) {
    int col = m->hidden[h], before = args;
    for (int i = 0; i < info->nConstraint; i++) {
      if (info->aConstraint[i].iColumn == col && info->aConstraint[i].usable &&
          info->aConstraint[i].op == SQLITE_INDEX_CONSTRAINT_EQ) {
        info->aConstraintUsage[i].argvIndex = ++args;
        info->aConstraintUsage[i].omit = 1;
        sqlite3_str_appendf(list, sqlite3_str_length(list) ? ",%d" : "%d", h);
        break;
      }
    }
    if (args == before) {
      for (int i = 0; i < info->nConstraint; i++) {
        if (info->aConstraint[i].iColumn == col && info->aConstraint[i].op == SQLITE_INDEX_CONSTRAINT_EQ) {
          sqlite3_free(sqlite3_str_finish(list));
          return SQLITE_CONSTRAINT;
        }
      }
    }
  }
  int len = sqlite3_str_length(list);
  char *s = sqlite3_str_finish(list);
  if (len) {
    if (!s) return SQLITE_NOMEM;
    info->idxStr = s;
    info->needToFreeIdxStr = 1;
  } else {
    sqlite3_free(s);
  }
  info->idxNum = args;
  double rows = 1000.0;
  for (int i = 0; i < args; i++) rows /= 10.0;
  if (rows < 1.0) rows = 1.0;
  info->estimatedRows = (sqlite3_int64)rows;
  info->estimatedCost = rows;
  return SQLITE_OK;
}

static int vt_disconnect(sqlite3_vtab *vtab) {
  free(vtab);
  return SQLITE_OK;
}

static int vt_open(sqlite3_vtab *vtab, sqlite3_vtab_cursor **out) {
  vt_module *m = ((vt_table *)vtab)->module;
  vt_cursor *c = calloc(1, sizeof *c);
  if (!c) return SQLITE_NOMEM;
  c->hidden = calloc(m->columns ? m->columns : 1, sizeof *c->hidden);
  if (!c->hidden) {
    free(c);
    return SQLITE_NOMEM;
  }
  c->module = m;
  c->done = 1;
  *out = &c->base;
  return SQLITE_OK;
}

static void vt_release(vt_cursor *c) {
  for (int i = 0; i < c->module->columns; i++) {
    sqlite3_value_free(c->hidden[i]);
    c->hidden[i] = 0;
  }
}

static int vt_close(sqlite3_vtab_cursor *cursor) {
  vt_cursor *c = (vt_cursor *)cursor;
  cb_vt_close(c->module->id, c);
  vt_release(c);
  free(c->hidden);
  free(c);
  return SQLITE_OK;
}

/* The runtime's sqcb_vt_next: < 0 at the end, 0 with a row, else an error code. */
static int vt_next(sqlite3_vtab_cursor *cursor) {
  vt_cursor *c = (vt_cursor *)cursor;
  int rc = cb_vt_next(c->module->id, c);
  if (rc > 0) return rc;
  c->done = rc < 0;
  if (!c->done) c->rowid++;
  return SQLITE_OK;
}

static int vt_filter(sqlite3_vtab_cursor *cursor, int num, const char *str, int argc, sqlite3_value **argv) {
  (void)num;
  vt_cursor *c = (vt_cursor *)cursor;
  vt_module *m = c->module;
  vt_release(c);
  c->rowid = 0;
  c->done = 0;
  int params[argc > 0 ? argc : 1];
  const char *p = str;
  int n = 0;
  for (; n < argc && p && *p; n++) {
    char *end;
    long h = strtol(p, &end, 10);
    if (end == p || h < 0 || h >= m->nhidden) return SQLITE_ERROR;
    params[n] = (int)h;
    p = *end == ',' ? end + 1 : end;
    c->hidden[m->hidden[h]] = sqlite3_value_dup(argv[n]);
    if (!c->hidden[m->hidden[h]]) return SQLITE_NOMEM;
  }
  int rc = cb_vt_filter(m->id, c, n, argv, params);
  return rc != SQLITE_OK ? rc : vt_next(cursor);
}

static int vt_eof(sqlite3_vtab_cursor *cursor) { return ((vt_cursor *)cursor)->done; }

/* The message SQLite reports when the runtime's rows break the iteration protocol. */
EXPORT(sq_vt_error) void sq_vt_error(sqlite3_vtab_cursor *cursor, const char *message) {
  sqlite3_vtab *t = cursor->pVtab;
  sqlite3_free(t->zErrMsg);
  t->zErrMsg = sqlite3_mprintf("%s", message);
}

static int vt_column(sqlite3_vtab_cursor *cursor, sqlite3_context *ctx, int i) {
  vt_cursor *c = (vt_cursor *)cursor;
  vt_module *m = c->module;
  if (i < 0 || i >= m->columns) {
    sqlite3_result_null(ctx);
    return SQLITE_OK;
  }
  if (m->visible[i] < 0) {
    if (c->hidden[i]) sqlite3_result_value(ctx, c->hidden[i]);
    else sqlite3_result_null(ctx);
    return SQLITE_OK;
  }
  return cb_vt_column(m->id, c, ctx, m->visible[i]);
}

static int vt_rowid(sqlite3_vtab_cursor *cursor, sqlite3_int64 *rowid) {
  *rowid = ((vt_cursor *)cursor)->rowid;
  return SQLITE_OK;
}

static void vt_destroy_module(void *aux) {
  vt_module *m = aux;
  cb_destroy(m->id);
  free(m->schema);
  free(m->hidden);
  free(m->visible);
  free(m);
}

/* A module whose rows come from the runtime's id; `hidden` lists the hidden columns. */
EXPORT(sq_create_module)
int sq_create_module(sqlite3 *db, const char *name, int32_t id, const char *schema, int columns, const int *hidden,
                     int nhidden, int direct_only) {
  vt_module *m = calloc(1, sizeof *m);
  if (m) {
    m->schema = strdup(schema);
    m->hidden = malloc((nhidden ? nhidden : 1) * sizeof *m->hidden);
    m->visible = malloc(columns * sizeof *m->visible);
  }
  if (!m || !m->schema || !m->hidden || !m->visible) {
    if (m) {
      free(m->schema);
      free(m->hidden);
      free(m->visible);
      free(m);
    }
    return SQLITE_NOMEM;
  }
  m->id = id;
  m->columns = columns;
  m->nhidden = nhidden;
  m->direct_only = direct_only;
  memcpy(m->hidden, hidden, nhidden * sizeof *m->hidden);
  for (int i = 0; i < columns; i++) m->visible[i] = 0;
  for (int h = 0; h < nhidden; h++) m->visible[hidden[h]] = -1;
  for (int i = 0, v = 0; i < columns; i++) {
    if (m->visible[i] == 0) m->visible[i] = v++;
  }
  m->def.iVersion = 1;
  m->def.xCreate = vt_create;
  m->def.xConnect = vt_create;
  m->def.xBestIndex = vt_best_index;
  m->def.xDisconnect = vt_disconnect;
  m->def.xDestroy = vt_disconnect;
  m->def.xOpen = vt_open;
  m->def.xClose = vt_close;
  m->def.xFilter = vt_filter;
  m->def.xNext = vt_next;
  m->def.xEof = vt_eof;
  m->def.xColumn = vt_column;
  m->def.xRowid = vt_rowid;
  return sqlite3_create_module_v2(db, name, &m->def, m, vt_destroy_module);
}
