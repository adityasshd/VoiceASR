import numpy as np
from conftest import CountingSTT, EnergyVAD, FixedEncoder

from voiceprocessor.pipeline.intent import IntentEngine
from voiceprocessor.pipeline.orchestrator import StreamSession


class RecordingStream:
    def __init__(self):
        self.samples = 0

    def feed(self, audio):
        self.samples += len(audio)
        return "next" if self.samples < 10000 else "next clip"

    def finish(self):
        return "next clip"


class StreamingDouble(CountingSTT):
    supports_partials = True

    def __init__(self):
        super().__init__()
        self.streams = []

    def create_stream(self):
        stream = RecordingStream()
        self.streams.append(stream)
        return stream


def test_streaming_partials_and_final_use_separate_state_per_client(settings, speech):
    backend = StreamingDouble()
    sessions = [StreamSession(settings, backend, None, IntentEngine(), vad=EnergyVAD()) for _ in range(2)]
    events = []
    for offset in range(0, len(speech), 320):
        for session in sessions:
            events.extend(session.feed(speech[offset : offset + 320]))
    assert len(backend.streams) == 2
    assert all(stream.samples == len(speech) for stream in backend.streams)
    assert any(event["type"] == "partial_transcript" for event in events)
    for session in sessions:
        final = session.flush()[-1]
        assert final["intent"] == "next_clip"
        assert final["audio_end_ms"] == 1200
    assert backend.calls == 0  # No whole-utterance replay for streaming STT.


def test_speaker_rejection_never_creates_streaming_decoder(settings, speech):
    backend, encoder = StreamingDouble(), FixedEncoder()
    encoder.vector = np.array([0, 1], dtype=np.float32)
    session = StreamSession(
        settings, backend, encoder, IntentEngine(), "target", np.array([1, 0], dtype=np.float32), EnergyVAD()
    )
    events = []
    for offset in range(0, len(speech), 320):
        events.extend(session.feed(speech[offset : offset + 320]))
    assert not backend.streams
    events.extend(session.flush())
    assert any(event.get("detail") == "speaker_mismatch" for event in events)


def test_streaming_waits_for_early_speaker_acceptance_and_keeps_initial_words(settings, speech):
    backend, encoder = StreamingDouble(), FixedEncoder()
    session = StreamSession(
        settings, backend, encoder, IntentEngine(), "target", np.array([1, 0], dtype=np.float32), EnergyVAD()
    )
    for offset in range(0, 12800, 320):
        session.feed(speech[offset : offset + 320])
    assert not backend.streams
    for offset in range(12800, len(speech), 320):
        session.feed(speech[offset : offset + 320])
    assert backend.streams[0].samples == len(speech)
    final = session.flush()[-1]
    assert final["similarity"] == 1
    assert final["speaker_id"] == "target"
