// Real Debian glibc AArch64 test for pthread_cancel, multithreaded setuid, and siginfo_t delivery.
// Linked dynamically against Debian Bookworm arm64 libc.so.6 (fetched by tests/programs/arm64/fetch.mjs).
// Committed binary: tests/programs/arm64/bin/glibc-sig.
#define _GNU_SOURCE
#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/signalfd.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <time.h>
#include <ucontext.h>
#include <unistd.h>

static void sleep_ms(int ms) {
  struct timespec ts = { ms / 1000, (long)(ms % 1000) * 1000000L };
  nanosleep(&ts, NULL);
}

// --- 1. pthread_cancel (deferred on blocking syscall & async on tight loop) ---

static volatile int cleanup_sum = 0;
static void on_cleanup(void *arg) { cleanup_sum += *(int *)arg; }

static void *deferred_worker(void *arg) {
  int v = 10;
  pthread_cleanup_push(on_cleanup, &v);
  __atomic_store_n((int *)arg, 1, __ATOMIC_RELEASE);
  for (;;) {
    struct timespec ts = { 1, 0 };
    nanosleep(&ts, NULL);
  }
  pthread_cleanup_pop(0);
  return NULL;
}

static void *async_worker(void *arg) {
  int v = 100;
  pthread_setcanceltype(PTHREAD_CANCEL_ASYNCHRONOUS, NULL);
  pthread_cleanup_push(on_cleanup, &v);
  __atomic_store_n((int *)arg, 1, __ATOMIC_RELEASE);
  volatile uint64_t spin = 0;
  for (;;) spin++;
  pthread_cleanup_pop(0);
  return NULL;
}

static int run_cancel(void) {
  cleanup_sum = 0;
  int ready1 = 0;
  pthread_t t1;
  if (pthread_create(&t1, NULL, deferred_worker, &ready1) != 0) return 1;
  while (!__atomic_load_n(&ready1, __ATOMIC_ACQUIRE)) sleep_ms(1);
  sleep_ms(20);
  int rc1 = pthread_cancel(t1);
  void *res1 = NULL;
  int j1 = pthread_join(t1, &res1);

  int ready2 = 0;
  pthread_t t2;
  if (pthread_create(&t2, NULL, async_worker, &ready2) != 0) return 2;
  while (!__atomic_load_n(&ready2, __ATOMIC_ACQUIRE)) sleep_ms(1);
  sleep_ms(20);
  int rc2 = pthread_cancel(t2);
  void *res2 = NULL;
  int j2 = pthread_join(t2, &res2);

  int ok = rc1 == 0 && j1 == 0 && res1 == PTHREAD_CANCELED &&
           rc2 == 0 && j2 == 0 && res2 == PTHREAD_CANCELED && cleanup_sum == 110;
  printf("cancel: deferred=%d async=%d cleanup=%d ok=%d\n",
         rc1 == 0 && res1 == PTHREAD_CANCELED, rc2 == 0 && res2 == PTHREAD_CANCELED, cleanup_sum, ok);
  return ok ? 0 : 1;
}

// --- 2. Multithreaded setuid (SIGSETXID handshake & consistent uid across threads) ---

static volatile int uid_go = 0;
struct uid_report {
  int ready;
  uid_t uid;
  uid_t euid;
  long raw_uid;
};

static void *uid_worker(void *arg) {
  struct uid_report *r = (struct uid_report *)arg;
  __atomic_store_n(&r->ready, 1, __ATOMIC_RELEASE);
  while (!__atomic_load_n(&uid_go, __ATOMIC_ACQUIRE)) sleep_ms(2);
  r->uid = getuid();
  r->euid = geteuid();
  r->raw_uid = syscall(SYS_getuid);
  return NULL;
}

static int run_setuid(void) {
  uid_go = 0;
  struct uid_report rep[2] = { { 0, (uid_t)-1, (uid_t)-1, -1 }, { 0, (uid_t)-1, (uid_t)-1, -1 } };
  pthread_t th[2];
  for (int i = 0; i < 2; i++) {
    if (pthread_create(&th[i], NULL, uid_worker, &rep[i]) != 0) return 1;
    while (!__atomic_load_n(&rep[i].ready, __ATOMIC_ACQUIRE)) sleep_ms(1);
  }
  int rc = setuid(1000);
  __atomic_store_n(&uid_go, 1, __ATOMIC_RELEASE);
  for (int i = 0; i < 2; i++) pthread_join(th[i], NULL);
  uid_t mu = getuid(), me = geteuid();
  int ok = rc == 0 && mu == 1000 && me == 1000 &&
           rep[0].uid == 1000 && rep[0].euid == 1000 && rep[0].raw_uid == 1000 &&
           rep[1].uid == 1000 && rep[1].euid == 1000 && rep[1].raw_uid == 1000;
  printf("setuid: rc=%d main=%u:%u w0=%u:%u w1=%u:%u ok=%d\n",
         rc, (unsigned)mu, (unsigned)me,
         (unsigned)rep[0].uid, (unsigned)rep[0].euid,
         (unsigned)rep[1].uid, (unsigned)rep[1].euid, ok);
  return ok ? 0 : 1;
}

// --- 3. siginfo_t fields across kill, tgkill, sigqueue, RT FIFO, SIGCHLD, SIGSEGV, signalfd, sigtimedwait ---

static volatile int got_count = 0;
static volatile int got_sig[8];
static volatile int got_code[8];
static volatile pid_t got_pid[8];
static volatile uid_t got_uid[8];
static volatile int got_status[8];
static volatile uintptr_t got_val[8];
static volatile uintptr_t got_addr = 0;
static volatile uintptr_t got_fault_addr = 0;

static void record_sig(int sig, siginfo_t *si, void *uc) {
  (void)uc;
  int i = got_count;
  if (i < 8) {
    got_sig[i] = sig;
    got_code[i] = si->si_code;
    got_pid[i] = si->si_pid;
    got_uid[i] = si->si_uid;
    got_status[i] = si->si_status;
    got_val[i] = (uintptr_t)si->si_value.sival_ptr;
  }
  got_count = i + 1;
}

static void on_segv(int sig, siginfo_t *si, void *uap) {
  ucontext_t *uc = (ucontext_t *)uap;
  got_sig[0] = sig;
  got_code[0] = si->si_code;
  got_addr = (uintptr_t)si->si_addr;
  got_fault_addr = (uintptr_t)uc->uc_mcontext.fault_address;
  uc->uc_mcontext.pc += 4;
}

static void *tgkill_helper(void *arg) {
  pid_t target_tid = *(pid_t *)arg;
  syscall(SYS_tgkill, getpid(), target_tid, SIGUSR1);
  return NULL;
}

static int run_siginfo(void) {
  pid_t me = getpid();
  uid_t myuid = getuid();
  struct sigaction sa;
  memset(&sa, 0, sizeof sa);
  sa.sa_sigaction = record_sig;
  sa.sa_flags = SA_SIGINFO;
  sigaction(SIGUSR1, &sa, NULL);
  sigaction(SIGCHLD, &sa, NULL);
  int rtsig = SIGRTMIN + 2;
  sigaction(rtsig, &sa, NULL);

  // kill -> SI_USER
  got_count = 0;
  kill(me, SIGUSR1);
  if (got_count != 1 || got_sig[0] != SIGUSR1 || got_code[0] != SI_USER || got_pid[0] != me || got_uid[0] != myuid) {
    fprintf(stderr, "kill mismatch: cnt=%d code=%d pid=%d uid=%u\n", got_count, got_code[0], got_pid[0], got_uid[0]);
    return 1;
  }

  // tgkill from another thread -> SI_TKILL, si_pid == tgid (me)
  got_count = 0;
  pid_t mtid = (pid_t)syscall(SYS_gettid);
  pthread_t th;
  pthread_create(&th, NULL, tgkill_helper, &mtid);
  pthread_join(th, NULL);
  if (got_count != 1 || got_code[0] != SI_TKILL || got_pid[0] != me || got_uid[0] != myuid) {
    fprintf(stderr, "tgkill mismatch: cnt=%d code=%d pid=%d uid=%u\n", got_count, got_code[0], got_pid[0], got_uid[0]);
    return 2;
  }

  // sigqueue with 64-bit sival_ptr
  got_count = 0;
  union sigval sv;
  sv.sival_ptr = (void *)(uintptr_t)0x1122334455667788ULL;
  if (sigqueue(me, SIGUSR1, sv) != 0) {
    fprintf(stderr, "sigqueue failed: errno=%d\n", errno);
    return 3;
  }
  if (got_count != 1 || got_code[0] != SI_QUEUE || got_pid[0] != me || got_uid[0] != myuid || got_val[0] != (uintptr_t)0x1122334455667788ULL) {
    fprintf(stderr, "sigqueue mismatch: cnt=%d code=%d pid=%d val=0x%lx\n", got_count, got_code[0], got_pid[0], (unsigned long)got_val[0]);
    return 4;
  }

  // RT FIFO queueing while blocked
  sigset_t set, old;
  sigemptyset(&set);
  sigaddset(&set, rtsig);
  sigprocmask(SIG_BLOCK, &set, &old);
  got_count = 0;
  for (int i = 0; i < 3; i++) {
    union sigval v;
    v.sival_ptr = (void *)(uintptr_t)(101 + i);
    if (sigqueue(me, rtsig, v) != 0) return 5;
  }
  sigprocmask(SIG_SETMASK, &old, NULL);
  if (got_count != 3 || got_val[0] != 101 || got_val[1] != 102 || got_val[2] != 103) {
    fprintf(stderr, "rt fifo mismatch: cnt=%d vals=%lu,%lu,%lu\n",
            got_count, (unsigned long)got_val[0], (unsigned long)got_val[1], (unsigned long)got_val[2]);
    return 6;
  }

  // SIGCHLD exit + killed
  got_count = 0;
  pid_t c1 = fork();
  if (c1 == 0) _exit(42);
  while (got_count < 1) sleep_ms(2);
  waitpid(c1, NULL, 0);
  if (got_sig[0] != SIGCHLD || got_code[0] != CLD_EXITED || got_pid[0] != c1 || got_uid[0] != myuid || got_status[0] != 42) {
    fprintf(stderr, "sigchld exit mismatch: sig=%d code=%d pid=%d status=%d\n", got_sig[0], got_code[0], got_pid[0], got_status[0]);
    return 7;
  }

  got_count = 0;
  pid_t c2 = fork();
  if (c2 == 0) {
    for (;;) sleep_ms(500);
  }
  sleep_ms(20);
  kill(c2, SIGTERM);
  while (got_count < 1) sleep_ms(2);
  waitpid(c2, NULL, 0);
  if (got_sig[0] != SIGCHLD || got_code[0] != CLD_KILLED || got_pid[0] != c2 || got_status[0] != SIGTERM) {
    fprintf(stderr, "sigchld kill mismatch: sig=%d code=%d pid=%d status=%d\n", got_sig[0], got_code[0], got_pid[0], got_status[0]);
    return 8;
  }

  // SIGSEGV fault siginfo
  struct sigaction ssa;
  memset(&ssa, 0, sizeof ssa);
  ssa.sa_sigaction = on_segv;
  ssa.sa_flags = SA_SIGINFO;
  sigaction(SIGSEGV, &ssa, NULL);
  volatile long *bad = (volatile long *)0x1234;
  (void)*bad;
  if (got_sig[0] != SIGSEGV || got_code[0] != SEGV_MAPERR || got_addr != 0x1234 || got_fault_addr != 0x1234) {
    fprintf(stderr, "segv mismatch: sig=%d code=%d addr=0x%lx fault=0x%lx\n",
            got_sig[0], got_code[0], (unsigned long)got_addr, (unsigned long)got_fault_addr);
    return 9;
  }

  // signalfd & sigtimedwait carry siginfo
  sigemptyset(&set);
  sigaddset(&set, rtsig);
  sigprocmask(SIG_BLOCK, &set, &old);
  int sfd = signalfd(-1, &set, SFD_NONBLOCK);
  if (sfd < 0) return 10;
  sv.sival_ptr = (void *)(uintptr_t)0xabc0001234ULL;
  if (sigqueue(me, rtsig, sv) != 0) return 11;
  struct signalfd_siginfo sfi;
  if (read(sfd, &sfi, sizeof sfi) != (ssize_t)sizeof sfi) return 12;
  if ((int)sfi.ssi_signo != rtsig || sfi.ssi_code != SI_QUEUE || (pid_t)sfi.ssi_pid != me || sfi.ssi_ptr != 0xabc0001234ULL) {
    fprintf(stderr, "signalfd mismatch: sig=%u code=%d pid=%u ptr=0x%llx\n",
            sfi.ssi_signo, sfi.ssi_code, sfi.ssi_pid, (unsigned long long)sfi.ssi_ptr);
    return 13;
  }
  close(sfd);

  sv.sival_ptr = (void *)(uintptr_t)0xdeadbeef01234567ULL;
  if (sigqueue(me, rtsig, sv) != 0) return 14;
  siginfo_t tw;
  memset(&tw, 0, sizeof tw);
  struct timespec tmo = { 1, 0 };
  if (sigtimedwait(&set, &tw, &tmo) != rtsig) return 15;
  if (tw.si_code != SI_QUEUE || tw.si_pid != me || (uintptr_t)tw.si_value.sival_ptr != (uintptr_t)0xdeadbeef01234567ULL) {
    fprintf(stderr, "sigtimedwait mismatch: code=%d pid=%d val=0x%lx\n",
            tw.si_code, tw.si_pid, (unsigned long)tw.si_value.sival_ptr);
    return 16;
  }
  sigprocmask(SIG_SETMASK, &old, NULL);

  printf("siginfo: ok\n");
  return 0;
}

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IONBF, 0);
  if (argc > 1 && strcmp(argv[1], "cancel") == 0) return run_cancel();
  if (argc > 1 && strcmp(argv[1], "setuid") == 0) return run_setuid();
  if (argc > 1 && strcmp(argv[1], "siginfo") == 0) return run_siginfo();
  fprintf(stderr, "usage: glibc-sig <cancel|setuid|siginfo>\n");
  return 2;
}
