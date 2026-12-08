// A static aarch64 Linux program for the ARM64 translator (docs/arm64-jit.md): libc start-up, stdio,
// the arguments, the environment, the auxiliary vector, malloc, a file and integer formatting.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/auxv.h>
#include <sys/stat.h>
#include <sys/utsname.h>
#include <unistd.h>

int main(int argc, char **argv) {
  printf("hello from aarch64: argc=%d\n", argc);
  for (int i = 1; i < argc; i++) printf("arg %d: %s\n", i, argv[i]);
  const char *v = getenv("HELLO_VAR");
  if (v) printf("HELLO_VAR=%s\n", v);
  printf("pagesz=%lu at_random=%d\n", getauxval(AT_PAGESZ), getauxval(AT_RANDOM) != 0);

  struct utsname u;
  if (uname(&u) == 0) printf("machine=%s\n", u.machine);

  // malloc and 64-bit arithmetic: the 20th Fibonacci numbers, a multiply-high and a division.
  unsigned long *fib = malloc(64 * sizeof *fib);
  fib[0] = 0, fib[1] = 1;
  for (int i = 2; i < 64; i++) fib[i] = fib[i - 1] + fib[i - 2];
  printf("fib63=%lu mulhi=%lu div=%ld\n", fib[63], (unsigned long)(((unsigned __int128)fib[63] * fib[62]) >> 64), -1000000007L / 13);
  free(fib);

  FILE *f = fopen("/tmp/arm64-hello.txt", "w+");
  if (f) {
    fprintf(f, "line %d\n", 42);
    rewind(f);
    char buf[32] = {0};
    fgets(buf, sizeof buf, f);
    fclose(f);
    struct stat st;
    stat("/tmp/arm64-hello.txt", &st);
    printf("file: %ssize=%ld mode=%o\n", buf, (long)st.st_size, st.st_mode & 0777);
    unlink("/tmp/arm64-hello.txt");
  }
  return argc > 1 && strcmp(argv[1], "fail") == 0 ? 3 : 0;
}
