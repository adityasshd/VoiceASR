# Volume guard and built-in vocabulary

The lower-volume gate runs on each 20 ms PCM frame before denoising, VAD,
speaker checks and transcription. Closed frames become silence of the same
length. Packets are never dropped, so audio timing, PTT and endpointing remain
consistent. The existing userscript upper-volume limit, presets and sustained
loudness rejection are retained.

The current local `.env` has a -46 dBFS minimum speech level. The gate starts
at -42 dBFS (minimum plus 4 dB) and continues down to -46 dBFS. After 120 ms
below that floor it closes. It opens immediately on an above-threshold frame;
there is no extra startup wait. Up to 100 ms of preceding audio is restored to
protect quiet word beginnings. The short release also protects word endings.
These boundary buffers can retain a small amount of background speech.

Below-floor background speech can no longer keep the utterance open indefinitely.
Final speaker verification still applies. A louder colleague, or overlapping
voices within the accepted levels, can still contaminate or invalidate a request.
The guard is not speaker separation or identity-based interruption recovery.
If local and distant voices have similar recorded levels, microphone placement
must improve before a level threshold can distinguish them.

## Per-microphone settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `VOICEPROCESSOR_VOLUME_GATE_ENABLED` | `true` | Enable the lower gate |
| `VOICEPROCESSOR_MIN_SPEECH_RMS_DBFS` | `-42` in code, `-46` locally/example | Continuation floor and final utterance volume minimum |
| `VOICEPROCESSOR_VOLUME_GATE_MARGIN_DB` | `4` | Added to the floor to get the opening threshold |
| `VOICEPROCESSOR_VOLUME_GATE_RELEASE_MS` | `120` | Time below the floor before closing; multiples of 20 ms |

These are digital dBFS measurements after microphone/hardware processing, not
room sound-pressure measurements. Use `/test` to observe your normal soft voice,
your colleague speaking from their seat, and background noise. Set the floor
above unwanted speech only when your own soft voice remains usable. Do not
increase speaking volume to pass the guard. Reposition the microphone first.

Userscript 1.1.4 and the voice lab request automatic gain control off for both
enrollment and recognition. Actual settings remain visible in `LOCAL_CAPTURE`
and voice-lab capture exports because browser/hardware support varies. Existing
profiles are preserved; if capture levels or matching change, record fresh
references with the selected microphone and the new capture settings.

Enrollment/reference preflight uses the same gate and reports the opening level.
`/health` reports enabled state, opening/continuation levels and release time.
Final audio diagnostics include `gated_audio_ms` for the active utterance;
quiet periods before an utterance starts are not included in that counter.

## Vocabulary

Core commands and basic action verbs are defined in
`src/voiceprocessor/pipeline/vocabulary.py`, including hand headings, editing,
navigation, playback and actions such as holds, picks up, puts, places, touches,
pushes and pulls. They are always available to the Whisper decoder without
environment configuration. The old duplicated parser-specific hint constant
was removed.

`VOICEPROCESSOR_STT_HOTWORDS` now contains only optional extra site vocabulary.
The local `.env` was migrated by removing its 20 built-in terms; no custom terms
were present, and unrelated settings were preserved. Clip-specific hints retain
priority. Decoder hints are merged in this order: clip context, built-in terms,
then optional extras. Matching ignores case, duplicate terms appear once, and
the 1600-character budget ends at term boundaries. Parser grammar is unchanged;
hinting words does not turn them into new executable commands. Moonshine's
closed-command fast path remains unchanged because it has no hotword interface.

Install `TargetJS.js` 1.1.4 and restart VoiceProcessor. The script detects an old
backend and asks for a restart before opening the microphone.

## Validation and timing

Validation: 244 Python tests passed, one labeled real-voice test skipped; 24
JavaScript tests passed, including rejection of loud commands and dictation.
Ruff, strict typing and JavaScript syntax checks passed.

The real-model functional check used a 700 ms synthetic command followed by
three seconds of another recording, scaled so its loudest 20 ms frame was
-52 dBFS. The command was accepted as `next_clip`, similarity 0.8207, and
finished at audio position 960 ms rather than waiting for the background
recording to end. This tests the below-floor case, not simultaneous speech at
similar levels. Evidence: `reports/volume-guard-smoke-2026-12-23.json`.

A 20,000-frame microbenchmark measured gate processing at 2.2 microseconds
median and 4.4 microseconds p95 per 20 ms frame. Gate processing is included in
the pipeline's denoising-stage timing. This measures computation, not endpoint
waiting or microphone latency.

Twenty-one real-time WebSocket attempts with the gate and new vocabulary all
produced final results. Three repetitions per case, on the same recordings as
the earlier timing review:

| Verified input | Median response | Observed range |
| --- | ---: | ---: |
| Short command | 342 ms | 328-544 ms |
| Longer edit command | 1508 ms | 1476-1536 ms |
| Automatic dictation | 3096 ms | 3044-3159 ms |
| PTT dictation | 1669 ms | 1566-1731 ms |

Automatic response estimates start at the last server-VAD speech frame; PTT
starts at simulated release and includes its 260 ms tail. This is backend
timing with existing WAVs, excluding actual browser/microphone capture, the
upper-volume UI rejection path, app-specific vocabulary and DOM insertion.
The small sample does not establish production percentiles. Both gating and
built-in vocabulary changed, so differences from earlier runs cannot be
attributed to gate computation alone. Evidence:
`reports/latency-volume-guard-2026-12-23.json`.
