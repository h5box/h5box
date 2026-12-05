// Interval timers on CPU time (ITIMER_VIRTUAL, ITIMER_PROF), against what Linux
// does and what its man page promises:
//
//   itimer einval   setitimer() refuses a timeval with tv_sec < 0 or tv_usec
//                   outside [0, 999999], in it_value or it_interval, and arms nothing
//   itimer early    a timer never expires before the CPU time asked for
//   itimer period   a periodic timer runs from its last expiry: as many signals
//                   as periods in the CPU time used (fewer if each period ran
//                   from the kernel's sample that saw the last expiry)
//
// The process spins in one thread, so its CPU time is never more than the
// time on the monotonic clock (in h5box they are the same while it runs): an
// expiry sooner on that clock than asked is an early one, however loaded the
// machine. The periods are counted against the process's own CPU time.
#include "wali.h"

struct ktimeval {
  i64 sec, usec;
};
struct kitimerval {
  struct ktimeval interval, value;
};
struct krusage {
  struct ktimeval utime, stime;
  i64 rest[14];
};

WALI(SYS_setitimer) i64 sys_setitimer(int which, const struct kitimerval *value, struct kitimerval *old);
WALI(SYS_getitimer) i64 sys_getitimer(int which, struct kitimerval *cur);
WALI(SYS_getrusage) i64 sys_getrusage(int who, struct krusage *ru);

#define ITIMER_REAL 0
#define ITIMER_VIRTUAL 1
#define ITIMER_PROF 2
#define SIGVTALRM 26
#define SIGPROF 27

static volatile u64 spins;
static volatile int fired;
static volatile i64 fired_at;

static i64 now_us(void) {
  struct ktimespec ts;
  sys_clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.sec * 1000000 + ts.nsec / 1000;
}

/** The process's CPU time that the timer counts: user time for ITIMER_VIRTUAL, user and system for ITIMER_PROF. */
static i64 cpu_us(int which) {
  struct krusage ru;
  CHECK(sys_getrusage(0, &ru) == 0);
  i64 t = ru.utime.sec * 1000000 + ru.utime.usec;
  if (which == ITIMER_PROF) t += ru.stime.sec * 1000000 + ru.stime.usec;
  return t;
}

static i64 arm(int which, i64 vs, i64 vus, i64 is, i64 ius) {
  struct kitimerval it = {{is, ius}, {vs, vus}};
  return sys_setitimer(which, &it, NULL);
}

static i64 armed_us(int which) {
  struct kitimerval cur;
  CHECK(sys_getitimer(which, &cur) == 0);
  return cur.value.sec * 1000000 + cur.value.usec;
}

static void on_timer(int sig) {
  fired_at = now_us();
  fired++;
}

static void spin_us(i64 us) {
  for (i64 end = now_us() + us; now_us() < end;)
    for (int i = 0; i < 1000; i++) spins++;
}

static const char *const names[] = {"ITIMER_REAL", "ITIMER_VIRTUAL", "ITIMER_PROF"};

// --- itimer einval -------------------------------------------------------------------------

static void refused(int which, i64 vs, i64 vus, i64 is, i64 ius) {
  i64 r = arm(which, vs, vus, is, ius);
  if (r != -EINVAL) {
    eprint("%s value {%l, %l} interval {%l, %l}: %l, not -EINVAL\n", names[which], vs, vus, is, ius, r);
    exit(99);
  }
  // Refused, so nothing is armed.
  CHECK(armed_us(which) == 0);
}

static void einval(void) {
  for (int which = ITIMER_REAL; which <= ITIMER_PROF; which++) {
    refused(which, 0, 1000000, 0, 0);
    refused(which, 1, -1, 0, 0);
    refused(which, -1, 0, 0, 0);
    refused(which, -1, 2000000, 0, 0); // a positive time all the same
    refused(which, 1, 0, 0, 1000000);
    refused(which, 1, 0, -1, 0);
    // The largest tv_usec is taken.
    CHECK(arm(which, 0, 999999, 0, 999999) == 0);
    CHECK(armed_us(which) > 0);
    CHECK(arm(which, 0, 0, 0, 0) == 0);
  }
  struct kitimerval cur;
  CHECK(arm(3, 1, 0, 0, 0) == -EINVAL);
  CHECK(sys_getitimer(3, &cur) == -EINVAL);
  CHECK(sys_getitimer(-1, &cur) == -EINVAL);
  print("einval: setitimer refuses tv_sec < 0 and tv_usec outside [0, 999999], and arms nothing\n");
}

// --- itimer early --------------------------------------------------------------------------

/** For the rounding of the clocks (the kernel's in ms as a double, times in microseconds). */
#define SLACK_US 500

static void early(void) {
  set_handler(SIGVTALRM, on_timer, SA_RESTART);
  set_handler(SIGPROF, on_timer, SA_RESTART);
  i64 least = (i64)1 << 40;
  int runs = 0;
  for (int which = ITIMER_VIRTUAL; which <= ITIMER_PROF; which++) {
    for (int ms = 5; ms <= 20; ms += 15) {
      for (int i = 0; i < 10; i++) {
        // Armed at other points between two of the kernel's 10 ms samples each time.
        spin_us((i * 2630 + ms * 100) % 10000);
        fired = 0;
        i64 t0 = now_us();
        CHECK(arm(which, 0, ms * 1000, 0, 0) == 0);
        while (!fired) spins++;
        i64 took = fired_at - t0;
        if (took < ms * 1000 - SLACK_US) {
          eprint("%s of %d ms expired after %l us\n", names[which], ms, took);
          exit(99);
        }
        if (took - ms * 1000 < least) least = took - ms * 1000;
        runs++;
      }
    }
  }
  print("early: %d expiries, none before the time asked for (closest %l us after)\n", runs, least);
}

// --- itimer period -------------------------------------------------------------------------

#define PERIOD_MS 25
#define SPAN_MS 1000

static void period(int which) {
  int sig = which == ITIMER_VIRTUAL ? SIGVTALRM : SIGPROF;
  set_handler(sig, on_timer, SA_RESTART);
  fired = 0;
  i64 c0 = cpu_us(which);
  CHECK(arm(which, 0, PERIOD_MS * 1000, 0, PERIOD_MS * 1000) == 0);
  i64 used;
  do {
    // Without the kernel in between (the monotonic clock is read in the process): a kernel kept busy by the
    // process's own calls samples late, and a sample late by more than a period skips one.
    spin_us(10000);
    used = cpu_us(which) - c0;
  } while (used < SPAN_MS * 1000);
  CHECK(arm(which, 0, 0, 0, 0) == 0);
  int n = fired;
  // Deadlines a period apart: no more signals than periods (one more for the rounding), and no fewer than nine in ten
  // of them (the kernel samples CPU time every 10 ms; a sample late by more than a period skips one). Counted from the
  // sample that saw the last expiry instead, a period of 25 ms takes 30 or more: 33 signals or fewer.
  i64 periods = used / (PERIOD_MS * 1000);
  if (n > periods + 1 || n * 10 < periods * 9) {
    eprint("%s every %d ms: %d signals in %l ms of CPU time\n", names[which], PERIOD_MS, n, used / 1000);
    exit(99);
  }
  print("period: %s every %d ms, %d signals in %l ms of CPU time\n", names[which], PERIOD_MS, n, used / 1000);
}

int app_main(int argc, char **argv) {
  const char *mode = argc > 1 ? argv[1] : "";
  if (!strcmp(mode, "einval")) einval();
  else if (!strcmp(mode, "early")) early();
  else if (!strcmp(mode, "period")) {
    period(ITIMER_VIRTUAL);
    period(ITIMER_PROF);
  } else {
    eprint("usage: itimer einval|early|period\n");
    return 2;
  }
  return 0;
}
