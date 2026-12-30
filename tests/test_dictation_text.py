import numpy as np
import pytest
from conftest import EnergyVAD

from voiceprocessor.pipeline.intent import IntentEngine
from voiceprocessor.pipeline.orchestrator import StreamSession
from voiceprocessor.pipeline.text import correct_dictation, format_dictation
from voiceprocessor.schemas import SpeechContext


@pytest.mark.parametrize(("raw", "expected"), [
    ("Holds the cup end places it down.", "Holds the cup and places it down."),
    ("The left hand holds the blue end silver coils.", "The left hand holds the blue and silver coils."),
    ("Holds the bottel end lifst it.", "Holds the bottle and lifts it."),
    ("Holds the cup end the plate.", "Holds the cup and the plate."),
    ("Holds the cup end right hand lifts it.", "Holds the cup and right hand lifts it."),
    ("Holds the cup end lifts it end places it down.", "Holds the cup and lifts it and places it down."),
    ("The left hand holds the end of the cable.", "The left hand holds the end of the cable."),
    ("Grips the loose end and pulls it.", "Grips the loose end and pulls it."),
    ("The end cap is black.", "The end cap is black."),
    ("end dictation", "end dictation"),
    ("Literal end then", "Literal end then"),
    ("Holds the bottel.", "Holds the bottle."),
])
def test_contextual_dictation_correction(raw, expected):
    assert correct_dictation(raw, ["bottle", "coils"]) == expected


def test_ambiguous_object_is_not_guessed():
    assert correct_dictation("Holds the plase.", ["plate", "plane"]) == "Holds the plase."
    assert correct_dictation("Holds the bottel.", []) == "Holds the bottel."
    assert correct_dictation("Holds the cable end cap.", ["cable", "cap"]) == "Holds the cable end cap."
    assert correct_dictation("Holds the cup and starts turning.", ["stars"]) == "Holds the cup and starts turning."
    assert correct_dictation("Holds the cup. End turns.", []) == "Holds the cup. End turns."


def test_dictation_uses_clip_context_and_keeps_raw_recognition(settings):
    class STT:
        supports_partials = False

        def transcribe(self, audio):
            return "Holds the bottel end lifst it."

    session = StreamSession(settings, STT(), None, IntentEngine(), vad=EnergyVAD(), mode="dictation")
    session.set_mode("dictation", vocabulary=SpeechContext(active=["bottle"]))
    for _ in range(20):
        session.feed(np.full(320, 0.1, dtype=np.float32))
    result = session.flush()[-1]
    assert result["transcript"] == "Holds the bottel end lifst it."
    assert result["response"]["command"] == "Holds the bottle and lifts it."


@pytest.mark.parametrize(("raw", "expected"), [
    ("holds, a white, plastic bag, and puts it on the floor.",
     "holds a white plastic bag and puts it on the floor."),
    ("holds,the bag,,then lifts it,.", "holds the bag then lifts it."),
    ("holds 1,000 pieces and 2,500 caps.", "holds 1,000 pieces and 2,500 caps."),
    ("holds the bag comma then lifts it.", "holds the bag, then lifts it."),
    ("holds the bag, comma, then lifts it.", "holds the bag, then lifts it."),
    ("holds a comma-shaped piece.", "holds a comma-shaped piece."),
    ("holds the very very small bag. Then moves it!", "holds the very very small bag. Then moves it!"),
])
def test_dictation_omits_automatic_commas_but_keeps_explicit_punctuation_and_numbers(raw, expected):
    assert format_dictation(raw) == expected
    assert format_dictation(raw, auto_commas=True) == raw


@pytest.mark.parametrize("mode", ["command", "dictation"])
@pytest.mark.parametrize("auto_commas", [False, True])
def test_only_dictation_payload_is_formatted_and_raw_transcript_is_preserved(settings, mode, auto_commas):
    raw = "holds, a white, plastic bag, and puts it on the floor."

    class STT:
        supports_partials = False

        def transcribe(self, audio):
            return raw if mode == "dictation" else "literal " + raw

    settings.dictation_auto_commas = auto_commas
    session = StreamSession(settings, STT(), None, IntentEngine(), vad=EnergyVAD(), mode=mode)
    for _ in range(20):
        session.feed(np.full(320, 0.1, dtype=np.float32))
    final = session.flush()[-1]
    assert final["transcript"] == (raw if mode == "dictation" else "literal " + raw)
    if mode == "dictation":
        expected = format_dictation(raw, auto_commas=auto_commas)
        assert final["entities"]["text"] == expected
        assert final["response"] == {"action": "dictate", "command": expected}
    else:
        # Existing command parsing trims sentence-final punctuation, but the
        # dictation comma policy must not strip commas from literal payloads.
        assert final["response"]["command"] == "literal " + raw.rstrip(".")


def test_only_automatic_commas_cannot_produce_a_caption_action(settings):
    class STT:
        supports_partials = False

        def transcribe(self, audio):
            return ",,,"

    session = StreamSession(settings, STT(), None, IntentEngine(), vad=EnergyVAD(), mode="dictation")
    for _ in range(20):
        session.feed(np.full(320, 0.1, dtype=np.float32))
    assert session.flush()[-1]["detail"] == "no_transcript"
