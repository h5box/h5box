// Freestanding AArch64 fixture (no external libc required) testing siginfo_t across
// thread cancellation (SIGCANCEL=32), multithreaded setuid (SIGSETXID=33), kill, tkill,
// tgkill, rt_sigqueueinfo, rt_tgsigqueueinfo, SIGCHLD, signalfd, and rt_sigtimedwait.
// Committed binary: tests/programs/arm64/bin/siginfo.
#include <stddef.h>
#include <stdint.h>

#define NR_close 57
#define NR_write 64
#define NR_read 63
#define NR_signalfd4 74
#define NR_exit 93
#define NR_exit_group 94
#define NR_futex 98
#define NR_nanosleep 101
#define NR_kill 129
#define NR_tkill 130
#define NR_tgkill 131
#define NR_rt_sigaction 134
#define NR_rt_sigprocmask 135
#define NR_rt_sigtimedwait 137
#define NR_rt_sigqueueinfo 138
#define NR_rt_sigreturn 139
#define NR_setuid 146
#define NR_getpid 172
#define NR_getuid 174
#define NR_geteuid 175
#define NR_gettid 178
#define NR_clone 220
#define NR_rt_tgsigqueueinfo 240
#define NR_wait4 260

#define SIGUSR1 10
#define SIGTERM 15
#define SIGCHLD 17
#define SIGCONT 18
#define SIGSTOP 19
#define SIGCANCEL 32
#define SIGSETXID 33
#define SIGRT_TEST 34

#define SA_SIGINFO 4
#define SA_RESTORER 0x04000000
#define SIG_BLOCK 0
#define SIG_SETMASK 2

#define SI_USER 0
#define SI_QUEUE (-1)
#define SI_TKILL (-6)
#define CLD_EXITED 1
#define CLD_KILLED 2
#define CLD_STOPPED 5
#define CLD_CONTINUED 6

#define EPERM 1
#define ESRCH 3
#define EAGAIN 11
#define EINVAL 22

#define FUTEX_WAIT 0
#define FUTEX_WAKE 1
#define CLONE_VM 0x100
#define CLONE_FS 0x200
#define CLONE_FILES 0x400
#define CLONE_SIGHAND 0x800
#define CLONE_THREAD 0x10000
#define CLONE_CHILD_CLEARTID 0x200000
#define THREAD_FLAGS (CLONE_VM | CLONE_FS | CLONE_FILES | CLONE_SIGHAND | CLONE_THREAD | CLONE_CHILD_CLEARTID)

struct ksigaction {
  uint64_t handler;
  uint64_t flags;
  uint64_t restorer;
  uint64_t mask;
};

struct ksiginfo {
  int32_t si_signo;
  int32_t si_errno;
  int32_t si_code;
  int32_t _pad;
  int32_t si_pid;
  uint32_t si_uid;
  uint64_t si_val;
  uint8_t _rest[96];
};

struct ksfd_siginfo {
  uint32_t ssi_signo;
  int32_t ssi_errno;
  int32_t ssi_code;
  uint32_t ssi_pid;
  uint32_t ssi_uid;
  int32_t ssi_fd;
  uint32_t ssi_tid;
  uint32_t ssi_band;
  uint32_t ssi_overrun;
  uint32_t ssi_trapno;
  int32_t ssi_status;
  int32_t ssi_int;
  uint64_t ssi_ptr;
  uint64_t ssi_utime;
  uint64_t ssi_stime;
  uint64_t ssi_addr;
  uint8_t _pad[48];
};

struct ktimespec {
  int64_t sec;
  int64_t nsec;
};

static inline long sc6(long nr, long a0, long a1, long a2, long a3, long a4, long a5) {
  register long x0 __asm__("x0") = a0;
  register long x1 __asm__("x1") = a1;
  register long x2 __asm__("x2") = a2;
  register long x3 __asm__("x3") = a3;
  register long x4 __asm__("x4") = a4;
  register long x5 __asm__("x5") = a5;
  register long x8 __asm__("x8") = nr;
  __asm__ volatile("svc #0" : "+r"(x0) : "r"(x1), "r"(x2), "r"(x3), "r"(x4), "r"(x5), "r"(x8) : "memory");
  return x0;
}

static inline long sc0(long nr) { return sc6(nr, 0, 0, 0, 0, 0, 0); }
static inline long sc1(long nr, long a0) { return sc6(nr, a0, 0, 0, 0, 0, 0); }
static inline long sc2(long nr, long a0, long a1) { return sc6(nr, a0, a1, 0, 0, 0, 0); }
static inline long sc3(long nr, long a0, long a1, long a2) { return sc6(nr, a0, a1, a2, 0, 0, 0); }
static inline long sc4(long nr, long a0, long a1, long a2, long a3) { return sc6(nr, a0, a1, a2, a3, 0, 0); }

static void zero_bytes(void *p, size_t n) {
  uint8_t *b = (uint8_t *)p;
  for (size_t i = 0; i < n; i++) b[i] = 0;
}

static int streq(const char *a, const char *b) {
  while (*a && *a == *b) a++, b++;
  return *a == *b;
}

static void puts_str(const char *s) {
  size_t n = 0;
  while (s[n]) n++;
  sc3(NR_write, 1, (long)s, (long)n);
}

static void fail(int code) { sc1(NR_exit_group, code); __builtin_unreachable(); }

static void sleep_ms(int ms) {
  struct ktimespec ts = { ms / 1000, (int64_t)(ms % 1000) * 1000000LL };
  sc2(NR_nanosleep, (long)&ts, 0);
}

static void install_sig(int sig, void (*fn)(int, struct ksiginfo *, void *)) {
  struct ksigaction sa;
  zero_bytes(&sa, sizeof sa);
  sa.handler = (uint64_t)(uintptr_t)fn;
  sa.flags = SA_SIGINFO;
  if (sc4(NR_rt_sigaction, sig, (long)&sa, 0, 8) != 0) fail(90);
}

// Spawn a thread calling fn(arg); writes child's tid to *ctid (cleared on exit by CLONE_CHILD_CLEARTID).
static long spawn_thread(void (*fn)(void *), void *arg, void *stack_top, int *ctid) {
  register long x0 __asm__("x0") = THREAD_FLAGS;
  register long x1 __asm__("x1") = (long)stack_top;
  register long x2 __asm__("x2") = 0;
  register long x3 __asm__("x3") = 0;
  register long x4 __asm__("x4") = (long)ctid;
  register long x8 __asm__("x8") = NR_clone;
  register long x9 __asm__("x9") = (long)fn;
  register long x10 __asm__("x10") = (long)arg;
  __asm__ volatile(
      "svc #0\n"
      "cbnz x0, 1f\n"
      "mov x0, x10\n"
      "blr x9\n"
      "mov x8, #93\n"
      "mov x0, #0\n"
      "svc #0\n"
      "1:\n"
      : "+r"(x0)
      : "r"(x1), "r"(x2), "r"(x3), "r"(x4), "r"(x8), "r"(x9), "r"(x10)
      : "memory", "x30");
  return x0;
}

static void join_thread(int *ctid) {
  int v;
  while ((v = __atomic_load_n(ctid, __ATOMIC_ACQUIRE)) != 0) {
    sc6(NR_futex, (long)ctid, FUTEX_WAIT, v, 0, 0, 0);
  }
}

static uint8_t stacks[2][65536] __attribute__((aligned(16)));

// --- 1. SIGCANCEL (32) handshake: exact glibc si_pid == pid && si_code == SI_TKILL check ---

static volatile int my_pid;
static volatile int cancel_ready;
static volatile int cancel_accepted;

static void sigcancel_handler(int sig, struct ksiginfo *si, void *uc) {
  (void)uc;
  if (sig != SIGCANCEL || si->si_pid != my_pid || si->si_code != SI_TKILL) return;
  __atomic_store_n(&cancel_accepted, 1, __ATOMIC_RELEASE);
}

static void cancel_worker(void *arg) {
  (void)arg;
  __atomic_store_n(&cancel_ready, 1, __ATOMIC_RELEASE);
  while (!__atomic_load_n(&cancel_accepted, __ATOMIC_ACQUIRE)) {
    sleep_ms(500);
  }
}

static void test_cancel(void) {
  my_pid = (int)sc0(NR_getpid);
  cancel_ready = 0;
  cancel_accepted = 0;
  install_sig(SIGCANCEL, sigcancel_handler);
  int ctid = 1;
  long tid = spawn_thread(cancel_worker, NULL, stacks[0] + sizeof stacks[0], &ctid);
  if (tid <= 0) fail(10);
  while (!__atomic_load_n(&cancel_ready, __ATOMIC_ACQUIRE)) sleep_ms(1);
  sleep_ms(20);
  if (sc3(NR_tgkill, my_pid, tid, SIGCANCEL) != 0) fail(11);
  join_thread(&ctid);
  if (!cancel_accepted) fail(12);
  puts_str("cancel ok\n");
}

// --- 2. SIGSETXID (33) handshake: exact glibc si_pid == pid && si_code == SI_TKILL check ---

static volatile int xid_target_uid;
static volatile int xid_acks;
static volatile int xid_done;
static volatile int xid_ready[2];
static volatile int xid_seen_uid[2];
static volatile int xid_seen_euid[2];

static void sigsetxid_handler(int sig, struct ksiginfo *si, void *uc) {
  (void)uc;
  if (sig != SIGSETXID || si->si_pid != my_pid || si->si_code != SI_TKILL) return;
  if (sc1(NR_setuid, xid_target_uid) != 0) fail(20);
  __atomic_fetch_add(&xid_acks, 1, __ATOMIC_RELEASE);
  sc6(NR_futex, (long)&xid_acks, FUTEX_WAKE, 1, 0, 0, 0);
}

static void setuid_worker(void *arg) {
  int idx = (int)(long)arg;
  __atomic_store_n(&xid_ready[idx], 1, __ATOMIC_RELEASE);
  while (!__atomic_load_n(&xid_done, __ATOMIC_ACQUIRE)) sleep_ms(5);
  xid_seen_uid[idx] = (int)sc0(NR_getuid);
  xid_seen_euid[idx] = (int)sc0(NR_geteuid);
}

static void test_setuid(void) {
  my_pid = (int)sc0(NR_getpid);
  xid_target_uid = 1000;
  xid_acks = 0;
  xid_done = 0;
  install_sig(SIGSETXID, sigsetxid_handler);
  int ctids[2] = { 1, 1 };
  long tids[2];
  for (int i = 0; i < 2; i++) {
    xid_ready[i] = 0;
    xid_seen_uid[i] = -1;
    xid_seen_euid[i] = -1;
    tids[i] = spawn_thread(setuid_worker, (void *)(long)i, stacks[i] + sizeof stacks[i], &ctids[i]);
    if (tids[i] <= 0) fail(21);
    while (!__atomic_load_n(&xid_ready[i], __ATOMIC_ACQUIRE)) sleep_ms(1);
  }
  for (int i = 0; i < 2; i++) {
    if (sc3(NR_tgkill, my_pid, tids[i], SIGSETXID) != 0) fail(22);
  }
  int a;
  while ((a = __atomic_load_n(&xid_acks, __ATOMIC_ACQUIRE)) < 2) {
    sc6(NR_futex, (long)&xid_acks, FUTEX_WAIT, a, 0, 0, 0);
  }
  if (sc1(NR_setuid, 1000) != 0) fail(23);
  __atomic_store_n(&xid_done, 1, __ATOMIC_RELEASE);
  for (int i = 0; i < 2; i++) join_thread(&ctids[i]);
  if (sc0(NR_getuid) != 1000 || sc0(NR_geteuid) != 1000) fail(24);
  if (xid_seen_uid[0] != 1000 || xid_seen_euid[0] != 1000 || xid_seen_uid[1] != 1000 || xid_seen_euid[1] != 1000) fail(25);
  puts_str("setuid ok\n");
}

// --- 3. siginfo_t across kill, tkill, tgkill, rt_sigqueueinfo, rt_tgsigqueueinfo, SIGCHLD, signalfd, sigtimedwait ---

static volatile int rec_n;
static struct ksiginfo rec[6];

static void rec_handler(int sig, struct ksiginfo *si, void *uc) {
  (void)sig;
  (void)uc;
  int i = rec_n;
  if (i < 6) rec[i] = *si;
  rec_n = i + 1;
}

static void test_siginfo(void) {
  int pid = (int)sc0(NR_getpid);
  int tid = (int)sc0(NR_gettid);
  uint32_t uid = (uint32_t)sc0(NR_getuid);
  install_sig(SIGUSR1, rec_handler);
  install_sig(SIGCHLD, rec_handler);
  install_sig(SIGRT_TEST, rec_handler);

  // kill -> SI_USER
  rec_n = 0;
  if (sc2(NR_kill, pid, SIGUSR1) != 0) fail(30);
  if (rec_n != 1 || rec[0].si_signo != SIGUSR1 || rec[0].si_code != SI_USER || rec[0].si_pid != pid || rec[0].si_uid != uid) fail(31);

  // tkill -> SI_TKILL
  rec_n = 0;
  if (sc2(NR_tkill, tid, SIGUSR1) != 0) fail(32);
  if (rec_n != 1 || rec[0].si_code != SI_TKILL || rec[0].si_pid != pid || rec[0].si_uid != uid) fail(33);

  // tgkill / tkill validation (including 32-bit negative pid_t sign truncation)
  if (sc3(NR_tgkill, pid + 9999, tid, SIGUSR1) != -ESRCH) fail(34);
  if (sc3(NR_tgkill, 0, tid, SIGUSR1) != -EINVAL) fail(35);
  if (sc3(NR_tgkill, (long)(uint32_t)-1, tid, SIGUSR1) != -EINVAL) fail(51);
  if (sc2(NR_tkill, (long)(uint32_t)-1, SIGUSR1) != -EINVAL) fail(52);

  // rt_sigqueueinfo with 64-bit value + rt_tgsigqueueinfo: preserve caller si_pid/si_uid/si_errno verbatim
  struct ksiginfo q;
  zero_bytes(&q, sizeof q);
  q.si_signo = SIGUSR1;
  q.si_code = SI_QUEUE;
  q.si_val = 0x1122334455667788ULL;
  rec_n = 0;
  if (sc3(NR_rt_sigqueueinfo, pid, SIGUSR1, (long)&q) != 0) fail(36);
  if (rec_n != 1 || rec[0].si_code != SI_QUEUE || rec[0].si_pid != 0 || rec[0].si_uid != 0 || rec[0].si_val != 0x1122334455667788ULL) fail(37);

  q.si_errno = 7;
  q.si_pid = 12345;
  q.si_uid = 999;
  rec_n = 0;
  if (sc3(NR_rt_sigqueueinfo, pid, SIGUSR1, (long)&q) != 0) fail(53);
  if (rec_n != 1 || rec[0].si_code != SI_QUEUE || rec[0].si_errno != 7 || rec[0].si_pid != 12345 || rec[0].si_uid != 999 || rec[0].si_val != 0x1122334455667788ULL) fail(54);

  q.si_errno = 0;
  q.si_pid = pid;
  q.si_uid = uid;
  q.si_val = 0xfeedfacecafebeefULL;
  rec_n = 0;
  if (sc4(NR_rt_tgsigqueueinfo, pid, tid, SIGUSR1, (long)&q) != 0) fail(38);
  if (rec_n != 1 || rec[0].si_code != SI_QUEUE || rec[0].si_pid != pid || rec[0].si_uid != uid || rec[0].si_val != 0xfeedfacecafebeefULL) fail(39);

  // RT FIFO queue + signalfd + rt_sigtimedwait (including info=NULL, bad size, and EAGAIN timeout)
  uint64_t mask = 1ULL << (SIGRT_TEST - 1), old = 0;
  if (sc4(NR_rt_sigprocmask, SIG_BLOCK, (long)&mask, (long)&old, 8) != 0) fail(40);
  q.si_signo = SIGRT_TEST;
  q.si_code = SI_QUEUE;
  q.si_pid = pid;
  q.si_uid = uid;
  q.si_val = 101;
  if (sc3(NR_rt_sigqueueinfo, pid, SIGRT_TEST, (long)&q) != 0) fail(41);
  q.si_val = 102;
  if (sc3(NR_rt_sigqueueinfo, pid, SIGRT_TEST, (long)&q) != 0) fail(42);
  q.si_val = 103;
  if (sc3(NR_rt_sigqueueinfo, pid, SIGRT_TEST, (long)&q) != 0) fail(55);
  int sfd = (int)sc4(NR_signalfd4, -1, (long)&mask, 8, 0);
  if (sfd < 0) fail(43);
  struct ksfd_siginfo sfi;
  if (sc3(NR_read, sfd, (long)&sfi, sizeof sfi) != sizeof sfi) fail(44);
  if (sfi.ssi_signo != SIGRT_TEST || sfi.ssi_code != SI_QUEUE || (int)sfi.ssi_pid != pid || sfi.ssi_ptr != 101) fail(45);
  sc1(NR_close, sfd);
  struct ksiginfo tw;
  zero_bytes(&tw, sizeof tw);
  struct ktimespec tmo = { 1, 0 };
  if (sc4(NR_rt_sigtimedwait, (long)&mask, (long)&tw, (long)&tmo, 8) != SIGRT_TEST) fail(46);
  if (tw.si_code != SI_QUEUE || tw.si_pid != pid || tw.si_val != 102) fail(47);
  if (sc4(NR_rt_sigtimedwait, (long)&mask, 0, (long)&tmo, 8) != SIGRT_TEST) fail(56);
  struct ktimespec zero_tmo = { 0, 0 };
  if (sc4(NR_rt_sigtimedwait, (long)&mask, 0, (long)&zero_tmo, 8) != -EAGAIN) fail(57);
  if (sc4(NR_rt_sigtimedwait, (long)&mask, 0, (long)&zero_tmo, 4) != -EINVAL) fail(58);
  sc4(NR_rt_sigprocmask, SIG_SETMASK, (long)&old, 0, 8);

  // SIGCHLD: exit, stop, continue, killed (via clone fork)
  rec_n = 0;
  long child = sc4(NR_clone, SIGCHLD, 0, 0, 0);
  if (child < 0) fail(48);
  if (child == 0) {
    sleep_ms(30);
    sc1(NR_exit_group, 37);
  }
  // Spoofing SI_TKILL to another process must return EPERM (even for missing pid).
  q.si_signo = SIGUSR1;
  q.si_code = SI_TKILL;
  if (sc3(NR_rt_sigqueueinfo, child, SIGUSR1, (long)&q) != -EPERM) fail(49);
  if (sc3(NR_rt_sigqueueinfo, 999999, SIGUSR1, (long)&q) != -EPERM) fail(59);
  while (rec_n < 1) sleep_ms(2);
  sc4(NR_wait4, child, 0, 0, 0);
  if (rec[0].si_signo != SIGCHLD || rec[0].si_code != CLD_EXITED || rec[0].si_pid != child || (int32_t)rec[0].si_val != 37) fail(50);

  long child2 = sc4(NR_clone, SIGCHLD, 0, 0, 0);
  if (child2 < 0) fail(60);
  if (child2 == 0) {
    for (;;) sleep_ms(500);
  }
  rec_n = 0;
  if (sc2(NR_kill, child2, SIGSTOP) != 0) fail(61);
  while (rec_n < 1) sleep_ms(2);
  if (rec[0].si_signo != SIGCHLD || rec[0].si_code != CLD_STOPPED || rec[0].si_pid != child2 || (int32_t)rec[0].si_val != SIGSTOP) fail(62);
  rec_n = 0;
  if (sc2(NR_kill, child2, SIGCONT) != 0) fail(63);
  while (rec_n < 1) sleep_ms(2);
  if (rec[0].si_signo != SIGCHLD || rec[0].si_code != CLD_CONTINUED || rec[0].si_pid != child2 || (int32_t)rec[0].si_val != SIGCONT) fail(64);
  rec_n = 0;
  if (sc2(NR_kill, child2, SIGTERM) != 0) fail(65);
  while (rec_n < 1) sleep_ms(2);
  sc4(NR_wait4, child2, 0, 0, 0);
  if (rec[0].si_signo != SIGCHLD || rec[0].si_code != CLD_KILLED || rec[0].si_pid != child2 || (int32_t)rec[0].si_val != SIGTERM) fail(66);

  puts_str("siginfo ok\n");
}

void main_c(long argc, char **argv) {
  if (argc > 1 && streq(argv[1], "cancel")) {
    test_cancel();
  } else if (argc > 1 && streq(argv[1], "setuid")) {
    test_setuid();
  } else if (argc > 1 && streq(argv[1], "siginfo")) {
    test_siginfo();
  } else {
    test_cancel();
    test_siginfo();
    test_setuid();
  }
  sc1(NR_exit_group, 0);
}

__attribute__((naked)) void _start(void) {
  __asm__ volatile(
      "ldr x0, [sp]\n"
      "add x1, sp, #8\n"
      "b main_c\n");
}
