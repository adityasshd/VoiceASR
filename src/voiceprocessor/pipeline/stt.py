from pathlib import Path
from threading import Lock
from typing import Any

import numpy as np

from voiceprocessor.pipeline.interfaces import Audio
from voiceprocessor.pipeline.vocabulary import CORE_HOTWORDS, DICTATION_HOTWORDS, merge_hotwords


class SherpaStreamingSTT:
    """One shared int8 English recognizer, with independent native stream state."""

    supports_partials = True
    files = (
        "encoder-epoch-99-avg-1.int8.onnx",
        "decoder-epoch-99-avg-1.onnx",
        "joiner-epoch-99-avg-1.int8.onnx",
        "tokens.txt",
    )
    standard_files = (
        "encoder-epoch-99-avg-1-chunk-16-left-64.int8.onnx",
        "decoder-epoch-99-avg-1-chunk-16-left-64.onnx",
        "joiner-epoch-99-avg-1-chunk-16-left-64.int8.onnx",
        "tokens.txt",
    )

    @classmethod
    def available(cls, path: Path) -> bool:
        return any(
            all((path / name).is_file() for name in bundle) for bundle in (cls.standard_files, cls.files)
        )

    def __init__(
        self,
        path: Path,
        threads: int,
        decoding_method: str = "modified_beam_search",
        max_active_paths: int = 4,
    ) -> None:
        if all((path / name).is_file() for name in self.standard_files):
            self.files = self.standard_files
        for name in self.files:
            if not (path / name).is_file():
                raise ValueError(f"Local streaming bundle is missing {name}; run scripts/prepare_models.py")
        import sherpa_onnx

        self._lock = Lock()
        self._active = self._peak = 0
        self.recognizer = sherpa_onnx.OnlineRecognizer.from_transducer(
            encoder=str(path / self.files[0]),
            decoder=str(path / self.files[1]),
            joiner=str(path / self.files[2]),
            tokens=str(path / self.files[3]),
            num_threads=threads,
            sample_rate=16000,
            feature_dim=80,
            decoding_method=decoding_method,
            max_active_paths=max_active_paths,
            provider="cpu",
            enable_endpoint_detection=False,
            model_type="zipformer2" if "chunk-16" in self.files[0] else "zipformer",
        )

    def create_stream(self) -> "SherpaTranscriptStream":
        return SherpaTranscriptStream(self)

    def decode(self, stream: Any) -> None:
        # Native stream features/decoder state belong to each client, while
        # read-only ONNX sessions/weights are shared across inference threads.
        with self._lock:
            self._active += 1
            self._peak = max(self._peak, self._active)
        try:
            self.recognizer.decode_stream(stream)
        finally:
            with self._lock:
                self._active -= 1

    def statistics(self) -> dict[str, int]:
        with self._lock:
            return {"active_transcriptions": self._active, "peak_concurrent_transcriptions": self._peak}

    def transcribe(self, audio: Audio) -> str:
        stream = self.create_stream()
        stream.feed(audio)
        return stream.finish()


class SherpaTranscriptStream:
    def __init__(self, backend: SherpaStreamingSTT) -> None:
        self.backend = backend
        self.stream = backend.recognizer.create_stream()

    def _decode(self) -> str:
        while self.backend.recognizer.is_ready(self.stream):
            self.backend.decode(self.stream)
        return str(self.backend.recognizer.get_result(self.stream)).strip()

    def feed(self, audio: Audio) -> str:
        self.stream.accept_waveform(16000, audio)
        return self._decode()

    def finish(self) -> str:
        # Drain the model's right context at VAD endpoint without waiting for
        # extra microphone audio. Padding is internal and never stored as speech.
        self.stream.accept_waveform(16000, np.zeros(10560, dtype=np.float32))
        self.stream.input_finished()
        return self._decode()


class FasterWhisperSTT:
    supports_partials = False

    def __init__(
        self,
        path: Path,
        threads: int,
        language: str,
        workers: int = 1,
        beam_size: int = 1,
        temperature: float = 0.0,
        max_new_tokens: int = 128,
        hotwords: str = "",
        initial_prompt: str = "",
    ) -> None:
        # faster-whisper can look up a missing tokenizer online even when its
        # model loader uses local_files_only=True. Reject incomplete bundles.
        for name in ("model.bin", "config.json", "tokenizer.json"):
            if not (path / name).is_file():
                raise ValueError(f"Local STT bundle is missing {name}; run scripts/prepare_models.py")
        from faster_whisper import WhisperModel

        self.language = language
        self.beam_size = beam_size
        self.temperature = temperature
        self.max_new_tokens = max_new_tokens
        self.hotwords = hotwords
        self.initial_prompt = initial_prompt
        self._lock = Lock()
        self._active = 0
        self._peak = 0
        self.model = WhisperModel(
            str(path.resolve()),
            device="cpu",
            compute_type="int8",
            cpu_threads=threads,
            num_workers=workers,
            local_files_only=True,
        )

    def transcribe(self, audio: Audio) -> str:
        return self.transcribe_with_context(audio, "")

    def transcribe_with_context(self, audio: Audio, hotwords: str) -> str:
        return self._decode(audio, hotwords, CORE_HOTWORDS)

    def transcribe_dictation(self, audio: Audio, hotwords: str) -> str:
        return self._decode(audio, hotwords, DICTATION_HOTWORDS)

    def _decode(self, audio: Audio, hotwords: str, vocabulary: str) -> str:
        with self._lock:
            self._active += 1
            self._peak = max(self._peak, self._active)
        try:
            return self._transcribe(audio, merge_hotwords(hotwords, vocabulary, self.hotwords))
        finally:
            with self._lock:
                self._active -= 1

    def statistics(self) -> dict[str, int]:
        with self._lock:
            return {"active_transcriptions": self._active, "peak_concurrent_transcriptions": self._peak}

    def _transcribe(self, audio: Audio, hotwords: str = "") -> str:
        segments, _ = self.model.transcribe(
            audio,
            language=self.language,
            task="transcribe",
            beam_size=self.beam_size,
            best_of=1,
            temperature=self.temperature,
            hotwords=hotwords or None,
            initial_prompt=self.initial_prompt or None,
            vad_filter=False,
            condition_on_previous_text=False,
            without_timestamps=True,
            max_new_tokens=self.max_new_tokens,
        )
        return " ".join(segment.text.strip() for segment in segments).strip()


class MoonshineSTT:
    """Fast length-proportional English recognizer via sherpa-onnx Moonshine int8."""

    supports_partials = False
    files = (
        "preprocess.onnx",
        "encode.int8.onnx",
        "uncached_decode.int8.onnx",
        "cached_decode.int8.onnx",
        "tokens.txt",
    )

    @classmethod
    def available(cls, path: Path) -> bool:
        return all((path / name).is_file() for name in cls.files)

    def __init__(self, path: Path, threads: int = 3) -> None:
        for name in self.files:
            if not (path / name).is_file():
                raise ValueError(f"Local Moonshine bundle is missing {name}")
        import sherpa_onnx

        self._lock = Lock()
        self._active = self._peak = 0
        self.recognizer = sherpa_onnx.OfflineRecognizer.from_moonshine(
            preprocessor=str(path / self.files[0]),
            encoder=str(path / self.files[1]),
            uncached_decoder=str(path / self.files[2]),
            cached_decoder=str(path / self.files[3]),
            tokens=str(path / self.files[4]),
            num_threads=threads,
            provider="cpu",
        )

    def transcribe(self, audio: Audio) -> str:
        with self._lock:
            self._active += 1
            self._peak = max(self._peak, self._active)
        try:
            stream = self.recognizer.create_stream()
            stream.accept_waveform(16000, audio)
            self.recognizer.decode_stream(stream)
            return str(stream.result.text).strip()
        finally:
            with self._lock:
                self._active -= 1

    def statistics(self) -> dict[str, int]:
        with self._lock:
            return {"active_transcriptions": self._active, "peak_concurrent_transcriptions": self._peak}
