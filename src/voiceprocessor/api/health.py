from typing import Any

import psutil
from fastapi import APIRouter, Request

from voiceprocessor.pipeline.orchestrator import rss_mb
from voiceprocessor.pipeline.vocabulary import CORE_HOTWORDS
from voiceprocessor.runtime import Runtime
from voiceprocessor.schemas import VOICE_PROTOCOL_VERSION

router = APIRouter()


@router.get("/health")
async def health(request: Request) -> dict[str, Any]:
    runtime: Runtime = request.app.state.runtime
    vad_name = (
        "silero"
        if runtime.settings.vad_backend in ("auto", "silero") and runtime.settings.vad_model_path.is_file()
        else "webrtc"
    )
    loaded = {
        "speaker": runtime.encoder is not None,
        "stt": runtime.stt is not None,
        "vad": vad_name,
        "denoiser": "spectral_gate" if runtime.settings.denoise else "off",
    }
    return {
        "status": "ready" if loaded["speaker"] and loaded["stt"] else "degraded",
        "auth_required": runtime.settings.auth_required,
        "voice_protocol_version": VOICE_PROTOCOL_VERSION,
        "voice_context_version": 1,
        "models": loaded,
        "device": "cpu",
        "cpu_threads": runtime.settings.cpu_threads,
        "inference_workers": runtime.settings.inference_workers,
        "native_thread_budget": runtime.settings.inference_workers * runtime.settings.cpu_threads,
        "max_clients": runtime.settings.max_clients,
        "speaker_threshold": runtime.settings.speaker_threshold,
        "dictation_counts": runtime.dictation_counts.copy(),
        "min_speech_ms": runtime.settings.min_speech_ms,
        "min_speech_rms_dbfs": runtime.settings.min_speech_rms_dbfs,
        "volume_gate_enabled": runtime.settings.volume_gate_enabled,
        "volume_gate_open_dbfs": (
            runtime.settings.min_speech_rms_dbfs + runtime.settings.volume_gate_margin_db
        ) if runtime.settings.volume_gate_enabled else None,
        "volume_gate_close_dbfs": runtime.settings.min_speech_rms_dbfs,
        "volume_gate_release_ms": runtime.settings.volume_gate_release_ms,
        "vad_aggressiveness": runtime.settings.vad_aggressiveness,
        "denoise": runtime.settings.denoise,
        "hangover_ms": runtime.settings.hangover_ms,
        "dictation_hangover_ms": runtime.settings.dictation_hangover_ms,
        "max_pending_jobs": runtime.settings.max_pending_jobs,
        "stream_buffer_ms": runtime.settings.stream_buffer_ms,
        "stt_backend": runtime.settings.stt_backend,
        "stt_decoding_method": runtime.settings.stt_decoding_method,
        "stt_max_active_paths": runtime.settings.stt_max_active_paths,
        "stt_beam_size": runtime.settings.stt_beam_size,
        "stt_hotwords_enabled": bool(CORE_HOTWORDS or runtime.settings.stt_hotwords),
        "stt_core_hotwords": True,
        "stt_extra_hotwords_enabled": bool(runtime.settings.stt_hotwords.strip()),
        "fast_command_stt": runtime.fast_stt is not None,
        "fast_command_model": runtime.fast_stt_name,
        "stt_model": (
            runtime.settings.streaming_model_path.name
            if runtime.settings.stt_backend == "sherpa"
            else runtime.settings.stt_model_path.name
        ),
        "supports_partials": runtime.stt.supports_partials if runtime.stt else False,
        "rss_mb": rss_mb(),
        "rss_limit_mb": runtime.settings.rss_limit_mb,
        "pending_jobs": runtime.pending,
        "active_streams": runtime.clients,
        "peak_rss_mb": round(getattr(psutil.Process().memory_info(), "peak_wset", 0) / 1024**2, 2),
        **runtime.statistics(),
    }
