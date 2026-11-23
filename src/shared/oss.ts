// /dev/dsp (kernel/dsp.ts): the Open Sound System's playback interface as Linux has it. The ioctl requests are
// Linux's own numbers, the same for every ABI; their arguments reach the kernel as plain values (ints, or the
// fields of audio_buf_info and count_info), which each ABI adapter reads and writes (WALI's: runtime/wali/oss.ts).

/** A Linux ioctl request: direction (1 write, 2 read, 3 both), type 'P', number, argument size. */
const ioc = (dir: number, nr: number, size: number): number => ((dir << 30) | (size << 16) | (0x50 << 8) | nr) >>> 0;
const INT = 4;
const BUF_INFO = 16;
const COUNT_INFO = 12;

export const SNDCTL = {
  DSP_RESET: ioc(0, 0, 0),
  DSP_SYNC: ioc(0, 1, 0),
  DSP_SPEED: ioc(3, 2, INT),
  DSP_STEREO: ioc(3, 3, INT),
  DSP_GETBLKSIZE: ioc(3, 4, INT),
  DSP_SETFMT: ioc(3, 5, INT),
  DSP_CHANNELS: ioc(3, 6, INT),
  DSP_POST: ioc(0, 8, 0),
  DSP_SETFRAGMENT: ioc(3, 10, INT),
  DSP_GETFMTS: ioc(2, 11, INT),
  DSP_GETOSPACE: ioc(2, 12, BUF_INFO),
  DSP_GETISPACE: ioc(2, 13, BUF_INFO),
  DSP_NONBLOCK: ioc(0, 14, 0),
  DSP_GETCAPS: ioc(2, 15, INT),
  DSP_GETTRIGGER: ioc(2, 16, INT),
  DSP_SETTRIGGER: ioc(1, 16, INT),
  DSP_GETIPTR: ioc(2, 17, COUNT_INFO),
  DSP_GETOPTR: ioc(2, 18, COUNT_INFO),
  DSP_SETDUPLEX: ioc(0, 22, 0),
  DSP_GETODELAY: ioc(2, 23, INT),
  PCM_READ_RATE: ioc(2, 2, INT),
  PCM_READ_BITS: ioc(2, 5, INT),
  PCM_READ_CHANNELS: ioc(2, 6, INT),
} as const;

/**
 * Not Linux's: a write whose bytes the kernel reads from the caller's memory ([addr, size]), so that they are
 * copied once, into the ring (kernel/dsp.ts). An ABI adapter sends it for a descriptor it has seen take a request of
 * SNDCTL; any other file answers ENOTTY, and the adapter writes as usual.
 */
export const OSS_WRITE = ioc(1, 0xf0, 8);

/** Sample formats (AFMT_*): the two the device plays. */
export const AFMT_QUERY = 0;
export const AFMT_U8 = 0x08;
export const AFMT_S16_LE = 0x10;
/** SNDCTL_DSP_GETCAPS: DSP_CAP_TRIGGER, revision 1. */
export const DSP_CAPS = 0x1000 | 1;
/** SNDCTL_DSP_SETTRIGGER, GETTRIGGER. */
export const PCM_ENABLE_OUTPUT = 2;

/** audio_buf_info. */
export interface BufInfo {
  fragments: number;
  fragstotal: number;
  fragsize: number;
  bytes: number;
}
/** count_info. */
export interface CountInfo {
  bytes: number;
  blocks: number;
  ptr: number;
}
