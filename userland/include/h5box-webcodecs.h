/*
 * /dev/webcodecs: the browser's media codecs (WebCodecs) for programs in an
 * h5box. Each open() of the device is one codec session.
 *
 *   int fd = open(WC_DEVICE, O_RDWR);           ENOENT: the host has no WebCodecs
 *   ioctl(fd, WC_IOC_CONFIGURE, &config);      EOPNOTSUPP: not this codec here
 *   ioctl(fd, WC_IOC_SEND, &in);               a raw frame, audio or a packet
 *   ioctl(fd, WC_IOC_RECV, &out);              a packet, frame or audio; WC_EOS after a flush
 *   ioctl(fd, WC_IOC_FLUSH);                   drain: WC_EOS follows the last output
 *   ioctl(fd, WC_IOC_RESET);                   drop everything, start afresh
 *   close(fd);
 *
 * Data is never copied through the kernel: wc_plane names ranges of the
 * program's own memory, which the browser reads a frame from or writes one
 * into, once. poll() reports POLLIN when an output (or WC_EOS) can be
 * received, POLLOUT when an input can be sent, POLLERR after the codec
 * failed (WC_IOC_STATUS says why; WC_IOC_RESET or WC_IOC_CONFIGURE starts
 * it again). Waits end with EINTR on a signal.
 *
 * Errors: EINVAL (bad configuration text or arguments, not configured),
 * EOPNOTSUPP (codec or conversion not supported), EAGAIN (nothing to receive
 * or no room to send within timeout_ms), EBUSY (draining, or configuring),
 * EBADMSG (the decoder rejected a packet: a key frame expected), ENOSPC
 * (WC_IOC_RECV: the planes are too small; the output stays, its description
 * filled in), EFAULT (a plane outside the program's memory), EIO (the
 * codec failed).
 */
#ifndef H5BOX_WEBCODECS_H
#define H5BOX_WEBCODECS_H

#include <stdint.h>

#define WC_DEVICE "/dev/webcodecs"

/* wc_config.kind */
#define WC_VIDEO_ENCODER 1
#define WC_VIDEO_DECODER 2
#define WC_AUDIO_ENCODER 3
#define WC_AUDIO_DECODER 4

/* wc_config.flags */
#define WC_CONFIG_QUERY 1 /* only ask whether the host supports it: 0 or EOPNOTSUPP */

/*
 * The configuration is text: WebCodecs member names and values, separated by
 * spaces, newlines or ';'. Dotted names are nested members.
 *   video encoder: codec width height displayWidth displayHeight bitrate framerate
 *                  hardwareAcceleration alpha scalabilityMode bitrateMode latencyMode
 *                  contentHint avc.format hevc.format
 *   video decoder: codec codedWidth codedHeight displayAspectWidth displayAspectHeight
 *                  hardwareAcceleration optimizeForLatency (+ description: avcC, hvcC, ...)
 *   audio encoder: codec sampleRate numberOfChannels bitrate bitrateMode opus.format
 *                  opus.signal opus.application opus.frameDuration opus.complexity
 *                  opus.packetlossperc opus.useinbandfec opus.usedtx aac.format
 *                  flac.blockSize flac.compressLevel
 *   audio decoder: codec sampleRate numberOfChannels (+ description)
 * e.g. "codec=vp09.00.10.08 width=1280 height=720 bitrate=2000000 latencyMode=realtime"
 */
struct wc_config {
  uint32_t kind;
  uint32_t flags;
  uint64_t text;        /* address of the configuration text */
  uint64_t description; /* decoders: the codec's setup bytes (avcC, ...); 0 for none */
  uint32_t text_len;
  uint32_t description_len;
};

/* Formats: WebCodecs VideoPixelFormat, then AudioSampleFormat. 0: none, or the output's own. */
#define WC_FMT_I420 1
#define WC_FMT_I420P10 2
#define WC_FMT_I420P12 3
#define WC_FMT_I420A 4
#define WC_FMT_I420AP10 5
#define WC_FMT_I420AP12 6
#define WC_FMT_I422 7
#define WC_FMT_I422P10 8
#define WC_FMT_I422P12 9
#define WC_FMT_I422A 10
#define WC_FMT_I422AP10 11
#define WC_FMT_I422AP12 12
#define WC_FMT_I444 13
#define WC_FMT_I444P10 14
#define WC_FMT_I444P12 15
#define WC_FMT_I444A 16
#define WC_FMT_I444AP10 17
#define WC_FMT_I444AP12 18
#define WC_FMT_NV12 19
#define WC_FMT_RGBA 20
#define WC_FMT_RGBX 21
#define WC_FMT_BGRA 22
#define WC_FMT_BGRX 23
#define WC_FMT_U8 32
#define WC_FMT_S16 33
#define WC_FMT_S32 34
#define WC_FMT_F32 35
#define WC_FMT_U8P 36
#define WC_FMT_S16P 37
#define WC_FMT_S32P 38
#define WC_FMT_F32P 39

/* wc_buffer.type (WC_IOC_RECV) */
#define WC_PACKET 1
#define WC_VIDEO 2
#define WC_AUDIO 3
#define WC_EOS 4

/* wc_buffer.flags */
#define WC_KEY 1        /* a key frame; send to an encoder: make this one a key frame */
#define WC_NEW_CONFIG 2 /* recv from an encoder: this packet starts a new decoder configuration (WC_IOC_STATUS) */

/* A range of the program's memory. Rows of a picture are `stride` bytes apart. */
struct wc_plane {
  uint64_t data;
  uint32_t stride;
  uint32_t size; /* bytes there: what is sent, or room for what is received */
};

#define WC_MAX_PLANES 8

/*
 * WC_IOC_SEND: an input. Video encoders: format, width, height, planes (one
 * per plane of the format), timestamp, duration, WC_KEY, quantizer (with
 * bitrateMode=quantizer), colour (all four 0: unspecified); coded_width and
 * coded_height when the planes hold more than the picture, such as a size
 * padded to even (some browsers refuse odd sizes for 4:2:0). Audio encoders:
 * format, sample_rate, channels, frames, planes (one per channel if planar).
 * Decoders: the packet in planes[0], timestamp, duration, WC_KEY.
 *
 * WC_IOC_RECV: in, timeout_ms, format (0: the output's own; video: RGBA,
 * RGBX, BGRA, BGRX convert) and the planes to copy to (none: only describe
 * the next output). Out: the description; the output is taken only when it
 * was copied (return 0 with planes given).
 */
struct wc_buffer {
  int64_t timestamp;   /* microseconds */
  int64_t duration;    /* microseconds; 0: unknown */
  int32_t timeout_ms;  /* -1: wait as long as it takes; 0: not at all (and always with O_NONBLOCK) */
  uint32_t type;       /* WC_PACKET, WC_VIDEO, WC_AUDIO, WC_EOS */
  uint32_t flags;      /* WC_KEY, WC_NEW_CONFIG */
  uint32_t format;     /* WC_FMT_* */
  uint32_t size;       /* recv: bytes of the whole output, planes packed tightly */
  uint32_t width, height;             /* video: the visible picture */
  uint32_t coded_width, coded_height; /* send: 0, or the planes' size if larger */
  uint32_t visible_x, visible_y;      /* recv */
  uint32_t display_width, display_height;
  uint32_t sample_rate, channels, frames; /* audio */
  int32_t quantizer;   /* send: per-frame quantizer, -1 for none */
  uint8_t primaries, transfer, matrix; /* colour, ITU-T H.273 code points (2: unspecified) */
  uint8_t range;                      /* 0: unspecified, 1: limited, 2: full */
  uint32_t nplanes;
  uint32_t reserved;
  struct wc_plane planes[WC_MAX_PLANES];
};

/* wc_status.state */
#define WC_STATE_NEW 0
#define WC_STATE_CONFIGURED 1
#define WC_STATE_DRAINING 2
#define WC_STATE_ERROR 3
#define WC_STATE_CONFIGURING 4

struct wc_status {
  uint32_t kind;  /* 0 before configuration */
  uint32_t state;
  uint32_t in_queue;  /* inputs the codec has not taken in yet */
  uint32_t out_queue; /* outputs waiting to be received */
  uint64_t description;      /* in: room for the encoder's decoder description (avcC, ...) */
  uint32_t description_size; /* in: its size; out: the description's length (0: none) */
  uint32_t reserved;
  char codec[64];  /* encoders: the codec string for the decoder (VideoDecoderConfig.codec) */
  char error[192]; /* why the codec failed */
};

#define WC_IOC(dir, nr, size) (((dir) << 30) | ((size) << 16) | ('W' << 8) | (nr))
#define WC_IOC_CONFIGURE WC_IOC(1u, 1, sizeof(struct wc_config))
#define WC_IOC_SEND WC_IOC(1u, 2, sizeof(struct wc_buffer))
#define WC_IOC_RECV WC_IOC(3u, 3, sizeof(struct wc_buffer))
#define WC_IOC_FLUSH WC_IOC(0u, 4, 0)
#define WC_IOC_RESET WC_IOC(0u, 5, 0)
#define WC_IOC_STATUS WC_IOC(3u, 6, sizeof(struct wc_status))

#define WC_PTR(p) ((uint64_t)(uintptr_t)(p))

#endif
