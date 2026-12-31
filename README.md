# VoiceProcessor

Local, CPU-only English voice processing for the annotation commands in `TargetJS.v1.1.6.js`.
Python 3.12+, FastAPI, uv, no PyTorch, no LLM, and no inference network calls.

Each user's PC runs its own service: microphone → volume gate → spectral gate → Silero VAD
(WebRTC fallback) → speaker check → short-command Moonshine / faster-whisper
base.en int8 → rules/regex/RapidFuzz → structured JSON. The local profile uses
one inference worker and three CPU threads, with room
for two microphone tabs. Whisper returns final transcripts after a speech pause.
The optional sherpa backend supports partial transcripts.

## Run on Windows

Run `setup.bat` once while online. It installs uv through WinGet if needed,
prepares Python 3.12, and downloads the default speech models. Run `run.bat`
each time you start the service. Keep its window open and press Ctrl+C to stop.

To set up and start the service manually in PowerShell, use these commands.

```powershell
uv sync --locked --inexact --python 3.12
if (!(Test-Path .env)) { Copy-Item .env.example .env }
uv run --no-sync scripts/prepare_models.py --whisper base.en --moonshine
.\.venv\Scripts\voiceprocessor.exe
```

Open **http://127.0.0.1:8001/test** for the built-in voice lab. Existing `.env`
files are preserved by these commands. The server binds to `127.0.0.1:8001`.
Each PC needs Python/uv, its own `.env` key, downloaded models, and its own voice
enrollment. Model files and profiles are not included in a source checkout.
Edit `VOICEPROCESSOR_CORS_ORIGINS` in `.env`
to the exact browser application's origin, including scheme and port. The example
uses the annotation site's origin from `TargetJS.v1.1.6.js`. CORS and WebSocket Origin
checks use the same allowlist; the built-in page's own origin is also allowed for
WebSockets. Non-browser clients may omit Origin. The localhost userscript bridge
uses the blank API key in `.env.example`; a configured API key must contain at
least 16 characters and is required from authenticated clients such as the voice lab.

## Userscript integration (1.1.6)

Userscript **1.1.4** uses stable microphone gain (requests automatic gain control
off). The backend applies a lower-volume gate before VAD and recognition; the
existing userscript upper-volume policy remains in place. Install the script and
restart the server together. The voice lab shows the gate's start and continuation
levels. See [the volume guard and built-in vocabulary](docs/volume-guard.md).

Userscript **1.1.3** adds capture and speaker-window diagnostics. The backend now
checks identity across longer utterances, uses the configured threshold consistently,
and checks added enrollment samples against the existing profile. See the
[speaker review and nearby-worker limitations](docs/speaker-recognition-review-2026-12-23.md).

Dictation omits automatic commas by default, preserving numeric separators such
as `1,000`. Say `comma` to insert one explicitly. The raw transcript remains in
results and diagnostics. Set `VOICEPROCESSOR_DICTATION_AUTO_COMMAS=true` to keep
the recognizer's punctuation exactly. Comma cleanup applies only to dictation
payloads; command parsing and existing caption text are unchanged.

Userscript **1.1.1** adds [per-request clip and personal vocabulary hints](docs/contextual-recognition.md).
Restart the service when updating the userscript to enable this feature.

Install `TargetJS.v1.1.6.js` in the userscript manager and restart the Python
service together. Voice protocol v2 adds clip/mode context IDs and manual PTT
endpoints. The script captures PCM and applies the server's returned commands;
speech recognition runs entirely in Python. If the service is offline or outdated,
the script shows an error and leaves the microphone stopped.

**Optional practice.** Install `TargetJS.tutorial.user.js` as a second
Tampermonkey script alongside `TargetJS.v1.1.6.js`. Reload the labeling
workspace and click **Tutorial** in the toolbar or Cmds panel, use the
Tampermonkey menu, or say `start tutorial`. The 14 lessons open on demand.
The **Try** buttons work without a microphone. Spoken practice uses the
same VoiceProcessor connection as the main script. Disable the companion
and reload to remove the tutorial controls.

One-shot caption replacements remain pending through speech and inference until
completed or cancelled. PTT waits for the server's flush acknowledgement; Stop
cancels a pending request. Profile/filter changes reopen continuous listening
with the new reference. Enrollment and live processing share
`VOICEPROCESSOR_MIN_SPEECH_RMS_DBFS` (default −42 dBFS).

See [the fixes, protocol contract and staged module-split plan](docs/userscript-segregation-plan.md).
The current file remains a single installable script; the physical module split
is planned separately from removing its obsolete browser recognition layer.

Provision models once while online, then disconnect. Server startup loads and warms
the local models once in FastAPI lifespan. It fails clearly when model files are
missing. `VOICEPROCESSOR_MODELS_REQUIRED=false` permits a degraded API skeleton for
development; it never substitutes a fake voice model or transcript. `/health` is
public and reports readiness, loaded stages, RSS, CPU threads, and stream/job counts.

Windows may require Microsoft's Visual C++ 2015–2022 x64 Redistributable for native
runtime DLLs. Native packages installed successfully from wheels here, without a
C++ build. Use x64 CPython 3.12 (`.python-version`), not a 32-bit interpreter.

## Test your voice in the browser

1. Open `/test`, paste the API key from `.env` if configured, and click **Connect**. The key is
   kept in tab memory, never injected into HTML or saved in browser storage.
2. Enter a unique speaker ID. Click **Start guided enrollment**, allow microphone
   access, and read the highlighted phrases in your normal command voice. The
   three recordings advance automatically, about 25 seconds altogether. Click
   **Done speaking this phrase** to finish a take early. Each take is checked
   before moving on; good takes stay in this tab if you need to retry or pause.
   All three are combined into one reference after a consistency check.
3. Keep **Only recognize my enrolled voice** checked, then click **Start listening**.
   Leave the microphone on; no push-to-talk is required. VAD finalizes commands
   automatically. Click **Stop** to drain remaining audio and release the microphone.
4. Inspect partial/final transcripts, cosine speaker similarity, interpreted intent,
   entities/action response, per-stage timings, and queued-audio duration. Rejections
   distinguish silence, insufficient speech, a voice mismatch, and no transcript.
5. Enter what you plan to say to calculate a word-error-based **phrase match**.
   Compare with a different person speaking while your profile is selected.

Turn the speaker filter off to isolate transcription accuracy. **Test a recorded
WAV** uses the entire audio pipeline; **Test interpretation separately** sends text
only to `/interpret` to isolate command parsing. Intent confidence is a heuristic
rule score, not transcription accuracy or a probability that the voice is yours.
The page previews interpreted actions; it does not execute annotation commands.

The enrollment phrases are:

1. “Next clip. Previous clip. Select left hand. Select right hand.”
2. “Change the object in my right hand from a comb to a brush.”
3. “Save draft. Play the video. Pause the video. Submit annotation.”

Read naturally at your usual working distance; the recording runs for up to seven
seconds per phrase. These prompts cover the command vocabulary and different
speech sounds; they are guidance, not passwords or an exact-text test. Enrollment
does not run STT or require perfect transcription. After recording, playback is
available; **Record again** replaces only that take. Uploaded references remain
supported. The server rejects insufficient speech, very quiet speech (below
the configured live volume floor, −42 dBFS RMS by default), and clipping affecting at least 1% of samples.
For multiple takes, a minimum pairwise cosine below 0.35 rejects the batch as
inconsistent. Each added take must also match an existing template at 0.32 or
higher. These enrollment checks are separate from live speaker matching. A rejected batch
never replaces an existing profile. Stop and restart listening after re-enrollment
to use the updated reference.

The microphone selector lists available inputs after permission is granted. The
live input readout shows dBFS and flags very quiet input or clipping; browser
automatic gain control is requested off for stable volume thresholds. Enrollment and commands
use the same capture settings. Silence and sounds shorter than the speech minimum
stay in the event log without warning banners or erasing the last successful result.
Rejections include detected speech duration, the configured minimum and input peak
level so a quiet microphone can be distinguished from a speaker mismatch.
Restart the server and refresh `/test` after changing code or `.env`.

The page keeps up to 50 results and 60 events and can export session results as JSON.
Captured reference audio remains in this tab for playback; the server persists
only the embedding. Browser microphone access requires localhost or HTTPS. On each
PC, run the service and open `http://127.0.0.1:8001/test`, connect with that PC's
API key, enroll, and start listening. Each tab owns its own speaker/decoder state.
No tunnel or cloud speech service is needed for this local setup.

## Library choices and resource budget

| Stage | Implementation | Model disk | Estimated incremental RSS before measurement |
|---|---|---:|---:|
| Enhancement | NumPy conservative spectral gate | None | <2 MB |
| VAD | `webrtcvad-wheels` | None | <2 MB |
| Speaker | sherpa-onnx, English CAM++ ONNX, CPU | 29.6 MB | 60–120 MB |
| STT (default) | faster-whisper/CTranslate2 tiny.en, CPU int8 | ~75 MB | 120–300 MB |
| STT (optional streaming) | sherpa-onnx Zipformer English 2023-06-26, CPU int8 | ~73.4 MB | 100–200 MB |
| Intent | regex/rules and RapidFuzz | None | <5 MB |
| API/runtime/buffers | FastAPI, NumPy, native DLLs | — | 60–120 MB |

These are planning estimates, not additive guarantees. With the optional streaming
model and CAM++ loaded, a real command smoke test measured about **230–233 MB RSS**.
A 500-frame benchmark measured spectral gating at about **0.07 ms p95** and VAD at
**0.04 ms p95**. Synthetic commands exercised actual recognition and intent extraction
for `next clip`, `select left hand`, and a hand object replacement. These recordings
are functional test inputs, not evidence of accuracy on your voice or accent.
After the short-command fix, a synthetic load run completed **10/10 continuous
streams and 320 final results**, with **295 MB peak RSS**, **1.28 s p95 delivery
lag** after the audio endpoint, and **1.68 s maximum lag**. Four native STT calls
overlapped. Every client used the same synthetic reference under a separate ID;
this measures concurrency, not accuracy across ten different human voices.
The report is `reports/ten-short-command-fix.json`.
Re-run on the target laptop, especially while other applications are open:

```powershell
uv run scripts/smoke_models.py --report reports/model-smoke.json
uv run scripts/smoke_models.py path/to/command.wav --report reports/speech-smoke.json
```

The default configuration admits **2 streams**, uses **1 inference worker with
2 native threads**, and caps admitted jobs at 8, with one upload at a time. This
keeps the local service small while leaving CPU capacity for the annotation app.
`inference_workers * cpu_threads` cannot exceed 4. Older ten-client benchmarks
above used the previous shared-server profile (4 workers × 1 thread, 24 pending
jobs, 10 clients) and do not describe these new defaults.
The shared speaker extractor has a short stage-specific lock; STT calls for distinct
streams overlap. The profile store locks atomic reads/writes across worker threads.

Each WebSocket has separate receive and ordered processing tasks. Audio reception
and keepalives continue during native inference. A client has at most 5 seconds of
queued audio, a 15-second utterance buffer, 200 ms of pre-roll, and less than one
frame of packet residue. A full buffer returns a clear error and closes with 1013;
audio is not silently dropped. Upload admission stays separately capped at two.
All model processing and profile I/O run off the event loop. Uvicorn caps queued
WebSocket messages at four and message size at 4096 bytes. Disconnect cancels the
receive/processing tasks; ongoing native calls retain capacity until they finish.

An RSS admission guard defaults to 700 MB and rejects further work with 503 (or
WebSocket 1013). Startup checks RSS after model warm-up. This is an admission guard,
not an OS memory cap; benchmark peak allocations when changing models. Keep a
single server process. Close heavy apps and browser tabs for RAM headroom.

Verified CPython 3.12 Windows x64 wheels: NumPy, WebRTC VAD, sherpa-onnx and its core,
CTranslate2, PyAV, ONNX Runtime, RapidFuzz and psutil. faster-whisper is a portable
Python wheel. The lockfile records the installed versions. Recheck upstream files:

```powershell
uv run scripts/check_wheels.py
```

Sources: [WebRTC wheels](https://pypi.org/project/webrtcvad-wheels/),
[sherpa-onnx wheels](https://pypi.org/project/sherpa-onnx/2.0.4/),
[CTranslate2 wheels](https://pypi.org/project/ctranslate2/),
[faster-whisper CPU/int8 usage](https://github.com/SYSTRAN/faster-whisper), and
[speaker models and licenses](https://github.com/k2-fsa/sherpa-onnx/releases/tag/speaker-recongition-models).

## Model files and alternatives

`scripts/prepare_models.py` explicitly downloads English CAM++ and
`Systran/faster-whisper-tiny.en` into `models/`. Expect ~105 MB of model files plus
the uv dependency cache/environment, which take several hundred MB of disk. Hugging
Face may keep small local metadata under the model directory. Model files, profiles,
`.env`, and benchmark recordings/reports are ignored by git. The downloaded models
are present locally after this implementation's smoke test; they are not source files.

For an accuracy candidate, run `uv run scripts/prepare_models.py --whisper base.en`,
then set `VOICEPROCESSOR_STT_MODEL_PATH=models/whisper-base.en` in `.env` and restart.
The base.en download is ~148 MB. Tiny/base use
int8 CPU inference at runtime; download sizes are not RAM requirements. Measure
accuracy and command latency before adopting either on users' PCs. The 700 MB
RSS admission guard can reject larger models; it accepts explicit limits up to
4096 MB for measured experiments. Do not raise it without checking available RAM.

An i3/i5 name and 8 GB RAM do not guarantee command latency: CPU generation,
available cores, thermal limits, microphone quality and other apps matter. Start
with tiny.en and compare base.en on the same recordings. Small.en is excluded
from the current candidates because of its measured response time.
See [the session review](docs/local-pc-review.md).

To retain streaming Zipformer, provision it with
`uv run scripts/prepare_models.py --backend sherpa`, set
`VOICEPROCESSOR_STT_BACKEND=sherpa`, and use
`VOICEPROCESSOR_STREAMING_MODEL_PATH=models/sherpa-onnx-streaming-zipformer-en-2023-06-26`.
The bundle uses the int8 encoder/joiner, float decoder and 64-frame left context.

The `Transcriber`/`StreamingTranscriber` protocols support both backends. The optional
sherpa model emits real partial transcripts with independent native state per client.
faster-whisper emits finals only. `--small-streaming` provisions the older 20M model
for comparison; it produced poor short-command accuracy, so it is not the default.
No model conversion or torch installation is needed. Licensing follows the upstream
models. Spectral gating is a conservative fallback, not RNNoise-quality enhancement.

## Compare on identical local recordings

For microphone testing directly in a terminal, without running the API or setting
an API key, use [the standalone tiny/base tuner](docs/voice-tuner.md):

```powershell
uv sync --extra tuner
uv run --extra tuner scripts/voice_tuner.py
```

Its editable settings are in `configs/voice-tuner.json`; `--explain` describes
each one. It keeps one model loaded, supports timed takes and continuous input,
and compares boundary/decoding settings on saved recordings. These are inference
settings; it does not train model weights.

Create a JSON manifest with paths relative to the manifest file. Record one command
per WAV, using real users and microphones. Reference text must describe what was
actually spoken, including articles. Example:

```json
[
  {"file": "next.wav", "text": "next clip", "intent": "next_clip"},
  {"file": "edit.wav", "text": "change the right hand object from comb to brush", "intent": "hand_field_edit"}
]
```

```powershell
uv run scripts/benchmark_local.py recordings/commands.json --model models/whisper-tiny.en --report reports/local-tiny.json
uv run scripts/benchmark_local.py recordings/commands.json --model models/whisper-base.en --report reports/local-base.json
uv run scripts/audit_sessions.py voiceprocessor-session.json "voiceprocessor-session (1).json" --report reports/session-audit.json
```

Each benchmark invocation loads one model in a fresh process and uses the real
VAD/denoising/intent pipeline. Reports include word error rate, exact intent counts,
compute time, and process RSS. Speaker filtering is disabled to isolate STT; use
the voice lab separately for labeled target/non-target tests. Compute time excludes
real-time capture, endpoint waiting and WebSocket delivery. A good STT transcript
does not guarantee that the browser can execute the intended command.

For a longer recording, including M4A, compare the real utterance endpoints:

```powershell
uv run scripts/benchmark_recording.py Recording.m4a --model models/whisper-base.en --report reports/recording/base.json
```

This CLI decodes locally and preserves the API's strict-WAV upload contract.
It reports transcripts, parser outputs and timings without claiming word accuracy
from an unverified script. See [the real recording comparison](docs/recording-review.md).

## REST API

The test page, its four static assets and `/health` are public. Data/model routes require `Authorization: Bearer <key>` or
`X-API-Key: <key>`. Bodies are bounded before multipart parsing, including chunked
requests. Audio uploads must be **uncompressed mono 16 kHz PCM16 WAV**, at most
15 seconds per clip. Unsupported rates/channels are rejected rather than silently
resampled. Total audio upload data defaults to 1.1 MB, plus 16 KiB multipart overhead.

| Route | Input | Output |
|---|---|---|
| `GET /health` | Public | `status`, `models`, `device`, `cpu_threads`, `rss_mb`, job/stream counts |
| `POST /speakers/reference/check` | File `file` | `accepted`, `speech_ms`, `duration_ms`, `speech_rms_dbfs`, `clipped_percent`, `issues`, `warnings`; no profile saved |
| `POST /speakers/enroll` | Form `speaker_id`, repeated file field `files` (1–5 WAVs) | `speaker_id`, `clips`, `speech_ms`, `reference_consistency`, per-clip `quality` |
| `GET /speakers` | Auth | `{"speakers":["alice"]}` |
| `DELETE /speakers/{speaker_id}` | Auth | `{"deleted":"alice"}` |
| `POST /process` | File `file`, optional form `speaker_id` | `{"results":[...final_result or rejected events...]}` |
| `POST /interpret` | JSON `{"text":"next clip"}` (1–2000 characters) | `intent`, `confidence`, `entities`, `response`; no STT |

`/process` can return multiple results when a WAV contains multiple VAD-separated
utterances. Silence yields a rejection. Errors use 401 for auth, 404 for a missing
speaker, 413 for oversized uploads, 422 for invalid audio/config, and 503 for overload.

PowerShell examples (uses `curl.exe`, not PowerShell's `curl` alias):

```powershell
$env:VOICEPROCESSOR_API_KEY = 'your-key-from-dot-env'
curl.exe http://127.0.0.1:8001/health
curl.exe -H "Authorization: Bearer $env:VOICEPROCESSOR_API_KEY" -F "speaker_id=alice" -F "files=@reference.wav" http://127.0.0.1:8001/speakers/enroll
curl.exe -H "X-API-Key: $env:VOICEPROCESSOR_API_KEY" -F "speaker_id=alice" -F "file=@command.wav" http://127.0.0.1:8001/process
```

For enrollment, record 3–10 seconds of natural speech per clip, using the same
microphone and similar distance as normal commands. Each clip needs at least one
second of VAD-detected speech. Profile IDs allow ASCII letters, digits, `_`, `-`
and are limited to 64 characters. Profiles contain normalized embeddings and a
model fingerprint in atomic local JSON files; changing the speaker model requires
re-enrollment. Re-enrolling replaces that ID. Active streams keep the profile they
started with; deletion applies to new streams. No audio is persisted by the server.

Supplying `speaker_id` enables target filtering. Omitting it explicitly processes
any detected speaker, useful for STT benchmarking. The initial check runs after
1000 ms of voiced audio (configurable 800–1200); streaming STT starts only after that
match and replays the buffered beginning. Final verification checks overlapping
raw audio windows through longer utterances, including the ending. Partials are
provisional and must
never trigger actions. Brief commands are checked directly at their endpoint;
the early-check interval is not a minimum command length. The default speech
minimum is 100 ms (`VOICEPROCESSOR_MIN_SPEECH_MS`). A previous match never
bypasses the current check. When other profiles are enrolled, the service
also compares the best alternative score. A close competing match can veto
even a high score, and a clear lead can qualify below the base threshold.
Short clips contain less identity evidence and may still fail the similarity check.
Default cosine threshold `0.42` (`0.38` in `.env.example`) needs calibration with
genuine target and wrong
speaker recordings. Voice matching is a filter, not an authentication factor.

For dictation with pauses of at least 600 ms, the service can check speech
missed by the overlapping windows or retry a single pause-heavy failure.
It checks up to three separate stretches of speech, each at most two seconds,
with the same speaker rules. A competing profile veto blocks recovery.
The original audio, including pauses, still goes to transcription. Look for
`kind: "pause_recheck"` in `speaker_checks`. The lowest original score
can remain visible even when the recheck passes.

The `dictation_counts` object at [local health](http://127.0.0.1:8001/health)
counts WebSocket dictation results across tabs since startup. Compare before
and after a session. `recovered_after_pause` is included in `transcribed`,
and `competing_profile` is included in `speaker_mismatch`. `no_transcript`
and `other_rejection` count separate failures. These counters keep no audio,
profile names or transcripts. They measure server outcomes, not text insertion.
For recurring mismatches, check the selected profile and use **Cmds → Add sample**
with the same microphone and speaking style you use for dictation.

## WebSocket protocol

Connect to `/ws/stream`, send a JSON config within five seconds, then stream
little-endian mono 16 kHz PCM16 binary packets of **640–1024 bytes (20–32 ms)**.
The server reframes those packets into 20 ms WebRTC frames. No base64 audio.

```json
{"token":"your-api-key","speaker_id":"alice","sample_rate":16000,"channels":1}
```

Alternatively use `?token=...&speaker_id=alice&sample_rate=16000&channels=1` and begin
binary packets after `ready`. Prefer handshake authentication because query tokens
may appear in proxy access logs. A query-authenticated connection does not send a
second configuration message. Configuration cannot change during the connection.

Events: `ready`, `speech_start`, `speaker_status`, `partial_transcript`, `final_result`,
`rejected`, `error`. A final result looks like:

```json
{"type":"final_result","transcript":"NEXT CLIP","audio_end_ms":1800,"speaker_id":"alice","similarity":0.86,"intent":"next_clip","confidence":1.0,"entities":{"action":"next"},"response":{"action":"route_command","command":"NEXT CLIP"},"metrics":{"buffered_audio_ms":0,"denoise_ms":0.8,"vad_ms":0.4,"speaker_ms":35,"stt_ms":180,"intent_ms":0.1,"total_ms":1800,"rss_mb":240}}
```

Stage timings accumulate computation over the utterance. `total_ms` measures wall
time from speech detection to final processing, including capture/waiting in a live
stream; uploaded audio is fed as fast as processing allows. It excludes upload and
model startup time. `timestamp_ms` and `audio_end_ms` are positions in received audio,
not UTC time. `buffered_audio_ms` reports the receive backlog at event delivery.

Keep sending PCM continuously, including silence. No per-command control messages
or push-to-talk pauses are necessary. Natural silence ends an utterance after 400 ms;
uninterrupted speech is split at 15 seconds. Optional `{"type":"flush"}` finalizes
pending audio and replies with `flushed`; `stop` drains audio and closes. These are
session/test controls, not requirements between commands. `ping` receives `pong`.
Idle connections receive an application `ping` after 22.5 seconds and must send
`pong` (or audio/control traffic); they close after a further 22.5 seconds without
activity. Uvicorn also provides protocol ping/pong, handled automatically by clients.

## Annotation command integration

The rules follow `VOICE_COMMAND_GROUPS` and the router in `TargetJS.v1.1.6.js`:
navigation/marked clips, confirm/save/submit, playback/speed, hand selection and
edits, scoped replacements, word/range selection/deletion, insertions, suggestions,
description reuse, error workflow, scene, dictation, spelling and panels.

Examples: `next clip`, `clip twenty three`, `change right hand object from comb to
brush`, `in left hand replace cup with mug`, `insert action two at end of left
hand`, `scene a wooden table`, `error out of frame`, `submit task`.

With `TargetJS.v1.1.6.js`, say `reverse left hand action` to switch between
“picks up the box from the ground” and “puts the box on the ground”. For multiple
actions, use `reverse right hand second action` or `reverse left hand action for the cup`.
`reverse action` uses the cursor or selection inside one action. `reverse both hands action`
targets the Both hands section. `reverse each hand action` edits Left and Right together
when both targets are clear. Say `undo` to restore the original caption.

Exact rules run first. Fuzzy matching only repairs a small list of short navigation
and playback commands; it never guesses submission, deletion or edit payloads.
Unknown commands return `intent="unknown"`, confidence zero and action `none`.
Payload text retains case and repetitions. Complex hand field edits retain their
field specification in the entities and the complete command in the response.

`response.action="route_command"` is a client instruction: pass `response.command`
to the existing browser voice router using its current bridge/context. The Python
backend does not modify DOM, infer current caption selections, execute spelling,
or submit tasks itself. Mode transitions and validation stay in the browser. The
userscript streams PCM audio to VoiceProcessor over WebSocket. If the service
is offline or incompatible, the userscript stops listening and displays an error.

## ngrok

In a second terminal after starting the backend:

```powershell
ngrok http 8001
uv run scripts/benchmark_ws.py command.wav --speaker-id alice --url wss://YOUR-NGROK-HOST/ws/stream
```

Each remote PC can open `https://YOUR-NGROK-HOST/test`. Use HTTPS for microphone
permission; plain `http://<laptop-ip>` on another PC will generally be blocked by the browser.

The benchmark reads the API key from `.env`. ngrok terminates HTTPS/WSS; Uvicorn trusts
forwarded client/protocol headers only from the loopback proxy, including ngrok's
`X-Forwarded-For` and `X-Forwarded-Proto`. Do not set forwarded trust to `*`. CORS allows
the `ngrok-skip-browser-warning` header. Python benchmark requests include it;
browser WebSockets cannot set arbitrary headers. Keep credentials in the handshake.
The tunnel is public, so keep a strong key and an explicit browser-origin allowlist.
Close heavy apps/tabs before starting models on an 8 GB laptop.

Minimal browser protocol example (binary PCM is produced by your capture code):

```javascript
const socket = new WebSocket('wss://YOUR-NGROK-HOST/ws/stream');
socket.onopen = () => socket.send(JSON.stringify({
  token: apiKey, speaker_id: 'alice', sample_rate: 16000, channels: 1
}));
socket.onmessage = ({data}) => {
  const event = JSON.parse(data);
  if (event.type === 'ping') socket.send(JSON.stringify({type: 'pong'}));
  if (event.type === 'ready') startPcmCapture(); // Your code: downsample to 16 kHz.
  if (event.type === 'final_result') handleVoiceResult(event);
};
// After ready: socket.send(pcm16Frame.buffer); // exactly 20–32 ms, little endian
// Keep sending continuously. To end the session:
// socket.send(JSON.stringify({type: 'stop'}));
```

## Verification and benchmarks

See the [latest response-time measurements](docs/latency-review-2026-12-23.md)
and run `uv run scripts/benchmark_latency.py --repeat 3` to repeat them with an
isolated local service, copied profiles and existing WAVs. This compares command,
dictation and PTT timing without changing the running service or opening the mic.

```powershell
uv run pytest -q
uv run ruff check src scripts tests
uv run mypy src/voiceprocessor
node --test tests/audio_utils.test.mjs
uv run scripts/benchmark_ws.py --silence --expect rejected
uv run scripts/benchmark_ws.py target.wav --speaker-id alice --expect final_result --report reports/target.json
uv run scripts/benchmark_ws.py target.wav --speaker-id alice --noise-snr 20 --expect final_result
uv run scripts/benchmark_ws.py wrong-person.wav --speaker-id alice --expect rejected
```

For local-PC timing, start with one client:

```powershell
uv run scripts/load_test_ws.py commands.wav --clients 1 --repeat 3 --max-lag-ms 3000 --report reports/local-stream.json
```

For the optional shared-server profile, explicitly configure 10 clients,
4 inference workers × 1 CPU thread, and 24 pending jobs before running the older
concurrency tests below. They require parallel inference and do not apply to the
default single-worker profile. They repeat clips without flushes between repetitions:

```powershell
uv run scripts/load_test_ws.py commands.wav --clients 10 --repeat 3 --require-parallel-stt --max-lag-ms 3000 --report reports/ten-streams.json
uv run scripts/load_test_ws.py commands.wav --clients 10 --repeat 3 --enroll-reference reference.wav --require-parallel-stt --max-lag-ms 3000 --report reports/ten-verified-streams.json
```

The second command creates one temporary speaker ID per client, exercises early and
final voice verification, then removes those profiles even if the load test fails.
Use `--speaker-ids alice,bob,...` with distinct real voices/recordings for a realistic
multi-person test. Reusing one reference across synthetic clients measures load,
not discrimination accuracy. The report records the actual model, completed clients,
errors, transcripts, peak simultaneous STT calls, queue waits, p50/p95/max delivery
lag and RAM. Delivery lag is result arrival minus `audio_end_ms`, so it includes
processing and buffering after an utterance's endpoint. `--max-rss-mb` defaults to
500. Re-run through `wss://YOUR-NGROK-HOST/ws/stream` to include tunnel/network latency.

The browser audio tests cover 16/44.1/48/96 kHz capture, packet sizes, little-endian
encoding, anti-alias resampling, WAV headers and word-error scoring. For an optional
full UI check, provide `reports/samples/commands.wav` and a running server, then run
`node scripts/check_voice_lab.mjs http://127.0.0.1:8001`. It uses an isolated Chrome
profile and a fake microphone backed by that WAV; it never opens the real mic. Set
`CHROME_PATH` if Chrome is installed elsewhere. It tests enrollment, continuous
streaming, text interpretation, speaker events, WAV upload and mobile layout, and
writes screenshots and a report under `reports/`.

The WebSocket benchmark sends audio at real-time speed while receiving concurrently,
supports `ws://` and `wss://`, validates optional expected outcomes, and prints all
stage metrics, utterance total p50/p95, flush round-trip time, event arrival times,
and maximum reported RSS. RSS in events is sampled, not a continuous peak monitor;
`smoke_models.py` additionally reports the Windows process peak working set.

Unit/API tests inject explicit deterministic model doubles to test early rejection,
end confirmation, no STT on rejected audio, intent output, framing, authentication,
CORS, bounded jobs, cancellation, uploads, keepalives and disconnect cleanup. They
also exercise real WebRTC VAD on silence and low-amplitude noise. They do not claim
speaker accuracy from synthetic waveforms. Opt in to the genuine voice test using
three private local clips (reference and target must be different recordings):

```powershell
$env:VOICEPROCESSOR_TEST_REFERENCE = 'C:/audio/reference.wav'
$env:VOICEPROCESSOR_TEST_TARGET = 'C:/audio/target-command.wav'
$env:VOICEPROCESSOR_TEST_OTHER = 'C:/audio/other-command.wav'
uv run pytest -m models -q
```

The genuine-voice test covers target, target with 20 dB noise, and a non-target
speaker; it skips when these inputs are absent. Keep utterances within the configured
duration. Short commands do not need an artificial minimum of 0.8 seconds. Tune the
similarity threshold on multiple clips before relying on the concerned-person filter.
The public speech smoke sample used during development is
[whisper.cpp's JFK WAV](https://github.com/ggml-org/whisper.cpp/blob/master/samples/jfk.wav).
