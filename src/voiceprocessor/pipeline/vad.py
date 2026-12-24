from pathlib import Path

import numpy as np
import webrtcvad

from voiceprocessor.pipeline.audio_utils import pcm16_encode
from voiceprocessor.pipeline.interfaces import Audio, VoiceDetector


class WebRTCVAD:
    def __init__(self, aggressiveness: int = 1) -> None:
        self.vad = webrtcvad.Vad(aggressiveness)

    def is_speech(self, audio: Audio) -> bool:
        # Gate numerical noise; WebRTC's internal hangover can otherwise mark
        # exact silence as speech following a loud frame.
        if float(np.mean(audio * audio)) < 1e-7:
            return False
        return bool(self.vad.is_speech(pcm16_encode(audio), 16000))


class SileroVAD:
    """Streaming Silero VAD v5 via sherpa-onnx with 320->512 sample framing."""

    def __init__(self, model_path: Path, threshold: float = 0.28) -> None:
        import sherpa_onnx

        config = sherpa_onnx.VadModelConfig(
            silero_vad=sherpa_onnx.SileroVadModelConfig(
                model=str(model_path),
                threshold=threshold,
                min_silence_duration=0.06,
                min_speech_duration=0.02,
                window_size=512,
            ),
            sample_rate=16000,
            num_threads=1,
            provider="cpu",
        )
        if not config.validate():
            raise ValueError("Invalid Silero VAD configuration")
        # Settings caps an utterance/reference at 30 seconds. Keep room for
        # that audio plus detector window/context, instead of growing a 5s ring.
        self._detector = sherpa_onnx.VoiceActivityDetector(config, buffer_size_in_seconds=32)
        self._pending = np.empty(0, dtype=np.float32)
        self._last = False

    def reset(self) -> None:
        self._detector.reset()
        self._pending = np.empty(0, dtype=np.float32)
        self._last = False

    def is_speech(self, audio: Audio) -> bool:
        if float(np.mean(audio * audio)) < 1e-7:
            self._pending = np.concatenate((self._pending, audio))
            while len(self._pending) >= 512:
                self._detector.accept_waveform(self._pending[:512])
                self._pending = self._pending[512:]
                while not self._detector.empty():
                    self._detector.pop()
            self._last = bool(self._detector.is_speech_detected())
            return False
        self._pending = np.concatenate((self._pending, audio))
        while len(self._pending) >= 512:
            self._detector.accept_waveform(self._pending[:512])
            self._pending = self._pending[512:]
            while not self._detector.empty():
                self._detector.pop()
            self._last = bool(self._detector.is_speech_detected())
        return self._last


def create_vad(
    backend: str,
    model_path: Path,
    aggressiveness: int,
    silero_threshold: float,
) -> VoiceDetector:
    if backend in ("auto", "silero") and model_path.is_file():
        return SileroVAD(model_path, silero_threshold)
    if backend == "silero":
        raise ValueError(f"Silero VAD model missing: {model_path}")
    return WebRTCVAD(aggressiveness)
