// setjmp/longjmp lowered to WebAssembly exceptions, the way build-ffmpeg.sh
// builds libvpx, with the run-time functions of tools/toolchain/ffmpeg/sjlj.c:
// longjmp out of 50 nested calls, longjmp(0) returning 1, a volatile local
// kept, and two threads doing it at the same time. The program imports no
// setjmp, so it needs no Asyncify.
//
// Built with the toolchain (see hello.c); the prepared binary is committed as
// tests/programs/bin/musl-sjlj.wasm:
//
//   tools/toolchain/run.sh wali-cc -O2 -mexception-handling -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh \
//     -o musl-sjlj.wasm tests/programs/musl/sjlj.c tools/toolchain/ffmpeg/sjlj.c
//   node tools/prepare-wasm.mjs musl-sjlj.wasm tests/programs/bin/musl-sjlj.wasm

#include <pthread.h>
#include <setjmp.h>
#include <stdio.h>

static jmp_buf outer;
static int depth;

static void fail(jmp_buf *jb, int v) {
  if (++depth < 50) fail(jb, v);
  longjmp(*jb, v);
}

static int guarded(int v) {
  jmp_buf jb;
  volatile int local = 1;
  int r = setjmp(jb);
  if (r) return r * 100 + local;
  local = 2;
  depth = 0;
  fail(&jb, v);
  return -1;
}

static void *thread(void *arg) {
  int sum = 0;
  for (int i = 1; i <= 1000; i++) sum += guarded(i % 7) / 100;
  *(int *)arg = sum;
  return 0;
}

int main(void) {
  printf("longjmp(0) returns %d\n", guarded(0));
  printf("longjmp(5) returns %d\n", guarded(5));
  if (!setjmp(outer)) longjmp(outer, 3);
  int a = 0, b = 0;
  pthread_t t1, t2;
  pthread_create(&t1, 0, thread, &a);
  pthread_create(&t2, 0, thread, &b);
  pthread_join(t1, 0);
  pthread_join(t2, 0);
  printf("threads %d %d\n", a, b);
  return 0;
}
