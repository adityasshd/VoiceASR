from threading import Lock

import numpy as np
import pytest
from conftest import EnergyVAD
from pydantic import ValidationError

from voiceprocessor.pipeline.intent import IntentEngine
from voiceprocessor.pipeline.orchestrator import StreamSession
from voiceprocessor.pipeline.stt import FasterWhisperSTT
from voiceprocessor.pipeline.vocabulary import CORE_HOTWORDS
from voiceprocessor.schemas import SpeechContext


def test_context_ranking_deduplicates_with_active_clip_priority_and_bounds_hints():
    context = SpeechContext(active=["pushes", "coils"], video=["pushes", "box"], personal=["box", "binding"])
    assert context.ranked_terms() == [
        {"term": "pushes", "source": "active", "score": 10},
        {"term": "coils", "source": "active", "score": 10},
        {"term": "box", "source": "video", "score": 3},
        {"term": "binding", "source": "personal", "score": 1},
    ]
    assert context.hotwords() == "pushes, coils, box, binding"
    assert len(SpeechContext(active=["a" * 40] * 40).hotwords()) <= 800
    with pytest.raises(ValidationError):
        SpeechContext(active=["pushes"] * 41)


def test_sessions_pass_independent_context_to_primary_and_do_not_bypass_it(settings):
    class ContextSTT:
        supports_partials = False

        def __init__(self):
            self.hints = []

        def transcribe(self, audio):
            raise AssertionError("Context must reach the decoder")

        def transcribe_with_context(self, audio, hotwords):
            self.hints.append(hotwords)
            return "replace pushes with places"

    class Fast:
        supports_partials = False

        def transcribe(self, audio):
            raise AssertionError("The fast recognizer cannot consume context")

    stt = ContextSTT()
    for word in ("pushes", "coils"):
        session = StreamSession(settings, stt, None, IntentEngine(), vad=EnergyVAD(), fast_stt=Fast())
        session.set_mode("command", 1, vocabulary=SpeechContext(active=[word]))
        for _ in range(20):
            session.feed(np.full(320, 0.1, dtype=np.float32))
        final = session.flush()[-1]
        assert final["recognizer"] == "primary"
        assert final["context_terms"][0]["term"] == word
        assert final["transcript"] == "replace pushes with places"
    assert stt.hints == ["pushes", "coils"]


def test_whisper_hints_are_per_call_and_do_not_mutate_shared_settings():
    class Model:
        def __init__(self):
            self.options = []

        def transcribe(self, audio, **kwargs):
            self.options.append(kwargs)
            return [], None

    stt = object.__new__(FasterWhisperSTT)
    stt.model = Model()
    stt.language, stt.beam_size, stt.temperature = "en", 1, 0
    stt.max_new_tokens, stt.hotwords, stt.initial_prompt = 128, "replace, undo", ""
    stt._lock, stt._active, stt._peak = Lock(), 0, 0
    audio = np.zeros(320, dtype=np.float32)
    stt.transcribe_with_context(audio, "cobalt")
    stt.transcribe_with_context(audio, "coils")
    stt.transcribe(audio)
    stt.transcribe_dictation(audio, "cobalt")
    hints = [options["hotwords"].split(", ") for options in stt.model.options]
    assert hints[0][0] == "cobalt" and hints[1][0] == "coils"
    assert "coils" not in hints[0] and "cobalt" not in hints[1]
    assert hints[-1] == ["cobalt", "left hand", "right hand", "both hands", "and", "and then", "replace", "undo"]
    for terms in hints[:-1]:
        assert set(CORE_HOTWORDS.split(", ")) <= set(terms)
        assert len(terms) == len(set(terms))
    assert stt.hotwords == "replace, undo"


def test_fast_command_with_context_accelerates_closed_commands_without_bypassing_edits(settings):
    settings.fast_command_with_context = True

    class ContextSTT:
        supports_partials = False

        def __init__(self):
            self.hints = []

        def transcribe(self, audio):
            raise AssertionError("Context must reach the decoder")

        def transcribe_with_context(self, audio, hotwords):
            self.hints.append(hotwords)
            return "change right hand object from comb to brush"

    class Fast:
        supports_partials = False

        def __init__(self, text):
            self.text = text

        def transcribe(self, audio):
            return self.text

    stt = ContextSTT()
    # Closed workflow command uses Moonshine fast-path even when clip context is set.
    s1 = StreamSession(settings, stt, None, IntentEngine(), vad=EnergyVAD(), fast_stt=Fast("Confirm."))
    s1.set_mode("command", 1, vocabulary=SpeechContext(active=["comb", "brush"]))
    for _ in range(20):
        s1.feed(np.full(320, 0.1, dtype=np.float32))
    f1 = s1.flush()[-1]
    assert f1["recognizer"] == "fast_command"
    assert f1["intent"] == "confirm_clip"
    assert not stt.hints

    # Field edit uses contextual Whisper even if Moonshine could parse it without context.
    s2 = StreamSession(
        settings,
        stt,
        None,
        IntentEngine(),
        vad=EnergyVAD(),
        fast_stt=Fast("Change right hand object from cone to brush"),
    )
    s2.set_mode("command", 2, vocabulary=SpeechContext(active=["comb", "brush"]))
    for _ in range(20):
        s2.feed(np.full(320, 0.1, dtype=np.float32))
    f2 = s2.flush()[-1]
    assert f2["recognizer"] == "primary"
    assert f2["transcript"] == "change right hand object from comb to brush"
    assert stt.hints == ["comb, brush"]
