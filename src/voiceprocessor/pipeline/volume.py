"""Per-stream lower-volume gate. The userscript retains its upper-volume policy."""

from collections import deque

import numpy as np

from voiceprocessor.config import Settings
from voiceprocessor.pipeline.audio_utils import FRAME_SAMPLES
from voiceprocessor.pipeline.interfaces import Audio


class VolumeGate:
    def __init__(self, close_dbfs: float, margin_db: float = 4, release_ms: int = 120) -> None:
        self.close_dbfs = close_dbfs
        self.open_dbfs = close_dbfs + margin_db
        self._open_power = 10 ** (self.open_dbfs / 10)
        self._close_power = 10 ** (close_dbfs / 10)
        self.release_ms = release_ms
        self._silence = np.zeros(FRAME_SAMPLES, dtype=np.float32)
        self.clear_background()
        self.reset()

    def clear_background(self) -> None:
        self._ambient_power = 0.0
        self._ambient_frames = 0

    def set_background(self, frames: list[Audio]) -> None:
        """Briefly raise the start level after sustained, unrecognized background."""
        powers = [float(np.dot(frame, frame)) / FRAME_SAMPLES for frame in frames]
        if not powers:
            return
        self._ambient_power = min(10 ** (-32 / 10), float(np.percentile(powers, 90)) * 2)
        self._ambient_frames = 500  # Re-evaluate after ten seconds of input.

    def reset(self) -> None:
        self.is_open = False
        self._below_ms = 0
        self._leading: deque[Audio] = deque(maxlen=8)
        self.leading_audio: tuple[Audio, ...] = ()

    def process(self, audio: Audio) -> Audio:
        if len(audio) != FRAME_SAMPLES:
            raise ValueError("Volume gate requires 20 ms frames")
        power = float(np.dot(audio, audio)) / FRAME_SAMPLES
        if self._ambient_frames:
            self._ambient_frames -= 1
        elif self._ambient_power:
            self._ambient_power = 0.0
        opening = max(self._open_power, self._ambient_power)
        # Keep the continuation level above the measured background so a
        # steady sound can release the gate after the speaker finishes.
        closing = max(self._close_power, self._ambient_power / 1.5)
        self.leading_audio = ()
        if power >= opening or (self.is_open and power >= closing):
            if not self.is_open:
                self.leading_audio = tuple(self._leading)
                self._leading.clear()
            self.is_open = True
            self._below_ms = 0
        elif self.is_open:
            self._below_ms += 20
            if self._below_ms >= self.release_ms:
                self.reset()
        if not self.is_open:
            self._leading.append(audio)
        # Send silence rather than deleting packets: timestamps and endpoint
        # timers must keep advancing when a quieter neighbor is talking.
        return audio if self.is_open else self._silence


def make_volume_gate(settings: Settings) -> VolumeGate | None:
    if not settings.volume_gate_enabled:
        return None
    return VolumeGate(settings.min_speech_rms_dbfs, settings.volume_gate_margin_db, settings.volume_gate_release_ms)
