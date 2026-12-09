// Memory reuse: nothing a process leaves in its memory is visible to the next.
//
//   reuse dirty   marks its static data, the deep end of its stack, its heap
//                 and a large mapping, half of it handed back, then exits
//                 (what it writes is its own: the kernel wipes what it handed
//                 out, not what a stray pointer reaches past that); also a
//                 mapping made without access and given it before marking,
//                 and a marked one reserved over without access (PROT_NONE)
//   reuse check   verifies that it sees none of that: its memory reads as a
//                 fresh one would, and no 64 bytes of it anywhere are marked
//                 (prints the memory size it was given)
//   reuse fork    a forked child sees exactly its parent's memory: same size,
//                 same contents; what the parent reserved without access
//                 reads as zero once the child gives it access
//   reuse spin    marks memory forever (to be killed while in user code)
//   reuse futex   waits on a futex forever (to be killed while blocked)
#include "wali.h"

#define MARK 0x5a
#define BIG (8u << 20)
#define STACK_PROBE (64u * 1024) // the deep end of the stack, never used here

extern u8 __stack_low; // linker-defined: lowest address of the shadow stack

static u8 bss[64 * 1024];
static u32 data_word = 0x1234;

static u8 *map(usize len) {
  i64 p = sys_mmap(NULL, len, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  CHECK(p > 0);
  return (u8 *)(usize)p;
}

// A reservation: no access, so the kernel need not clear what it held until it is given access.
static u8 *reserve(usize len) {
  i64 p = sys_mmap(NULL, len, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  CHECK(p > 0);
  return (u8 *)(usize)p;
}

static void give_access(u8 *p, usize len) { CHECK(sys_mprotect(p, len, PROT_READ | PROT_WRITE) == 0); }

// Marked, then reserved over without access: what it held is still there, never to be read.
static u8 *reserve_over_marked(usize len) {
  u8 *p = map(len);
  memset(p, MARK, len);
  CHECK(sys_mmap(p, len, PROT_NONE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED, -1, 0) == (i64)(usize)p);
  return p;
}

#define RESERVED (256u << 10)

// Reserved past any hole (so fresh) and given access in its middle only, far from all else written.
static u8 *reserve_and_use(void) {
  u8 *p = reserve(BIG) + BIG / 4;
  give_access(p, RESERVED);
  return p;
}

static usize memory_top(void) { return (usize)__builtin_wasm_memory_size(0) * 65536; }

static u8 *heap_mark; // marked by dirty(), on its heap

static void dirty(void) {
  memset(bss, MARK, sizeof bss);
  data_word = 0xdead;
  memset(&__stack_low, MARK, STACK_PROBE);
  heap_mark = alloc(4096);
  memset(heap_mark, MARK, 4096);
  u8 *big = map(BIG);
  memset(big, MARK, BIG);
  CHECK(sys_munmap(big + BIG / 2, BIG / 2) == 0);
  memset(reserve_and_use(), MARK, RESERVED);
  reserve_over_marked(RESERVED);
}

static int all_zero(const u8 *p, usize len) {
  for (usize i = 0; i < len; i++)
    if (p[i]) return 0;
  return 1;
}

// Whether 64 aligned bytes anywhere in [64, top) are all MARK: what dirty()
// writes, where this program itself never writes it (its own stack included).
static int marked(usize top) {
  const u64 mark = 0x0101010101010101ull * MARK;
  for (usize a = 64; a < top; a += 64) {
    const volatile u64 *w = (const volatile u64 *)a;
    int all = 1;
    for (int i = 0; i < 8 && all; i++) all = w[i] == mark;
    if (all) return 1;
  }
  return 0;
}

static int fork_check(void) {
  dirty();
  u8 *pattern = map(1 << 20);
  for (usize i = 0; i < (1 << 20); i++) pattern[i] = (u8)(i * 7);
  // Reserved, given access and written: the child has it as any other mapping.
  u8 *late = reserve_and_use();
  for (usize i = 0; i < RESERVED; i++) late[i] = (u8)(i * 11);
  // Reserved and never given access, fresh or over what was marked: zero to the child once it gives access.
  u8 *none = reserve(RESERVED);
  u8 *stale = reserve_over_marked(RESERVED);
  int fds[2];
  CHECK(sys_pipe(fds) == 0);
  int pid = (int)sys_fork();
  CHECK(pid >= 0);
  if (pid == 0) {
    CHECK(data_word == 0xdead && bss[0] == MARK && bss[sizeof bss - 1] == MARK);
    CHECK(heap_mark[4095] == MARK && (&__stack_low)[0] == MARK);
    for (usize i = 0; i < (1 << 20); i++) CHECK(pattern[i] == (u8)(i * 7));
    for (usize i = 0; i < RESERVED; i++) CHECK(late[i] == (u8)(i * 11));
    give_access(none, RESERVED);
    give_access(stale, RESERVED);
    CHECK(all_zero(none, RESERVED) && all_zero(stale, RESERVED));
    usize top = memory_top();
    CHECK(sys_write(fds[1], &top, sizeof top) == sizeof top);
    exit(0);
  }
  // The parent's memory may have grown during fork itself (runtime state).
  usize child_top = 0;
  CHECK(sys_read(fds[0], &child_top, sizeof child_top) == sizeof child_top);
  CHECK(child_top == memory_top());
  int st = 0;
  CHECK(sys_wait4(pid, &st, 0, NULL) == pid);
  CHECK(WIFEXITED(st) && WEXITSTATUS(st) == 0);
  give_access(stale, RESERVED);
  CHECK(all_zero(stale, RESERVED));
  print("fork ok pages=%u\n", child_top / 65536);
  return 0;
}

int app_main(int argc, char **argv) {
  const char *mode = argc > 1 ? argv[1] : "check";
  if (!strcmp(mode, "dirty")) {
    dirty();
    print("dirty pages=%u\n", memory_top() / 65536);
    return 0;
  }
  if (!strcmp(mode, "spin")) {
    dirty();
    print("spinning\n");
    for (usize i = 0;; i++) ((volatile u8 *)bss)[i % sizeof bss] = MARK;
  }
  if (!strcmp(mode, "futex")) {
    static int word;
    dirty();
    print("waiting\n");
    for (;;) sys_futex(&word, FUTEX_WAIT, 0, NULL, NULL, 0);
  }
  if (!strcmp(mode, "fork")) return fork_check();
  CHECK(data_word == 0x1234);
  CHECK(all_zero(bss, sizeof bss));
  CHECK(all_zero(&__stack_low, STACK_PROBE));
  usize top = memory_top();
  CHECK(all_zero((u8 *)heap_cur, top - (usize)heap_cur));
  CHECK(all_zero(map(BIG), BIG));
  u8 *late = reserve(RESERVED);
  give_access(late, RESERVED);
  CHECK(all_zero(late, RESERVED));
  CHECK(!marked(memory_top()));
  print("check ok pages=%u\n", top / 65536);
  return 0;
}
