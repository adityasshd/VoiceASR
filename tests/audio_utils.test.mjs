import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

// Import as ESM without adding a Node package or changing the Python package.
const source = await readFile(new URL('../src/voiceprocessor/static/audio-utils.js', import.meta.url), 'utf8');
const {PCMEncoder, PCMHistory, wavBlob, phraseMatch} = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);

test('PCM16 packet sizes, clipping and little-endian byte order', () => {
  const encoder = new PCMEncoder(16000);
  const samples = new Float32Array(320); samples[0] = -1; samples[1] = 1; samples[2] = 4;
  const [packet] = encoder.feed(samples), view = new DataView(packet);
  assert.equal(packet.byteLength, 640);
  assert.equal(view.getInt16(0, true), -32768);
  assert.equal(view.getInt16(2, true), 32767);
  assert.equal(view.getInt16(4, true), 32767);
});

for (const rate of [16000, 44100, 48000, 96000]) test(`continuous ${rate} Hz capture preserves duration across small blocks`, () => {
  const encoder = new PCMEncoder(rate), packets = [];
  const signal = Float32Array.from({length: rate}, (_, i) => .2 * Math.sin(2 * Math.PI * 220 * i / rate));
  for (let i = 0; i < signal.length; i += 128) packets.push(...encoder.feed(signal.subarray(i, i + 128)));
  packets.push(...encoder.flush());
  const count = packets.reduce((sum, packet) => sum + packet.byteLength / 2, 0);
  assert.ok(count >= 16000 && count <= 16320, `unexpected sample count ${count}`);
  assert.ok(packets.every(packet => packet.byteLength === 640));
  assert.ok(encoder.samples.length < 200);
});

test('48 kHz resampling suppresses a frequency above the output Nyquist limit', () => {
  const encoder = new PCMEncoder(48000);
  const signal = Float32Array.from({length: 48000}, (_, i) => .5 * Math.sin(2 * Math.PI * 12000 * i / 48000));
  const raw = Buffer.concat(encoder.feed(signal).map(packet => Buffer.from(packet)));
  const values = Array.from({length: raw.length / 2 - 100}, (_, i) => raw.readInt16LE((i + 100) * 2) / 32768);
  const rms = Math.sqrt(values.reduce((sum, value) => sum + value * value, 0) / values.length);
  assert.ok(rms < .02, `alias energy too high: ${rms}`);
});

test('reference WAV has strict 16 kHz mono PCM16 headers', async () => {
  const wav = await wavBlob([new ArrayBuffer(640)]).arrayBuffer(), view = new DataView(wav);
  assert.equal(view.getUint16(22, true), 1);
  assert.equal(view.getUint32(24, true), 16000);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(view.getUint32(40, true), 640);
  assert.equal(wav.byteLength, 684);
});

test('phrase comparison measures word errors instead of model confidence', () => {
  assert.equal(phraseMatch('Next clip!', 'next clip').match_percent, 100);
  assert.equal(phraseMatch('select left hand', 'select right hand').word_error_rate, 1 / 3);
  assert.equal(phraseMatch('', 'anything'), null);
});

test('diagnostic recording is bounded and retains packets in audio order', () => {
  const history = new PCMHistory(3);
  for (let value = 1; value <= 5; value++) {
    const packet = new Uint8Array([value]).buffer;
    history.push(packet); new Uint8Array(packet)[0] = 0;
  }
  assert.equal(history.count, 3);
  assert.deepEqual(history.snapshot().map(packet => new Uint8Array(packet)[0]), [3, 4, 5]);
  assert.equal(new PCMHistory().snapshot().length, 0);
});
