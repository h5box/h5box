// Threads, signals and a child process of an AArch64 program (docs/arm64-jit.md): each part prints one line.
#define _GNU_SOURCE
#include <errno.h>
#include <sys/stat.h>
#include <fcntl.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <ucontext.h>
#include <unistd.h>

static atomic_long counter;
static long plain;
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static _Thread_local int mine;

static void *work(void *arg) {
  mine = (int)(long)arg;
  for (int i = 0; i < 20000; i++) {
    atomic_fetch_add(&counter, 1);
    pthread_mutex_lock(&lock);
    plain++;
    pthread_mutex_unlock(&lock);
  }
  return (void *)(long)(mine * 10);
}

static void *work_none(void *arg) { return arg; }
static void *wait_unlock(void *arg) {
  pthread_mutex_lock(&lock);
  pthread_mutex_unlock(&lock);
  return arg;
}

static volatile sig_atomic_t got;
static void on_signal(int sig, siginfo_t *info, void *ctx) {
  (void)info, (void)ctx;
  got = sig;
}

// A fault handled on the alternate stack, which says where the access was and goes on past the instruction.
static char alt[65536];
static volatile unsigned long fault_addr, fault_context;
static volatile int fault_code, on_alt;
static void on_segv(int sig, siginfo_t *info, void *ctx) {
  ucontext_t *uc = ctx;
  char here;
  (void)sig;
  fault_addr = (unsigned long)info->si_addr;
  fault_code = info->si_code;
  fault_context = uc->uc_mcontext.fault_address;
  on_alt = &here >= alt && &here < alt + sizeof alt && (uc->uc_stack.ss_flags & SS_ONSTACK) == 0;
  uc->uc_mcontext.pc += 4;
}

// Recursion that runs out of the main thread's stack: the fault comes below 64 KiB, on the alternate stack.
static volatile unsigned long depth;
static __attribute__((noinline)) unsigned long down(unsigned long n) {
  volatile char pad[1024];
  pad[0] = (char)n;
  depth++;
  return down(n + 1) + pad[0];
}
static void on_overflow(int sig, siginfo_t *info, void *ctx) {
  char here;
  (void)ctx;
  printf("deep: signal=%d below=%d alt=%d frames=%d\n", sig, (unsigned long)info->si_addr < 0x10000, &here >= alt && &here < alt + sizeof alt,
         depth > 1000);
  _exit(0);
}

// A thread made by a bare clone() that asks for its id to be written to where nothing of the program's can be:
// below 64 KiB (the runtime's: what the threads know of the code's changes is there), and past 4 GiB with the low half
// there. It is not written, as on Linux; the thread starts and ends, and the process goes on changing its code.
#define THREAD_FLAGS (CLONE_VM | CLONE_FS | CLONE_FILES | CLONE_SIGHAND | CLONE_THREAD | CLONE_SYSVSEM)
static long bare_thread(unsigned long flags, void *stack, unsigned long ptid, unsigned long ctid) {
  register long x0 __asm__("x0") = (long)flags;
  register long x1 __asm__("x1") = (long)stack;
  register long x2 __asm__("x2") = (long)ptid;
  register long x3 __asm__("x3") = 0;
  register long x4 __asm__("x4") = (long)ctid;
  register long x8 __asm__("x8") = 220; // clone; the new thread exits at once (exit, not exit_group)
  __asm__ volatile("svc #0\n cbnz x0, 1f\n mov x8, #93\n svc #0\n 1:" : "+r"(x0) : "r"(x1), "r"(x2), "r"(x3), "r"(x4), "r"(x8) : "memory");
  return x0;
}
static int rewritten(void) {
  unsigned *code = mmap(NULL, 4096, PROT_READ | PROT_WRITE | PROT_EXEC, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  int wrong = 0;
  for (int i = 0; i < 3000; i++) {
    if (i % 100 == 0) {
      code[0] = 0x52800000 | (unsigned)i << 5, code[1] = 0xd65f03c0;
      __builtin___clear_cache((char *)code, (char *)(code + 2));
    }
    if (((int (*)(void))code)() != i - i % 100) wrong++;
  }
  munmap(code, 4096);
  return wrong;
}

int main(int argc, char **argv) {
  if (argc < 2 || strcmp(argv[1], "threads") == 0) {
    pthread_t t[4];
    long sum = 0;
    for (long i = 0; i < 4; i++) pthread_create(&t[i], NULL, work, (void *)(i + 1));
    for (int i = 0; i < 4; i++) {
      void *r;
      pthread_join(t[i], &r);
      sum += (long)r;
    }
    printf("threads: counter=%ld plain=%ld sum=%ld\n", atomic_load(&counter), plain, sum);
  }
  if (argc < 2 || strcmp(argv[1], "signal") == 0) {
    struct sigaction sa = {0};
    sa.sa_sigaction = on_signal;
    sa.sa_flags = SA_SIGINFO;
    sigaction(SIGUSR1, &sa, NULL);
    double before = 1.5;
    kill(getpid(), SIGUSR1);
    printf("signal: got=%d fp=%.1f\n", (int)got, before * 2);
    // A handler interrupts a blocking read; with SA_RESTART the read goes on.
    int p[2];
    pipe(p);
    sa.sa_flags = SA_SIGINFO | SA_RESTART;
    sigaction(SIGALRM, &sa, NULL);
    pid_t child = fork();
    if (child == 0) {
      usleep(100000);
      write(p[1], "x", 1);
      _exit(0);
    }
    alarm(0);
    ualarm(30000, 0);
    char c = 0;
    ssize_t n = read(p[0], &c, 1);
    printf("restart: n=%ld c=%c got=%d\n", (long)n, c, (int)got);
    waitpid(child, NULL, 0);
  }
  if (argc < 2 || strcmp(argv[1], "altstack") == 0) {
    stack_t ss = {.ss_sp = alt, .ss_size = sizeof alt};
    sigaltstack(&ss, NULL);
    struct sigaction sa = {0};
    sa.sa_sigaction = on_segv;
    sa.sa_flags = SA_SIGINFO | SA_ONSTACK;
    sigaction(SIGSEGV, &sa, NULL);
    // Below 64 KiB nothing is mapped: the load faults, and the handler skips it.
    volatile long *nowhere = (long *)0x1234;
    (void)*nowhere;
    stack_t now;
    sigaltstack(NULL, &now);
    printf("altstack: addr=%#lx code=%d context=%#lx on=%d after=%d\n", fault_addr, fault_code, fault_context, on_alt, now.ss_flags);
  }
  if (argc < 2 || strcmp(argv[1], "reserve") == 0) {
    // Memory written and given back, reserved again without access and then opened up: zero, as new memory is.
    size_t n = 1 << 20;
    unsigned char *p = mmap(0, n, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    memset(p, 0x5a, n);
    munmap(p, n);
    unsigned char *q = mmap(p, n, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED, -1, 0);
    mprotect(q + 4096, n - 4096, PROT_READ | PROT_WRITE);
    size_t dirty = 0;
    for (size_t i = 4096; i < n; i++) dirty += q[i] != 0;
    printf("reserve: same=%d dirty=%zu\n", q == p, dirty);
  }
  if (argc > 1 && strcmp(argv[1], "deep") == 0) {
    stack_t ss = {.ss_sp = alt, .ss_size = sizeof alt};
    sigaltstack(&ss, NULL);
    struct sigaction sa = {.sa_sigaction = on_overflow, .sa_flags = SA_SIGINFO | SA_ONSTACK};
    sigaction(SIGSEGV, &sa, NULL);
    printf("never: %lu\n", down(0));
  }
  if (argc > 1 && strcmp(argv[1], "ids") == 0) {
    // -1 for an owner, a group or a user id: the one there stays (the C library passes uid_t zero-extended).
    struct stat st[2];
    uid_t r, e, s;
    close(open("/tmp/a64-ids", O_CREAT | O_WRONLY, 0644));
    chown("/tmp/a64-ids", 5, 7);
    chown("/tmp/a64-ids", -1, 9);
    stat("/tmp/a64-ids", &st[0]);
    chown("/tmp/a64-ids", 6, -1);
    stat("/tmp/a64-ids", &st[1]);
    unlink("/tmp/a64-ids");
    setresuid(-1, -1, -1);
    getresuid(&r, &e, &s);
    printf("ids: %u:%u %u:%u %u:%u:%u\n", st[0].st_uid, st[0].st_gid, st[1].st_uid, st[1].st_gid, r, e, s);
  }
  if (argc > 1 && strcmp(argv[1], "bigid") == 0) {
    // Ids of 2^31 and more are ids too: as root, all three such; then, no longer root, setuid() to one of them.
    uid_t r, e, s;
    int a = setresuid(0x80000001u, 0x80000000u, 0);
    int b = setuid(0x80000001u);
    getresuid(&r, &e, &s);
    printf("bigid: %d %d %u:%u:%u\n", a, b, r, e, s);
  }
  if (argc > 1 && strcmp(argv[1], "forks") == 0) {
    // Children that wait on a pipe until the parent can make no more (the box's limit of processes).
    int p[2], n = 0;
    pid_t pid;
    if (pipe(p)) return 1;
    while ((pid = fork()) > 0) n++;
    if (pid == 0) {
      char c;
      close(p[1]);
      read(p[0], &c, 1);
      _exit(0);
    }
    printf("forks: %d, then %s\n", n, errno == EAGAIN ? "EAGAIN" : strerror(errno));
    close(p[1]);
    while (wait(NULL) > 0) {
    }
  }
  if (argc > 1 && strcmp(argv[1], "spawn") == 0) {
    // Threads that wait until no more can be made (the box's limit of tasks).
    static pthread_t t[512];
    int n = 0, e = 0;
    pthread_mutex_lock(&lock);
    while (n < 512 && (e = pthread_create(&t[n], NULL, wait_unlock, NULL)) == 0) n++;
    pthread_mutex_unlock(&lock);
    for (int i = 0; i < n; i++) pthread_join(t[i], NULL);
    printf("spawn: %d, then %s\n", n, e == EAGAIN ? "EAGAIN" : strerror(e));
  }
  if (argc > 1 && strcmp(argv[1], "maps") == 0) {
    // MiB after MiB until a mapping fails (the box's limit of memory), then a fork.
    int n = 0;
    for (char *m; (m = mmap(NULL, 1 << 20, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0)) != MAP_FAILED; n++) m[0] = 1;
    int mapped = errno;
    pid_t pid = fork();
    if (pid == 0) _exit(0);
    int forked = pid < 0 ? errno : 0;
    if (pid > 0) waitpid(pid, NULL, 0);
    printf("maps: %d MiB, then %s, fork %s\n", n, mapped == ENOMEM ? "ENOMEM" : strerror(mapped), forked == ENOMEM ? "ENOMEM" : forked ? strerror(forked) : "worked");
  }
  if (argc > 1 && strcmp(argv[1], "scm") == 0) {
    // A descriptor passed over a socketpair with sendmsg() (SCM_RIGHTS), with two buffers of data; the second time
    // there is no room for it in the control buffer (MSG_CTRUNC).
    int sv[2], file = open("/tmp/a64-scm", O_CREAT | O_RDWR | O_TRUNC, 0644);
    if (write(file, "passed", 6) != 6 || socketpair(AF_UNIX, SOCK_STREAM, 0, sv)) return 1;
    char got[16] = {0}, text[16] = {0}, cbuf[CMSG_SPACE(sizeof(int))], small[8];
    int flags[2], seen = -1;
    for (int round = 0; round < 2; round++) {
      struct iovec out[2] = {{"he", 2}, {"llo", 3}}, in = {got, sizeof got - 1};
      struct msghdr m = {.msg_iov = out, .msg_iovlen = 2, .msg_control = cbuf, .msg_controllen = sizeof cbuf};
      struct cmsghdr *c = CMSG_FIRSTHDR(&m);
      c->cmsg_level = SOL_SOCKET, c->cmsg_type = SCM_RIGHTS, c->cmsg_len = CMSG_LEN(sizeof(int));
      memcpy(CMSG_DATA(c), &file, sizeof file);
      if (sendmsg(sv[0], &m, 0) != 5) return 2;
      struct msghdr r = {.msg_iov = &in, .msg_iovlen = 1, .msg_control = round ? small : cbuf, .msg_controllen = round ? sizeof small : sizeof cbuf};
      if (recvmsg(sv[1], &r, 0) != 5) return 3;
      flags[round] = r.msg_flags;
      struct cmsghdr *rc = round ? NULL : CMSG_FIRSTHDR(&r);
      if (rc && rc->cmsg_type == SCM_RIGHTS) memcpy(&seen, CMSG_DATA(rc), sizeof seen);
    }
    lseek(seen, 0, SEEK_SET);
    if (read(seen, text, sizeof text - 1) < 0) return 4;
    unlink("/tmp/a64-scm");
    printf("scm: %s %s other=%d ctrunc=%d,%d\n", got, text, seen != file, !!(flags[0] & MSG_CTRUNC), !!(flags[1] & MSG_CTRUNC));
  }
  if (argc > 1 && strcmp(argv[1], "sharedvm") == 0) {
    // A process that would share the memory: there is none to share (ENOSYS). vfork() is a copy, and goes on working.
    static char stack[16384] __attribute__((aligned(16)));
    long shared = bare_thread(CLONE_VM | SIGCHLD, stack + sizeof stack, 0, 0);
    pid_t child = vfork();
    if (child == 0) _exit(5);
    int status = 0;
    waitpid(child, &status, 0);
    printf("sharedvm: %ld vfork=%d\n", shared, WEXITSTATUS(status));
  }
  if (argc > 1 && strcmp(argv[1], "churn") == 0) {
    // A thousand threads, one after another: what each had (its block, its stack) goes back, and the next has it.
    // Where 64 MiB would go: past whatever the threads left mapped (the threads' stacks leave holes a page fits in).
    void *before = mmap(NULL, 64 << 20, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    munmap(before, 64 << 20);
    long done = 0;
    for (int i = 0; i < 1000; i++) {
      pthread_t t;
      void *r;
      if (pthread_create(&t, NULL, work_none, (void *)(long)i) == 0 && pthread_join(t, &r) == 0 && (long)r == i) done++;
    }
    void *after = mmap(NULL, 64 << 20, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    long grew = labs((long)((char *)after - (char *)before));
    printf("churn: %ld grew=%s\n", done, grew < (4 << 20) ? "little" : "much");
  }
  if (argc > 1 && strcmp(argv[1], "lowtid") == 0) {
    static char stacks[2][16384] __attribute__((aligned(16)));
    long a = bare_thread(THREAD_FLAGS | CLONE_PARENT_SETTID | CLONE_CHILD_SETTID, stacks[0] + sizeof stacks[0], 0x8004, 0x8000);
    long b = bare_thread(THREAD_FLAGS | CLONE_PARENT_SETTID | CLONE_CHILD_CLEARTID, stacks[1] + sizeof stacks[1], 0x100008004ul, 0x100008000ul);
    usleep(100000);
    printf("lowtid: %d %d wrong=%d\n", a > 0, b > 0, rewritten());
  }
  if (argc > 1 && strcmp(argv[1], "huge") == 0) {
    // More memory than there is, in lengths of 2 GiB and more (that 32 bits do not hold, or hold only unsigned): the
    // calls fail with nothing mapped, and malloc() gives NULL.
    int prot = PROT_READ | PROT_WRITE, flags = MAP_PRIVATE | MAP_ANONYMOUS;
    void *small = mmap(0, 4096, prot, flags, -1, 0);
    int e[5];
    errno = 0, e[0] = mmap(0, 0x80000015ul, prot, flags, -1, 0) == MAP_FAILED ? errno : 0;
    errno = 0, e[1] = mmap(0, (1ul << 32) + 4096, prot, flags, -1, 0) == MAP_FAILED ? errno : 0;
    errno = 0, e[2] = mremap(small, 4096, (1ul << 32) + 4096, MREMAP_MAYMOVE) == MAP_FAILED ? errno : 0;
    errno = 0, e[3] = mremap(small, 4096, 0x80000000ul, MREMAP_MAYMOVE) == MAP_FAILED ? errno : 0;
    errno = 0, e[4] = munmap(small, 1ul << 33) ? errno : 0;
    void *volatile big = malloc(3ul << 30); // volatile: kept, not folded to "not NULL" as an unused allocation is
    printf("huge: %d %d %d %d %d malloc=%s\n", e[0], e[1], e[2], e[3], e[4], big ? "memory" : "null");
  }
  if (argc > 2 && strcmp(argv[1], "place") == 0) {
    // Where the program's next mapping goes, after a loop hot enough to be translated ("hot") or without one: the
    // same place, whatever the runtime maps for itself (the translator's room is mapped when the program starts).
    if (strcmp(argv[2], "hot") == 0)
      for (volatile unsigned long i = 0; i < 100000; i++) {
      }
    void *p = mmap(0, 4096, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    printf("place: %p\n", p);
  }
  if (argc > 1 && strcmp(argv[1], "sleep") == 0) {
    // Busy, without a system call, until a signal ends the process.
    for (volatile unsigned long i = 0;; i++) {
    }
  }
  if (argc < 2 || strcmp(argv[1], "fork") == 0) {
    pid_t child = fork();
    if (child == 0) _exit(7);
    int status = 0;
    waitpid(child, &status, 0);
    printf("fork: exited=%d code=%d\n", WIFEXITED(status), WEXITSTATUS(status));
  }
  return 0;
}
