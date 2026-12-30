from collections import deque
from itertools import pairwise
from time import perf_counter
from typing import Any, Literal

import numpy as np
import psutil

from voiceprocessor.config import Settings
from voiceprocessor.pipeline.audio_utils import FRAME_SAMPLES, SAMPLE_RATE
from voiceprocessor.pipeline.denoiser import SpectralGate
from voiceprocessor.pipeline.intent import IntentEngine
from voiceprocessor.pipeline.interfaces import (
    Audio,
    ContextualTranscriber,
    SpeakerEncoder,
    StreamingTranscriber,
    Transcriber,
    TranscriptStream,
    VoiceDetector,
)
from voiceprocessor.pipeline.stt import FasterWhisperSTT
from voiceprocessor.pipeline.text import correct_dictation, format_dictation
from voiceprocessor.pipeline.vad import WebRTCVAD
from voiceprocessor.pipeline.volume import make_volume_gate
from voiceprocessor.schemas import FinalResult, IntentResult, Metrics, SpeechContext

Event = dict[str, Any]
MAX_FAST_COMMAND_VOICED_MS = 1600
_SPEAKER_WINDOW_FRAMES = 2 * SAMPLE_RATE // FRAME_SAMPLES
_SPEAKER_STEP_FRAMES = _SPEAKER_WINDOW_FRAMES // 2
_FAST_STRUCTURAL_INTENTS = frozenset(
    {
        "select_hand",
        "goto_clip",
        "set_speed",
        "panel",
        "suggestion_tab",
        "select_description",
        "copy_hand",
        "hand_field_edit",
        "hand_cursor",
        "error_type",
        "movement_size",
        "multiple_actions",
        "description_navigation",
        "suggestion_navigation",
        "cursor_move",
        "insert_suggestion",
        "replace_suggestion",
        "reuse_description",
    }
)


def _is_fast_command(
    result: IntentResult, *, allow_structured: bool = False, allow_field_edit: bool = True
) -> bool:
    if result.response.get("action") != "route_command":
        return False
    if result.confidence >= 1.0 or (result.intent == "select_hand" and result.confidence >= 0.98):
        return True
    if not allow_structured or result.confidence < 0.95:
        return False
    if result.intent == "hand_field_edit" and not allow_field_edit:
        return False
    if result.intent in _FAST_STRUCTURAL_INTENTS:
        return True
    if result.intent in ("hand_edit", "hand_dictation") and not result.entities.get("text"):
        return True
    return False


def rss_mb() -> float:
    return round(float(psutil.Process().memory_info().rss) / 1024**2, 2)


class StreamSession:
    """A bounded utterance buffer; calls for one session must remain ordered.

    Early verification can enable provisional STT, but a failed initial sample
    waits for endpoint confirmation. Final verification checks overlapping raw
    speech windows throughout the utterance, rather than trusting its ending.
    """

    def __init__(
        self,
        settings: Settings,
        stt: Transcriber | None,
        encoder: SpeakerEncoder | None,
        intent: IntentEngine,
        speaker_id: str | None = None,
        reference: Audio | None = None,
        vad: VoiceDetector | None = None,
        mode: Literal["command", "dictation"] = "command",
        reference_prototypes: list[Audio] | None = None,
        competitor_prototypes: dict[str, list[Audio]] | None = None,
        fast_stt: Transcriber | None = None,
        context_id: int = 0,
        endpointing: Literal["auto", "manual"] = "auto",
    ) -> None:
        self.settings = settings
        self.stt = stt
        self.streaming_backend = stt if isinstance(stt, StreamingTranscriber) else None
        self.fast_stt = fast_stt if self.streaming_backend is None else None
        self.fast_streaming_backend = (
            self.fast_stt if isinstance(self.fast_stt, StreamingTranscriber) else None
        )
        self.encoder = encoder
        self.intent = intent
        self.speaker_id = speaker_id
        self.reference = reference
        self.reference_prototypes = (
            reference_prototypes
            if reference_prototypes is not None
            else ([reference] if reference is not None else [])
        )
        self.competitor_prototypes = competitor_prototypes or {}
        self.vad = vad or WebRTCVAD(settings.vad_aggressiveness)
        self.denoiser = SpectralGate()
        self.volume_gate = make_volume_gate(settings)
        self.preroll: deque[tuple[Audio, Audio]] = deque(maxlen=15)
        self.mode: Literal["command", "dictation"] = mode
        self.context_id = context_id
        self.endpointing = endpointing
        self.vocabulary = SpeechContext()
        self.audio_ms = 0
        self.active = False
        self.saw_terminal = False
        self._reset()

    def set_mode(
        self, mode: Literal["command", "dictation"], context_id: int | None = None,
        endpointing: Literal["auto", "manual"] = "auto",
        vocabulary: SpeechContext | None = None,
    ) -> None:
        if context_id is not None and context_id != self.context_id:
            # A new clip, selection or explicit cancellation invalidates pending audio.
            if self.volume_gate is not None:
                self.volume_gate.clear_background()
            self._reset()
            self.preroll.clear()
            self.saw_terminal = False
            self.context_id = context_id
        self.mode = mode
        self.endpointing = endpointing
        if vocabulary is not None:
            self.vocabulary = vocabulary

    def _context(self) -> Event:
        return {"context_id": self.context_id, "mode": self.mode}

    def _reset(self) -> None:
        # Release native VAD waveform history at our own bounded endpoint,
        # including hard duration limits and clip/context cancellation.
        if self.volume_gate is not None:
            self.volume_gate.reset()
        reset_vad = getattr(self.vad, "reset", None)
        if reset_vad is not None:
            reset_vad()
        self.active = False
        self.frames: list[Audio] = []
        self.raw_frames: list[Audio] = []
        self.voiced: list[Audio] = []
        self._speech_frames: list[int] = []
        self.speaker_checks: list[Event] = []
        self._next_window_frame = 0
        self.voiced_ms = 0
        self.duration_ms = 0
        self.silence_ms = 0
        self.rejected = False
        self.early_checked = False
        self.early_attempted = False
        self.metrics = Metrics()
        self.started = 0.0
        self.transcript_stream: TranscriptStream | None = None
        self.fast_stream: TranscriptStream | None = None
        self.fast_exhausted = False
        self.last_partial = ""
        self.last_similarity: float | None = None
        self.last_competitor_id: str | None = None
        self.last_competitor_similarity: float | None = None
        self.last_competitor_won = False
        self.input_peak = 0.0
        self.raw_speech_energy = 0.0
        self.clipped_samples = 0
        self.sample_count = 0
        self.gated_audio_ms = 0

    def _speaker_audio(self) -> Audio:
        start_frame = max(0, self._speech_frames[0] - 5)
        return np.concatenate(self.raw_frames[start_frame : self._speech_frames[-1] + 1])

    def _effective_threshold(self) -> float:
        # Duration and a previous match do not establish who spoke this time.
        return self.settings.speaker_threshold

    def _window_check_record(
        self, start_ms: int, end_ms: int, speech_ms: int, matched: bool, similarity: float
    ) -> Event:
        check: Event = {
            "start_ms": start_ms,
            "end_ms": end_ms,
            "speech_ms": speech_ms,
            "similarity": similarity,
            "matched": matched,
            "threshold": self._effective_threshold(),
        }
        if self.last_competitor_id is not None:
            check["competitor_id"] = self.last_competitor_id
            check["competitor_similarity"] = self.last_competitor_similarity
            check["competitor_won"] = self.last_competitor_won
        return check

    def _verify_paused_dictation(self, first_frame: int) -> bool | None:
        """Check speech left unverified by pause-heavy windows, one phrase at a time."""
        failed = [check for check in self.speaker_checks if not check["matched"]]
        if len(failed) > 1 or any(
            check.get("competitor_won") or check["speech_ms"] > 1200 for check in failed
        ):
            return None

        # Use the same 100 ms pre-roll as enrollment. Never include speech from
        # across a pause to make a short ending resemble the preceding speaker.
        phrases: list[list[int]] = []
        for index in self._speech_frames:
            if not phrases or index - phrases[-1][-1] > 30:  # at least 600 ms of silence
                phrases.append([])
            phrases[-1].append(index)
        if len(phrases) < 2:
            return None

        covered: set[int] = set()
        for check in self.speaker_checks:
            if check["matched"]:
                covered.update(
                    range(first_frame + check["start_ms"] // 20, first_frame + check["end_ms"] // 20)
                )
        if failed:
            # An unrelated gap elsewhere must never override a failed window.
            left = first_frame + failed[0]["start_ms"] // 20
            right = first_frame + failed[0]["end_ms"] // 20
            if not any(a[-1] + 1 < right and b[0] > left for a, b in pairwise(phrases)):
                return None
            if not any(left <= i < right and i not in covered for i in self._speech_frames):
                return None
        retries: list[tuple[int, int, int]] = []
        for phrase in phrases:
            missing = [index for index in phrase if index not in covered]
            if not missing:
                continue
            # Keep each independent check bounded to two seconds. If we cannot
            # cover the missing speech, do not use another phrase to accept it.
            start = max(phrase[0] - 5, 0, missing[-1] + 1 - 100)
            end = min(phrase[-1] + 1, start + 100)
            speech_ms = sum(start <= index < end for index in phrase) * 20
            if start > missing[0] or speech_ms < self.settings.min_speech_ms:
                return None
            retries.append((start, end, speech_ms))
        if not 1 <= len(retries) <= 3:
            return None

        for start, end, speech_ms in retries:
            matched, similarity = self._verify(np.concatenate(self.raw_frames[start:end]))
            check = self._window_check_record(
                (start - first_frame) * 20, (end - first_frame) * 20, speech_ms, matched, similarity
            )
            check["kind"] = "pause_recheck"
            self.speaker_checks.append(check)
            if not matched:
                return False
        return True

    def _check_window(self, first_frame: int, start: int, end: int, *, tail: bool = False) -> None:
        speech_frames = sum(first_frame + start <= i < first_frame + end for i in self._speech_frames)
        if not tail and speech_frames < min(40, len(self._speech_frames)):
            return
        audio = np.concatenate(self.raw_frames[first_frame + start:first_frame + end])
        matched, similarity = self._verify(audio)
        self.speaker_checks.append(
            self._window_check_record(start * 20, end * 20, speech_frames * 20, matched, similarity)
        )

    def _check_completed_windows(self) -> None:
        # Once speech continues past a two-second window, its samples and
        # speech count are fixed. Leave the overlapping tail for the endpoint.
        first_frame = max(0, self._speech_frames[0] - 5)
        length = self._speech_frames[-1] + 1 - first_frame
        while self._next_window_frame + _SPEAKER_WINDOW_FRAMES < length:
            start = self._next_window_frame
            self._check_window(first_frame, start, start + _SPEAKER_WINDOW_FRAMES)
            self._next_window_frame += _SPEAKER_STEP_FRAMES

    def _verify_utterance(self) -> tuple[bool, float]:
        first_frame = max(0, self._speech_frames[0] - 5)
        end = self._speech_frames[-1] + 1 - first_frame
        self._check_completed_windows()
        self._check_window(first_frame, max(0, end - _SPEAKER_WINDOW_FRAMES), end, tail=True)
        matched = all(check["matched"] for check in self.speaker_checks)
        rechecked = self._verify_paused_dictation(first_frame) if self.mode == "dictation" else None
        self.last_similarity = min(check["similarity"] for check in self.speaker_checks)
        if rechecked is not None:
            return rechecked, self.last_similarity
        if matched:
            return True, self.last_similarity
        # In longer multi-window utterances (>= 3 windows), a single interior sparse-pause
        # window can dip modestly without a speaker change or competitor winning. Confirm
        # against the whole-utterance speech before rejecting an entire dictation.
        if len(self.speaker_checks) >= 3:
            passed = sum(1 for check in self.speaker_checks if check["matched"])
            sparse_dip_floor = max(0.22, self._effective_threshold() - 0.14)
            boundary_ok = self.speaker_checks[0]["matched"] and self.speaker_checks[-1]["matched"]
            only_sparse_interior_dips = all(
                check["matched"]
                or (
                    0 < idx < len(self.speaker_checks) - 1
                    and check["speech_ms"] <= 1200
                    and not check.get("competitor_won", False)
                    and check["similarity"] >= sparse_dip_floor
                )
                for idx, check in enumerate(self.speaker_checks)
            )
            if boundary_ok and only_sparse_interior_dips and passed / len(self.speaker_checks) >= 0.6:
                whole_audio = np.concatenate(self.voiced)
                if len(whole_audio) >= SAMPLE_RATE // 2:
                    whole_matched, _ = self._verify(whole_audio)
                    if whole_matched:
                        return True, self.last_similarity
        return False, self.last_similarity

    def feed(self, audio: Audio) -> list[Event]:
        if len(audio) != FRAME_SAMPLES:
            raise ValueError("Internal frames must contain 320 samples")
        events: list[Event] = []
        start = perf_counter()
        original = audio
        if self.volume_gate is not None:
            audio = self.volume_gate.process(audio)
            # Restore at most 100 ms immediately before opening, protecting a
            # quiet initial consonant without adding delay or deleting time.
            leading = self.volume_gate.leading_audio
            if leading:
                if self.active:
                    count = min(len(leading), len(self.frames))
                    if count:
                        self.frames[-count:] = leading[-count:]
                        self.raw_frames[-count:] = leading[-count:]
                else:
                    count = min(len(leading), len(self.preroll))
                    if count:
                        for _ in range(count):
                            self.preroll.pop()
                        self.preroll.extend((frame, frame) for frame in leading[-count:])
        muted = audio is not original
        clean = self.denoiser.process(audio) if self.settings.denoise else audio
        denoise_ms = (perf_counter() - start) * 1000
        start = perf_counter()
        speech = self.vad.is_speech(clean)
        vad_ms = (perf_counter() - start) * 1000
        self.audio_ms += 20
        if not self.active:
            if not speech:
                self.preroll.append((audio, clean))
                return events
            self.active = True
            self.started = perf_counter()
            for raw_pre, clean_pre in self.preroll:
                self.raw_frames.append(raw_pre)
                self.frames.append(clean_pre)
            self.preroll.clear()
            events.append({"type": "speech_start", "timestamp_ms": self.audio_ms - 20, **self._context()})
        self.input_peak = max(self.input_peak, float(np.max(np.abs(audio))))
        self.sample_count += len(audio)
        self.gated_audio_ms += 20 if muted else 0
        self.clipped_samples += int(np.count_nonzero(np.abs(audio) >= 0.999))
        if speech:
            self.raw_speech_energy += float(np.dot(audio, audio))
        self.metrics.denoise_ms += denoise_ms
        self.metrics.vad_ms += vad_ms
        self.duration_ms += 20
        self.silence_ms = 0 if speech else self.silence_ms + 20
        if not self.rejected:
            frame_index = len(self.frames)
            self.raw_frames.append(audio)
            self.frames.append(clean)
            if speech:
                self._speech_frames.append(frame_index)
                self.voiced.append(clean)
                self.voiced_ms += 20
                if self.reference_prototypes and self.mode == "dictation":
                    self._check_completed_windows()
            if (
                self.reference_prototypes
                and not self.early_attempted
                and self.voiced_ms >= self.settings.speaker_check_ms
            ):
                self.early_attempted = True
                matched, similarity = self._verify(self._speaker_audio())
                self.early_checked = matched
                events.append({**self._status(matched, similarity), "provisional": True})
            if (
                not self.rejected
                and self.streaming_backend is not None
                and self.voiced_ms >= self.settings.min_speech_ms
                and (not self.reference_prototypes or self.early_checked)
            ):
                start = perf_counter()
                if self.transcript_stream is None:
                    self.transcript_stream = self.streaming_backend.create_stream()
                    partial = self.transcript_stream.feed(np.concatenate(self.frames))
                else:
                    partial = self.transcript_stream.feed(clean)
                self.metrics.stt_ms += (perf_counter() - start) * 1000
                if partial and partial != self.last_partial:
                    self.last_partial = partial
                    events.append(
                        {
                            "type": "partial_transcript",
                            "text": partial,
                            "speaker_id": self.speaker_id,
                            "timestamp_ms": self.audio_ms,
                            **self._context(),
                        }
                    )
            if (
                not self.rejected
                and not self.fast_exhausted
                and self.fast_streaming_backend is not None
                and self.mode == "command"
            ):
                if self.voiced_ms > MAX_FAST_COMMAND_VOICED_MS:
                    self.fast_exhausted = True
                    self.fast_stream = None
                elif self.voiced_ms >= self.settings.min_speech_ms:
                    start = perf_counter()
                    if self.fast_stream is None:
                        self.fast_stream = self.fast_streaming_backend.create_stream()
                        self.fast_stream.feed(np.concatenate(self.frames))
                    else:
                        self.fast_stream.feed(clean)
                    self.metrics.stt_ms += (perf_counter() - start) * 1000
        hangover = (
            self.settings.dictation_hangover_ms if self.mode == "dictation" else self.settings.hangover_ms
        )
        if self._sustained_background():
            events.append({**self._reject(self.last_similarity, "speaker_mismatch"), "background_detected": True})
            self._reset()
            return events
        if self.endpointing == "manual" and self.duration_ms >= self.settings.max_utterance_seconds * 1000:
            event = self._reject(detail="utterance_too_long")
            self._reset()
            self.preroll.clear()
            return [event]
        if (self.endpointing == "auto" and self.silence_ms >= hangover) or (
            self.duration_ms >= self.settings.max_utterance_seconds * 1000
        ):
            events.extend(self.finish())
        return events

    def _sustained_background(self) -> bool:
        # A weak first syllable alone cannot trigger a reset. Confirm against
        # a recent window before adapting to sustained non-target audio.
        if (
            self.endpointing != "auto" or self.mode != "dictation" or self.volume_gate is None
            or not self.early_attempted or self.early_checked or self.duration_ms < 2000
            or self.voiced_ms < 1200 or self.silence_ms or self.voiced_ms % 400
            or self.last_similarity is None or self.last_similarity >= self.settings.speaker_margin_floor
        ):
            return False
        start = len(self.raw_frames) - 100
        speech_ms = sum(i >= start for i in self._speech_frames) * 20
        if speech_ms < 800:
            return False
        frames = self.raw_frames[start:]
        matched, similarity = self._verify(np.concatenate(frames))
        if matched or similarity >= self.settings.speaker_margin_floor:
            return False
        self.volume_gate.set_background(frames)
        offset = max(0, self._speech_frames[0] - 5)
        self.speaker_checks.append(self._window_check_record(
            (start - offset) * 20, (len(self.raw_frames) - offset) * 20, speech_ms, matched, similarity,
        ))
        return True

    def _verify(self, audio: Audio) -> tuple[bool, float]:
        if self.encoder is None or not self.reference_prototypes:
            raise ValueError("Speaker model unavailable")
        start = perf_counter()
        embedding = self.encoder.embed(audio)
        for proto in self.reference_prototypes:
            if embedding.shape != proto.shape:
                raise ValueError("Speaker embedding dimension changed; re-enroll")
        similarity = max(
            float(np.clip(np.dot(embedding, proto), -1, 1)) for proto in self.reference_prototypes
        )
        rounded = round(similarity, 4)
        self.last_similarity = rounded
        best_other_id: str | None = None
        best_other_score: float | None = None
        for other_id, other_protos in self.competitor_prototypes.items():
            for proto in other_protos:
                if embedding.shape != proto.shape:
                    continue
                score = float(np.clip(np.dot(embedding, proto), -1, 1))
                if best_other_score is None or score > best_other_score:
                    best_other_score = score
                    best_other_id = other_id
        self.last_competitor_id = best_other_id
        self.last_competitor_similarity = (
            round(best_other_score, 4) if best_other_score is not None else None
        )
        competitor_won = False
        if best_other_score is not None:
            if (
                best_other_score >= 0.25
                and best_other_score >= similarity - self.settings.speaker_competitor_margin
            ):
                matched = False
                competitor_won = True
            elif similarity >= self._effective_threshold() or (
                similarity >= self.settings.speaker_margin_floor
                and (similarity - best_other_score) >= self.settings.speaker_margin_accept
            ):
                matched = True
            else:
                matched = False
        else:
            matched = similarity >= self._effective_threshold()
        self.last_competitor_won = competitor_won
        self.metrics.speaker_ms += (perf_counter() - start) * 1000
        return matched, rounded

    def _status(self, matched: bool, similarity: float) -> Event:
        return {
            "type": "speaker_status",
            "matched": matched,
            "similarity": similarity,
            "speaker_id": self.speaker_id,
            "speaker_checks": self.speaker_checks.copy(),
            **self._context(),
        }

    def _reject(self, similarity: float | None = None, detail: str = "no_speech") -> Event:
        self.saw_terminal = True
        self.metrics.rss_mb = rss_mb()
        self.metrics.total_ms = (perf_counter() - self.started) * 1000 if self.started else 0
        return {
            "type": "rejected",
            "reason": "noise_or_non_target_speaker",
            "similarity": similarity,
            "speaker_id": self.speaker_id,
            "detail": detail,
            "speaker_checks": self.speaker_checks.copy(),
            **self._context(),
            **self._audio_signal(),
            "min_speech_ms": self.settings.min_speech_ms,
            "min_speech_rms_dbfs": self.settings.min_speech_rms_dbfs,
            "volume_gate_open_dbfs": self.volume_gate.open_dbfs if self.volume_gate else None,
            "speaker_threshold": round(self._effective_threshold(), 4)
            if self.reference_prototypes
            else None,
            "metrics": {key: round(value, 3) for key, value in self.metrics.model_dump().items()},
        }

    def _audio_signal(self) -> dict[str, int | float]:
        rms = np.sqrt(self.raw_speech_energy / max(1, self.voiced_ms * 16))
        return {
            "speech_ms": self.voiced_ms,
            "audio_duration_ms": self.duration_ms,
            "input_peak_dbfs": round(20 * float(np.log10(max(self.input_peak, 1e-6))), 1),
            "speech_rms_dbfs": round(20 * float(np.log10(max(rms, 1e-6))), 1),
            "clipped_percent": round(100 * self.clipped_samples / max(1, self.sample_count), 3),
            "gated_audio_ms": self.gated_audio_ms,
        }

    def finish(self) -> list[Event]:
        if not self.active:
            return []
        events: list[Event] = []
        try:
            if self.rejected:
                return events  # Early rejection already emitted.
            if self.voiced_ms < self.settings.min_speech_ms:
                return [self._reject(detail="insufficient_speech")]
            signal = self._audio_signal()
            if signal["speech_rms_dbfs"] < self.settings.min_speech_rms_dbfs:
                return [self._reject(detail="low_volume")]
            if self.reference_prototypes:
                # Evaluate the actual command, including brief commands. The
                # early-check interval is an optimization, not a duration floor.
                # Keep the same identity threshold; never borrow another
                # utterance's identity or pad/repeat audio to manufacture evidence.
                matched, similarity = self._verify_utterance()
                events.append(self._status(matched, similarity))
                if not matched:
                    events.append(self._reject(similarity, "speaker_mismatch"))
                    return events
            if self.stt is None:
                raise ValueError("STT model unavailable; prepare local models first")
            start = perf_counter()
            fast_intent: IntentResult | None = None
            transcript = ""
            hotwords = self.vocabulary.hotwords()
            if (
                self.mode == "command"
                and self.fast_stt is not None
                and (not hotwords or self.settings.fast_command_with_context)
                and self.voiced_ms <= MAX_FAST_COMMAND_VOICED_MS
                and (
                    self.fast_streaming_backend is None
                    or (
                        not self.fast_exhausted
                        and self.fast_stream is not None
                        and self.voiced_ms <= MAX_FAST_COMMAND_VOICED_MS
                    )
                )
            ):
                allow_structured = self.fast_streaming_backend is None
                fast_raw = (
                    self.fast_stream.finish()
                    if self.fast_stream is not None
                    else self.fast_stt.transcribe(np.concatenate(self.frames))
                )
                fast_clean = " ".join(fast_raw.split()).strip()
                if fast_clean.isupper():
                    fast_clean = fast_clean.lower()
                if fast_clean:
                    candidate_intent = self.intent.parse(fast_clean)
                    if _is_fast_command(
                        candidate_intent,
                        allow_structured=allow_structured,
                        allow_field_edit=not hotwords,
                    ):
                        transcript = fast_raw.strip()
                        fast_intent = candidate_intent
            if fast_intent is None:
                if self.streaming_backend is not None:
                    if self.transcript_stream is None:
                        self.transcript_stream = self.streaming_backend.create_stream()
                        self.transcript_stream.feed(np.concatenate(self.frames))
                    transcript = self.transcript_stream.finish()
                else:
                    audio = np.concatenate(self.frames)
                    if self.mode == "dictation" and isinstance(self.stt, FasterWhisperSTT):
                        transcript = self.stt.transcribe_dictation(audio, hotwords)
                    elif isinstance(self.stt, ContextualTranscriber):
                        transcript = self.stt.transcribe_with_context(audio, hotwords)
                    else:
                        transcript = self.stt.transcribe(audio)
            self.metrics.stt_ms += (perf_counter() - start) * 1000
            if not transcript.strip():
                events.append(self._reject(self.last_similarity, detail="no_transcript"))
                return events
            start = perf_counter()
            if self.mode == "dictation":
                text = format_dictation(transcript, auto_commas=self.settings.dictation_auto_commas)
                text = correct_dictation(text, self.vocabulary.active)
                if not text.strip():
                    events.append(self._reject(self.last_similarity, detail="no_transcript"))
                    return events
                intent = IntentResult(
                    intent="dictate",
                    confidence=1.0,
                    entities={"text": text},
                    response={"action": "dictate", "command": text},
                )
            else:
                intent = fast_intent if fast_intent is not None else self.intent.parse(transcript)
            self.metrics.intent_ms = (perf_counter() - start) * 1000
            self.metrics.total_ms = (perf_counter() - self.started) * 1000
            self.metrics.rss_mb = rss_mb()
            for field in type(self.metrics).model_fields:
                setattr(self.metrics, field, round(getattr(self.metrics, field), 3))
            events.append(
                FinalResult(
                    transcript=transcript,
                    audio_end_ms=self.audio_ms,
                    mode=self.mode,
                    context_id=self.context_id,
                    recognizer="fast_command" if fast_intent is not None else "primary",
                    context_terms=self.vocabulary.ranked_terms(),
                    speaker_id=self.speaker_id,
                    similarity=self.last_similarity,
                    speaker_threshold=self._effective_threshold() if self.reference_prototypes else None,
                    speaker_checks=self.speaker_checks.copy(),
                    audio_signal=self._audio_signal(),
                    metrics=self.metrics,
                    **intent.model_dump(),
                ).model_dump()
            )
            self.saw_terminal = True
            return events
        finally:
            self._reset()
            self.preroll.clear()

    def flush(self) -> list[Event]:
        events = self.finish()
        if not events and not self.saw_terminal:
            events.append(self._reject())
        self.saw_terminal = False
        return events
