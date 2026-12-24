# Recording.m4a comparison

Current scope: only tiny.en/base.en are candidates. Small.en is excluded for
latency; its measurements below are retained as historical evidence.
See [the terminal tuner and JS boundary recommendations](voice-tuner.md).

The supplied recording is 30.890625 seconds of stereo 48 kHz AAC. It was decoded
locally to mono 16 kHz audio. The original was preserved. Overall RMS is −24.18
dBFS; only 0.002% of decoded samples reach full scale, so severe clipping is not
apparent from this measurement.

This is more representative than the earlier synthetic test. **Small.en has the
lowest word error rate in the current endpointed pipeline; base.en is the more
practical next live-test candidate on this CPU.** Small.en is too slow here for
the present continuous pipeline. Base.en improves overall WER only slightly over
tiny.en on this clip, although it recovers useful command words that tiny misses.
The configured model remains tiny.en; base.en and small.en are available locally.

## Method and limits

All four runs used the same recording, spectral gate, WebRTC VAD aggressiveness
2, 100 ms speech minimum, 400 ms endpoint hangover, three CPU threads and one
inference worker. Speaker filtering was disabled to isolate STT. The actual
StreamSession and intent parser processed the full recording, including pauses.
The benchmark's RSS admission limit was 4096 MB so candidates could be measured;
the application's limit remains 700 MB. Timing excludes model loading.

The user supplied their remembered script after all model runs. It contains 40
words after correcting the typing slips `te` → `the` and `silve` → `silver`.
Scoring ignores case and punctuation and retains the initial standalone `Left
hand`. It concatenates every final transcript chronologically, including extra
words such as `Okay`; missing transcript words count as deletions. The reference
was never fed into any recognizer or used as a decoding prompt.

Reference:

> Left hand. The left hand holds the blue and silver binding coils. Replace right
> hand with the left hand. Remove right hand. Update left hand. Right hand. Both
> hands. Change blue and silver to black and silver in both hands.

The media viewer could not open M4A directly. An MP4 copy remuxed the original
AAC soundtrack, but this assistant runtime cannot perceive the returned audio.
Thus WER is against the user's remembered script, not an independently audited
word-by-word listening transcript. A single recording cannot establish general
user/accent accuracy or speaker discrimination.

## Same-audio results

VAD produced ten utterances long enough for STT and two shorter rejected sounds.

| Model | Word errors / 40 | WER | Final transcripts | Unknown intents | Empty STT results | Median STT time | Peak process RSS |
|---|---:|---:|---:|---:|---:|---:|---:|
| Previous Zipformer | 25 | 62.5% | 7 | 7 | 3 | 490 ms | 244 MB |
| Whisper tiny.en int8 | 11 | 27.5% | 7 | 4 | 3 | 830 ms | 304 MB |
| Whisper base.en int8 | 10 | 25.0% | 8 | 2 | 2 | 1433 ms | 400 MB |
| Whisper small.en int8 | 4 | 10.0% | 8 | 3 | 2 | 5184 ms | 776 MB |

Transcript/intent counts are not correct-command counts. In particular, an incorrect
transcript can still match a rule. Unknowns can also be legitimate fragments,
multiple commands, or out-of-grammar speech. STT times cover model computation
per final utterance, not microphone-to-action delay. This was offline feeding,
so no real-time capture queue or network latency was measured.

Total processing for this 30.89-second file was 5.95 s for Zipformer, 7.89 s for
tiny.en, 14.88 s for base.en and 52.93 s for small.en. Small.en exceeded real time
on this recording and its p95 STT time was 6.10 s, longer than the five-second
queued-audio budget. Base.en's p95 was 1.63 s.

## Transcripts at useful timestamps

Times include the VAD endpoint's trailing silence.

| Interval | tiny.en | base.en | small.en |
|---|---|---|---|
| 1.30–9.26 s | Left hand, knee, left hand, hold, the blue and silver binding cords. | Left hand holds the blue and silver winding coils. | The left hand holds the blue and silver binding coils. Replace right hand with |
| 9.38–11.70 s | in the left hand. | the left hand | the left hand |
| 12.80–14.66 s | remove the right hand | remove the right hand. | remove right end |
| 15.94–17.72 s | Update left hand. | update left hand. | Update left hand. |
| 18.24–20.32 s | Right, Tanto. | Right hand. | Right hand. |
| 20.40–22.56 s | Both hands. | both hands | Both hands. |
| 25.16–29.54 s | chain blue and silver to black and silver in both ends. | Change blue and silver to black and silver in both hands. | change blue and silver to black and silver in both hands |

For comparison, Zipformer returned `DE MORD WOULD I TEND`, `RIGHT DOWN TO`,
`BOTANS`, and `BLUENT SEVERAL TO BLACK AND SILVER IN BOTH HANDS` at the last
four corresponding command intervals; all seven of its finals were unknown.

## Endpoint/context diagnostic

Base.en was also given the entire recording without VAD endpoints. This is a
diagnostic transcription, not an action batch that the current router can execute.
It returned the same text with the spectral gate enabled and disabled:

> Left hand holds the blue and silver winding coils. Replace right hand with the
> left hand. Remove right hand. Update left hand. Right hand. Both hands. Change
> blue and silver to black and silver in both hands.

Both contextual passes have **four errors / 40 words = 10% WER**. They omit the
initial `Left hand`/repeated hand wording (three deletions under the optimal word
alignment) and substitute `winding` for the reference's `binding`. The complete
hand-copy phrase appears in these passes but is fragmented or lost in the
endpointed base.en output. Thus endpoint/context handling substantially affects
this recording's result. The identical raw/enhanced text gives no evidence that
the spectral gate is the cause of this particular failure.

Simply increasing the hangover can merge separate commands as well as preserve
an unfinished command. The current parser handles one command per utterance.
Hand dictation also permits arbitrary payload text, so blindly splitting on
words like `replace` could corrupt real dictation. Robust handling needs command
completion and dictation-mode context, or a clear pause between commands.
No global hangover change or guessed ASR correction was made from this one clip.

## Parser fixes from this review

- `remove the right hand` previously returned `delete_text` with target
  `the right hand`; it now returns `hand_edit`, operation `remove`, hand `right`.
  Natural `the`/`my` also work for the other existing hand-edit verbs.
- `Replace right hand with the left hand` now returns `copy_hand`, source `left`,
  destination `right`, when supplied as a complete command. This fixes its text
  interpretation; it does not reconstruct words missing from an STT fragment.
- Literal payloads and ordinary scoped text deletion are preserved. Six focused
  regression cases were added. The benchmark JSON retains the parser outputs
  measured before these fixes, so the original evidence is not overwritten.

The service still returns commands for a browser router. These server parser
changes do not by themselves validate or replace TargetJS's microphone bridge.

## Evidence and reproduction

Files under the ignored `reports/recording/` directory:

- `metadata.json`, `recording-16k.wav`: decoded audio metadata and working WAV.
- `tiny.json`, `base.json`, `small.json`, `sherpa.json`: timestamped transcripts,
  intents, rejection details, signal measurements and timings.
- `base-context.json`: endpoint-free raw and enhanced text comparison.
- `reference-score.json`: supplied script, explicit typo normalization, word
  counts and error counts computed after all recognizer runs.
- `listening-copy.mp4`: original AAC soundtrack with a black video track.

```powershell
uv run scripts/benchmark_recording.py Recording.m4a --model models/whisper-tiny.en --report reports/recording/tiny.json
uv run scripts/benchmark_recording.py Recording.m4a --model models/whisper-base.en --report reports/recording/base.json
uv run scripts/benchmark_recording.py Recording.m4a --backend sherpa --model models/sherpa-onnx-streaming-zipformer-en-2023-06-26 --report reports/recording/sherpa.json
```

Run models sequentially. `--speaker-id Aditya` optionally tests the existing
profile too; it was not used for the STT comparison and cannot establish false
accept/reject rates from a single unlabeled recording.

The CLI decodes locally through PyAV directly. The installed faster-whisper file
helper passed an obsolete `metadata_errors` argument to the installed PyAV; this
utility avoids that mismatch. Existing live PCM and strict-WAV API paths do not
use that helper. No API upload formats or runtime model settings were changed.

Validation after the recording-driven grammar fixes: 120 Python tests passed,
one opt-in real-speaker discrimination test skipped, Ruff lint and strict source
type checks passed. The actual recording was also exercised through all four
native recognition backends as described above.
