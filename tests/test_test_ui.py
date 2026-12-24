from conftest import TOKEN


def test_test_page_and_capture_assets_are_public_but_key_is_never_injected(client):
    for path in ["/", "/test", "/test/"]:
        response = client.get(path)
        assert response.status_code == 200
        assert "Your voice. Understood." in response.text
        assert TOKEN not in response.text
        assert "frame-ancestors 'none'" in response.headers["content-security-policy"]
    for name in ["test.css", "test.js", "audio-utils.js", "pcm-worklet.js"]:
        assert client.get(f"/assets/{name}").status_code == 200
    assert client.get("/assets/unknown.json").status_code == 401
    assert client.get("/speakers").status_code == 401


def test_interpret_is_authenticated_and_separate_from_audio(client, headers, runtime):
    assert client.post("/interpret", json={"text": "next clip"}).status_code == 401
    response = client.post("/interpret", headers=headers, json={"text": "next clip"})
    assert response.status_code == 200
    assert response.json()["intent"] == "next_clip"
    assert runtime.stt.calls == 0
    assert client.post("/interpret", headers=headers, json={"text": "x" * 2001}).status_code == 422


def test_builtin_page_websocket_origin_works_with_auth(client):
    with client.websocket_connect("/ws/stream", headers={"origin": "http://testserver"}) as socket:
        socket.send_json({"token": TOKEN})
        assert socket.receive_json()["type"] == "ready"
