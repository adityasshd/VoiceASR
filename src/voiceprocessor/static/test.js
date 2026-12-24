import {wavBlob, phraseMatch, PCMHistory} from './audio-utils.js';

const $ = id => document.getElementById(id);
const state = {connected: false, authRequired: false, busy: false, capture: null, socket: null, enrolled: [], history: [], events: [], recording: false, timer: null, preview: null, draining: false, stopping: false};
const enrollmentPhrases = [...document.querySelectorAll('[data-enrollment-phrase]')].map(element => element.textContent);
Object.assign(state, {enrolling: false, enrollmentTakes: [], enrollmentGeneration: 0, enrollmentSaved: false});
$('server-url').value = location.origin;

function notice(message, success = false) {
  $('notice').textContent = message;
  $('notice').classList.toggle('success', success);
  $('notice').hidden = !message;
}
function log(event) {
  state.events.unshift(`${new Date().toLocaleTimeString()}  ${JSON.stringify(event)}`);
  state.events = state.events.slice(0, 60);
  $('event-log').textContent = state.events.join('\n');
}
function baseURL() {
  const url = new URL($('server-url').value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || !['', '/'].includes(url.pathname)) throw new Error('Use a server address such as http://127.0.0.1:8001, without a path or credentials.');
  return url.origin;
}
function token() {
  const value = $('api-key').value.trim();
  if (state.authRequired && !value) throw new Error('Paste your API key from .env, then connect.');
  return value;
}
function profile() {
  const id = $('speaker-id').value.trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error('Use a speaker ID with 1–64 letters, digits, underscores or hyphens.');
  return id;
}
function targetSpeaker() {
  if (!$('speaker-filter').checked) return null;
  const id = profile();
  if (!state.enrolled.includes(id)) throw new Error('Enroll this speaker ID first, or turn off the speaker filter to test transcription.');
  return id;
}
async function api(path, options = {}) {
  const key = token();
  const headers = {...options.headers, 'ngrok-skip-browser-warning': 'true'};
  if (key) headers.Authorization = `Bearer ${key}`;
  const response = await fetch(`${baseURL()}${path}`, {...options, signal: AbortSignal.timeout(30000), headers});
  const data = await response.json();
  if (!response.ok) throw new Error(typeof data.detail === 'string' ? data.detail : JSON.stringify(data.detail || data));
  return data;
}
function updateControls() {
  const active = !!state.capture || !!state.socket || state.busy || state.draining || state.enrolling;
  $('listen-button').disabled = !state.connected || active;
  $('stop-button').disabled = !state.socket || state.stopping;
  $('enroll-button').disabled = !state.connected || active;
  $('finish-enroll').hidden = !state.recording;
  $('cancel-enroll').hidden = !state.enrolling;
  $('cancel-enroll').disabled = !!state.savingEnrollment;
  const takeCount = state.enrollmentTakes.filter(Boolean).length;
  $('enroll-button').textContent = state.enrollmentSaved ? 'Record new reference' : takeCount === enrollmentPhrases.length ? 'Save voice reference' : takeCount ? 'Continue enrollment' : 'Start guided enrollment';
  for (const button of document.querySelectorAll('[data-retake]')) {
    button.hidden = !state.enrollmentTakes[Number(button.dataset.retake)];
    button.disabled = active;
  }
  $('enroll-files').disabled = !state.connected || active;
  $('test-file').disabled = !state.connected || active;
  $('interpret-button').disabled = !state.connected || state.busy;
  $('connect-button').disabled = active;
  for (const id of ['server-url', 'api-key', 'speaker-id', 'profiles', 'speaker-filter', 'microphone', 'keep-diagnostic']) $(id).disabled = active;
}
function micStatus(text, active = false) {
  $('mic-status').textContent = text;
  $('mic-status').className = `status${active ? '' : ' neutral'}`;
}
let lastLevelUpdate = 0;
function level(rms, peak = 0) {
  if (rms && performance.now() - lastLevelUpdate < 200) return;
  lastLevelUpdate = performance.now();
  const db = 20 * Math.log10(Math.max(rms, 1e-6));
  const amount = Math.min(100, Math.max(0, (20 * Math.log10(Math.max(rms, 1e-6)) + 60) / 60 * 100));
  $('level-fill').style.width = `${amount}%`;
  $('level-meter').setAttribute('aria-valuenow', String(Math.round(amount)));
  $('input-diagnostic').textContent = rms === 0 ? 'Microphone off.' : `Input: ${Math.round(db)} dBFS. ${peak >= 0.99 ? 'Clipping: lower the microphone volume.' : db < -50 ? 'Quiet or silent input. If you are speaking, check the selected microphone and its volume.' : 'Microphone is receiving audio.'}`;
}
async function refreshHealth() {
  try {
    const response = await fetch(`${baseURL()}/health`, {signal: AbortSignal.timeout(5000), headers: {'ngrok-skip-browser-warning': 'true'}});
    if (!response.ok) throw new Error('Server unavailable');
    const data = await response.json();
    $('server-status').textContent = data.status === 'ready' ? 'Server ready' : 'Models not ready';
    $('server-status').className = `status${data.status === 'ready' ? '' : ' error'}`;
    $('server-ram').textContent = `${Math.round(data.rss_mb)} MB`;
    $('server-streams').textContent = `${data.active_streams} / ${data.max_clients ?? '—'}`;
    state.speakerThreshold = data.speaker_threshold;
    state.serverInfo = Object.fromEntries(['stt_backend', 'stt_model', 'stt_decoding_method', 'stt_max_active_paths', 'speaker_threshold', 'min_speech_ms', 'hangover_ms', 'vad_aggressiveness', 'volume_gate_enabled', 'volume_gate_open_dbfs', 'volume_gate_close_dbfs', 'volume_gate_release_ms'].map(key => [key, data[key]]));
    $('volume-gate-status').textContent = data.volume_gate_enabled
      ? `Voice starts at ${data.volume_gate_open_dbfs} dBFS and continues down to ${data.volume_gate_close_dbfs} dBFS. Keep your normal soft voice; move the microphone closer if needed.`
      : data.volume_gate_enabled === false ? 'Lower-volume gate is disabled on this server.'
        : 'Restart VoiceProcessor to load the lower-volume guard.';
    $('model-name').textContent = data.stt_backend === 'sherpa' ? 'Streaming Zipformer' : 'faster-whisper';
    return data;
  } catch {
    $('server-status').textContent = 'Server offline';
    $('server-status').className = 'status error';
    return null;
  }
}
async function refreshProfiles(selected = '') {
  const result = await api('/speakers');
  state.enrolled = result.speakers;
  $('profiles').replaceChildren(new Option('Select an enrolled voice', ''), ...state.enrolled.map(id => new Option(id, id)));
  if (selected && state.enrolled.includes(selected)) { $('profiles').value = selected; $('speaker-id').value = selected; }
}
$('connect-form').addEventListener('submit', async event => {
  event.preventDefault();
  state.busy = true; updateControls(); notice('');
  try {
    const health = await refreshHealth();
    if (!health) throw new Error('Cannot reach this server. Check its address and that VoiceProcessor is running.');
    state.authRequired = Boolean(health.auth_required);
    await refreshProfiles($('speaker-id').value.trim());
    state.connected = true;
    notice(health.status === 'ready' ? 'Connected. Enroll a voice below or choose an existing profile.' : 'Connected, but models are not ready. Prepare the local models before testing audio.', health.status === 'ready');
  } catch (error) { state.connected = false; notice(error.message); }
  finally { state.busy = false; updateControls(); }
});
$('profiles').addEventListener('change', () => { if ($('profiles').value) $('speaker-id').value = $('profiles').value; });
function resetEnrollment() {
  state.enrollmentTakes = []; state.enrollmentSaved = false;
  if (state.preview) URL.revokeObjectURL(state.preview);
  state.preview = null; $('reference-player').removeAttribute('src'); $('reference-player').hidden = true;
  for (let index = 0; index < enrollmentPhrases.length; index++) $(`take-status-${index}`).textContent = 'Not recorded';
  $('enrollment-prompt').hidden = true;
  $('enrollment-quality').textContent = 'About 25 seconds, with automatic phrase changes and recording checks.';
  updateControls();
}
for (const id of ['speaker-id', 'profiles', 'microphone']) $(id).addEventListener(id === 'speaker-id' ? 'input' : 'change', resetEnrollment);
for (const id of ['server-url', 'api-key']) $(id).addEventListener('input', () => {
  state.connected = false; state.enrolled = []; resetEnrollment();
});

async function openCapture(onFrame) {
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) throw new Error('Microphone access needs localhost or HTTPS. For local use, run the service on this PC and open http://127.0.0.1:8001/test.');
  const deviceId = $('microphone').value;
  const media = await navigator.mediaDevices.getUserMedia({audio: {channelCount: 1, echoCancellation: true, noiseSuppression: false, autoGainControl: false, ...(deviceId ? {deviceId: {exact: deviceId}} : {})}});
  let context, node, source, gain;
  try {
    try {
      const devices = (await navigator.mediaDevices.enumerateDevices()).filter(device => device.kind === 'audioinput');
      $('microphone').replaceChildren(new Option('System default microphone', ''), ...devices.map((device, index) => new Option(device.label || `Microphone ${index + 1}`, device.deviceId)));
      $('microphone').value = deviceId;
    } catch { /* Device labels are optional; capture can continue. */ }
    try { context = new AudioContext({sampleRate: 16000}); } catch { context = new AudioContext(); }
    await context.resume();
    await context.audioWorklet.addModule(new URL('/assets/pcm-worklet.js', location.origin));
    node = new AudioWorkletNode(context, 'voice-pcm', {
      channelCount: 1, channelCountMode: 'explicit', numberOfInputs: 1,
      numberOfOutputs: 1, outputChannelCount: [1]
    });
    source = context.createMediaStreamSource(media);
    gain = context.createGain(); gain.gain.value = 0;
    source.connect(node); node.connect(gain); gain.connect(context.destination);
    let stopped, stopRequested = false;
    const done = new Promise(resolve => { stopped = resolve; });
    node.port.onmessage = ({data}) => {
      if (data.type === 'frame') { level(data.rms, data.peak); onFrame(data.pcm); }
      if (data.type === 'stopped') stopped();
    };
    return {
      info: {audio_context_rate: context.sampleRate, output_sample_rate: 16000, microphone: media.getAudioTracks()[0]?.label, ...Object.fromEntries(['sampleRate', 'channelCount', 'autoGainControl', 'noiseSuppression', 'echoCancellation'].map(key => [key, media.getAudioTracks()[0]?.getSettings()[key]]))},
      async stop() {
        if (stopRequested) return;
        stopRequested = true;
        node.port.postMessage({type: 'stop'});
        let timeout;
        await Promise.race([done, new Promise(resolve => { timeout = setTimeout(resolve, 600); })]);
        clearTimeout(timeout);
        node.port.onmessage = null;
        source.disconnect(); node.disconnect(); gain.disconnect();
        for (const track of media.getTracks()) track.stop();
        await context.close(); level(0);
      }
    };
  } catch (error) {
    for (const track of media.getTracks()) track.stop();
    if (context && context.state !== 'closed') await context.close();
    throw error;
  }
}
async function releaseCapture() {
  const capture = state.capture;
  state.capture = null;
  if (capture) await capture.stop();
  if (state.diagnosticAudio?.count) {
    if (state.diagnosticPreview) URL.revokeObjectURL(state.diagnosticPreview);
    state.diagnosticPreview = URL.createObjectURL(wavBlob(state.diagnosticAudio.snapshot()));
    $('diagnostic-player').src = state.diagnosticPreview; $('diagnostic-player').hidden = false;
    $('diagnostic-download').href = state.diagnosticPreview; $('diagnostic-download').hidden = false;
  }
  state.diagnosticAudio = null;
}
async function enrollClips(files) {
  const speaker = profile();
  const body = new FormData(); body.set('speaker_id', speaker);
  for (const file of files) body.append('files', file, file.name || 'reference.wav');
  const result = await api('/speakers/enroll', {method: 'POST', body});
  await refreshProfiles(speaker);
  $('enrollment-quality').textContent = `Reference saved: ${result.clips} recording${result.clips === 1 ? '' : 's'}, ${(result.speech_ms / 1000).toFixed(1)} seconds of speech${result.reference_consistency == null ? '' : `, consistency ${result.reference_consistency.toFixed(3)}`}. Ready for short commands.`;
  notice(`Voice enrolled as ${speaker}. Start listening with the speaker filter on to test a match.`, true);
}
function enrollmentWait(ms) {
  return new Promise(resolve => { state.finishTake = resolve; state.timer = setTimeout(resolve, ms); });
}
async function startEnrollment() {
  if (state.enrolling) return;
  if (state.enrollmentSaved) resetEnrollment();
  const generation = ++state.enrollmentGeneration;
  let countdown;
  const assertCurrent = () => { if (generation !== state.enrollmentGeneration) throw new DOMException('Enrollment paused. Accepted recordings are kept in this tab; continue when ready.', 'AbortError'); };
  try {
    profile(); state.enrolling = true; state.busy = true; updateControls(); notice('');
    $('reference-player').hidden = true;
    state.capture = await openCapture(packet => {
      if (state.recording && state.referencePackets.length < 400) state.referencePackets.push(packet);
    });
    assertCurrent();
    while (state.enrollmentTakes.filter(Boolean).length < enrollmentPhrases.length) {
      const index = enrollmentPhrases.findIndex((_, number) => !state.enrollmentTakes[number]);
      $('enrollment-prompt').hidden = false;
      $('enrollment-progress').textContent = `Phrase ${index + 1} of ${enrollmentPhrases.length}`;
      $('enrollment-phrase').textContent = enrollmentPhrases[index];
      $('enrollment-countdown').textContent = 'Get ready…'; micStatus('Get ready');
      await enrollmentWait(1200); assertCurrent();
      state.referencePackets = []; state.recording = true; state.busy = false;
      const deadline = performance.now() + 7000;
      const tick = () => { $('enrollment-countdown').textContent = `Speak now · ${Math.max(0, Math.ceil((deadline - performance.now()) / 1000))}s remaining`; };
      tick(); countdown = setInterval(tick, 200);
      micStatus(`Recording phrase ${index + 1}`, true); updateControls();
      await enrollmentWait(7000);
      clearTimeout(state.timer); clearInterval(countdown); state.finishTake = null;
      state.recording = false; state.busy = true; updateControls(); assertCurrent();
      const packets = state.referencePackets, wav = wavBlob(packets);
      $('enrollment-countdown').textContent = 'Checking recording…'; micStatus('Checking reference');
      const body = new FormData(); body.set('file', wav, 'reference.wav');
      const quality = await api('/speakers/reference/check', {method: 'POST', body}); assertCurrent();
      if (state.preview) URL.revokeObjectURL(state.preview);
      state.preview = URL.createObjectURL(wav); $('reference-player').src = state.preview;
      if (!quality.accepted) {
        $(`take-status-${index}`).textContent = 'Try this phrase again';
        $('enrollment-quality').textContent = quality.issues.join(' ');
        throw new Error(`Phrase ${index + 1}: ${quality.issues.join(' ')} Earlier accepted phrases are kept.`);
      }
      state.enrollmentTakes[index] = {wav, packets};
      $(`take-status-${index}`).textContent = `Accepted · ${(quality.speech_ms / 1000).toFixed(1)}s speech · ${quality.speech_rms_dbfs} dBFS`;
      $('enrollment-quality').textContent = `${state.enrollmentTakes.filter(Boolean).length} of ${enrollmentPhrases.length} recordings accepted.`;
    }
    await releaseCapture(); assertCurrent();
    state.savingEnrollment = true; updateControls(); micStatus('Saving reference');
    await enrollClips(state.enrollmentTakes.map(take => take.wav));
    state.enrollmentSaved = true;
    if (state.preview) URL.revokeObjectURL(state.preview);
    state.preview = URL.createObjectURL(wavBlob(state.enrollmentTakes.flatMap(take => take.packets)));
    $('reference-player').src = state.preview;
    $('enrollment-countdown').textContent = 'All three recordings checked and saved.';
  } catch (error) { notice(error.message); }
  finally {
    clearTimeout(state.timer); clearInterval(countdown); state.finishTake = null; state.recording = false;
    await releaseCapture(); state.enrolling = false; state.savingEnrollment = false; state.busy = false;
    $('reference-player').hidden = !state.preview; micStatus('Microphone off'); updateControls();
  }
}
$('enroll-button').addEventListener('click', startEnrollment);
$('finish-enroll').addEventListener('click', () => state.finishTake?.());
$('cancel-enroll').addEventListener('click', () => {
  if (state.savingEnrollment) return;
  state.enrollmentGeneration++; state.finishTake?.();
  $('cancel-enroll').disabled = true;
});
for (const button of document.querySelectorAll('[data-retake]')) button.addEventListener('click', () => {
  const index = Number(button.dataset.retake);
  state.enrollmentTakes[index] = null; state.enrollmentSaved = false;
  $(`take-status-${index}`).textContent = 'Recording again'; void startEnrollment();
});
$('enroll-files').addEventListener('change', async () => {
  if (!$('enroll-files').files.length) return;
  state.busy = true; updateControls();
  try { resetEnrollment(); await enrollClips([...$('enroll-files').files]); }
  catch (error) { notice(error.message); }
  finally { $('enroll-files').value = ''; state.busy = false; updateControls(); }
});

function speakerStatus(event) {
  $('speaker-score').textContent = event.similarity == null ? '—' : Number(event.similarity).toFixed(3);
  $('speaker-score').classList.toggle('bad', !event.matched && !event.provisional);
  $('speaker-detail').textContent = event.provisional && !event.matched ? 'Checking the complete phrase…' : event.matched ? `Matched ${event.speaker_id}` : 'Speaker did not match';
  if (state.speakerThreshold != null) $('speaker-detail').textContent += ` · threshold ${state.speakerThreshold}`;
}
function recordResult(event, source) {
  const expected = $('expected-phrase').value.trim();
  const comparison = event.transcript ? phraseMatch(expected, event.transcript) : null;
  const trial = {time: new Date().toISOString(), source, expected_phrase: expected || null, comparison, context: {server: state.serverInfo, capture: source === 'Microphone' ? state.captureInfo : null}, result: event};
  state.history.unshift(trial); state.history = state.history.slice(0, 50);
  $('result-count').textContent = String(state.history.length); $('export-button').disabled = false;
  $('history').replaceChildren(...state.history.map(item => {
    const row = document.createElement('div'); row.className = 'history-item';
    const copy = document.createElement('div'), title = document.createElement('p'), detail = document.createElement('small'), tag = document.createElement('span');
    title.textContent = item.result.transcript || 'Audio rejected';
    detail.textContent = `${new Date(item.time).toLocaleTimeString()} · ${item.source}${item.comparison ? ` · ${item.comparison.match_percent}% phrase match` : ''}`;
    tag.className = 'tag'; tag.textContent = item.result.intent || 'rejected'; copy.append(title, detail); row.append(copy, tag); return row;
  }));
  $('phrase-score').textContent = comparison ? `${comparison.match_percent}%` : '—';
}
function handleEvent(event, source = 'Microphone') {
  log(event);
  if (event.type === 'ping') { if (state.socket?.readyState === WebSocket.OPEN) state.socket.send(JSON.stringify({type: 'pong'})); return; }
  if (event.type === 'speech_start') { $('transcript-state').textContent = 'Speech detected'; $('partial').textContent = ''; }
  if (event.type === 'partial_transcript') { $('partial').textContent = event.text; $('transcript-state').textContent = 'Recognizing…'; }
  if (event.type === 'speaker_status') speakerStatus(event);
  if (event.type === 'final_result') {
    notice('');
    if (event.speaker_id && event.similarity != null) speakerStatus({...event, matched: true});
    else { $('speaker-score').textContent = 'Off'; $('speaker-detail').textContent = 'Recognizing any speaker'; }
    $('transcript').textContent = event.transcript; $('transcript').classList.remove('placeholder'); $('partial').textContent = '';
    $('transcript-state').textContent = 'Final transcript'; $('intent-name').textContent = event.intent;
    $('intent-confidence').textContent = `${Math.round(event.confidence * 100)}% rule confidence`;
    $('stt-time').textContent = `${Math.round(event.metrics.stt_ms)} ms`;
    $('buffer-time').textContent = `Audio buffer: ${Math.round(event.metrics.buffered_audio_ms || 0)} ms`;
    $('result-json').textContent = JSON.stringify(event, null, 2); recordResult(event, source);
  }
  if (event.type === 'rejected') {
    if (['no_speech', 'insufficient_speech'].includes(event.detail)) {
      $('transcript-state').textContent = event.detail === 'no_speech' ? 'Waiting for speech' : 'Brief sound ignored; still listening';
      $('partial').textContent = '';
      $('result-json').textContent = JSON.stringify(event, null, 2);
      return;
    }
    $('transcript-state').textContent = 'Audio rejected'; $('partial').textContent = '';
    if (event.similarity != null) speakerStatus({...event, matched: false});
    else { $('speaker-score').textContent = '—'; $('speaker-detail').textContent = 'No verified voice sample'; }
    $('transcript').textContent = 'Audio not accepted'; $('transcript').classList.add('placeholder');
    $('intent-name').textContent = '—'; $('intent-confidence').textContent = 'No command produced';
    $('stt-time').textContent = `${Math.round(event.metrics?.stt_ms || 0)} ms`;
    $('buffer-time').textContent = `Audio buffer: ${Math.round(event.metrics?.buffered_audio_ms || 0)} ms`;
    $('result-json').textContent = JSON.stringify(event, null, 2);
    recordResult(event, source);
    const reasons = {speaker_mismatch: `Voice score ${event.similarity ?? 'unavailable'} did not reach ${event.speaker_threshold ?? state.speakerThreshold ?? 'the configured threshold'}. Use a diagnostic recording to check what the microphone captured.`, no_transcript: 'Speech was detected but no words were recognized. A diagnostic recording can help check what was captured.'};
    notice(reasons[event.detail] || 'Audio rejected. Check the event details.');
  }
  if (event.type === 'error') { notice(event.message); void stopListening(true); }
}
async function startListening() {
  state.busy = true; updateControls(); notice('');
  try {
    const speaker = targetSpeaker(), key = token();
    const url = new URL('/ws/stream', baseURL()); url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(url); state.socket = socket;
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Server handshake timed out')), 10000);
      socket.onopen = () => socket.send(JSON.stringify({...(key ? {token: key} : {}), speaker_id: speaker, sample_rate: 16000, channels: 1}));
      socket.onmessage = ({data}) => {
        try {
          const event = JSON.parse(data);
          if (event.type === 'ready') { clearTimeout(timer); resolve(); }
          handleEvent(event);
        } catch (error) { clearTimeout(timer); reject(error); }
      };
      socket.onerror = () => { clearTimeout(timer); reject(new Error('WebSocket connection failed. Check server address, API key, and allowed browser origins.')); };
      socket.onclose = event => {
        clearTimeout(timer); reject(new Error(`Stream closed (${event.code}) ${event.reason || ''}`));
        if (state.socket === socket) {
          state.socket = null; void releaseCapture().finally(() => { state.draining = false; state.busy = false; state.stopping = false; micStatus('Microphone off'); updateControls(); });
          if (event.code !== 1000) notice(`Stream closed (${event.code}). ${event.reason || 'Check the server or event log.'}`);
        }
      };
    });
    await ready;
    if (!speaker) { $('speaker-score').textContent = 'Off'; $('speaker-detail').textContent = 'Recognizing any speaker'; }
    state.diagnosticAudio = $('keep-diagnostic').checked ? new PCMHistory(1000) : null;
    state.capture = await openCapture(packet => {
      state.diagnosticAudio?.push(packet);
      if (socket.readyState !== WebSocket.OPEN) return;
      if (socket.bufferedAmount > 64000) { notice('The network cannot keep up with microphone audio. Listening stopped to keep latency bounded.'); void stopListening(true); return; }
      socket.send(packet);
    });
    state.captureInfo = state.capture.info;
    if (socket.readyState !== WebSocket.OPEN) { await releaseCapture(); throw new Error('Stream closed while opening the microphone.'); }
    state.busy = false; micStatus('Listening', true); updateControls();
    notice('Listening continuously. Try a command, then let it finalize naturally. There is no push-to-talk button.', true);
  } catch (error) { await stopListening(true); notice(error.message); }
}
async function stopListening(immediate = false) {
  if (state.stopping) return;
  state.stopping = true; state.draining = true; updateControls();
  await releaseCapture();
  const socket = state.socket;
  if (!socket) { state.busy = false; state.draining = false; state.stopping = false; micStatus('Microphone off'); updateControls(); return; }
  micStatus('Finishing audio');
  if (immediate || socket.readyState !== WebSocket.OPEN) socket.close();
  else {
    socket.send(JSON.stringify({type: 'stop'}));
    setTimeout(() => { if (state.socket === socket) socket.close(); }, 10000);
  }
}
$('listen-button').addEventListener('click', startListening);
$('stop-button').addEventListener('click', () => stopListening());
$('test-file').addEventListener('change', async () => {
  state.busy = true; updateControls(); notice('');
  try {
    const body = new FormData(), speaker = targetSpeaker();
    body.set('file', $('test-file').files[0]); if (speaker) body.set('speaker_id', speaker);
    const data = await api('/process', {method: 'POST', body});
    for (const result of data.results) handleEvent(result, 'WAV upload');
  } catch (error) { notice(error.message); }
  finally { $('test-file').value = ''; state.busy = false; updateControls(); }
});
$('text-form').addEventListener('submit', async event => {
  event.preventDefault(); state.busy = true; updateControls();
  try {
    const result = await api('/interpret', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({text: $('text-command').value})});
    $('text-result').textContent = JSON.stringify(result, null, 2); $('text-result').hidden = false;
  } catch (error) { notice(error.message); }
  finally { state.busy = false; updateControls(); }
});
for (const button of document.querySelectorAll('[data-phrase]')) button.addEventListener('click', () => {
  $('expected-phrase').value = button.dataset.phrase; $('text-command').value = button.dataset.phrase;
});
$('clear-button').addEventListener('click', () => {
  state.history = []; $('result-count').textContent = '0'; $('export-button').disabled = true;
  const empty = document.createElement('p'); empty.className = 'empty'; empty.textContent = 'Your completed voice tests will collect here.'; $('history').replaceChildren(empty);
  state.events = []; $('event-log').textContent = 'No events yet.';
});
$('export-button').addEventListener('click', () => {
  const url = URL.createObjectURL(new Blob([JSON.stringify(state.history, null, 2)], {type: 'application/json'}));
  const link = document.createElement('a'); link.href = url; link.download = 'voiceprocessor-session.json'; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
});
window.addEventListener('pagehide', () => {
  state.enrollmentGeneration++; state.finishTake?.();
  if (state.capture) void state.capture.stop();
  if (state.socket) state.socket.close();
  clearTimeout(state.timer); if (state.preview) URL.revokeObjectURL(state.preview);
  if (state.diagnosticPreview) URL.revokeObjectURL(state.diagnosticPreview);
});
updateControls(); void refreshHealth();
setInterval(() => { if (!document.hidden) void refreshHealth(); }, 10000);
