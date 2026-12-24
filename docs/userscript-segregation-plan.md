# Userscript segregation and server-owned recognition

## Boundary implemented in 1.1.0

The Python service owns VAD, volume acceptance, speaker verification,
speech-to-text models, transcript normalization, and command interpretation.
`TargetJS.js` captures microphone PCM, sends it to that service, and applies the
returned command against the page's current caption, selection and clip state.
The browser still needs microphone capture; removing recognition does not remove
the audio source used by the server.

Removed from the userscript: browser SpeechRecognition and its fallback,
recognition restarts and watchdogs, interim/final stitching, duplicate-recognition
filters, alternative-transcript scoring, caption-backed command recovery, and
browser-specific recognition timers. The remaining vocabulary and hand-edit
helpers support caption editing and manual correction; they do not run an STT
engine or rescore incoming server results.

The script now consumes `response.action` and `response.command`. Raw
`transcript` is diagnostic data and is not routed as a fallback for an unknown
server intent. Context-dependent operations such as finding a word in a caption,
copying a hand section, undo, clip confirmation and DOM updates remain in the
browser. The current command string is a compatibility bridge to those operations.

## Fixes completed before extraction

1. One-shot dictation stays pending until completion, explicit cancellation, or
   leaving the clip. General dictation's idle timer is suspended between speech
   start and its terminal result/rejection, including model inference time.
2. Mode/context transitions are sent to the server. Both sides carry a numeric
   `context_id`, so old results cannot edit a new clip or cancelled selection.
   Manual caret movement during an active utterance invalidates that context.
3. PTT uses manual endpointing: pauses while the key is held do not execute an
   incomplete command. Audio stops at the release/tail boundary. The client waits
   for `flushed`; a slow response produces a status message, not a socket close.
   Requests exceeding the server's duration cap are rejected without executing
   a truncated command. Stop remains available to cancel waiting requests.
4. Profile/filter changes close the old stream and reopen continuous listening
   with the new speaker reference. Enabling filtering without an enrolled profile
   reports an error instead of silently opening an unfiltered stream.
5. Transport backpressure and startup-buffer exhaustion stop listening with an
   explicit message. Late microphone startup is released after cancellation;
   old asynchronous cleanup cannot close a replacement socket.
6. Enrollment and reference preflight use the same configured volume floor as
   live processing. Speaker identity thresholds were not lowered; actual false
   rejections still require labeled target/non-target recordings.
7. The fast recognizer is limited to at most 1600 ms of detected speech for both
   offline and streaming implementations. Results retain their original model
   transcript and indicate `recognizer=primary|fast_command`. Hand-copy and hand
   edit syntax is canonicalized by the server without rewriting payload text.

## Version 2 wire contract

`/health` and the WebSocket `ready` event advertise `voice_protocol_version: 2`.
Restart the Python service and reinstall/reload the 1.1.0 userscript together.
The userscript reports an incompatible server instead of attempting browser STT.
The current bridge uses the existing localhost username-only configuration;
API-key-enabled clients such as the voice lab remain supported by the service.

Handshake:

```json
{"speaker_id":"alice","sample_rate":16000,"channels":1,"mode":"command","context_id":12,"endpointing":"auto"}
```

Mode changes use the same `mode`, `context_id`, and `endpointing` fields with
`type: "mode"`. `context_id` is a nonnegative safe integer. Changing it discards
the old in-progress audio; audio already decoded into an old result retains its
old ID, and the browser ignores it. Use `endpointing: "manual"` for PTT and
`"auto"` for continuous listening. `flush` finalizes preceding audio without
closing the stream; `flushed` echoes that request's context. The client records
the flush context separately because executing the result may change its mode
before the acknowledgement arrives.

Result example:

```json
{
  "type":"final_result",
  "mode":"command",
  "context_id":12,
  "transcript":"Replace my right hand with the left hand.",
  "recognizer":"primary",
  "intent":"copy_hand",
  "response":{"action":"route_command","command":"copy left hand to right hand"}
}
```

`action: "dictate"` carries dictation text in `command`. `action: "none"` must
not execute an action. Speech, speaker, rejection and completion events also
carry context. Unknown events are ignored. The server keeps default context 0
and automatic endpoints for existing API clients that omit the new fields.

## Proposed source layout

Keep one installable userscript, but maintain its source in modules:

```text
userscript/
  entry.js                     mount/dispose on navigation
  metadata.txt                 userscript name, grants, matches, version
  platform/
    workspace.js               host selectors and clip/caption adapters
    storage.js                 GM/session preferences and local data
  media/
    playback.js                seeking, looping, speed, fullscreen
  voice/
    capture.js                 PCM encoder/worklet and microphone ownership
    transport.js               HTTP/WebSocket, framing, backpressure, heartbeat
    protocol.js                version, message guards and context IDs
    session.js                 PTT/continuous state and cancellation
  commands/
    dispatch.js                server response -> browser operation
    caption.js                 text/range/selection/undo operations
    hands.js                   hand fields, sections, copy and swap
    workflow.js                navigation, confirmation and submission
    spelling.js                explicit spelling/literal command grammar
  ui/
    overlay.js                 toolbar, HUD and status rendering
    panels.js                  help, enrollment and settings
    suggestions.js             captions, suggestions and description rail
    styles.css                 current inline stylesheet
  tutorial/
    levels.js                  tutorial content
    controller.js              tutorial state and event subscriptions
scripts/
  build_userscript.mjs          bundle modules and prepend metadata
dist/
  Labour-Voice.user.js          generated installable artifact
```

Module dependencies should flow from entry/session/dispatch into platform,
transport and pure editing helpers. Pure text helpers must not reach into the
DOM or global controller. Pass the platform adapter and state explicitly.
Session owns microphone/socket disposal; UI subscribes to state and does not
start recognition. Tutorial invokes the same dispatcher as ordinary commands.

## Migration sequence and acceptance checks

1. **Capture the current behavior.** Done for the failing voice lifecycle with
   Node VM tests against the actual controller and Python protocol/pipeline tests.
   Add fixtures for representative captions and native workspace DOM before
   moving page integration code.
2. **Extract capture and protocol first.** Share one PCM implementation with the
   voice lab, including anti-aliasing, byte order and worklet flush tests. Extract
   transport with injected WebSocket/capture dependencies. Keep emitted messages
   identical to protocol v2 and replay the current lifecycle tests unchanged.
3. **Separate session from editor/dispatcher.** Replace controller callbacks with
   explicit operations and a single immutable session state snapshot. Test that
   cancellation, clip changes, selection changes and disposal reject late work.
4. **Extract pure editing and the platform adapter.** Preserve all existing hand,
   selection, copy, spelling and undo behavior on caption fixtures. Add DOM
   integration tests for delayed editor opening and native input/change events.
   The adapter becomes the only place that knows host CSS selectors.
5. **Extract UI, media and tutorial.** Move styles without changing selectors;
   replace direct cross-module global reads with events or injected interfaces.
   Verify normal/fullscreen playback, keyboard shortcuts and tutorial transitions.
6. **Introduce the deterministic bundle.** Bundle locally into one IIFE, prepend
   metadata verbatim, preserve source maps for development, and keep production
   independent of remote `@require` URLs. A build check must fail on a stale bundle
   or browser STT references. Track source modules; generate `dist/`.
7. **Replace the string compatibility bridge later.** Extend server responses to
   a versioned discriminated operation union (`copy_hand`, `replace_text`, etc.)
   with validated entities. Dispatch typed operations directly; retain only
   caption-local text matching in the browser. Test every documented command
   through server interpretation and browser execution before removing each
   legacy parser branch. Do not move full captions to the server just to resolve
   DOM state.

Each extraction should preserve behavior and pass tests before the next one.
The physical module split and build system are planned work; this change removes
the obsolete recognition layer and stabilizes the boundary first. `TargetJS.js`
is no longer ignored by Git and remains the maintained source until that migration lands.

## Verification commands

```powershell
uv run pytest -q
node --test tests/audio_utils.test.mjs tests/userscript_voice.test.mjs
node --check TargetJS.js
uv run ruff check src scripts tests
uv run mypy src
```

The automated voice tests use controlled models and capture/transport doubles.
They validate routing, resource ownership and event ordering, not the accuracy
of a real microphone, accent or speaker model. Keep the opt-in real-speaker test
and measure false accepts/rejects before changing identity thresholds.
