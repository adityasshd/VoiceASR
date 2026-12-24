from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from voiceprocessor.api import health, interpret, process, speakers, stream, test_ui
from voiceprocessor.auth import valid_token
from voiceprocessor.config import Settings
from voiceprocessor.runtime import BusyError, Runtime


class PrivateNetworkAccess:
    """Allow Chrome Private Network Access preflights from allowed origins."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        headers = dict(scope["headers"])
        wants_pna = b"access-control-request-private-network" in headers

        async def send_with_pna(message: Message) -> None:
            if wants_pna and message["type"] == "http.response.start":
                raw_headers = list(message.get("headers", []))
                raw_headers.append((b"access-control-allow-private-network", b"true"))
                message = {**message, "headers": raw_headers}
            await send(message)

        await self.app(scope, receive, send_with_pna)


class RequestLimits:
    """Bound bodies before multipart parsing and authenticate before buffering."""

    def __init__(self, app: ASGIApp, settings: Settings) -> None:
        self.app = app
        self.settings = settings
        self.active_uploads = 0

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if (
            scope["type"] != "http"
            or scope["method"] == "OPTIONS"
            or scope["path"] == "/health"
            or (scope["method"] in ("GET", "HEAD") and scope["path"] in test_ui.PUBLIC_UI_PATHS)
        ):
            await self.app(scope, receive, send)
            return
        if self.settings.auth_required:
            headers = dict(scope["headers"])
            authorization = headers.get(b"authorization", b"").decode("latin-1")
            scheme, _, credential = authorization.partition(" ")
            token = (
                credential
                if scheme.lower() == "bearer"
                else headers.get(b"x-api-key", b"").decode("latin-1")
            )
            if not valid_token(self.settings, token):
                await JSONResponse(
                    {"detail": "Invalid API key"}, 401, headers={"WWW-Authenticate": "Bearer"}
                )(scope, receive, send)
                return
        if scope["method"] != "POST":
            await self.app(scope, receive, send)
            return
        if self.active_uploads >= self.settings.max_uploads:
            await JSONResponse({"detail": "Upload capacity reached"}, 503)(scope, receive, send)
            return
        self.active_uploads += 1
        try:
            limit = self.settings.max_upload_bytes + 16384
            body = bytearray()
            while True:
                message = await receive()
                if message["type"] == "http.disconnect":
                    return
                body.extend(message.get("body", b""))
                if len(body) > limit:
                    await JSONResponse({"detail": "Request body too large"}, 413)(scope, receive, send)
                    return
                if not message.get("more_body", False):
                    break
            delivered = False

            async def bounded_receive() -> Message:
                nonlocal delivered
                if not delivered:
                    delivered = True
                    return {"type": "http.request", "body": bytes(body), "more_body": False}
                return await receive()

            await self.app(scope, bounded_receive, send)
        finally:
            self.active_uploads -= 1


def create_app(settings: Settings | None = None, runtime: Runtime | None = None) -> FastAPI:
    settings = settings or Settings()
    runtime = runtime or Runtime(settings)

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        await runtime.start()
        try:
            yield
        finally:
            await runtime.close()

    app = FastAPI(
        title="VoiceProcessor",
        version="0.1.0",
        lifespan=lifespan,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )
    app.state.runtime = runtime
    app.add_middleware(RequestLimits, settings=settings)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins,
        allow_credentials=False,
        allow_methods=["GET", "POST", "DELETE"],
        allow_headers=[
            "Authorization",
            "X-API-Key",
            "Content-Type",
            "ngrok-skip-browser-warning",
        ],
    )
    app.add_middleware(PrivateNetworkAccess)

    @app.exception_handler(BusyError)
    async def busy(request: Request, exc: BusyError) -> JSONResponse:
        return JSONResponse({"detail": str(exc)}, 503, headers={"Retry-After": "1"})

    @app.exception_handler(ValueError)
    async def invalid(request: Request, exc: ValueError) -> JSONResponse:
        return JSONResponse({"detail": str(exc)}, 422)

    @app.exception_handler(KeyError)
    async def missing(request: Request, exc: KeyError) -> JSONResponse:
        return JSONResponse({"detail": "Unknown speaker_id"}, 404)

    app.mount("/assets", StaticFiles(directory=test_ui.STATIC), name="test-assets")
    for router in (
        health.router,
        speakers.router,
        process.router,
        stream.router,
        interpret.router,
        test_ui.router,
    ):
        app.include_router(router)
    return app
