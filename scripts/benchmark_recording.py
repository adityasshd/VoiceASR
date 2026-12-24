"""Compare a long local recording through real VAD endpointing and command parsing.

Accepts M4A/WAV and other PyAV-readable audio. No upload, server or model download.
Each invocation loads one model; run invocations sequentially for useful timings.
No accuracy percentage is calculated without an independently verified transcript.
"""

import argparse
import asyncio
import json
import os
from collections import Counter
from pathlib import Path
from statistics import median
from time import perf_counter

import av
import numpy as np
import psutil

from voiceprocessor.config import Settings
from voiceprocessor.runtime import Runtime


def decode_audio(path: str, sampling_rate: int = 16000) -> np.ndarray:
    """Decode locally with the installed PyAV API; resample once to mono PCM."""
    chunks = []
    resampler = av.AudioResampler(format="s16", layout="mono", rate=sampling_rate)
    with av.open(path) as container:
        for frame in container.decode(audio=0):
            for converted in resampler.resample(frame):
                chunks.append(converted.to_ndarray().reshape(-1))
        for converted in resampler.resample(None):
            chunks.append(converted.to_ndarray().reshape(-1))
    if not chunks:
        raise ValueError("Recording contains no decodable audio")
    return np.concatenate(chunks).astype(np.float32) / 32768


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("recording", type=Path)
    parser.add_argument("--backend", choices=["sherpa", "faster-whisper"], default="faster-whisper")
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument("--threads", type=int, default=3)
    parser.add_argument("--speaker-id", help="Optional enrolled reference; omitted to isolate STT")
    parser.add_argument("--report", type=Path, required=True)
    args = parser.parse_args()
    audio = decode_audio(str(args.recording), sampling_rate=16000)
    settings = Settings(
        api_key="recording-benchmark-not-a-server-key",
        stt_backend=args.backend,
        stt_model_path=args.model,
        streaming_model_path=args.model,
        cpu_threads=args.threads,
        inference_workers=1,
        rss_limit_mb=4096,
    )
    runtime = Runtime(settings)
    await runtime.start()
    try:
        session = await runtime.run(runtime.new_session, args.speaker_id)

        def process():
            events = []
            start_seconds = 0.0
            began = perf_counter()

            def collect(batch):
                nonlocal start_seconds
                for event in batch:
                    if event["type"] == "speech_start":
                        start_seconds = event["timestamp_ms"] / 1000
                    if event["type"] not in ("final_result", "rejected"):
                        continue
                    event["recording_start_seconds"] = start_seconds
                    event["recording_end_seconds"] = session.audio_ms / 1000
                    events.append(event)
                    print(
                        json.dumps(
                            {
                                "start": start_seconds,
                                "end": session.audio_ms / 1000,
                                "transcript": event.get("transcript"),
                                "intent": event.get("intent"),
                                "rejection": event.get("detail"),
                                "stt_ms": event["metrics"]["stt_ms"],
                            }
                        ),
                        flush=True,
                    )

            for offset in range(0, len(audio), 320):
                frame = audio[offset : offset + 320]
                if len(frame) < 320:
                    frame = np.pad(frame, (0, 320 - len(frame)))
                collect(session.feed(frame))
            collect(session.flush())
            return events, (perf_counter() - began) * 1000

        events, elapsed = await runtime.run(process)
        finals = [event for event in events if event["type"] == "final_result"]
        times = [event["metrics"]["stt_ms"] for event in finals]
        memory = psutil.Process().memory_info()
        report = {
            "source": str(args.recording),
            "duration_seconds": len(audio) / 16000,
            "backend": args.backend,
            "model": str(args.model),
            "cpu_threads": args.threads,
            "logical_cpus": os.cpu_count(),
            "speaker_id": args.speaker_id,
            "min_speech_ms": settings.min_speech_ms,
            "hangover_ms": settings.hangover_ms,
            "vad_aggressiveness": settings.vad_aggressiveness,
            "processing_ms": round(elapsed, 2),
            "real_time_factor": elapsed / (len(audio) / 16),
            "finals": len(finals),
            "intents": dict(Counter(event["intent"] for event in finals)),
            "rejections": dict(
                Counter(event.get("detail") for event in events if event["type"] == "rejected")
            ),
            "median_stt_ms": median(times) if times else None,
            "p95_stt_ms": float(np.percentile(times, 95)) if times else None,
            "peak_rss_mb": round(getattr(memory, "peak_wset", memory.rss) / 1024**2, 2),
            "events": events,
            "limitations": "Offline feeding: no capture/network queue latency. No verified transcript or speaker labels; intent counts are parser outputs, not accuracy.",
        }
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(report, indent=2), encoding="utf-8")
        print(json.dumps({key: value for key, value in report.items() if key != "events"}, indent=2))
    finally:
        await runtime.close()


if __name__ == "__main__":
    asyncio.run(main())
