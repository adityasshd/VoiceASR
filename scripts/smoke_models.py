"""Warm real local models and measure RSS plus per-frame denoiser/VAD latency."""

import argparse
import asyncio
import json
from pathlib import Path
from time import perf_counter

import numpy as np
import psutil

from voiceprocessor.config import Settings
from voiceprocessor.pipeline.denoiser import SpectralGate
from voiceprocessor.pipeline.orchestrator import rss_mb
from voiceprocessor.pipeline.vad import WebRTCVAD
from voiceprocessor.runtime import Runtime


def frame_benchmark() -> dict:
    denoiser, vad = SpectralGate(), WebRTCVAD()
    frames = np.random.default_rng(0).normal(0, 0.01, (500, 320)).astype(np.float32)
    denoise_ms, vad_ms = [], []
    for frame in frames:
        start = perf_counter()
        clean = denoiser.process(frame)
        denoise_ms.append((perf_counter() - start) * 1000)
        start = perf_counter()
        vad.is_speech(clean)
        vad_ms.append((perf_counter() - start) * 1000)
    return {
        "denoise_ms_p95": float(np.percentile(denoise_ms, 95)),
        "vad_ms_p95": float(np.percentile(vad_ms, 95)),
    }


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("files", type=Path, nargs="*")
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    # No server is exposed by this script, so it doesn't need a real API key.
    settings = Settings(api_key="model-smoke-not-a-server-key")
    runtime = Runtime(settings)
    await runtime.start()
    try:
        report = {
            "warm_rss_mb": rss_mb(),
            "cpu_threads": settings.cpu_threads,
            "models": {"speaker": runtime.encoder is not None, "stt": runtime.stt is not None},
            "frames": await runtime.run(frame_benchmark),
            "files": [],
        }
        for path in args.files:
            results = await runtime.run(runtime.process, path.read_bytes(), None)
            report["files"].append({"file": str(path), "results": results})
        report["current_rss_mb"] = rss_mb()
        memory = psutil.Process().memory_info()
        report["peak_rss_mb"] = round(getattr(memory, "peak_wset", memory.rss) / 1024**2, 2)
        print(json.dumps(report, indent=2))
        if args.report:
            args.report.parent.mkdir(parents=True, exist_ok=True)
            args.report.write_text(json.dumps(report, indent=2), encoding="utf-8")
    finally:
        await runtime.close()


if __name__ == "__main__":
    asyncio.run(main())
