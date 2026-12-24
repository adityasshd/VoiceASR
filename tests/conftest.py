import io
import threading
import wave

import numpy as np
import pytest
from fastapi.testclient import TestClient

from voiceprocessor.config import Settings
from voiceprocessor.main import create_app
from voiceprocessor.pipeline.audio_utils import pcm16_encode
from voiceprocessor.pipeline.interfaces import Audio
from voiceprocessor.runtime import Runtime
from voiceprocessor.storage.speakers import SpeakerStore

TOKEN = "unit-test-api-key-123456"


def wav_bytes(audio: Audio, rate: int = 16000, channels: int = 1) -> bytes:
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as wav:
        wav.setnchannels(channels)
        wav.setsampwidth(2)
        wav.setframerate(rate)
        wav.writeframes(pcm16_encode(audio))
    return buffer.getvalue()


@pytest.fixture
def settings(tmp_path):
    return Settings(
        _env_file=None,
        api_key=TOKEN,
        models_required=False,
        speaker_model_path=tmp_path / "missing.onnx",
        vad_model_path=tmp_path / "missing-vad.onnx",
        stt_model_path=tmp_path / "missing",
        streaming_model_path=tmp_path / "missing-streaming",
        speaker_store=tmp_path / "speakers",
        ws_timeout_seconds=1,
    )


@pytest.fixture
def speech():
    time = np.arange(19200) / 16000
    return (0.15 * np.sin(2 * np.pi * 220 * time)).astype(np.float32)


class FixedEncoder:
    """Scripted model boundary for control-flow tests, not a voice classifier."""

    model_id = "test-model-v1"

    def __init__(self):
        self.vector = np.array([1, 0], dtype=np.float32)
        self.calls = 0

    def embed(self, audio):
        self.calls += 1
        return self.vector.copy()


class CountingSTT:
    supports_partials = False

    def __init__(self):
        self.calls = 0
        self.threads = []

    def transcribe(self, audio):
        self.calls += 1
        self.threads.append(threading.get_ident())
        return "next clip"


class EnergyVAD:
    def __init__(self, *args):
        pass

    def is_speech(self, audio):
        return float(np.mean(audio * audio)) > 1e-5


class TestRuntime(Runtime):
    __test__ = False

    def _load(self):
        self.store = SpeakerStore(self.settings.speaker_store)
        self.encoder = FixedEncoder()
        self.stt = CountingSTT()

    def new_session(self, speaker_id, mode="command"):
        session = super().new_session(speaker_id, mode)
        session.vad = EnergyVAD()
        return session


@pytest.fixture
def runtime(settings, monkeypatch):
    monkeypatch.setattr("voiceprocessor.runtime.WebRTCVAD", EnergyVAD)
    return TestRuntime(settings)


@pytest.fixture
def client(settings, runtime):
    with TestClient(create_app(settings, runtime)) as client:
        yield client


@pytest.fixture
def headers():
    return {"Authorization": f"Bearer {TOKEN}"}
