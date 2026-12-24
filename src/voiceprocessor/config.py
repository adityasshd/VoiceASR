from pathlib import Path
from typing import Literal

from pydantic import Field, SecretStr, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix="VOICEPROCESSOR_", env_file=".env", extra="ignore", hide_input_in_errors=True
    )

    api_key: SecretStr = SecretStr("")
    cors_origins: list[str] = Field(default_factory=list)
    port: int = Field(8001, ge=1, le=65535)
    cpu_threads: int = Field(3, ge=1, le=4)
    inference_workers: int = Field(1, ge=1, le=4)
    speaker_model_path: Path = Path("models/3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx")
    stt_model_path: Path = Path("models/whisper-base.en")
    stt_backend: Literal["sherpa", "faster-whisper"] = "faster-whisper"
    stt_decoding_method: Literal["greedy_search", "modified_beam_search"] = "modified_beam_search"
    stt_max_active_paths: int = Field(4, ge=1, le=8)
    stt_beam_size: int = Field(1, ge=1, le=5)
    stt_temperature: float = Field(0.0, ge=0.0, le=1.0)
    stt_max_new_tokens: int = Field(128, ge=16, le=256)
    # Optional site-specific additions; core commands/actions live in vocabulary.py.
    stt_hotwords: str = ""
    stt_initial_prompt: str = ""
    streaming_model_path: Path = Path("models/sherpa-onnx-streaming-zipformer-en-2023-06-26")
    moonshine_model_path: Path = Path("models/sherpa-onnx-moonshine-base-en-int8")
    fast_command_stt: bool = True
    fast_command_with_context: bool = False
    language: str = "en"
    models_required: bool = True
    denoise: bool = True
    speaker_store: Path = Path("data/speakers")
    speaker_threshold: float = Field(0.42, ge=-1, le=1)
    speaker_competitor_margin: float = Field(0.05, ge=0.0, le=0.5)
    speaker_margin_accept: float = Field(0.14, ge=0.05, le=0.6)
    speaker_margin_floor: float = Field(0.24, ge=-1.0, le=1.0)
    speaker_check_ms: int = Field(1000, ge=800, le=1200)
    min_speech_ms: int = Field(100, ge=60, le=800)
    min_speech_rms_dbfs: float = Field(-42.0, ge=-80.0, le=-10.0)
    volume_gate_enabled: bool = True
    volume_gate_margin_db: float = Field(4.0, ge=0, le=12)
    volume_gate_release_ms: int = Field(120, ge=20, le=300, multiple_of=20)
    hangover_ms: int = Field(260, ge=100, le=2000)
    dictation_hangover_ms: int = Field(1800, ge=200, le=5000)
    dictation_auto_commas: bool = False
    max_utterance_seconds: int = Field(15, ge=2, le=30)
    max_upload_bytes: int = Field(1_100_000, ge=32000, le=3_000_000)
    max_clients: int = Field(2, ge=1, le=32)
    max_uploads: int = Field(2, ge=1, le=4)
    max_pending_jobs: int = Field(24, ge=1, le=128)
    stream_buffer_ms: int = Field(5000, ge=1000, le=10000)
    max_speakers: int = Field(100, ge=1, le=1000)
    ws_timeout_seconds: float = Field(45, ge=1, le=120)
    rss_limit_mb: int = Field(700, ge=128, le=4096)
    vad_backend: Literal["auto", "silero", "webrtc"] = "auto"
    vad_model_path: Path = Path("models/silero_vad_v5.onnx")
    silero_vad_threshold: float = Field(0.28, ge=0.05, le=0.95)
    vad_aggressiveness: int = Field(2, ge=0, le=3)

    @property
    def auth_required(self) -> bool:
        return bool(self.api_key.get_secret_value())

    @model_validator(mode="after")
    def validate_settings(self) -> "Settings":
        if self.inference_workers * self.cpu_threads > 4:
            raise ValueError("inference_workers * cpu_threads must not exceed 4 on this CPU")
        raw_key = self.api_key.get_secret_value()
        if raw_key == "replace-with-a-random-token-before-running":
            raise ValueError("Replace the example API key with a random token before starting")
        if raw_key and len(raw_key) < 16:
            raise ValueError("Set VOICEPROCESSOR_API_KEY to a random token of at least 16 characters")
        if "*" in self.cors_origins:
            raise ValueError("Set explicit CORS origins; wildcard origins are disabled")
        return self
