// The box's sound as the embedder sees it (docs/audio.md): box.audio. Programs play through /dev/dsp
// (kernel/dsp.ts); the document where the box runs plays the streams (audio/page.ts, loaded the first time one
// starts); the browser may hold them until a user's gesture, which is what `state` says and resume() is for.
// Written as closures, not a class: it is in h5box.js, whose minifier shortens local names but not properties.

import type { AudioInfo, AudioState } from '../kernel/dsp.ts';
import type { Player } from '../audio/page.ts';
import { E } from '../shared/errno.ts';
import { H5BoxError, type KernelLink, type WorkerLink } from './link.ts';

export type { AudioInfo, AudioState, AudioStreamInfo } from '../kernel/dsp.ts';

export interface BoxAudio {
  /**
   * 'unavailable': no sound here (Node.js without a sink, a lite box); 'idle': no program plays; 'waiting': a program
   * plays, but the browser holds the sound until the user's gesture (see resume()); 'playing'. As last heard from the
   * box, which onState() asks first.
   */
  readonly state: AudioState;
  /** Calls `listener` with the state now and each time it changes; returns what stops it. */
  onState(listener: (state: AudioState) => void): () => void;
  /**
   * For a box on this page: lets the sound out, called in a user's gesture (a click or key handler); a press or a key
   * anywhere on the page does it too. `state` says when it plays.
   *
   * For a box in a frame it does not: this page's gesture is not the frame's, and the call reaches the frame's
   * document without one. Without FrameOptions.allow: ['autoplay'] the sound waits for the user's click in the frame
   * (its display); with it, Chromium plays from the start, and WebKit still waits for such a click: a hidden frame
   * there plays nothing (measured headless; docs/audio.md, frame).
   */
  resume(): Promise<void>;
  /** The volume of all the box's sound, 0 to 1 (default 1): EINVAL for another number. */
  volume: number;
  /** Silences all the box's sound, keeping the volume (default false). */
  muted: boolean;
  /** The state, volume and streams playing now (rate, channels, format, buffer, underruns, latency). */
  info(): Promise<AudioInfo>;
}

/** What H5Box (and a lite box) holds: box.audio, and what tells it of the box. */
export interface AudioControl {
  audio: BoxAudio;
  /** The box's sound changed state (ServiceEvent 'audio'). */
  deliver(state: AudioState): void;
  /** The box is gone: what plays on this page stops. */
  remove(): void;
}

/** The players of the boxes whose sound plays on this page: what resume() calls in the embedder's gesture. */
const players = new WeakMap<object, () => Player | null>();

/**
 * Plays a box's streams on this document, from audio.js and audio.worklet.js at `base`, loaded when its first
 * stream starts: on the page for a box on it, in the frame's document for a box in a frame.
 */
export function playAudio(link: Pick<WorkerLink, 'onAudio'>, base: URL): void {
  let player: Player | null = null;
  let loading: Promise<Player> | undefined;
  link.onAudio = (port) => {
    loading ??= import(/* @vite-ignore */ new URL('audio.js', base).href).then(
      (m: typeof import('../audio/page.ts')) => (player = m.createPlayer(new URL('audio.worklet.js', base).href)),
    );
    loading.then(
      (p) => p.play(port),
      (err) => port.postMessage({ type: 'state', running: false, latency: 0, error: `${err}` }),
    );
  };
  players.set(link, () => player);
}

/** box.audio over `link` (null: a lite box, which has no sound). */
export function boxAudio(link: KernelLink | null): AudioControl {
  let state: AudioState = link ? 'idle' : 'unavailable';
  let volume = 1;
  let muted = false;
  const listeners = new Set<(state: AudioState) => void>();
  const deliver = (next: AudioState): void => {
    if (next === state) return;
    state = next;
    for (const l of [...listeners]) l(next);
  };
  const call = <T>(...args: unknown[]): Promise<T> => (link ? link.call<T>('audio', ...args) : Promise.resolve({ state, volume, muted, streams: [] } as T));
  const gain = (): void => void call('gain', volume, muted).catch(() => {});
  /** Asked of the box once someone listens (no call at boot): Node.js without a sink says 'unavailable'. */
  let asked = false;
  return {
    deliver,
    remove: () => {
      if (link) players.get(link)?.()?.close();
      deliver(link ? 'idle' : 'unavailable');
    },
    audio: {
      get state() {
        return state;
      },
      onState(listener) {
        listeners.add(listener);
        listener(state);
        if (!asked) {
          asked = true;
          call<AudioInfo>('info').then((info) => deliver(info.state), () => {});
        }
        return () => void listeners.delete(listener);
      },
      async resume() {
        // In the embedder's gesture, before anything is awaited: the browser checks for one now.
        if (link) players.get(link)?.()?.resume();
        await call('resume');
      },
      get volume() {
        return volume;
      },
      set volume(v: number) {
        if (!(v >= 0 && v <= 1)) throw new H5BoxError(`EINVAL: box.audio.volume ${v}`, E.INVAL);
        volume = v;
        gain();
      },
      get muted() {
        return muted;
      },
      set muted(m: boolean) {
        muted = m === true;
        gain();
      },
      info: () => call<AudioInfo>('info'),
    },
  };
}
