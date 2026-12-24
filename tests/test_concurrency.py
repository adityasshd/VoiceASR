import asyncio
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack

import numpy as np
import pytest
from conftest import TOKEN

from voiceprocessor.api.stream import AudioStream
from voiceprocessor.runtime import BusyError, Runtime
from voiceprocessor.storage.speakers import SpeakerStore


@pytest.mark.asyncio
async def test_ten_jobs_use_multiple_workers_and_preserve_results(settings):
    settings.inference_workers = 4
    settings.cpu_threads = 1
    settings.max_pending_jobs = 24
    runtime = Runtime(settings)
    lock = threading.Lock()
    release, full = threading.Event(), threading.Event()
    active = peak = 0

    def work(index):
        nonlocal active, peak
        with lock:
            active += 1
            peak = max(peak, active)
            if active == settings.inference_workers:
                full.set()
        try:
            assert release.wait(3)
            return index
        finally:
            with lock:
                active -= 1

    jobs = [asyncio.create_task(runtime.run(work, index)) for index in range(10)]
    try:
        assert await asyncio.to_thread(full.wait, 2), "Work was serialized"
        assert runtime.pending == 10
        assert peak == settings.inference_workers == 4
        release.set()
        assert await asyncio.gather(*jobs) == list(range(10))
        assert runtime.statistics()["peak_running_jobs"] == 4
    finally:
        release.set()
        await asyncio.gather(*jobs, return_exceptions=True)
        await runtime.close()


def test_ten_live_connections_receive_audio_and_have_independent_speakers(client, runtime):
    runtime.settings.max_clients = 10
    for index in range(10):
        runtime.store.save(f"user_{index}", np.array([1, 0], dtype=np.float32), runtime.encoder.model_id)
    with ExitStack() as connections:
        sockets = []
        for index in range(10):
            socket = connections.enter_context(client.websocket_connect("/ws/stream"))
            socket.send_json({"token": TOKEN, "speaker_id": f"user_{index}"})
            assert socket.receive_json()["speaker_id"] == f"user_{index}"
            sockets.append(socket)
        assert client.get("/health").json()["active_streams"] == 10
        for socket in sockets:
            socket.send_bytes(bytes(640))
            socket.send_json({"type": "ping"})
        for socket in sockets:
            assert socket.receive_json()["type"] == "pong"
        for socket in sockets:
            socket.send_json({"type": "stop"})
        for socket in sockets:
            assert socket.receive_json()["type"] == "rejected"
            assert socket.receive_json()["type"] == "flushed"
    assert client.get("/health").json()["active_streams"] == 0


class MemorySocket:
    def __init__(self):
        self.incoming = asyncio.Queue()
        self.outgoing = asyncio.Queue()

    async def receive(self):
        return await self.incoming.get()

    async def send_json(self, event):
        await self.outgoing.put(event)

    async def close(self, **kwargs):
        pass


@pytest.mark.asyncio
async def test_receiving_and_keepalive_continue_during_inference_and_disconnect_cleans_tasks(settings):
    entered, release = threading.Event(), threading.Event()

    class SlowSession:
        def feed(self, audio):
            entered.set()
            release.wait(3)
            return []

    socket, runtime = MemorySocket(), Runtime(settings)
    transport = AudioStream(socket, runtime, SlowSession())
    task = asyncio.create_task(transport.run())
    try:
        await socket.incoming.put({"type": "websocket.receive", "bytes": bytes(640)})
        assert await asyncio.to_thread(entered.wait, 2)
        await socket.incoming.put({"type": "websocket.receive", "bytes": bytes(640)})
        await socket.incoming.put({"type": "websocket.receive", "text": '{"type":"ping"}'})
        assert await asyncio.wait_for(socket.outgoing.get(), 1) == {"type": "pong"}
        assert transport.queued_samples == 320
        await socket.incoming.put({"type": "websocket.disconnect"})
        await asyncio.wait_for(task, 1)
        assert runtime.pending == 1  # Native call retains its slot after disconnect.
        assert not [
            job
            for job in asyncio.all_tasks()
            if job.get_name() in ("voice-receive", "voice-process") and not job.done()
        ]
    finally:
        release.set()
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await runtime.close()


def test_audio_buffer_is_duration_bounded(settings):
    settings.stream_buffer_ms = 1000
    runtime = Runtime(settings)
    transport = AudioStream(MemorySocket(), runtime, None)
    for _ in range(50):
        transport.enqueue(bytes(640))
    with pytest.raises(BusyError, match="Audio buffer full"):
        transport.enqueue(bytes(640))
    assert transport.queued_samples == 16000
    runtime.executor.shutdown()


def test_speaker_store_is_atomic_under_concurrent_updates(tmp_path):
    store = SpeakerStore(tmp_path)

    def update(index):
        store.save("same_user", np.array([index + 1, 1], dtype=np.float32), "model")
        result = store.get("same_user", "model")
        assert np.isfinite(result).all()
        assert abs(np.linalg.norm(result) - 1) < 1e-6

    with ThreadPoolExecutor(max_workers=10) as executor:
        list(executor.map(update, range(30)))
    assert store.list() == ["same_user"]
    assert not list(tmp_path.glob("*.tmp"))
