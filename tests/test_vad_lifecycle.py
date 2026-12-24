from types import SimpleNamespace

import numpy as np
from conftest import CountingSTT, EnergyVAD

from voiceprocessor.pipeline.intent import IntentEngine
from voiceprocessor.pipeline.orchestrator import StreamSession
from voiceprocessor.pipeline.vad import SileroVAD


def test_silero_reserves_the_supported_utterance_bound_and_releases_native_history(monkeypatch):
    class Config:
        def __init__(self, **kwargs):
            pass

        def validate(self):
            return True

    class Detector:
        def __init__(self, config, buffer_size_in_seconds):
            self.capacity = buffer_size_in_seconds
            self.resets = 0

        def reset(self):
            self.resets += 1

    import sys
    monkeypatch.setitem(sys.modules, "sherpa_onnx", SimpleNamespace(
        VadModelConfig=Config, SileroVadModelConfig=Config, VoiceActivityDetector=Detector,
    ))
    vad = SileroVAD("unused.onnx")
    assert vad._detector.capacity >= 30 + 1
    vad._pending = np.ones(123, dtype=np.float32)
    vad._last = True
    vad.reset()
    assert vad._detector.resets == 1 and not vad._last and not len(vad._pending)


def test_stream_releases_vad_history_at_hard_endpoints_and_context_changes(settings):
    class ResettableVAD(EnergyVAD):
        def __init__(self):
            self.resets = 0

        def reset(self):
            self.resets += 1

    settings.max_utterance_seconds = 2
    vad = ResettableVAD()
    session = StreamSession(settings, CountingSTT(), None, IntentEngine(), vad=vad)
    baseline = vad.resets
    # Continuous speech without pauses crosses three application endpoints.
    for _ in range(300):
        session.feed(np.full(320, 0.1, dtype=np.float32))
    assert vad.resets == baseline + 3
    session.set_mode("dictation", context_id=1)
    assert vad.resets == baseline + 4
