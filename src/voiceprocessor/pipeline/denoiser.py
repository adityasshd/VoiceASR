import numpy as np

from voiceprocessor.pipeline.interfaces import Audio


class SpectralGate:
    """Conservative per-frame fallback; state is private to one audio session.

    No lookahead or model allocation. This is not RNNoise-quality enhancement.
    The minimum-tracking floor adapts slowly so quiet speech is not learned away.
    """

    def __init__(self) -> None:
        self.floor: Audio | None = None

    def process(self, audio: Audio) -> Audio:
        spectrum = np.fft.rfft(audio)
        magnitude = np.abs(spectrum).astype(np.float32)
        if self.floor is None:
            self.floor = np.minimum(magnitude * 0.5, 0.002).astype(np.float32)
        self.floor = np.minimum(self.floor * 1.0005 + 1e-5, magnitude)
        gain = np.maximum(0.45, 1 - 1.35 * self.floor / np.maximum(magnitude, 1e-8))
        return np.fft.irfft(spectrum * gain, n=len(audio)).astype(np.float32)
