// /dev/webcodecs: the commands the kernel takes on a codec session
// (kernel/webcodecs.ts), as ABI-neutral ioctl requests. Each ABI adapter
// maps its own request numbers and structures to these and plain values;
// WALI's are in runtime/wali/webcodecs.ts, the C header is
// userland/include/h5box-webcodecs.h.

export const WC = {
  /** { kind, config: "key=value ...", description?, query } -> 0 */
  CONFIGURE: 0x5701,
  /** An input (raw frame, audio or packet) -> 0 */
  SEND: 0x5702,
  /** { timeout, format, planes } -> the next output's description; copied when the planes take it */
  RECV: 0x5703,
  /** Starts draining: an end-of-stream marker follows the last output. */
  FLUSH: 0x5704,
  /** Drops all inputs and outputs and configures the codec afresh. */
  RESET: 0x5705,
  /** -> the session's state, queues, the encoder's decoder configuration, the last error */
  STATUS: 0x5706,
} as const;

/** Session kinds: the WebCodecs interface a session drives. */
export const WC_KINDS = ['video-encoder', 'video-decoder', 'audio-encoder', 'audio-decoder'] as const;
export type CodecKind = (typeof WC_KINDS)[number];
