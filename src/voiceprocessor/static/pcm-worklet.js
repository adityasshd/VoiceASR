import {PCMEncoder} from './audio-utils.js';

class VoicePCMProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.encoder = new PCMEncoder(sampleRate);
    this.active = true;
    this.port.onmessage = ({data}) => {
      if (data.type === 'stop' && this.active) {
        this.active = false;
        for (const pcm of this.encoder.flush()) this.port.postMessage({type: 'frame', pcm, rms: 0}, [pcm]);
        this.port.postMessage({type: 'stopped'});
      }
    };
  }
  process(inputs) {
    if (!this.active) return false;
    const input = inputs[0]?.[0];
    if (!input?.length) return true;
    let energy = 0, peak = 0;
    for (const sample of input) { energy += sample * sample; peak = Math.max(peak, Math.abs(sample)); }
    const rms = Math.sqrt(energy / input.length);
    for (const pcm of this.encoder.feed(input)) this.port.postMessage({type: 'frame', pcm, rms, peak}, [pcm]);
    return true;
  }
}
registerProcessor('voice-pcm', VoicePCMProcessor);
