"""Exercise timing/continuation decisions without a microphone or model download."""

import importlib.util
import sys
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

from voiceprocessor.pipeline.intent import IntentEngine

spec = importlib.util.spec_from_file_location(
    "voice_tuner", Path(__file__).parents[1] / "scripts/voice_tuner.py"
)
tuner = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = tuner
spec.loader.exec_module(tuner)


class Decoder:
    def __init__(self, *transcripts):
        self.transcripts = iter(transcripts)
        self.calls = 0
        self.intent = IntentEngine()

    def decode(self, audio, options):
        self.calls += 1
        return {"text": next(self.transcripts), "decode_ms": 10.0}


class VAD:
    def is_speech(self, audio):
        return bool(np.any(audio))


def feed(session, speech_ms=0, silence_ms=0):
    for _ in range(speech_ms // 20):
        session.feed(np.full(320, 0.1, dtype=np.float32))
    for _ in range(silence_ms // 20):
        session.feed(np.zeros(320, dtype=np.float32))


def session(*text):
    decoder = Decoder(*text)
    result = tuner.EndpointSession(
        tuner.Options(denoise=False, adaptive_boundaries=True, probe_ms=650, command_pause_ms=650), decoder
    )
    result.vad = VAD()
    return result, decoder


def test_incomplete_command_survives_pause_and_redecodes_after_more_speech():
    stream, decoder = session("replace right hand with", "replace right hand with the left hand")
    feed(stream, speech_ms=400, silence_ms=800)
    assert not stream.events and decoder.calls == 1
    feed(stream, speech_ms=400, silence_ms=660)
    assert len(stream.events) == 1
    assert stream.events[0]["intent"] == "copy_hand"
    assert decoder.calls == 2


def test_silence_alone_does_not_run_decoding_repeatedly():
    stream, decoder = session("replace cup with")
    feed(stream, speech_ms=400, silence_ms=2100)
    assert decoder.calls == 1
    assert stream.events[0]["boundary"] == "unfinished_command"
    assert not stream.events[0]["dispatch_ready"]
    assert stream.events[0]["route_preview"]["action"] == "none"


def test_dictation_uses_longer_boundary_and_keeps_literal_command_words():
    stream, decoder = session("the left hand holds the brush")
    stream.options.mode = "dictation"
    feed(stream, speech_ms=400, silence_ms=800)
    assert not stream.events
    feed(stream, silence_ms=1000)
    assert stream.events[0]["text"] == "the left hand holds the brush"
    assert decoder.calls == 1


def test_fast_probe_only_finishes_an_exact_short_command():
    stream, decoder = session("next clip")
    stream.options.probe_ms = 220
    feed(stream, speech_ms=400, silence_ms=220)
    assert stream.events[0]["boundary"] == "short_command"
    assert decoder.calls == 1
    wait, reason = tuner.boundary("literal next clip", stream.options)
    assert wait >= 650 and reason != "short_command"


def test_new_speech_invalidates_cached_candidate_at_eof():
    stream, decoder = session("replace cup with", "replace cup with mug")
    feed(stream, speech_ms=400, silence_ms=800)
    feed(stream, speech_ms=400)
    event = stream.finish(forced=True)
    assert event["text"] == "replace cup with mug"
    assert event["forced"] and decoder.calls == 2


@pytest.mark.parametrize("text", ["copy left hand", "in right hand", "change right hand", "replace cup with"])
def test_incomplete_forms_use_continuation_wait(text):
    assert tuner.boundary(text, tuner.Options(adaptive_boundaries=True)) == (2100, "unfinished_command")


def test_configuration_rejects_unsupported_model_and_invalid_values():
    for values in (
        {"model": "small.en"},
        {"beam_size": 0},
        {"beam_size": "3"},
        {"denoise": "false"},
        {"continuation_ms": 200},
    ):
        with pytest.raises(ValueError):
            tuner.Options(**values).validate()


def test_reference_scoring_counts_missing_words_and_insertions():
    assert tuner.word_errors("Left hand. Next clip.", "left hand next") == {
        "word_errors": 1,
        "reference_words": 4,
        "wer": 0.25,
    }
    assert tuner.word_errors("save draft", "save draft okay")["word_errors"] == 1


def test_tuner_passes_decoding_parameters_without_enabling_internal_vad():
    captured = {}

    class Model:
        def transcribe(self, audio, **kwargs):
            captured.update(kwargs)
            return [], None

    decoder = tuner.Decoder()
    decoder.model = Model()
    decoder.decode(np.zeros(16000, dtype=np.float32), tuner.Options(beam_size=3, hotwords="left hand"))
    assert captured["beam_size"] == 3
    assert captured["hotwords"] == "left hand"
    assert not captured["vad_filter"] and not captured["condition_on_previous_text"]


def test_command_batches_are_flagged_without_splitting_dictation():
    assert tuner.possible_batch("remove right hand, update left hand", "command")
    assert tuner.possible_batch("right hand both hands change blue to black", "command")
    assert not tuner.possible_batch("replace right hand with the left hand", "command")
    assert not tuner.possible_batch("remove, right hand,", "command")
    assert not tuner.possible_batch("literal remove right hand, update left hand", "command")
    assert not tuner.possible_batch("Left hand holds a cup. Right hand holds a brush.", "dictation")


@pytest.mark.parametrize("overflow", [False, True])
def test_microphone_resamples_native_rate_and_reports_overflow(monkeypatch, overflow):
    closed = []

    class Stream:
        def __init__(self, **kwargs):
            self.callback = kwargs["callback"]

        def __enter__(self):
            packet = np.full(960, 1000, dtype="<i2").tobytes()
            for _ in range(60 if overflow else 4):
                self.callback(packet, 960, None, False)
            return self

        def __exit__(self, *args):
            closed.append(True)

    fake = SimpleNamespace(
        query_devices=lambda *args: {"default_samplerate": 48000},
        check_input_settings=lambda **kwargs: None,
        RawInputStream=Stream,
    )
    monkeypatch.setitem(sys.modules, "sounddevice", fake)
    source = tuner.microphone_frames(tuner.Options(mic_buffer_seconds=1))
    try:
        if overflow:
            with pytest.raises(ValueError, match="overflow"):
                next(source)
        else:
            for _ in range(2):
                result = next(source)
                assert len(result) == 320 and result.dtype == np.float32
                assert 0.02 < float(np.mean(result)) < 0.04
    finally:
        source.close()
    assert closed


@pytest.mark.parametrize("text", ["right hand, " * 10, "and the left hand " * 6, "click " * 20])
def test_phrase_loops_are_diagnostic_and_cannot_preview_actions(text):
    assert tuner.suspicious_repetition(text)
    stream, _ = session(text)
    feed(stream, speech_ms=400, silence_ms=2200)
    assert stream.events[0]["suspicious_repetition"]
    assert not stream.events[0]["dispatch_ready"]
    assert stream.events[0]["route_preview"]["action"] == "none"
    assert stream.events[0]["text"] == text


def test_normal_repetition_and_recalled_initial_hand_phrase_are_not_flagged():
    assert not tuner.suspicious_repetition("Left hand. The left hand holds the blue and silver coils.")
    assert not tuner.suspicious_repetition("the very very small brush")


def test_audio_levels_report_quiet_input_and_clipping_without_changing_audio():
    audio = np.full(320, 0.001, dtype=np.float32)
    before = audio.copy()
    levels = tuner.audio_levels(audio)
    assert levels["rms_dbfs"] == -60.0 and levels["peak_dbfs"] == -60.0
    assert levels["clipped_percent"] == 0
    assert np.array_equal(audio, before)
    assert tuner.audio_levels(np.ones(320, dtype=np.float32))["clipped_percent"] == 100


def test_dictation_wait_applies_even_without_experimental_boundaries():
    options = tuner.Options(mode="dictation", adaptive_boundaries=False)
    assert tuner.boundary("the left hand holds a brush", options) == (1800, "dictation")


def test_live_ctrl_c_closes_microphone_without_decoding_again(monkeypatch):
    decoder = Decoder()
    decoder.load = lambda options: None
    closed, reports = [], []

    def source(options):
        try:
            for _ in range(20):
                yield np.full(320, 0.1, dtype=np.float32)
            raise KeyboardInterrupt
        finally:
            closed.append(True)

    monkeypatch.setattr(tuner, "microphone_frames", source)
    monkeypatch.setattr(tuner, "write_report", lambda path, report: reports.append(report))
    audio = tuner.live(tuner.Options(denoise=False), decoder)
    assert closed and decoder.calls == 0
    assert len(audio) == 6400
    assert reports[0]["retained_audio_seconds"] == 0.4


def test_live_ctrl_c_during_decode_keeps_audio_for_retry(monkeypatch):
    class InterruptedDecoder(Decoder):
        def load(self, options):
            pass

        def decode(self, audio, options):
            self.calls += 1
            raise KeyboardInterrupt

    decoder = InterruptedDecoder()
    closed = []

    def source(options):
        tone = (0.15 * np.sin(2 * np.pi * 220 * np.arange(320) / 16000)).astype(np.float32)
        try:
            yield from [tone.copy() for _ in range(20)]
            yield from [np.zeros(320, dtype=np.float32)] * 20
        finally:
            closed.append(True)

    monkeypatch.setattr(tuner, "microphone_frames", source)
    monkeypatch.setattr(tuner, "write_report", lambda *args: None)
    audio = tuner.live(tuner.Options(denoise=False), decoder)
    assert closed and decoder.calls == 1
    assert len(audio) == 12800


def test_neutral_base_presets_disable_unreliable_live_hints():
    configs = Path(__file__).parents[1] / "configs"
    for name in ("voice-tuner-base.json", "voice-tuner-base-vocabulary.json"):
        options = tuner.load_options(configs / name)
        assert options.model == "base.en"
        assert options.hotwords == options.initial_prompt == ""
        assert not options.adaptive_boundaries
