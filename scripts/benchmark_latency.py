"""Measure real-time local WebSocket latency on an isolated copy of current code.

Uses existing local models and WAVs, copies profiles into a temporary directory,
and never opens a microphone. No downloads or production settings are changed.
"""

import argparse
import asyncio
import json
import shutil
import socket
import tempfile
import wave
from pathlib import Path
from time import perf_counter
from types import MethodType

import numpy as np
import psutil
import uvicorn
from websockets.asyncio.client import connect

from voiceprocessor.config import Settings
from voiceprocessor.main import create_app
from voiceprocessor.pipeline.audio_utils import pcm16_encode
from voiceprocessor.pipeline.orchestrator import StreamSession
from voiceprocessor.pipeline.vocabulary import CORE_HOTWORDS
from voiceprocessor.runtime import Runtime


def tail_check(session: StreamSession) -> tuple[bool, float]:
    """Historical final-window check, solely for the isolated timing comparison."""
    return session._verify(session._speaker_audio()[-32000:])


class BenchmarkRuntime(Runtime):
    tail_only = False

    def new_session(self, speaker_id, mode="command"):
        session = super().new_session(speaker_id, mode)
        if self.tail_only:
            session._verify_utterance = MethodType(tail_check, session)
        return session


def read_clip(case):
    with wave.open(str(case["file"]), "rb") as wav:
        if (wav.getframerate(), wav.getnchannels(), wav.getsampwidth()) != (16000, 1, 2):
            raise ValueError("Benchmark WAVs must be mono 16 kHz PCM16")
        audio = np.frombuffer(wav.readframes(wav.getnframes()), dtype="<i2").copy()
    start = round(case.get("start_seconds", 0) * 16000)
    end = round(case.get("end_seconds", len(audio) / 16000) * 16000)
    return audio[start:end].astype(np.float32) / 32768


async def run_case(url, settings, case):
    raw = pcm16_encode(read_clip(case))
    source_ms = len(raw) / 32
    manual = case.get("endpointing") == "manual"
    hangover = settings.dictation_hangover_ms if case["mode"] == "dictation" else settings.hangover_ms
    # Auto tests include enough silence to trigger an endpoint without flush.
    # Manual tests model the userscript's existing 260 ms PTT release tail.
    raw += bytes((260 if manual else hangover + 1500) * 32)
    rows, terminal = [], asyncio.Event()
    async with connect(url, max_size=65536, max_queue=16) as ws:
        await ws.send(json.dumps({
            "token": settings.api_key.get_secret_value(), "sample_rate": 16000, "channels": 1,
            "mode": case["mode"], "speaker_id": case.get("speaker_id"),
            "endpointing": "manual" if manual else "auto",
        }))
        ready = json.loads(await asyncio.wait_for(ws.recv(), 30))
        if ready.get("type") != "ready":
            raise RuntimeError(f"Benchmark handshake failed: {ready.get('type')}")
        started = perf_counter()
        ending = False

        async def receive():
            async for message in ws:
                event = json.loads(message)
                arrival = (perf_counter() - started) * 1000
                kind = event["type"]
                if kind == "ping":
                    await ws.send(json.dumps({"type": "pong"}))
                elif kind == "error":
                    raise RuntimeError(event["message"])
                elif kind == "flushed":
                    return
                elif kind in ("final_result", "rejected"):
                    row = {"arrival_ms": round(arrival, 2), "after_end_control": ending, "event": event}
                    if kind == "final_result":
                        row["delivery_after_endpoint_ms"] = round(arrival - event["audio_end_ms"], 2)
                        if manual:
                            row["response_after_release_ms"] = round(arrival - source_ms, 2)
                        elif event["audio_signal"]["audio_duration_ms"] < settings.max_utterance_seconds * 1000:
                            row["response_after_last_vad_speech_ms"] = round(
                                arrival - event["audio_end_ms"] + hangover, 2
                            )
                    rows.append(row)
                    if kind == "final_result" or event.get("detail") == "speaker_mismatch":
                        terminal.set()

        reader = asyncio.create_task(receive())
        try:
            for number, offset in enumerate(range(0, len(raw), 640), start=1):
                if reader.done():
                    reader.result()
                    raise RuntimeError("Stream ended before source audio was sent")
                # Deliver each 20 ms frame after its simulated capture completes.
                await asyncio.sleep(max(0, started + number * 0.02 - perf_counter()))
                await ws.send(raw[offset:offset + 640].ljust(640, b"\0"))
            if not manual:
                waiter = asyncio.create_task(terminal.wait())
                try:
                    done, _ = await asyncio.wait({reader, waiter}, timeout=30, return_when=asyncio.FIRST_COMPLETED)
                    if reader in done:
                        reader.result()
                    if not waiter.done():
                        raise TimeoutError("No natural endpoint result; refusing to measure forced-flush latency")
                finally:
                    waiter.cancel()
                    await asyncio.gather(waiter, return_exceptions=True)
            ending = True
            await ws.send(json.dumps({"type": "stop"}))
            await asyncio.wait_for(reader, 30)
        finally:
            reader.cancel()
            await asyncio.gather(reader, return_exceptions=True)
    if not manual and any(row["after_end_control"] and row["event"]["type"] == "final_result" for row in rows):
        raise RuntimeError("Auto result required forced flush; not a valid natural-endpoint measurement")
    return {"case": case["name"], "source_ms": source_ms, "rows": rows}


def summary(results):
    groups = {}
    for result in results:
        groups.setdefault(result["case"], []).extend(result["rows"])
    output = {}
    for name, rows in groups.items():
        finals = [row for row in rows if row["event"]["type"] == "final_result"]

        def span(values):
            return {"median": round(float(np.median(values)), 2), "min": round(min(values), 2),
                    "max": round(max(values), 2)} if values else None

        output[name] = {
            "finals": len(finals), "rejected": len(rows) - len(finals),
            **{key: span([row[key] for row in finals if key in row]) for key in (
                "delivery_after_endpoint_ms", "response_after_last_vad_speech_ms", "response_after_release_ms",
            )},
            "stage_ms": {key: span([row["event"]["metrics"][key] for row in finals]) for key in (
                "denoise_ms", "vad_ms", "speaker_ms", "stt_ms", "intent_ms", "buffered_audio_ms",
            )},
            "recognizers": sorted({row["event"]["recognizer"] for row in finals}),
        }
    return output


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repeat", type=int, default=3)
    parser.add_argument("--speaker-id", default="Aditya")
    parser.add_argument("--case", action="append", dest="selected_cases", help="Run only this named case")
    parser.add_argument("--report", type=Path, default=Path("reports/latency-2026-12-23.json"))
    args = parser.parse_args()
    if args.repeat < 1:
        parser.error("--repeat must be positive")
    args.report.parent.mkdir(parents=True, exist_ok=True)
    base = Settings()
    cases = [
        {"name": "short_command_unfiltered", "file": "reports/samples/short-David-next-clip.wav",
         "mode": "command"},
        {"name": "short_command_verified", "file": "reports/samples/short-David-next-clip.wav",
         "mode": "command", "speaker_id": "benchmark_synthetic"},
        {"name": "long_command_verified", "file": "reports/samples/enrollment-phrase-2.wav",
         "mode": "command", "speaker_id": "benchmark_synthetic"},
    ]
    for name, speaker, endpointing, tail_only in (
        ("dictation_unfiltered", None, "auto", False),
        ("dictation_verified", args.speaker_id, "auto", False),
        ("dictation_tail_only_comparison", args.speaker_id, "auto", True),
        ("dictation_ptt_verified", args.speaker_id, "manual", False),
    ):
        cases.append({
            "name": name, "file": "reports/recording/recording-16k.wav", "start_seconds": 1.2,
            "end_seconds": 9.0, "mode": "dictation", "speaker_id": speaker,
            "endpointing": endpointing, "tail_only": tail_only,
        })
    if args.selected_cases:
        unknown = set(args.selected_cases) - {case["name"] for case in cases}
        if unknown:
            parser.error(f"Unknown cases: {sorted(unknown)}")
        cases = [case for case in cases if case["name"] in args.selected_cases]
    results = []
    with tempfile.TemporaryDirectory(prefix="latency-profiles-", dir=args.report.parent) as temporary:
        store = Path(temporary)
        for profile in base.speaker_store.glob("speaker_*.json"):
            shutil.copy2(profile, store / profile.name)
        settings = base.model_copy(update={"speaker_store": store})
        runtime = BenchmarkRuntime(settings)
        app = create_app(settings, runtime)
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        server = uvicorn.Server(uvicorn.Config(
            app, host="127.0.0.1", port=port, log_level="error", access_log=False,
            ws_max_size=4096, ws_max_queue=4, ws_ping_interval=20, ws_ping_timeout=20,
        ))
        began = perf_counter()
        serving = asyncio.create_task(server.serve(sockets=[sock]))
        try:
            while not server.started:
                if serving.done():
                    await serving
                    raise RuntimeError("Isolated service did not start")
                await asyncio.sleep(0.05)
            startup_ms = (perf_counter() - began) * 1000
            await runtime.run(runtime.enroll, "benchmark_synthetic", [
                Path("reports/samples/enrollment-phrase-1.wav").read_bytes(),
            ])
            print(json.dumps({"isolated_service_ready": True, "startup_ms": round(startup_ms, 2)}), flush=True)
            # Interleave variants so later cases do not receive all warm-cache benefits.
            for repeat in range(args.repeat):
                for case in cases:
                    runtime.tail_only = case.get("tail_only", False)
                    result = await run_case(f"ws://127.0.0.1:{port}/ws/stream", settings, case)
                    result["repeat"] = repeat + 1
                    results.append(result)
                    print(json.dumps({"repeat": repeat + 1, "summary": summary([result])}), flush=True)
            report = {
                "startup_ms": round(startup_ms, 2), "repeat": args.repeat, "cases": cases,
                "configuration": {"stt_model": settings.stt_model_path.name, "cpu_threads": settings.cpu_threads,
                                  "speaker_threshold": settings.speaker_threshold,
                                  "hangover_ms": settings.hangover_ms,
                                  "dictation_hangover_ms": settings.dictation_hangover_ms},
                "volume_gate": {"enabled": settings.volume_gate_enabled,
                                "close_dbfs": settings.min_speech_rms_dbfs,
                                "open_dbfs": settings.min_speech_rms_dbfs + settings.volume_gate_margin_db,
                                "release_ms": settings.volume_gate_release_ms},
                "vocabulary": {"core_terms": len(CORE_HOTWORDS.split(", ")),
                               "extra_terms_enabled": bool(settings.stt_hotwords.strip())},
                "statistics": runtime.statistics(), "system_available_ram_gb": round(
                    psutil.virtual_memory().available / 1024**3, 2),
                "peak_rss_mb": round(getattr(psutil.Process().memory_info(), "peak_wset", 0) / 1024**2, 2),
                "summary": summary(results), "results": results,
                "limitations": [
                    "Small repeated sample; ranges and medians are exploratory, not production percentiles.",
                    "Short command is synthetic; human recording has no independently verified speaker labels.",
                    "Auto speech-end estimates use the server's VAD endpoint minus configured silence wait.",
                    "Excludes real microphone drivers, browser capture, upper-volume UI guard and DOM application.",
                    "App-specific clip vocabulary hints are not supplied; VAD speech end can lag actual speech end.",
                    "Volume gate settings are recorded; identity-based interruption preservation is not implemented.",
                    "Historical tail-only comparison runs only inside this isolated benchmark process.",
                ],
            }
            args.report.write_text(json.dumps(report, indent=2), encoding="utf-8")
            print(json.dumps({"report": str(args.report), "summary": report["summary"]}), flush=True)
        finally:
            server.should_exit = True
            await asyncio.wait_for(serving, 30)
            sock.close()


if __name__ == "__main__":
    asyncio.run(main())
