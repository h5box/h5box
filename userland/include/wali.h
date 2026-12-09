// A minimal freestanding runtime for h5box's test programs.
//
// These programs talk to the kernel through the WALI interface directly
// (every Linux syscall is a WebAssembly import named `wali.SYS_<name>`), so
// they can be built with any stock clang that targets wasm32 -- no libc and
// no special toolchain required. Real applications use a full libc (musl)
// built for the same interface.

#ifndef H5BOX_WALI_H
#define H5BOX_WALI_H

typedef signed char i8;
typedef unsigned char u8;
typedef short i16;
typedef unsigned short u16;
typedef int i32;
typedef unsigned int u32;
typedef long long i64;
typedef unsigned long long u64;
typedef unsigned int usize;

#define NULL ((void *)0)
#define WALI(name) __attribute__((import_module("wali"), import_name(#name)))

// --- kernel ABI structures (x86-64 layout with 32-bit pointers) ---------------

struct kstat {
  u64 dev, ino, nlink;
  u32 mode, uid, gid, pad0;
  u64 rdev;
  i64 size, blksize, blocks;
  i64 atime_sec, atime_nsec, mtime_sec, mtime_nsec, ctime_sec, ctime_nsec;
  i64 unused[3];
};

struct ktimespec {
  i64 sec, nsec;
};

struct __attribute__((packed)) ksigaction {
  u32 handler;
  u64 flags;
  u32 restorer;
  u64 mask;
};

struct kdirent {
  u64 ino;
  i64 off;
  u16 reclen;
  u8 type;
  char name[1];
};

struct kpollfd {
  i32 fd;
  i16 events, revents;
};

struct ktermios {
  u32 iflag, oflag, cflag, lflag;
  u8 line;
  u8 cc[19];
};

struct kwinsize {
  u16 rows, cols, xpixel, ypixel;
};

struct ksockaddr_in {
  u16 family;
  u16 port; // network byte order
  u8 addr[4];
  u8 zero[8];
};

// --- constants -------------------------------------------------------------------

#define O_RDONLY 0
#define O_WRONLY 1
#define O_RDWR 2
#define O_CREAT 0100
#define O_EXCL 0200
#define O_TRUNC 01000
#define O_APPEND 02000
#define O_NONBLOCK 04000
#define O_DIRECTORY 0200000
#define O_CLOEXEC 02000000

#define S_IFMT 0170000
#define S_IFDIR 0040000
#define S_IFREG 0100000
#define S_IFLNK 0120000
#define S_IFIFO 0010000
#define S_IFCHR 0020000

#define SEEK_SET 0
#define SEEK_CUR 1
#define SEEK_END 2

#define PROT_NONE 0
#define PROT_READ 1
#define PROT_WRITE 2
#define MAP_SHARED 1
#define MAP_PRIVATE 2
#define MAP_FIXED 0x10
#define MAP_ANONYMOUS 0x20
#define MREMAP_MAYMOVE 1

#define SIGHUP 1
#define SIGINT 2
#define SIGQUIT 3
#define SIGKILL 9
#define SIGUSR1 10
#define SIGSEGV 11
#define SIGUSR2 12
#define SIGPIPE 13
#define SIGALRM 14
#define SIGTERM 15
#define SIGCHLD 17
#define SIGCONT 18
#define SIGSTOP 19
#define SIG_DFL 0
#define SIG_IGN (-2) /* the WALI value: 1 can be a real function-table index */
#define SIG_BLOCK 0
#define SIG_UNBLOCK 1
#define SIG_SETMASK 2
#define SA_RESTART 0x10000000
#define SIGMASK(sig) (1ULL << ((sig)-1))

#define WNOHANG 1
#define WIFEXITED(s) (((s)&0x7f) == 0)
#define WEXITSTATUS(s) (((s) >> 8) & 0xff)
#define WIFSIGNALED(s) (((s)&0x7f) != 0 && ((s)&0x7f) != 0x7f)
#define WTERMSIG(s) ((s)&0x7f)

#define POLLIN 1
#define POLLOUT 4
#define POLLHUP 0x10

#define ENOENT 2
#define EINTR 4
#define EBADF 9
#define ECHILD 10
#define EAGAIN 11
#define EEXIST 17
#define ENOTDIR 20
#define EISDIR 21
#define EINVAL 22
#define EPIPE 32
#define ENOTEMPTY 39

#define AF_INET 2
#define SOCK_STREAM 1

#define FUTEX_WAIT 0
#define FUTEX_WAKE 1

// --- syscalls ----------------------------------------------------------------------

WALI(SYS_read) i64 sys_read(int fd, void *buf, usize count);
WALI(SYS_write) i64 sys_write(int fd, const void *buf, usize count);
WALI(SYS_open) i64 sys_open(const char *path, int flags, int mode);
WALI(SYS_close) i64 sys_close(int fd);
WALI(SYS_stat) i64 sys_stat(const char *path, struct kstat *st);
WALI(SYS_fstat) i64 sys_fstat(int fd, struct kstat *st);
WALI(SYS_lstat) i64 sys_lstat(const char *path, struct kstat *st);
WALI(SYS_poll) i64 sys_poll(struct kpollfd *fds, u64 nfds, int timeout);
WALI(SYS_lseek) i64 sys_lseek(int fd, i64 offset, int whence);
WALI(SYS_mmap) i64 sys_mmap(void *addr, usize len, int prot, int flags, int fd, i64 offset);
WALI(SYS_munmap) i64 sys_munmap(void *addr, usize len);
WALI(SYS_mremap) i64 sys_mremap(void *addr, usize oldlen, usize newlen, int flags, void *newaddr);
WALI(SYS_mprotect) i64 sys_mprotect(void *addr, usize len, int prot);
WALI(SYS_rt_sigaction) i64 sys_rt_sigaction(int sig, const struct ksigaction *act, struct ksigaction *old, usize size);
WALI(SYS_rt_sigprocmask) i64 sys_rt_sigprocmask(int how, const u64 *set, u64 *old, usize size);
WALI(SYS_ioctl) i64 sys_ioctl(int fd, int request, void *arg);
WALI(SYS_pread64) i64 sys_pread(int fd, void *buf, usize count, i64 offset);
WALI(SYS_pwrite64) i64 sys_pwrite(int fd, const void *buf, usize count, i64 offset);
WALI(SYS_access) i64 sys_access(const char *path, int mode);
WALI(SYS_pipe) i64 sys_pipe(int *fds);
WALI(SYS_dup) i64 sys_dup(int fd);
WALI(SYS_dup2) i64 sys_dup2(int oldfd, int newfd);
WALI(SYS_nanosleep) i64 sys_nanosleep(const struct ktimespec *req, struct ktimespec *rem);
WALI(SYS_getpid) i64 sys_getpid(void);
WALI(SYS_getppid) i64 sys_getppid(void);
WALI(SYS_gettid) i64 sys_gettid(void);
WALI(SYS_fork) i64 sys_fork(void);
WALI(SYS_execve) i64 sys_execve(const char *path, char *const argv[], char *const envp[]);
WALI(SYS_exit) i64 sys_exit(int code);
WALI(SYS_exit_group) i64 sys_exit_group(int code);
WALI(SYS_wait4) i64 sys_wait4(int pid, int *status, int options, void *rusage);
WALI(SYS_kill) i64 sys_kill(int pid, int sig);
WALI(SYS_fcntl) i64 sys_fcntl(int fd, int cmd, int arg);
WALI(SYS_ftruncate) i64 sys_ftruncate(int fd, i64 len);
WALI(SYS_getcwd) i64 sys_getcwd(char *buf, usize size);
WALI(SYS_chdir) i64 sys_chdir(const char *path);
WALI(SYS_rename) i64 sys_rename(const char *from, const char *to);
WALI(SYS_mkdir) i64 sys_mkdir(const char *path, int mode);
WALI(SYS_rmdir) i64 sys_rmdir(const char *path);
WALI(SYS_link) i64 sys_link(const char *from, const char *to);
WALI(SYS_unlink) i64 sys_unlink(const char *path);
WALI(SYS_symlink) i64 sys_symlink(const char *target, const char *path);
WALI(SYS_readlink) i64 sys_readlink(const char *path, char *buf, usize size);
WALI(SYS_chmod) i64 sys_chmod(const char *path, int mode);
WALI(SYS_umask) i64 sys_umask(int mask);
WALI(SYS_getuid) i64 sys_getuid(void);
WALI(SYS_setpgid) i64 sys_setpgid(int pid, int pgid);
WALI(SYS_getpgid) i64 sys_getpgid(int pid);
WALI(SYS_setsid) i64 sys_setsid(void);
WALI(SYS_futex) i64 sys_futex(int *uaddr, int op, int val, const struct ktimespec *timeout, int *uaddr2, int val3);
WALI(SYS_getdents64) i64 sys_getdents64(int fd, void *buf, int count);
WALI(SYS_clock_gettime) i64 sys_clock_gettime(int clock, struct ktimespec *ts);
WALI(SYS_socket) i64 sys_socket(int domain, int type, int protocol);
WALI(SYS_bind) i64 sys_bind(int fd, const void *addr, usize len);
WALI(SYS_listen) i64 sys_listen(int fd, int backlog);
WALI(SYS_accept) i64 sys_accept(int fd, void *addr, usize *len);
WALI(SYS_connect) i64 sys_connect(int fd, const void *addr, usize len);
WALI(SYS_shutdown) i64 sys_shutdown(int fd, int how);
WALI(SYS_prctl) i64 sys_prctl(int option, const char *arg2, u64 arg3, u64 arg4, u64 arg5);
WALI(SYS_uname) i64 sys_uname(void *buf);
WALI(SYS_getrandom) i64 sys_getrandom(void *buf, usize len, int flags);
WALI(SYS_utimensat) i64 sys_utimensat(int dirfd, const char *path, const struct ktimespec *times, int flags);
WALI(SYS_setsockopt) i64 sys_setsockopt(int fd, int level, int name, const void *value, usize len);
WALI(SYS_getsockname) i64 sys_getsockname(int fd, void *addr, usize *len);
WALI(SYS_getpeername) i64 sys_getpeername(int fd, void *addr, usize *len);
WALI(SYS_socketpair) i64 sys_socketpair(int domain, int type, int protocol, int *sv);
WALI(SYS_sendto) i64 sys_sendto(int fd, const void *buf, usize len, int flags, const void *addr, usize addrlen);
WALI(SYS_recvfrom) i64 sys_recvfrom(int fd, void *buf, usize len, int flags, void *addr, usize *addrlen);

#define AF_UNIX 1
#define SOCK_DGRAM 2
#define SOCK_NONBLOCK 04000
#define SOL_SOCKET 1
#define SO_REUSEADDR 2
#define SHUT_WR 1
#define ECONNREFUSED 111
#define ENETUNREACH 101
#define EADDRINUSE 98
#define ENOTCONN 107

static u16 htons(u16 v) { return (u16)((v << 8) | (v >> 8)); }
WALI(SYS_getgid) i64 sys_getgid(void);

#define AT_FDCWD (-100)
#define X_OK 1
#define TCGETS 0x5401
#define TIOCGPGRP 0x540f
#define TIOCSPGRP 0x5410
#define TIOCGWINSZ 0x5413

// --- pseudo-terminals and inotify (tests/programs/pty.c, inotify.c) -------------------

#define O_NOCTTY 0400
#define EIO 5
#define ENOTTY 25
#define ENOSPC 28
#define SIGTSTP 20
#define SIGWINCH 28
#define POLLERR 8
#define F_GETFD 1
#define F_GETFL 3
#define F_SETFL 4
#define FD_CLOEXEC 1
#define TCSETS 0x5402
#define TIOCSCTTY 0x540e
#define TIOCSWINSZ 0x5414
#define FIONREAD 0x541b
#define TIOCGPTN 0x80045430
#define TIOCSPTLCK 0x40045431
#define TIOCGPTLCK 0x80045439
#define TIOCGPTPEER 0x5441
#define ICANON 0000002
#define ECHO 0000010

#define IN_ACCESS 0x1
#define IN_MODIFY 0x2
#define IN_ATTRIB 0x4
#define IN_CLOSE_WRITE 0x8
#define IN_CLOSE_NOWRITE 0x10
#define IN_OPEN 0x20
#define IN_MOVED_FROM 0x40
#define IN_MOVED_TO 0x80
#define IN_CREATE 0x100
#define IN_DELETE 0x200
#define IN_DELETE_SELF 0x400
#define IN_MOVE_SELF 0x800
#define IN_ALL_EVENTS 0xfff
#define IN_Q_OVERFLOW 0x4000
#define IN_IGNORED 0x8000
#define IN_ONLYDIR 0x01000000
#define IN_DONT_FOLLOW 0x02000000
#define IN_EXCL_UNLINK 0x04000000
#define IN_MASK_CREATE 0x10000000
#define IN_MASK_ADD 0x20000000
#define IN_ISDIR 0x40000000
#define IN_ONESHOT 0x80000000
#define IN_NONBLOCK O_NONBLOCK
#define IN_CLOEXEC O_CLOEXEC

struct inotify_event {
  i32 wd;
  u32 mask, cookie, len;
  char name[];
};

WALI(SYS_inotify_init) i64 sys_inotify_init(void);
WALI(SYS_inotify_init1) i64 sys_inotify_init1(int flags);
WALI(SYS_inotify_add_watch) i64 sys_inotify_add_watch(int fd, const char *path, u32 mask);
WALI(SYS_inotify_rm_watch) i64 sys_inotify_rm_watch(int fd, int wd);
WALI(SYS_fchmod) i64 sys_fchmod(int fd, int mode);

// --- end pseudo-terminals and inotify -------------------------------------------------

WALI(__init) int wali_init(void);
WALI(__deinit) int wali_deinit(void);
WALI(__proc_exit) void wali_proc_exit(int code);
WALI(__cl_get_argc) u32 wali_get_argc(void);
WALI(__cl_get_argv_len) u32 wali_get_argv_len(u32 index);
WALI(__cl_copy_argv) int wali_copy_argv(char *buf, u32 index);
WALI(__get_init_envfile) int wali_get_init_envfile(char *buf, u32 size);
WALI(__wasm_thread_spawn) int wali_thread_spawn(void (*fn)(int, void *), void *arg);

typedef u64 jmp_buf[26];
WALI(setjmp) int setjmp(jmp_buf env) __attribute__((returns_twice));
WALI(longjmp) void longjmp(jmp_buf env, int value) __attribute__((noreturn));

// --- event syscalls: eventfd, timerfd, epoll (begin) -------------------------------

struct __attribute__((packed)) kepoll_event {
  u32 events;
  u64 data;
};

struct kitimerspec {
  struct ktimespec interval, value;
};

#define EFD_SEMAPHORE 1
#define EFD_NONBLOCK 04000
#define EFD_CLOEXEC 02000000
#define TFD_NONBLOCK 04000
#define TFD_CLOEXEC 02000000
#define TFD_TIMER_ABSTIME 1
#define EPOLL_CLOEXEC 02000000
#define EPOLL_CTL_ADD 1
#define EPOLL_CTL_DEL 2
#define EPOLL_CTL_MOD 3
#define EPOLLIN 0x001u
#define EPOLLPRI 0x002u
#define EPOLLOUT 0x004u
#define EPOLLERR 0x008u
#define EPOLLHUP 0x010u
#define EPOLLRDHUP 0x2000u
#define EPOLLEXCLUSIVE (1u << 28)
#define EPOLLWAKEUP (1u << 29)
#define EPOLLONESHOT (1u << 30)
#define EPOLLET (1u << 31)
#ifndef CLOCK_REALTIME
#define CLOCK_REALTIME 0
#define CLOCK_MONOTONIC 1
#define CLOCK_BOOTTIME 7
#endif
#ifndef EPERM
#define EPERM 1
#endif
#ifndef EFAULT
#define EFAULT 14
#endif
#ifndef ELOOP
#define ELOOP 40
#endif
#ifndef F_GETFD
#define F_GETFD 1
#endif

WALI(SYS_eventfd) i64 sys_eventfd(u32 initval);
WALI(SYS_eventfd2) i64 sys_eventfd2(u32 initval, int flags);
WALI(SYS_timerfd_create) i64 sys_timerfd_create(int clock, int flags);
WALI(SYS_timerfd_settime) i64 sys_timerfd_settime(int fd, int flags, const struct kitimerspec *value, struct kitimerspec *old);
WALI(SYS_timerfd_gettime) i64 sys_timerfd_gettime(int fd, struct kitimerspec *cur);
WALI(SYS_epoll_create) i64 sys_epoll_create(int size);
WALI(SYS_epoll_create1) i64 sys_epoll_create1(int flags);
WALI(SYS_epoll_ctl) i64 sys_epoll_ctl(int epfd, int op, int fd, struct kepoll_event *ev);
WALI(SYS_epoll_wait) i64 sys_epoll_wait(int epfd, struct kepoll_event *ev, int max, int timeout);
WALI(SYS_epoll_pwait) i64 sys_epoll_pwait(int epfd, struct kepoll_event *ev, int max, int timeout, const u64 *mask, usize size);
WALI(SYS_epoll_pwait2) i64 sys_epoll_pwait2(int epfd, struct kepoll_event *ev, int max, const struct ktimespec *timeout, const u64 *mask, usize size);

// --- event syscalls (end) ------------------------------------------------------------

// --- administration, kernel log, SysV IPC, signalfd (tests/programs/sysmisc.c, ipc.c) ---
#define ESRCH 3
#define E2BIG 7
#define EACCES 13
#define EBUSY 16
#define ENODEV 19
#define EFBIG 27
#define ESPIPE 29
#define EROFS 30
#define ERANGE 34
#define ENOMSG 42
#define EIDRM 43
#define EMSGSIZE 90
#define EPROTOTYPE 91
#define EOPNOTSUPP 95
struct kiovec {
  void *base;
  usize len;
};
struct kmsghdr {
  void *name;
  u32 namelen;
  struct kiovec *iov;
  i32 iovlen, pad1;
  void *control;
  u32 controllen;
  i32 pad2, flags;
};
struct ksockaddr_un {
  u16 family;
  char path[108];
};
struct kstatfs {
  i64 type, bsize;
  u64 blocks, bfree, bavail, files, ffree;
  i32 fsid[2];
  i64 namelen, frsize, flags, spare[4];
};
struct kipc_perm {
  i32 key;
  u32 uid, gid, cuid, cgid, mode;
  i32 seq, pad;
  i64 pad1, pad2;
};
struct kmsqid_ds {
  struct kipc_perm perm;
  i64 stime, rtime, ctime;
  u64 cbytes, qnum, qbytes;
  i32 lspid, lrpid;
  u64 unused[2];
};
struct ksemid_ds {
  struct kipc_perm perm;
  i64 otime, ctime;
  u64 nsems;
  i64 unused[2];
};
struct kshmid_ds {
  struct kipc_perm perm;
  u32 segsz;
  i64 atime, dtime, ctime;
  i32 cpid, lpid;
  u64 nattch, pad[2];
};
struct ksembuf {
  u16 num;
  i16 op, flg;
};
struct ksignalfd_siginfo {
  u32 signo;
  i32 err, code;
  u32 pid, uid;
  u8 rest[108];
};
#define IPC_PRIVATE 0
#define IPC_CREAT 01000
#define IPC_EXCL 02000
#define IPC_NOWAIT 04000
#define IPC_RMID 0
#define IPC_SET 1
#define IPC_STAT 2
#define IPC_INFO 3
#define MSG_STAT 11
#define MSG_INFO 12
#define MSG_NOERROR 010000
#define MSG_EXCEPT 020000
#define SEM_UNDO 0x1000
#define GETPID 11
#define GETVAL 12
#define GETALL 13
#define GETNCNT 14
#define SETVAL 16
#define SETALL 17
#define SHM_INFO 14
#define MS_RDONLY 1
#define MS_REMOUNT 32
#define MS_BIND 4096
#define MNT_DETACH 2
#define SCHED_OTHER 0
#define SCHED_FIFO 1
#define SCHED_BATCH 3
#define SFD_NONBLOCK O_NONBLOCK
WALI(SYS_sendfile) i64 sys_sendfile(int out, int in, i64 *offset, usize count);
WALI(SYS_sendmsg) i64 sys_sendmsg(int fd, const struct kmsghdr *msg, int flags);
WALI(SYS_recvmsg) i64 sys_recvmsg(int fd, struct kmsghdr *msg, int flags);
WALI(SYS_syslog) i64 sys_syslog(int type, char *buf, int len);
WALI(SYS_statfs) i64 sys_statfs(const char *path, struct kstatfs *buf);
WALI(SYS_fstatfs) i64 sys_fstatfs(int fd, struct kstatfs *buf);
WALI(SYS_mount) i64 sys_mount(const char *src, const char *target, const char *type, u64 flags, const void *data);
WALI(SYS_umount2) i64 sys_umount2(const char *target, int flags);
WALI(SYS_sethostname) i64 sys_sethostname(const char *name, usize len);
WALI(SYS_setdomainname) i64 sys_setdomainname(const char *name, usize len);
WALI(SYS_clock_settime) i64 sys_clock_settime(int clock, const struct ktimespec *ts);
WALI(SYS_setuid) i64 sys_setuid(int uid);
WALI(SYS_getpriority) i64 sys_getpriority(int which, int who);
WALI(SYS_setpriority) i64 sys_setpriority(int which, int who, int prio);
WALI(SYS_sched_getscheduler) i64 sys_sched_getscheduler(int pid);
WALI(SYS_sched_setscheduler) i64 sys_sched_setscheduler(int pid, int policy, const int *param);
WALI(SYS_sched_getparam) i64 sys_sched_getparam(int pid, int *param);
WALI(SYS_sched_get_priority_max) i64 sys_sched_get_priority_max(int policy);
WALI(SYS_sched_get_priority_min) i64 sys_sched_get_priority_min(int policy);
WALI(SYS_sched_getaffinity) i64 sys_sched_getaffinity(int pid, usize size, void *mask);
WALI(SYS_sched_setaffinity) i64 sys_sched_setaffinity(int pid, usize size, const void *mask);
WALI(SYS_sched_rr_get_interval) i64 sys_sched_rr_get_interval(int pid, struct ktimespec *ts);
WALI(SYS_reboot) i64 sys_reboot(int magic1, int magic2, u32 cmd, void *arg);
WALI(SYS_swapon) i64 sys_swapon(const char *path, int flags);
WALI(SYS_swapoff) i64 sys_swapoff(const char *path);
WALI(SYS_acct) i64 sys_acct(const char *path);
WALI(SYS_pivot_root) i64 sys_pivot_root(const char *new_root, const char *put_old);
WALI(SYS_unshare) i64 sys_unshare(int flags);
WALI(SYS_setns) i64 sys_setns(int fd, int nstype);
WALI(SYS_readahead) i64 sys_readahead(int fd, i64 offset, usize count);
WALI(SYS_fadvise) i64 sys_fadvise(int fd, i64 offset, i64 len, int advice);
WALI(SYS_syncfs) i64 sys_syncfs(int fd);
WALI(SYS_adjtimex) i64 sys_adjtimex(void *buf);
WALI(SYS_signalfd4) i64 sys_signalfd4(int fd, const u64 *mask, usize size, int flags);
WALI(SYS_rt_sigtimedwait) i64 sys_rt_sigtimedwait(const u64 *set, void *info, const struct ktimespec *timeout, usize size);
WALI(SYS_msgget) i64 sys_msgget(int key, int flags);
WALI(SYS_msgsnd) i64 sys_msgsnd(int id, const void *msg, usize size, int flags);
WALI(SYS_msgrcv) i64 sys_msgrcv(int id, void *msg, usize size, i64 type, int flags);
WALI(SYS_msgctl) i64 sys_msgctl(int id, int cmd, void *buf);
WALI(SYS_semget) i64 sys_semget(int key, int nsems, int flags);
WALI(SYS_semop) i64 sys_semop(int id, struct ksembuf *ops, usize nops);
WALI(SYS_semtimedop) i64 sys_semtimedop(int id, struct ksembuf *ops, usize nops, const struct ktimespec *timeout);
WALI(SYS_semctl) i64 sys_semctl(int id, int num, int cmd, void *arg);
WALI(SYS_shmget) i64 sys_shmget(int key, usize size, int flags);
WALI(SYS_shmat) i64 sys_shmat(int id, const void *addr, int flags);
WALI(SYS_shmdt) i64 sys_shmdt(const void *addr);
WALI(SYS_shmctl) i64 sys_shmctl(int id, int cmd, void *buf);
// --- end administration, kernel log, SysV IPC, signalfd ---------------------------------

// --- tiny libc ---------------------------------------------------------------------

static usize strlen(const char *s) {
  usize n = 0;
  while (s[n]) n++;
  return n;
}

static int strcmp(const char *a, const char *b) {
  while (*a && *a == *b) a++, b++;
  return (u8)*a - (u8)*b;
}

static int strncmp(const char *a, const char *b, usize n) {
  while (n && *a && *a == *b) a++, b++, n--;
  return n ? (u8)*a - (u8)*b : 0;
}

void *memcpy(void *dst, const void *src, usize n) {
  u8 *d = dst;
  const u8 *s = src;
  while (n--) *d++ = *s++;
  return dst;
}

void *memset(void *dst, int c, usize n) {
  u8 *d = dst;
  while (n--) *d++ = (u8)c;
  return dst;
}

static int memcmp(const void *a, const void *b, usize n) {
  const u8 *x = a, *y = b;
  for (; n; n--, x++, y++)
    if (*x != *y) return *x - *y;
  return 0;
}

static char **environ;

static char *getenv(const char *name) {
  usize n = strlen(name);
  for (char **e = environ; e && *e; e++)
    if (!strncmp(*e, name, n) && (*e)[n] == '=') return *e + n + 1;
  return NULL;
}

// Bump allocator backed by anonymous mmap.
static char *heap_cur, *heap_end;
static void *alloc(usize n) {
  n = (n + 15) & ~15u;
  if (heap_cur + n > heap_end) {
    usize chunk = n > 65536 ? n : 65536;
    i64 p = sys_mmap(NULL, chunk, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (p < 0) sys_exit_group(120);
    heap_cur = (char *)(usize)p;
    heap_end = heap_cur + chunk;
  }
  void *r = heap_cur;
  heap_cur += n;
  return r;
}

// Buffered formatted output: %s %d %u %x %c %l (i64) %%.
static char out_buf[1024];
static usize out_len;
static int out_fd = 1;

static void flush(void) {
  usize off = 0;
  while (off < out_len) {
    i64 n = sys_write(out_fd, out_buf + off, out_len - off);
    if (n <= 0) break;
    off += (usize)n;
  }
  out_len = 0;
}

static void emit(char c) {
  if (out_len == sizeof out_buf) flush();
  out_buf[out_len++] = c;
}

static void emit_num(u64 v, unsigned base, int neg) {
  char tmp[24];
  int n = 0;
  do {
    unsigned d = (unsigned)(v % base);
    tmp[n++] = (char)(d < 10 ? '0' + d : 'a' + d - 10);
    v /= base;
  } while (v);
  if (neg) emit('-');
  while (n) emit(tmp[--n]);
}

static void vprint(const char *fmt, __builtin_va_list ap) {
  for (; *fmt; fmt++) {
    if (*fmt != '%') {
      emit(*fmt);
      continue;
    }
    switch (*++fmt) {
      case 's': {
        const char *s = __builtin_va_arg(ap, const char *);
        if (!s) s = "(null)";
        while (*s) emit(*s++);
        break;
      }
      case 'd': {
        int v = __builtin_va_arg(ap, int);
        emit_num(v < 0 ? (u64)(-(i64)v) : (u64)v, 10, v < 0);
        break;
      }
      case 'u':
        emit_num(__builtin_va_arg(ap, unsigned), 10, 0);
        break;
      case 'x':
        emit_num(__builtin_va_arg(ap, unsigned), 16, 0);
        break;
      case 'o':
        emit_num(__builtin_va_arg(ap, unsigned), 8, 0);
        break;
      case 'l': {
        i64 v = __builtin_va_arg(ap, i64);
        emit_num(v < 0 ? (u64)(-v) : (u64)v, 10, v < 0);
        break;
      }
      case 'c':
        emit((char)__builtin_va_arg(ap, int));
        break;
      case '%':
        emit('%');
        break;
      default:
        emit('%');
        emit(*fmt);
    }
  }
}

static void print(const char *fmt, ...) {
  __builtin_va_list ap;
  __builtin_va_start(ap, fmt);
  vprint(fmt, ap);
  __builtin_va_end(ap);
  flush();
}

static void eprint(const char *fmt, ...) {
  __builtin_va_list ap;
  flush();
  out_fd = 2;
  __builtin_va_start(ap, fmt);
  vprint(fmt, ap);
  __builtin_va_end(ap);
  flush();
  out_fd = 1;
}

static void exit(int code) {
  flush();
  wali_proc_exit(code);
  for (;;) {
  }
}

#define CHECK(cond)                                              \
  do {                                                           \
    if (!(cond)) {                                               \
      eprint("CHECK failed: %s (%s:%d)\n", #cond, __FILE__, __LINE__); \
      exit(99);                                                  \
    }                                                            \
  } while (0)

static void sleep_ms(int ms) {
  struct ktimespec ts = {ms / 1000, (i64)(ms % 1000) * 1000000};
  sys_nanosleep(&ts, NULL);
}

static void set_handler(int sig, void (*fn)(int), u64 flags) {
  struct ksigaction sa;
  memset(&sa, 0, sizeof sa);
  sa.handler = (u32)(usize)fn;
  sa.flags = flags;
  sys_rt_sigaction(sig, &sa, NULL, 8);
}

// --- thread entry (begin) ------------------------------------------------------------
// A program that defines WALI_THREADS before including this header gets
// thread_trampoline, the entry point to pass to wali_thread_spawn(). A new
// thread starts in a fresh instance of the module whose shadow-stack pointer
// still has the main thread's initial value; before any C code runs, the
// trampoline points it at the stack whose top is the first word (u32) of the
// argument, then calls the program's `void thread_main(int tid, T *arg)`.
#ifdef WALI_THREADS
__asm__(".globaltype __stack_pointer, i32\n"
        ".functype thread_main (i32, i32) -> ()\n"
        ".globl thread_trampoline\n"
        ".type thread_trampoline,@function\n"
        "thread_trampoline:\n"
        ".functype thread_trampoline (i32, i32) -> ()\n"
        "local.get 1\n"
        "i32.load 0\n"
        "global.set __stack_pointer\n"
        "local.get 0\n"
        "local.get 1\n"
        "call thread_main\n"
        "end_function\n");
void thread_trampoline(int tid, void *arg);
#endif
// --- thread entry (end) --------------------------------------------------------------

// --- program start-up ----------------------------------------------------------------

int app_main(int argc, char **argv);

__attribute__((export_name("_start"))) void _start(void) {
  if (wali_init()) wali_proc_exit(121);

  int argc = (int)wali_get_argc();
  char **argv = alloc((usize)(argc + 1) * sizeof(char *));
  for (int i = 0; i < argc; i++) {
    argv[i] = alloc(wali_get_argv_len((u32)i) + 1);
    wali_copy_argv(argv[i], (u32)i);
  }
  argv[argc] = NULL;

  // The initial environment arrives as a file of NAME=value lines.
  char path[256];
  char **envp = alloc(257 * sizeof(char *));
  int envc = 0;
  if (wali_get_init_envfile(path, sizeof path)) {
    int fd = (int)sys_open(path, O_RDONLY, 0);
    if (fd >= 0) {
      struct kstat st;
      if (sys_fstat(fd, &st) == 0 && st.size > 0) {
        char *buf = alloc((usize)st.size + 1);
        i64 n = sys_read(fd, buf, (usize)st.size);
        if (n < 0) n = 0;
        buf[n] = 0;
        char *line = buf;
        for (i64 i = 0; i <= n && envc < 256; i++) {
          if (buf[i] == '\n' || (i == n && line < buf + i)) {
            buf[i] = 0;
            if (*line) envp[envc++] = line;
            line = buf + i + 1;
          }
        }
      }
      sys_close(fd);
    }
  }
  envp[envc] = NULL;
  environ = envp;

  exit(app_main(argc, argv));
}

#endif
