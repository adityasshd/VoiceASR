import numpy as np
import pytest
from conftest import CountingSTT, EnergyVAD, FixedEncoder, wav_bytes

from voiceprocessor.pipeline.intent import IntentEngine
from voiceprocessor.pipeline.orchestrator import StreamSession
from voiceprocessor.pipeline.volume import VolumeGate


def frame(dbfs):
    return np.full(320, 10 ** (dbfs / 20), dtype=np.float32)


def test_gate_hysteresis_release_and_audio_timing():
    gate = VolumeGate(-42, margin_db=4, release_ms=120)
    quiet, normal, softer = frame(-50), frame(-30), frame(-40)
    assert not np.any(gate.process(quiet)) and not gate.is_open
    assert not np.any(gate.process(softer))  # Cannot open below -38 dBFS.
    assert gate.process(normal) is normal
    assert gate.process(softer) is softer  # Continues above -42 dBFS.
    for _ in range(5):
        assert gate.process(quiet) is quiet  # Preserve short word endings.
    muted = gate.process(quiet)
    assert len(muted) == 320 and not np.any(muted) and not gate.is_open
    assert gate.process(normal) is normal
    gate.reset()
    assert not gate.is_open
    with pytest.raises(ValueError, match="20 ms"):
        gate.process(np.zeros(100, dtype=np.float32))


def test_quiet_initial_audio_is_restored_without_extra_frames_or_opening_delay(settings):
    class InspectSTT(CountingSTT):
        def transcribe(self, audio):
            self.audio = audio.copy()
            return super().transcribe(audio)

    stt = InspectSTT()
    session = StreamSession(settings, stt, None, IntentEngine(), vad=EnergyVAD())
    for _ in range(20):
        session.feed(frame(-90))
    initial = frame(-44)
    for _ in range(3):
        assert not session.feed(initial)
    # First above-threshold frame opens immediately; no extra capture wait.
    assert session.feed(frame(-25))[0]["type"] == "speech_start"
    for _ in range(20):
        session.feed(frame(-25))
    final = session.flush()[-1]
    assert final["type"] == "final_result"
    assert np.count_nonzero(stt.audio == initial[0]) == 3 * 320
    assert len(stt.audio) <= (15 + 21) * 320


@pytest.mark.parametrize("mode", ["command", "dictation"])
def test_quieter_neighbor_cannot_prolong_target_or_reach_models_after_gate_closes(settings, mode):
    class InspectSTT(CountingSTT):
        def transcribe(self, audio):
            self.audio = audio.copy()
            return super().transcribe(audio)

    class InspectEncoder(FixedEncoder):
        def embed(self, audio):
            self.audio = audio.copy()
            return super().embed(audio)

    settings.min_speech_rms_dbfs = -42
    stt, encoder = InspectSTT(), InspectEncoder()
    session = StreamSession(
        settings, stt, encoder, IntentEngine(), "alice", np.array([1, 0], dtype=np.float32),
        EnergyVAD(), mode=mode,
    )
    # EnergyVAD classifies -48 dBFS as speech; only the volume gate blocks it.
    target, neighbor = frame(-25), frame(-48)
    for _ in range(60):
        session.feed(target)
    events = []
    for _ in range(150):
        events.extend(session.feed(neighbor))
    finals = [event for event in events if event["type"] == "final_result"]
    assert len(finals) == 1 and stt.calls == 1
    hangover = settings.dictation_hangover_ms if mode == "dictation" else settings.hangover_ms
    assert finals[0]["audio_end_ms"] <= 1200 + settings.volume_gate_release_ms + hangover
    assert finals[0]["audio_signal"]["gated_audio_ms"] >= hangover
    # A short release tail can remain, but not the continued neighbor speech.
    assert np.count_nonzero(stt.audio == neighbor[0]) <= 5 * 320
    assert np.count_nonzero(encoder.audio == neighbor[0]) <= 5 * 320
    assert not session.active


def test_quiet_input_alone_never_starts_recognizers_and_context_reset_closes_gate(settings):
    encoder, stt = FixedEncoder(), CountingSTT()
    session = StreamSession(settings, stt, encoder, IntentEngine(), vad=EnergyVAD())
    for _ in range(200):
        assert not session.feed(frame(-48))
    assert session.flush()[0]["type"] == "rejected"
    assert stt.calls == encoder.calls == 0
    session.feed(frame(-25))
    assert session.volume_gate.is_open
    session.set_mode("dictation", context_id=1)
    assert not session.volume_gate.is_open


def test_sustained_background_does_not_hold_dictation_open(settings):
    class Encoder:
        def embed(self, audio):
            return np.array([1, 0] if np.max(audio) > 0.05 else [0, 1], dtype=np.float32)

    stt = CountingSTT()
    session = StreamSession(
        settings, stt, Encoder(), IntentEngine(), "alice", np.array([1, 0], dtype=np.float32),
        EnergyVAD(), mode="dictation",
    )
    events = []
    for level, count in [(-36, 150), (-20, 80), (-36, 120)]:
        for _ in range(count):
            events.extend(session.feed(frame(level)))
    assert sum(event.get("background_detected", False) for event in events) == 1
    assert sum(event["type"] == "final_result" for event in events) == stt.calls == 1
    assert not session.active
    session.set_mode("dictation", context_id=1, endpointing="manual")
    assert session.feed(frame(-36))[0]["type"] == "speech_start"


def test_gate_can_be_disabled_for_calibration_and_manual_ptt_keeps_its_endpoint(settings):
    settings.volume_gate_enabled = False
    settings.min_speech_rms_dbfs = -50
    stt = CountingSTT()
    session = StreamSession(settings, stt, None, IntentEngine(), vad=EnergyVAD(), endpointing="manual")
    for _ in range(10):
        session.feed(frame(-44))
    for _ in range(100):
        assert not session.feed(frame(-120))
    assert session.flush()[-1]["type"] == "final_result" and stt.calls == 1


def test_reference_check_and_enrollment_use_same_gate_as_live_processing(client, runtime, speech):
    # This take is above the legacy volume floor but never reaches gate opening.
    quiet = wav_bytes(speech * 0.08)
    quality = runtime.check_reference(quiet)
    assert not quality["accepted"]
    assert quality["volume_gate_open_dbfs"] == -38
    assert "Live volume gate opens" in " ".join(quality["issues"])
    with pytest.raises(ValueError, match="Live volume gate opens"):
        runtime.enroll("quiet", [quiet])
    runtime.settings.volume_gate_enabled = False
    assert runtime.check_reference(quiet)["accepted"]


def test_health_reports_gate_levels_and_built_in_vocabulary_with_empty_extras(client, runtime):
    runtime.settings.stt_hotwords = ""
    health = client.get("/health").json()
    assert health["volume_gate_enabled"]
    assert health["volume_gate_open_dbfs"] == -38
    assert health["volume_gate_close_dbfs"] == -42
    assert health["volume_gate_release_ms"] == 120
    assert health["stt_hotwords_enabled"] and health["stt_core_hotwords"]
    assert not health["stt_extra_hotwords_enabled"]
