// A hello world against a real libc (wali-musl): stdio, malloc, errno,
// fcntl, pthreads, setjmp and fork. `musl-hello sigign` checks instead that
// a signal set to SIG_IGN is ignored.
//
// Unlike the freestanding programs next door, this one needs the toolchain
// in tools/toolchain (LLVM with the WALI target), so build-programs.mjs does
// not build it. The prepared binary is committed as
// tests/programs/bin/musl-hello.wasm; to rebuild it (docs/toolchain.md):
//
//   tools/toolchain/run.sh wali-cc -O2 -o musl-hello.wasm tests/programs/musl/hello.c
//   node tools/prepare-wasm.mjs musl-hello.wasm tests/programs/bin/musl-hello.wasm -O --no-signal-poll
//
// It is the one committed program without the loop-header signal check:
// tests/integration/sigpoll.test.ts adds the check to it.

#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <setjmp.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

#define THREADS 4
#define ROUNDS 10000

static int counter;
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static jmp_buf jump;

static void *worker(void *arg) {
  long n = (long)arg;
  for (int i = 0; i < ROUNDS; i++) {
    pthread_mutex_lock(&lock);
    counter++;
    pthread_mutex_unlock(&lock);
  }
  return (void *)(n * n);
}

static void bounce(int depth) {
  if (depth == 0) longjmp(jump, 42);
  bounce(depth - 1);
}

// Leaves non-zero bytes on the stack where the next call's frame will be.
__attribute__((noinline)) static void scribble(void) {
  volatile unsigned char junk[256];
  for (int i = 0; i < 256; i++) junk[i] = 0xff;
}

// fcntl's third argument is an int in a 64-bit-long ABI: the libc must not
// read the stack garbage next to it (tools/toolchain/patches).
__attribute__((noinline)) static int dup_above(int fd, int lowest) {
  return fcntl(fd, F_DUPFD_CLOEXEC, lowest);
}

int main(int argc, char **argv) {
  if (argc > 1 && strcmp(argv[1], "sigign") == 0) {
    signal(SIGUSR1, SIG_IGN);
    raise(SIGUSR1);
    puts("SIGUSR1 ignored");
    return 0;
  }
  printf("hello from musl: argc=%d argv[0]=%s\n", argc, argv[0]);
  printf("sizes: long=%zu pointer=%zu\n", sizeof(long), sizeof(void *));
  printf("env: HOME=%s\n", getenv("HOME"));

  // malloc: a large block (mmap) and many small ones (brk).
  char *big = malloc(1 << 20);
  memset(big, 'x', 1 << 20);
  char **small = malloc(1000 * sizeof(char *));
  size_t total = 0;
  for (int i = 0; i < 1000; i++) {
    small[i] = malloc(16 + i);
    total += (size_t)snprintf(small[i], 16 + i, "block %d", i);
  }
  printf("malloc: big[%d]=%c small[999]=\"%s\" total=%zu\n", (1 << 20) - 1, big[(1 << 20) - 1], small[999], total);
  for (int i = 0; i < 1000; i++) free(small[i]);
  free(small);
  free(big);

  // errno and strerror come from the libc, the error from the kernel.
  int fd = open("/does/not/exist", O_RDONLY);
  printf("errno: open=%d %s\n", fd, strerror(errno));
  scribble();
  fd = dup_above(1, 10);
  printf("fcntl: F_DUPFD_CLOEXEC -> %d\n", fd);
  close(fd);

  // pthreads: threads share memory and synchronize with futexes.
  pthread_t threads[THREADS];
  for (long i = 0; i < THREADS; i++) pthread_create(&threads[i], NULL, worker, (void *)i);
  long sum = 0;
  for (int i = 0; i < THREADS; i++) {
    void *ret;
    pthread_join(threads[i], &ret);
    sum += (long)ret;
  }
  printf("threads: counter=%d sum=%ld\n", counter, sum);

  // setjmp/longjmp across frames.
  int v = setjmp(jump);
  if (v == 0) bounce(10);
  printf("setjmp: returned %d\n", v);

  // fork: the child has a copy of the parent's memory.
  int pipefd[2];
  pipe(pipefd);
  fflush(stdout);
  pid_t pid = fork();
  if (pid < 0) {
    perror("fork");
    return 1;
  }
  if (pid == 0) {
    close(pipefd[0]);
    char msg[64];
    int n = snprintf(msg, sizeof msg, "counter=%d", counter);
    write(pipefd[1], msg, (size_t)n);
    _exit(7);
  }
  close(pipefd[1]);
  char buf[64] = {0};
  read(pipefd[0], buf, sizeof buf - 1);
  int status = 0;
  waitpid(pid, &status, 0);
  printf("fork: child said \"%s\" and exited with %d\n", buf, WEXITSTATUS(status));
  return 0;
}
