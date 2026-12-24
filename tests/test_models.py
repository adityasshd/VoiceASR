"""Real human voice acceptance tests opt in with private local recordings.

No network or model download occurs during pytest. Use distinct reference and
target clips from the same person, plus a different person's command clip.
"""

import os
from pathlib import Path

import numpy as np
import pytest
from conftest import wav_bytes

from voiceprocessor.config import Settings
from voiceprocessor.pipeline.audio_utils import read_wav
from voiceprocessor.runtime import Runtime


@pytest.mark.models
@pytest.mark.asyncio
async def test_real_target_noisy_target_and_other_speaker(tmp_path):
    names = ["VOICEPROCESSOR_TEST_REFERENCE", "VOICEPROCESSOR_TEST_TARGET", "VOICEPROCESSOR_TEST_OTHER"]
    if not all(os.getenv(name) for name in names):
        pytest.skip("Set local reference/target/other WAV paths to validate real speaker accuracy")
    settings = Settings(api_key="model-test-not-a-server-key", speaker_store=tmp_path / "speakers")
    runtime = Runtime(settings)
    await runtime.start()
    try:
        reference, target, other = [Path(os.environ[name]).read_bytes() for name in names]
        await runtime.run(runtime.enroll, "target", [reference])
        accepted = await runtime.run(runtime.process, target, "target")
        assert any(event["type"] == "final_result" for event in accepted)
        rejected = await runtime.run(runtime.process, other, "target")
        assert rejected and all(event["type"] == "rejected" for event in rejected)
        audio = read_wav(target, settings.max_utterance_seconds)
        rms = float(np.sqrt(np.mean(audio * audio)))
        noise = np.random.default_rng(0).normal(0, rms / 10, len(audio)).astype(np.float32)
        noisy = wav_bytes((audio + noise).astype(np.float32))
        accepted_noisy = await runtime.run(runtime.process, noisy, "target")
        assert any(event["type"] == "final_result" for event in accepted_noisy)
    finally:
        await runtime.close()
