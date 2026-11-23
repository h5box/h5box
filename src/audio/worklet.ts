// The AudioWorklet of a /dev/dsp stream (audio.worklet.js, docs/audio.md): renders the ring the kernel writes
// (ring.ts) straight into its output, each render quantum, at the gain the embedder set. Its context runs at the
// stream's own rate, so samples are only converted to floats, never resampled here.

import { PROCESSOR } from './protocol.ts';
import { Renderer, Ring } from './ring.ts';

// AudioWorkletGlobalScope's names (not in TypeScript's DOM library).
declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: new (options: { processorOptions: { ring: SharedArrayBuffer } }) => AudioWorkletProcessor): void;

class Pcm extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [{ name: 'gain', defaultValue: 1, minValue: 0, maxValue: 1, automationRate: 'a-rate' }];
  }

  private readonly renderer: Renderer;
  private ended = false;

  constructor(options: { processorOptions: { ring: SharedArrayBuffer } }) {
    super();
    this.renderer = new Renderer(new Ring(options.processorOptions.ring), sampleRate);
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][], parameters: Record<string, Float32Array>): boolean {
    const gain = parameters.gain;
    const going = this.renderer.render(outputs[0], gain.length === 1 ? gain[0] : gain);
    if (!going && !this.ended) {
      this.ended = true;
      this.port.postMessage('done');
    }
    return going;
  }
}

registerProcessor(PROCESSOR, Pcm);
