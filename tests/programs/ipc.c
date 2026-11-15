// System V IPC: message queues, semaphores, shared memory bookkeeping and
// /proc/sysvipc.
#include "wali.h"

struct msgbuf {
  i64 type;
  char text[64];
};

static int contains(const char *hay, const char *needle) {
  usize n = strlen(needle);
  for (; *hay; hay++)
    if (strncmp(hay, needle, n) == 0) return 1;
  return 0;
}

static char file_buf[8192];
static char *slurp(const char *path) {
  int fd = (int)sys_open(path, O_RDONLY, 0);
  CHECK(fd >= 0);
  i64 n = sys_read(fd, file_buf, sizeof file_buf - 1);
  CHECK(n >= 0);
  file_buf[n] = 0;
  sys_close(fd);
  return file_buf;
}

static void reap(int pid) {
  int st = 0;
  CHECK(sys_wait4(pid, &st, 0, NULL) == pid);
  CHECK(WIFEXITED(st) && WEXITSTATUS(st) == 0);
}

static i64 send(int q, i64 type, const char *text) {
  struct msgbuf m;
  m.type = type;
  usize n = strlen(text);
  memcpy(m.text, text, n);
  return sys_msgsnd(q, &m, n, IPC_NOWAIT);
}

static struct msgbuf got;
static i64 recv(int q, i64 type, int flags) {
  memset(&got, 0, sizeof got);
  return sys_msgrcv(q, &got, sizeof got.text - 1, type, flags | IPC_NOWAIT);
}

// --- message queues ---------------------------------------------------------------------

static void test_msg(void) {
  // Keys: create, find again, exclusive creation, missing keys.
  int q = (int)sys_msgget(0x1234, IPC_CREAT | 0600);
  CHECK(q >= 0);
  CHECK(sys_msgget(0x1234, 0) == q);
  CHECK(sys_msgget(0x1234, IPC_CREAT | IPC_EXCL | 0600) == -EEXIST);
  CHECK(sys_msgget(0x4321, 0) == -ENOENT);
  int priv = (int)sys_msgget(IPC_PRIVATE, 0600);
  int priv2 = (int)sys_msgget(IPC_PRIVATE, 0600);
  CHECK(priv >= 0 && priv != q && priv2 >= 0 && priv2 != priv);
  CHECK(sys_msgctl(priv2, IPC_RMID, NULL) == 0);

  // Types select messages: 0 = first, n = first of type n, -n = lowest type <= n.
  CHECK(send(q, 3, "three") == 0 && send(q, 1, "one") == 0 && send(q, 2, "two") == 0);
  CHECK(send(q, 0, "bad") == -EINVAL);
  CHECK(recv(q, 2, 0) == 3 && got.type == 2 && strcmp(got.text, "two") == 0);
  CHECK(recv(q, -5, 0) == 3 && got.type == 1);
  CHECK(recv(q, 7, 0) == -ENOMSG);
  CHECK(send(q, 4, "four") == 0);
  CHECK(recv(q, 3, MSG_EXCEPT) == 4 && got.type == 4);
  // Too long: E2BIG unless MSG_NOERROR truncates.
  CHECK(sys_msgrcv(q, &got, 2, 0, IPC_NOWAIT) == -E2BIG);
  CHECK(sys_msgrcv(q, &got, 2, 0, IPC_NOWAIT | MSG_NOERROR) == 2 && got.type == 3 && memcmp(got.text, "th", 2) == 0);
  CHECK(recv(q, 0, 0) == -ENOMSG);

  // IPC_STAT, IPC_SET.
  CHECK(send(q, 9, "abc") == 0);
  struct kmsqid_ds ds;
  CHECK(sys_msgctl(q, IPC_STAT, &ds) == 0);
  CHECK(ds.qnum == 1 && ds.cbytes == 3 && ds.qbytes == 16384 && ds.lspid == (int)sys_getpid());
  CHECK(ds.perm.key == 0x1234 && (ds.perm.mode & 0777) == 0600 && ds.perm.uid == 0);
  ds.perm.mode = 0640;
  CHECK(sys_msgctl(q, IPC_SET, &ds) == 0);
  CHECK(sys_msgctl(q, IPC_STAT, &ds) == 0 && (ds.perm.mode & 0777) == 0640);

  // MSG_INFO and MSG_STAT, as ipcs uses them.
  int info[8];
  int maxid = (int)sys_msgctl(0, MSG_INFO, info);
  CHECK(maxid >= 1 && info[0] == 2 && info[1] == 1 && info[2] == 8192);
  int found = 0;
  for (int i = 0; i <= maxid; i++) if (sys_msgctl(i, MSG_STAT, &ds) == q) found = 1;
  CHECK(found);
  CHECK(contains(slurp("/proc/sysvipc/msg"), "      4660"));

  // A blocking receive is satisfied by another process.
  CHECK(recv(q, 0, 0) == 3);
  int pid = (int)sys_fork();
  if (pid == 0) {
    sleep_ms(50);
    exit(send(q, 5, "late") == 0 ? 0 : 1);
  }
  CHECK(sys_msgrcv(q, &got, sizeof got.text, 5, 0) == 4 && strcmp(got.text, "late") == 0);
  reap(pid);
  CHECK(sys_msgctl(q, IPC_STAT, &ds) == 0 && ds.lspid == pid && ds.lrpid == (int)sys_getpid());

  // Removing a queue wakes a blocked receiver with EIDRM.
  pid = (int)sys_fork();
  if (pid == 0) exit(sys_msgrcv(priv, &got, sizeof got.text, 0, 0) == -EIDRM ? 0 : 1);
  sleep_ms(50);
  CHECK(sys_msgctl(priv, IPC_RMID, NULL) == 0);
  reap(pid);
  CHECK(sys_msgctl(priv, IPC_STAT, &ds) == -EINVAL);

  // Permissions: another user (still in root's group) cannot write to a 0640 queue.
  pid = (int)sys_fork();
  if (pid == 0) {
    CHECK(sys_setuid(1000) == 0);
    CHECK(sys_msgget(0x1234, 0400) == q);
    CHECK(sys_msgget(0x1234, 0200) == -EACCES);
    CHECK(send(q, 1, "x") == -EACCES);
    CHECK(sys_msgctl(q, IPC_RMID, NULL) == -EPERM);
    exit(0);
  }
  reap(pid);
  CHECK(sys_msgctl(q, IPC_RMID, NULL) == 0);
  CHECK(sys_msgget(0x1234, 0) == -ENOENT);
  print("msg ok\n");
}

// --- semaphores -----------------------------------------------------------------------------

static i64 op(int s, int num, int delta, int flags) {
  struct ksembuf b = {(u16)num, (i16)delta, (i16)flags};
  return sys_semop(s, &b, 1);
}

static void test_sem(void) {
  CHECK(sys_semget(IPC_PRIVATE, 0, 0600) == -EINVAL);
  int s = (int)sys_semget(0x5151, 2, IPC_CREAT | 0600);
  CHECK(s >= 0);
  CHECK(sys_semget(0x5151, 3, 0) == -EINVAL);
  struct ksemid_ds ds;
  CHECK(sys_semctl(s, 0, IPC_STAT, &ds) == 0 && ds.nsems == 2 && ds.perm.key == 0x5151);

  // SETVAL / GETVAL, SETALL / GETALL, ranges.
  CHECK(sys_semctl(s, 0, SETVAL, (void *)3) == 0 && sys_semctl(s, 0, GETVAL, NULL) == 3);
  CHECK(sys_semctl(s, 0, SETVAL, (void *)40000) == -ERANGE);
  u16 vals[2] = {5, 7};
  CHECK(sys_semctl(s, 0, SETALL, vals) == 0);
  vals[0] = vals[1] = 0;
  CHECK(sys_semctl(s, 0, GETALL, vals) == 0 && vals[0] == 5 && vals[1] == 7);
  CHECK(sys_semctl(s, 2, GETVAL, NULL) == -EINVAL);

  // semop: all or nothing, IPC_NOWAIT, EFBIG, the pid of the last operation.
  struct ksembuf two[2] = {{0, -5, 0}, {1, -8, IPC_NOWAIT}};
  CHECK(sys_semop(s, two, 2) == -EAGAIN);
  CHECK(sys_semctl(s, 0, GETVAL, NULL) == 5);
  CHECK(op(s, 2, 1, 0) == -EFBIG);
  CHECK(op(s, 1, 32767, 0) == -ERANGE);
  CHECK(op(s, 0, -5, 0) == 0 && sys_semctl(s, 0, GETPID, NULL) == sys_getpid());

  // A wait for the value to grow, satisfied by another process; GETNCNT counts the waiter.
  int pid = (int)sys_fork();
  if (pid == 0) {
    sleep_ms(50);
    int waiting = (int)sys_semctl(s, 0, GETNCNT, NULL);
    exit(waiting == 1 && op(s, 0, 2, 0) == 0 ? 0 : 1);
  }
  CHECK(op(s, 0, -2, 0) == 0);
  reap(pid);

  // semtimedop times out with EAGAIN; a wait for zero.
  struct ksembuf dec = {0, -1, 0};
  struct ktimespec tmo = {0, 30 * 1000000};
  CHECK(sys_semtimedop(s, &dec, 1, &tmo) == -EAGAIN);
  CHECK(op(s, 1, 0, IPC_NOWAIT) == -EAGAIN);
  CHECK(sys_semctl(s, 1, SETVAL, (void *)0) == 0 && op(s, 1, 0, 0) == 0);

  // SEM_UNDO: what an exiting process took is given back.
  CHECK(sys_semctl(s, 0, SETVAL, (void *)1) == 0);
  pid = (int)sys_fork();
  if (pid == 0) exit(op(s, 0, -1, SEM_UNDO) == 0 && sys_semctl(s, 0, GETVAL, NULL) == 0 ? 0 : 1);
  reap(pid);
  CHECK(sys_semctl(s, 0, GETVAL, NULL) == 1);

  // SEM_INFO as ipcs uses it; /proc/sysvipc/sem.
  int info[10];
  CHECK(sys_semctl(0, 0, 19 /* SEM_INFO */, info) >= 0 && info[7] == 1 && info[9] == 2 && info[8] == 32767);
  CHECK(contains(slurp("/proc/sysvipc/sem"), "     20817"));

  // Removal wakes a waiter with EIDRM.
  CHECK(sys_semctl(s, 0, SETVAL, (void *)0) == 0);
  pid = (int)sys_fork();
  if (pid == 0) exit(op(s, 0, -1, 0) == -EIDRM ? 0 : 1);
  sleep_ms(50);
  CHECK(sys_semctl(s, 0, IPC_RMID, NULL) == 0);
  reap(pid);
  CHECK(sys_semctl(s, 0, GETVAL, NULL) == -EINVAL);
  print("sem ok\n");
}

// --- shared memory ----------------------------------------------------------------------------

static void test_shm(void) {
  CHECK(sys_shmget(IPC_PRIVATE, 0, 0600) == -EINVAL);
  int m = (int)sys_shmget(0x7777, 10000, IPC_CREAT | 0600);
  CHECK(m >= 0);
  CHECK(sys_shmget(0x7777, 20000, 0) == -EINVAL);
  CHECK(sys_shmget(0x7777, 4096, 0) == m);
  struct kshmid_ds ds;
  CHECK(sys_shmctl(m, IPC_STAT, &ds) == 0 && ds.segsz == 10000 && ds.cpid == (int)sys_getpid() && ds.nattch == 0);
  // Every process has its own memory: a segment cannot be attached.
  CHECK(sys_shmat(m, NULL, 0) == -EOPNOTSUPP);
  CHECK(sys_shmat(m + 1, NULL, 0) == -EINVAL);
  CHECK(sys_shmdt((void *)4096) == -EINVAL);
  u64 info[6];
  CHECK(sys_shmctl(0, SHM_INFO, info) >= 0 && (int)info[0] == 1 && info[1] == 3);
  CHECK(contains(slurp("/proc/sysvipc/shm"), "     30583          0   600                 10000"));
  CHECK(sys_shmctl(m, IPC_RMID, NULL) == 0);
  CHECK(sys_shmctl(m, IPC_STAT, &ds) == -EINVAL);
  print("shm ok\n");
}

int app_main(int argc, char **argv) {
  (void)argc;
  (void)argv;
  test_msg();
  test_sem();
  test_shm();
  print("ipc ok\n");
  return 0;
}
