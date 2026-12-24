from hmac import compare_digest

from fastapi import HTTPException, Request

from voiceprocessor.config import Settings


def valid_token(settings: Settings, token: str | None) -> bool:
    if not settings.auth_required:
        return True
    return token is not None and compare_digest(token.encode(), settings.api_key.get_secret_value().encode())


def require_auth(request: Request) -> None:
    settings = request.app.state.runtime.settings
    if not settings.auth_required:
        return
    authorization = request.headers.get("authorization", "")
    scheme, _, credential = authorization.partition(" ")
    token = credential if scheme.lower() == "bearer" else request.headers.get("x-api-key")
    if not valid_token(settings, token):
        raise HTTPException(401, "Invalid API key", headers={"WWW-Authenticate": "Bearer"})
