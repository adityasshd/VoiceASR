def main() -> None:
    """Run one CPU-only worker, trusting only the local reverse proxy."""
    import uvicorn

    from voiceprocessor.config import Settings

    port = Settings().port
    uvicorn.run(
        "voiceprocessor.main:create_app",
        factory=True,
        host="127.0.0.1",
        port=port,
        workers=1,
        proxy_headers=True,
        forwarded_allow_ips="127.0.0.1,::1",
        ws_max_size=4096,
        ws_max_queue=4,
        ws_ping_interval=20,
        ws_ping_timeout=20,
    )
