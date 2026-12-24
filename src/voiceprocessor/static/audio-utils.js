// Stateful resampling keeps fractional positions across AudioWorklet blocks.
// The 32-tap low-pass filter prevents high input frequencies from aliasing into
// speech when a browser cannot provide a 16 kHz AudioContext directly.
export class PCMEncoder {
  constructor(inputRate) {
    if (!Number.isFinite(inputRate) || inputRate < 8000 || inputRate > 192000) throw new Error('Unsupported microphone sample rate');
    this.inputRate = inputRate;
    this.ratio = inputRate / 16000;
    this.samples = new Float32Array(16);
    this.position = 16;
    this.packet = new Int16Array(320);
    this.packetLength = 0;
  }
  feed(input) {
    const packets = [];
    const write = value => {
      const sample = Math.max(-1, Math.min(1, value));
      this.packet[this.packetLength++] = Math.round(sample * (sample < 0 ? 32768 : 32767));
      if (this.packetLength === 320) {
        // DataView makes little-endian byte order explicit on every platform.
        const data = new ArrayBuffer(640), view = new DataView(data);
        for (let i = 0; i < 320; i++) view.setInt16(i * 2, this.packet[i], true);
        packets.push(data);
        this.packetLength = 0;
      }
    };
    if (this.inputRate === 16000) {
      for (const value of input) write(value);
      return packets;
    }
    const samples = new Float32Array(this.samples.length + input.length);
    samples.set(this.samples);
    samples.set(input, this.samples.length);
    const cutoff = .45 * Math.min(1, 16000 / this.inputRate);
    while (this.position + 16 < samples.length) {
      let output = 0, sum = 0;
      const middle = Math.floor(this.position);
      for (let i = middle - 15; i <= middle + 16; i++) {
        const distance = i - this.position;
        const x = 2 * cutoff * distance;
        const sinc = Math.abs(x) < 1e-9 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
        const weight = 2 * cutoff * sinc * (.5 + .5 * Math.cos(Math.PI * distance / 16));
        output += samples[i] * weight;
        sum += weight;
      }
      write(output / sum);
      this.position += this.ratio;
    }
    const consumed = Math.max(0, Math.floor(this.position) - 16);
    this.samples = samples.slice(consumed);
    this.position -= consumed;
    return packets;
  }
  flush() {
    const packets = this.inputRate === 16000 ? [] : this.feed(new Float32Array(17));
    if (this.packetLength) {
      const data = new ArrayBuffer(640), view = new DataView(data);
      for (let i = 0; i < this.packetLength; i++) view.setInt16(i * 2, this.packet[i], true);
      packets.push(data);
      this.packetLength = 0;
    }
    return packets;
  }
}

export class PCMHistory {
  constructor(capacity = 1000) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new Error('Invalid recording capacity');
    this.capacity = capacity; this.frames = new Array(capacity); this.count = 0; this.next = 0;
  }
  push(packet) {
    this.frames[this.next] = packet.slice(0);
    this.next = (this.next + 1) % this.capacity; this.count = Math.min(this.count + 1, this.capacity);
  }
  snapshot() {
    const first = this.count === this.capacity ? this.next : 0;
    return Array.from({length: this.count}, (_, i) => this.frames[(first + i) % this.capacity]);
  }
}

export function wavBlob(packets) {
  const size = packets.reduce((sum, packet) => sum + packet.byteLength, 0);
  const buffer = new ArrayBuffer(44 + size), view = new DataView(buffer);
  const text = (offset, value) => [...value].forEach((char, i) => view.setUint8(offset + i, char.charCodeAt(0)));
  text(0, 'RIFF'); view.setUint32(4, size + 36, true); text(8, 'WAVE'); text(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true); view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, 'data'); view.setUint32(40, size, true);
  const bytes = new Uint8Array(buffer);
  let offset = 44;
  for (const packet of packets) { bytes.set(new Uint8Array(packet), offset); offset += packet.byteLength; }
  return new Blob([buffer], {type: 'audio/wav'});
}

export function phraseMatch(expected, actual) {
  const words = value => value.toLowerCase().replace(/[^\p{L}\p{N}' ]/gu, ' ').trim().split(/\s+/).filter(Boolean);
  const reference = words(expected), hypothesis = words(actual);
  if (!reference.length) return null;
  let previous = Array.from({length: hypothesis.length + 1}, (_, i) => i);
  for (let i = 1; i <= reference.length; i++) {
    const next = [i];
    for (let j = 1; j <= hypothesis.length; j++) {
      next[j] = Math.min(previous[j] + 1, next[j - 1] + 1, previous[j - 1] + (reference[i - 1] === hypothesis[j - 1] ? 0 : 1));
    }
    previous = next;
  }
  const wordErrorRate = previous[hypothesis.length] / reference.length;
  return {word_error_rate: wordErrorRate, match_percent: Math.round(Math.max(0, 1 - wordErrorRate) * 100)};
}
