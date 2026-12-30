import asyncio
import json
import logging
from typing import Any

import anyio
from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from pydantic import ValidationError

from voiceprocessor.auth import valid_token
from voiceprocessor.pipeline.audio_utils import PCMFramer, validate_pcm_packet
from voiceprocessor.pipeline.orchestrator import Event, StreamSession
from voiceprocessor.runtime import BusyError, Runtime
from voiceprocessor.schemas import VOICE_PROTOCOL_VERSION, ModeControl, StreamConfig

router = APIRouter()
logger = logging.getLogger(__name__)


class AudioStream:
    """Receive continuously while one ordered consumer processes this client.

    A slow inference call does not stop receipt or keepalives. Audio is buffered
    up to an explicit duration limit; overload closes the stream instead of
    silently dropping samples or growing memory without bounds.
    """

    def __init__(self, websocket: WebSocket, runtime: Runtime, session: StreamSession) -> None:
        self.websocket = websocket
        self.runtime = runtime
        self.session = session
        self.framer = PCMFramer()
        self.queued_samples = 0
        self.queue: asyncio.Queue[bytes | str | ModeControl] = asyncio.Queue(
            maxsize=runtime.settings.stream_buffer_ms // 20 + 16
        )
        self.send_lock = asyncio.Lock()

    async def emit(self, event: Event) -> None:
        if "metrics" in event:
            event["metrics"]["buffered_audio_ms"] = self.queued_samples / 16
            self.runtime.count_dictation(event)
        async with self.send_lock:
            await asyncio.wait_for(self.websocket.send_json(event), timeout=5)

    def enqueue(self, item: bytes | str | ModeControl) -> None:
        samples = len(item) // 2 if isinstance(item, bytes) else 0
        if self.queue.full() or self.queued_samples + samples > self.runtime.settings.stream_buffer_ms * 16:
            raise BusyError("Audio buffer full; server cannot keep up with this stream")
        self.queue.put_nowait(item)
        self.queued_samples += samples

    async def receive(self) -> bool:
        awaiting_pong = False
        while True:
            try:
                message = await asyncio.wait_for(
                    self.websocket.receive(), timeout=self.runtime.settings.ws_timeout_seconds / 2
                )
            except TimeoutError:
                if awaiting_pong:
                    await self.websocket.close(code=1001, reason="Keepalive timeout")
                    return False
                await self.emit({"type": "ping"})
                awaiting_pong = True
                continue
            if message["type"] == "websocket.disconnect":
                return False
            awaiting_pong = False
            packet = message.get("bytes")
            if packet is not None:
                validate_pcm_packet(packet)
                self.enqueue(packet)
                continue
            text = message.get("text", "")
            if len(text) > 2048:
                raise ValueError("Control message exceeds 2048 characters")
            control = json.loads(text)
            if not isinstance(control, dict):
                raise ValueError("Control messages must be JSON objects")
            kind = control.get("type")
            if kind == "ping":
                await self.emit({"type": "pong"})
            elif kind == "pong":
                continue
            elif kind == "mode":
                self.enqueue(ModeControl.model_validate(control))
            elif kind in ("flush", "stop"):
                self.enqueue(kind)
                if kind == "stop":
                    return True
            else:
                raise ValueError("Unknown control message; use ping, pong, mode, flush or stop")

    def _feed_batch(self, packets: list[bytes]) -> list[Event]:
        events: list[Event] = []
        for packet in packets:
            for frame in self.framer.feed(packet):
                events.extend(self.session.feed(frame))
        return events

    def _flush(self) -> list[Event]:
        events = []
        remaining = self.framer.flush()
        if remaining is not None:
            events.extend(self.session.feed(remaining))
        events.extend(self.session.flush())
        return events

    async def process(self) -> None:
        while True:
            item = await self.queue.get()
            if isinstance(item, bytes):
                batch = [item]
                self.queued_samples -= len(item) // 2
                while len(batch) < 10 and not self.queue.empty():
                    nxt = self.queue._queue[0]  # type: ignore[attr-defined]
                    if not isinstance(nxt, bytes):
                        break
                    packet = self.queue.get_nowait()
                    assert isinstance(packet, bytes)
                    batch.append(packet)
                    self.queued_samples -= len(packet) // 2
                events = await self.runtime.run(self._feed_batch, batch)
                for event in events:
                    await self.emit(event)
                continue
            if isinstance(item, ModeControl):
                if item.context_id != self.session.context_id:
                    self.framer = PCMFramer()
                await self.runtime.run(
                    self.session.set_mode, item.mode, item.context_id, item.endpointing, item.vocabulary
                )
                await self.emit({
                    "type": "mode_changed", "mode": item.mode, "context_id": item.context_id,
                })
                continue
            events = await self.runtime.run(self._flush)
            for event in events:
                await self.emit(event)
            await self.emit({"type": "flushed", "context_id": self.session.context_id})
            if item == "stop":
                await self.websocket.close(code=1000)
                return

    async def run(self) -> None:
        reader = asyncio.create_task(self.receive(), name="voice-receive")
        consumer = asyncio.create_task(self.process(), name="voice-process")
        try:
            done, _ = await asyncio.wait({reader, consumer}, return_when=asyncio.FIRST_COMPLETED)
            if reader in done:
                if reader.result():  # A stop message drains all preceding audio.
                    await consumer
            else:
                await consumer
        finally:
            reader.cancel()
            consumer.cancel()
            # Starlette/AnyIO disconnect cancellation must not interrupt cleanup
            # and leave the receiver or ordered consumer behind.
            with anyio.CancelScope(shield=True):
                await asyncio.gather(reader, consumer, return_exceptions=True)


@router.websocket("/ws/stream")
async def stream(websocket: WebSocket) -> None:
    runtime: Runtime = websocket.app.state.runtime
    settings = runtime.settings
    origin = websocket.headers.get("origin")
    # The built-in test page uses this service's own origin, including ngrok.
    scheme = "https" if websocket.url.scheme == "wss" else "http"
    own_origin = f"{scheme}://{websocket.url.netloc}"
    if origin and origin not in settings.cors_origins and origin != own_origin:
        await websocket.close(code=1008, reason="Origin not allowed")
        return
    if runtime.clients >= settings.max_clients:
        await websocket.close(code=1013, reason="Stream capacity reached")
        return
    runtime.clients += 1
    try:
        await websocket.accept()
        if "token" in websocket.query_params or not settings.auth_required:
            query: dict[str, Any] = dict(websocket.query_params)
            if query:
                for field in ("sample_rate", "channels"):
                    if field in query:
                        query[field] = int(query[field])
                config = StreamConfig.model_validate(query)
            else:
                message = await asyncio.wait_for(websocket.receive(), timeout=5)
                if message["type"] == "websocket.disconnect":
                    return
                text = message.get("text", "")
                if len(text) > 2048:
                    raise ValueError("Handshake exceeds 2048 characters")
                config = StreamConfig.model_validate_json(text)
        else:
            message = await asyncio.wait_for(websocket.receive(), timeout=5)
            if message["type"] == "websocket.disconnect":
                return
            text = message.get("text", "")
            if len(text) > 2048:
                raise ValueError("Handshake exceeds 2048 characters")
            config = StreamConfig.model_validate_json(text)
        if not valid_token(settings, config.token):
            await websocket.close(code=1008, reason="Invalid API key")
            return
        session = await runtime.run(runtime.new_session, config.speaker_id, config.mode)
        session.set_mode(config.mode, config.context_id, config.endpointing, config.vocabulary)
        await websocket.send_json(
            {
                "type": "ready", "sample_rate": 16000, "speaker_id": config.speaker_id,
                "mode": config.mode, "context_id": config.context_id,
                "voice_protocol_version": VOICE_PROTOCOL_VERSION,
            }
        )
        await AudioStream(websocket, runtime, session).run()
    except (WebSocketDisconnect, OSError, asyncio.CancelledError):
        pass
    except (ValueError, ValidationError, KeyError, BusyError, TimeoutError) as exc:
        error_text = "Unknown speaker_id" if isinstance(exc, KeyError) else str(exc)
        if isinstance(exc, ValidationError):
            error_text = "Invalid handshake: use token, optional speaker_id, sample_rate=16000, channels=1"
        try:
            await websocket.send_json({"type": "error", "message": error_text})
            await websocket.close(code=1013 if isinstance(exc, BusyError) else 1008)
        except (WebSocketDisconnect, RuntimeError, OSError):
            pass
    except Exception:
        logger.exception("WebSocket processing failed")
        try:
            await websocket.send_json(
                {"type": "error", "message": "Audio processing failed; check server logs"}
            )
            await websocket.close(code=1011)
        except (WebSocketDisconnect, RuntimeError, OSError):
            pass
    finally:
        runtime.clients -= 1
