"""Stream strict PCM16 WAVs at real-time speed and report latency/RSS events."""

import argparse
import asyncio
import json
import os
from pathlib import Path
from time import perf_counter

import numpy as np
from dotenv import load_dotenv
from websockets.asyncio.client import connect

from voiceprocessor.pipeline.audio_utils import pcm16_encode, read_wav


async def benchmark(args: argparse.Namespace, label: str, raw: bytes) -> dict:
    events = []
    arrivals = []
    started = perf_counter()
    async with connect(
        args.url,
        max_size=65536,
        max_queue=4,
        ping_interval=20,
        ping_timeout=20,
        additional_headers={"ngrok-skip-browser-warning": "true"},
    ) as socket:
        await socket.send(
            json.dumps(
                {"token": args.token, "speaker_id": args.speaker_id, "sample_rate": 16000, "channels": 1}
            )
        )
        ready = json.loads(await asyncio.wait_for(socket.recv(), timeout=30))
        if ready.get("type") != "ready":
            raise RuntimeError(f"Server did not become ready: {ready}")

        async def receive() -> None:
            async for message in socket:
                event = json.loads(message)
                if event["type"] == "ping":
                    await socket.send(json.dumps({"type": "pong"}))
                elif event["type"] == "flushed":
                    return
                elif event["type"] == "error":
                    raise RuntimeError(event["message"])
                else:
                    events.append(event)
                    arrivals.append((perf_counter() - started) * 1000)

        receiver = asyncio.create_task(receive())
        try:
            pace_start = perf_counter()
            for index, offset in enumerate(range(0, len(raw), 640)):
                await socket.send(raw[offset : offset + 640].ljust(640, b"\0"))
                await asyncio.sleep(max(0, pace_start + (index + 1) * 0.02 - perf_counter()))
            sent_at = perf_counter()
            await socket.send(json.dumps({"type": "flush"}))
            await asyncio.wait_for(receiver, timeout=60)
            flush_ms = (perf_counter() - sent_at) * 1000
        finally:
            receiver.cancel()
            await asyncio.gather(receiver, return_exceptions=True)
    finals = [event for event in events if event["type"] == "final_result"]
    terminals = [event for event in events if event["type"] in ("final_result", "rejected")]
    if args.expect and (not terminals or any(event["type"] != args.expect for event in terminals)):
        raise AssertionError(f"{label}: expected {args.expect}, got {[event['type'] for event in terminals]}")
    totals = [event["metrics"]["total_ms"] for event in finals]
    return {
        "file": label,
        "audio_seconds": len(raw) / 32000,
        "flush_roundtrip_ms": round(flush_ms, 2),
        "total_ms_p50": float(np.percentile(totals, 50)) if totals else None,
        "total_ms_p95": float(np.percentile(totals, 95)) if totals else None,
        "max_reported_rss_mb": max((event["metrics"]["rss_mb"] for event in terminals), default=None),
        "events": events,
        "arrival_ms": [round(value, 2) for value in arrivals],
    }


async def main() -> None:
    load_dotenv()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("files", type=Path, nargs="*")
    parser.add_argument("--url", default="ws://127.0.0.1:8001/ws/stream")
    parser.add_argument("--token", default=os.getenv("VOICEPROCESSOR_API_KEY"))
    parser.add_argument("--speaker-id")
    parser.add_argument("--silence", action="store_true", help="Also stream 2 seconds of silence")
    parser.add_argument("--noise-snr", type=float, help="Add seeded Gaussian noise at this SNR in dB")
    parser.add_argument("--expect", choices=["final_result", "rejected"])
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    if not args.token or not (args.files or args.silence):
        parser.error("Set VOICEPROCESSOR_API_KEY and pass WAV files or --silence")
    reports = []
    for path in args.files:
        audio = read_wav(path.read_bytes(), 30)
        if args.noise_snr is not None:
            rms = float(np.sqrt(np.mean(audio * audio)))
            noise = np.random.default_rng(0).normal(0, rms / 10 ** (args.noise_snr / 20), len(audio))
            audio = (audio + noise).astype(np.float32)
        report = await benchmark(args, str(path), pcm16_encode(audio))
        reports.append(report)
        print(json.dumps(report, indent=2))
    if args.silence:
        report = await benchmark(args, "silence", bytes(64000))
        reports.append(report)
        print(json.dumps(report, indent=2))
    if args.report:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(reports, indent=2), encoding="utf-8")


if __name__ == "__main__":
    asyncio.run(main())
