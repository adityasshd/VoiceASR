# Userscript and backend review — 22 December 2026

Follow-up: the reported integration defects are addressed in userscript 1.1.0
and voice protocol v2. See [the completed fixes and module-split plan](userscript-segregation-plan.md).
Follow-up validation: 179 Python tests passed with one opt-in real-speaker test
skipped; 21 JavaScript tests passed. Syntax, Ruff and strict source typing passed.
The findings and measurements below describe the original, pre-fix review.

Reviewed the current `TargetJS.js`, the Python pipeline/API, tests, live `/health`,
and the supplied DevTools trace. This repository has no commits, so there is no
previous revision against which to establish an exact change list. No application
code or live configuration was changed during this review.

The running service reports Whisper base.en, an additional Moonshine base command
recognizer, Silero VAD, spectral gating, one inference worker, and three CPU
threads. Command endpoint silence is 260 ms; dictation endpoint silence is
1800 ms. Whisper emits final transcripts only. The speaker base threshold is
0.42, with duration/recent-match adjustments in `StreamSession`.

## Findings, in priority order

### 1. Dictation expires during local speech or inference (high)

`TargetJS.js:7553` starts a ten-second idle timer. Its emptiness checks use
`autoChunks` and `latestInterim`, which the local backend never fills. The local
`speech_start` and `partial_transcript` handlers at line 6849 do not reset or
suspend that timer. A legitimate utterance, endpoint wait, or inference can
therefore outlast it. The backend also permits utterances up to fifteen seconds.

The supplied trace shows the consequence directly:

| UTC time | Event |
| --- | --- |
| 10:26:29.526 | “Update left hand” enters one-shot DICTATE. |
| 10:26:31.512 | A 320 ms segment is rejected for low volume. |
| 10:26:39.535 | The ten-second timer returns the browser to COMMAND. |
| 10:26:48.058 | The replacement description arrives as a final transcript. |
| 10:26:48.078 | The command router rejects the description as an unknown command. |

The log does not show when the replacement speech began or how much time was
spent in inference. It does establish that recognized caption text reached the
wrong browser mode.

The timer also assigns `this.mode = 'COMMAND'` directly instead of calling
`setMode()`. Consequently it never sends the backend the corresponding mode
change. The browser can reject caption text as a command while the server is
still treating audio as dictation, including its longer endpoint wait.

Reproduced with the actual `VoiceController` class in a Node VM and a fake clock:
enter dictation at t=0, deliver local speech_start at t=5 s, fire the idle timer at
t=10 s. The browser changes to COMMAND, and the only WebSocket mode message is
the earlier `dictation` message.

Fix direction: track local utterance/inference activity, retain the pending
replacement until completion or explicit cancellation, and synchronize every
mode transition. Preserve the originating utterance's mode/context when routing
a delayed result.

### 2. Browser SpeechRecognition fallback is broken (high)

The controller repeatedly calls `this._spawn()`, but the class has no `_spawn`
method. Recognition event setup appears after `return true` inside
`_acceptFinal()` at `TargetJS.js:8796`, making that setup unreachable.
`_acceptFinal()` itself references undefined `norm` and `repeatable` variables.

Reproduced by extracting the actual class: `_spawn` is undefined, and calling
`_acceptFinal('next clip', 1)` throws `ReferenceError: norm is not defined`.
Local operation avoids this code, but switching to browser speech when the
local service is unavailable will fail. Syntax checking does not detect this.

Fix direction: restore separate, complete recognition-start and final-filter
methods, with runtime coverage of fallback and restart paths.

### 3. The supplied speaker/volume rejections happen before STT

`StreamSession.finish()` checks volume and speaker identity before running
Whisper or accepting a fast command result.

| Trace rejection | Measurement | Acceptance requirement |
| --- | --- | --- |
| First speaker mismatch | similarity 0.2832; 320 ms speech | similarity at least 0.36 |
| Low volume | speech RMS −44.2 dBFS; 320 ms speech | speech RMS at least −42 dBFS in current defaults |
| Later speaker mismatch | similarity 0.1613; 2300 ms speech | similarity at least 0.38 in that event |

These are separate gates, rather than evidence of Whisper misunderstanding those
utterances. The exported text contains no corresponding audio or verified
speaker labels, so it cannot establish that the rejected voice was the enrolled
person. Very short reference comparisons and microphone/capture differences
need evaluation with labeled audio; the later low score is not explained by
short duration alone.

There is also a concrete configuration inconsistency: enrollment accepts detected
speech down to −45 dBFS (`pipeline/enrollment.py`), but live processing defaults
to a −42 dBFS floor (`config.py`). A reference near −44 dBFS can pass enrollment
while speech at that same level is rejected during use.

Fix direction: align recording-quality requirements and live feedback, then
compare labeled target/non-target recordings made with the same microphone and
working voice. Do not treat a lower similarity threshold as proof of a repair.

### 4. Changing the selected user or filter does not update an open stream (medium)

`setLocalUser()` and `setLocalFilter()` at `TargetJS.js:6539` change preferences
and redraw the UI. Speaker selection is sent only during `_openLocalStream()`.
The backend loads its reference prototypes once in `Runtime.new_session()`.

Turning filtering off during continuous listening can therefore leave speaker
rejections active. Turning it on or selecting another user can display a new
state while the server retains the previous selection. The built-in lab disables
these controls during listening; the userscript does not.

Fix direction: restart the stream on a profile/filter change, or disable the
controls with a clear instruction to stop listening first. Until then, stop and
restart listening after changing them.

### 5. Additional loss and recognition risks (medium)

- `TargetJS.js:6819` finishes PTT cleanup after a fixed 4.5 seconds without
  requiring the server's `flushed` acknowledgement. With a slow result on a
  standalone PTT stream, this closes the socket and discards that result. This
  is a code-path risk; the supplied trace does not prove it occurred.
- `TargetJS.js:6699` silently drops microphone packets when WebSocket buffered
  data exceeds 64000 bytes. That can remove words and distort timing under
  backpressure. The built-in lab instead reports overload and stops listening.
- The offline Moonshine fast path is not restricted by
  `MAX_FAST_COMMAND_VOICED_MS`; that duration guard applies to its streaming
  alternative. A recognized command-shaped result can bypass Whisper even for
  longer audio. Its confidence is a grammar score, not acoustic confidence.
  The path also replaces the reported transcript with the canonical command,
  hiding the original fast-recognizer wording. Preserve that raw output and
  decoder provenance to diagnose future recognition mistakes.

The repeated video `play()`/`pause()` AbortErrors do not explain the reported
speaker and volume gates. The userscript's explicit playback call already has
an AbortError handler; locating the uncaught caller requires its full stack or
the host application code.

## Validation and limits

- Python suite: **167 passed, 1 skipped**. The skipped test requires real model
  inputs; a passing mocked suite does not establish speaker or accent accuracy.
- JavaScript audio utilities: **9 passed**. These test the lab's shared audio
  utilities, not the complete userscript controller.
- `node --check TargetJS.js`: passed.
- Ruff on `src`, `scripts`, and `tests`: passed.
- Node runtime reproductions confirmed both the local dictation timeout/mode
  desynchronization and the broken browser fallback.
- Strict typing could not be rerun: its Python launcher returned Windows
  `permission denied` before analysis began.

Repair the dictation lifecycle and fallback first. Then evaluate microphone and
speaker acceptance with labeled recordings; only after isolating those gates
does a same-audio model comparison answer transcription-accuracy questions.
