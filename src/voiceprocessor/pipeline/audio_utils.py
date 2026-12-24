import io
import wave

import numpy as np

from voiceprocessor.pipeline.interfaces import Audio

SAMPLE_RATE = 16000
FRAME_SAMPLES = 320  # Internal WebRTC frames are always 20 ms.
FRAME_BYTES = FRAME_SAMPLES * 2


def validate_pcm_packet(packet: bytes) -> None:
    if not 640 <= len(packet) <= 1024 or len(packet) % 2:
        raise ValueError("Send mono PCM16 packets of 640–1024 bytes (20–32 ms)")


def pcm16_decode(data: bytes) -> Audio:
    if len(data) % 2:
        raise ValueError("PCM16 must contain an even number of bytes")
    return np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768.0


def pcm16_encode(audio: Audio) -> bytes:
    return (np.clip(audio, -1, 32767 / 32768) * 32768).astype("<i2").tobytes()


def read_wav(data: bytes, max_seconds: int) -> Audio:
    try:
        with wave.open(io.BytesIO(data), "rb") as wav:
            if (wav.getframerate(), wav.getnchannels(), wav.getsampwidth(), wav.getcomptype()) != (
                SAMPLE_RATE,
                1,
                2,
                "NONE",
            ):
                raise ValueError("Upload an uncompressed mono 16 kHz PCM16 WAV")
            count = wav.getnframes()
            if not 0 < count <= max_seconds * SAMPLE_RATE:
                raise ValueError(f"WAV must contain between 1 sample and {max_seconds} seconds")
            raw = wav.readframes(count)
            if len(raw) != count * 2:
                raise ValueError("Truncated WAV data")
            return pcm16_decode(raw)
    except (wave.Error, EOFError) as exc:
        raise ValueError("Invalid PCM16 WAV file") from exc


class PCMFramer:
    """Reframe 20–32 ms packets into 20 ms VAD frames with bounded residue."""

    def __init__(self) -> None:
        self.pending = bytearray()

    def feed(self, packet: bytes) -> list[Audio]:
        validate_pcm_packet(packet)
        self.pending.extend(packet)
        frames = []
        while len(self.pending) >= FRAME_BYTES:
            frames.append(pcm16_decode(bytes(self.pending[:FRAME_BYTES])))
            del self.pending[:FRAME_BYTES]
        return frames

    def flush(self) -> Audio | None:
        if not self.pending:
            return None
        frame = pcm16_decode(bytes(self.pending).ljust(FRAME_BYTES, b"\0"))
        self.pending.clear()
        return frame
