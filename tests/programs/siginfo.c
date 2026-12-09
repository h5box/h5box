// Pending siginfo delivery on Wasm (WALI): thread cancel (SIGCANCEL=32) and
// multithreaded setuid (SIGSETXID=33) handshakes requiring si_pid == pid && si_code == SI_TKILL,
// plus kill, tkill, tgkill, rt_sigqueueinfo, SIGCHLD, signalfd, sigtimedwait, SIGALRM, SIGPIPE.
#define WALI_THREADS
#include "wali.h"

struct ktimeval {
  i64 sec, usec;
};
struct kitimerval {
  struct ktimeval interval, value;
};
WALI(SYS_setitimer) i64 sys_setitimer(int which, const struct kitimerval *value, struct kitimerval *old);
WALI(SYS_tkill) i64 sys_tkill(int tid, int sig);
WALI(SYS_tgkill) i64 sys_tgkill(int tgid, int tid, int sig);
WALI(SYS_rt_sigqueueinfo) i64 sys_rt_sigqueueinfo(int pid, int sig, const void *info);
WALI(SYS_rt_tgsigqueueinfo) i64 sys_rt_tgsigqueueinfo(int tgid, int tid, int sig, const void *info);
WALI(SYS_geteuid) i64 sys_geteuid(void);

#define SA_SIGINFO 4
#define SIGCANCEL 32
#define SIGSETXID 33
#define SIGRT_TEST 34

#define SI_USER 0
#define SI_KERNEL 0x80
#define SI_QUEUE (-1)
#define SI_TKILL (-6)

#define CLD_EXITED 1
#define CLD_KILLED 2
#define CLD_STOPPED 5
#define CLD_CONTINUED 6

#define EPERM 1
#define ESRCH 3

struct ksiginfo {
  i32 si_signo;
  i32 si_errno;
  i32 si_code;
  i32 _pad;
  i32 si_pid;
  u32 si_uid;
  i32 si_val;
  u8 _rest[100];
};

static void set_siginfo_handler(int sig, void (*fn)(int, struct ksiginfo *, void *), u64 flags) {
  struct ksigaction act;
  act.handler = (u32)(usize)fn;
  act.flags = SA_SIGINFO | flags;
  act.restorer = 0;
  act.mask = 0;
  CHECK(sys_rt_sigaction(sig, &act, NULL, 8) == 0);
}

// --- Thread helper ---

struct worker_args {
  u32 stack_top; // offset 0, read by thread_trampoline
  int mode;      // 1 = cancel, 2 = setuid, 3 = tgkill sender
  int index;
  int target_tid;
  int ready;
  int done;
  int tid;
  int seen_uid;
  int seen_euid;
};

static volatile int g_pid;
static volatile int g_cancel_accepted;
static volatile int g_xid_acks;
static volatile int g_xid_go;

static void on_cancel(int sig, struct ksiginfo *si, void *uc) {
  (void)uc;
  if (sig != SIGCANCEL || si->si_pid != g_pid || si->si_code != SI_TKILL) return;
  __atomic_store_n(&g_cancel_accepted, 1, __ATOMIC_RELEASE);
}

static void on_setxid(int sig, struct ksiginfo *si, void *uc) {
  (void)uc;
  if (sig != SIGSETXID || si->si_pid != g_pid || si->si_code != SI_TKILL) return;
  CHECK(sys_setuid(1000) == 0);
  __atomic_fetch_add(&g_xid_acks, 1, __ATOMIC_RELEASE);
  sys_futex((int *)&g_xid_acks, FUTEX_WAKE, 1, NULL, NULL, 0);
}

void thread_main(int tid, struct worker_args *a) {
  a->tid = tid;
  if (a->mode == 1) {
    __atomic_store_n(&a->ready, 1, __ATOMIC_RELEASE);
    while (!__atomic_load_n(&g_cancel_accepted, __ATOMIC_ACQUIRE)) sleep_ms(500);
  } else if (a->mode == 2) {
    __atomic_store_n(&a->ready, 1, __ATOMIC_RELEASE);
    while (!__atomic_load_n(&g_xid_go, __ATOMIC_ACQUIRE)) sleep_ms(5);
    a->seen_uid = (int)sys_getuid();
    a->seen_euid = (int)sys_geteuid();
  } else if (a->mode == 3) {
    CHECK(sys_tgkill(g_pid, a->target_tid, SIGUSR1) == 0);
  }
  __atomic_store_n(&a->done, 1, __ATOMIC_RELEASE);
  sys_futex(&a->done, FUTEX_WAKE, 1, NULL, NULL, 0);
  sys_exit(0);
}

static int start_worker(struct worker_args *a, int mode, int index, int target_tid) {
  usize stack_size = 128 * 1024;
  char *stack = alloc(stack_size);
  a->stack_top = ((u32)(usize)stack + stack_size) & ~15u;
  a->mode = mode;
  a->index = index;
  a->target_tid = target_tid;
  a->ready = 0;
  a->done = 0;
  a->tid = 0;
  a->seen_uid = -1;
  a->seen_euid = -1;
  int tid = wali_thread_spawn(thread_trampoline, a);
  CHECK(tid > 0);
  return tid;
}

static void wait_worker(struct worker_args *a) {
  while (__atomic_load_n(&a->done, __ATOMIC_ACQUIRE) == 0) {
    sys_futex(&a->done, FUTEX_WAIT, 0, NULL, NULL, 0);
  }
}

// --- 1. Cancel handshake ---

static void test_cancel(void) {
  g_pid = (int)sys_getpid();
  g_cancel_accepted = 0;
  set_siginfo_handler(SIGCANCEL, on_cancel, 0);
  static struct worker_args w;
  int tid = start_worker(&w, 1, 0, 0);
  while (__atomic_load_n(&w.ready, __ATOMIC_ACQUIRE) == 0) sleep_ms(1);
  sleep_ms(20);
  CHECK(sys_tgkill(g_pid, tid, SIGCANCEL) == 0);
  wait_worker(&w);
  CHECK(g_cancel_accepted == 1);
  print("cancel ok\n");
}

// --- 2. Multithreaded setuid handshake ---

static void test_setuid(void) {
  g_pid = (int)sys_getpid();
  g_xid_acks = 0;
  g_xid_go = 0;
  set_siginfo_handler(SIGSETXID, on_setxid, 0);
  static struct worker_args w[2];
  int tids[2];
  for (int i = 0; i < 2; i++) {
    tids[i] = start_worker(&w[i], 2, i, 0);
    while (__atomic_load_n(&w[i].ready, __ATOMIC_ACQUIRE) == 0) sleep_ms(1);
  }
  for (int i = 0; i < 2; i++) CHECK(sys_tgkill(g_pid, tids[i], SIGSETXID) == 0);
  int a;
  while ((a = __atomic_load_n(&g_xid_acks, __ATOMIC_ACQUIRE)) < 2) {
    sys_futex((int *)&g_xid_acks, FUTEX_WAIT, a, NULL, NULL, 0);
  }
  CHECK(sys_setuid(1000) == 0);
  __atomic_store_n(&g_xid_go, 1, __ATOMIC_RELEASE);
  for (int i = 0; i < 2; i++) wait_worker(&w[i]);
  CHECK(sys_getuid() == 1000 && sys_geteuid() == 1000);
  CHECK(w[0].seen_uid == 1000 && w[0].seen_euid == 1000);
  CHECK(w[1].seen_uid == 1000 && w[1].seen_euid == 1000);
  print("setuid ok\n");
}

// --- 3. siginfo_t across kill, tkill, tgkill, rt_sigqueueinfo, SIGCHLD, signalfd, sigtimedwait, SIGALRM, SIGPIPE ---

static volatile int rec_n;
static struct ksiginfo rec[8];

static void rec_handler(int sig, struct ksiginfo *si, void *uc) {
  (void)sig;
  (void)uc;
  int i = rec_n;
  if (i < 8) rec[i] = *si;
  rec_n = i + 1;
}

static void test_siginfo(void) {
  int pid = (int)sys_getpid();
  int tid = (int)sys_gettid();
  u32 uid = (u32)sys_getuid();
  g_pid = pid;
  set_siginfo_handler(SIGUSR1, rec_handler, 0);
  set_siginfo_handler(SIGCHLD, rec_handler, 0);
  set_siginfo_handler(SIGPIPE, rec_handler, 0);
  set_siginfo_handler(SIGALRM, rec_handler, 0);
  set_siginfo_handler(SIGRT_TEST, rec_handler, 0);

  // kill -> SI_USER
  rec_n = 0;
  CHECK(sys_kill(pid, SIGUSR1) == 0);
  CHECK(rec_n == 1 && rec[0].si_signo == SIGUSR1 && rec[0].si_code == SI_USER && rec[0].si_pid == pid && rec[0].si_uid == uid);

  // tgkill from another thread -> SI_TKILL, si_pid == pid (tgid, not worker tid)
  rec_n = 0;
  static struct worker_args sender;
  start_worker(&sender, 3, 0, tid);
  wait_worker(&sender);
  CHECK(rec_n == 1 && rec[0].si_code == SI_TKILL && rec[0].si_pid == pid && rec[0].si_uid == uid);

  // tgkill validation
  CHECK(sys_tgkill(pid + 9999, tid, SIGUSR1) == -ESRCH);
  CHECK(sys_tgkill(0, tid, SIGUSR1) == -EINVAL);
  CHECK(sys_tkill(0, SIGUSR1) == -EINVAL);

  // rt_sigqueueinfo & rt_tgsigqueueinfo: preserve caller si_pid/si_uid/si_errno verbatim (as Linux).
  struct ksiginfo q;
  memset(&q, 0, sizeof q);
  q.si_signo = SIGUSR1;
  q.si_code = SI_QUEUE;
  q.si_val = 0x12345678;
  rec_n = 0;
  CHECK(sys_rt_sigqueueinfo(pid, SIGUSR1, &q) == 0);
  CHECK(rec_n == 1 && rec[0].si_code == SI_QUEUE && rec[0].si_pid == 0 && rec[0].si_uid == 0 && rec[0].si_val == 0x12345678);

  q.si_errno = 7;
  q.si_pid = 12345;
  q.si_uid = 999;
  rec_n = 0;
  CHECK(sys_rt_sigqueueinfo(pid, SIGUSR1, &q) == 0);
  CHECK(rec_n == 1 && rec[0].si_code == SI_QUEUE && rec[0].si_errno == 7 && rec[0].si_pid == 12345 && rec[0].si_uid == 999 && rec[0].si_val == 0x12345678);

  q.si_errno = 0;
  q.si_pid = pid;
  q.si_uid = uid;
  q.si_val = 0x2468ace0;
  rec_n = 0;
  CHECK(sys_rt_tgsigqueueinfo(pid, tid, SIGUSR1, &q) == 0);
  CHECK(rec_n == 1 && rec[0].si_code == SI_QUEUE && rec[0].si_pid == pid && rec[0].si_uid == uid && rec[0].si_val == 0x2468ace0);

  // RT FIFO queueing
  u64 rtmask = SIGMASK(SIGRT_TEST), old = 0;
  CHECK(sys_rt_sigprocmask(SIG_BLOCK, &rtmask, &old, 8) == 0);
  rec_n = 0;
  for (int i = 0; i < 3; i++) {
    q.si_signo = SIGRT_TEST;
    q.si_code = SI_QUEUE;
    q.si_pid = pid;
    q.si_uid = uid;
    q.si_val = 200 + i;
    CHECK(sys_rt_sigqueueinfo(pid, SIGRT_TEST, &q) == 0);
  }
  CHECK(sys_rt_sigprocmask(SIG_SETMASK, &old, NULL, 8) == 0);
  CHECK(rec_n == 3 && rec[0].si_val == 200 && rec[1].si_val == 201 && rec[2].si_val == 202);

  // SIGPIPE -> SI_USER with sender pid/uid
  rec_n = 0;
  int p[2];
  CHECK(sys_pipe(p) == 0);
  sys_close(p[0]);
  CHECK(sys_write(p[1], "x", 1) == -EPIPE);
  sys_close(p[1]);
  CHECK(rec_n == 1 && rec[0].si_signo == SIGPIPE && rec[0].si_code == SI_USER && rec[0].si_pid == pid && rec[0].si_uid == uid);

  // SIGALRM from setitimer -> SI_KERNEL
  rec_n = 0;
  struct kitimerval it = {{0, 0}, {0, 15000}};
  CHECK(sys_setitimer(0 /* ITIMER_REAL */, &it, NULL) == 0);
  for (int i = 0; i < 200 && rec_n == 0; i++) sleep_ms(5);
  CHECK(rec_n == 1 && rec[0].si_signo == SIGALRM && rec[0].si_code == SI_KERNEL && rec[0].si_pid == 0);

  // SIGCHLD: CLD_EXITED, CLD_STOPPED, CLD_CONTINUED, CLD_KILLED + spoofing check
  rec_n = 0;
  int c = (int)sys_fork();
  CHECK(c >= 0);
  if (c == 0) {
    sleep_ms(30);
    exit(42);
  }
  q.si_signo = SIGUSR1;
  q.si_code = SI_TKILL;
  CHECK(sys_rt_sigqueueinfo(c, SIGUSR1, &q) == -EPERM);
  for (int i = 0; i < 200 && rec_n == 0; i++) sleep_ms(5);
  int st = 0;
  CHECK(sys_wait4(c, &st, 0, NULL) == c);
  CHECK(rec_n >= 1 && rec[0].si_signo == SIGCHLD && rec[0].si_code == CLD_EXITED && rec[0].si_pid == c && rec[0].si_val == 42);

  int c2 = (int)sys_fork();
  CHECK(c2 >= 0);
  if (c2 == 0) {
    for (;;) sleep_ms(500);
  }
  rec_n = 0;
  CHECK(sys_kill(c2, SIGSTOP) == 0);
  for (int i = 0; i < 200 && rec_n == 0; i++) sleep_ms(5);
  CHECK(rec_n >= 1 && rec[0].si_signo == SIGCHLD && rec[0].si_code == CLD_STOPPED && rec[0].si_pid == c2 && rec[0].si_val == SIGSTOP);
  rec_n = 0;
  CHECK(sys_kill(c2, SIGCONT) == 0);
  for (int i = 0; i < 200 && rec_n == 0; i++) sleep_ms(5);
  CHECK(rec_n >= 1 && rec[0].si_signo == SIGCHLD && rec[0].si_code == CLD_CONTINUED && rec[0].si_pid == c2 && rec[0].si_val == SIGCONT);
  rec_n = 0;
  CHECK(sys_kill(c2, SIGTERM) == 0);
  for (int i = 0; i < 200 && rec_n == 0; i++) sleep_ms(5);
  CHECK(sys_wait4(c2, &st, 0, NULL) == c2);
  CHECK(rec_n >= 1 && rec[0].si_signo == SIGCHLD && rec[0].si_code == CLD_KILLED && rec[0].si_pid == c2 && rec[0].si_val == SIGTERM);

  // signalfd & sigtimedwait carry siginfo
  CHECK(sys_rt_sigprocmask(SIG_BLOCK, &rtmask, &old, 8) == 0);
  q.si_signo = SIGRT_TEST;
  q.si_code = SI_QUEUE;
  q.si_pid = pid;
  q.si_uid = uid;
  q.si_val = 777;
  CHECK(sys_rt_sigqueueinfo(pid, SIGRT_TEST, &q) == 0);
  q.si_val = 888;
  CHECK(sys_rt_sigqueueinfo(pid, SIGRT_TEST, &q) == 0);

  int sfd = (int)sys_signalfd4(-1, &rtmask, 8, SFD_NONBLOCK);
  CHECK(sfd >= 0);
  struct ksignalfd_siginfo sfi;
  CHECK(sys_read(sfd, &sfi, sizeof sfi) == 128);
  CHECK(sfi.signo == SIGRT_TEST && sfi.code == SI_QUEUE && (int)sfi.pid == pid && sfi.uid == uid && *(i32 *)((u8 *)&sfi + 44) == 777);
  sys_close(sfd);

  struct ksiginfo tw;
  memset(&tw, 0, sizeof tw);
  struct ktimespec tmo = {1, 0};
  CHECK(sys_rt_sigtimedwait(&rtmask, &tw, &tmo, 8) == SIGRT_TEST);
  CHECK(tw.si_code == SI_QUEUE && tw.si_pid == pid && tw.si_uid == uid && tw.si_val == 888);
  CHECK(sys_rt_sigprocmask(SIG_SETMASK, &old, NULL, 8) == 0);

  print("siginfo ok\n");
}

int app_main(int argc, char **argv) {
  if (argc > 1 && strcmp(argv[1], "cancel") == 0) {
    test_cancel();
  } else if (argc > 1 && strcmp(argv[1], "setuid") == 0) {
    test_setuid();
  } else if (argc > 1 && strcmp(argv[1], "siginfo") == 0) {
    test_siginfo();
  } else {
    test_cancel();
    test_siginfo();
    test_setuid();
  }
  return 0;
}
