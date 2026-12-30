import asyncio
import threading

import numpy as np
import pytest
from conftest import CountingSTT, EnergyVAD, FixedEncoder, wav_bytes

from voiceprocessor.pipeline.audio_utils import FRAME_SAMPLES
from voiceprocessor.pipeline.intent import IntentEngine
from voiceprocessor.pipeline.orchestrator import StreamSession
from voiceprocessor.runtime import BusyError, Runtime


def make_session(settings):
    encoder, stt = FixedEncoder(), CountingSTT()
    session = StreamSession(
        settings, stt, encoder, IntentEngine(), "alice", np.array([1, 0], dtype=np.float32), EnergyVAD()
    )
    return session, encoder, stt


def feed(session, audio):
    events = []
    for offset in range(0, len(audio), FRAME_SAMPLES):
        events.extend(session.feed(audio[offset : offset + FRAME_SAMPLES]))
    return events


def test_unverified_speaker_waits_for_endpoint_without_stt_and_bounds_buffer(settings, speech):
    session, encoder, stt = make_session(settings)
    encoder.vector = np.array([0, 1], dtype=np.float32)
    events = feed(session, speech)
    assert not any(event["type"] == "rejected" for event in events)
    assert any(event.get("provisional") for event in events)
    assert encoder.calls == 1
    for _ in range(20):
        feed(session, speech)
        assert len(session.frames) <= settings.max_utterance_seconds * 50 + 10
    session.flush()
    assert stt.calls == 0


def test_borderline_early_sample_does_not_discard_rest_of_command(settings, speech):
    settings.speaker_threshold = 0.65
    session, encoder, stt = make_session(settings)
    encoder.vector = np.array([0.6366, np.sqrt(1 - 0.6366**2)], dtype=np.float32)
    events = feed(session, speech)
    assert not any(event["type"] == "rejected" for event in events)
    assert stt.calls == 0 and session.frames
    encoder.vector = np.array([0.7082, np.sqrt(1 - 0.7082**2)], dtype=np.float32)
    final = session.flush()[-1]
    assert final["type"] == "final_result" and final["similarity"] == 0.7082
    assert encoder.calls == 2 and stt.calls == 1


def test_target_acceptance_end_reconfirmation_and_metrics(settings, speech):
    session, encoder, stt = make_session(settings)
    events = feed(session, speech)
    events.extend(session.flush())
    final = next(event for event in events if event["type"] == "final_result")
    assert final["intent"] == "next_clip"
    assert encoder.calls == 2 and stt.calls == 1
    assert all(value >= 0 for value in final["metrics"].values())
    assert final["metrics"]["rss_mb"] > 0
    assert not session.frames


def test_late_speaker_change_rejected_before_stt(settings, speech):
    session, encoder, stt = make_session(settings)
    feed(session, speech)
    encoder.vector = np.array([0, 1], dtype=np.float32)
    events = session.flush()
    assert events[-1]["type"] == "rejected"
    assert stt.calls == 0


def test_short_speech_and_silence_do_not_trigger_stt(settings):
    session, encoder, stt = make_session(settings)
    feed(session, np.zeros(16000, dtype=np.float32))
    assert session.flush()[0]["type"] == "rejected"
    feed(session, np.full(1280, 0.1, dtype=np.float32))
    assert session.flush()[0]["type"] == "rejected"
    assert stt.calls == encoder.calls == 0


@pytest.mark.parametrize("duration_ms", [120, 200, 400, 780])
def test_brief_target_commands_are_verified_and_transcribed(settings, duration_ms):
    session, encoder, stt = make_session(settings)
    feed(session, np.full(duration_ms * 16, 0.1, dtype=np.float32))
    events = session.flush()
    assert events[-1]["type"] == "final_result"
    assert encoder.calls == stt.calls == 1


def test_short_wrong_speaker_cannot_reuse_previous_match(settings, speech):
    session, encoder, stt = make_session(settings)
    feed(session, speech)
    assert session.flush()[-1]["type"] == "final_result"
    encoder.vector = np.array([0, 1], dtype=np.float32)
    feed(session, np.full(3200, 0.1, dtype=np.float32))
    result = session.flush()[-1]
    assert result["detail"] == "speaker_mismatch"
    assert result["speech_ms"] == 200
    assert result["input_peak_dbfs"] == -20
    assert stt.calls == 1


def test_brief_unfiltered_command_can_finalize_after_silence(settings):
    stt = CountingSTT()
    session = StreamSession(settings, stt, None, IntentEngine(), vad=EnergyVAD())
    feed(session, np.full(3200, 0.1, dtype=np.float32))
    events = feed(session, np.zeros(settings.hangover_ms * 16, dtype=np.float32))
    assert events[-1]["type"] == "final_result"
    assert not session.active and stt.calls == 1


def test_signal_diagnostics_are_for_this_utterance_and_include_clipping(settings):
    session, _, _ = make_session(settings)
    feed(session, np.full(16000, 0.1, dtype=np.float32))
    session.flush()
    feed(session, np.ones(3200, dtype=np.float32))
    final = session.flush()[-1]
    assert final["audio_signal"]["clipped_percent"] == 100
    assert final["audio_signal"]["speech_ms"] == 200


@pytest.mark.asyncio
async def test_cancelled_job_retains_capacity_until_native_work_finishes(settings):
    settings.max_pending_jobs = 1
    runtime = Runtime(settings)
    entered, release = threading.Event(), threading.Event()

    def slow():
        entered.set()
        release.wait(3)

    task = asyncio.create_task(runtime.run(slow))
    try:
        assert await asyncio.to_thread(entered.wait, 2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        with pytest.raises(BusyError):
            await runtime.run(lambda: None)
        assert runtime.pending == 1
    finally:
        release.set()
        await runtime.close()
    assert runtime.pending == 0


@pytest.mark.asyncio
async def test_inference_thread_and_memory_admission(settings, monkeypatch):
    runtime = Runtime(settings)
    try:
        loop_thread = threading.get_ident()
        assert await runtime.run(threading.get_ident) != loop_thread
        monkeypatch.setattr("voiceprocessor.runtime.rss_mb", lambda: settings.rss_limit_mb + 1)
        with pytest.raises(BusyError, match="RAM limit"):
            await runtime.run(lambda: None)
        assert runtime.pending == 0
    finally:
        await runtime.close()


def test_dictation_mode_uses_longer_hangover_and_preserves_raw_text(settings):
    stt = CountingSTT()
    session = StreamSession(settings, stt, None, IntentEngine(), vad=EnergyVAD(), mode="dictation")
    feed(session, np.full(3200, 0.1, dtype=np.float32))
    # Command hangover (400 ms) must not prematurely split dictation.
    events = feed(session, np.zeros(settings.hangover_ms * 16, dtype=np.float32))
    assert not any(ev["type"] == "final_result" for ev in events)
    remaining = settings.dictation_hangover_ms - settings.hangover_ms
    events = feed(session, np.zeros(remaining * 16, dtype=np.float32))
    final = events[-1]
    assert final["type"] == "final_result"
    assert final["intent"] == "dictate"
    assert final["response"] == {"action": "dictate", "command": "next clip"}


def test_multi_prototype_max_match(settings):
    encoder, stt = FixedEncoder(), CountingSTT()
    protos = [np.array([1, 0], dtype=np.float32), np.array([0.8, 0.6], dtype=np.float32)]
    session = StreamSession(
        settings,
        stt,
        encoder,
        IntentEngine(),
        "alice",
        protos[0],
        EnergyVAD(),
        reference_prototypes=protos,
    )
    encoder.vector = np.array([0.0, 1.0], dtype=np.float32)  # dot with proto[1] = 0.60
    feed(session, np.full(4800, 0.1, dtype=np.float32))
    events = session.flush()
    final = events[-1]
    assert final["type"] == "final_result"
    assert final["similarity"] == 0.6


@pytest.mark.parametrize("duration_ms", [300, 640, 1200])
def test_threshold_is_not_relaxed_by_duration_or_previous_target(settings, speech, duration_ms):
    settings.speaker_threshold = 0.38
    session, encoder, stt = make_session(settings)
    feed(session, speech)
    assert session.flush()[-1]["type"] == "final_result"
    encoder.vector = np.array([0.36, np.sqrt(1 - 0.36**2)], dtype=np.float32)
    feed(session, np.full(duration_ms * 16, 0.1, dtype=np.float32))
    event = session.flush()[-1]
    assert event["detail"] == "speaker_mismatch"
    assert event["speaker_threshold"] == 0.38
    assert stt.calls == 1


@pytest.mark.parametrize("segments", [(0.2, 0.1), (0.1, 0.2, 0.1), (0.1, 0.2)])
def test_final_verification_covers_prefix_middle_and_tail_before_whole_utterance_stt(settings, segments):
    class SegmentEncoder:
        # Scripted identity from amplitude, solely for window/control-flow tests.
        def embed(self, audio):
            return np.array([0, 1] if np.mean(audio) > 0.15 else [1, 0], dtype=np.float32)

    stt = CountingSTT()
    session = StreamSession(
        settings, stt, SegmentEncoder(), IntentEngine(), "alice",
        np.array([1, 0], dtype=np.float32), EnergyVAD(),
    )
    feed(session, np.concatenate([np.full(32000, level, dtype=np.float32) for level in segments]))
    event = session.flush()[-1]
    assert event["detail"] == "speaker_mismatch" and stt.calls == 0
    assert event["similarity"] == 0
    assert any(not check["matched"] for check in event["speaker_checks"])
    assert event["speaker_checks"][0]["start_ms"] == 0
    assert event["speaker_checks"][-1]["end_ms"] == len(segments) * 2000


def test_dictation_checks_completed_windows_before_endpoint_and_verifies_tail(settings):
    session, encoder, stt = make_session(settings)
    session.set_mode("dictation")
    feed(session, np.full(40000, 0.1, dtype=np.float32))
    assert [(c["start_ms"], c["end_ms"]) for c in session.speaker_checks] == [(0, 2000)]
    assert stt.calls == 0
    encoder.vector = np.array([0, 1], dtype=np.float32)
    result = session.flush()[-1]
    assert result["detail"] == "speaker_mismatch" and stt.calls == 0
    assert [(c["start_ms"], c["end_ms"]) for c in result["speaker_checks"]] == [(0, 2000), (500, 2500)]


def test_target_windows_preserve_pauses_and_report_weakest_similarity(settings):
    class InspectEncoder:
        def __init__(self):
            self.windows = []

        def embed(self, audio):
            self.windows.append(audio.copy())
            return np.array([1, 0], dtype=np.float32)

    encoder, stt = InspectEncoder(), CountingSTT()
    session = StreamSession(
        settings, stt, encoder, IntentEngine(), "alice",
        np.array([1, 0], dtype=np.float32), EnergyVAD(), mode="dictation",
    )
    audio = np.concatenate([
        np.full(24000, 0.1, dtype=np.float32), np.zeros(16000, dtype=np.float32),
        np.full(24000, 0.1, dtype=np.float32),
    ])
    feed(session, audio)
    final = session.flush()[-1]
    assert final["type"] == "final_result" and stt.calls == 1
    assert final["similarity"] == min(check["similarity"] for check in final["speaker_checks"])
    assert final["speaker_threshold"] == settings.speaker_threshold
    assert any(np.any(window == 0) for window in encoder.windows)
    assert not session.speaker_checks


def test_sparse_tail_still_requires_original_final_speaker_check(settings):
    class TailEncoder:
        # Scripted identity change at the end; does not model real accuracy.
        def embed(self, audio):
            return np.array([0, 1] if audio[-1] > 0.15 else [1, 0], dtype=np.float32)

    stt = CountingSTT()
    session = StreamSession(
        settings, stt, TailEncoder(), IntentEngine(), "alice",
        np.array([1, 0], dtype=np.float32), EnergyVAD(), endpointing="manual",
    )
    feed(session, np.concatenate([
        np.full(32000, 0.1, dtype=np.float32), np.zeros(24000, dtype=np.float32),
        np.full(3200, 0.2, dtype=np.float32),
    ]))
    event = session.flush()[-1]
    assert event["detail"] == "speaker_mismatch" and stt.calls == 0
    assert event["speaker_checks"][-1]["speech_ms"] < 800
    assert not event["speaker_checks"][-1]["matched"]


@pytest.mark.parametrize(
    ("mode", "tail", "expected"),
    [("dictation", 0.1, "final_result"), ("dictation", 0.2, "rejected"), ("command", 0.1, "rejected")],
)
def test_pause_recheck_isolates_the_ending_and_preserves_transcription_audio(settings, mode, tail, expected):
    class PauseEncoder:
        def embed(self, audio):
            if np.mean(audio == 0) > 0.5:
                return np.array([0.29, 0.957], dtype=np.float32)
            return np.array([0, 1] if audio[-1] > 0.15 else [1, 0], dtype=np.float32)

    class InspectSTT(CountingSTT):
        def transcribe(self, audio):
            np.testing.assert_array_equal(audio, original)
            return super().transcribe(audio)

    settings.denoise = False
    stt = InspectSTT()
    session = StreamSession(
        settings, stt, PauseEncoder(), IntentEngine(), "alice",
        np.array([1, 0], dtype=np.float32), EnergyVAD(), mode=mode, endpointing="manual",
    )
    original = np.concatenate([
        np.full(40000, 0.1, dtype=np.float32), np.zeros(24000, dtype=np.float32),
        np.full(6400, tail, dtype=np.float32),
    ])
    feed(session, original)
    result = session.flush()[-1]
    assert result["type"] == expected
    assert stt.calls == int(expected == "final_result")
    last = result["speaker_checks"][-1]
    if mode == "dictation":
        assert last["kind"] == "pause_recheck"
        assert (last["start_ms"], last["end_ms"], last["speech_ms"]) == (3900, 4400, 400)
        assert last["matched"] == (expected == "final_result")
    else:
        assert "kind" not in last


def test_pause_recheck_never_overrides_a_competing_speaker(settings):
    class CompetitorEncoder:
        def embed(self, audio):
            return np.array([0, 1] if np.mean(audio == 0) > 0.5 else [1, 0], dtype=np.float32)

    stt = CountingSTT()
    session = StreamSession(
        settings, stt, CompetitorEncoder(), IntentEngine(), "alice",
        np.array([1, 0], dtype=np.float32), EnergyVAD(), mode="dictation",
        competitor_prototypes={"bob": [np.array([0, 1], dtype=np.float32)]},
    )
    feed(session, np.concatenate([
        np.full(40000, 0.1, dtype=np.float32), np.zeros(24000, dtype=np.float32),
        np.full(6400, 0.1, dtype=np.float32),
    ]))
    result = session.flush()[-1]
    assert result["detail"] == "speaker_mismatch" and stt.calls == 0
    assert result["speaker_checks"][-1]["competitor_won"]
    assert not any("kind" in check for check in result["speaker_checks"])


def test_short_prefix_cannot_be_skipped_before_a_matching_tail(settings):
    class PrefixEncoder:
        def embed(self, audio):
            return np.array([0, 1] if audio.max() > 0.15 else [1, 0], dtype=np.float32)

    stt = CountingSTT()
    session = StreamSession(
        settings, stt, PrefixEncoder(), IntentEngine(), "alice",
        np.array([1, 0], dtype=np.float32), EnergyVAD(), mode="dictation",
    )
    feed(session, np.concatenate([
        np.full(6400, 0.2, dtype=np.float32), np.zeros(24000, dtype=np.float32),
        np.full(32000, 0.1, dtype=np.float32),
    ]))
    result = session.flush()[-1]
    assert result["detail"] == "speaker_mismatch" and stt.calls == 0
    assert result["speaker_checks"][-1]["kind"] == "pause_recheck"
    assert result["speaker_checks"][-1]["start_ms"] == 0


def test_fast_command_streaming_skips_slow_whisper_for_exact_workflow_commands(settings):
    class FakeFastStream:
        def __init__(self, text: str) -> None:
            self.text = text

        def feed(self, audio: np.ndarray) -> str:
            return ""

        def finish(self) -> str:
            return self.text

    class FakeFastSTT:
        supports_partials = True

        def __init__(self, text: str) -> None:
            self.text = text

        def create_stream(self) -> FakeFastStream:
            return FakeFastStream(self.text)

        def transcribe(self, audio: np.ndarray) -> str:
            return self.text

    slow = CountingSTT()
    session = StreamSession(
        settings, slow, None, IntentEngine(), vad=EnergyVAD(), fast_stt=FakeFastSTT("CONFIRM")
    )
    feed(session, np.full(4800, 0.1, dtype=np.float32))
    final = session.flush()[-1]
    assert final["type"] == "final_result"
    assert final["intent"] == "confirm_clip"
    assert final["transcript"] == "CONFIRM"
    assert final["response"]["command"] == "confirm"
    assert final["recognizer"] == "fast_command"
    assert slow.calls == 0

    slow_fallback = CountingSTT()
    session2 = StreamSession(
        settings,
        slow_fallback,
        None,
        IntentEngine(),
        vad=EnergyVAD(),
        fast_stt=FakeFastSTT("REPLACE ROW WITH STRIP"),
    )
    feed(session2, np.full(6400, 0.1, dtype=np.float32))
    final2 = session2.flush()[-1]
    assert final2["type"] == "final_result"
    assert slow_fallback.calls == 1


def test_offline_moonshine_style_fast_stt_routes_structural_commands_and_falls_back(settings):
    class FakeOfflineFastSTT:
        supports_partials = False

        def __init__(self, text: str) -> None:
            self.text = text

        def transcribe(self, audio: np.ndarray) -> str:
            return self.text

    slow = CountingSTT()
    session = StreamSession(
        settings,
        slow,
        None,
        IntentEngine(),
        vad=EnergyVAD(),
        fast_stt=FakeOfflineFastSTT("Remove, right hand."),
    )
    feed(session, np.full(4800, 0.1, dtype=np.float32))
    final = session.flush()[-1]
    assert final["type"] == "final_result"
    assert final["intent"] == "hand_edit"
    assert final["response"]["command"] == "remove right hand"
    assert final["transcript"] == "Remove, right hand."
    assert slow.calls == 0

    slow_fb = CountingSTT()
    session_fb = StreamSession(
        settings,
        slow_fb,
        None,
        IntentEngine(),
        vad=EnergyVAD(),
        fast_stt=FakeOfflineFastSTT("Left hand, knee left hand holds a cup"),
    )
    feed(session_fb, np.full(4800, 0.1, dtype=np.float32))
    session_fb.flush()
    assert slow_fb.calls == 1


def test_offline_fast_recognizer_is_not_used_for_long_speech(settings):
    class Fast:
        supports_partials = False

        def transcribe(self, audio):
            raise AssertionError("Long speech must reach the primary recognizer")

    slow = CountingSTT()
    session = StreamSession(settings, slow, None, IntentEngine(), vad=EnergyVAD(), fast_stt=Fast())
    feed(session, np.full(32000, 0.1, dtype=np.float32))
    final = session.flush()[-1]
    assert final["recognizer"] == "primary" and slow.calls == 1


def test_manual_ptt_keeps_speech_across_pauses_until_flush(settings):
    stt = CountingSTT()
    session = StreamSession(
        settings, stt, None, IntentEngine(), vad=EnergyVAD(), endpointing="manual", context_id=7
    )
    feed(session, np.full(3200, 0.1, dtype=np.float32))
    events = feed(session, np.zeros(16000, dtype=np.float32))
    assert not events and stt.calls == 0
    feed(session, np.full(3200, 0.1, dtype=np.float32))
    final = session.flush()[-1]
    assert final["context_id"] == 7 and final["mode"] == "command"
    assert final["audio_signal"]["speech_ms"] == 400 and stt.calls == 1


def test_manual_ptt_rejects_hard_limit_instead_of_executing_truncated_command(settings):
    settings.max_utterance_seconds = 2
    stt = CountingSTT()
    session = StreamSession(settings, stt, None, IntentEngine(), vad=EnergyVAD(), endpointing="manual")
    events = feed(session, np.full(32000, 0.1, dtype=np.float32))
    assert events[-1]["detail"] == "utterance_too_long"
    assert stt.calls == 0 and not session.active


def test_context_change_discards_pending_audio_and_tags_new_results(settings):
    stt = CountingSTT()
    session = StreamSession(settings, stt, None, IntentEngine(), vad=EnergyVAD(), context_id=3)
    first = feed(session, np.full(3200, 0.1, dtype=np.float32))
    assert first[0]["context_id"] == 3
    session.set_mode("dictation", context_id=4)
    assert not session.frames and not session.preroll and stt.calls == 0
    events = feed(session, np.full(6400, 0.1, dtype=np.float32))
    assert events[0]["context_id"] == 4 and events[0]["mode"] == "dictation"
    final = session.flush()[-1]
    assert final["context_id"] == 4 and final["mode"] == "dictation"
    assert final["response"]["action"] == "dictate" and stt.calls == 1


def test_competitor_cohort_rejects_closer_neighbor_and_admits_clear_margin_quiet_target(settings):
    settings.speaker_threshold = 0.42
    encoder, stt = FixedEncoder(), CountingSTT()
    alice = np.array([1.0, 0.0], dtype=np.float32)
    bob = np.array([0.0, 1.0], dtype=np.float32)
    session = StreamSession(
        settings,
        stt,
        encoder,
        IntentEngine(),
        "alice",
        alice,
        EnergyVAD(),
        reference_prototypes=[alice],
        competitor_prototypes={"bob": [bob]},
    )
    # Neighbor matches closer (0.857 vs 0.515) even though target score > 0.42 -> must reject.
    encoder.vector = np.array([0.515, 0.857], dtype=np.float32)
    feed(session, np.full(4800, 0.1, dtype=np.float32))
    rejected = session.flush()[-1]
    assert rejected["type"] == "rejected"
    assert rejected["detail"] == "speaker_mismatch"
    assert rejected["speaker_checks"][-1]["competitor_id"] == "bob"
    assert rejected["speaker_checks"][-1]["competitor_won"] is True
    assert stt.calls == 0

    # Soft target voice scores 0.30 (< 0.42) while neighbor scores 0.10 (margin +0.20 >= 0.14) -> accept.
    vec = np.array([0.30, 0.10, np.sqrt(1 - 0.30**2 - 0.10**2)], dtype=np.float32)
    alice3 = np.array([1.0, 0.0, 0.0], dtype=np.float32)
    bob3 = np.array([0.0, 1.0, 0.0], dtype=np.float32)
    session2 = StreamSession(
        settings,
        stt,
        encoder,
        IntentEngine(),
        "alice",
        alice3,
        EnergyVAD(),
        reference_prototypes=[alice3],
        competitor_prototypes={"bob": [bob3]},
    )
    encoder.vector = vec
    feed(session2, np.full(4800, 0.1, dtype=np.float32))
    accepted = session2.flush()[-1]
    assert accepted["type"] == "final_result"
    assert accepted["similarity"] == 0.3
    assert stt.calls == 1


def test_sparse_interior_pause_dip_does_not_veto_long_target_dictation(settings):
    settings.speaker_threshold = 0.42

    class PauseDipEncoder:
        def embed(self, audio):
            # Whole-utterance speech (> 2.5s) or full-density windows match cleanly;
            # a sparse pause-heavy window dips modestly to 0.30.
            voiced_ratio = float(np.mean(np.abs(audio) > 0.05))
            if len(audio) > 40000 or voiced_ratio > 0.6:
                return np.array([1.0, 0.0], dtype=np.float32)
            return np.array([0.30, np.sqrt(1 - 0.30**2)], dtype=np.float32)

    stt = CountingSTT()
    session = StreamSession(
        settings,
        stt,
        PauseDipEncoder(),
        IntentEngine(),
        "alice",
        np.array([1.0, 0.0], dtype=np.float32),
        EnergyVAD(),
        mode="dictation",
    )
    audio = np.concatenate([
        np.full(32000, 0.1, dtype=np.float32),  # 2.0s speech
        np.zeros(24000, dtype=np.float32),      # 1.5s pause -> creates sparse interior window
        np.full(32000, 0.1, dtype=np.float32),  # 2.0s speech
    ])
    feed(session, audio)
    final = session.flush()[-1]
    assert final["type"] == "final_result"
    assert stt.calls == 1


def test_multi_take_enrollment_preserves_full_clip_prototypes_above_eight(client, runtime):
    long_speech = np.full(3 * 16000, 0.15, dtype=np.float32)
    result = runtime.enroll("alice", [wav_bytes(long_speech)] * 3)
    assert result["prototypes"] == 9
    assert len(runtime.store.get_prototypes("alice", runtime.encoder.model_id)) == 9
