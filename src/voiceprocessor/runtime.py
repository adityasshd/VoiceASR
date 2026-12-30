import asyncio
import os
import threading
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from time import perf_counter
from typing import Any, Literal, ParamSpec, TypeVar

import numpy as np

from voiceprocessor.config import Settings
from voiceprocessor.pipeline.audio_utils import FRAME_SAMPLES, SAMPLE_RATE, read_wav
from voiceprocessor.pipeline.enrollment import reference_quality
from voiceprocessor.pipeline.intent import IntentEngine
from voiceprocessor.pipeline.interfaces import (
    Audio,
    SpeakerEncoder,
    Transcriber,
    VoiceDetector,
)
from voiceprocessor.pipeline.orchestrator import Event, StreamSession, rss_mb
from voiceprocessor.pipeline.speaker import SherpaSpeakerEncoder, normalize
from voiceprocessor.pipeline.stt import FasterWhisperSTT, MoonshineSTT, SherpaStreamingSTT
from voiceprocessor.pipeline.vad import SileroVAD, WebRTCVAD
from voiceprocessor.pipeline.volume import make_volume_gate
from voiceprocessor.storage.speakers import SpeakerStore

P = ParamSpec("P")
T = TypeVar("T")


class BusyError(Exception):
    pass


class Runtime:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self.executor = ThreadPoolExecutor(
            max_workers=settings.inference_workers, thread_name_prefix="voice-inference"
        )
        self.pending = 0
        self.clients = 0
        # Only the WebSocket event loop updates these process-lifetime totals.
        self.dictation_counts = {
            "transcribed": 0,
            "recovered_after_pause": 0,
            "speaker_mismatch": 0,
            "competing_profile": 0,
            "no_transcript": 0,
            "other_rejection": 0,
        }
        self._stats_lock = threading.Lock()
        self._running = 0
        self._peak_running = 0
        self._max_queue_wait_ms = 0.0
        self.encoder: SpeakerEncoder | None = None
        self.stt: Transcriber | None = None
        self.fast_stt: Transcriber | None = None
        self.fast_stt_name: str | None = None
        self.intent = IntentEngine()
        self.store: SpeakerStore | None = None

    async def run(self, fn: Callable[P, T], *args: P.args, **kwargs: P.kwargs) -> T:
        # Counter is owned by the event loop. A cancelled client does not free a
        # slot until its native inference actually finishes. No unbounded queue.
        if self.pending >= self.settings.max_pending_jobs:
            raise BusyError("Inference capacity reached; retry shortly")
        if rss_mb() >= self.settings.rss_limit_mb:
            raise BusyError("Process RAM limit reached; close other sessions or restart")
        self.pending += 1
        loop = asyncio.get_running_loop()
        submitted = perf_counter()
        work = partial(fn, *args, **kwargs)

        def execute() -> T:
            with self._stats_lock:
                self._running += 1
                self._peak_running = max(self._peak_running, self._running)
                self._max_queue_wait_ms = max(self._max_queue_wait_ms, (perf_counter() - submitted) * 1000)
            try:
                return work()
            finally:
                with self._stats_lock:
                    self._running -= 1

        future = loop.run_in_executor(self.executor, execute)

        def done(completed: asyncio.Future[T]) -> None:
            self.pending -= 1
            if not completed.cancelled():
                completed.exception()  # Retrieve errors even if client disconnected.

        future.add_done_callback(done)
        return await asyncio.shield(future)

    def count_dictation(self, event: Event) -> None:
        if event.get("mode") != "dictation":
            return
        checks = event.get("speaker_checks", [])
        if event["type"] == "final_result":
            self.dictation_counts["transcribed"] += 1
            if any(c.get("kind") == "pause_recheck" for c in checks) and any(
                not c["matched"] for c in checks
            ):
                self.dictation_counts["recovered_after_pause"] += 1
        elif event["type"] == "rejected":
            reason = event.get("detail")
            if reason == "speaker_mismatch":
                self.dictation_counts["speaker_mismatch"] += 1
                if any(c.get("competitor_won") for c in checks):
                    self.dictation_counts["competing_profile"] += 1
            elif reason == "no_transcript":
                self.dictation_counts["no_transcript"] += 1
            else:
                self.dictation_counts["other_rejection"] += 1

    def statistics(self) -> dict[str, int | float]:
        with self._stats_lock:
            result: dict[str, int | float] = {
                "running_jobs": self._running,
                "peak_running_jobs": self._peak_running,
                "max_queue_wait_ms": round(self._max_queue_wait_ms, 3),
            }
        if isinstance(self.stt, (FasterWhisperSTT, MoonshineSTT, SherpaStreamingSTT)):
            result.update(self.stt.statistics())
        return result

    async def start(self) -> None:
        try:
            await self.run(self._load)
        except BaseException:
            await self.close()
            raise

    def _load(self) -> None:
        # Set before importing native runtimes, including faster-whisper's ORT.
        for name in ("OMP_NUM_THREADS", "MKL_NUM_THREADS", "OPENBLAS_NUM_THREADS"):
            os.environ[name] = str(self.settings.cpu_threads)
        os.environ["HF_HUB_OFFLINE"] = "1"
        os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
        self.store = SpeakerStore(self.settings.speaker_store, self.settings.max_speakers)
        speaker_exists = self.settings.speaker_model_path.is_file()
        stt_exists = (
            SherpaStreamingSTT.available(self.settings.streaming_model_path)
            if self.settings.stt_backend == "sherpa"
            else (self.settings.stt_model_path / "model.bin").is_file()
        )
        if self.settings.models_required and not (speaker_exists and stt_exists):
            raise ValueError("Local models missing. Run: uv run scripts/prepare_models.py (see README.md)")
        if speaker_exists:
            self.encoder = SherpaSpeakerEncoder(self.settings.speaker_model_path, self.settings.cpu_threads)
            warmup = np.random.default_rng(0).normal(0, 0.01, SAMPLE_RATE).astype(np.float32)
            self.encoder.embed(warmup)
        if stt_exists:
            if self.settings.stt_backend == "sherpa":
                self.stt = SherpaStreamingSTT(
                    self.settings.streaming_model_path,
                    self.settings.cpu_threads,
                    self.settings.stt_decoding_method,
                    self.settings.stt_max_active_paths,
                )
            else:
                self.stt = FasterWhisperSTT(
                    self.settings.stt_model_path,
                    self.settings.cpu_threads,
                    self.settings.language,
                    workers=self.settings.inference_workers,
                    beam_size=self.settings.stt_beam_size,
                    temperature=self.settings.stt_temperature,
                    max_new_tokens=self.settings.stt_max_new_tokens,
                    hotwords=self.settings.stt_hotwords,
                    initial_prompt=self.settings.stt_initial_prompt,
                )
                if self.settings.fast_command_stt:
                    if MoonshineSTT.available(self.settings.moonshine_model_path):
                        self.fast_stt = MoonshineSTT(
                            self.settings.moonshine_model_path,
                            self.settings.cpu_threads,
                        )
                        self.fast_stt_name = self.settings.moonshine_model_path.name
                        self.fast_stt.transcribe(np.zeros(SAMPLE_RATE, dtype=np.float32))
                    elif SherpaStreamingSTT.available(self.settings.streaming_model_path):
                        self.fast_stt = SherpaStreamingSTT(
                            self.settings.streaming_model_path,
                            min(2, self.settings.cpu_threads),
                            self.settings.stt_decoding_method,
                            self.settings.stt_max_active_paths,
                        )
                        self.fast_stt_name = self.settings.streaming_model_path.name
                        self.fast_stt.transcribe(np.zeros(SAMPLE_RATE, dtype=np.float32))
            self.stt.transcribe(np.zeros(SAMPLE_RATE, dtype=np.float32))
        if rss_mb() >= self.settings.rss_limit_mb:
            raise ValueError("Loaded models exceed the RSS limit; select smaller models")

    async def close(self) -> None:
        await asyncio.to_thread(self.executor.shutdown, wait=True, cancel_futures=True)
        self.encoder = None
        self.stt = None
        self.fast_stt = None
        self.fast_stt_name = None

    def _make_vad(self) -> VoiceDetector:
        if (
            self.settings.vad_backend in ("auto", "silero")
            and self.settings.vad_model_path.is_file()
        ):
            return SileroVAD(self.settings.vad_model_path, self.settings.silero_vad_threshold)
        if self.settings.vad_backend == "silero":
            raise ValueError(f"Silero VAD model missing: {self.settings.vad_model_path}")
        return WebRTCVAD(self.settings.vad_aggressiveness)

    def new_session(
        self, speaker_id: str | None, mode: Literal["command", "dictation"] = "command"
    ) -> StreamSession:
        prototypes = None
        competitors: dict[str, list[Audio]] = {}
        if speaker_id:
            if self.encoder is None or self.store is None:
                raise ValueError("Speaker model unavailable; prepare local models first")
            prototypes = self.store.get_prototypes(speaker_id, self.encoder.model_id)
            competitors = self.store.get_other_prototypes(speaker_id, self.encoder.model_id)
        return StreamSession(
            self.settings,
            self.stt,
            self.encoder,
            self.intent,
            speaker_id,
            prototypes[0] if prototypes else None,
            vad=self._make_vad(),
            mode=mode,
            reference_prototypes=prototypes,
            competitor_prototypes=competitors,
            fast_stt=self.fast_stt,
        )

    def process(self, data: bytes, speaker_id: str | None) -> list[Event]:
        audio = read_wav(data, self.settings.max_utterance_seconds)
        session = self.new_session(speaker_id)
        results: list[Event] = []
        for offset in range(0, len(audio), FRAME_SAMPLES):
            frame = audio[offset : offset + FRAME_SAMPLES]
            if len(frame) < FRAME_SAMPLES:
                frame = np.pad(frame, (0, FRAME_SAMPLES - len(frame)))
            results.extend(session.feed(frame))
        results.extend(session.flush())
        return [event for event in results if event["type"] in ("final_result", "rejected")]

    def check_reference(self, data: bytes) -> dict[str, Any]:
        audio = read_wav(data, self.settings.max_utterance_seconds)
        _, quality = reference_quality(
            audio, self._make_vad(), denoise=self.settings.denoise,
            min_speech_rms_dbfs=self.settings.min_speech_rms_dbfs,
            volume_gate=make_volume_gate(self.settings),
        )
        return quality

    def enroll(self, speaker_id: str, clips: list[bytes], append: bool = False) -> dict[str, Any]:
        if self.encoder is None or self.store is None:
            raise ValueError("Speaker model unavailable; prepare local models first")
        clip_embeddings = []
        all_prototypes = []
        qualities = []
        for index, data in enumerate(clips, start=1):
            audio = read_wav(data, self.settings.max_utterance_seconds)
            voiced, quality = reference_quality(
                audio, self._make_vad(), denoise=self.settings.denoise,
                min_speech_rms_dbfs=self.settings.min_speech_rms_dbfs,
                volume_gate=make_volume_gate(self.settings),
            )
            if not quality["accepted"]:
                raise ValueError(f"Reference {index}: {' '.join(quality['issues'])}")
            qualities.append(quality)
            full_vec = normalize(self.encoder.embed(voiced))
            clip_embeddings.append(full_vec)
            if len(voiced) >= 3 * SAMPLE_RATE:
                mid = len(voiced) // 2
                all_prototypes.append(normalize(self.encoder.embed(voiced[:mid])))
                all_prototypes.append(normalize(self.encoder.embed(voiced[mid:])))
        # Keep every full-clip embedding ahead of sub-clip halves so multi-take
        # profiles never truncate away earlier full-take references.
        all_prototypes = clip_embeddings + all_prototypes
        if not 1 <= len(clip_embeddings) <= 5:
            raise ValueError("Provide 1–5 reference clips")
        consistency = None
        if len(clip_embeddings) > 1:
            comparisons = [
                (float(np.dot(left, right)), i + 1, j + 1)
                for i, left in enumerate(clip_embeddings)
                for j, right in enumerate(clip_embeddings)
                if i < j
            ]
            score, first, second = min(comparisons)
            consistency = round(score, 4)
            # Conservative capture check, separate from command acceptance.
            # Reject obvious mismatches without claiming to identify the bad take.
            if score < 0.35:
                raise ValueError(
                    f"References {first} and {second} sound inconsistent. "
                    "Record them with the same person, microphone and normal speaking voice. "
                    "Your existing profile has not been replaced."
                )
        if append and speaker_id in self.store.list():
            existing = self.store.get_prototypes(speaker_id, self.encoder.model_id)
            for index, embedding in enumerate(clip_embeddings, start=1):
                if max(float(np.dot(embedding, proto)) for proto in existing) < 0.32:
                    raise ValueError(
                        f"Reference {index} does not match the existing voice profile. "
                        "Use the same person and microphone, or explicitly re-enroll to replace it. "
                        "Your existing profile has not been changed."
                    )
        total_prototypes = self.store.save(
            speaker_id,
            normalize(np.mean(clip_embeddings, axis=0)),
            self.encoder.model_id,
            prototypes=all_prototypes,
            append=append,
        )
        return {
            "speaker_id": speaker_id,
            "clips": len(clips),
            "prototypes": total_prototypes,
            "speech_ms": sum(quality["speech_ms"] for quality in qualities),
            "reference_consistency": consistency,
            "quality": qualities,
        }
