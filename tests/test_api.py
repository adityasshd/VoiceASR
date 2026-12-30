import threading

import numpy as np
import pytest
from conftest import TOKEN, wav_bytes
from starlette.websockets import WebSocketDisconnect

from voiceprocessor.pipeline.audio_utils import pcm16_encode


def enroll(client, headers, speech):
    response = client.post(
        "/speakers/enroll",
        headers=headers,
        data={"speaker_id": "alice"},
        files=[("files", ("reference.wav", wav_bytes(speech), "audio/wav"))],
    )
    assert response.status_code == 200, response.text


def test_health_and_auth(client):
    health = client.get("/health")
    assert health.status_code == 200
    assert health.json()["device"] == "cpu"
    assert health.json()["rss_mb"] > 0
    assert client.get("/speakers").status_code == 401
    assert client.get("/speakers", headers={"Authorization": "Basic invalid"}).status_code == 401
    assert client.get("/speakers", headers={"X-API-Key": TOKEN}).status_code == 200
    assert client.get("/speakers", headers={"Authorization": f"bearer {TOKEN}"}).status_code == 200
    assert client.post("/process", content=b"not-multipart").status_code == 401


def test_cors_explicit_origins(settings, runtime):
    from fastapi.testclient import TestClient

    from voiceprocessor.main import create_app

    settings.cors_origins = ["https://annotation.example"]
    with TestClient(create_app(settings, runtime)) as client:
        response = client.options(
            "/process",
            headers={
                "Origin": "https://annotation.example",
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "ngrok-skip-browser-warning,authorization",
            },
        )
        assert response.status_code == 200
        assert response.headers["access-control-allow-origin"] == "https://annotation.example"
        assert (
            client.options(
                "/process",
                headers={"Origin": "https://other.example", "Access-Control-Request-Method": "POST"},
            ).status_code
            == 400
        )


def test_enroll_process_list_remove_and_unknown(client, headers, runtime, speech):
    enroll(client, headers, speech)
    assert client.get("/speakers", headers=headers).json() == {"speakers": ["alice"]}
    main_thread = threading.get_ident()
    response = client.post(
        "/process",
        headers=headers,
        data={"speaker_id": "alice"},
        files={"file": ("target.wav", wav_bytes(speech), "audio/wav")},
    )
    assert response.status_code == 200, response.text
    assert response.json()["results"][0]["intent"] == "next_clip"
    assert runtime.stt.calls == 1
    assert all(thread != main_thread for thread in runtime.stt.threads)
    assert client.delete("/speakers/alice", headers=headers).status_code == 200
    assert client.delete("/speakers/alice", headers=headers).status_code == 404
    response = client.post(
        "/process",
        headers=headers,
        data={"speaker_id": "missing"},
        files={"file": ("test.wav", wav_bytes(speech))},
    )
    assert response.status_code == 404


def test_noise_silence_and_non_target_skip_stt(client, headers, runtime, speech):
    enroll(client, headers, speech)
    runtime.encoder.vector = np.array([0, 1], dtype=np.float32)
    for audio in [
        speech,
        np.zeros(16000, dtype=np.float32),
        np.random.default_rng(0).normal(0, 0.00001, 16000).astype(np.float32),
    ]:
        response = client.post(
            "/process",
            headers=headers,
            data={"speaker_id": "alice"},
            files={"file": ("test.wav", wav_bytes(audio))},
        )
        assert response.status_code == 200
        assert response.json()["results"][0]["type"] == "rejected"
    assert runtime.stt.calls == 0


def test_invalid_audio_and_body_limit(client, headers, settings, speech):
    assert client.post("/process", headers=headers, files={"file": ("bad.wav", b"bad")}).status_code == 422
    response = client.post(
        "/process", headers=headers, files={"file": ("wrong.wav", wav_bytes(speech, rate=48000))}
    )
    assert response.status_code == 422
    response = client.post("/process", headers=headers, content=bytes(settings.max_upload_bytes + 17000))
    assert response.status_code == 413
    assert (
        client.post(
            "/speakers/enroll",
            headers=headers,
            data={"speaker_id": "../oops"},
            files={"files": ("bad.wav", wav_bytes(speech))},
        ).status_code
        == 422
    )
    silence = wav_bytes(np.zeros(16000, dtype=np.float32))
    assert (
        client.post(
            "/speakers/enroll",
            headers=headers,
            data={"speaker_id": "silent"},
            files={"files": ("silent.wav", silence)},
        ).status_code
        == 422
    )


def test_ws_target_32ms_frames_keepalive_and_cleanup(client, headers, runtime, speech):
    enroll(client, headers, speech)
    with client.websocket_connect("/ws/stream") as socket:
        socket.send_json({"token": TOKEN, "speaker_id": "alice", "sample_rate": 16000, "channels": 1})
        assert socket.receive_json()["type"] == "ready"
        socket.send_json({"type": "ping"})
        assert socket.receive_json() == {"type": "pong"}
        raw = pcm16_encode(speech)
        for offset in range(0, len(raw), 1024):
            socket.send_bytes(raw[offset : offset + 1024].ljust(1024, b"\0"))
        socket.send_json({"type": "stop"})
        events = []
        while True:
            event = socket.receive_json()
            events.append(event)
            if event["type"] == "flushed":
                break
        assert events[0]["type"] == "speech_start"
        assert len([event for event in events if event["type"] == "speaker_status"]) == 2
        assert any(event.get("intent") == "next_clip" for event in events)
    assert client.get("/health").json()["active_streams"] == 0
    assert runtime.stt.calls == 1


def test_ws_query_auth_silence_and_ping_timeout(client):
    with client.websocket_connect(f"/ws/stream?token={TOKEN}&sample_rate=16000&channels=1") as socket:
        assert socket.receive_json()["type"] == "ready"
        assert socket.receive_json()["type"] == "ping"
        socket.send_json({"type": "pong"})
        socket.send_bytes(bytes(640))
        socket.send_json({"type": "flush"})
        assert socket.receive_json()["type"] == "rejected"
        assert socket.receive_json()["type"] == "flushed"
    assert client.get("/health").json()["active_streams"] == 0


@pytest.mark.parametrize(
    "config",
    [{"token": "bad"}, {"token": TOKEN, "sample_rate": 48000}, {"token": TOKEN, "speaker_id": "../x"}],
)
def test_ws_bad_handshake(client, config):
    with client.websocket_connect("/ws/stream") as socket:
        socket.send_json(config)
        if config["token"] == "bad":
            with pytest.raises(WebSocketDisconnect) as exc:
                socket.receive_json()
            assert exc.value.code == 1008
        else:
            assert socket.receive_json()["type"] == "error"


def test_ws_invalid_packets_and_origin(client):
    with client.websocket_connect(f"/ws/stream?token={TOKEN}") as socket:
        assert socket.receive_json()["type"] == "ready"
        socket.send_bytes(bytes(639))
        assert socket.receive_json()["type"] == "error"
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/ws/stream", headers={"Origin": "https://bad.example"}):
            pass


def test_ws_capacity(client, settings):
    settings.max_clients = 1
    with client.websocket_connect(f"/ws/stream?token={TOKEN}") as socket:
        assert socket.receive_json()["type"] == "ready"
        with pytest.raises(WebSocketDisconnect) as exc:
            with client.websocket_connect(f"/ws/stream?token={TOKEN}"):
                pass
        assert exc.value.code == 1013


def test_ws_closes_unresponsive_idle_client(client):
    with client.websocket_connect(f"/ws/stream?token={TOKEN}") as socket:
        assert socket.receive_json()["type"] == "ready"
        assert socket.receive_json()["type"] == "ping"
        with pytest.raises(WebSocketDisconnect) as exc:
            socket.receive_json()
        assert exc.value.code == 1001


def test_local_username_only_mode_without_api_key(tmp_path, monkeypatch, speech):
    from conftest import EnergyVAD, TestRuntime
    from fastapi.testclient import TestClient

    from voiceprocessor.config import Settings
    from voiceprocessor.main import create_app

    monkeypatch.setattr("voiceprocessor.runtime.WebRTCVAD", EnergyVAD)
    local_settings = Settings(
        _env_file=None,
        api_key="",
        models_required=False,
        vad_model_path=tmp_path / "missing-vad.onnx",
        speaker_store=tmp_path / "speakers",
        ws_timeout_seconds=1,
    )
    assert not local_settings.auth_required
    with TestClient(create_app(local_settings, TestRuntime(local_settings))) as local_client:
        assert not local_client.get("/health").json()["auth_required"]
        assert local_client.get("/speakers").status_code == 200
        res = local_client.post(
            "/speakers/enroll",
            data={"speaker_id": "aditya"},
            files=[("files", ("ref.wav", wav_bytes(speech), "audio/wav"))],
        )
        assert res.status_code == 200
        with local_client.websocket_connect("/ws/stream") as socket:
            socket.send_json({"speaker_id": "aditya", "sample_rate": 16000, "channels": 1})
            ready = socket.receive_json()
            assert ready["type"] == "ready" and ready["speaker_id"] == "aditya"
            socket.send_json({"type": "mode", "mode": "dictation"})
            assert socket.receive_json() == {"type": "mode_changed", "mode": "dictation", "context_id": 0}
            raw = pcm16_encode(speech)
            for offset in range(0, len(raw), 640):
                socket.send_bytes(raw[offset : offset + 640].ljust(640, b"\0"))
            socket.send_json({"type": "stop"})
            events = []
            while True:
                ev = socket.receive_json()
                events.append(ev)
                if ev["type"] == "flushed":
                    break
            final = next(e for e in events if e["type"] == "final_result")
            assert final["intent"] == "dictate"
            assert final["response"]["action"] == "dictate"
        counts = local_client.get("/health").json()["dictation_counts"]
        assert counts["transcribed"] == 1 and counts["speaker_mismatch"] == 0


def test_live_dictation_counters_distinguish_competitor_rejections(client, headers, runtime, speech):
    enroll(client, headers, speech)
    runtime.encoder.vector = np.array([0, 1], dtype=np.float32)
    runtime.enroll("bob", [wav_bytes(speech)])
    with client.websocket_connect("/ws/stream") as socket:
        socket.send_json({"token": TOKEN, "mode": "dictation", "speaker_id": "alice"})
        assert socket.receive_json()["type"] == "ready"
        raw = pcm16_encode(speech)
        for offset in range(0, len(raw), 640):
            socket.send_bytes(raw[offset:offset + 640])
        socket.send_json({"type": "stop"})
        while socket.receive_json()["type"] != "flushed":
            pass
    counts = client.get("/health").json()["dictation_counts"]
    assert counts["speaker_mismatch"] == counts["competing_profile"] == 1
    assert counts["transcribed"] == 0 and runtime.stt.calls == 0


def test_ws_context_and_manual_endpointing_roundtrip(client, runtime, speech):
    assert client.get("/health").json()["voice_protocol_version"] == 2
    with client.websocket_connect("/ws/stream") as socket:
        socket.send_json({"token": TOKEN, "context_id": 6, "endpointing": "manual",
                          "vocabulary": {"active": ["pushes"]}})
        ready = socket.receive_json()
        assert ready["context_id"] == 6 and ready["voice_protocol_version"] == 2
        raw = pcm16_encode(speech[:3200]) + bytes(16000) + pcm16_encode(speech[:3200])
        for offset in range(0, len(raw), 640):
            socket.send_bytes(raw[offset:offset + 640])
        socket.send_json({"type": "flush"})
        events = []
        while True:
            event = socket.receive_json()
            events.append(event)
            if event["type"] == "flushed":
                break
        finals = [event for event in events if event["type"] == "final_result"]
        assert len(finals) == 1 and finals[0]["context_id"] == 6
        assert finals[0]["context_terms"] == [{"term": "pushes", "source": "active", "score": 10}]
        assert finals[0]["audio_signal"]["speech_ms"] == 400
        assert events[-1]["context_id"] == 6
        socket.send_json({"type": "mode", "mode": "dictation", "context_id": 7})
        assert socket.receive_json() == {"type": "mode_changed", "mode": "dictation", "context_id": 7}
    assert runtime.stt.calls == 1


@pytest.mark.parametrize("context_id", [-1, True, "bad"])
def test_ws_rejects_invalid_context_ids(client, context_id):
    with client.websocket_connect("/ws/stream") as socket:
        socket.send_json({"token": TOKEN, "context_id": context_id})
        assert socket.receive_json()["type"] == "error"
