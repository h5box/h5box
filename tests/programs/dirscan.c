// Reading a directory while it changes, with getdents64 and a small buffer
// (no libc batching), checked against Linux (tmpfs and ext4 agree on all of
// these): removing each entry as it is returned removes them all; an entry
// still there is returned exactly once; one removed before the stream gets to
// it is not returned, nor is one added since; a d_off seen earlier still
// leads to the entry after it once earlier entries are gone; rewinding sees
// the directory as it is then.
#include "wali.h"

#define DIR "/tmp/dirscan"
#define N 300
#define ADDED 50

static int times[N + ADDED];

/* DIR/fNNN for entry i. */
static const char *path_of(int i, char *buf) {
  const char *d = DIR "/f";
  int n = 0;
  while (d[n]) { buf[n] = d[n]; n++; }
  buf[n++] = '0' + i / 100;
  buf[n++] = '0' + i / 10 % 10;
  buf[n++] = '0' + i % 10;
  buf[n] = 0;
  return buf;
}

static void make(int i) {
  char p[64];
  int fd = (int)sys_open(path_of(i, p), O_CREAT | O_WRONLY, 0644);
  CHECK(fd >= 0);
  sys_close(fd);
}

static void del_entry(int i) {
  char p[64];
  CHECK(sys_unlink(path_of(i, p)) == 0);
}

/* The entry index of name "fNNN", or -1 for "." and "..". */
static int index_of(const char *name) {
  if (name[0] != 'f') return -1;
  return (name[1] - '0') * 100 + (name[2] - '0') * 10 + (name[3] - '0');
}

/* One getdents64 call into a 256-byte buffer; f(index, d_off) per entry; returns the entries. */
static int batch(int fd, void (*f)(int, i64)) {
  char buf[256];
  i64 n = sys_getdents64(fd, buf, sizeof buf);
  CHECK(n >= 0);
  int k = 0;
  for (i64 pos = 0; pos < n; k++) {
    struct kdirent *d = (struct kdirent *)(buf + pos);
    f(index_of(d->name), d->off);
    pos += d->reclen;
  }
  return k;
}

static void tally(int i, i64 off) {
  (void)off;
  if (i >= 0) times[i]++;
}

static void tally_and_remove(int i, i64 off) {
  (void)off;
  if (i >= 0) {
    times[i]++;
    del_entry(i);
  }
}

/* Entries in the order returned, and their d_off: room for a full listing and one more batch. */
#define ROOM (N + ADDED + 16)
static int order[ROOM];
static i64 offs[ROOM];
static int seen;

static void record(int i, i64 off) {
  if (seen < ROOM) {
    order[seen] = i;
    offs[seen++] = off;
  }
}

static void clear_times(void) {
  for (int i = 0; i < N + ADDED; i++) times[i] = 0;
}

static int open_dir(void) {
  int fd = (int)sys_open(DIR, O_RDONLY | O_DIRECTORY, 0);
  CHECK(fd >= 0);
  return fd;
}

int app_main(int argc, char **argv) {
  (void)argc;
  (void)argv;
  CHECK(sys_mkdir(DIR, 0755) == 0);

  // 1. Remove each entry as it is returned (rm -r): all of them go, the directory can be removed.
  for (int i = 0; i < N; i++) make(i);
  clear_times();
  int fd = open_dir();
  while (batch(fd, tally_and_remove) > 0) {}
  sys_close(fd);
  for (int i = 0; i < N; i++) CHECK(times[i] == 1);
  CHECK(sys_rmdir(DIR) == 0);
  CHECK(sys_mkdir(DIR, 0755) == 0);
  print("remove as returned ok\n");

  // 2. Halfway through, remove entries not returned yet and add new ones.
  for (int i = 0; i < N; i++) make(i);
  clear_times();
  fd = open_dir();
  int got = 0;
  while (got < N / 2) got += batch(fd, tally);
  int removed[N] = {0};
  for (int i = 0, k = 0; i < N && k < ADDED; i++) {
    if (!times[i]) {
      del_entry(i);
      removed[i] = 1;
      k++;
    }
  }
  for (int i = N; i < N + ADDED; i++) make(i);
  while (batch(fd, tally) > 0) {}
  for (int i = 0; i < N; i++) CHECK(times[i] == (removed[i] ? 0 : 1));
  for (int i = N; i < N + ADDED; i++) CHECK(times[i] == 0);
  print("changes while reading ok\n");

  // 3. A d_off seen earlier still leads to the entry after it once earlier entries are gone.
  CHECK(sys_lseek(fd, 0, SEEK_SET) == 0);
  seen = 0;
  while (batch(fd, record) > 0) {}
  CHECK(seen == 2 + N);
  for (int j = 2; j < 22; j++) del_entry(order[j]);
  for (int j = 40; j + 1 < seen; j += 7) {
    CHECK(sys_lseek(fd, offs[j], SEEK_SET) == offs[j]);
    int want = order[j + 1];
    int before = seen;
    CHECK(batch(fd, record) > 0);
    CHECK(order[before] == want);
    seen = before;
  }
  print("seek to d_off ok\n");

  // 4. Rewinding sees the directory as it is now.
  CHECK(sys_lseek(fd, 0, SEEK_SET) == 0);
  clear_times();
  while (batch(fd, tally) > 0) {}
  int now = 0;
  for (int i = 0; i < N + ADDED; i++) now += times[i];
  CHECK(now == N - 20);
  sys_close(fd);
  print("rewind ok\n");

  print("dirscan ok\n");
  return 0;
}
