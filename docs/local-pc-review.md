# Local PC migration and session review

Follow-up: [the supplied human recording](recording-review.md) changes the next
model-trial recommendation to base.en and exposes command endpointing issues.
Current tuning is restricted to tiny.en/base.en; small.en is excluded for latency.
The small-model measurements below are historical evidence, not a recommendation.

Reviewed 22 December 2026. Each user runs the service on their own PC. Keep
tiny.en CPU int8 as the baseline until real microphone recordings establish a
better choice. An i3/i5 label and 8 GB of installed RAM alone cannot establish
usable latency, especially alongside the annotation application.

## Verification of the other agent's claims

The supplied JSON files contain saved events, not audio or independently verified
speaker/transcript labels. The earlier session has no model/capture context; its
backend cannot be established from that file alone. The new session explicitly
records faster-whisper tiny.en, a 0.58 speaker threshold, 100 ms minimum speech,
400 ms hangover and WebRTC aggressiveness 2.

| Saved event metric | Earlier session | New tiny.en session |
|---|---:|---:|
| Events | 50 | 30 |
| Final transcripts | 24 | 14 |
| Empty-transcript rejections | 20 | 0 |
| Speaker-mismatch rejections | 6 | 16 |
| Unknown intents among finals | 19 | 11 |
| STT time among finals, median | 496 ms | 907 ms |
| STT time among finals, range | 308–1617 ms | 835–1084 ms |
| Queued audio among finals, median | 90 ms | 960 ms |
| RSS among finals, range | 137–194 MB | 205–252 MB |

The zero empty transcripts and several much clearer sentences support a promising
STT improvement. They do not establish an accuracy percentage: these are different
utterances, different settings and different speaker-filter use. Only one old final
has a speaker similarity; the other 23 have no similarity. The expected-phrase field
stayed on a hand-object command while many transcripts concern other speech. Its
stored phrase-match scores cannot be used as verified word-error labels.
The sentence `save draft play the video post the video` also cannot be called
accurate without the audio; it differs from the enrollment prompt's `pause the video`.

All 14 new finals carry the requested `Aditya` profile ID and similarities
0.5854–0.8334. That ID is the profile being compared, not proof of who spoke.
Without target/non-target labels, neither false accepts nor false rejects can be
calculated. Calling the speaker filter reliable is premature. The lower threshold
also changes the acceptance tradeoff.

All 16 new mismatch events have `stt_ms=0`, confirming STT was avoided. Thirteen
have low similarities (−0.0803 to 0.1296), but their RMS range is **−45.4 to
−32.7 dBFS**, not −45.4 to −36.4 as claimed. The other three have similarities
0.4051, 0.4787 and 0.5195 and RMS −30.9, −27.5 and −25.3 dBFS. Levels and similarity
alone cannot distinguish quiet target speech, another person, or noise.

Five rejected events have only 100–140 ms of detected speech. A 160 ms minimum
would avoid those five speaker calls in this log, but can also reject fast valid
commands. This is an experiment to evaluate, not an established accuracy fix.

The reported memory range mixes different event sets: new finals measure
204.52–251.51 MB; all new events measure 194.85–251.51 MB. The inference duration
is consistent with incoming audio accumulating during whole-utterance Whisper
decoding. `buffered_audio_ms` is queued audio, not a direct endpoint-latency measure.

The previous agent's healthy port-8001/PID report was a point-in-time observation.
Port 8001 was unreachable during this review; its historical PID and idle memory
cannot be verified as current state.

## Changes made

- Defaults and `.env.example`: faster-whisper tiny.en, one inference worker,
  two native threads, two stream slots, one upload, eight admitted jobs.
- Existing `.env`: retained the measured tiny.en/three-thread setup and speaker
  settings; reduced uploads/jobs and corrected the unused sherpa bundle path.
  The API key was preserved.
- Default model provisioning now matches the default Whisper backend. base.en,
  and multilingual tiny/base can be explicitly provisioned. Small.en was later
  removed from the provisioning choices because of latency.
- CLI documentation and WebSocket tools consistently use port 8001. The load
  tool now defaults to one client. Legacy concurrency tests explicitly opt into
  the shared-server configuration.
- Natural hand edits with `the`/`my` now produce `hand_field_edit`, with hand,
  field, target and replacement entities. Articles in payloads are retained.
- Trailing hand scope no longer consumes literal/scene/dictation payloads such
  as `literal a cup in right hand`, or `select the cup held in right hand`.
- The RSS guard still defaults to 700 MB but permits explicit experimental
  limits up to 4096 MB. Removed the obsolete blanket 500 MB target warning.
- Added reproducible session auditing and labeled, identical-audio model
  benchmarking. Reports stay in the ignored `reports/` directory.
- Added private session-export filenames to `.gitignore` for repository handover.

The reference `TargetJS.js` already contains many en-IN prefix repairs. Arbitrarily
rewriting garbled transcripts into actions would require evidence of what was
spoken. No speculative repairs were added. The Python service returns actions
for a browser router; the voice lab only previews them. Replacing TargetJS's Web
Speech microphone capture and routing the PCM service results remains a separate
client integration. In particular, its reference hand grammar does not explicitly
accept `my` everywhere that the server now does. Server parser success alone
does not prove browser action execution.

## Model comparison on existing synthetic clips

Nine existing Windows SAPI clips: David/Zira `next`, `next clip`, `save draft`,
`select left hand`, plus the full hand-object enrollment sentence. All runs use
the same manifest, three CPU threads, one inference worker, the actual audio
pipeline, 100 ms minimum speech, WebRTC aggressiveness 2 and 400 ms hangover.
Speaker filtering is disabled. This PC reports eight logical CPUs and 7.75 GiB
RAM; these figures do not represent every i3/i5. Each model ran in its own process.

| Model | Normalized WER | Exact intent count | Median clip compute | Peak process RSS |
|---|---:|---:|---:|---:|
| Zipformer 2023-06-26 | 0% | 9/9 | 472 ms | 232 MB |
| Whisper tiny.en int8 | 0% | 9/9 | 803 ms | 299 MB |
| Whisper base.en int8 | 10.3% | 7/9 | 1948 ms | 395 MB |
| Whisper small.en int8 | 0% | 9/9 | 5168 ms | 772 MB |

Base.en returned `Savedraft` and `Saved draft` for the two `save draft` clips;
the exact parser left both unknown. Small.en's compute ranged from 4623 to
5919 ms in an isolated rerun. Its delay can exhaust the current five-second
queued-audio buffer while a microphone keeps sending audio. The memory guard is
an admission check on current RSS, not a hard cap on transient native allocations.

These easy synthetic clips do not reproduce the human microphone errors in the
session log. They show that a larger model is not automatically better for each
command, and quantify its cost on this machine. They cannot rank Indian-accent
accuracy. Latency numbers are indicative single runs, include audio processing,
and exclude real-time capture, endpoint waiting, speaker verification and network
delivery. WER ignores case and punctuation. Intent counts do not check every slot.

Evidence: `reports/local-command-cases.json`, `reports/local-sherpa.json`,
`reports/local-tiny.json`, `reports/local-base.json`, and
`reports/local-small-isolated.json`. Models base.en and small.en were downloaded
for these experiments; the running configuration still selects tiny.en.

The actual local service also passed a real-time WebSocket check: one client,
three repeated `next clip` recordings, three final results and no errors. Result
delivery lag after the audio endpoint was 664 ms median, 745 ms p95 and 754 ms
maximum; queued audio peaked at 680 ms and process peak RSS was 312 MB. The health
route reported ready with the existing three-thread/one-worker tiny.en setup.
This checks local transport and resource behavior, not human voice accuracy or
speaker discrimination. Evidence: `reports/local-ws-validation.json`.

The health fields `stt_decoding_method` and `stt_max_active_paths` currently report
sherpa configuration even when Whisper is selected. They do not mean Whisper
uses modified beam search: its actual decode call uses `beam_size=1`.

Validation: 114 Python tests passed; the opt-in human-voice test was skipped.
All nine audio utility tests, Ruff lint and strict source typing passed. The
changed browser script also passed Node's syntax check.

## Further experiments

1. Collect a fixed set of real WAVs: short navigation, hand edits, uncommon object
   names, quiet speech and normal/noisy rooms, from several users. Record what
   was actually said; split users/phrases between tuning and evaluation. Compare
   WER, exact intent and hand/target/value correctness, unknowns and unintended
   actions. Measure end-to-end p50/p95 command delay with the WebSocket tool.
2. Test base.en and tiny.en on those same files. English-only models are a
   sensible starting point for English speech; Indian-accent English does not by
   itself require a multilingual model. Upstream describes model size as a
   speed/accuracy tradeoff, not a per-command guarantee.
   [Whisper model guidance](https://github.com/openai/whisper#available-models-and-languages).
3. Try beam sizes above the current greedy value of 1 and bounded vocabulary
   hints as separate experiments. Both need latency and wrong-action checks;
   hints can bias recognition. Avoid hard-coding the expected test phrase into
   the recognizer. [faster-whisper decoding options](https://github.com/SYSTRAN/faster-whisper/blob/master/faster_whisper/transcribe.py).
4. A/B raw versus enhanced audio, then WebRTC versus Silero, one change at a
   time. GTCRN and Silero are supported by sherpa-onnx, but upstream support does
   not prove fewer speaker mismatches or better command STT in this pipeline.
   [GTCRN support](https://k2-fsa.github.io/sherpa/onnx/c-api/html/speech_enhancement.html),
   [Silero models](https://k2-fsa.github.io/sherpa/onnx/vad/silero-vad.html).
   TEN VAD is another candidate; sherpa documents a pitch-feature simplification
   that may affect performance and points to its commercial-use license terms.
   [TEN integration notes](https://k2-fsa.github.io/sherpa/onnx/vad/ten-vad.html).
5. Evaluate contiguous speaker windows with matched enrollment preprocessing.
   Both current enrollment and command verification splice VAD-positive frames;
   changing only command windows would create a preprocessing mismatch. Re-enroll
   and recalibrate the threshold using distinct target and non-target recordings
   if this changes. Do not lower the threshold simply to pass commands.
6. For a new backend, investigate Moonshine streaming models. Upstream lists
   English Tiny/Small/Medium Streaming variants with MIT licensing. It is a
   relevant low-latency candidate, but has not been integrated or benchmarked
   here. Its published aggregate WER is not a comparison on these commands.
   [Moonshine model catalog](https://github.com/moonshine-ai/moonshine/blob/main/docs/models/available-models.md).

## Reproduction

See README's identical-recording benchmark commands. The opt-in real voice test
requires separate reference, target and other-speaker WAVs via
`VOICEPROCESSOR_TEST_REFERENCE`, `VOICEPROCESSOR_TEST_TARGET`, and
`VOICEPROCESSOR_TEST_OTHER`. No such labeled human recordings were supplied.
