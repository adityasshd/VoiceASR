# Speaker recognition review, 23 December 2026

Reviewed the current `TargetJS.js` 1.1.2, Python service, supplied browser trace,
existing profile summaries, and historical local recording. Updated the script
to 1.1.3 with the changes below. Source files are currently untracked in Git,
so this is a review of the current snapshot rather than a commit comparison.
The pasted attachment is console output, not another copy of the script.

## What the supplied trace establishes

| Rejected attempt | Detected speech | Similarity | Required score | Speech RMS |
| --- | ---: | ---: | ---: | ---: |
| Dictation | 6080 ms | 0.2405 | 0.35 | -28.9 dBFS |
| Command | 640 ms | 0.3013 | 0.35 | -36.8 dBFS |
| Command | 620 ms | 0.2284 | 0.35 | -38.5 dBFS |

All three report `detail=speaker_mismatch`, `stt_ms=0`, no clipping, and speech
above the configured -46 dBFS volume floor. Whisper did not hear these attempts:
the speaker gate stopped them first. The long rejection is not explained by
short commands alone. There is no matching recorded audio or verified speaker
label, so these cannot all be classified as false rejections from the trace.

The accepted dictation contains awkward wording, but the expected text/audio is
absent. This is a separate transcription question. Its 15.04-second total includes
capture, pauses and inference; `stt_ms` was 2138 ms. An accepted command used the
fast recognizer. Video play/pause AbortErrors do not explain speaker rejection.

The live health check reported Whisper base.en int8, Moonshine base for short
commands, CAM++ speaker embeddings, Silero VAD, spectral gating, three CPU
threads, one inference worker, and base speaker threshold 0.38. Code previously
relaxed that threshold for short commands and recent matches, explaining 0.35
in the trace. Those policies were not backed by a labeled calibration set.

## Concrete changes

- Final identity verification previously used only the last two seconds while
  transcription consumed the entire utterance. It now also checks overlapping
  contiguous raw windows through longer utterances. Windows are up to two
  seconds, stepped by one second. Interior windows need 800 ms of detected
  speech, or all available speech for brief utterances. The final window is
  always checked, preserving the earlier late-speaker check. All checked windows
  must pass; reported final similarity is the lowest checked score. Short
  interruptions or overlapping voices can still pass these pooled embeddings.
- The configured threshold now applies to every attempt. A prior target match
  or short duration no longer relaxes it. This is a stricter filter and may
  increase genuine-user rejections until enrollment/capture is improved.
- Adding reference recordings checks each full new take against the existing
  profile, requiring at least 0.4 similarity to one existing template. Previously,
  a single wrong-person take could append without any identity consistency check.
  Explicit replacement enrollment remains supported. The check is a heuristic,
  not proof of identity; an already contaminated profile can still pass it.
- Final/rejected results now expose the scored windows and threshold. Successful
  userscript traces retain speaker similarity and audio levels, rather than
  logging this evidence only for rejections. `LOCAL_CAPTURE` logs the microphone
  label and actual browser capture settings for enrollment and live capture.
  Browser microphone preferences are requests, so actual settings matter:
  [MDN capture constraints](https://developer.mozilla.org/en-US/docs/Web/API/MediaTrackConstraints/autoGainControl).

No profiles, model weights, microphone preferences, or `.env` thresholds were
changed. An active server was left running; restart it and reinstall the script
to apply the changes.

## Two nearby workers on separate PCs

The clarified setup is one PC per person. Each PC has its own service, selected
profile and microphone stream. Cross-pickup is an acoustic problem: each microphone
can capture both the local user and their neighbor. The implemented gate computes
speaker embeddings; it does not extract one person's speech from mixed audio.
Ordinary spectral gating and VAD do not provide speaker separation either.

When people speak simultaneously, a mixture can fail the speaker check, or pass
it and still transcribe words from the neighbor. Window checks address some
speaker changes across time; they do not solve simultaneous overlapping speech.
Each worker should use their own close microphone and enroll with the same input
and working distance used for commands. Keep the selected profile's filter on.
Use PTT in periods of heavy cross-talk, recognizing that it limits capture time
without separating voices during that time. Keeping the user's voice stronger
than background conversation matters even in dedicated voice-isolation systems:
[Microsoft voice recognition guidance](https://support.microsoft.com/en-us/accessibility/windows/voice-access/improve-speech-recognition-with-voice-access).

## Evidence and remaining measurement

Both saved profiles contain eight templates. Pairwise template similarities:

| Profile | Minimum | Median | Maximum |
| --- | ---: | ---: | ---: |
| Aditya | 0.4065 | 0.6819 | 0.9364 |
| Ranjeeta | 0.2577 | 0.6255 | 0.9217 |

Maximum cross-profile template similarity is 0.2923. These are enrollment-template
statistics, not live false-accept/false-reject rates. Half-recording templates,
phonetic differences and capture differences can affect them; they do not prove
that another person was enrolled. Summary: `reports/speaker-profile-review.json`.

On three ten-second portions of the historical recording containing enough
speech, window verification passed the Aditya profile at minimum
scores 0.5073, 0.5478 and 0.5031, and failed the Ranjeeta profile. Final-window
computation took about 279-431 ms for five to seven windows on this PC.
The report is `reports/speaker-window-review.json`. This is
neither the failing trace's audio nor an independently labeled accuracy test.

Use `/test` with its optional diagnostic WAV capture to collect distinct clips:
the target speaking alone, the neighbor alone, and both speaking at once. Include
short commands and natural dictation. Record the actual speaker(s) and words for
each clip. Compare the same audio with filtering on and off to distinguish speaker
rejection from transcription errors. Keep tuning and evaluation recordings
separate. Compare genuine acceptance, wrong-person acceptance, mixed-text insertion,
and latency before changing thresholds or selecting a different speaker model.
Do not keep lowering the threshold just to admit failing commands.

Validation: 222 Python tests passed, one real-voice test skipped; 23 JavaScript
tests passed; script syntax, Ruff and strict source typing passed.
Regression tests cover wrong-speaker prefixes, middles,
tails, sparse tails, stable thresholds, profile append rejection and replacement,
plus the existing browser protocol/audio tests, syntax, lint and strict typing.
The real-voice accuracy test still requires separate labeled private recordings.
