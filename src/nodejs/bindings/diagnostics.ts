// The diagnostics_channel binding (node_diagnostics_channel.cc): channels a
// binding publishes to (sqlite's sqlite.db.query). lib/diagnostics_channel.js
// links each one to its JavaScript channel by an index, counts its
// subscribers in `subscribers` and reports when it gets its first or loses its
// last one, so that a binding does the work of publishing only while someone
// listens.

import type { AnyObject, Binding } from '../runtime.ts';

/** A channel as a binding sees it. */
export interface NativeChannel {
  hasSubscribers(): boolean;
  publish(message: unknown): void;
}

export interface DiagnosticsChannels {
  binding: Binding;
  /** The channel `name`; `onStatus` hears when it gets subscribers (true) and loses them (false). */
  channel(name: string, onStatus?: (active: boolean) => void): NativeChannel;
}

export function createDiagnosticsChannels(): DiagnosticsChannels {
  const subscribers = new Uint32Array(16);
  const names: string[] = [];
  const channels: (AnyObject | undefined)[] = [];
  const statusCallbacks: ((active: boolean) => void)[][] = [];
  let link: ((name: string, index: number) => AnyObject) | null = null;
  const status = (index: number, active: boolean): void => {
    for (const cb of statusCallbacks[index] ?? []) cb(active);
  };
  const binding: Binding = {
    subscribers,
    linkNativeChannel(fn: (name: string, index: number) => AnyObject) {
      link = fn;
      names.forEach((name, i) => (channels[i] = fn(name, i)));
    },
    notifyChannelActive: (index: number) => status(index, true),
    notifyChannelInactive: (index: number) => status(index, false),
  };
  return {
    binding,
    channel(name, onStatus) {
      let index = names.indexOf(name);
      if (index < 0) {
        index = names.push(name) - 1;
        if (link) channels[index] = link(name, index);
      }
      if (onStatus) (statusCallbacks[index] ??= []).push(onStatus);
      return {
        hasSubscribers: () => subscribers[index] > 0,
        publish: (message) => channels[index]?.publish(message),
      };
    },
  };
}
