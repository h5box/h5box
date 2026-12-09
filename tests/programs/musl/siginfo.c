// Real wali-musl C program testing multithreaded setuid (via __synccall / SIGSYNCCALL)
// and siginfo_t delivery via kill, pthread_kill (SI_TKILL), sigqueue (SI_QUEUE + si_value),
// and SIGCHLD.
//
// Built with the toolchain (see hello.c); committed as tests/programs/bin/musl-siginfo.wasm:
//   tools/toolchain/run.sh wali-cc -O2 -o musl-siginfo.wasm tests/programs/musl/siginfo.c
//   node tools/prepare-wasm.mjs musl-siginfo.wasm tests/programs/bin/musl-siginfo.wasm -O
#define _GNU_SOURCE
#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static void sleep_ms(int ms) {
  struct timespec ts = { ms / 1000, (long)(ms % 1000) * 1000000L };
  nanosleep(&ts, NULL);
}

static volatile int got_n = 0;
static volatile int got_code[4];
static volatile pid_t got_pid[4];
static volatile uid_t got_uid[4];
static volatile int got_val[4];
static volatile int got_status[4];

static void on_sig(int sig, siginfo_t *si, void *uc) {
  (void)sig;
  (void)uc;
  int i = got_n;
  if (i < 4) {
    got_code[i] = si->si_code;
    got_pid[i] = si->si_pid;
    got_uid[i] = si->si_uid;
    got_val[i] = si->si_value.sival_int;
    got_status[i] = si->si_status;
  }
  got_n = i + 1;
}

static volatile int uid_go = 0;
struct uid_rep {
  int ready;
  uid_t uid;
  uid_t euid;
};

static void *uid_worker(void *arg) {
  struct uid_rep *r = (struct uid_rep *)arg;
  __atomic_store_n(&r->ready, 1, __ATOMIC_RELEASE);
  while (!__atomic_load_n(&uid_go, __ATOMIC_ACQUIRE)) sleep_ms(2);
  r->uid = getuid();
  r->euid = geteuid();
  return NULL;
}

int main(void) {
  pid_t me = getpid();
  uid_t myuid = getuid();
  struct sigaction sa;
  memset(&sa, 0, sizeof sa);
  sa.sa_sigaction = on_sig;
  sa.sa_flags = SA_SIGINFO;
  sigaction(SIGUSR1, &sa, NULL);
  sigaction(SIGCHLD, &sa, NULL);

  got_n = 0;
  kill(me, SIGUSR1);
  printf("kill: n=%d code=%d pid_ok=%d uid=%u\n", got_n, got_code[0], got_pid[0] == me, (unsigned)got_uid[0]);

  got_n = 0;
  pthread_kill(pthread_self(), SIGUSR1);
  printf("tkill: n=%d code=%d pid_ok=%d uid=%u\n", got_n, got_code[0], got_pid[0] == me, (unsigned)got_uid[0]);

  got_n = 0;
  union sigval sv;
  sv.sival_int = 0x13572468;
  int qr = sigqueue(me, SIGUSR1, sv);
  printf("sigqueue: rc=%d n=%d code=%d pid_ok=%d val=0x%x\n", qr, got_n, got_code[0], got_pid[0] == me, got_val[0]);

  got_n = 0;
  pid_t c = fork();
  if (c == 0) _exit(29);
  while (got_n < 1) sleep_ms(2);
  waitpid(c, NULL, 0);
  printf("sigchld: n=%d code=%d pid_ok=%d uid=%u status=%d\n",
         got_n, got_code[0], got_pid[0] == c, (unsigned)got_uid[0], got_status[0]);

  // Multithreaded setuid: musl uses __synccall (SIGSYNCCALL=33) across live threads.
  uid_go = 0;
  struct uid_rep rep[2] = { { 0, (uid_t)-1, (uid_t)-1 }, { 0, (uid_t)-1, (uid_t)-1 } };
  pthread_t th[2];
  for (int i = 0; i < 2; i++) {
    pthread_create(&th[i], NULL, uid_worker, &rep[i]);
    while (!__atomic_load_n(&rep[i].ready, __ATOMIC_ACQUIRE)) sleep_ms(1);
  }
  int sr = setuid(1000);
  __atomic_store_n(&uid_go, 1, __ATOMIC_RELEASE);
  for (int i = 0; i < 2; i++) pthread_join(th[i], NULL);
  printf("mt-setuid: rc=%d main=%u:%u w0=%u:%u w1=%u:%u\n",
         sr, (unsigned)getuid(), (unsigned)geteuid(),
         (unsigned)rep[0].uid, (unsigned)rep[0].euid,
         (unsigned)rep[1].uid, (unsigned)rep[1].euid);
  return 0;
}
