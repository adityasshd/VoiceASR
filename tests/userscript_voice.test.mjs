import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../TargetJS.v1.1.6.js', import.meta.url), 'utf8');
const first = source.indexOf('    class VoiceController {');
const last = source.indexOf("    VoiceTrace.emit('READY'", first);
assert.ok(first > 0 && last > first);

test('browser command normalization preserves repeated payload words after server routing', () => {
  const start = source.indexOf('    const VoiceCaptionOps = (() => {');
  const end = source.indexOf('    const VoiceHandEdits = (() => {', start);
  const ops = vm.runInNewContext(source.slice(start, end) + '\nVoiceCaptionOps;');
  assert.equal(ops.normalizeCommand('replace replace cup with very very small bowl'),
    'replace cup with very very small bowl');
});

const router = vm.runInNewContext(
  source.slice(source.indexOf('    const CAPTION_ACTIONS = ['), source.indexOf('    const VoicePersonalMemory = (() => {')) +
  source.slice(source.indexOf('    const VoiceCommandRouter = (() => {'), source.indexOf('    function localPrefGet(')) +
  '\nVoiceCommandRouter;', {VOICE_DEBUG: false, practice: null}
);

test('reversal shortcuts respect text input, saved bindings and the current action', () => {
  const bindings = source.slice(source.indexOf('    const SHORTCUT_STORAGE ='), source.indexOf('    const FULLSCREEN_KEY ='));
  const edits = source.slice(source.indexOf('    const CAPTION_ACTIONS = ['), source.indexOf('    const VoicePersonalMemory = (() => {'));
  const handlers = source.slice(source.indexOf('        action(name) {'), source.indexOf('        destroy() {'));
  let saved = {};
  const field = {isConnected: true, value: 'Left hand: picks up the cup from the table.',
    closest: selector => selector.startsWith('textarea') ? field : null};
  let selection = null;
  const voiceController = {
    getCaptionText: () => field.value, getSelection: () => selection,
    status() {}, invalidateVoiceInput() {},
    applyCaptionText(text, {caret}) {
      field.value = text;
      selection = {start: caret, end: caret};
      return true;
    }
  };
  const {Annotator, shortcutAction, loadBindings} = vm.runInNewContext(
    bindings + edits + 'class Annotator {' + handlers + '}\n({Annotator, shortcutAction, loadBindings});',
    {storage: () => JSON.stringify(saved), voiceController, VOICE_DEBUG: false, practice: null,
      document: {querySelectorAll: () => []}}
  );
  const app = Object.assign(new Annotator(), {
    root: {isConnected: true, getClientRects: () => [1]}, ui: {dataset: {}},
    typingAssist: {contains: () => false}, panel: {contains: () => false},
    current: () => ({editable: true}), description: () => field,
    message() {}
  });
  const press = (typing, altKey = false, repeat = false) => {
    const event = {key: 'r', code: 'KeyR', altKey, repeat, target: typing ? field : {},
      preventDefault() { this.defaultPrevented = true; }, stopImmediatePropagation() {}};
    app.onKey(event);
    return event.defaultPrevented;
  };
  assert.equal(press(true), undefined);
  assert.equal(press(false), true);
  press(false, false, true);
  assert.equal(field.value, 'Left hand: puts the cup on the table.');
  assert.equal(press(true, true), true);
  assert.equal(field.value, 'Left hand: picks up the cup from the table.');
  field.value = 'Left hand: opens the lid. Right hand: closes the door.';
  selection = null;
  press(false);
  assert.equal(field.value, 'Left hand: opens the lid. Right hand: closes the door.');
  const start = field.value.indexOf('closes');
  selection = {start, end: start + 6};
  press(true, true);
  assert.equal(field.value, 'Left hand: opens the lid. Right hand: opens the door.');
  app.overlayInput = field;
  press(true, true);
  assert.equal(field.value, 'Left hand: opens the lid. Right hand: closes the door.');
  field.readOnly = true;
  press(true, true);
  assert.equal(field.value, 'Left hand: opens the lid. Right hand: closes the door.');
  assert.equal(shortcutAction('X', false), 'swap-hands');
  saved = {'workspace:play': 'R', 'typing:save': 'Alt+R'};
  const migrated = loadBindings();
  assert.equal(migrated['workspace:play'], 'R');
  assert.equal(migrated['typing:save'], 'Alt+R');
  assert.notEqual(migrated['workspace:reverse-action'], 'R');
  assert.notEqual(migrated['typing:reverse-action'], 'Alt+R');
});

function reverse(caption, command = 'reverse left hand action', selection = null, mode = 'COMMAND') {
  const history = [];
  const bridge = {
    mode, getCaptionText: () => caption, getSelection: () => selection,
    status() {}, setMode(next) { this.mode = next; },
    applyCaptionText(text) { history.push(caption); caption = text; return true; },
    dictateText(text) { caption += text; return true; }
  };
  const ok = router.route(command, bridge, {serverCommand: true});
  return {ok, caption, history};
}

test('action reversal pairs verbs and locations in both directions', () => {
  for (const [a,b] of [
    ['picks up the box from the ground', 'puts the box on the ground'],
    ['picks up from ground', 'places on ground'],
    ['picks up from the table', 'places on the table'],
    ['is picking up from the shelf', 'is placing on the shelf'],
    ['picks it up', 'puts it down'],
    ['picks up the bag from the floor', 'puts the bag on the floor'],
    ['picks up the red cup from the table', 'puts the red cup on the table'],
    ['is picking up the cup from the shelf', 'is putting the cup on the shelf'],
    ['takes the brush out of the bag', 'puts the brush into the bag'],
    ['opens the lid', 'closes the lid'],
    ['attaches the clip to the strap', 'detaches the clip from the strap'],
    ['moves the box from the shelf to the table', 'moves the box from the table to the shelf'],
    ['pulls up the zipper', 'pulls down the zipper'],
  ]) {
    for (const [before, after] of [[a,b], [b,a]]) {
      const original = 'Left hand: The left hand '+before+'.\nRight hand: holds the bag.';
      const result = reverse(original);
      assert.equal(result.caption, original.replace(before,after), before);
      assert.deepEqual(result.history, [original]);
    }
  }
  const original = 'Left hand: pulls up the bag from the ground.';
  const result = reverse(original);
  assert.equal(result.caption, 'Left hand: puts the bag on the ground.');
  assert.deepEqual(result.history, [original]);
  assert.equal(reverse('Left hand: picks the bag up from the floor.').caption,
    'Left hand: puts the bag on the floor.');
});

test('changing pickup and placement actions updates the location preposition', () => {
  for (const [before, command, after] of [
    ['picks up from the table', 'change left hand action to place on', 'places on the table'],
    ['picks up from the table', 'change left hand action to place', 'places on the table'],
    ['places on the table', 'change action in left hand from place on to pick up', 'picks up from the table'],
    ['puts on the table', 'change left hand action to pick up', 'picks up from the table'],
    ['picks the cup up from the table', 'change left hand action to place on', 'places the cup on the table'],
    ['places the cup on the table', 'change left hand action to pick up', 'picks up the cup from the table'],
  ]) {
    const caption = 'Left hand: ' + before + '. Right hand: holds the bag.';
    const result = reverse(caption, command);
    assert.equal(result.caption, caption.replace(before, after));
    assert.deepEqual(result.history, [caption]);
  }
});

test('short pickup changes update the preposition and require an unambiguous target', () => {
  const caption = 'Left hand: picks up from the table. Right hand: holds the cup.';
  const expected = 'Left hand: places on the table. Right hand: holds the cup.';
  for (const command of ['change picks up to places on', 'replace picks up with places on',
    'change action from picks up to places on', 'change action to places on',
    'change picks up to places on the table', 'change left hand action to places on the table',
    'change left hand action from picks up from the table to places on the table',
    'change left hand action from picks up to places on']) {
    const result = reverse(caption, command);
    assert.equal(result.caption, expected, command);
    assert.deepEqual(result.history, [caption]);
  }
  assert.equal(reverse(expected, 'change places on to picks up').caption, caption);
  assert.deepEqual(reverse(caption, 'change picks up to places on the shelf').history, []);
  const both = 'Left hand: picks up from the table. Right hand: picks up from the shelf.';
  const command = 'change picks up to places on';
  assert.deepEqual(reverse(both, command).history, []);
  const start = both.lastIndexOf('picks up');
  assert.equal(reverse(both, command, {start, end: start + 8}).caption,
    'Left hand: picks up from the table. Right hand: places on the shelf.');
});

test('action reversal targets one action and keeps other clauses intact', () => {
  const caption = 'Left hand: holds the cup. Right hand: opens the lid and picks up the cup from the table.';
  const expected = caption.replace('picks up the cup from the table','puts the cup on the table');
  for (const command of ['reverse right hand second action', 'reverse right hand action number 2',
    'reverse right hand action for the cup']) {
    assert.equal(reverse(caption,command).caption, expected);
  }
  const start = caption.indexOf('picks up');
  assert.equal(reverse(caption,'reverse action',{start,end:start+8}).caption,expected);
  assert.equal(reverse('Both hands: pick up the bag from the floor.', 'reverse both hands action').caption,
    'Both hands: put the bag on the floor.');
  assert.equal(reverse('Both hands: put the bag on the floor.', 'reverse both hands action').caption,
    'Both hands: pick up the bag from the floor.');
  const both = 'Left hand: opens the lid. Right hand: closes the door.';
  const result = reverse(both, 'reverse each hand action');
  assert.equal(result.caption, 'Left hand: closes the lid. Right hand: opens the door.');
  assert.deepEqual(result.history, [both]);
});

test('ambiguous reversals never partially edit a caption', () => {
  for (const [caption, command] of [
    ['Left hand: picks up the cup and opens the lid.', 'reverse left hand action'],
    ['Left hand: puts on a glove.', 'reverse left hand action'],
    ['Left hand: pulls up the bag.', 'reverse left hand action'],
    ['Left hand: picks up the bag carefully from the ground.', 'reverse left hand action'],
    ['Left hand: picks up the bag from the ground with the other hand.', 'reverse left hand action'],
    ['Left hand: holds the cup. Right hand: opens the lid.', 'reverse each hand action'],
    ['Left hand: opens the lid. Right hand: opens the door.', 'reverse both hands action'],
    ['Left hand: picks up the cup from the shelf.', 'reverse left hand action for the shelf'],
    ['Left hand: picks up the cup from the shelf.', 'reverse action'],
    ['Left hand: opens the lid. Left hand: opens the door.', 'reverse left hand action']
  ]) {
    const result = reverse(caption, command);
    assert.equal(result.ok, false, caption);
    assert.equal(result.caption, caption);
    assert.deepEqual(result.history, []);
  }
});

function harness({health, capturePromise, practice = null} = {}) {
  let now = 100000, serial = 0, sink;
  const timers = new Map(), sockets = [], routed = [], inserted = [], statuses = [];
  const capture = {stopped: false, setSink(next) { sink = next; }, async stop() { this.stopped = true; }};
  class Socket {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    constructor() {
      this.readyState = Socket.CONNECTING; this.bufferedAmount = 0; this.sent = [];
      sockets.push(this);
      queueMicrotask(() => { if (this.readyState === Socket.CONNECTING) { this.readyState = 1; this.onopen?.(); } });
    }
    send(data) {
      if (typeof data !== 'string') { this.sent.push(data); return; }
      const control = JSON.parse(data); this.sent.push(control);
      if ('sample_rate' in control) queueMicrotask(() => this.onmessage?.({data: JSON.stringify({
        type: 'ready', context_id: control.context_id, voice_protocol_version: 2
      })}));
    }
    close() { this.readyState = Socket.CLOSED; this.onclose?.({code: 1000}); }
  }
  class Guard {
    enabled = false; tripped = false; trippedPeakDb = -60; maxDb = -15;
    beginUtterance() {} stopMeasuring() {} pushExternalLevel() {} release() {}
  }
  const context = {
    console, navigator: {mediaDevices: {getUserMedia() {}}}, document: {hidden: false},
    // Accessing browser STT would fail this test even when it is available.
    window: {get SpeechRecognition() { throw Error('Browser STT must not be accessed'); }},
    Date: {now: () => now},
    setTimeout(fn, delay) { const id = ++serial; timers.set(id, {fn, at: now + delay}); return id; },
    clearTimeout(id) { timers.delete(id); },
    session: () => null, localPrefGet: (_, fallback) => fallback, localPrefSet() {}, storedName: () => '',
    VoicePersonalMemory: {Store: class {}, Learner: class {clear() {} flush() {}}},
    VoiceVolumeGuard: Guard, VoiceTrace: {emit() {}, state() { return {}; }},
    practice, WebSocket: Socket,
    VOICE_DEBUG: false, VOICE_AUTO_SESSION_KEY: 'auto', VOICE_LOCAL_USER_KEY: 'user', VOICE_LOCAL_FILTER_KEY: 'filter',
    VOICE_PERSONAL_LEARNING: false,
    VOICE_LOCAL_PROTOCOL_VERSION: 2, VOICE_LOCAL_WS_URL: 'ws://localhost/ws/stream',
    VOICE_AUTO_DICTATE_IDLE_MS: 10000, VOICE_PTT_TAIL_MS: 260,
    localVoiceHealth: async () => health === undefined ? {status: 'ready', voice_protocol_version: 2,
      voice_context_version: 1, volume_gate_enabled: true, stt_core_hotwords: true} : health,
    localVoiceSpeakers: async () => ['alice', 'bob'],
    openLocalPcmCapture: handlers => { sink = handlers; return capturePromise || Promise.resolve(capture); },
    VoiceCommandRouter: {route(text, controller) {
      routed.push(text);
      if (text.toLowerCase() === 'update left hand') controller.setMode('DICTATE', {oneShot: true});
      else if (controller.mode === 'DICTATE') controller.dictateText(text);
      return true;
    }}
  };
  const Controller = vm.runInNewContext(source.slice(first, last) + '\nVoiceController;', context);
  const c = new Controller();
  c.annotator = {active: 36, message() {}};
  c.localFilter = false;
  c.renderUI = () => {};
  c.status = text => { c.lastStatus = text; statuses.push(text); };
  c.captureLiveSelection = () => {};
  c.getCaptionText = () => '';
  c.runVoiceMutation = (_, __, ___, fn) => fn();
  c.dictateText = text => { inserted.push(text); c.pttDidDictate = true; return true; };
  function advance(ms) {
    const target = now + ms;
    while (true) {
      const next = [...timers].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      now = next[1].at; timers.delete(next[0]); next[1].fn();
    }
    now = target;
  }
  function event(fields) {
    c._handleLocalEvent({context_id: c.localContextId, mode: c._localWsMode(), ...fields}, c.localSessionEpoch);
  }
  return {c, Controller, advance, event, routed, inserted, statuses, sockets, capture, document: context.document,
    get sink() { return sink; }};
}

const final = (text, action = 'dictate') => ({type: 'final_result', transcript: text,
  response: {action, command: text}, recognizer: 'primary'});

test('practice receives voice results and late results cannot escape into live captions', () => {
  const heard = [];
  const practice = {active: true, getSandboxMode: () => 'COMMAND', getSandboxCaption: () => 'Left hand: opens the lid.',
    onVoiceUtterance: event => heard.push(event.text)};
  const h = harness({practice});
  const context_id = h.c.localContextId;
  h.event(final('next clip', 'route_command'));
  assert.deepEqual(heard, ['next clip']);
  assert.deepEqual(h.routed, []);
  practice.active = false;
  h.c.invalidateVoiceInput();
  h.event({...final('next clip', 'route_command'), context_id});
  assert.deepEqual(h.routed, []);
  h.event(final('previous clip', 'route_command'));
  assert.deepEqual(h.routed, ['previous clip']);
});

test('Auto resumes on return to the tab and an explicit stop prevents reopening', async () => {
  const h = harness(), {c} = h;
  await c.startContinuous();
  h.document.hidden = true;
  await c.handleVisibilityChange();
  assert.equal(c.active, false);
  assert.equal(h.sockets[0].readyState, 3);
  h.document.hidden = false;
  await c.handleVisibilityChange();
  assert.equal(c.localReady, true);
  assert.equal(h.sockets.length, 2);
  await c.stop({silent: true});
  await c.handleVisibilityChange();
  assert.equal(c.active, false);
});

test('background and long dictation show hints without disabling Auto', async () => {
  const h = harness(), {c} = h;
  await c.startContinuous();
  c.setMode('DICTATE');
  h.event({type: 'speech_start'});
  h.advance(5000);
  assert.match(c.lastStatus, /Waiting for a pause/);
  h.event({type: 'rejected', detail: 'speaker_mismatch', background_detected: true});
  assert.match(c.lastStatus, /Background sound/);
  assert.equal(c.listenType, 'continuous');
  await c.stop({silent: true});
});

test('vocabulary uses the active caption, same-video clips and confirmed corrections for this user', () => {
  const {c} = harness();
  c.getCaptionText = () => 'Left hand: The left hand pushes silver coils.';
  c.annotator.clips = [{number: 36}, {number: 37}, {number: 38, error: true}];
  c.annotator.captionVocabulary = new Map([[36, 'stale'], [37, 'cardboard box'], [38, 'excluded']]);
  c.learningProfile = () => 'alice';
  c.personalStore.snapshot = profile => {
    assert.equal(profile, 'alice');
    return [{to: 'binding', hits: ['a', 'b'], misses: 0}, {to: 'unconfirmed', hits: ['a']},
      {to: 'rejected', hits: ['a', 'b'], misses: 1}];
  };
  const words = JSON.parse(JSON.stringify(c._localVocabulary()));
  assert.deepEqual(words.active, ['pushes', 'silver', 'coils']);
  assert.deepEqual(words.video, ['cardboard', 'box']);
  assert.deepEqual(words.personal, ['binding']);
});

test('one-shot replacement survives rejected attempts and long speech/inference', () => {
  const h = harness(), {c} = h;
  c.listenType = 'continuous';
  h.event(final('Update left hand', 'route_command'));
  assert.equal(c.mode, 'DICTATE');
  h.advance(11000);
  h.event({type: 'rejected', detail: 'low_volume', speech_rms_dbfs: -44.2, min_speech_rms_dbfs: -42});
  h.advance(20000);
  h.event({type: 'speech_start'});
  h.advance(30000);
  assert.equal(c.mode, 'DICTATE');
  h.event(final('holds the blue and silver binding coils'));
  assert.deepEqual(h.inserted, ['holds the blue and silver binding coils']);
  assert.equal(c.mode, 'COMMAND');
});

test('ordinary dictation pauses its idle clock during local speech and synchronizes expiry', async () => {
  const h = harness(), {c} = h;
  await c.startContinuous();
  c.setMode('DICTATE');
  h.advance(9000); h.event({type: 'speech_start'}); h.advance(20000);
  assert.equal(c.mode, 'DICTATE');
  h.event({type: 'rejected', detail: 'no_transcript'});
  h.advance(10000);
  assert.equal(c.mode, 'COMMAND');
  assert.equal(h.sockets[0].sent.at(-1).mode, 'command');
  assert.equal(h.sockets[0].sent.at(-1).context_id, c.localContextId);
  await c.stop({silent: true});
});

test('old clip/selection or explicitly cancelled dictation cannot receive late edits', () => {
  const h = harness(), {c} = h;
  c.listenType = 'continuous'; c.setMode('DICTATE', {oneShot: true});
  const old = c.localContextId;
  c.onClipChanged(37);
  h.event({...final('stale caption'), context_id: old, mode: 'dictation'});
  assert.deepEqual(h.inserted, []);
  c.setMode('DICTATE', {oneShot: true});
  const cancelled = c.localContextId;
  c.setMode('COMMAND');
  h.event({...final('cancelled caption'), context_id: cancelled, mode: 'dictation'});
  assert.deepEqual(h.inserted, []);
});

test('moving the caret during recognition invalidates a pending result', () => {
  const h = harness(), {c} = h;
  c.listenType = 'continuous'; c.setMode('DICTATE', {oneShot: true});
  c.voiceSelection = {clipNumber: 36, start: 5, end: 8};
  h.event({type: 'speech_start'});
  const old = c.localContextId;
  c.noteCaretFromElement({selectionStart: 20, selectionEnd: 20});
  assert.notEqual(c.localContextId, old);
  h.event({...final('late description'), context_id: old});
  assert.deepEqual(h.inserted, []);
});

test('routes the server command; unknown responses are never guessed from raw speech', () => {
  const h = harness();
  h.event({...final('next clip', 'route_command'), transcript: 'next, clip.'});
  h.event({...final('delete everything', 'none'), transcript: 'delete everything'});
  assert.deepEqual(h.routed, ['next clip']);
});

test('existing upper-volume policy blocks both commands and dictation even after server acceptance', () => {
  const h = harness(), {c} = h, blocked = [];
  c.volumeGuard.enabled = true;
  c._flashTooLoud = message => blocked.push(message);
  c.autoUtteranceLoud = true;
  c.autoLoudPeakDb = -10;
  h.event(final('next clip', 'route_command'));
  assert.deepEqual(h.routed, []);
  c.mode = 'DICTATE';
  c.volumeGuard.tripped = true;
  c.volumeGuard.trippedPeakDb = -9;
  h.event(final('holds the white bag'));
  assert.deepEqual(h.inserted, []);
  assert.equal(blocked.length, 2);
  assert.equal(c.volumeGuard.maxDb, -15);
  assert.ok(blocked.every(message => /speak softer/.test(message)));
});

test('direct insert preserves the exact server payload including command-looking words', async () => {
  const h = harness(), {c} = h;
  await c.startContinuous();
  c.startPushToTalk('button', null, {directInsert: true});
  h.event(final('replace the blue and silver coils'));
  assert.deepEqual(h.inserted, ['replace the blue and silver coils']);
  assert.deepEqual(h.routed, []);
  await c.stop({silent: true});
});

test('PTT waits for a matching flush acknowledgement beyond 4.5 seconds and across a mode change', async () => {
  const h = harness(), {c} = h;
  await c.startContinuous();
  c.startPushToTalk('button'); c.endPushToTalk('button'); h.advance(260);
  const flushContext = c.localFlushContextId;
  assert.equal(h.sockets[0].sent.at(-1).type, 'flush');
  h.advance(6000);
  assert.equal(c.pttFlushing, true);
  assert.equal(h.sockets[0].readyState, 1);
  h.event({...final('Update left hand', 'route_command'), context_id: flushContext});
  assert.equal(c.mode, 'DICTATE');
  assert.notEqual(c.localContextId, flushContext);
  h.event({type: 'flushed', context_id: flushContext - 1});
  assert.equal(c.pttFlushing, true);
  h.event({type: 'flushed', context_id: flushContext});
  assert.equal(c.pttFlushing, false);
  assert.equal(c.listenType, 'continuous');
  assert.equal(h.sockets[0].sent.at(-1).endpointing, 'auto');
  await c.stop({silent: true});
});

test('profile/filter changes close the old stream and handshake with the new settings', async () => {
  const h = harness(), {c} = h;
  c.localFilter = true; c.localUser = 'alice';
  await c.startContinuous();
  assert.equal(h.sockets[0].sent[0].speaker_id, 'alice');
  c.setLocalUser('bob');
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(h.sockets[0].readyState, 3);
  assert.equal(h.sockets[1].sent[0].speaker_id, 'bob');
  c.setLocalFilter(false);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(h.sockets[1].readyState, 3);
  assert.equal(h.sockets[2].sent[0].speaker_id, null);
  await c.stop({silent: true});
});

test('backpressure stops capture with an actionable error instead of dropping words', async () => {
  const h = harness(), {c} = h;
  await c.startContinuous();
  h.sockets[0].bufferedAmount = 64000;
  h.sink.onPacket(new ArrayBuffer(640));
  assert.equal(c.active, false);
  assert.equal(h.capture.stopped, true);
  assert.match(c.lastStatus, /cannot keep up/);
});

test('offline/incompatible servers leave voice stopped and do not invoke browser recognition', async () => {
  for (const health of [null, {status: 'ready', voice_protocol_version: 1},
    {status: 'ready', voice_protocol_version: 2, voice_context_version: 1}]) {
    const h = harness({health});
    await h.c.startContinuous();
    assert.equal(h.c.active, false);
    assert.equal(h.sockets.length, 0);
    assert.match(h.c.lastStatus, /offline|Restart/);
    assert.equal(h.Controller.prototype._spawn, undefined);
  }
});

test('microphone resolving after cancellation is released without reopening a stream', async () => {
  let resolveCapture;
  const pending = new Promise(resolve => { resolveCapture = resolve; });
  const h = harness({capturePromise: pending});
  const opening = h.c.startContinuous();
  for (let i = 0; i < 40 && !h.sockets.length; i++) await Promise.resolve();
  assert.equal(h.sockets.length, 1);
  await h.c.stop({silent: true});
  resolveCapture(h.capture);
  await opening;
  for (let i = 0; i < 12; i++) await Promise.resolve();
  assert.equal(h.capture.stopped, true);
  assert.equal(h.c.localWs, null);
});

test('release while microphone permission is pending flushes after capture is actually ready', async () => {
  let resolveCapture;
  const pending = new Promise(resolve => { resolveCapture = resolve; });
  const h = harness({capturePromise: pending}), {c} = h;
  c.startPushToTalk('button');
  for (let i = 0; i < 8; i++) await Promise.resolve();
  c.endPushToTalk('button'); h.advance(260);
  assert.equal(c.localFlushContextId, null);
  resolveCapture(h.capture);
  for (let i = 0; i < 12; i++) await Promise.resolve();
  assert.equal(h.sockets[0].sent.at(-1).type, 'flush');
  await c.stop({silent: true});
});
