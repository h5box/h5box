// /dev/dsp streams past MAX_STREAMS: each round opens the device, asks for the largest buffer at 8 kHz u8 mono
// (1 MiB, about 131 s of sound), fills it, and closes it; a close drains (the stream plays on), so the device's
// count of open files goes down while the stream and its AudioContext stay.
//   dspspam ROUNDS
#include "wali.h"

#define OSS(dir, nr, size) ((int)(((u32)(dir) << 30) | ((u32)(size) << 16) | (0x50u << 8) | (nr)))
#define SNDCTL_DSP_SPEED OSS(3, 2, 4)
#define SNDCTL_DSP_SETFRAGMENT OSS(3, 10, 4)

static int number(const char *s) {
  int v = 0;
  for (; *s >= '0' && *s <= '9'; s++) v = v * 10 + (*s - '0');
  return v;
}

int app_main(int argc, char **argv) {
  int rounds = argc > 1 ? number(argv[1]) : 64;
  static u8 silence[1 << 20];
  memset(silence, 0x80, sizeof silence);
  int opened = 0;
  for (int i = 0; i < rounds; i++) {
    int fd = (int)sys_open("/dev/dsp", O_WRONLY, 0);
    if (fd < 0) {
      print("round %d: open %d\n", i, fd);
      break;
    }
    int frag = (0x7ffe << 16) | 15;
    sys_ioctl(fd, SNDCTL_DSP_SETFRAGMENT, &frag);
    int rate = 8000;
    sys_ioctl(fd, SNDCTL_DSP_SPEED, &rate);
    i64 n = sys_write(fd, silence, sizeof silence);
    if (n < 0) print("round %d: write %d\n", i, (int)n);
    sys_close(fd);
    opened++;
  }
  print("dspspam: %d streams opened, filled and closed\n", opened);
  return 0;
}
