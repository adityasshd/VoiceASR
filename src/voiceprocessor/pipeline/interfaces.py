from typing import Protocol, runtime_checkable

import numpy as np
from numpy.typing import NDArray

Audio = NDArray[np.float32]


class Denoiser(Protocol):
    def process(self, audio: Audio) -> Audio: ...


class VoiceDetector(Protocol):
    def is_speech(self, audio: Audio) -> bool: ...


class SpeakerEncoder(Protocol):
    model_id: str

    def embed(self, audio: Audio) -> Audio: ...


class Transcriber(Protocol):
    supports_partials: bool

    def transcribe(self, audio: Audio) -> str: ...


@runtime_checkable
class ContextualTranscriber(Transcriber, Protocol):
    def transcribe_with_context(self, audio: Audio, hotwords: str) -> str: ...


class TranscriptStream(Protocol):
    def feed(self, audio: Audio) -> str: ...

    def finish(self) -> str: ...


@runtime_checkable
class StreamingTranscriber(Transcriber, Protocol):
    def create_stream(self) -> TranscriptStream: ...
