// The interface of userland/include/wali.h on Linux itself, for test programs
// whose expectations must be Linux's (tests/programs/limits.c): each sys_*
// is the raw system call, returning -errno on failure as on h5box. Only what
// those programs use is here. See README.md in this directory.

#ifndef H5BOX_NATIVE_WALI_H
#define H5BOX_NATIVE_WALI_H

#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <linux/futex.h>
#include <sys/file.h>
#include <sys/inotify.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

typedef int8_t i8;
typedef uint8_t u8;
typedef int16_t i16;
typedef uint16_t u16;
typedef int32_t i32;
typedef uint32_t u32;
typedef int64_t i64;
typedef uint64_t u64;
typedef uintptr_t usize;

#define WALI(name)
#define ktimespec timespec
#define sec tv_sec
#define nsec tv_nsec

/** struct stat as the system call fills it (x86-64), with userland/include/wali.h's names. */
struct kstat {
  u64 dev, ino, nlink;
  u32 mode, uid, gid, pad0;
  u64 rdev;
  i64 size, blksize, blocks;
  i64 atime_sec, atime_nsec, mtime_sec, mtime_nsec, ctime_sec, ctime_nsec;
  i64 unused[3];
};

struct kiovec {
  void *base;
  usize len;
};

struct kstatfs {
  i64 type, bsize;
  u64 blocks, bfree, bavail, files, ffree;
  i32 fsid[2];
  i64 namelen, frsize, flags, spare[4];
};

static i64 raw(long r) {
  return r == -1 ? -(i64)errno : (i64)r;
}

#define sys_read(fd, b, n) raw(syscall(SYS_read, fd, b, (usize)(n)))
#define sys_write(fd, b, n) raw(syscall(SYS_write, fd, b, (usize)(n)))
#define sys_open(p, f, m) raw(syscall(SYS_open, p, f, m))
#define sys_close(fd) raw(syscall(SYS_close, fd))
#define sys_lseek(fd, o, w) raw(syscall(SYS_lseek, fd, (i64)(o), w))
#define sys_pwrite(fd, b, n, o) raw(syscall(SYS_pwrite64, fd, b, n, (i64)(o)))
#define sys_pread(fd, b, n, o) raw(syscall(SYS_pread64, fd, b, n, (i64)(o)))
#define sys_memfd_create(name, f) raw(syscall(SYS_memfd_create, name, f))
#define sys_munmap(a, l) raw(syscall(SYS_munmap, a, l))
#define sys_ftruncate(fd, n) raw(syscall(SYS_ftruncate, fd, (i64)(n)))
#define sys_truncate(p, n) raw(syscall(SYS_truncate, p, n))
#define sys_unlink(p) raw(syscall(SYS_unlink, p))
#define sys_readlink(p, b, n) raw(syscall(SYS_readlink, p, b, n))
#define sys_pipe(fds) raw(syscall(SYS_pipe, fds))
#define sys_dup(fd) raw(syscall(SYS_dup, fd))
#define sys_dup2(a, b) raw(syscall(SYS_dup2, a, b))
#define sys_fcntl(fd, c, a) raw(syscall(SYS_fcntl, fd, c, a))
#define sys_mmap(a, l, p, f, fd, o) raw(syscall(SYS_mmap, a, l, p, f, fd, o))
#define sys_mremap(a, o, n, f, na) raw(syscall(SYS_mremap, a, o, n, f, na))
#define sys_fork() raw(syscall(SYS_fork))
#define sys_execve(p, a, e) raw(syscall(SYS_execve, p, a, e))
#define sys_wait4(p, s, o, r) raw(syscall(SYS_wait4, p, s, o, r))
#define sys_kill(p, s) raw(syscall(SYS_kill, p, s))
#define sys_getpid() raw(syscall(SYS_getpid))
#define sys_getppid() raw(syscall(SYS_getppid))
#define sys_exit(c) raw(syscall(SYS_exit, c))
#define sys_clock_gettime(c, t) raw(syscall(SYS_clock_gettime, c, t))
#define sys_nanosleep(req, rem) raw(syscall(SYS_nanosleep, req, rem))
#define sys_getrlimit(r, l) raw(syscall(SYS_getrlimit, r, l))
#define sys_setrlimit(r, l) raw(syscall(SYS_setrlimit, r, l))
#define sys_prlimit(p, r, n, o) raw(syscall(SYS_prlimit64, p, r, n, o))
#define sys_getrusage(w, r) raw(syscall(SYS_getrusage, w, r))
#define sys_times(t) raw(syscall(SYS_times, t))
#define sys_setuid(u) raw(syscall(SYS_setuid, u))
#define sys_setgid(g) raw(syscall(SYS_setgid, g))
#define sys_statfs(p, s) raw(syscall(SYS_statfs, p, s))
#define sys_fstat(fd, st) raw(syscall(SYS_fstat, fd, st))
#define sys_newfstatat(d, p, st, f) raw(syscall(SYS_newfstatat, d, p, st, f))
#define sys_readv(fd, v, n) raw(syscall(SYS_readv, fd, v, n))
#define sys_ioctl(fd, r, a) raw(syscall(SYS_ioctl, fd, r, a))
#define sys_chmod(p, m) raw(syscall(SYS_chmod, p, m))
#define sys_fchmod(fd, m) raw(syscall(SYS_fchmod, fd, m))
#define sys_link(a, b) raw(syscall(SYS_link, a, b))
#define sys_rename(a, b) raw(syscall(SYS_rename, a, b))
#define sys_mkdir(p, m) raw(syscall(SYS_mkdir, p, m))
#define sys_rmdir(p) raw(syscall(SYS_rmdir, p))
#define sys_utimensat(d, p, t, f) raw(syscall(SYS_utimensat, d, p, t, f))
#define sys_flock(fd, op) raw(syscall(SYS_flock, fd, op))
#define sys_sendfile(o, i, off, n) raw(syscall(SYS_sendfile, o, i, off, (usize)(n)))
#define sys_inotify_init1(f) raw(syscall(SYS_inotify_init1, f))
#define sys_inotify_add_watch(fd, p, m) raw(syscall(SYS_inotify_add_watch, fd, p, m))
#define sys_inotify_rm_watch(fd, wd) raw(syscall(SYS_inotify_rm_watch, fd, wd))
#define sys_futex(a, op, v, t, a2, v3) raw(syscall(SYS_futex, a, op, v, t, a2, v3))

static void print(const char *fmt, ...) {
  // wali.h's %l is a 64-bit integer.
  char f[512];
  size_t j = 0;
  for (size_t i = 0; fmt[i] && j < sizeof f - 4; i++) {
    f[j++] = fmt[i];
    if (fmt[i] == '%' && fmt[i + 1] == 'l') {
      f[j++] = 'l';
      f[j++] = 'l';
      f[j++] = 'd';
      i++;
    }
  }
  f[j] = 0;
  va_list ap;
  va_start(ap, fmt);
  vprintf(f, ap);
  va_end(ap);
}

/** (print() here keeps nothing back: main() makes stdout unbuffered.) */
static void flush(void) {
}

#define exit(code) _exit(code)
#define CHECK(cond)                                                                 \
  do {                                                                              \
    if (!(cond)) {                                                                  \
      fprintf(stderr, "CHECK failed: %s (%s:%d)\n", #cond, __FILE__, __LINE__);   \
      _exit(99);                                                                    \
    }                                                                               \
  } while (0)

static void sleep_ms(int ms) {
  struct timespec ts = {ms / 1000, (long)(ms % 1000) * 1000000};
  nanosleep(&ts, NULL);
}

static void set_handler(int sig, void (*fn)(int), u64 flags) {
  struct sigaction sa;
  memset(&sa, 0, sizeof sa);
  sa.sa_handler = fn;
  sa.sa_flags = (int)flags;
  sigaction(sig, &sa, NULL);
}

static void *alloc(usize n) {
  return calloc(1, n);
}

// Threads: wali_thread_spawn(thread_trampoline, arg) runs thread_main(tid, arg).
#ifdef WALI_THREADS
struct thread_args;
void thread_main(int tid, struct thread_args *arg);
#define thread_trampoline ((void (*)(int, void *))0)
static void *native_thread(void *arg) {
  thread_main((int)syscall(SYS_gettid), (struct thread_args *)arg);
  return NULL;
}
static i64 wali_thread_spawn(void (*fn)(int, void *), void *arg) {
  (void)fn;
  pthread_t t;
  int e = pthread_create(&t, NULL, native_thread, arg);
  return e ? -(i64)e : 1;
}
#endif

int app_main(int argc, char **argv);
int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IONBF, 0);
  return app_main(argc, argv);
}

#endif
