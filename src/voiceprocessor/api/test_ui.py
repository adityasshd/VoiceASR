from pathlib import Path

from fastapi import APIRouter
from fastapi.responses import FileResponse

router = APIRouter()
STATIC = Path(__file__).resolve().parent.parent / "static"
PUBLIC_UI_PATHS = {"/", "/test", "/test/"} | {
    f"/assets/{name}" for name in ("test.css", "test.js", "audio-utils.js", "pcm-worklet.js")
}


@router.get("/", include_in_schema=False)
@router.get("/test", include_in_schema=False)
@router.get("/test/", include_in_schema=False)
async def test_page() -> FileResponse:
    return FileResponse(
        STATIC / "index.html",
        headers={
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
            "Content-Security-Policy": (
                "default-src 'self'; script-src 'self'; style-src 'self'; "
                "connect-src 'self' https: http: ws: wss:; media-src 'self' blob:; "
                "img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
            ),
        },
    )
