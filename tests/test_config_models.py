import pytest
from pydantic import ValidationError

from voiceprocessor.config import Settings
from voiceprocessor.pipeline.stt import FasterWhisperSTT
from voiceprocessor.pipeline.vocabulary import CORE_HOTWORDS
from voiceprocessor.runtime import Runtime


def test_default_profile_is_local_cpu():
    settings = Settings(_env_file=None)
    assert not settings.auth_required
    assert settings.stt_backend == "faster-whisper"
    assert settings.stt_model_path.name == "whisper-base.en"
    assert settings.stt_hotwords == ""
    assert "left hand" in CORE_HOTWORDS and "holds" in CORE_HOTWORDS
    assert settings.volume_gate_enabled and settings.volume_gate_release_ms == 120
    assert settings.inference_workers == 1
    assert settings.cpu_threads == 3
    assert settings.max_clients == 2
    assert settings.max_pending_jobs == 24
    assert settings.max_uploads == 2
    Settings(_env_file=None, api_key="test-key-123456789", rss_limit_mb=2048)


def test_config_requires_real_key_and_explicit_cors():
    for key in ["short", "replace-with-a-random-token-before-running"]:
        with pytest.raises(ValidationError):
            Settings(_env_file=None, api_key=key)
    with pytest.raises(ValidationError):
        Settings(_env_file=None, api_key="test-key-123456789", cors_origins=["*"])
    with pytest.raises(ValidationError, match="must not exceed 4"):
        Settings(_env_file=None, api_key="test-key-123456789", cpu_threads=2, inference_workers=4)


def test_settings_validation_does_not_print_api_keys():
    secret = "private-test-token-value"
    with pytest.raises(ValidationError) as error:
        Settings(_env_file=None, api_key=secret, cors_origins=["*"])
    assert secret not in str(error.value)


def test_incomplete_stt_bundle_cannot_trigger_online_tokenizer_lookup(tmp_path):
    (tmp_path / "model.bin").touch()
    (tmp_path / "config.json").write_text("{}")
    with pytest.raises(ValueError, match="tokenizer.json"):
        FasterWhisperSTT(tmp_path, 2, "en")


@pytest.mark.asyncio
async def test_missing_models_fail_readiness_clearly(settings):
    settings.models_required = True
    runtime = Runtime(settings)
    with pytest.raises(ValueError, match="Local models missing"):
        await runtime.start()
    assert runtime.encoder is runtime.stt is None


@pytest.mark.asyncio
async def test_explicit_skeleton_mode_has_no_fake_models(settings):
    runtime = Runtime(settings)
    await runtime.start()
    try:
        assert runtime.encoder is runtime.stt is None
        with pytest.raises(ValueError, match="Speaker model unavailable"):
            await runtime.run(runtime.new_session, "alice")
    finally:
        await runtime.close()
