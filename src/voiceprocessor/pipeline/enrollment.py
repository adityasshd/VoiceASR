from typing import Any

import numpy as np

from voiceprocessor.pipeline.audio_utils import FRAME_SAMPLES
from voiceprocessor.pipeline.denoiser import SpectralGate
from voiceprocessor.pipeline.interfaces import Audio, VoiceDetector
from voiceprocessor.pipeline.volume import VolumeGate


def reference_quality(
    audio: Audio, vad: VoiceDetector, denoise: bool = True, min_speech_rms_dbfs: float = -42.0,
    volume_gate: VolumeGate | None = None,
) -> tuple[Audio, dict[str, Any]]:
    """Measure gate-qualified speech and preserve contiguous time for speaker embedding."""
    denoiser = SpectralGate()
    raw_voiced = []
    speech_indices = []
    frame_count = 0
    gated_frames: list[Audio] = []
    for offset in range(0, len(audio) - FRAME_SAMPLES + 1, FRAME_SAMPLES):
        raw = audio[offset : offset + FRAME_SAMPLES]
        if volume_gate is not None:
            raw = volume_gate.process(raw)
            leading = volume_gate.leading_audio
            count = min(len(leading), len(gated_frames))
            if count:
                gated_frames[-count:] = leading[-count:]
        gated_frames.append(raw)
        clean = denoiser.process(raw) if denoise else raw
        if vad.is_speech(clean):
            speech_indices.append(frame_count)
            raw_voiced.append(raw)
        frame_count += 1
    if speech_indices:
        start = max(0, speech_indices[0] - 5) * FRAME_SAMPLES
        end = (speech_indices[-1] + 1) * FRAME_SAMPLES
        voiced = np.concatenate(gated_frames)[start:end].astype(np.float32, copy=False)
    else:
        voiced = np.empty(0, dtype=np.float32)
    raw_speech = np.concatenate(raw_voiced) if raw_voiced else np.empty(0, dtype=np.float32)
    rms = float(np.sqrt(np.mean(raw_speech**2))) if len(raw_speech) else 0.0
    dbfs = round(20 * float(np.log10(max(rms, 1e-6))), 1)
    clipped = float(np.mean(np.abs(audio) >= 0.999))
    speech_ms = len(raw_voiced) * 20
    issues = []
    if speech_ms < 1000:
        issues.append(
            "Less than 1 second of speech was detected. Check the microphone and read the phrase again."
        )
        if volume_gate is not None:
            issues.append(
                f"Live volume gate opens at {volume_gate.open_dbfs} dBFS. "
                "Use your normal soft working voice and move the microphone closer."
            )
    if speech_ms and dbfs < min_speech_rms_dbfs:
        issues.append(
            f"Your voice is very quiet ({dbfs} dBFS; minimum {min_speech_rms_dbfs} dBFS). "
            "Move the microphone closer and check the selected input."
        )
    if clipped >= 0.01:
        issues.append("The recording is clipping. Lower the microphone input volume and try again.")
    warnings = []
    if 1000 <= speech_ms < 2000:
        warnings.append("A little more natural speech would give a fuller reference.")
    return voiced, {
        "accepted": not issues,
        "speech_ms": speech_ms,
        "duration_ms": round(len(audio) / 16),
        "input_peak_dbfs": round(20 * float(np.log10(max(float(np.max(np.abs(audio))), 1e-6))), 1),
        "speech_rms_dbfs": dbfs,
        "min_speech_rms_dbfs": min_speech_rms_dbfs,
        "volume_gate_open_dbfs": volume_gate.open_dbfs if volume_gate else None,
        "clipped_percent": round(clipped * 100, 2),
        "issues": issues,
        "warnings": warnings,
    }
