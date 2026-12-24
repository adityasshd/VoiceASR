import numpy as np
from conftest import EnergyVAD, wav_bytes

from voiceprocessor.pipeline.enrollment import reference_quality


def test_reference_preflight_reports_quality_without_saving_or_running_models(client, headers, runtime, speech):
    response = client.post(
        "/speakers/reference/check", headers=headers,
        files={"file": ("reference.wav", wav_bytes(speech), "audio/wav")},
    )
    assert response.status_code == 200
    quality = response.json()
    assert quality["accepted"] and quality["speech_ms"] == 1200
    assert -25 < quality["speech_rms_dbfs"] < -10
    assert quality["clipped_percent"] == 0
    assert runtime.store.list() == []
    assert runtime.encoder.calls == runtime.stt.calls == 0


def test_reference_check_is_authenticated_and_handles_silence_and_invalid_wav(client, headers):
    assert client.post("/speakers/reference/check").status_code == 401
    response = client.post(
        "/speakers/reference/check", headers=headers,
        files={"file": ("silence.wav", wav_bytes(np.zeros(32000, dtype=np.float32)))},
    )
    quality = response.json()
    assert not quality["accepted"] and quality["speech_ms"] == 0
    assert quality["issues"]
    assert client.post(
        "/speakers/reference/check", headers=headers, files={"file": ("bad.wav", b"invalid")},
    ).status_code == 422


def test_three_consistent_takes_are_combined_and_quality_returned(client, headers, runtime, speech):
    response = client.post(
        "/speakers/enroll", headers=headers, data={"speaker_id": "guided"},
        files=[("files", (f"take-{i}.wav", wav_bytes(speech * gain))) for i, gain in enumerate([1, 0.8, 0.6])],
    )
    assert response.status_code == 200, response.text
    data = response.json()
    assert data["clips"] == 3 and data["speech_ms"] == 3600
    assert data["reference_consistency"] == 1
    assert len(data["quality"]) == 3
    assert runtime.encoder.calls == 3 and runtime.stt.calls == 0


def test_clipped_enrollment_cannot_replace_existing_profile(client, headers, runtime, speech):
    runtime.enroll("existing", [wav_bytes(speech)])
    previous = runtime.store.get("existing", runtime.encoder.model_id)
    response = client.post(
        "/speakers/enroll", headers=headers, data={"speaker_id": "existing"},
        files={"files": ("clipped.wav", wav_bytes(np.ones(32000, dtype=np.float32)))},
    )
    assert response.status_code == 422 and "clipping" in response.json()["detail"]
    np.testing.assert_array_equal(runtime.store.get("existing", runtime.encoder.model_id), previous)


def test_inconsistent_voices_do_not_replace_profile(client, headers, runtime, speech, monkeypatch):
    runtime.enroll("existing", [wav_bytes(speech)])
    previous = runtime.store.get("existing", runtime.encoder.model_id)
    vectors = iter([np.array([1, 0], dtype=np.float32), np.array([0, 1], dtype=np.float32)])
    monkeypatch.setattr(runtime.encoder, "embed", lambda audio: next(vectors))
    response = client.post(
        "/speakers/enroll", headers=headers, data={"speaker_id": "existing"},
        files=[("files", (f"take-{i}.wav", wav_bytes(speech))) for i in range(2)],
    )
    assert response.status_code == 422
    assert "References 1 and 2" in response.json()["detail"]
    np.testing.assert_array_equal(runtime.store.get("existing", runtime.encoder.model_id), previous)


def test_append_checks_against_existing_identity_and_keeps_profile_unchanged(
    client, headers, runtime, speech,
):
    runtime.enroll("existing", [wav_bytes(speech)])
    profile = runtime.store.root / "speaker_existing.json"
    previous = profile.read_bytes()
    runtime.encoder.vector = np.array([0, 1], dtype=np.float32)
    response = client.post(
        "/speakers/enroll", headers=headers, data={"speaker_id": "existing", "append": "true"},
        files={"files": ("other-person.wav", wav_bytes(speech))},
    )
    assert response.status_code == 422
    assert "does not match the existing voice profile" in response.json()["detail"]
    assert profile.read_bytes() == previous


def test_consistent_append_and_explicit_replacement_remain_supported(client, headers, runtime, speech):
    runtime.enroll("existing", [wav_bytes(speech)])
    runtime.encoder.vector = np.array([0.8, 0.6], dtype=np.float32)
    response = client.post(
        "/speakers/enroll", headers=headers, data={"speaker_id": "existing", "append": "true"},
        files={"files": ("same-person.wav", wav_bytes(speech))},
    )
    assert response.status_code == 200 and response.json()["prototypes"] == 2
    runtime.encoder.vector = np.array([0, 1], dtype=np.float32)
    response = client.post(
        "/speakers/enroll", headers=headers, data={"speaker_id": "existing"},
        files={"files": ("replacement.wav", wav_bytes(speech))},
    )
    assert response.status_code == 200 and response.json()["prototypes"] == 1


def test_quiet_detected_speech_has_specific_actionable_feedback():
    class AlwaysSpeech:
        def is_speech(self, audio):
            return True

    _, quality = reference_quality(np.full(32000, 0.001, dtype=np.float32), AlwaysSpeech())
    assert quality["speech_ms"] == 2000 and not quality["accepted"]
    assert quality["speech_rms_dbfs"] == -60
    assert "very quiet" in quality["issues"][0]


def test_enrollment_and_reference_check_use_the_live_volume_floor(client, headers, runtime, speech):
    # Isolate the utterance-level floor. Frame-gate consistency is checked separately.
    runtime.settings.volume_gate_enabled = False
    # About -44 dBFS used to pass enrollment's hard-coded -45 dBFS floor,
    # then fail the live stream's -42 dBFS gate.
    quiet = wav_bytes(speech * 0.06)
    response = client.post(
        "/speakers/reference/check", headers=headers,
        files={"file": ("quiet.wav", quiet, "audio/wav")},
    )
    quality = response.json()
    assert -45 < quality["speech_rms_dbfs"] < -42
    assert not quality["accepted"] and quality["min_speech_rms_dbfs"] == -42
    assert client.post(
        "/speakers/enroll", headers=headers, data={"speaker_id": "quiet"},
        files={"files": ("quiet.wav", quiet, "audio/wav")},
    ).status_code == 422
    assert not runtime.store.list()
    runtime.settings.min_speech_rms_dbfs = -45
    assert runtime.check_reference(quiet)["accepted"]


def test_short_sound_and_trailing_silence_are_not_counted_as_reference_speech():
    audio = np.concatenate([np.full(8000, 0.1, dtype=np.float32), np.zeros(32000, dtype=np.float32)])
    _, quality = reference_quality(audio, EnergyVAD())
    assert not quality["accepted"]
    assert quality["speech_ms"] == 500 and quality["duration_ms"] == 2500
