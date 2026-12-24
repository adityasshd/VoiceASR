# Local response-time review, 23 December 2026

Follow-up: the lower-volume gate and built-in vocabulary are now implemented.
See [the new measurements and functional checks](volume-guard.md#validation-and-timing).
The measurements below describe the earlier baseline.

Measured the current source with real local models, real-time paced WebSocket
audio, and automatic endpointing. The test used an isolated localhost service
and temporary copies of the profiles; the user's service, profiles, microphone,
upper-volume policy and `.env` were not changed.

## Results

Three repetitions per case. Times are milliseconds, excluding the duration of
the spoken input. Automatic-mode response estimates start at the last speech
frame indicated by server VAD. PTT response starts at simulated button release
and includes the existing 260 ms audio tail. Those are different reference points.

| Case | Median response | Observed range | Recognizer |
| --- | ---: | ---: | --- |
| Short command, no speaker filter | 322 | 301-341 | Moonshine |
| Short command, speaker filter | 352 | 350-352 | Moonshine |
| Longer edit command, speaker filter | 1385 | 1376-1773 | Whisper base.en |
| Dictation, no speaker filter | 2965 | 2921-2966 | Whisper base.en |
| Dictation, speaker filter | 3071 | 3038-3200 | Whisper base.en |
| Dictation, historical ending-only speaker check | 2834 | 2834-2873 | Whisper base.en |
| Dictation, PTT, speaker filter | 1779 | 1411-2003 | Whisper base.en |

All 21 attempts produced final results without rejection or stream errors.
The command inputs are existing synthetic WAVs. Dictation uses the same
7.8-second excerpt of the historical human recording, compared with the copied
Aditya profile. These are timing tests, not independently labeled accuracy tests.

## Where the time goes

The configured silence wait is 260 ms for commands and 1800 ms for dictation.
After automatic endpointing, median result-delivery delays were 92 ms for the
verified short command, 1125 ms for the longer edit, and 1271 ms for verified
dictation. The wait plus final processing explains the larger dictation delay.

Speaker computation totals were 18 ms for the short command, 130 ms for the
longer edit, and 235 ms for dictation. The historical ending-only dictation
comparison took 49 ms. Window checks therefore added about 186 ms of speaker
computation in this sample; the observed median response difference was 237 ms.
The rest of that difference includes recognition/runtime variation. Early
speaker checks run during capture, so total stage time is not identical to
post-speech delay.

Dictation interpretation, including comma cleanup, took 0.04-0.27 ms across
the cases. It is not a material contributor to the measured delay.

Loading and warming the isolated service took 6.14 seconds in the main run and
5.27 seconds in the longer-command run. This happens at startup, not per command.
Peak process working set in the main run was 546.74 MB. Maximum sampled job queue
wait was 7.44 ms. The test host had only about 0.46 GB of available RAM at the
main run's final sample, while both the isolated and original service existed.
Memory pressure and other desktop applications can affect these timings.

## Implications for the proposed volume-band guard

The existing upper-volume policy remains in place. The proposed lower-volume
gate and interruption-preservation behavior are not implemented and are not
included in these results. Their implementation needs another comparison using
these same recordings, plus labeled nearby-worker interruptions.

The largest measured fixed wait is dictation endpointing. Its 1.8-second value
allows natural pauses; changing it needs checks for clipped or split sentences.
PTT already provides an explicit endpoint with a shorter wait. A future volume
gate should reuse the existing frame processing and avoid adding a second long
buffer or endpoint timer. Target-aware endpointing could prevent a neighbor
from prolonging a recording, but volume alone cannot separate simultaneous voices.

## Reproduction and limits

Run from the repository root with local models and the existing sample WAVs:

```powershell
.venv\Scripts\python.exe scripts/benchmark_latency.py --repeat 3
.venv\Scripts\python.exe scripts/benchmark_latency.py --case long_command_verified --repeat 3 --report reports/latency-long-command-2026-12-23.json
```

The default benchmark now includes all seven cases. Use `--speaker-id` to select
a different existing profile. Historical tail-only verification is confined to
the isolated benchmark process. Production verification stays unchanged.

Evidence: `reports/latency-2026-12-23.json` and
`reports/latency-long-command-2026-12-23.json`. The benchmark completed and Ruff
passed for the new script.

The sample is small; medians/ranges are exploratory and not production latency
percentiles. Auto results were received before sending stop/flush, so those
controls did not bypass the silence wait. Frames were paced at 20 ms. The
speech-end estimate does not include any offset between the actual final spoken
sound and VAD's classification. The measurements exclude real microphone drivers,
browser capture/resampling, app-specific vocabulary hints, the userscript's
upper-volume rejection path, and DOM edits. They measure backend response under
the stated conditions, rather than full browser-to-caption latency.
