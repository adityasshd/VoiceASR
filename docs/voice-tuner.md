# Tiny/base terminal tuner

Run local speech recognition, change settings, and immediately retry a take.
This changes decoding and audio boundaries, not model weights. Only tiny.en and
base.en are candidates. Small.en is excluded because of the measured latency.

## Start

From the repository root:

```powershell
uv sync --locked --extra tuner
# Only needed if these local STT bundles are missing:
uv run scripts/prepare_models.py --stt-only --whisper tiny.en
uv run scripts/prepare_models.py --stt-only --whisper base.en
uv run --extra tuner scripts/voice_tuner.py
```

The tuner does not start FastAPI, read `.env`, ask for an API key, load a speaker
model, or download models during recognition. It uses one local CTranslate2 model
on CPU. The optional `sounddevice` dependency supplies microphone access; on
Windows its pip distribution includes PortAudio.
[sounddevice installation](https://python-sounddevice.readthedocs.io/en/latest/installation.html).

## Use the terminal

```text
tune> record
                       # Record a five-second take; the microphone closes before decoding.
tune> set beam_size 3
tune> again
                       # Same recording, new settings. Model stays loaded.
tune> set model base.en
tune> again
                       # Model changes reload weights; beam/VAD changes do not.
tune> set mode dictation
tune> live
                       # Continuous microphone recognition; Ctrl+C returns to this prompt.
tune> set mode command
tune> set record_seconds 10
tune> record
tune> score replace right hand with the left hand
                       # Score the latest take against what was actually spoken.
tune> show
tune> explain
tune> save
tune> quit
```

Pressing Enter is the same as `record`. Timed recordings are saved in
`recordings/voice-tuner/`; they can be reused for every model/settings comparison.
`again` reruns the last timed take or loaded file. `live` prints continuously and
does not replace that last take. Continuous utterances are also saved when
`save_audio` is true. All previews are local; no annotation actions execute.

Settings use JSON values: `set denoise false`, `set device 2`,
`set hotwords "left hand, right hand"`, `set initial_prompt ""`.
When switching from the base vocabulary preset to tiny, also run `set hotwords ""`
to avoid carrying the base-only hints into the tiny baseline.
`save` writes the current options to the selected config file. To reset, edit
`configs/voice-tuner.json` or use a separate `--config` file. Missing fields use
the script's defaults.

List microphones and select one before listening:

```powershell
uv run --extra tuner scripts/voice_tuner.py --devices
```

```text
tune> set device 2
tune> live
```

The device numbers are machine-specific. `capture_rate=0` uses the selected
microphone's default rate and resamples once to 16 kHz. Inference runs outside
the microphone callback; a bounded queue reports overflow instead of silently
dropping audio. The real microphone callback was checked here at 44.1 kHz with
ten resampled 20 ms frames. No audio from that check was saved or transcribed.

## Saved files and comparisons

```text
tune> file Recording.m4a
tune> set beam_size 3
tune> again
tune> whole Recording.m4a
```

`file` runs the endpointed recognizer; `whole` bypasses endpoints to diagnose lost
context. They are different tasks: `whole` is not a low-latency live-mode result.
No compressed-audio support was added to the web API; the tuner decodes locally.

For a reproducible comparison, place the actual spoken text in a UTF-8 text file:

```powershell
uv run --extra tuner scripts/voice_tuner.py --file Recording.m4a --reference reports/recording/reference.txt --sweep --report reports/voice-tuner/compare/run.json
```

The default sweep compares fixed 400 ms, adaptive 400 ms, beam size 3, and JS
vocabulary hints for both models. `--profiles` selects individual experiments:

```powershell
uv run --extra tuner scripts/voice_tuner.py --file Recording.m4a --reference reports/recording/reference.txt --sweep --profiles baseline400 js650 beam3 fast220 raw400 --report reports/voice-tuner/compare-more/run.json
```

Sweep reports are written beside the requested report path: one JSON per
model/profile plus `summary.json`. Each model loads once, then the profile options
are changed; tiny is released before base is loaded. Reference text is used only
after recognition for WER. It is not a prompt. Scores normalize punctuation/case,
but retain repetitions, inserted words and missing words. WER can exceed 100%
when a model inserts a lot of text. The recorded audio and supplied script are
private local files, not repository source files.

## Results on the supplied recording

Against the user's 40-word reference, with no target transcript provided to the
recognizer:

| Model / settings | WER | Total compute for 30.89 s audio | Observed problem |
|---|---:|---:|---|
| tiny, original 400 ms / beam 1 | 27.5% | 7.85 s | Lost/misheard command words |
| tiny, adaptive 400 ms / beam 3 | 25.0% | 7.74 s | Some fragments merge; modest WER gain |
| tiny, 650 ms / beam 3 | 12.5% | 2.88 s | Separate commands merge into three batches |
| tiny, command vocabulary hints | 302.5% | 9.45 s | Repeated `click` hallucinations on short noises |
| base, original 400 ms / beam 1 | 25.0% | 15.41 s | Missing hand-copy words |
| base, adaptive 400 ms / beam 3 | 22.5% | 17.85 s | Small gain, higher compute |
| base, command vocabulary hints | **2.5%** | 15.18 s | `binding` becomes `winding`; commas and command batches remain |
| base, 650 ms / beam 3 | 30.0% | 6.54 s | Merged commands and worse text |

The raw-audio/VAD-1 combined experiment reached 22.5% for tiny and 27.5% for base;
it changed two controls, so it cannot attribute that difference to denoising alone.
The 220 ms early probe increased calls from 10 to 16 and gave no overall WER gain
over the corresponding 650 ms settings. The larger shared-context improvement
in the earlier full-file diagnostic does not imply that the same improvement
will appear for every shorter chunk.

The standalone process's current RSS was around 160 MB for tiny and 217 MB for
base in these warm sweeps. These are current-RSS snapshots, not peak limits or
the earlier API-plus-speaker-model memory measurements. Compute numbers exclude
loading, capture time, endpoint waiting and network transport.

The best base text preset is saved separately:

```powershell
uv run --extra tuner scripts/voice_tuner.py --config configs/voice-tuner-base-vocabulary.json
```

A fresh-process check reproduced one word error out of 40 (2.5% WER), with
16.72 s total compute for this recording. Its evidence is
`reports/voice-tuner/base-preset-check.json`. The two sweep directories contain
the other individual profile reports and their summaries.

It uses only the generic JS command vocabulary, not `binding coils` or the full
reference sentence. On this calibration clip it preserved the initial `Left hand`
and recovered the missing hand-copy phrase. Its extra comma after verbs, such
as `remove, right hand`, can still prevent the existing router from matching.
The first block also contains more than one command. Therefore its low WER is
**not a claim of 97.5% successful actions**. Do not apply its hotwords to tiny:
the measured repetition failure is why the ordinary tiny config leaves them empty.

These are single-recording tuning results, not held-out accuracy. Compare new
recordings, silence and different object words before choosing a default. The
web service's current runtime settings have not been replaced by a tuner preset.

## Boundary recommendations from TargetJS.js

Relevant source locations: timing constants near lines 36–47,
`_autoFlushDelayMs` near line 6653, `_flushAutoUtteranceImpl` near line 6715,
`VoiceHandCopy` near line 2256 and `repDangling` near line 4848.

| Situation | What the JS does | Recommendation for local Whisper |
|---|---|---|
| Short, complete command: `next clip`, `remove right hand` | 220 ms text-settle timer | Begin with a 400 ms audio probe; test 220 separately because it costs extra decodes. Only exact standalone forms qualify. |
| Ordinary complete command | 650 ms text-settle timer | Keep a 400 ms audio pause initially. Copying 650 directly merged commands in this recording. |
| Unfinished `replace ... with`, hand-copy destination, scoped prefix | About 2100 ms continuation wait | Experimental continuation hold, not a final action. Keep the audio and re-decode if speech resumes. |
| Dictation | 1800 ms, or 2500 ms after `the`, `and`, `holds`, etc. | Set `mode=dictation` explicitly; preserve caption payload and do not split on command-looking words. |
| Spelling | Wait for a terminator such as `end spelling` | Preserve spelling state; do not infer a destructive command from a partial spelling phrase. |
| Cancel/stop/undo | 140 ms text-settle escape | Separate control handling; a batch Whisper decoder cannot respond in 140 ms before inference completes. |
| `AWAITING_ERROR` | 350 ms and restricted routing | Requires the browser's active mode/context; the tuner does not simulate that DOM state. |

**The JS timers settle existing recognition text. Python's audio-silence timer
chooses when to run recognition. They are different clocks.** The JS also checks
recent interims before flushing and tracks consumed prefixes; a single global
audio gap cannot reproduce those features.

The ordinary config consequently keeps the measured 400 ms baseline and disables
experimental adaptive holds. The base vocabulary preset enables them so you can
reproduce its result. In command mode, obvious mixed-command text is flagged and
its route preview suppressed. This is a diagnostic check, not a complete command
parser: captions and edit payloads can legitimately contain those words.

For browser integration, use recognized text plus the actual command/dictation
mode, require complete grammar, retain unfinished text/audio, and track which
portion was committed to avoid duplicate actions. Preserve raw transcripts and
only normalize known command syntax. Do not split every `and`, comma or `hand`;
your replacement value itself contains `blue and silver`.

Two concrete grammar details in the current JS:

- `VoiceHandCopy`'s reverse pattern requires a destination noun such as `actions`
  or `caption`. The unambiguous form already supported there is **`copy left hand
  to right hand`**. The Python parser additionally accepts `replace right hand
  with the left hand`; that server acceptance does not prove that the JS will
  copy rather than take its generic replacement path.
- A dangling `replace cup with` intentionally selects `cup` and enters one-shot
  dictation in `repDangling`. Decide whether the future bridge should preserve
  that two-stage behavior or hold for a complete replacement; changing only the
  VAD timeout cannot make that decision.

For immediate microphone practice, say one complete command per timed take.
Use `mode=dictation` for caption text. Then test continuous speech separately;
better WER for a long merged utterance is not automatically a better command
boundary.

## Parameter reference

`uv run --extra tuner scripts/voice_tuner.py --explain` describes every editable field, including
its default. Main decoding options follow the installed faster-whisper API:
[upstream decoding parameters](https://github.com/SYSTRAN/faster-whisper/blob/master/faster_whisper/transcribe.py).

| Setting | What to change / tradeoff |
|---|---|
| `model`, `models_dir` | Select tiny/base and local bundles. |
| `cpu_threads`, `compute_type` | Start with 2–3 CPU threads and int8. Thread/precision changes reload the model. |
| `beam_size`, `patience` | Greedy 1 versus wider 3/5; more search can increase time and worsen some words. |
| `temperature`, `best_of` | Keep 0 for deterministic testing. Above 0 uses sampling; beam/patience no longer apply, and best_of increases sampling cost. |
| `max_new_tokens` | 128 initially; a lower cap can truncate speech. |
| `hotwords`, `initial_prompt` | Optional vocabulary/style bias. Leave empty first; hints are not guaranteed constraints. |
| `repetition_penalty`, `no_repeat_ngram_size` | 1 and 0 disable these controls. Stronger settings may suppress hallucinated repetitions and also erase legitimate repeats. |
| `no_speech_threshold`, `log_prob_threshold` | Whisper's joint no-speech/average-log-probability skip logic; separate from WebRTC sensitivity. |
| `compression_ratio_threshold` | Repetition/fallback heuristic. The tuner passes a scalar temperature, so it does not cycle through temperature fallbacks. |
| `mode`, `adaptive_boundaries` | Explicit command/dictation mode; optional grammar-aware continuation experiments. |
| `probe_ms`, `command_pause_ms`, `fast_pause_ms` | First-decode pause, ordinary audio endpoint and exact-short-command pause. A short-command result still cannot arrive before probe plus inference. |
| `continuation_ms`, `dictation_pause_ms`, `dictation_continuation_ms` | Longer waits for unfinished commands and dictation breathing room. |
| `min_speech_ms`, `vad_aggressiveness`, `denoise` | Reject short triggers, tune VAD 0–3, and compare spectral gating with raw audio. |
| `max_utterance_seconds` | Hard bound, 2–30 s. Forced endings are flagged; completeness is not assumed. |
| `device`, `capture_rate` | Microphone index/name and native/default sample rate before resampling. |
| `mic_buffer_seconds`, `record_seconds`, `save_audio` | Bounded continuous queue, timed-take duration, and optional saving of continuous utterances. Timed record takes are always saved. |

A practical order: record a few held-out phrases; compare tiny/base; vary beam 1/3;
test hints separately; vary VAD/denoising separately; finally adjust boundaries in
continuous mode. Record actual spoken text, not the command you intended to say.

Verification: the full Python suite passed 135 tests with one opt-in real-speaker
test skipped. All 15 focused tuner tests passed again after the final preview
adjustment. Ruff lint and strict source typing passed. The documented locked uv
launch and the real microphone/resampling callback were also checked.
