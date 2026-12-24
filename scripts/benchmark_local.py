"""Benchmark one local STT model on labeled WAVs through the actual audio pipeline.

Manifest: [{"file": "path/from/manifest.wav", "text": "next clip", "intent": "next_clip"}].
Run each model in a fresh process for comparable memory measurements. No server,
speaker profiles, model downloads or audio writes are involved.
"""

import argparse
import asyncio
import json
import os
import re
from pathlib import Path
from time import perf_counter

import psutil

from voiceprocessor.config import Settings
from voiceprocessor.pipeline.orchestrator import rss_mb
from voiceprocessor.runtime import Runtime


def words(text: str) -> list[str]:
    return re.findall(r"\b[\w']+\b", text.lower())


def edit_distance(reference: list[str], hypothesis: list[str]) -> int:
    previous = list(range(len(hypothesis) + 1))
    for i, word in enumerate(reference, 1):
        current = [i]
        for j, other in enumerate(hypothesis, 1):
            current.append(min(current[-1] + 1, previous[j] + 1, previous[j - 1] + (word != other)))
        previous = current
    return previous[-1]


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("--backend", choices=["sherpa", "faster-whisper"], default="faster-whisper")
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument("--threads", type=int, default=2)
    parser.add_argument("--report", type=Path, required=True)
    args = parser.parse_args()
    cases = json.loads(args.manifest.read_text(encoding="utf-8-sig"))
    if not cases or any(not words(case["text"]) for case in cases):
        parser.error("Manifest needs at least one nonempty reference transcript")
    settings = Settings(
        api_key="local-benchmark-not-a-server-key",
        stt_backend=args.backend,
        stt_model_path=args.model,
        streaming_model_path=args.model,
        cpu_threads=args.threads,
        inference_workers=1,
        # Give candidate models room; this is an offline benchmark, not a deployed limit.
        rss_limit_mb=4096,
    )
    runtime = Runtime(settings)
    start = perf_counter()
    await runtime.start()
    report = {
        "backend": args.backend,
        "model": str(args.model),
        "threads": args.threads,
        "processor": os.environ.get("PROCESSOR_IDENTIFIER", "unknown"),
        "logical_cpus": os.cpu_count(),
        "system_ram_gb": round(psutil.virtual_memory().total / 1024**3, 2),
        "min_speech_ms": settings.min_speech_ms,
        "vad_aggressiveness": settings.vad_aggressiveness,
        "hangover_ms": settings.hangover_ms,
        "speaker_filter": False,
        "warmup_ms": round((perf_counter() - start) * 1000, 2),
        "warm_rss_mb": rss_mb(),
        "cases": [],
        "limitations": "Caller supplies labels/source. Compute times exclude real-time capture and network delivery.",
    }
    try:
        errors = count = correct_intents = labeled_intents = 0
        for case in cases:
            path = args.manifest.parent / case["file"]
            start = perf_counter()
            events = await runtime.run(runtime.process, path.read_bytes(), None)
            elapsed = (perf_counter() - start) * 1000
            finals = [event for event in events if event["type"] == "final_result"]
            transcript = " ".join(event["transcript"] for event in finals)
            reference, hypothesis = words(case["text"]), words(transcript)
            distance = edit_distance(reference, hypothesis)
            errors += distance
            count += len(reference)
            intents = [event["intent"] for event in finals]
            if "intent" in case:
                labeled_intents += 1
                correct_intents += intents == [case["intent"]]
            report["cases"].append(
                {
                    "file": str(path),
                    "expected": case["text"],
                    "transcript": transcript,
                    "wer": distance / len(reference),
                    "intents": intents,
                    "expected_intent": case.get("intent"),
                    "processing_ms": round(elapsed, 2),
                    "events": events,
                }
            )
        report.update(
            {
                "wer": errors / count,
                "correct_intents": correct_intents,
                "labeled_intents": labeled_intents,
                "current_rss_mb": rss_mb(),
            }
        )
        memory = psutil.Process().memory_info()
        report["peak_rss_mb"] = round(getattr(memory, "peak_wset", memory.rss) / 1024**2, 2)
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(report, indent=2), encoding="utf-8")
        print(json.dumps({key: value for key, value in report.items() if key != "cases"}, indent=2))
        for case in report["cases"]:
            print(
                f"{Path(case['file']).name}: {case['transcript']!r}; WER={case['wer']:.3f}; {case['processing_ms']} ms"
            )
    finally:
        await runtime.close()


if __name__ == "__main__":
    asyncio.run(main())
