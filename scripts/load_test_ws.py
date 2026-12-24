"""Load-test simultaneous always-on PCM streams; no push-to-talk between clips."""

import argparse
import asyncio
import json
import os
from pathlib import Path
from time import perf_counter
from urllib.parse import urlsplit, urlunsplit
from uuid import uuid4

import httpx
import numpy as np
from dotenv import load_dotenv
from websockets.asyncio.client import connect

from voiceprocessor.pipeline.audio_utils import pcm16_encode, read_wav


async def run_client(args, index, raw, barrier):
    speaker_ids = args.speaker_ids.split(",") if args.speaker_ids else []
    speaker_id = speaker_ids[index % len(speaker_ids)] if speaker_ids else None
    finals, rejected, lag, buffered = [], 0, [], []
    async with connect(
        args.url, max_size=65536, max_queue=16, additional_headers={"ngrok-skip-browser-warning": "true"}
    ) as socket:
        await socket.send(
            json.dumps({"token": args.token, "speaker_id": speaker_id, "sample_rate": 16000, "channels": 1})
        )
        ready = json.loads(await asyncio.wait_for(socket.recv(), 30))
        if ready.get("type") != "ready":
            raise RuntimeError(f"Client {index}: {ready}")
        await asyncio.wait_for(barrier.wait(), 30)
        started = perf_counter()
        flushed = False

        async def receive():
            nonlocal rejected, flushed
            async for message in socket:
                event = json.loads(message)
                kind = event["type"]
                if kind == "ping":
                    await socket.send(json.dumps({"type": "pong"}))
                elif kind == "error":
                    raise RuntimeError(f"Client {index}: {event['message']}")
                elif kind == "final_result":
                    finals.append(event)
                    lag.append(max(0, (perf_counter() - started) * 1000 - event["audio_end_ms"]))
                    buffered.append(event["metrics"].get("buffered_audio_ms", 0))
                elif kind == "rejected":
                    rejected += 1
                elif kind == "flushed":
                    flushed = True
                    return
            if not flushed:
                raise RuntimeError(f"Client {index}: closed before all audio was processed")

        reader = asyncio.create_task(receive())
        try:
            packet_number = 0
            for _ in range(args.repeat):
                for offset in range(0, len(raw), 640):
                    if reader.done():
                        reader.result()
                        raise RuntimeError(f"Client {index}: receiver stopped during continuous audio")
                    await socket.send(raw[offset : offset + 640].ljust(640, b"\0"))
                    packet_number += 1
                    await asyncio.sleep(max(0, started + packet_number * 0.02 - perf_counter()))
            # Only at the end of the whole load test; no flushes between clips.
            await socket.send(json.dumps({"type": "stop"}))
            await asyncio.wait_for(reader, args.drain_timeout)
        finally:
            reader.cancel()
            await asyncio.gather(reader, return_exceptions=True)
    if args.expect == "final_result" and not finals:
        raise AssertionError(f"Client {index}: no actual transcription results")
    if args.expect == "rejected" and (finals or not rejected):
        raise AssertionError(f"Client {index}: silence was not rejected")
    return {
        "client": index,
        "speaker_id": speaker_id,
        "audio_seconds": packet_number * 0.02,
        "final_results": len(finals),
        "rejected": rejected,
        "delivery_lag_ms": lag,
        "buffered_audio_ms": buffered,
        "transcripts": [event["transcript"] for event in finals],
    }


async def run(args):
    raws = [pcm16_encode(read_wav(path.read_bytes(), 30)) for path in args.files]
    if args.silence:
        raws.append(bytes(64000))
    barrier = asyncio.Barrier(args.clients)
    health_url = args.health_url
    if not health_url:
        url = urlsplit(args.url)
        health_url = urlunsplit(("https" if url.scheme == "wss" else "http", url.netloc, "/health", "", ""))
    health_samples = []
    done = asyncio.Event()

    async def monitor():
        async with httpx.AsyncClient(timeout=5, headers={"ngrok-skip-browser-warning": "true"}) as client:
            while True:
                response = await client.get(health_url)
                response.raise_for_status()
                health_samples.append(response.json())
                if done.is_set():
                    return
                try:
                    await asyncio.wait_for(done.wait(), 0.25)
                except TimeoutError:
                    pass

    monitor_task = asyncio.create_task(monitor())
    tasks = [
        asyncio.create_task(run_client(args, index, raws[index % len(raws)], barrier))
        for index in range(args.clients)
    ]
    try:
        outcomes = await asyncio.gather(*tasks, return_exceptions=True)
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        done.set()
    try:
        await monitor_task
    except Exception as exc:
        health_samples.append({"monitor_error": str(exc)})
    errors = [str(result) for result in outcomes if isinstance(result, BaseException)]
    results = [result for result in outcomes if isinstance(result, dict)]
    lags = [lag for result in results for lag in result["delivery_lag_ms"]]
    buffers = [value for result in results for value in result["buffered_audio_ms"]]
    summary = {
        "stt_model": next((item.get("stt_model") for item in health_samples if item.get("stt_model")), None),
        "clients": args.clients,
        "completed_clients": len(results),
        "errors": errors,
        "final_results": sum(result["final_results"] for result in results),
        "delivery_lag_ms_p50": float(np.percentile(lags, 50)) if lags else None,
        "delivery_lag_ms_p95": float(np.percentile(lags, 95)) if lags else None,
        "delivery_lag_ms_max": max(lags, default=0),
        "max_buffered_audio_ms": max(buffers, default=0),
        "max_sampled_rss_mb": max((item.get("rss_mb", 0) for item in health_samples), default=0),
        "peak_rss_mb": max((item.get("peak_rss_mb", 0) for item in health_samples), default=0),
        "peak_active_streams": max((item.get("active_streams", 0) for item in health_samples), default=0),
        "peak_concurrent_transcriptions": max(
            (item.get("peak_concurrent_transcriptions", 0) for item in health_samples), default=0
        ),
        "max_job_queue_wait_ms": max(
            (item.get("max_queue_wait_ms", 0) for item in health_samples), default=0
        ),
        "clients_detail": results,
    }
    failures = []
    if errors or len(results) != args.clients:
        failures.append("Some streams failed")
    if args.max_lag_ms is not None and (not lags or max(lags) > args.max_lag_ms):
        failures.append("Delivery lag budget exceeded or no transcripts were produced")
    if (
        args.max_rss_mb is not None
        and max(summary["max_sampled_rss_mb"], summary["peak_rss_mb"]) > args.max_rss_mb
    ):
        failures.append("RSS budget exceeded")
    if args.require_parallel_stt and summary["peak_concurrent_transcriptions"] < 2:
        failures.append("No overlapping real STT calls were observed")
    summary["passed"] = not failures
    summary["failures"] = failures
    print(json.dumps({key: value for key, value in summary.items() if key != "clients_detail"}, indent=2))
    if args.report:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(summary, indent=2), encoding="utf-8")
    if failures:
        raise SystemExit(1)


async def provision_and_run(args):
    """Optionally provision isolated IDs for model-load tests, then remove them.

    Using one reference for all IDs stresses verification at 10 clients; it is
    not evidence of discrimination accuracy between 10 different human voices.
    """
    if not args.enroll_reference:
        return await run(args)
    url = urlsplit(args.url)
    base = urlunsplit(("https" if url.scheme == "wss" else "http", url.netloc, "", "", ""))
    reference = args.enroll_reference.read_bytes()
    prefix = f"load_{uuid4().hex[:12]}"
    created = []
    async with httpx.AsyncClient(
        timeout=30, headers={"Authorization": f"Bearer {args.token}", "ngrok-skip-browser-warning": "true"}
    ) as client:
        try:
            for index in range(args.clients):
                speaker_id = f"{prefix}_{index}"
                response = await client.post(
                    f"{base}/speakers/enroll",
                    data={"speaker_id": speaker_id},
                    files={"files": ("reference.wav", reference, "audio/wav")},
                )
                response.raise_for_status()
                created.append(speaker_id)
            args.speaker_ids = ",".join(created)
            await run(args)
        finally:
            for speaker_id in created:
                response = await client.delete(f"{base}/speakers/{speaker_id}")
                response.raise_for_status()


def main():
    load_dotenv()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("files", type=Path, nargs="*")
    parser.add_argument("--url", default="ws://127.0.0.1:8001/ws/stream")
    parser.add_argument("--health-url")
    parser.add_argument("--token", default=os.getenv("VOICEPROCESSOR_API_KEY"))
    parser.add_argument("--clients", type=int, default=1)
    parser.add_argument("--repeat", type=int, default=3)
    parser.add_argument("--speaker-ids", help="Comma-separated enrolled IDs, assigned round-robin")
    parser.add_argument(
        "--enroll-reference", type=Path, help="Temporarily enroll one ID per client from this WAV"
    )
    parser.add_argument("--silence", action="store_true")
    parser.add_argument("--expect", choices=["final_result", "rejected"], default="final_result")
    parser.add_argument("--drain-timeout", type=float, default=60)
    parser.add_argument("--max-lag-ms", type=float)
    parser.add_argument("--max-rss-mb", type=float, default=500)
    parser.add_argument("--require-parallel-stt", action="store_true")
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    if not args.token or not (args.files or args.silence):
        parser.error("Set VOICEPROCESSOR_API_KEY and supply WAV files or --silence")
    if not 1 <= args.clients <= 32 or not 1 <= args.repeat <= 100:
        parser.error("Use 1–32 clients and 1–100 repetitions")
    if args.speaker_ids and args.enroll_reference:
        parser.error("Use either --speaker-ids or --enroll-reference")
    asyncio.run(provision_and_run(args))


if __name__ == "__main__":
    main()
