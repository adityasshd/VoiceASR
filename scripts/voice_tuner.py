"""Local tiny/base recognition tuner. Run --help or --explain for controls.

No API, authentication, speaker enrollment, or browser. Settings are decoding
and endpointing controls, not weight training. Models are loaded from disk only.
"""

import argparse
import json
import os
import queue
import re
import signal
import threading
import wave
from collections import deque
from dataclasses import asdict, dataclass, fields, replace
from datetime import datetime
from pathlib import Path
from statistics import median
from time import perf_counter

import av
import numpy as np
import psutil

from voiceprocessor.pipeline.denoiser import SpectralGate
from voiceprocessor.pipeline.intent import IntentEngine
from voiceprocessor.pipeline.vad import WebRTCVAD


@dataclass
class Options:
    model: str = "tiny.en"
    models_dir: str = "models"
    cpu_threads: int = 3
    compute_type: str = "int8"
    beam_size: int = 1
    temperature: float = 0.0
    best_of: int = 1
    patience: float = 1.0
    repetition_penalty: float = 1.0
    no_repeat_ngram_size: int = 0
    max_new_tokens: int = 128
    hotwords: str = ""
    initial_prompt: str = ""
    no_speech_threshold: float = 0.6
    log_prob_threshold: float = -1.0
    compression_ratio_threshold: float = 2.4
    mode: str = "command"
    adaptive_boundaries: bool = False
    probe_ms: int = 400
    command_pause_ms: int = 400
    fast_pause_ms: int = 220
    continuation_ms: int = 2100
    dictation_pause_ms: int = 1800
    dictation_continuation_ms: int = 2500
    min_speech_ms: int = 100
    max_utterance_seconds: int = 15
    vad_aggressiveness: int = 2
    denoise: bool = True
    device: int | str | None = None
    capture_rate: int = 0
    mic_buffer_seconds: int = 8
    record_seconds: float = 5.0
    live_history_seconds: int = 60
    save_audio: bool = False

    def validate(self):
        if self.model not in ("tiny.en", "base.en"):
            raise ValueError("Choose tiny.en or base.en; small is excluded from this tuner")
        if self.mode not in ("command", "dictation"):
            raise ValueError("mode must be command or dictation")
        if self.compute_type not in ("int8", "float32"):
            raise ValueError("compute_type must be int8 or float32")
        limits = {
            "cpu_threads": (1, 4),
            "beam_size": (1, 5),
            "temperature": (0, 1),
            "best_of": (1, 5),
            "patience": (0.1, 2),
            "repetition_penalty": (1, 2),
            "no_repeat_ngram_size": (0, 10),
            "max_new_tokens": (16, 256),
            "probe_ms": (100, 2500),
            "command_pause_ms": (100, 2500),
            "fast_pause_ms": (100, 2500),
            "continuation_ms": (100, 5000),
            "dictation_pause_ms": (100, 5000),
            "dictation_continuation_ms": (100, 5000),
            "min_speech_ms": (60, 800),
            "max_utterance_seconds": (2, 30),
            "vad_aggressiveness": (0, 3),
            "capture_rate": (0, 192000),
            "mic_buffer_seconds": (1, 30),
            "record_seconds": (1, 30),
            "live_history_seconds": (1, 300),
            "no_speech_threshold": (0, 1),
            "log_prob_threshold": (-10, 0),
            "compression_ratio_threshold": (1, 10),
        }
        defaults = Options()
        for field in fields(self):
            value, default = getattr(self, field.name), getattr(defaults, field.name)
            if isinstance(default, bool) and not isinstance(value, bool):
                raise ValueError(f"{field.name} must be true or false")
            if isinstance(default, str) and not isinstance(value, str):
                raise ValueError(f"{field.name} must be text")
        for name, (low, high) in limits.items():
            value = getattr(self, name)
            default = getattr(defaults, name)
            expected = (int,) if type(default) is int else (int, float)
            if isinstance(value, bool) or not isinstance(value, expected) or not low <= value <= high:
                raise ValueError(
                    f"{name} must be {'an integer' if type(default) is int else 'a number'} in {low}..{high}"
                )
        if self.device is not None and (
            isinstance(self.device, bool) or not isinstance(self.device, (str, int))
        ):
            raise ValueError("device must be an input-device index, name, or null")
        if (
            self.continuation_ms < self.command_pause_ms
            or self.dictation_continuation_ms < self.dictation_pause_ms
        ):
            raise ValueError("Continuation waits must be at least the ordinary pause")
        return self


HELP = {
    "model": "tiny.en = faster; base.en = larger. Both load once from models_dir.",
    "models_dir": "Folder containing whisper-tiny.en and whisper-base.en; no automatic downloads.",
    "cpu_threads": "Native CPU threads, 1..4. Start with 2 or 3; more is not always faster.",
    "compute_type": "int8 for CPU speed/RAM; float32 is an optional slower comparison.",
    "beam_size": "1 = greedy/fastest; 3 or 5 explores alternatives, often slower and not always more accurate.",
    "temperature": "0 = deterministic decoding. Above 0 samples text; beam search then does not apply.",
    "best_of": "Number of sampled candidates when temperature > 0; ignored at temperature 0.",
    "patience": "Extra beam-search patience when temperature is 0 and beam_size > 1; raises cost.",
    "repetition_penalty": "1 disables this penalty. Values such as 1.1 discourage repetitions but can alter legitimate repeated words.",
    "no_repeat_ngram_size": "0 disables n-gram bans. 3 bans repeated 3-token sequences; may remove valid repeated command/caption text.",
    "max_new_tokens": "Generated-token cap per Whisper chunk; too low truncates dictation. Start at 128.",
    "hotwords": "Optional domain vocabulary, not the expected test transcript. Hints can also introduce errors.",
    "initial_prompt": "Optional style/vocabulary context; leave empty for an unbiased baseline.",
    "no_speech_threshold": "No-speech probability cutoff, used with low average log probability; not VAD sensitivity.",
    "log_prob_threshold": "Average-token log-probability cutoff used by Whisper skip/fallback logic; not a universal confidence score.",
    "compression_ratio_threshold": "Repetition/fallback heuristic. A scalar temperature disables temperature fallback retries.",
    "mode": "command or dictation. Set explicitly; words in captions must not be mistaken for commands.",
    "adaptive_boundaries": "Experimental JS-inspired continuation waits; can merge commands. Default false, previews only.",
    "probe_ms": "Silence before first decode. Start at 400; 220 probes early but often adds decode calls.",
    "command_pause_ms": "Ordinary audio endpoint pause. Start at 400; JS's 650 ms is a separate text-settle timer.",
    "fast_pause_ms": "Exact short-command pause, JS uses 220 ms; first decode still cannot start before probe_ms.",
    "continuation_ms": "Wait for unfinished commands such as 'replace ... with'; JS uses 2100 ms.",
    "dictation_pause_ms": "Ordinary dictation pause; JS uses 1800 ms.",
    "dictation_continuation_ms": "Dictation ending in 'the', 'and', 'holds', etc.; JS uses 2500 ms.",
    "min_speech_ms": "Minimum VAD-positive speech. Higher filters pops but may lose brief commands.",
    "max_utterance_seconds": "Hard buffer/utterance bound; forced finals are marked, not assumed complete.",
    "vad_aggressiveness": "WebRTC VAD 0..3: higher suppresses more noise and can miss quiet consonants.",
    "denoise": "Use the existing spectral gate; false lets you compare raw audio. Test one change at a time.",
    "device": "Microphone device number/name; null uses the default. Run --devices to list inputs.",
    "capture_rate": "0 uses microphone's native default rate; audio is resampled once to mono 16 kHz.",
    "mic_buffer_seconds": "Bounded audio queue while CPU inference runs; an overflow stops the take visibly.",
    "record_seconds": "Length of an Enter/record take. The mic closes before transcription of a timed take.",
    "live_history_seconds": "Keep this many seconds of consumed live audio in memory for again/compare; not saved unless requested.",
    "save_audio": "Also save continuous-listening utterances. Explicit timed record takes are always saved locally.",
}

# Port of the relevant JS timing categories, not a replacement for its router.
FAST = re.compile(
    r"(?:next(?: clip| marked| flagged)?|(?:previous|prev)(?: clip| marked| flagged)?|back|"
    r"save(?: draft)?|play|pause|resume|replay|loop|undo|swap hands|switch hands|"
    r"(?:select )?(?:the )?(?:left|right|both) hands?|"
    r"(?:edit|update|rewrite|remove|delete|cut|shorten) (?:the |my )?(?:left|right|both)(?: hands?)?|"
    r"stop listening|mic off|cancel|command mode|stop dictate|dictate)",
    re.I,
)
COMMAND_TAIL = re.compile(
    r"\b(?:replace|change|fix|update|edit|rewrite|remove|delete|cut|drop|select|pick|find|"
    r"insert|add|use|copy|same|as|at|of|from|to|through|two|with|before|after|clip|speed|"
    r"scene|error|description|suggestion|and|or|the|a|an)$",
    re.I,
)
DICTATION_TAIL = re.compile(
    r"\b(?:the|a|an|of|on|in|to|into|onto|from|with|and|then|for|at|by|over|under|"
    r"holds|picks|lifts|places|puts|reaches|tightens|presses|touches|moves|pulls|pushes)$",
    re.I,
)


def boundary(text, options):
    """Return minimum source-silence duration and a diagnostic classification."""
    text = re.sub(r"\s+", " ", text.strip().strip(".,!?;:")).lower()
    if not options.adaptive_boundaries:
        return (options.dictation_pause_ms, "dictation") if options.mode == "dictation" else (options.command_pause_ms, "fixed")
    if not text:
        return options.command_pause_ms, "empty"
    if re.fullmatch(r"(?:cancel|undo|stop listening|mic off|command mode|stop dictate)", text):
        return options.fast_pause_ms, "escape"
    if re.match(r"spell\b", text) and not re.search(r"(?:end spell|end spelling|done spelling)$", text):
        return options.dictation_continuation_ms, "unfinished_spelling"
    if options.mode == "dictation":
        if DICTATION_TAIL.search(text):
            return options.dictation_continuation_ms, "dictation_continuation"
        return options.dictation_pause_ms, "dictation"
    if FAST.fullmatch(text):
        return options.fast_pause_ms, "short_command"
    hand_scope = re.fullmatch(r"(?:in|on) (?:the )?(?:left|right|both) hands?", text)
    unfinished_hand = re.fullmatch(r"(?:replace|change|fix) (?:the )?(?:left|right|both) hands?", text)
    unfinished_copy = re.fullmatch(r"copy (?:the )?(?:left|right) hand(?: to(?: the)?)?", text)
    if hand_scope or unfinished_hand or unfinished_copy or COMMAND_TAIL.search(text):
        return options.continuation_ms, "unfinished_command"
    return options.command_pause_ms, "command"


def possible_batch(text, mode):
    """Flag obvious command mixtures for inspection; never split caption payloads."""
    if mode == "dictation" or re.match(r"^(?:literal|spell|dictate|type|append|scene)\b", text, re.I):
        return False
    # A comma after a leading verb is not a second command. Keep the actual
    # transcript intact; normalize only for this diagnostic check.
    text = re.sub(
        r"^(remove|delete|cut|edit|update|rewrite|replace|change|select),\s*", r"\1 ", text, flags=re.I
    )
    head = r"(?:(?:the )?(?:left|right|both) hands?|(?:remove|delete|cut|edit|update|rewrite|replace|change|select|next|previous|save|play|pause)\b)"
    punctuated = re.findall(r"(?:^|[.!?;,]\s*)" + head, text, re.I)
    joined = re.search(
        r"\b(?:left|right|both) hands?\s+(?:(?:left|right|both) hands?\b|(?:change|replace|remove|update|edit|select|next|previous)\b)",
        text,
        re.I,
    )
    return len(punctuated) > 1 or joined is not None


def decode_audio(path):
    chunks = []
    resampler = av.AudioResampler(format="s16", layout="mono", rate=16000)
    with av.open(str(path)) as container:
        for frame in container.decode(audio=0):
            chunks.extend(item.to_ndarray().reshape(-1) for item in resampler.resample(frame))
        chunks.extend(item.to_ndarray().reshape(-1) for item in resampler.resample(None))
    if not chunks:
        raise ValueError("No audio in recording")
    return np.concatenate(chunks).astype(np.float32) / 32768


def word_errors(reference, transcript):
    ref, hyp = (re.findall(r"\b[\w']+\b", text.lower()) for text in (reference, transcript))
    if not ref:
        raise ValueError("Reference transcript must contain words")
    previous = list(range(len(hyp) + 1))
    for index, word in enumerate(ref, 1):
        current = [index]
        for column, other in enumerate(hyp, 1):
            current.append(min(current[-1] + 1, previous[column] + 1, previous[column - 1] + (word != other)))
        previous = current
    return {"word_errors": previous[-1], "reference_words": len(ref), "wer": previous[-1] / len(ref)}


def audio_levels(audio):
    if not len(audio):
        return {"rms_dbfs": -120.0, "peak_dbfs": -120.0, "clipped_percent": 0.0}
    return {
        "rms_dbfs": round(20 * float(np.log10(max(float(np.sqrt(np.mean(audio**2))), 1e-6))), 1),
        "peak_dbfs": round(20 * float(np.log10(max(float(np.max(np.abs(audio))), 1e-6))), 1),
        "clipped_percent": round(100 * float(np.mean(np.abs(audio) >= 0.999)), 3),
    }


def suspicious_repetition(text):
    """Diagnostic only: retain raw text but block obvious adjacent phrase loops."""
    tokens = re.findall(r"\b[\w']+\b", text.lower())
    for size in range(1, 6):
        for start in range(len(tokens) - 4 * size + 1):
            phrase = tokens[start:start+size]
            if all(tokens[start+i*size:start+(i+1)*size] == phrase for i in range(1, 4)):
                return True
    return False


class Decoder:
    def __init__(self):
        self.model = None
        self.key = None
        self.intent = IntentEngine()

    def load(self, options):
        options.validate()
        key = (options.model, options.models_dir, options.cpu_threads, options.compute_type)
        if key == self.key:
            return
        path = Path(options.models_dir) / f"whisper-{options.model}"
        if not all((path / name).is_file() for name in ("model.bin", "config.json", "tokenizer.json")):
            raise ValueError(
                f"Missing local bundle: {path}. Run scripts/prepare_models.py --whisper {options.model}"
            )
        # Release the previous model before loading another; keep one model resident.
        self.model = None
        self.key = None
        os.environ["HF_HUB_OFFLINE"] = "1"
        from faster_whisper import WhisperModel

        print(
            f"Loading {options.model}, CPU {options.compute_type}, {options.cpu_threads} threads...",
            flush=True,
        )
        self.model = WhisperModel(
            str(path.resolve()),
            device="cpu",
            compute_type=options.compute_type,
            cpu_threads=options.cpu_threads,
            num_workers=1,
            local_files_only=True,
        )
        self.key = key
        self.decode(np.zeros(16000, dtype=np.float32), options)

    def decode(self, audio, options):
        started = perf_counter()
        segments, _ = self.model.transcribe(
            audio,
            language="en",
            task="transcribe",
            beam_size=options.beam_size,
            best_of=options.best_of,
            patience=options.patience,
            repetition_penalty=options.repetition_penalty,
            no_repeat_ngram_size=options.no_repeat_ngram_size,
            temperature=options.temperature,
            hotwords=options.hotwords or None,
            initial_prompt=options.initial_prompt or None,
            no_speech_threshold=options.no_speech_threshold,
            log_prob_threshold=options.log_prob_threshold,
            compression_ratio_threshold=options.compression_ratio_threshold,
            condition_on_previous_text=False,
            without_timestamps=True,
            vad_filter=False,
            max_new_tokens=options.max_new_tokens,
        )
        segments = list(segments)
        text = " ".join(segment.text.strip() for segment in segments).strip()
        logprobs = [segment.avg_logprob for segment in segments if hasattr(segment, "avg_logprob")]
        return {
            "text": text, "decode_ms": round((perf_counter() - started) * 1000, 2),
            "suspicious_repetition": suspicious_repetition(text),
            "avg_logprob": round(sum(logprobs) / len(logprobs), 3) if logprobs else None,
        }


class EndpointSession:
    def __init__(self, options, decoder):
        self.options, self.decoder = options, decoder
        self.vad, self.gate = WebRTCVAD(options.vad_aggressiveness), SpectralGate()
        self.preroll = deque(maxlen=10)
        self.time_ms = 0
        self.total_decode_ms = 0.0
        self.decode_calls = 0
        self.events = []
        self.reset()

    def reset(self):
        self.frames, self.raw = [], []
        self.speech_ms = self.silence_ms = self.duration_ms = 0
        self.candidate = None
        self.decoded_speech_ms = -1
        self.start_ms = self.time_ms
        self.raw_speech_energy = 0.0

    def candidate_result(self):
        if self.decoded_speech_ms != self.speech_ms:
            self.candidate = self.decoder.decode(np.concatenate(self.frames), self.options)
            self.total_decode_ms += self.candidate["decode_ms"]
            self.decode_calls += 1
            self.decoded_speech_ms = self.speech_ms
        return self.candidate

    def finish(self, forced=False):
        if not self.frames:
            return None
        result = {"text": "", "decode_ms": 0.0}
        category = "insufficient_speech"
        if self.speech_ms >= self.options.min_speech_ms:
            result = self.candidate_result()
            _, category = boundary(result["text"], self.options)
        parsed = self.decoder.intent.parse(result["text"])
        batch = possible_batch(result["text"], self.options.mode)
        repetition = suspicious_repetition(result["text"])
        ready = (
            not forced
            and not batch
            and not repetition
            and category
            not in (
                "unfinished_command",
                "unfinished_spelling",
                "dictation_continuation",
                "empty",
                "insufficient_speech",
            )
        )
        event = {
            **result,
            "start_seconds": self.start_ms / 1000,
            "end_seconds": self.time_ms / 1000,
            "speech_ms": self.speech_ms,
            "boundary": category,
            "forced": forced,
            "intent": parsed.intent,
            "entities": parsed.entities,
            "dispatch_ready": ready,
            "possible_command_batch": batch,
            "suspicious_repetition": repetition,
            "input_signal": audio_levels(np.concatenate(self.raw)),
            "speech_rms_dbfs": round(20 * float(np.log10(max(
                np.sqrt(self.raw_speech_energy / max(1, self.speech_ms * 16)), 1e-6))), 1),
            "route_preview": parsed.response if ready else {"action": "none", "command": result["text"]},
        }
        if self.options.save_audio:
            event["wav"] = save_wav(np.concatenate(self.raw), "utterance")
        self.events.append(event)
        if event["text"] or category != "insufficient_speech":
            print(
                f"[{event['start_seconds']:.2f}-{event['end_seconds']:.2f}s] {event['text']!r} "
                f"({event['decode_ms']:.0f} ms; {category}; "
                f"speech {event['speech_rms_dbfs']:.1f} dBFS; peak {event['input_signal']['peak_dbfs']:.1f} dBFS; "
                f"preview {'blocked: repetition' if repetition else 'blocked: possible command batch' if batch else parsed.intent})",
                flush=True,
            )
        if event.get("wav"):
            print(f"Saved raw utterance: {event['wav']}", flush=True)
        self.reset()
        self.preroll.clear()
        return event

    def feed(self, raw):
        if len(raw) != 320:
            raise ValueError("Expected a 20 ms / 320-sample frame")
        clean = self.gate.process(raw) if self.options.denoise else raw
        speech = self.vad.is_speech(clean)
        self.time_ms += 20
        if not self.frames:
            if not speech:
                self.preroll.append((raw, clean))
                return
            self.start_ms = self.time_ms - 20
            self.raw.extend(pair[0] for pair in self.preroll)
            self.frames.extend(pair[1] for pair in self.preroll)
            self.preroll.clear()
        self.raw.append(raw)
        self.frames.append(clean)
        self.duration_ms += 20
        self.speech_ms += 20 if speech else 0
        if speech:
            self.raw_speech_energy += float(np.dot(raw, raw))
        self.silence_ms = 0 if speech else self.silence_ms + 20
        if self.duration_ms >= self.options.max_utterance_seconds * 1000:
            self.finish(forced=True)
        elif self.silence_ms >= self.options.probe_ms:
            if self.speech_ms < self.options.min_speech_ms:
                self.finish()
            else:
                result = self.candidate_result()
                wait_ms, _ = boundary(result["text"], self.options)
                if self.silence_ms >= wait_ms:
                    self.finish()


def frames(audio):
    for offset in range(0, len(audio), 320):
        frame = audio[offset : offset + 320]
        yield np.pad(frame, (0, 320 - len(frame))) if len(frame) < 320 else frame


def evaluate(audio, options, decoder, reference="", whole=False):
    decoder.load(options)
    started = perf_counter()
    if whole:
        event = decoder.decode(audio, options)
        events, calls, decode_ms = [event], 1, event["decode_ms"]
        print(event["text"], flush=True)
    else:
        session = EndpointSession(options, decoder)
        for frame in frames(audio):
            session.feed(frame)
        session.finish(forced=True)
        events, calls, decode_ms = session.events, session.decode_calls, session.total_decode_ms
    text = " ".join(event["text"] for event in events if event["text"])
    memory = psutil.Process().memory_info()
    report = {
        "settings": asdict(options),
        "whole_recording": whole,
        "audio_seconds": len(audio) / 16000,
        "processing_ms": round((perf_counter() - started) * 1000, 2),
        "decode_calls": calls,
        "total_decode_ms": round(decode_ms, 2),
        "median_decode_ms": median([event["decode_ms"] for event in events if event["text"]])
        if text
        else None,
        "rss_mb": round(memory.rss / 1024**2, 2),
        "transcript": text,
        "input_signal": audio_levels(audio),
        "events": events,
        "note": "Offline feeding, not live delivery latency. Intent output is a preview; no actions execute.",
    }
    if reference:
        report.update(word_errors(reference, text))
    return report


def save_wav(audio, label="take"):
    path = Path("recordings/voice-tuner") / f"{label}-{datetime.now():%Y%m%d-%H%M%S-%f}.wav"
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(16000)
        wav.writeframes((np.clip(audio, -1, 32767 / 32768) * 32768).astype("<i2").tobytes())
    return str(path)


def microphone_frames(options):
    """Callback only copies packets into a bounded queue; decoding stays on main thread."""
    try:
        import sounddevice as sd
    except ImportError as exc:
        raise ValueError("Install microphone support: uv sync --extra tuner") from exc
    info = sd.query_devices(options.device, "input")
    rate = options.capture_rate or int(info["default_samplerate"])
    sd.check_input_settings(device=options.device, channels=1, samplerate=rate, dtype="int16")
    packets = queue.Queue(maxsize=options.mic_buffer_seconds * 50)
    overflow = threading.Event()

    def capture(data, count, timing, status):
        if status:
            overflow.set()
        try:
            packets.put_nowait(bytes(data))
        except queue.Full:
            overflow.set()

    resampler = av.AudioResampler(format="s16", layout="mono", rate=16000)
    pending = np.empty(0, dtype=np.float32)
    with sd.RawInputStream(
        device=options.device,
        samplerate=rate,
        channels=1,
        dtype="int16",
        blocksize=round(rate * 0.02),
        callback=capture,
    ):
        print(f"Input: {info.get('name', 'selected microphone')} (device={options.device!r})", flush=True)
        print(f"Listening at {rate} Hz to 16 kHz, mode={options.mode}. Ctrl+C stops.", flush=True)
        while True:
            if overflow.is_set():
                raise ValueError(
                    "Microphone overflow: audio may be missing. Stop; lower beam_size/threads or use timed takes."
                )
            packet = packets.get(timeout=2)
            frame = av.AudioFrame.from_ndarray(
                np.frombuffer(packet, dtype="<i2").reshape(1, -1), format="s16", layout="mono"
            )
            frame.sample_rate = rate
            for item in resampler.resample(frame):
                samples = item.to_ndarray().reshape(-1).astype(np.float32) / 32768
                pending = np.concatenate((pending, samples))
                while len(pending) >= 320:
                    yield pending[:320].copy()
                    pending = pending[320:]


def live(options, decoder):
    decoder.load(options)
    print(f"Decode settings: beam={options.beam_size}, hints={'on' if options.hotwords or options.initial_prompt else 'off'}, "
          f"VAD={options.vad_aggressiveness}, denoise={options.denoise}", flush=True)
    session = EndpointSession(options, decoder)
    source = microphone_frames(options)
    captured = deque(maxlen=options.live_history_seconds * 50)
    interrupted = False
    try:
        for frame in source:
            captured.append(frame)
            session.feed(frame)
    except KeyboardInterrupt:
        interrupted = True
    finally:
        source.close()
    # Ctrl+C stops capture immediately. Do not start another native decode of
    # pending audio during cancellation; again/compare can decode it afterwards.
    if not interrupted:
        session.finish(forced=True)
    print("\nStopped microphone. Returning to tune>; use quit to exit.", flush=True)
    if not captured:
        return None
    audio = np.concatenate(captured)
    print(f"Kept the last {len(audio)/16000:.2f}s in memory. Use again or compare on this same audio.", flush=True)
    print(f"Input levels: {json.dumps(audio_levels(audio))}", flush=True)
    write_report(Path("reports/voice-tuner/live-last.json"), {
        "settings": asdict(options), "completed_events": session.events,
        "retained_audio_seconds": len(audio)/16000, "input_signal": audio_levels(audio),
        "note": "Pending audio was not decoded after Ctrl+C. Retained audio is consumed 16 kHz input, excluding any unconsumed microphone queue.",
    })
    if options.save_audio:
        print(f"Saved retained live input: {save_wav(audio, 'live')}", flush=True)
    return audio


def record(options):
    source = microphone_frames(options)
    captured = []
    try:
        for _ in range(round(options.record_seconds * 50)):
            captured.append(next(source))
    finally:
        source.close()
    return np.concatenate(captured)


def load_options(path):
    return (
        Options(**json.loads(path.read_text(encoding="utf-8-sig"))).validate() if path.exists() else Options()
    )


def write_report(path, report):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(f"Saved {path}", flush=True)


def sweep(audio, options, reference, directory, selected):
    results = []
    decoder = Decoder()
    for model in ("tiny.en", "base.en"):
        # No reference phrase is used in prompts or hotwords in these comparisons.
        common = replace(
            options,
            model=model,
            hotwords="",
            initial_prompt="",
            beam_size=1,
            temperature=0,
            denoise=True,
            vad_aggressiveness=2,
            save_audio=False,
        )
        profiles = {
            "baseline400": replace(common, adaptive_boundaries=False, probe_ms=400, command_pause_ms=400),
            "adaptive400": replace(common, adaptive_boundaries=True, probe_ms=400, command_pause_ms=400),
            "beam3_400": replace(
                common, adaptive_boundaries=True, probe_ms=400, command_pause_ms=400, beam_size=3
            ),
            "vocabulary400": replace(
                common,
                adaptive_boundaries=True,
                probe_ms=400,
                command_pause_ms=400,
                hotwords="left hand, right hand, both hands, replace, change, remove, update, select, next clip, previous clip, save draft",
            ),
            "raw400": replace(
                common,
                adaptive_boundaries=True,
                probe_ms=400,
                command_pause_ms=400,
                denoise=False,
                vad_aggressiveness=1,
            ),
            "js650": replace(common, adaptive_boundaries=True, probe_ms=650, command_pause_ms=650),
            "beam3": replace(
                common, adaptive_boundaries=True, probe_ms=650, command_pause_ms=650, beam_size=3
            ),
            "fast220": replace(common, adaptive_boundaries=True, probe_ms=220, command_pause_ms=650),
        }
        for name in selected:
            profile = profiles[name]
            print(f"\n--- {model} / {name} ---", flush=True)
            report = evaluate(audio, profile, decoder, reference)
            write_report(directory / f"{model}-{name}.json", report)
            summary = {
                key: report.get(key)
                for key in ("wer", "word_errors", "decode_calls", "processing_ms", "rss_mb")
            }
            results.append({"model": model, "profile": name, **summary})
            print(json.dumps(results[-1]), flush=True)
    write_report(directory / "summary.json", results)


def repl(options, config_path):
    decoder, last_audio, last_report = Decoder(), None, None
    print(
        "Enter/record = timed take; live; file PATH; whole PATH; again; compare; set KEY VALUE; show; explain; save; quit"
    )
    while True:
        try:
            line = input("tune> ").strip()
            command, _, value = line.partition(" ")
            if command in ("quit", "exit"):
                return
            if command == "show":
                print(json.dumps(asdict(options), indent=2))
            elif command == "explain":
                explain()
            elif command == "save":
                write_report(config_path, asdict(options))
            elif command == "set":
                key, _, raw = value.partition(" ")
                if key not in asdict(options):
                    raise ValueError("Unknown setting; use show or explain")
                try:
                    new_value = json.loads(raw)
                except json.JSONDecodeError:
                    new_value = raw
                options = replace(options, **{key: new_value}).validate()
                print(f"{key} = {new_value!r}")
            elif command == "live":
                recorded = live(options, decoder)
                if recorded is not None:
                    last_audio, last_report = recorded, None
            elif command == "compare":
                if last_audio is None:
                    raise ValueError("Record, listen live, or load a file first")
                for model in ("tiny.en", "base.en"):
                    neutral = replace(options, model=model, hotwords="", initial_prompt="", adaptive_boundaries=False)
                    print(f"\nSame-audio comparison: {model}, hints off, fixed boundaries.", flush=True)
                    last_report = evaluate(last_audio, neutral, decoder)
                    write_report(Path(f"reports/voice-tuner/compare-{model}.json"), last_report)
            elif command in ("", "record", "file", "whole", "again"):
                if command in ("file", "whole"):
                    last_audio = decode_audio(value.strip('"'))
                elif command != "again":
                    last_audio = record(options)
                    path = save_wav(last_audio)
                    print(f"Recorded {path}")
                    print(f"Input levels: {json.dumps(audio_levels(last_audio))}")
                if last_audio is None:
                    raise ValueError("Record or load a file first")
                last_report = evaluate(last_audio, options, decoder, whole=command == "whole")
                write_report(Path("reports/voice-tuner/last.json"), last_report)
            elif command == "score":
                if last_report is None:
                    raise ValueError("Record or load a file first")
                print(json.dumps(word_errors(value, last_report["transcript"]), indent=2))
            else:
                print(
                    "Use record, live, file PATH, whole PATH, again, compare, score TEXT, set KEY VALUE, show, explain, save, quit"
                )
        except (ValueError, OSError, TypeError, queue.Empty) as exc:
            print(f"Error: {exc}")
        except (EOFError, KeyboardInterrupt):
            print()
            return


def explain():
    for field in fields(Options):
        print(f"{field.name} = {getattr(Options(), field.name)!r}\n  {HELP[field.name]}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=Path("configs/voice-tuner.json"))
    parser.add_argument("--model", choices=["tiny.en", "base.en"])
    parser.add_argument("--device", help="Microphone device index or name; see --devices")
    parser.add_argument(
        "--file", type=Path, help="Evaluate a saved recording instead of opening the microphone"
    )
    parser.add_argument("--reference", type=Path, help="Plain text spoken reference, used only for scoring")
    parser.add_argument("--whole", action="store_true", help="Bypass endpoints for a context diagnostic")
    parser.add_argument(
        "--sweep", action="store_true", help="Compare tiny/base boundary and beam settings on --file"
    )
    parser.add_argument(
        "--profiles",
        nargs="+",
        choices=[
            "baseline400",
            "adaptive400",
            "beam3_400",
            "vocabulary400",
            "raw400",
            "js650",
            "beam3",
            "fast220",
        ],
        default=["baseline400", "adaptive400", "beam3_400", "vocabulary400"],
    )
    parser.add_argument("--live", action="store_true")
    parser.add_argument("--devices", action="store_true")
    parser.add_argument("--explain", action="store_true")
    parser.add_argument("--report", type=Path, default=Path("reports/voice-tuner/run.json"))
    args = parser.parse_args()
    if args.explain:
        explain()
        return
    if args.devices:
        import sounddevice as sd

        print(sd.query_devices())
        return
    options = load_options(args.config)
    if args.model:
        options.model = args.model
    if args.device is not None:
        options.device = int(args.device) if args.device.isdigit() else args.device
    options.validate()
    if args.sweep and (not args.file or args.whole):
        parser.error("--sweep needs --file and cannot be combined with --whole")
    if args.file:
        audio = decode_audio(args.file)
        reference = args.reference.read_text(encoding="utf-8-sig") if args.reference else ""
        if args.sweep:
            sweep(audio, options, reference, args.report.parent, args.profiles)
        else:
            report = evaluate(audio, options, Decoder(), reference, args.whole)
            write_report(args.report, report)
            print(
                json.dumps(
                    {key: value for key, value in report.items() if key not in ("events", "settings")},
                    indent=2,
                )
            )
    elif args.live:
        live(options, Decoder())
    else:
        repl(options, args.config)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\nStopped.")
    finally:
        # Do not let another Ctrl+C interrupt Python's native-thread cleanup.
        signal.signal(signal.SIGINT, signal.SIG_IGN)
