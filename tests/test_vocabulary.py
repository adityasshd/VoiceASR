from threading import Lock

import numpy as np

from voiceprocessor.pipeline.stt import FasterWhisperSTT
from voiceprocessor.pipeline.vocabulary import ACTION_TERMS, COMMAND_TERMS, CORE_HOTWORDS, merge_hotwords


def test_core_vocabulary_does_not_depend_on_environment_extras():
    class Model:
        def transcribe(self, audio, **options):
            self.options = options
            return [], None

    stt = object.__new__(FasterWhisperSTT)
    stt.model = Model()
    stt.language, stt.beam_size, stt.temperature = "en", 1, 0
    stt.max_new_tokens, stt.hotwords, stt.initial_prompt = 128, "custom widget, Holds", ""
    stt._lock, stt._active, stt._peak = Lock(), 0, 0
    stt.transcribe_with_context(np.zeros(320, dtype=np.float32), "silver coils, holds")
    terms = stt.model.options["hotwords"].split(", ")
    assert terms[0] == "silver coils"
    assert set(COMMAND_TERMS + ACTION_TERMS) <= set(terms)
    assert "custom widget" in terms and terms.count("holds") == 1
    assert stt.hotwords == "custom widget, Holds"
    stt.hotwords = ""
    stt.transcribe(np.zeros(320, dtype=np.float32))
    assert stt.model.options["hotwords"] == CORE_HOTWORDS


def test_hotwords_are_bounded_deduplicated_and_never_cut_inside_a_term():
    assert merge_hotwords(" coils, Holds ", "holds, COILS, bag") == "coils, Holds, bag"
    assert merge_hotwords("coils, brush", "bag", limit=10) == "coils, bag"
    assert len(merge_hotwords("a" * 2000, CORE_HOTWORDS, limit=1600)) <= 1600
